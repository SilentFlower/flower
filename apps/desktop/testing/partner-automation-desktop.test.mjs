import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/** 一次模型请求的系统提示、最近一条用户消息、最后一条消息与本次的工具定义。 */
function callOf(messages, tools) {
	return {
		system: textOf(messages.find(({ role }) => role === "system" || role === "developer")),
		user: textOf(messages.findLast(({ role }) => role === "user")),
		last: messages.at(-1),
		tools: Object.fromEntries(tools.map(({ function: spec }) => [spec.name, spec])),
	};
}

async function until(check, label = "等待条件超时") {
	const deadline = Date.now() + 30000;
	for (;;) {
		const result = await check();
		if (result) return result;
		if (Date.now() > deadline) throw new Error(label);
		await delay(30);
	}
}

const reviewer = {
	name: "小审",
	intro: "审查改动",
	persona: "说话简洁，先列问题再给建议。",
	writeMode: "auto",
	template: "review",
	avatar: { preset: "a01" },
};

const plan = {
	title: "发版说明",
	prompt: "整理本周的发版说明",
	frequency: "daily",
	time: "03:00",
	weekday: 0,
	writeMode: "auto",
};

test("伙伴执行自动化：用它的身份、模型、专属技能与资料，运行中写它的笔记；不算和它的对话；删伙伴后暂停", {
	timeout: 90000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-partner-automation-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const manual = join(root, "发布手册.md");
	await writeFile(manual, "# 发布手册\n\n发版前先核对变更清单，暗号海盐。\n");
	// 主服务回答 Flower 执行的运行；快速服务只给选了它的伙伴用。
	const main = [];
	const fast = [];
	let fastReply = () => ({ text: "已整理。" });
	const primary = await startMockModel({
		attachmentReply(messages, tools) {
			main.push(callOf(messages, tools));
			return { text: "已整理。" };
		},
	});
	const secondary = await startMockModel({
		model: "fast-model",
		attachmentReply(messages, tools) {
			const call = callOf(messages, tools);
			fast.push(call);
			return fastReply(call);
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await primary.close();
		await secondary.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "快速服务",
		baseUrl: secondary.baseUrl,
		modelId: "fast-model",
		apiKey: "",
	});
	await api.saveModel({ serviceId: "", name: "主服务", baseUrl: primary.baseUrl, modelId: "local-test", apiKey: "" });
	const fastService = (await api.state()).modelServices.find(({ name }) => name === "快速服务");
	const finished = (id) =>
		until(
			async () =>
				(await api.automationState()).runs.find(
					(run) => run.id === id && !["queued", "starting", "running", "cancelling"].includes(run.status),
				),
			"自动化运行没有结束",
		);

	// 一、伙伴 A：自动编辑、固定快速服务、有专属技能与参考资料；之后建的 B 排在侧栏最上。
	const alpha = await api.savePartner({ ...reviewer, model: { serviceId: fastService.id, modelId: "fast-model" } });
	await api.createPartnerSkill(alpha.id, { name: "release-notes", description: "发版说明写法", body: "# 发版说明\n" });
	desktop.choose([manual]);
	assert.deepEqual((await api.addPartnerKnowledge(alpha.id)).errors, []);
	await api.savePartner({ ...reviewer, name: "小测", template: "test", avatar: { preset: "a02" }, model: null });
	desktop.choose(workspace);
	await api.chooseWorkspace();
	const workspaceId = (await api.state()).draft.workspaceId;
	const order = async () => (await api.state()).partners.map(({ name }) => name);
	assert.deepEqual(await order(), ["小测", "小审"]);

	// 二、技能按执行者列出与复核；执行者不存在时拒绝。
	const skillIds = async (partner) => (await api.automationSkills(workspaceId, partner)).map(({ id }) => id);
	assert.ok((await skillIds(alpha.id)).includes("release-notes"));
	assert.ok(!(await skillIds()).includes("release-notes"));
	assert.ok(!(await skillIds("00000000-0000-4000-8000-000000000000")).includes("release-notes"));
	await assert.rejects(
		api.saveAutomation(undefined, { ...plan, workspaceId, partner: "00000000-0000-4000-8000-000000000000" }),
		/执行这项自动化的伙伴已删除，请重新选择。/,
	);
	await assert.rejects(
		api.saveAutomation(undefined, { ...plan, workspaceId, skill: "release-notes" }),
		/技能已停用或安装状态已变化/,
	);
	const id = await api.saveAutomation(undefined, { ...plan, workspaceId, partner: alpha.id, skill: "release-notes" });

	// 三、立即执行：发往快速服务，带它的身份、笔记说明、专属技能与资料；写笔记成功，写偏好被拒。
	const receipts = [];
	fastReply = ({ last }) => {
		if (last.role === "tool") receipts.push(textOf(last));
		if (receipts.length === 0)
			return { toolCall: { name: "memory", args: { action: "save", text: "发版前先核对变更清单" } } };
		if (receipts.length === 1)
			return {
				toolCall: {
					name: "memory",
					args: { action: "save", scope: "workspace", text: "用户喜欢短说明", evidence: "整理本周的发版说明" },
				},
			};
		return { text: "已整理。" };
	};
	const run = await api.runAutomation(id);
	assert.equal((await finished(run)).status, "succeeded");
	assert.equal(main.length, 0);
	const own = fast[0];
	assert.match(own.system, /【伙伴身份】在这条对话里，你是用户的伙伴「小审」：审查改动。/);
	assert.match(own.system, /直接用 save 记到你的笔记（scope=partner）/);
	assert.match(own.tools.skill.description, /- release-notes：发版说明写法/);
	assert.match(own.tools.knowledge.description, /- 发布手册\.md（Markdown，\d+ 字）/);
	// 计划选的是它的专属技能：这一轮首条用户消息带上专属技能的正文。
	assert.match(own.user, /整理本周的发版说明/);
	assert.match(own.user, /【本轮所选工作流技能资料】\nrelease-notes\n发版说明写法/);
	assert.match(receipts[0], /p1/);
	assert.match(receipts[1], /自动化运行只能查看记忆/);
	assert.deepEqual(
		(await api.partnerNotes(alpha.id)).entries.map(({ entry, text }) => [entry, text]),
		[["p1", "发版前先核对变更清单"]],
	);
	const ledger = JSON.parse(await readFile(join(root, "profile", "local-workbench", "automation.json"), "utf8"));
	assert.equal(ledger.runs.find((entry) => entry.id === run).partner, alpha.id);
	const session = (await api.state()).sessions.find((entry) => entry.id === run);
	assert.deepEqual([session.partner.name, session.archived], ["小审", true]);

	// 四、不算和它的对话：侧栏顺序不变、对话数为 0；取消归档后点它也不打开这条。
	assert.deepEqual(await order(), ["小测", "小审"]);
	assert.equal((await api.listPartners()).partners.find((entry) => entry.id === alpha.id).chats.count, 0);
	await api.manageSidebar("session", run, "archive", false);
	const opened = await api.openPartnerChat(alpha.id);
	assert.notEqual(opened.session, run);
	assert.equal((await api.state()).draft.partner.name, "小审");

	// 五、删除 A：计划暂停、执行者保留；启用、立即执行与原样保存被拒；改选 Flower 后可以启用，按 Flower 执行。
	await api.removePartner(alpha.id);
	const paused = (await api.automationState()).plans.find((entry) => entry.id === id);
	assert.deepEqual([paused.enabled, paused.partner], [false, alpha.id]);
	await assert.rejects(api.enableAutomation(id, true), /执行这项自动化的伙伴已删除/);
	await assert.rejects(api.runAutomation(id), /执行这项自动化的伙伴已删除/);
	await assert.rejects(api.saveAutomation(id, { ...plan, workspaceId, partner: alpha.id }), /伙伴已删除/);
	await api.saveAutomation(id, { ...plan, workspaceId });
	await api.enableAutomation(id, true);
	const again = await api.runAutomation(id);
	assert.equal((await finished(again)).status, "succeeded");
	assert.equal(main.length, 1);
	assert.doesNotMatch(main[0].system, /伙伴身份|你的笔记/);
	assert.equal(main[0].tools.knowledge, undefined);
	const saved = JSON.parse(await readFile(join(root, "profile", "local-workbench", "automation.json"), "utf8"));
	assert.equal(
		Object.hasOwn(
			saved.plans.find((entry) => entry.id === id),
			"partner",
		),
		false,
	);
	assert.equal(
		Object.hasOwn(
			saved.runs.find((entry) => entry.id === again),
			"partner",
		),
		false,
	);
	assert.equal((await api.state()).sessions.find((entry) => entry.id === again).partner, undefined);
});
