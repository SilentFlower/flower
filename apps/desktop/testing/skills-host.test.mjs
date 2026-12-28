import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { approveWorkspace } from "../workbench/workspace.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

async function skillFolder(root, name, description, files = {}) {
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name} 工作流\n`);
	for (const [path, text] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), text);
	}
}

async function until(check, label) {
	for (let i = 0; i < 300; i++) {
		const result = await check();
		if (result) return result;
		await delay(30);
	}
	throw new Error(label);
}

test("技能经真实 Main 与工作进程：旧技能迁移后计划照常运行，个人技能跨工作区，工作区覆盖，模型读附带文件，同步 Claude Code 技能", {
	timeout: 90000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-skills-host-"));
	const first = join(root, "甲工作区");
	const second = join(root, "乙工作区");
	await Promise.all([mkdir(first), mkdir(second)]);
	const firstWorkspace = await approveWorkspace(first);
	// 0.1.11 的资料：按工作区导入的 Markdown 技能存在 local-extensions.json。
	const store = join(root, "profile", "local-workbench");
	await mkdir(store, { recursive: true });
	const legacyToken = randomUUID();
	await writeFile(
		join(store, "local-extensions.json"),
		JSON.stringify({
			schemaVersion: 1,
			entries: [
				{
					workspaceId: firstWorkspace.id,
					enabled: true,
					token: legacyToken,
					manifest: {
						kind: "skill",
						schemaVersion: 1,
						id: "weekly-report",
						name: "weekly-report",
						description: "草拟周报。",
						body: "# 周报工作流\n",
					},
				},
			],
		}),
	);
	// Harness 的主目录就是 profile：放一个 Claude Code 个人技能。
	const claude = join(root, "profile", ".claude", "skills", "craft");
	await skillFolder(claude, "craft", "做幻灯片。", { "templates/a.md": "A\n" });

	const requests = [];
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${JSON.stringify(last.content)}` };
			const prompt = JSON.stringify(messages.findLast(({ role }) => role === "user").content);
			requests.push({ prompt, messages });
			if (prompt.includes("读取脚本"))
				return { toolCall: { name: "skill", args: { skill: "dws", path: "scripts/report.py" } } };
			if (prompt.includes("旧工具")) return { toolCall: { name: "flower_skill_weekly_report", args: {} } };
			return { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "本机回环", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	const finish = async (session, record) => {
		const event = await desktop.event((item) => item.type === "terminal" && item.requestId === record.requestId);
		assert.equal(event.status, "succeeded", event.failure?.message);
		return (await desktop.api.history(session)).find(({ requestId }) => requestId === record.requestId);
	};

	// 迁移：旧技能留在原工作区，标识不变；local-extensions.json 不再含技能。
	desktop.choose(first);
	const sessionA = await api.chooseWorkspace();
	const listedA = (await api.listSkills(sessionA)).skills;
	const legacy = listedA.find(({ id }) => id === "weekly-report");
	assert.deepEqual([legacy.place, legacy.enabled], ["stored", true]);
	assert.doesNotMatch(await readFile(join(store, "local-extensions.json"), "utf8"), /weekly-report/);
	assert.ok(!(await api.listSkills()).skills.some(({ id }) => id === "weekly-report"));

	// 选用迁移后技能的计划照常运行，技能正文随本轮消息发出。
	const workspaceId = (await api.state()).draft.workspaceId;
	const plan = await api.saveAutomation(undefined, {
		title: "周报",
		workspaceId,
		prompt: "整理本周周报",
		frequency: "daily",
		time: "03:00",
		weekday: 0,
		writeMode: "read",
		skill: "weekly-report",
	});
	const run = await api.runAutomation(plan);
	await until(
		async () => (await api.automationState()).runs.find(({ id, status }) => id === run && status === "succeeded"),
		"计划没有成功。",
	);
	const planned = requests.find(({ prompt }) => prompt.includes("整理本周周报"));
	assert.match(JSON.stringify(planned.messages.at(-1).content), /本轮所选工作流技能资料.*周报工作流/);

	// 从文件夹导入为个人技能：确认框可选范围，写明跳过的缓存。
	const source = join(root, "来源", "dws");
	await skillFolder(source, "dws", "钉钉日报。", {
		"scripts/report.py": "print('日报')\n",
		"__pycache__/report.pyc": "x",
	});
	desktop.choose(source);
	desktop.confirm(0);
	const imported = await api.importSkillFolder(sessionA);
	assert.deepEqual([imported.place, imported.skipped], ["personal", 1]);
	const prompt = desktop.prompts.at(-1);
	assert.deepEqual(prompt.buttons, ["装为个人技能", "装到「甲工作区」", "取消"]);
	assert.match(prompt.detail, /共 2 个文件，跳过 1 项/);

	// 乙工作区：个人技能可用，甲的旧技能不可用；模型读取附带文件。
	desktop.choose(second);
	const sessionB = await api.chooseWorkspace();
	assert.deepEqual(
		(await api.composerSkills(sessionB)).map(({ id, place }) => [id, place]),
		[
			["dws", "personal"],
			["skill-creator", "builtin"],
		],
	);
	const read = await finish(sessionB, await api.submit(sessionB, "读取脚本"));
	assert.ok(read.steps.some(({ toolName }) => toolName === "skill"));
	assert.match(read.text, /print\('日报'\)/);
	assert.ok(fixture.observations.tools.at(-1).includes("skill"));

	// 历史里有已不存在的旧技能工具调用时，下一轮照常发出。
	await finish(sessionB, await api.submit(sessionB, "旧工具"));
	await finish(sessionB, await api.submit(sessionB, "继续"));

	// 工作区 .claude/skills 覆盖同名个人技能。
	await skillFolder(join(second, ".claude", "skills", "dws"), "dws", "仓库版日报。");
	assert.equal((await api.composerSkills(sessionB)).find(({ id }) => id === "dws").place, "project");
	assert.equal((await api.listSkills(sessionB)).skills.find(({ ref }) => ref === imported.ref).shadowedBy, "workspace");
	const detail = await api.skillDetail(sessionB, "project:dws");
	assert.equal(detail.description, "仓库版日报。");
	await api.openSkillFolder(sessionB, "project:dws");
	assert.equal(desktop.openedPaths.at(-1), join(second, ".claude", "skills", "dws"));

	// 表单新建到工作区，再复制为个人技能。
	const created = await api.createSkill(sessionB, "workspace", {
		name: "invoice-check",
		description: "核对发票。",
		body: "# 核对\n",
	});
	assert.equal(created.ref, "project:invoice-check");
	await stat(join(second, ".claude", "skills", "invoice-check", "SKILL.md"));
	await assert.rejects(api.createSkill(sessionB, "workspace", { name: "dws", description: "x", body: "x" }), /同名/);
	assert.equal((await api.copySkillToPersonal(sessionB, created.ref)).place, "personal");

	// 从 Claude Code 同步：新技能复制为个人技能，再次同步覆盖。
	const preview = await api.claudeSkillPreview();
	const craft = preview.find(({ name }) => name === "craft");
	assert.deepEqual([craft.source, craft.status], ["本机", "new"]);
	assert.deepEqual(await api.importClaudeSkills([craft.key]), { added: ["craft"], updated: [], errors: [] });
	assert.equal((await api.claudeSkillPreview()).find(({ name }) => name === "craft").status, "synced");
	await skillFolder(claude, "craft", "做幻灯片，含导出。");
	assert.deepEqual(await api.importClaudeSkills([craft.key]), { added: [], updated: ["craft"], errors: [] });
	assert.deepEqual(await api.importClaudeSkills(["missing"]), {
		added: [],
		updated: [],
		errors: ["有来源已变化，请重新打开同步。"],
	});
	const synced = (await api.listSkills()).skills.find(({ id }) => id === "craft");
	assert.deepEqual([synced.description, synced.origin], ["做幻灯片，含导出。", { source: "本机" }]);

	// 选用个人技能：本轮消息带上技能目录与附带文件。
	const selected = await finish(sessionB, await api.submit(sessionB, "用幻灯片技能", false, "craft"));
	assert.equal(selected.skill, "craft");
	const note = JSON.stringify(
		requests.findLast(({ prompt }) => prompt.includes("用幻灯片技能")).messages.at(-1).content,
	);
	assert.match(note, /做幻灯片，含导出。/);
	assert.match(note, /技能目录：.*local-workbench.*skills/);
	assert.match(note, /- templates\/a\.md/);

	// 重启：不重复迁移，个人技能仍在。
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.deepEqual(
		(await api.listSkills()).skills.filter(({ place }) => place === "personal").map(({ id }) => id),
		["dws", "invoice-check", "craft"],
	);
});
