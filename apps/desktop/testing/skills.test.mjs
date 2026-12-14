import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createLocalExtensions, readLocalExtensionPackage } from "../workbench/local-extensions.mjs";
import { commandPath, createSkills, readSkillSource } from "../workbench/skills.mjs";
import { approveWorkspace } from "../workbench/workspace.mjs";

const extensionSample = fileURLToPath(new URL("./fixtures/review-lines.flower-extension.json", import.meta.url));
const markdown = (name, description, body = "# 步骤\n\n1. 按说明处理。\n", extra = "") =>
	`---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}`;

async function setup(t) {
	const temporary = await mkdtemp(join(tmpdir(), "flower-skills-"));
	t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3 }));
	const profile = join(temporary, "profile");
	const project = join(temporary, "project");
	const unrelated = join(temporary, "unrelated");
	await Promise.all([mkdir(profile), mkdir(project), mkdir(unrelated)]);
	return {
		temporary,
		profile,
		project,
		workspace: await approveWorkspace(project),
		other: await approveWorkspace(unrelated),
	};
}

/** 写一个技能文件夹：SKILL.md 加给定的附带文件。 */
async function skillFolder(root, name, files = {}, description = `${name} 的说明`) {
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "SKILL.md"), markdown(name, description));
	for (const [path, text] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), text);
	}
}

test("文件夹技能装为个人技能：跳过缓存与链接，各工作区可用，模型按需读取附带文件", async (t) => {
	const { temporary, profile, workspace, other } = await setup(t);
	const source = join(temporary, "来源", "dws");
	await skillFolder(source, "dws", {
		"scripts/report.py": "print('日报')\n",
		"references/usage.md": "# 用法\n",
		"__pycache__/report.cpython-312.pyc": "x",
		"scripts/old.pyc": "x",
		".git/HEAD": "ref",
		"assets/logo.bin": Buffer.from([0, 1, 2, 255]),
	});
	if (process.platform !== "win32") await symlink(join(temporary, "来源"), join(source, "外部链接"));
	const read = await readSkillSource(source);
	assert.equal(read.id, "dws");
	assert.equal(read.fileCount, 4);
	assert.equal(read.skipped, process.platform === "win32" ? 3 : 4);

	const skills = createSkills({ directory: profile });
	const { skill, skipped } = await skills.install("personal", read);
	assert.equal(skipped, read.skipped);
	assert.equal(skill.place, "personal");
	assert.equal(skill.enabled, true);
	for (const scope of [workspace, other, undefined])
		assert.ok((await skills.available(scope)).some(({ id }) => id === "dws"));
	const detail = await skills.detail(workspace, skill.ref);
	assert.deepEqual(detail.files, ["assets/logo.bin", "references/usage.md", "scripts/report.py"]);
	assert.match(detail.body, /按说明处理/);
	await assert.rejects(skills.install("personal", read), /已有同名的个人技能「dws」/);

	const [tool] = await skills.tools(other);
	assert.equal(tool.name, "skill");
	assert.match(tool.description, /- dws：dws 的说明/);
	assert.deepEqual(tool.parameters.properties.skill.enum, ["dws", "skill-creator"]);
	const summary = (await tool.execute("call", { skill: "dws" })).content[0].text;
	assert.match(summary, /按说明处理/);
	assert.match(summary, new RegExp(`技能目录：${detail.location.replaceAll("\\", "\\\\")}`));
	assert.match(summary, /- scripts\/report\.py/);
	assert.equal(
		(await tool.execute("call", { skill: "dws", path: "scripts/report.py" })).content[0].text,
		"print('日报')\n",
	);
	for (const [path, pattern] of [
		["../来源/dws/SKILL.md", /相对路径/],
		[join(source, "SKILL.md"), /相对路径/],
		["assets/logo.bin", /UTF-8/],
		["scripts/missing.py", /没有 scripts\/missing\.py/],
	])
		await assert.rejects(tool.execute("call", { skill: "dws", path }), pattern);
	if (process.platform !== "win32") {
		const copied = join(detail.location, "越界");
		await symlink(temporary, copied);
		await assert.rejects(tool.execute("call", { skill: "dws", path: "越界/来源/dws/SKILL.md" }), /技能目录内/);
	}
	// 内置技能没有可执行文件。
	assert.match((await tool.execute("call", { skill: "skill-creator" })).content[0].text, /内置技能没有可执行文件/);

	await skills.setEnabled(undefined, skill.ref, false);
	assert.ok(!(await skills.available(workspace)).some(({ id }) => id === "dws"));
	await assert.rejects(tool.execute("call", { skill: "dws" }), /停用/);
	await skills.remove(undefined, skill.ref);
	assert.ok(!(await skills.list(workspace)).some(({ id }) => id === "dws"));
});

test("单个 Markdown 导入、超限与无效技能", async (t) => {
	const { temporary, profile } = await setup(t);
	const single = join(temporary, "周报.md");
	await writeFile(single, markdown("weekly-report", "草拟周报。", "# 周报\n", "allowed-tools: Bash\n"));
	const read = await readSkillSource(single);
	assert.equal(read.id, "weekly-report");
	const skills = createSkills({ directory: profile });
	const { skill } = await skills.install("personal", read);
	assert.deepEqual((await skills.detail(undefined, skill.ref)).files, []);

	const large = join(temporary, "large");
	await skillFolder(large, "large");
	await mkdir(join(large, "data"));
	for (let index = 0; index < 2001; index++) await writeFile(join(large, "data", `${index}.txt`), "x");
	await assert.rejects(readSkillSource(large), /技能「large」超过 2000 个文件或 50 MiB/);

	const empty = join(temporary, "empty");
	await mkdir(empty);
	await assert.rejects(readSkillSource(empty), /没有 SKILL\.md/);
	await writeFile(join(empty, "SKILL.md"), "# 没有头部\n");
	await assert.rejects(readSkillSource(empty), /YAML 头部/);
	await writeFile(join(empty, "SKILL.md"), markdown("x", "a".repeat(1025)));
	await assert.rejects(readSkillSource(empty), /1024/);
	await writeFile(join(empty, "SKILL.md"), markdown("x", "说明", "x".repeat(256 * 1024)));
	await assert.rejects(readSkillSource(empty), /256 KiB/);
	await assert.rejects(readSkillSource(join(temporary, "a.txt")), /ENOENT|技能/);
});

test("工作区 .claude/skills 不用导入即生效，停用只记在 Flower，同名覆盖个人技能", async (t) => {
	const { temporary, profile, project, workspace, other } = await setup(t);
	const skills = createSkills({ directory: profile });
	const personalSource = join(temporary, "personal-report");
	await skillFolder(personalSource, "report", {}, "个人版周报");
	const { skill: personal } = await skills.install("personal", await readSkillSource(personalSource));
	await skillFolder(
		join(project, ".claude", "skills", "report"),
		"report",
		{ "scripts/a.sh": "echo a\n" },
		"仓库版周报",
	);
	await skillFolder(join(project, ".claude", "skills", "lint"), "lint");
	await mkdir(join(project, ".claude", "skills", "空文件夹"));

	const listed = await skills.list(workspace);
	const pick = (ref) => listed.find((entry) => entry.ref === ref);
	assert.equal(pick("project:report").shadowedBy, undefined);
	assert.equal(pick(personal.ref).shadowedBy, "workspace");
	assert.deepEqual(
		(await skills.available(workspace)).map(({ id, place }) => [id, place]),
		[
			["lint", "project"],
			["report", "project"],
			["skill-creator", "builtin"],
		],
	);
	assert.deepEqual(
		(await skills.available(other)).map(({ id }) => id),
		["report", "skill-creator"],
	);
	const [tool] = await skills.tools(workspace);
	assert.match(tool.description, /report：仓库版周报/);
	assert.doesNotMatch(tool.description, /个人版周报/);
	const resolved = await skills.resolve(workspace, "report");
	assert.equal(resolved.location, ".claude/skills/report");
	assert.deepEqual(resolved.files, ["scripts/a.sh"]);

	// 停用工作区技能后，个人技能接替；文件保持原样。
	const before = await readFile(join(project, ".claude", "skills", "report", "SKILL.md"), "utf8");
	await skills.setEnabled(workspace, "project:report", false);
	assert.equal((await skills.resolve(workspace, "report")).description, "个人版周报");
	assert.equal(await readFile(join(project, ".claude", "skills", "report", "SKILL.md"), "utf8"), before);
	await assert.rejects(skills.remove(workspace, "project:report"), /只能停用|可以停用/);
	await assert.rejects(skills.detail(other, "project:report"), /不存在/);
	await skills.setEnabled(workspace, "project:report", true);
	assert.equal((await skills.resolve(workspace, "report")).description, "仓库版周报");

	// 复制为个人技能后，其他工作区也能用。
	const { skill: copied } = await skills.copyToPersonal(workspace, "project:lint");
	assert.equal(copied.place, "personal");
	assert.ok((await skills.available(other)).some(({ id }) => id === "lint"));

	// 表单新建：写进工作区 .claude/skills，或存为个人技能。
	const { skill: created } = await skills.create(workspace, {
		name: "invoice-check",
		description: "核对发票",
		body: "# 核对\n",
	});
	assert.equal(created.ref, "project:invoice-check");
	assert.match(await readFile(join(project, ".claude", "skills", "invoice-check", "SKILL.md"), "utf8"), /核对发票/);
	await assert.rejects(
		skills.create(workspace, { name: "lint", description: "重复", body: "x" }),
		/已有同名技能「lint」/,
	);
	await assert.rejects(skills.create("personal", { name: "Bad Name", description: "x", body: "x" }), /小写英文/);
	await assert.rejects(skills.create("personal", { name: "ok", description: "", body: "x" }), /说明/);
	await assert.rejects(skills.create("personal", { name: "ok", description: "x", body: " " }), /正文/);
});

test("编辑保留 YAML 头的其他字段，改名后标识随之改变；内置技能不能编辑", async (t) => {
	const { temporary, profile } = await setup(t);
	const skills = createSkills({ directory: profile });
	const source = join(temporary, "Claude 技能");
	await mkdir(source);
	await writeFile(
		join(source, "SKILL.md"),
		markdown("helper", "原说明", "# 原正文\n", "allowed-tools: Bash\nmetadata:\n  version: 2\n"),
	);
	const { skill } = await skills.install("personal", await readSkillSource(source));
	const updated = await skills.update(undefined, skill.ref, {
		name: "helper-v2",
		description: "新的\n说明",
		body: "# 新正文\r\n",
	});
	assert.equal(updated.id, "helper-v2");
	assert.equal(updated.description, "新的 说明");
	const { location } = await skills.detail(undefined, skill.ref);
	const text = await readFile(join(location, "SKILL.md"), "utf8");
	assert.match(
		text,
		/^---\nname: helper-v2\ndescription: 新的 说明\nallowed-tools: Bash\nmetadata:\n {2}version: 2\n---\n# 新正文\n$/,
	);
	assert.deepEqual(
		(await skills.available()).map(({ id }) => id),
		["helper-v2", "skill-creator"],
	);
	const builtin = (await skills.list()).find(({ place }) => place === "builtin");
	assert.equal(builtin.id, "skill-creator");
	await assert.rejects(skills.update(undefined, builtin.ref, { name: "x", description: "x", body: "x" }), /内置/);
	await skills.setEnabled(undefined, builtin.ref, false);
	assert.deepEqual(
		(await skills.available()).map(({ id }) => id),
		["helper-v2"],
	);
});

test("升级前按工作区导入的技能迁到技能目录：范围、启用状态与令牌不变，可重复执行", async (t) => {
	const { profile, workspace, other } = await setup(t);
	const extension = await readLocalExtensionPackage(extensionSample);
	const legacy = (workspaceId, enabled, token, name) => ({
		workspaceId,
		enabled,
		token,
		manifest: { kind: "skill", schemaVersion: 1, id: name, name, description: `${name} 说明`, body: `# ${name}\n` },
	});
	const stored = {
		schemaVersion: 1,
		entries: [
			legacy(workspace.id, true, "11111111-1111-4111-8111-111111111111", "weekly-report"),
			legacy(other.id, false, "22222222-2222-4222-8222-222222222222", "daily-note"),
			{ workspaceId: workspace.id, enabled: true, token: "33333333-3333-4333-8333-333333333333", manifest: extension },
		],
	};
	await writeFile(join(profile, "local-extensions.json"), JSON.stringify(stored));
	const extensions = createLocalExtensions(profile);
	// 迁移前旧技能也不再作为扩展列出或提供给模型。
	assert.deepEqual(
		(await extensions.list(workspace.id)).map(({ id }) => id),
		[extension.id],
	);
	assert.deepEqual(
		(await extensions.tools(workspace)).map(({ name }) => name),
		["flower_extension_review_lines"],
	);
	const skills = createSkills({ directory: profile });
	assert.equal(await skills.migrate(extensions), 2);
	const resolved = await skills.resolve(workspace, "weekly-report", undefined, "11111111-1111-4111-8111-111111111111");
	assert.equal(resolved.body, "# weekly-report\n");
	assert.ok(!(await skills.available(other)).some(({ id }) => id === "weekly-report"));
	const daily = (await skills.list(other)).find(({ id }) => id === "daily-note");
	assert.deepEqual([daily.place, daily.enabled], ["stored", false]);
	assert.deepEqual(await extensions.legacySkills(), []);
	assert.deepEqual(
		(await extensions.list(workspace.id)).map(({ id }) => id),
		[extension.id],
	);
	assert.equal(await skills.migrate(extensions), 0);
	// 写入技能记录后、清理旧记录前中断：重跑时不重复迁移，只补清理。
	await writeFile(join(profile, "local-extensions.json"), JSON.stringify(stored));
	assert.equal(await skills.migrate(extensions), 0);
	assert.deepEqual(await extensions.legacySkills(), []);
	assert.equal((await skills.list(workspace)).filter(({ id }) => id === "weekly-report").length, 1);
	const ref = (await skills.list(workspace)).find(({ id }) => id === "weekly-report").ref;
	await skills.remove(workspace, ref);
	assert.ok(!(await skills.list(workspace)).some(({ id }) => id === "weekly-report"));
});

test("从来源同步的技能可重新同步覆盖，来源不存在时保留副本", async (t) => {
	const { temporary, profile } = await setup(t);
	const skills = createSkills({ directory: profile });
	const source = join(temporary, "home", ".claude", "skills", "craft");
	await skillFolder(source, "craft", { "templates/a.md": "A\n" });
	const first = await skills.syncFrom(source, "WSL（Ubuntu）");
	assert.equal(first.updated, false);
	assert.deepEqual(first.skill.origin, { source: "WSL（Ubuntu）" });
	assert.equal((await skills.syncState()).origins.get(source), "craft");
	await writeFile(join(source, "SKILL.md"), markdown("craft", "改过的说明"));
	await writeFile(join(source, "templates", "b.md"), "B\n");
	const second = await skills.syncFrom(source, "WSL（Ubuntu）");
	assert.equal(second.updated, true);
	assert.equal(second.skill.ref, first.skill.ref);
	const detail = await skills.detail(undefined, first.skill.ref);
	assert.equal(detail.description, "改过的说明");
	assert.deepEqual(detail.files, ["templates/a.md", "templates/b.md"]);
	await rm(join(temporary, "home"), { recursive: true });
	await assert.rejects(skills.resync(first.skill.ref), /来源已不存在/);
	assert.equal((await skills.detail(undefined, first.skill.ref)).description, "改过的说明");
	const local = (await skills.create("personal", { name: "local", description: "本机", body: "x" })).skill;
	await assert.rejects(skills.resync(local.ref), /不是从 Claude Code 同步来的/);
});

test("技能目录按工作区的命令环境换算", () => {
	assert.equal(
		commandPath("C:\\Users\\a\\AppData\\Roaming\\Flower\\skills\\x", "\\\\wsl.localhost\\Ubuntu\\home\\a\\repo"),
		"/mnt/c/Users/a/AppData/Roaming/Flower/skills/x",
	);
	assert.equal(commandPath("C:\\Users\\a\\skills\\x", "D:\\repo"), "C:\\Users\\a\\skills\\x");
	assert.equal(commandPath("/home/a/skills/x", "/home/a/repo"), "/home/a/skills/x");
});

test("工作区已有 100 个以上技能文件夹时，新建到工作区仍返回刚写入的技能", async (t) => {
	const { profile, project, workspace } = await setup(t);
	const base = join(project, ".claude", "skills");
	for (let index = 0; index < 100; index++) {
		const name = `a-${String(index).padStart(3, "0")}`;
		await skillFolder(join(base, name), name);
	}
	const skills = createSkills({ directory: profile });
	const { skill } = await skills.create(workspace, { name: "zz-last", description: "排在最后。", body: "# 最后\n" });
	assert.deepEqual([skill.ref, skill.id, skill.place, skill.enabled], ["project:zz-last", "zz-last", "project", true]);
	assert.match(await readFile(join(base, "zz-last", "SKILL.md"), "utf8"), /排在最后/);
});

test("工作区技能按签名缓存：文件夹与 SKILL.md 未变时不重读，改动、增删与启停立即生效，各实例缓存独立", async (t) => {
	const { profile, project, workspace } = await setup(t);
	const base = join(project, ".claude", "skills");
	const file = join(base, "lint", "SKILL.md");
	const stamp = new Date("2026-01-01T00:00:00Z");
	await skillFolder(join(base, "lint"), "lint", {}, "第一版");
	await utimes(file, stamp, stamp);
	const main = createSkills({ directory: profile });
	const worker = createSkills({ directory: profile });
	const projectRows = async (skills) =>
		(await skills.list(workspace))
			.filter(({ place }) => place === "project")
			.map(({ id, description, enabled, error }) => [id, error ?? description, enabled]);
	assert.deepEqual(await projectRows(main), [["lint", "第一版", true]]);

	// 内容改了，但修改时间与大小都没变：签名相同，沿用缓存，说明没有重读 SKILL.md。
	await writeFile(file, markdown("lint", "第二版"));
	await utimes(file, stamp, stamp);
	assert.deepEqual(await projectRows(main), [["lint", "第一版", true]]);
	// 另一个实例（Main 与 worker 各一个）有自己的缓存，读到文件现状。
	assert.deepEqual(await projectRows(worker), [["lint", "第二版", true]]);

	// 修改时间变化后重读；启停只改记录，从缓存条目重新标出。
	await utimes(file, stamp, new Date("2026-01-01T00:00:01Z"));
	assert.deepEqual(await projectRows(main), [["lint", "第二版", true]]);
	await main.setEnabled(workspace, "project:lint", false);
	assert.deepEqual(await projectRows(main), [["lint", "第二版", false]]);
	assert.deepEqual(await projectRows(worker), [["lint", "第二版", false]]);
	await main.setEnabled(workspace, "project:lint", true);

	// 增删技能文件夹、SKILL.md 改坏再修好，下一次读取都反映出来。
	await skillFolder(join(base, "review"), "review");
	assert.deepEqual(await projectRows(main), [
		["lint", "第二版", true],
		["review", "review 的说明", true],
	]);
	await writeFile(join(base, "review", "SKILL.md"), "没有头部");
	assert.match((await projectRows(main))[1][1], /YAML 头部/);
	await writeFile(join(base, "review", "SKILL.md"), markdown("review", "修好了"));
	assert.deepEqual((await projectRows(main))[1], ["review", "修好了", true]);
	await rm(join(base, "lint"), { recursive: true });
	assert.deepEqual(await projectRows(main), [["review", "修好了", true]]);
	await rm(base, { recursive: true });
	assert.deepEqual(await projectRows(main), []);
});
