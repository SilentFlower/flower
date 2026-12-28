import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { fileTools, globRegex, toolPath } from "../workbench/file-tools.mjs";
import {
	beginFileChange,
	discardFileChange,
	finishFileChange,
	listTurnChanges,
	recordedTurnChangeIds,
	undoTurnChanges,
} from "../workbench/turn-changes.mjs";
import { approveWorkspace } from "../workbench/workspace.mjs";

async function fixture(t, { approve = async () => "allow" } = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-file-tools-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const location = join(root, "工作区");
	await mkdir(location);
	const workspace = await approveWorkspace(location);
	const directory = join(root, "sessions");
	const session = randomUUID();
	const request = randomUUID();
	const requests = [];
	const tools = fileTools({
		workspace,
		home: join(root, "home"),
		approve: async (input, signal) => {
			requests.push(input);
			return approve(input, signal);
		},
		resolveInput: async (path) => ({ workspace, path, label: path }),
		track: () => ({
			prepare: (change) => beginFileChange(directory, workspace, session, request, change),
			commit: finishFileChange,
			discard: discardFileChange,
		}),
	});
	const tool = (name) => tools.find((item) => item.name === name);
	const run = async (name, params) => (await tool(name).execute("call", params)).content[0].text;
	const ledger = [directory, workspace, session, request];
	return { root, workspace, run, requests, ledger, location, directory, session, request };
}

test("读取：带行号分页，二进制与凭据位置拒绝，GB18030 文本可读，工作区外需批准", async (t) => {
	const { root, run, requests, location } = await fixture(t, {
		approve: async ({ category }) => (category === "read" ? "deny" : "allow"),
	});
	const lines = Array.from({ length: 30 }, (_, index) => `第 ${index + 1} 行`);
	await writeFile(join(location, "notes.txt"), `${lines.join("\r\n")}\r\n`);
	const first = await run("read_text_file", { path: "notes.txt", limit: 2 });
	assert.match(first, /^ {5}1\t第 1 行\n {5}2\t第 2 行\n/);
	assert.match(first, /共 30 行，已显示第 1–2 行；继续读取请设置 offset 为 3/);
	assert.match(await run("read_text_file", { path: "./notes.txt", offset: 30 }), /^ {4}30\t第 30 行$/);
	await assert.rejects(run("read_text_file", { path: "notes.txt", offset: 31 }), /offset 超出文件行数/);
	await writeFile(join(location, "image.png"), Buffer.from([137, 80, 78, 71, 0, 0, 1]));
	await assert.rejects(run("read_text_file", { path: "image.png" }), /二进制文件/);
	await writeFile(join(location, "旧.txt"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
	assert.match(await run("read_text_file", { path: "旧.txt" }), /中文[\s\S]*GB18030/);
	await mkdir(join(location, ".ssh"));
	await writeFile(join(location, ".ssh", "id_rsa"), "key");
	await assert.rejects(run("read_text_file", { path: ".ssh/id_rsa" }), /凭据位置/);
	await writeFile(join(root, "outside.txt"), "外部");
	await assert.rejects(run("read_text_file", { path: "../outside.txt" }), /未经批准/);
	assert.deepEqual(requests, [{ category: "read", path: join(root, "outside.txt") }]);
	// 工作区内指向外部的链接按实际位置裁决。
	await symlink(join(root, "outside.txt"), join(location, "link.txt"));
	await assert.rejects(run("read_text_file", { path: "link.txt" }), /未经批准/);
	assert.equal(requests.at(-1).path, join(root, "outside.txt"));
});

test("读取文档：分页读到最后，过长的段落折行不丢内容，改动后重新提取，不能按文本编辑", async (t) => {
	const { run, location } = await fixture(t);
	const save = async (...paragraphs) => {
		const zip = new JSZip();
		zip.file(
			"word/document.xml",
			`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map((value) => `<w:p><w:r><w:t>${value}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`,
		);
		await writeFile(join(location, "说明.docx"), await zip.generateAsync({ type: "nodebuffer" }));
	};
	await save("开头", `${"长".repeat(4500)}段尾`, "最后一段");
	const first = await run("read_text_file", { path: "说明.docx", limit: 2 });
	assert.match(first, /1\t开头\n {5}2\t长{2000}\n（共 5 行，已显示第 1–2 行；继续读取请设置 offset 为 3。）$/);
	assert.match(await run("read_text_file", { path: "说明.docx", offset: 4 }), /4\t长{500}段尾\n {5}5\t最后一段$/);
	await assert.rejects(
		run("edit_file", { path: "说明.docx", edits: [{ oldText: "开头", newText: "改" }] }),
		/二进制文件/,
	);
	await save("改过的内容");
	assert.match(await run("read_text_file", { path: "说明.docx" }), /1\t改过的内容$/);
	await save();
	assert.equal(await run("read_text_file", { path: "说明.docx" }), "（没有可提取的文字）");
	await writeFile(join(location, "旧版.ppt"), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]));
	await assert.rejects(run("read_text_file", { path: "旧版.ppt" }), /二进制文件/);
	await writeFile(join(location, "坏.pptx"), "不是压缩包");
	await assert.rejects(run("read_text_file", { path: "坏.pptx" }), /已损坏、加了密码/);
});

test("搜索与查找：正则与上下文，跳过 .git、node_modules、.gitignore 与二进制文件", async (t) => {
	const { run, location } = await fixture(t);
	await mkdir(join(location, "src", "lib"), { recursive: true });
	await mkdir(join(location, "node_modules", "pkg"), { recursive: true });
	await mkdir(join(location, ".git"));
	await mkdir(join(location, "dist"));
	await writeFile(join(location, ".gitignore"), "dist/\n*.log\n");
	await writeFile(join(location, "src", "a.ts"), "const a = 1;\n// TODO 清理\nexport { a };\n");
	await writeFile(join(location, "src", "lib", "b.ts"), "// todo 小写\n");
	await writeFile(join(location, "node_modules", "pkg", "index.js"), "// TODO 依赖\n");
	await writeFile(join(location, ".git", "HEAD"), "TODO");
	await writeFile(join(location, "dist", "out.js"), "// TODO 产物");
	await writeFile(join(location, "debug.log"), "TODO 日志");
	await writeFile(join(location, "data.bin"), Buffer.from("TODO\0"));
	assert.equal(await run("search_files", { pattern: "TODO" }), "共 1 处匹配，位于 1 个文件：\nsrc/a.ts:2: // TODO 清理");
	assert.equal(
		await run("search_files", { pattern: "todo", ignoreCase: true, glob: "*.ts", context: 1 }),
		[
			"共 2 处匹配，位于 2 个文件：",
			"src/a.ts-1- const a = 1;\nsrc/a.ts:2: // TODO 清理\nsrc/a.ts-3- export { a };",
			"src/lib/b.ts:1: // todo 小写",
		].join("\n"),
	);
	assert.equal(
		await run("search_files", { pattern: "todo", path: "src/lib" }),
		"共 1 处匹配，位于 1 个文件：\nsrc/lib/b.ts:1: // todo 小写",
	);
	assert.match(await run("search_files", { pattern: "清理", limit: 1, ignoreCase: true }), /^共 1 处匹配/);
	await assert.rejects(run("search_files", { pattern: "(" }), /正则表达式无效/);
	assert.equal(await run("search_files", { pattern: "不存在的内容" }), "没有匹配。");
	assert.equal(await run("find_files", { pattern: "*.ts" }), "src/a.ts\nsrc/lib/b.ts");
	assert.equal(await run("find_files", { pattern: "src/**/b.ts" }), "src/lib/b.ts");
	assert.equal(await run("find_files", { pattern: "*.js" }), "没有找到匹配的文件。");
	assert.equal(globRegex("**/*.{ts,md}").test("a/b/c.md"), true);
	assert.equal(globRegex("*.ts").test("a/b.ts"), false);
});

test("搜索：病态正则在独立线程里匹配，到达时间上限或取消时结束，不阻塞事件循环", { timeout: 20000 }, async (t) => {
	const { workspace, location } = await fixture(t);
	await writeFile(join(location, "a.txt"), `${"a".repeat(34)}b\n`);
	const options = {
		workspace,
		home: tmpdir(),
		approve: async () => "allow",
		resolveInput: async (path) => ({ workspace, path, label: path }),
		track: () => undefined,
	};
	const quick = fileTools({ ...options, searchTime: 1000 }).find(({ name }) => name === "search_files");
	let started = Date.now();
	const result = await quick.execute("call", { pattern: "(a+)+$" });
	assert.ok(Date.now() - started < 5000);
	assert.match(result.content[0].text, /^没有匹配。\n（搜索超时：已达时间上限/);
	// 默认上限 15 秒：取消后立即结束，期间事件循环照常运行。
	const search = fileTools(options).find(({ name }) => name === "search_files");
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 300);
	started = Date.now();
	await assert.rejects(search.execute("call", { pattern: "(a+)+$" }, controller.signal), /操作已取消/);
	assert.ok(Date.now() - started < 3000);
	// 普通搜索照常返回。
	assert.match((await search.execute("call", { pattern: "a+b" })).content[0].text, /^共 1 处匹配/);
});

test("编辑：片段唯一匹配，多处替换，保留 CRLF 与 BOM，审批卡带改动摘要", async (t) => {
	const { run, requests, location } = await fixture(t);
	const path = join(location, "config.txt");
	const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("name = a\r\nport = 1\r\nmode = x\r\n")]);
	await writeFile(path, original);
	assert.equal(
		await run("edit_file", {
			path: "config.txt",
			edits: [
				{ oldText: "port = 1\nmode = x", newText: "port = 2\nmode = x\nextra = 1" },
				{ oldText: "name = a", newText: "name = b" },
			],
		}),
		"已编辑 config.txt：+3 −2 行。",
	);
	assert.deepEqual(
		await readFile(path),
		Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("name = b\r\nport = 2\r\nmode = x\r\nextra = 1\r\n")]),
	);
	const [approval] = requests;
	assert.deepEqual(
		{ ...approval, preview: undefined },
		{ category: "write", operation: "edit", path, added: 3, removed: 2, preview: undefined },
	);
	assert.equal(
		approval.preview,
		"@@ 第 1 行 @@\n- name = a\n+ name = b\n@@ 第 2 行 @@\n- port = 1\n+ port = 2\n  mode = x\n+ extra = 1",
	);
	await assert.rejects(
		run("edit_file", { path: "config.txt", edits: [{ oldText: "缺失", newText: "x" }] }),
		/找不到。请先用 read_text_file/,
	);
	await assert.rejects(
		run("edit_file", { path: "config.txt", edits: [{ oldText: " = ", newText: "=" }] }),
		/出现了 4 次/,
	);
	await assert.rejects(
		run("edit_file", {
			path: "config.txt",
			edits: [
				{ oldText: "name = b\r\nport", newText: "x" },
				{ oldText: "port = 2", newText: "y" },
			],
		}),
		/互相重叠/,
	);
	await assert.rejects(
		run("edit_file", { path: "无.txt", edits: [{ oldText: "a", newText: "b" }] }),
		/新建文件请用 write_file/,
	);
	await symlink(path, join(location, "link.txt"));
	await assert.rejects(run("edit_file", { path: "link.txt", edits: [{ oldText: "name", newText: "n" }] }), /符号链接/);
});

test("审批：拒绝与只读不改文件，审批期间文件被改动时不写入", async (t) => {
	let answer = "deny";
	let during;
	const { run, location } = await fixture(t, {
		approve: async () => {
			await during?.();
			return answer;
		},
	});
	const path = join(location, "a.txt");
	await writeFile(path, "原文\n");
	const edit = { path: "a.txt", edits: [{ oldText: "原文", newText: "新文" }] };
	await assert.rejects(run("edit_file", edit), /未经批准，文件未改动/);
	answer = "read";
	await assert.rejects(run("write_file", { path: "b.txt", content: "x" }), /只读/);
	answer = "allow";
	during = () => writeFile(path, "用户刚改过\n");
	await assert.rejects(run("edit_file", edit), /审批期间文件被修改/);
	assert.equal(await readFile(path, "utf8"), "用户刚改过\n");
	await assert.rejects(readFile(join(location, "b.txt")), { code: "ENOENT" });
});

test("账本：编辑可逐字节撤销，手动修改后跳过，同一请求保留最早快照，新建文件移入恢复目录", async (t) => {
	const { run, ledger, location, directory, session, request } = await fixture(t);
	const original = Buffer.from("第一行\r\n第二行\r\n 尾部");
	await writeFile(join(location, "a.txt"), original);
	await run("edit_file", { path: "a.txt", edits: [{ oldText: "第一行", newText: "改一" }] });
	await run("edit_file", { path: "a.txt", edits: [{ oldText: "第二行", newText: "改二" }] });
	assert.equal(await run("write_file", { path: "新目录/b.md", content: "# 新\n" }), "已新建 新目录/b.md（1 行）。");
	await writeFile(join(location, "c.txt"), "c");
	await run("write_file", { path: "c.txt", content: "覆盖" });
	assert.deepEqual([...(await recordedTurnChangeIds(directory, session))], [request]);
	assert.deepEqual(
		(await listTurnChanges(...ledger)).map(({ path, kind, status }) => [path, kind, status]),
		[
			["a.txt", "edit", "ready"],
			["新目录/b.md", "create", "ready"],
			["c.txt", "edit", "ready"],
		],
	);
	// 用户之后手动改了 c.txt，撤销时保留。
	await writeFile(join(location, "c.txt"), "用户的修改");
	const result = await undoTurnChanges(...ledger);
	assert.equal(result.undone, 2);
	assert.deepEqual(await readFile(join(location, "a.txt")), original);
	assert.equal(await readFile(join(location, "c.txt"), "utf8"), "用户的修改");
	await assert.rejects(readFile(join(location, "新目录", "b.md")), { code: "ENOENT" });
	const byPath = Object.fromEntries(result.files.map((file) => [file.path, file]));
	assert.equal(byPath["c.txt"].status, "changed");
	assert.equal(byPath["a.txt"].status, "undone");
	// 恢复目录在本机资料目录下（与会话存储同级的「撤销恢复」），不进工作区；两个文件共用同一个恢复目录。
	const recovery = byPath["a.txt"].recovery;
	assert.equal(dirname(recovery), join(dirname(directory), "撤销恢复"));
	assert.match(basename(recovery), /^\d{8}-\d{6}-[\da-f]{8}$/);
	assert.equal(byPath["新目录/b.md"].recovery, recovery);
	assert.equal(byPath["a.txt"].recoveryPath, join(recovery, "a.txt"));
	assert.equal(byPath["新目录/b.md"].recoveryPath, join(recovery, "新目录", "b.md"));
	assert.equal(await readFile(byPath["a.txt"].recoveryPath, "utf8"), "改一\r\n改二\r\n 尾部");
	assert.equal(await readFile(byPath["新目录/b.md"].recoveryPath, "utf8"), "# 新\n");
	assert.deepEqual(
		(await readdir(location)).filter((name) => name.startsWith(".flower-撤销-")),
		[],
	);
	assert.deepEqual(await undoTurnChanges(...ledger), { files: result.files, undone: 0 });
});

test("账本：超过 10 MiB 不存快照记为不可撤销，可按单个文件撤销，写入失败不留记录", async (t) => {
	const { run, ledger, location } = await fixture(t);
	await writeFile(join(location, "big.txt"), `${"x".repeat(11 * 1024 * 1024)}\n末尾\n`);
	await run("edit_file", { path: "big.txt", edits: [{ oldText: "末尾", newText: "结尾" }] });
	await writeFile(join(location, "one.txt"), "1");
	await writeFile(join(location, "two.txt"), "2");
	await run("write_file", { path: "one.txt", content: "一" });
	await run("write_file", { path: "two.txt", content: "二" });
	const listed = Object.fromEntries((await listTurnChanges(...ledger)).map((file) => [file.path, file.status]));
	assert.deepEqual(listed, { "big.txt": "irreversible", "one.txt": "ready", "two.txt": "ready" });
	const result = await undoTurnChanges(...ledger, [], ["two.txt"]);
	assert.equal(result.undone, 1);
	assert.equal(await readFile(join(location, "one.txt"), "utf8"), "一");
	assert.equal(await readFile(join(location, "two.txt"), "utf8"), "2");
	// 目标是已存在的目录时写入失败，账本里没有这一项。
	await mkdir(join(location, "目录"));
	await assert.rejects(run("write_file", { path: "目录", content: "x" }), /不是文件/);
	assert.equal((await listTurnChanges(...ledger)).length, 3);
});

test("路径：相对、绝对与上级目录都解析为本机绝对路径", () => {
	const root = join(tmpdir(), "ws");
	assert.equal(toolPath(root, "a/b.txt"), join(root, "a", "b.txt"));
	assert.equal(toolPath(root, "../x"), join(tmpdir(), "x"));
	assert.equal(toolPath(root, join(root, "c")), join(root, "c"));
	assert.throws(() => toolPath(root, "a\nb"), /路径无效/);
});
