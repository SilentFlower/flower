import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const delegatedMarker = "【委派】";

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
		users: messages.filter(({ role }) => role === "user").map(textOf),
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

function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const exists = (path) =>
	stat(path).then(
		() => true,
		() => false,
	);

/**
 * 启动工作台、配置主服务与快速服务两个回环模型，选好工作区。主服务是当前模型，快速服务只给选了它的伙伴用。
 * @returns 工作台、两份请求记录、工作区、资料目录与首个草稿
 */
async function setup(t, prefix, { primary, fast = () => ({ text: "好的。" }) }) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "a.txt"), "A");
	const main = [];
	const quick = [];
	const first = await startMockModel({
		attachmentReply(messages, tools) {
			const call = callOf(messages, tools);
			main.push(call);
			return primary(call);
		},
	});
	const second = await startMockModel({
		model: "fast-model",
		attachmentReply(messages, tools) {
			const call = callOf(messages, tools);
			quick.push(call);
			return fast(call);
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await first.close();
		await second.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	await desktop.state((state) => state.ready);
	const { api } = desktop;
	await api.saveModel({ serviceId: "", name: "快速服务", baseUrl: second.baseUrl, modelId: "fast-model", apiKey: "" });
	await api.saveModel({ serviceId: "", name: "主服务", baseUrl: first.baseUrl, modelId: "local-test", apiKey: "" });
	const fastService = (await api.state()).modelServices.find(({ name }) => name === "快速服务");
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const profile = join(root, "profile", "local-workbench");
	return { root, workspace, profile, desktop, api, main, quick, fastService, session };
}

const partner = (fields) => ({
	intro: "",
	persona: "",
	writeMode: "read",
	avatar: { preset: "a01" },
	model: null,
	...fields,
});

/** 等一个请求进入终态，返回终态事件。 */
const finished = (desktop, requestId) =>
	desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);

test("交给伙伴：对方用自己的身份、模型、技能、资料与权限做完，回复交回；变更卡、往来记录、审批归属与同一对话的连续", {
	timeout: 90000,
}, async (t) => {
	let outsideA;
	let outsideB;
	const { root, workspace, profile, desktop, api, main, quick, fastService, session } = await setup(
		t,
		"flower-delegation-main-",
		{
			primary(call) {
				if (call.system.includes(delegatedMarker)) return { text: "审查看过了。" };
				if (call.last.role === "tool") return { text: `收到：${textOf(call.last)}` };
				if (call.user.includes("改成 B"))
					return { toolCall: { name: "ask_partner", args: { partner: "执行", task: "把 a.txt 改成 B" } } };
				if (call.user.includes("写到外部"))
					return { toolCall: { name: "ask_partner", args: { partner: "执行", task: "把结果写到外部" } } };
				if (call.user.includes("另一处"))
					return { toolCall: { name: "ask_partner", args: { partner: "执行", task: "写到另一处" } } };
				return { text: "好的。" };
			},
			fast({ user, results }) {
				if (user === "把 a.txt 改成 B") {
					if (results.length === 0) return { toolCall: { name: "memory", args: { action: "save", text: "a.txt 用大写" } } };
					if (results.length === 1)
						return {
							toolCall: {
								name: "memory",
								args: { action: "save", scope: "workspace", text: "用户喜欢大写", evidence: "把 a.txt 改成 B" },
							},
						};
					if (results.length === 2) return { toolCall: { name: "write_file", args: { path: "a.txt", content: "B" } } };
					return { text: "已改好 a.txt。" };
				}
				if (user === "把结果写到外部") {
					if (results.length < 2)
						return { toolCall: { name: "write_file", args: { path: outsideA, content: String(results.length) } } };
					return { text: "外部写好了。" };
				}
				if (user === "写到另一处") return { toolCall: { name: "write_file", args: { path: outsideB, content: "x" } } };
				return { text: "好的。" };
			},
		},
	);
	outsideA = join(root, "外部甲", "结果.txt");
	outsideB = join(root, "外部乙", "结果.txt");
	const manual = join(root, "执行手册.md");
	await writeFile(manual, "# 执行手册\n\n改文件前先备份。\n");
	await api.savePartner(partner({ name: "审查", intro: "看代码", avatar: { preset: "a01" } }));
	const runner = await api.savePartner(
		partner({
			name: "执行",
			writeMode: "auto",
			avatar: { preset: "a02" },
			model: { serviceId: fastService.id, modelId: "fast-model" },
		}),
	);
	await api.createPartnerSkill(runner.id, { name: "safe-edit", description: "安全改文件", body: "# 安全改文件\n" });
	desktop.choose([manual]);
	assert.deepEqual((await api.addPartnerKnowledge(runner.id)).errors, []);

	// 一、Flower 交给执行：请求发往执行的模型，带它的身份、【委派】说明、专属技能与资料；改完文件后回复交回 Flower。
	const first = await api.submit(session, "让执行把 a.txt 改成 B");
	assert.equal((await finished(desktop, first.requestId)).status, "succeeded");
	const flower = main[0];
	assert.match(flower.tools.ask_partner.description, /- 审查（只读）：看代码/);
	assert.match(flower.tools.ask_partner.description, /- 执行（自动编辑）/);
	assert.deepEqual([...flower.tools.ask_partner.parameters.properties.partner.enum].sort(), ["审查", "执行"].sort());
	assert.doesNotMatch(flower.system, /【委派】|伙伴身份/);
	const own = quick[0];
	assert.match(own.system, /【伙伴身份】在这条对话里，你是用户的伙伴「执行」。/);
	assert.match(own.system, /【委派】这条对话里的消息是「Flower」在与用户的对话中交给你的事/);
	assert.doesNotMatch(own.system, /ask_user_question/);
	assert.equal(own.user, "把 a.txt 改成 B");
	assert.match(own.tools.skill.description, /- safe-edit：安全改文件/);
	assert.ok(own.tools.knowledge && own.tools.memory && own.tools.write_file);
	assert.equal(own.tools.ask_partner, undefined);
	assert.equal(own.tools.ask_user_question, undefined);
	assert.equal(own.tools.browser, undefined);
	// 笔记可写、偏好被拒（交来的事不是用户原话）。
	const thread = quick.find(({ results }) => results.length === 3);
	assert.match(thread.results[0], /p1/);
	assert.match(thread.results[1], /这一轮不是用户亲自发的消息/);
	assert.deepEqual(
		(await api.partnerNotes(runner.id)).entries.map(({ text }) => text),
		["a.txt 用大写"],
	);
	assert.equal(await readFile(join(workspace, "a.txt"), "utf8"), "B");
	// 执行的 4 次调用与 Flower 的 2 次都计入 Flower 这一轮的用量，但不算子代理调用（CHK-001）。
	const turnUsage = await until(async () => {
		const usage = (await api.history(session))[0].usage;
		return usage?.calls >= 6 && usage;
	}, "这一轮的用量");
	assert.equal(turnUsage.subagentCalls, 0);
	const [row] = await api.history(session);
	assert.match(row.text, /收到：「执行」的回复：\n已改好 a\.txt。/);
	const step = row.steps.find(({ toolName }) => toolName === "ask_partner");
	assert.equal(step.target, "执行：把 a.txt 改成 B");
	// 对方的写入记在 Flower 这一轮的变更卡里。
	assert.deepEqual(
		(await api.turnChanges(session, first.requestId)).files.map(({ path }) => path),
		["a.txt"],
	);
	// 往来记录：按工具调用编号找到这一轮，事件带上发起对话。
	const record = await api.delegationHistory(session, step.toolCallId);
	assert.equal(record.partner.name, "执行");
	assert.equal(record.rows.length, 1);
	assert.deepEqual(
		[record.rows[0].input, record.rows[0].text, record.rows[0].delegated.by, record.requestId],
		["把 a.txt 改成 B", "已改好 a.txt。", "Flower", record.rows[0].requestId],
	);
	await desktop.event((event) => event.delegate?.session === session && event.type === "terminal");
	await assert.rejects(api.delegationHistory(session, "call_none"), /这次往来的记录不在当前会话里/);
	const stored = async () =>
		JSON.parse(await readFile(join(profile, "workbench.json"), "utf8")).sessions.find(({ id }) => id === session);
	const [delegate] = (await stored()).delegates;
	assert.equal(delegate.partner, runner.id);

	// 二、对方写工作区外：审批卡出现在 Flower 对话里，写明是执行；「本会话允许」只记在这条往来上。
	const second = await api.submit(session, "让执行把结果写到外部");
	const { approval } = await desktop.state((state) => state.approval?.via === session);
	assert.equal(approval.session, delegate.session);
	assert.deepEqual(approval.member, { name: "执行", writeMode: "auto" });
	assert.equal((await api.state()).sessions.find(({ id }) => id === session).indicator, "approval");
	assert.equal(await api.decideApproval(approval.id, "session"), true);
	assert.equal((await finished(desktop, second.requestId)).status, "succeeded");
	assert.equal(await readFile(outsideA, "utf8"), "1");
	const allowed = await stored();
	assert.equal(allowed.toolAllows, undefined);
	assert.equal(allowed.delegates[0].toolAllows.length, 1);
	// 同一对话里它记得上一次交给它的事。
	const continued = quick.find(({ user }) => user === "把结果写到外部");
	assert.deepEqual(continued.users, ["把 a.txt 改成 B", "把结果写到外部"]);

	// 三、审批卡的「取消任务」只停执行这次处理，Flower 收到「已停止」后接着回答。
	const third = await api.submit(session, "让执行写到另一处");
	const stopping = (await desktop.state((state) => state.approval?.via === session && state.approval.id !== approval.id))
		.approval;
	await api.cancel(stopping.session, stopping.requestId, stopping.runId);
	assert.equal((await finished(desktop, third.requestId)).status, "succeeded");
	const stopped = (await api.history(session)).find(({ requestId }) => requestId === third.requestId);
	assert.match(stopped.text, /「执行」的处理已停止。/);
	assert.match(stopped.steps.find(({ toolName }) => toolName === "ask_partner").note, /已停止/);
	assert.equal(await exists(outsideB), false);

	// 四、另一条对话里交给执行时，它不记得这条对话里的往来。
	desktop.choose(workspace);
	const other = await api.chooseWorkspace();
	const elsewhere = await api.submit(other, "让执行把 a.txt 改成 B");
	assert.equal((await finished(desktop, elsewhere.requestId)).status, "succeeded");
	assert.deepEqual(quick.at(-1).users, ["把 a.txt 改成 B"]);

	// 五、删除发起对话，往来记录一并清理。
	const threadFile = join(profile, "sessions", `${delegate.session}.json`);
	assert.equal(await exists(threadFile), true);
	await api.manageSidebar("session", session, "delete");
	await until(async () => !(await exists(threadFile)), "往来记录没有随对话删除");
});

test("交给伙伴：每轮最多 5 次、名字不在名单里被拒；伙伴私聊不列自己；群聊、自动化、子代理没有这个工具；没有伙伴时与之前逐字相同", {
	timeout: 90000,
}, async (t) => {
	const { desktop, api, main, session } = await setup(t, "flower-delegation-limits-", {
		primary(call) {
			if (call.system.includes(delegatedMarker)) return { text: "看过了。" };
			if (call.system.includes("你是主会话派出的子代理")) return { text: "子代理读完了。" };
			if (call.user.includes("连续交给")) {
				if (call.results.length === 0)
					return { toolCall: { name: "ask_partner", args: { partner: "不存在", task: "看一下" } } };
				if (call.results.length <= 6)
					return { toolCall: { name: "ask_partner", args: { partner: "审查", task: `第 ${call.results.length} 次` } } };
				return { text: "交完了。" };
			}
			if (call.user.includes("派子代理") && call.results.length === 0)
				return { toolCall: { name: "subagent", args: { agent: "scout", task: "读 a.txt" } } };
			return { text: "好的。" };
		},
	});
	// 没有伙伴时的提示词与工具定义，作为之后比较的基准。
	const baseline = await api.submit(session, "你好");
	await finished(desktop, baseline.requestId);
	const before = main.at(-1);
	assert.equal(before.tools.ask_partner, undefined);
	const reviewer = await api.savePartner(partner({ name: "审查", intro: "看代码" }));
	const runner = await api.savePartner(partner({ name: "执行", writeMode: "auto", avatar: { preset: "a02" } }));
	const workspaceId = (await api.state()).sessions.find(({ id }) => id === session).workspaceId;

	// 一、名字不在名单里被拒、不计次数；之后第 6 次被拒。
	const busy = await api.submit(session, "连续交给审查");
	assert.equal((await finished(desktop, busy.requestId)).status, "succeeded");
	const last = main.findLast(({ user, results }) => user === "连续交给审查" && results.length === 7);
	assert.doesNotMatch(last.results[0], /的回复/);
	for (const result of last.results.slice(1, 6)) assert.match(result, /^「审查」的回复：\n看过了。/);
	assert.match(last.results[6], /这一轮已经交给伙伴 5 次/);
	assert.equal(main.filter(({ system }) => system.includes(delegatedMarker)).length, 5);

	// 二、伙伴私聊里只列别的伙伴。
	const chat = (await api.openPartnerChat(reviewer.id)).session;
	await finished(desktop, (await api.submit(chat, "你好")).requestId);
	assert.deepEqual(main.at(-1).tools.ask_partner.parameters.properties.partner.enum, ["执行"]);

	// 三、群聊成员、自动化运行、子代理都没有交给伙伴工具。
	const group = await api.saveGroup({ name: "小组", members: [reviewer.id, runner.id], workspaceId });
	await api.selectGroup(group.id);
	await api.sendGroup(group.id, "@审查 看下");
	const lane = await until(() => main.find(({ system }) => system.includes("【群聊】")), "群聊成员没有被问");
	assert.equal(lane.tools.ask_partner, undefined);
	await desktop.state((state) => state.group?.running === false);
	const plan = await api.saveAutomation(undefined, {
		title: "巡检",
		prompt: "巡检一下",
		frequency: "daily",
		time: "03:00",
		weekday: 0,
		writeMode: "read",
		workspaceId,
	});
	const run = await api.runAutomation(plan);
	await until(
		async () =>
			(await api.automationState()).runs.find(
				({ id, status }) => id === run && !["queued", "starting", "running", "cancelling"].includes(status),
			),
		"自动化运行没有结束",
	);
	assert.equal(main.findLast(({ user }) => user === "巡检一下").tools.ask_partner, undefined);
	await api.selectSession(session);
	const dispatched = await api.submit(session, "派子代理读一下");
	await finished(desktop, dispatched.requestId);
	const child = main.find(({ system }) => system.includes("你是主会话派出的子代理"));
	assert.equal(child.tools.ask_partner, undefined);
	assert.ok(main.findLast(({ user }) => user === "派子代理读一下").tools.ask_partner);

	// 四、伙伴都删掉后，新对话的提示词与工具定义与没有伙伴时逐字相同。
	await api.removePartner(reviewer.id);
	await api.removePartner(runner.id);
	const fresh = await api.submit(session, "你好");
	await finished(desktop, fresh.requestId);
	const after = main.at(-1);
	assert.equal(after.system, before.system);
	assert.deepEqual(after.tools, before.tools);
});

test("交给伙伴：删除伙伴停下它正在处理的往来、记录保留；重启后处理中的往来与发起方都为中断", {
	timeout: 90000,
}, async (t) => {
	const hold = deferred();
	const { desktop, api, main, profile, session } = await setup(t, "flower-delegation-stop-", {
		primary(call) {
			if (call.system.includes(delegatedMarker)) return hold.promise.then(() => ({ text: "迟到的回复。" }));
			if (call.last.role === "tool") return { text: `收到：${textOf(call.last)}` };
			const name = call.user.includes("执行") ? "执行" : "审查";
			return { toolCall: { name: "ask_partner", args: { partner: name, task: "慢慢做" } } };
		},
	});
	t.after(() => hold.resolve());
	await api.savePartner(partner({ name: "审查" }));
	const runner = await api.savePartner(partner({ name: "执行", writeMode: "auto", avatar: { preset: "a02" } }));

	// 一、执行处理中被删除：Flower 收到原因接着回答，往来记录还能查看。
	const first = await api.submit(session, "交给执行");
	await until(() => main.some(({ system }) => system.includes(delegatedMarker)), "执行没有开始处理");
	await api.removePartner(runner.id);
	assert.equal((await finished(desktop, first.requestId)).status, "succeeded");
	const [row] = await api.history(session);
	assert.match(row.text, /收到：「执行」已删除，没有完成。/);
	const record = await api.delegationHistory(
		session,
		row.steps.find(({ toolName }) => toolName === "ask_partner").toolCallId,
	);
	assert.equal(record.partner, undefined);
	assert.equal(record.rows[0].status, "cancelled");

	// 二、提交往返期间发起方停止：对方这次一提交就被停下，不会一直干下去（FBK-001）。
	// 运行时收到提交会立刻开始，模型请求可能已经发出；修复前它挂着的回复会让这一轮一直停在处理中。
	const held = desktop.holdNextWorkerCall((frame) => frame.type === "submit" && frame.delegated);
	const early = await api.submit(session, "交给审查");
	await held.held;
	await api.cancel(session, early.requestId);
	assert.equal((await finished(desktop, early.requestId)).status, "cancelled");
	held.release();
	const earlyStep = await until(async () =>
		(await api.history(session))
			.find(({ requestId }) => requestId === early.requestId)
			?.steps.find(({ toolName }) => toolName === "ask_partner"),
	);
	const earlyRecord = await until(async () => {
		const found = await api.delegationHistory(session, earlyStep.toolCallId).catch(() => undefined);
		return found?.rows.at(-1)?.status === "cancelled" && found;
	}, "对方这次被停下");
	assert.equal(earlyRecord.partner.name, "审查");

	// 三、审查处理中重启：两边都记为中断，不自动继续。
	const started = main.filter(({ system }) => system.includes(delegatedMarker)).length;
	const second = await api.submit(session, "交给审查");
	await until(() => main.filter(({ system }) => system.includes(delegatedMarker)).length > started, "审查没有开始处理");
	const threads = JSON.parse(await readFile(join(profile, "workbench.json"), "utf8")).sessions.find(
		({ id }) => id === session,
	).delegates;
	assert.equal(threads.length, 2);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	const interrupted = (await api.history(session)).find(({ requestId }) => requestId === second.requestId);
	assert.equal(interrupted.status, "interrupted");
	// 往来记录在读入时由运行时标为中断。
	const reviewed = await api.delegationHistory(
		session,
		interrupted.steps.find(({ toolName }) => toolName === "ask_partner").toolCallId,
	);
	assert.equal(reviewed.partner.name, "审查");
	assert.equal(reviewed.rows.at(-1).status, "interrupted");

	// 四、往来记录超过 30 项时读盘不截断：排在 31 项之后的仍能找到（FBK-002）。
	const file = join(profile, "workbench.json");
	const stored = JSON.parse(await readFile(file, "utf8"));
	const entry = stored.sessions.find(({ id }) => id === session);
	entry.delegates = [
		...Array.from({ length: 31 }, () => ({ partner: randomUUID(), session: randomUUID() })),
		...entry.delegates,
	];
	await writeFile(file, JSON.stringify(stored));
	await desktop.restart();
	await desktop.state((state) => state.ready);
	const late = await api.delegationHistory(
		session,
		interrupted.steps.find(({ toolName }) => toolName === "ask_partner").toolCallId,
	);
	assert.equal(late.partner.name, "审查");
});

test("交给伙伴：只在往来里记过笔记的伙伴，重启后照常参与每天的笔记整理（与伙伴执行的自动化一致）", {
	timeout: 90000,
}, async (t) => {
	const { desktop, api, profile, session } = await setup(t, "flower-delegation-tidy-", {
		primary(call) {
			// 审查没选模型，与 Flower 同走主服务：它把交来的事记成笔记。
			if (call.system.includes(delegatedMarker))
				return call.results.length === 0
					? { toolCall: { name: "memory", args: { action: "save", text: call.user } } }
					: { text: "记下了。" };
			if (call.last.role === "tool") return { text: "好的。" };
			return { toolCall: { name: "ask_partner", args: { partner: "审查", task: call.user } } };
		},
	});
	const reviewer = await api.savePartner(partner({ name: "审查" }));
	for (const text of ["先看边界条件", "再看命名"]) {
		const { requestId } = await api.submit(session, text);
		assert.equal((await finished(desktop, requestId)).status, "succeeded");
	}
	assert.equal((await api.partnerNotes(reviewer.id)).entries.length, 2);
	// 它没有自己的对话：往来的活动时间记在发起对话的那一项上，并保存下来。
	const delegate = await until(async () => {
		const stored = JSON.parse(await readFile(join(profile, "workbench.json"), "utf8"));
		const [item] = stored.sessions.find(({ id }) => id === session)?.delegates ?? [];
		return item?.activeAt > 0 && item;
	}, "往来的活动时间没有保存");
	assert.equal(delegate.partner, reviewer.id);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	await until(async () => (await api.partnerNotes(reviewer.id)).tidiedAt, "往来里记的笔记没有整理");
});
