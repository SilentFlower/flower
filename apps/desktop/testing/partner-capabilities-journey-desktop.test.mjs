import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

/** 一次模型请求：系统提示、最近一条用户消息、最后一条消息、最近用户消息之后的工具结果与本次的工具定义。 */
function callOf(messages, tools) {
	const user = messages.findLastIndex(({ role }) => role === "user");
	return {
		system: textOf(messages.find(({ role }) => role === "system" || role === "developer")),
		user: textOf(messages[user]),
		last: messages.at(-1),
		results: messages
			.slice(user + 1)
			.filter(({ role }) => role === "tool")
			.map(textOf),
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

// 与模板库「代码审查」「测试」预填的名字、简介、权限与头像相同（人设从简）；模板库的界面由 verify-partners 覆盖。
const templates = {
	review: {
		template: "review",
		name: "代码审查",
		intro: "审查改动，指出问题与风险",
		writeMode: "read",
		avatar: { preset: "a01" },
	},
	test: {
		template: "test",
		name: "测试",
		intro: "写测试、跑测试、定位失败",
		writeMode: "auto",
		avatar: { preset: "a02" },
	},
};
const save = (text) => ({ toolCall: { name: "memory", args: { action: "save", text } } });
const notesOf = async (api, id) => (await api.partnerNotes(id)).entries.map(({ entry, text }) => [entry, text]);

// 父任务整体验收：同一位伙伴按验收顺序走一遍——专属技能与参考资料、执行自动化、被 Flower 委派、撤销整理，重启后都在。
test("伙伴能力整体：同一位伙伴带着专属技能与参考资料执行自动化、被 Flower 委派，撤销整理后两处记的笔记都回来，重启后都在", {
	timeout: 120000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-partner-capabilities-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const manual = join(root, "评审规范.md");
	await writeFile(manual, "# 评审规范\n\n合并前必须跑一遍 lint，暗号青柠。\n");
	// 主服务回答 Flower 与「测试」（没选模型）；快速服务只给选了它的「代码审查」用。
	const main = [];
	const fast = [];
	let tidyReply;
	const primary = await startMockModel({
		attachmentReply(messages, tools) {
			const call = callOf(messages, tools);
			main.push(call);
			if (call.last.role === "tool") return { text: `Flower 收到：${textOf(call.last).split("\n").at(-1)}` };
			if (call.user.includes("交给代码审查"))
				return { toolCall: { name: "ask_partner", args: { partner: "代码审查", task: "查一下评审规范里的暗号" } } };
			return { text: "好的。" };
		},
		tidyReply: (body) => tidyReply(body),
	});
	const secondary = await startMockModel({
		model: "fast-model",
		attachmentReply(messages, tools) {
			const call = callOf(messages, tools);
			fast.push(call);
			// 自动化：先记一条笔记再答完。
			if (call.user.includes("审查今天的改动"))
				return call.results.length === 0 ? save("改动先看边界条件") : { text: "审查完了。" };
			// 被委派：先查参考资料，再把查到的记成笔记，最后回复。
			if (call.user === "查一下评审规范里的暗号") {
				if (call.results.length === 0) return { toolCall: { name: "knowledge", args: { query: "暗号" } } };
				if (call.results.length === 1) return save("评审规范的暗号是青柠");
				return { text: "暗号是青柠。" };
			}
			return { text: "好的。" };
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
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const workspaceId = (await api.state()).draft.workspaceId;

	// 一、从模板建两位伙伴；代码审查选快速服务的模型，加专属技能与参考资料。
	const reviewer = await api.savePartner({
		...templates.review,
		persona: "你擅长代码审查。",
		model: { serviceId: fastService.id, modelId: "fast-model" },
	});
	const tester = await api.savePartner({ ...templates.test, persona: "你擅长测试。", model: null });
	await api.createPartnerSkill(reviewer.id, {
		name: "review-checklist",
		description: "审查清单",
		body: "# 审查清单\n\n先看边界条件。\n",
	});
	desktop.choose([manual]);
	assert.deepEqual((await api.addPartnerKnowledge(reviewer.id)).errors, []);

	// 二、代码审查执行一项自动化：发往它的模型，带它的身份、选用的专属技能与查阅参考资料；运行里记的笔记进它的笔记。
	const plan = await api.saveAutomation(undefined, {
		title: "每日审查",
		prompt: "审查今天的改动",
		frequency: "daily",
		time: "03:00",
		weekday: 0,
		writeMode: "read",
		workspaceId,
		partner: reviewer.id,
		skill: "review-checklist",
	});
	const run = await api.runAutomation(plan);
	const ran = await until(
		async () =>
			(await api.automationState()).runs.find(
				(entry) => entry.id === run && !["queued", "starting", "running", "cancelling"].includes(entry.status),
			),
		"自动化运行没有结束",
	);
	assert.equal(ran.status, "succeeded");
	assert.equal(main.length, 0, "自动化不走 Flower 的模型");
	const automation = fast[0];
	assert.match(automation.system, /【伙伴身份】在这条对话里，你是用户的伙伴「代码审查」/);
	assert.match(automation.user, /【本轮所选工作流技能资料】\nreview-checklist\n审查清单/);
	assert.match(automation.tools.knowledge.description, /- 评审规范\.md（Markdown，\d+ 字）/);
	assert.deepEqual(await notesOf(api, reviewer.id), [["p1", "改动先看边界条件"]]);

	// 三、Flower 把一件查资料的事交给它：它那边带着自己的身份、自动化里记的笔记、专属技能与参考资料，查到后记笔记，回复交回 Flower。
	const asked = await api.submit(session, "把这件事交给代码审查：查评审规范");
	const terminal = await desktop.event(
		(event) => event.requestId === asked.requestId && event.type === "terminal",
		30000,
	);
	assert.equal(terminal.status, "succeeded");
	const flower = main[0];
	assert.doesNotMatch(flower.system, /伙伴身份|你的笔记/);
	assert.deepEqual([...flower.tools.ask_partner.parameters.properties.partner.enum].sort(), ["代码审查", "测试"].sort());
	const delegated = fast.find(({ user, results }) => user === "查一下评审规范里的暗号" && results.length === 0);
	assert.match(delegated.system, /【伙伴身份】在这条对话里，你是用户的伙伴「代码审查」/);
	assert.match(delegated.system, /【委派】这条对话里的消息是「Flower」在与用户的对话中交给你的事/);
	assert.match(delegated.system, /【你的笔记】[^\n]*\n- p1 改动先看边界条件/);
	assert.match(delegated.tools.skill.description, /- review-checklist：审查清单/);
	assert.match(delegated.tools.knowledge.description, /- 评审规范\.md/);
	assert.equal(delegated.tools.ask_partner, undefined);
	const looked = fast.find(({ user, results }) => user === "查一下评审规范里的暗号" && results.length === 1);
	assert.match(looked.results[0], /《评审规范\.md》 offset=\d+\n[\s\S]*暗号青柠/);
	assert.deepEqual(await notesOf(api, reviewer.id), [
		["p1", "改动先看边界条件"],
		["p2", "评审规范的暗号是青柠"],
	]);
	const [row] = await api.history(session);
	assert.match(row.text, /Flower 收到：暗号是青柠。/);
	const step = row.steps.find(({ toolName }) => toolName === "ask_partner");
	const record = await api.delegationHistory(session, step.toolCallId);
	assert.deepEqual(
		[record.partner.name, record.rows.map(({ input, text }) => [input, text])],
		["代码审查", [["查一下评审规范里的暗号", "暗号是青柠。"]]],
	);

	// 四、另一位伙伴「测试」的私聊：没有代码审查的技能、资料与笔记，「交给伙伴」只列代码审查。
	const opened = await api.openPartnerChat(tester.id);
	const chat = await api.submit(opened.session, "你好");
	await desktop.event((event) => event.requestId === chat.requestId && event.type === "terminal", 30000);
	const own = main.at(-1);
	assert.match(own.system, /【伙伴身份】在这条对话里，你是用户的伙伴「测试」/);
	assert.doesNotMatch(own.system, /改动先看边界条件|评审规范的暗号/);
	assert.doesNotMatch(own.tools.skill?.description ?? "", /review-checklist/);
	assert.equal(own.tools.knowledge, undefined);
	assert.deepEqual(own.tools.ask_partner.parameters.properties.partner.enum, ["代码审查"]);

	// 五、重启后整理把两条合成更短的一条（变长会被丢弃）；按整理前那一版恢复（伙伴页的「撤销整理」）后，自动化与委派里记的笔记都回来。
	tidyReply = (body) =>
		body.includes("改动先看边界条件")
			? { text: JSON.stringify({ notes: ["改动先看边界条件，规范暗号青柠"] }) }
			: { text: JSON.stringify({ notes: [] }) };
	await desktop.restart();
	await desktop.state((state) => state.ready);
	const { tidy } = await until(async () => {
		const notes = await api.partnerNotes(reviewer.id);
		return notes.tidy && notes;
	}, "重启后整理代码审查的笔记");
	assert.equal(primary.observations.tidy.length, 1, "只整理有 2 条以上笔记的代码审查");
	assert.deepEqual([tidy.before, tidy.after], [2, 1]);
	assert.deepEqual(await notesOf(api, reviewer.id), [["p3", "改动先看边界条件，规范暗号青柠"]]);
	const undone = await api.restorePartnerNotes(reviewer.id, tidy.version);
	assert.deepEqual(
		undone.entries.map(({ entry, text }) => [entry, text]),
		[
			["p1", "改动先看边界条件"],
			["p2", "评审规范的暗号是青柠"],
		],
	);
	assert.equal(undone.tidy, undefined, "撤销后不再显示「撤销整理」");
	assert.deepEqual(
		(await api.partnerNoteVersions(reviewer.id)).versions
			.slice(0, 2)
			.map(({ reason, entries }) => [reason, entries.length]),
		[
			["restore", 1],
			["tidy", 2],
		],
	);

	// 六、再重启：专属技能、参考资料、自动化计划与运行、往来记录与撤销后的笔记都在；当天不再整理。
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.deepEqual(
		(await api.partnerSkills(reviewer.id)).skills.map(({ id, place }) => [id, place]),
		[["review-checklist", "partner"]],
	);
	assert.deepEqual(
		(await api.partnerKnowledge(reviewer.id)).documents.map(({ name }) => name),
		["评审规范.md"],
	);
	const automations = await api.automationState();
	assert.equal(automations.plans.find(({ id }) => id === plan).partner, reviewer.id);
	assert.equal(automations.runs.find(({ id }) => id === run).partner, reviewer.id);
	// 往来记录只在发起对话里打开：先回到 Flower 的对话（第四段切到了测试的私聊）。
	await api.selectSession(session);
	const kept = await api.delegationHistory(session, step.toolCallId);
	assert.deepEqual(
		kept.rows.map(({ text }) => text),
		["暗号是青柠。"],
	);
	assert.deepEqual(await notesOf(api, reviewer.id), [
		["p1", "改动先看边界条件"],
		["p2", "评审规范的暗号是青柠"],
	]);
	await delay(300);
	assert.equal(primary.observations.tidy.length, 1);
});
