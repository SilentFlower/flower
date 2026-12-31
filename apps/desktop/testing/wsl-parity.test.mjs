import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgents } from "../workbench/agents.mjs";
import { fileTools } from "../workbench/file-tools.mjs";
import { createSkills } from "../workbench/skills.mjs";
import {
	approveWorkspace,
	listWorkspaceEntries,
	resolveMentionedPaths,
	workspaceDirectory,
	workspaceEntryPath,
	workspaceFiles,
} from "../workbench/workspace.mjs";
import { searchWorkspace } from "../workbench/workspace-files.mjs";
import { configureWslHelpers } from "../workbench/wsl-helper.mjs";

// 对拍：同一个目录分别经 WSL 助手与逐个访问，各接入点的结果逐项相同。
// Linux 上把每个路径当作「发行版 Test 里的同名路径」，直接运行本机编译的助手程序。
const source = fileURLToPath(new URL("../wsl-helper/", import.meta.url));
let scratch;
let binary;
let goMissing;
let rich;
let many;

const skill = (name, description) =>
	`---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n\n按说明处理。\n`;

async function write(root, files) {
	for (const [path, content] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), content);
	}
}

before(async () => {
	scratch = await mkdtemp(join(tmpdir(), "flower-wsl-parity-"));
	binary = join(scratch, "flower-wsl");
	try {
		execFileSync("go", ["build", "-o", binary, "."], { cwd: source, stdio: "ignore" });
	} catch {
		goMissing = "需要 Go 编译 WSL 助手";
		return;
	}
	rich = join(scratch, "rich");
	const outside = join(scratch, "outside");
	await write(outside, { "secret.txt": "待办 外部文件\n" });
	await write(rich, {
		".gitignore": "dist/\n*.log\n/build\n",
		"README.md": "# 说明\n待办：整理文档\n",
		"src/app.js": "// 待办 修复\nconst todo = 1;\n",
		"src/nested/deep/util.ts": "export const 待办 = true;\n",
		"src/nested/README.md": "子目录说明\n",
		"docs/README.md": "文档 待办\n",
		".hidden/notes.txt": "待办 隐藏\n",
		".env": "TOKEN=待办\n",
		"node_modules/pkg/index.js": "// 待办\n",
		"dist/out.js": "// 待办 构建产物\n",
		"build/x.txt": "待办\n",
		"src/build/y.txt": "待办 非根目录的 build\n",
		"debug.log": "待办 日志\n",
		"big.txt": `${"x".repeat(2 * 1024 * 1024)}\n待办\n`,
		"gbk.txt": Buffer.from([0xb4, 0xfd, 0xb0, 0xec, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a]),
		"utf16.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("UTF-16 待办\n", "utf16le")]),
		"image.png": Buffer.from([137, 80, 78, 71, 0, 0, 0, 1]),
		"umlaut.md": "Größe ÄÖÜ\nTODO: Liste\n",
		".claude/skills/lint/SKILL.md": skill("lint", "检查代码"),
		".claude/skills/review/SKILL.md": skill("review", "审查改动"),
		".claude/skills/broken/SKILL.md": "没有头部\n",
		".claude/skills/empty/README.md": "没有 SKILL.md\n",
		".claude/skills/.hidden/SKILL.md": skill("hidden", "隐藏"),
	});
	await symlink(outside, join(rich, "linked-dir"));
	await symlink(join(rich, "README.md"), join(rich, "linked.md"));
	await symlink(join(outside, "secret.txt"), join(rich, "src", "secret.txt"));
	await symlink(join(rich, ".claude", "skills", "lint"), join(rich, ".claude", "skills", "linked-skill"));
	// 超过遍历与搜索的数量上限（各 20000 项），核对截断点相同。
	many = join(scratch, "many");
	for (const folder of ["a", "b", "c"]) {
		await mkdir(join(many, folder), { recursive: true });
		await Promise.all(
			Array.from({ length: 7000 }, (_, index) => writeFile(join(many, folder, `${index}.txt`), `第 ${index} 项 待办\n`)),
		);
	}
});

after(async () => {
	configureWslHelpers();
	await rm(scratch, { recursive: true, force: true });
});

/** 先逐个访问、再经助手各跑一次，返回两次结果与助手收到的操作。 */
async function both(run) {
	configureWslHelpers();
	const direct = await run();
	const helpers = configureWslHelpers({
		binaries: { amd64: binary, arm64: binary },
		spawn: () => spawn(binary, [], { stdio: "pipe" }),
		location: (path) => ({ distro: "Test", linux: path }),
	});
	const operations = [];
	const request = helpers.request;
	helpers.request = (distro, op, args, signal) => {
		operations.push(op);
		return request.call(helpers, distro, op, args, signal);
	};
	try {
		return { direct, helper: await run(), operations };
	} finally {
		configureWslHelpers();
	}
}

function tools(workspace) {
	return fileTools({
		workspace,
		home: join(scratch, "home"),
		approve: async () => "allow",
		resolveInput: async (path) => ({ workspace, path, label: path }),
		track: () => undefined,
	});
}

const execute = async (workspace, name, params) =>
	(
		await tools(workspace)
			.find((tool) => tool.name === name)
			.execute("call", params)
	).content[0].text;

test("右栏全文搜索、search_files 与 find_files：隐藏条目、链接、.gitignore、大文件、GBK 与 UTF-16 结果相同", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const workspace = await approveWorkspace(rich);
	const { direct, helper, operations } = await both(async () => ({
		panel: await searchWorkspace(
			workspace,
			{ query: "待办" },
			{ home: join(scratch, "home"), names: () => workspaceFiles(workspace) },
		),
		gbk: await searchWorkspace(
			workspace,
			{ query: "待办", glob: "*.txt" },
			{ home: join(scratch, "home"), names: async () => [] },
		),
		// 字面搜索时助手按字节先筛：ASCII 忽略大小写、区分大小写、德文字母（不先筛）、正则（不先筛）。
		ascii: await searchWorkspace(workspace, { query: "todo" }, { home: join(scratch, "home"), names: async () => [] }),
		cased: await searchWorkspace(
			workspace,
			{ query: "TODO", caseSensitive: true },
			{ home: join(scratch, "home"), names: async () => [] },
		),
		umlaut: await searchWorkspace(workspace, { query: "äöü" }, { home: join(scratch, "home"), names: async () => [] }),
		pattern: await searchWorkspace(
			workspace,
			{ query: "gr.ße", regex: true },
			{ home: join(scratch, "home"), names: async () => [] },
		),
		regex: await execute(workspace, "search_files", { pattern: "待办|todo", context: 1 }),
		globbed: await execute(workspace, "search_files", { pattern: "待办", glob: "src/**/*.ts" }),
		found: await execute(workspace, "find_files", { pattern: "README.md" }),
		nested: await execute(workspace, "find_files", { pattern: "src/**/*" }),
	}));
	assert.deepEqual(helper, direct);
	assert.ok(operations.includes("list") && operations.includes("read"));
	// 结果本身也要合理：GBK 与 UTF-16 被搜到，隐藏、node_modules、忽略路径、链接与大文件不在其中。
	const paths = direct.panel.files.map(({ path }) => path);
	assert.ok(paths.includes("gbk.txt") && paths.includes("utf16.txt") && paths.includes("src/build/y.txt"));
	const found = (result) => result.files.map(({ path }) => path).sort();
	assert.deepEqual(
		found(direct.ascii),
		[".env", "src/app.js", "umlaut.md"].filter((path) => path !== ".env"),
	);
	assert.deepEqual(found(direct.cased), ["umlaut.md"]);
	assert.deepEqual(found(direct.umlaut), ["umlaut.md"]);
	assert.deepEqual(found(direct.pattern), ["umlaut.md"]);
	for (const skipped of [
		"node_modules/pkg/index.js",
		"dist/out.js",
		"build/x.txt",
		"debug.log",
		"big.txt",
		"src/secret.txt",
	])
		assert.ok(!paths.includes(skipped), skipped);
});

test("超过数量上限时，遍历与搜索的截断点相同", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const workspace = await approveWorkspace(many);
	const { direct, helper } = await both(async () => ({
		files: await workspaceFiles(workspace),
		search: await execute(workspace, "search_files", { pattern: "第 6999 项", limit: 5 }),
		find: await execute(workspace, "find_files", { pattern: "6*.txt", limit: 5 }),
	}));
	assert.equal(direct.files.length, 20000 - 3);
	assert.match(direct.search, /已达数量上限|上限/);
	assert.deepEqual(helper, direct);
});

test("@ 补全遍历、文件树与回复路径核对结果相同", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const workspace = await approveWorkspace(rich);
	const { direct, helper, operations } = await both(async () => ({
		files: await workspaceFiles(workspace),
		root: await listWorkspaceEntries(workspace, "."),
		src: await listWorkspaceEntries(workspace, "src"),
		mentions: await resolveMentionedPaths(workspace, [
			"README.md",
			"src/app.js",
			"util.ts",
			"deep/util.ts",
			"linked.md",
			"src/secret.txt",
			"../outside/secret.txt",
			"C:\\Windows",
			"missing.md",
			"node_modules/pkg/index.js",
		]),
	}));
	assert.deepEqual(helper, direct);
	assert.ok(operations.includes("list") && operations.includes("resolve"));
	// 文件树列出点开头的条目，遍历清单不列。
	const shown = helper.root.entries.map(({ name }) => name);
	assert.ok([".claude", ".hidden", ".env", ".gitignore"].every((name) => shown.includes(name)));
	assert.ok(!helper.files.some((path) => path.startsWith(".")));
	assert.deepEqual(direct.mentions.slice(0, 4), [
		{ path: "README.md" },
		{ path: "src/app.js" },
		{ path: "src/nested/deep/util.ts" },
		{ path: "src/nested/deep/util.ts" },
	]);
	// 链接与越界路径不算文件；node_modules 里的真实文件按路径直接认。
	assert.deepEqual(direct.mentions.slice(4), [{}, {}, {}, {}, {}, { path: "node_modules/pkg/index.js" }]);
});

test("解析路径与列目录的结果与报错相同：不存在、链接、类型不符、越界", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const workspace = await approveWorkspace(rich);
	const attempt = (run) =>
		run().then(
			(value) => ({ value }),
			(error) => ({ error: error.message }),
		);
	const { direct, helper, operations } = await both(async () => ({
		root: await attempt(() => workspaceDirectory(workspace, ".")),
		nested: await attempt(() => workspaceDirectory(workspace, "src/nested")),
		entry: await attempt(() => workspaceEntryPath(workspace, "src/app.js")),
		folder: await attempt(() => workspaceEntryPath(workspace, "docs")),
		missing: await attempt(() => workspaceEntryPath(workspace, "missing.md")),
		linkFile: await attempt(() => workspaceEntryPath(workspace, "linked.md")),
		throughLink: await attempt(() => workspaceEntryPath(workspace, "linked-dir/secret.txt")),
		fileAsDirectory: await attempt(() => workspaceDirectory(workspace, "README.md")),
		escape: await attempt(() => workspaceEntryPath(workspace, "../outside")),
		linkDirectory: await attempt(() => listWorkspaceEntries(workspace, "linked-dir")),
		missingDirectory: await attempt(() => listWorkspaceEntries(workspace, "nope")),
		fileListing: await attempt(() => listWorkspaceEntries(workspace, "README.md")),
	}));
	assert.deepEqual(helper, direct);
	assert.ok(operations.includes("resolve"));
	assert.equal(direct.entry.value, join(rich, "src", "app.js"));
	assert.match(direct.linkFile.error, /拒绝访问工作区外的文件及链接/);
	assert.match(direct.missing.error, /文件不存在或已被移动/);
});

test("文件树经助手列出期间工作区根目录被换掉时，与逐个访问一样报错", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const root = join(scratch, "swapped");
	await write(root, { "a.txt": "a\n" });
	const workspace = await approveWorkspace(root);
	const helpers = configureWslHelpers({
		binaries: { amd64: binary, arm64: binary },
		spawn: () => spawn(binary, [], { stdio: "pipe" }),
		location: (path) => ({ distro: "Test", linux: path }),
	});
	t.after(() => configureWslHelpers());
	const request = helpers.request;
	let swapped = false;
	// 助手列完之后、返回之前，把根目录换成同一路径下的另一个目录。
	helpers.request = async (distro, op, args, signal) => {
		const result = await request.call(helpers, distro, op, args, signal);
		if (op === "list" && !swapped) {
			swapped = true;
			await rename(root, `${root}-old`);
			await write(root, { "b.txt": "b\n" });
		}
		return result;
	};
	await assert.rejects(listWorkspaceEntries(workspace, "."), /工作区位置已变化/);
	assert.ok(swapped);
});

test("工作区技能清单相同：隐藏、链接、缺 SKILL.md 与无效文件的处理一致", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const workspace = await approveWorkspace(rich);
	const { direct, helper, operations } = await both(async () =>
		(await createSkills({ directory: join(scratch, "profile") }).list(workspace))
			.filter(({ place }) => place === "project")
			.map(({ ref, name, description, enabled, error }) => ({ ref, name, description, enabled, error })),
	);
	assert.deepEqual(helper, direct);
	assert.ok(operations.includes("read"));
	assert.deepEqual(
		direct.map(({ ref, error }) => [ref, Boolean(error)]),
		[
			["project:broken", true],
			["project:lint", false],
			["project:review", false],
		],
	);
});

test("工作区子代理清单相同：隐藏、链接、非 .md 与无效文件的处理一致", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const root = join(scratch, "agents-workspace");
	const agent = (name) => `---\nname: ${name}\ndescription: ${name} 的说明\ntools: Read, Grep\n---\n按说明处理。\n`;
	await write(root, {
		".claude/agents/lint.md": agent("lint"),
		".claude/agents/review.md": agent("review"),
		".claude/agents/broken.md": "没有头部\n",
		".claude/agents/.hidden.md": agent("hidden"),
		".claude/agents/notes.txt": "不是子代理\n",
	});
	await symlink(join(root, ".claude", "agents", "lint.md"), join(root, ".claude", "agents", "linked.md"));
	const workspace = await approveWorkspace(root);
	const { direct, helper, operations } = await both(async () =>
		(await createAgents({ directory: join(scratch, "agents-profile") }).list(workspace)).agents
			.filter(({ place }) => place === "project")
			.map(({ ref, name, scope, error }) => ({ ref, name, scope, error })),
	);
	assert.deepEqual(helper, direct);
	assert.ok(operations.includes("read"));
	assert.deepEqual(
		direct.map(({ ref, error }) => [ref, Boolean(error)]),
		[
			["project:broken.md", true],
			["project:lint.md", false],
			["project:review.md", false],
		],
	);
});
