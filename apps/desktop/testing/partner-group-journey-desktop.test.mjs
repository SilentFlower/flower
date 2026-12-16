import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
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

async function until(check, timeout = 20000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const result = await check();
		if (result) return result;
		if (Date.now() > deadline) throw new Error("等待条件超时");
		await delay(30);
	}
}

const partner = (name, writeMode, preset) => ({
	name,
	intro: `${name}的简介`,
	persona: `${name}的人设`,
	writeMode,
	model: null,
	avatar: { preset },
});
const save = (text) => ({ toolCall: { name: "memory", args: { action: "save", text } } });

// 父任务整体验收：私聊、群聊讨论与分工连起来走一遍，核对伙伴各自的笔记只给自己用、分工产物留在群里、重启后都在。
test("伙伴群聊整体：私聊笔记带进群里只给自己，群里记的进自己的笔记并回到私聊，分工产物留在群里，重启后都在", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-partner-journey-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 回环模型按系统提示里的伙伴身份取各自的回复脚本；脚本用完时回复 NO_REPLY。
	const calls = [];
	const scripts = new Map();
	const script = (name, ...replies) => scripts.set(name, [...(scripts.get(name) ?? []), ...replies]);
	const model = await startMockModel({
		async attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
			const call = {
				partner: system.match(/你是用户的伙伴「(.+?)」/)?.[1],
				group: system.includes("【群聊】"),
				system,
				user: textOf(messages.findLast(({ role }) => role === "user")),
				last: messages.at(-1),
			};
			calls.push(call);
			const next = scripts.get(call.partner)?.shift();
			return typeof next === "function" ? next(call) : (next ?? { text: "NO_REPLY" });
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await model.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "主服务", baseUrl: model.baseUrl, modelId: "local-test", apiKey: "" });
	const reviewer = await api.savePartner(partner("审查", "read", "a01"));
	const developer = await api.savePartner(partner("开发", "auto", "a02"));
	const notes = async (who) => (await api.partnerNotes(who.id)).entries.map(({ text }) => text);
	/** 私聊发一条并等它说完。 */
	const chat = async (session, text, first = false) => {
		const record = await api.submit(session, text, first);
		const terminal = await desktop.event(
			(event) => event.requestId === record.requestId && event.type === "terminal",
			30000,
		);
		assert.equal(terminal.status, "succeeded", terminal.failure?.message);
		await desktop.state((state) => !state.sessions.find((entry) => entry.id === session)?.busy, 30000);
	};
	/** 群里没有进行中的轮次后读记录。 */
	const idle = async () => {
		await desktop.state((state) => state.group?.running === false);
		return api.groupHistory(group.id);
	};
	const ownNote = "审查时先看测试再看实现";
	const groupNote = "这个项目改动前先写测试";

	// 一、和审查私聊：它自己记下一条笔记，只进审查的笔记。
	desktop.choose(workspace);
	const privateChat = await api.chooseWorkspace({ partner: reviewer.id });
	script("审查", save(ownNote), { text: "记下了。" });
	await chat(privateChat, "以后审查都先看测试", true);
	assert.deepEqual(await notes(reviewer), [ownNote]);
	assert.deepEqual(await notes(developer), []);

	// 二、拉两位进群讨论：审查在群里的提示带着它私聊时记的笔记，开发的没有；开发在群里记的只进开发的笔记。
	desktop.choose(workspace);
	const workspaceId = await api.pickGroupWorkspace();
	const group = await api.saveGroup({
		name: "登录页改版",
		members: [reviewer.id, developer.id],
		leader: developer.id,
		workspaceId,
	});
	await api.selectGroup(group.id);
	calls.length = 0;
	script("审查", { text: "我会先看测试。" });
	script("开发", save(groupNote), { text: "我记下了，改动前先写测试。" });
	await api.sendGroup(group.id, "@所有人 这次怎么配合");
	await until(async () => (await api.groupHistory(group.id)).some(({ kind }) => kind === "round"));
	let history = await idle();
	assert.deepEqual(
		history.filter(({ kind }) => kind === "member").map(({ name, text }) => `${name}：${text}`),
		["审查：我会先看测试。", "开发：我记下了，改动前先写测试。"],
	);
	const reviewerInGroup = calls.find((call) => call.group && call.partner === "审查");
	const developerInGroup = calls.find((call) => call.group && call.partner === "开发");
	assert.match(reviewerInGroup.system, new RegExp(`【你的笔记】[\\s\\S]*${ownNote}`));
	assert.doesNotMatch(developerInGroup.system, new RegExp(ownNote));
	// 后发言的看得到前面的回答。
	assert.match(developerInGroup.user, /审查：我会先看测试。/);
	assert.deepEqual(await notes(developer), [groupNote]);
	assert.deepEqual(await notes(reviewer), [ownNote]);

	// 再问审查：它的提示里仍只有自己的笔记，没有开发在群里记的。
	calls.length = 0;
	script("审查", { text: "测试我先看。" });
	await api.sendGroup(group.id, "@审查 你先看哪里");
	await until(async () => (await api.groupHistory(group.id)).filter(({ kind }) => kind === "round").length === 2);
	await idle();
	assert.match(calls[0].system, new RegExp(ownNote));
	assert.doesNotMatch(calls[0].system, new RegExp(groupNote));

	// 三、分工：负责人开发拟计划时带着自己的笔记、没有审查的；开始后写出文件，交接与文件留在群里。
	calls.length = 0;
	script("开发", {
		toolCall: {
			name: "propose_division",
			args: { summary: "先写测试再改", steps: [{ member: "开发", task: "写 out.txt" }] },
		},
	});
	await api.divideGroup(group.id, "把 out.txt 写出来");
	const plan = await until(async () => (await api.groupHistory(group.id)).find(({ kind }) => kind === "plan"));
	await idle();
	assert.match(calls[0].system, /当前是群聊分工/);
	assert.match(calls[0].system, new RegExp(groupNote));
	assert.doesNotMatch(calls[0].system, new RegExp(ownNote));
	script(
		"开发",
		{ toolCall: { name: "write_file", args: { path: "out.txt", content: "产物" } } },
		{ text: "写好了 out.txt。" },
	);
	await api.startGroupPlan(group.id, plan.id);
	await until(async () => (await api.groupHistory(group.id)).find(({ id }) => id === plan.id).status === "done");
	history = await idle();
	assert.equal(await readFile(join(workspace, "out.txt"), "utf8"), "产物");
	const handoff = history.find(({ step }) => step?.plan === plan.id);
	assert.deepEqual([handoff.text, handoff.files], ["写好了 out.txt。", ["out.txt"]]);
	assert.equal(history.at(-1).end, "plan-done");

	// 四、重启：笔记、私聊、群聊记录与计划卡都在；开发在群里记的笔记回到它的私聊，审查的不在。
	await desktop.restart();
	const state = await desktop.state((current) => current.ready && current.group);
	assert.equal(state.sessions.find(({ id }) => id === privateChat)?.partner?.name, "审查");
	assert.deepEqual(await notes(reviewer), [ownNote]);
	assert.deepEqual(await notes(developer), [groupNote]);
	history = await api.groupHistory(group.id);
	assert.equal(history.find(({ id }) => id === plan.id).status, "done");
	assert.ok(history.some(({ step }) => step?.plan === plan.id));
	desktop.choose(workspace);
	const developerChat = await api.chooseWorkspace({ partner: developer.id });
	calls.length = 0;
	script("开发", { text: "记得，改动前先写测试。" });
	await chat(developerChat, "你还记得这个项目的约定吗", true);
	assert.equal(calls[0].group, false);
	assert.match(calls[0].system, new RegExp(`【你的笔记】[\\s\\S]*${groupNote}`));
	assert.doesNotMatch(calls[0].system, new RegExp(ownNote));
});
