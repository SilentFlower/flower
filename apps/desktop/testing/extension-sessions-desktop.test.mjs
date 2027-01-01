import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const questions = [{ question: "用哪个口径？", options: ["含税", "不含税"], multiple: false }];

/** 消息的文字。@param {object} message 模型消息 @returns {string} 文字 */
function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/** 等到条件成立。@param {() => unknown} check 条件 @param {string} what 等什么 @returns {Promise<unknown>} 成立时的值 */
async function until(check, what) {
	for (let tries = 0; tries < 600; tries++) {
		const value = await check();
		if (value) return value;
		await delay(25);
	}
	throw new Error(`等待超时：${what}`);
}

/**
 * 启动真实 Main，带一个把 api.sessions 原样转给测试的随包扩展。模型按提问里的字办事：
 * 「慢」等放行才答、「跑：」运行命令、「看网页：」读网页、「问」向用户提问，计划模式下交计划。
 * @param {import("node:test").TestContext} t 测试 @returns {Promise<object>} 夹具
 */
async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-extension-sessions-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const extensions = join(root, "extensions");
	await mkdir(join(extensions, "talk"), { recursive: true });
	await writeFile(
		join(extensions, "talk", "flower-plugin.json"),
		JSON.stringify({ id: "talk", name: "通话", version: "1.0.0", flower: "1.18", main: "main.mjs" }),
	);
	await writeFile(
		join(extensions, "talk", "main.mjs"),
		`export function activate(api) {
			const events = [];
			for (const event of ["turn.started", "turn.finished", "attention.needed", "approval.decided"])
				api.on(event, (payload) => events.push({ event, ...payload }));
			api.ipc.handle("sessions", (name, ...args) => api.sessions[name](...args));
			api.ipc.handle("events", () => events);
		}`,
	);
	process.env.FLOWER_EXTENSIONS_DIR = extensions;
	const slow = [];
	// 每次对话请求收到的消息，起标题的请求记在 titles。
	const seen = [];
	const titles = [];
	const fixture = await startMockModel({
		titleReply(body) {
			titles.push(body);
			return { text: "标题" };
		},
		async attachmentReply(messages, tools) {
			seen.push(messages);
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			if (prompt.includes("慢")) await new Promise((resolve) => slow.push({ prompt, resolve }));
			const command = /跑：(.+)/.exec(prompt)?.[1];
			if (command) return { toolCall: { name: "run_command", args: { command } } };
			const url = /看网页：(\S+)/.exec(prompt)?.[1];
			if (url) return { toolCall: { name: "read_web_page", args: { url } } };
			if (prompt.includes("问")) return { toolCall: { name: "ask_user_question", args: { questions } } };
			if (tools.some((tool) => tool.function?.name === "submit_plan") && prompt.includes("计划一下"))
				return { toolCall: { name: "submit_plan", args: { title: "整理周报", plan: "## 步骤\n1. 汇总" } } };
			return { text: `做完了：${prompt.split("\n")[0]}` };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		for (const { resolve } of slow) resolve();
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "回环夹具", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const talk = (name, ...args) =>
		name === "events"
			? desktop.api.extensions.invoke("talk", "events", [])
			: desktop.api.extensions.invoke("talk", "sessions", [name, ...args]);
	return {
		root,
		desktop,
		slow,
		seen,
		titles,
		talk,
		/** 放行一个卡着的慢回复。@param {string} word 提问里的字 @returns {Promise<void>} 已放行 */
		async release(word) {
			(await until(() => slow.find(({ prompt }) => prompt.includes(word)), "慢回复开始")).resolve();
		},
		/** 某一轮的终态。@param {string} requestId 请求 @returns {Promise<object>} 事件 */
		done: (requestId) =>
			desktop.event((event) => event.requestId === requestId && event.type === "terminal" && !event.parent, 30000),
		/** 会话各轮：提问、状态与是不是说的。@param {string} id 会话 @returns {Promise<string[]>} 各轮 */
		turns: async (id) =>
			(await desktop.api.history(id)).map(
				({ input, status, spoken }) => `${spoken ? "说" : "写"}:${input.split("\n")[0]}:${status}`,
			),
		/** 等派的活成了哪一轮。@param {string} queued 排队编号 @returns {Promise<string>} 请求 ID */
		started: async (queued) =>
			(
				await until(
					async () => (await talk("events")).find((item) => item.event === "turn.started" && item.queued === queued),
					"排队的活开始",
				)
			).requestId,
	};
}

/** 一问一答。@param {string} input 问 @param {string} text 答 @returns {object} 补记内容 */
const said = (input, text) => ({ input, text, startedAt: 1_000, endedAt: 4_000, call: "call-1" });

test("补记与派活经真实 Main：空会话先补记再用键盘接着问，草稿附件不丢；不用停在那个会话；忙时按说话先后排", {
	timeout: 90000,
}, async (t) => {
	const { desktop, seen, titles, talk, release, done, turns, started } = await setup(t);
	const { api } = desktop;
	const first = await api.chooseWorkspace();
	assert.equal(await talk("current"), first);
	assert.deepEqual(await talk("recent", first), [], "还没发过消息的新对话");
	await api.pasteText(first, "附件里的长文字");

	// 空白新对话里第一句就是闲聊：会话随之建立，不调模型，输入框里的附件还在。
	await talk("record", first, said("今天星期几", "星期五。"));
	assert.deepEqual(await turns(first), ["说:今天星期几:succeeded"]);
	await delay(100);
	assert.deepEqual([seen.length, titles.length], [0, 0], "补记不调模型，也不为它起名");
	assert.equal((await desktop.state((state) => !state.draft)).sessions[0].attachments.length, 1, "草稿附件留着");
	// 页面还以为是草稿时发来的一条：按正式会话接着发，附件跟着它走，模型看得到前面说的。
	const typed = await api.submit(first, "接着说", true);
	assert.equal((await done(typed.requestId)).status, "succeeded");
	await desktop.state((state) => state.sessions[0].title === "标题");
	assert.equal(titles.length, 1, "第一次真正发消息时才起名");
	const sent = seen.at(-1).map((message) => [message.role, textOf(message)]);
	const at = sent.findIndex(([role, text]) => role === "user" && text.includes("今天星期几"));
	assert.deepEqual(sent[at + 1], ["assistant", "星期五。"]);
	assert.match(sent[at + 2][1], /接着说/);
	const rows = await api.history(first);
	assert.equal(rows[1].attachments.length, 1);
	assert.deepEqual(rows[0].spoken, { call: "call-1", said: "今天星期几" });
	assert.equal(rows[1].spoken, undefined);
	assert.equal((await api.state()).sessions[0].attachments.length, 0);

	// 停在别的会话也能派活，不切走；读得到结果。
	const second = await api.newSession(first);
	await desktop.state((state) => state.selected === second);
	const job = await talk("send", first, "整理周报", { call: "call-1", said: "帮我把周报弄一下" });
	assert.equal((await done(job.requestId)).status, "succeeded");
	assert.deepEqual(await talk("reply", first, job.requestId), { status: "succeeded", text: "做完了：整理周报" });
	assert.equal((await api.state()).selected, second);
	assert.deepEqual((await talk("recent", first, 2)).at(-1), { input: "整理周报", text: "做完了：整理周报" });

	// 忙的时候：说一句、派一件、再说一句，按说话的先后落进会话；补记不显示在排队栏。
	await api.selectSession(first);
	const busy = await api.submit(first, "慢慢想");
	await talk("record", first, said("在忙吗", "在忙。"));
	const waiting = await talk("send", first, "查销量", { call: "call-1", said: "查一下销量" });
	await talk("record", first, said("好的", "嗯。"));
	assert.deepEqual(
		(await api.state()).queue.items.map(({ input, spoken }) => [input, spoken]),
		[["查销量", true]],
	);
	await release("慢慢想");
	assert.equal((await done(busy.requestId)).status, "succeeded");
	const requestId = await started(waiting.queued);
	assert.equal((await done(requestId)).status, "succeeded");
	await until(async () => (await turns(first)).length === 7, "最后一句补记");
	assert.deepEqual((await turns(first)).slice(3), [
		"写:慢慢想:succeeded",
		"说:在忙吗:succeeded",
		"说:查销量:succeeded",
		"说:好的:succeeded",
	]);
	// 补记没有运行事件，另行通知页面重读。
	assert.ok(desktop.updates.some((message) => message.kind === "history-changed" && message.session === first));
	// 重新回答派的活：标记还在。
	const again = await talk("send", first, "再查一次", { call: "call-1", said: "再查" });
	await done(again.requestId);
	const regenerated = await api.regenerateTurn(first, again.requestId);
	await done(regenerated.record.requestId);
	assert.deepEqual((await api.history(first)).at(-1).spoken, { call: "call-1", said: "再查" });

	// 参数不对的当场报错。
	await assert.rejects(talk("send", first, " ", { call: "c", said: "" }), /任务说明/);
	await assert.rejects(talk("send", first, "做事", {}), /通话编号/);
	await assert.rejects(talk("record", first, { ...said("问", "答"), endedAt: 1 }), /起止时刻/);
	await assert.rejects(talk("send", "x", "做事", { call: "c" }), /会话编号/);
});

test("首发竞争与停止：键盘和扩展同时发第一条都不丢；停一件不影响别的；停在暂停时补记照写；重启后补上没写的", {
	timeout: 90000,
}, async (t) => {
	const { root, desktop, slow, talk, release, done, turns, started } = await setup(t);
	const { api } = desktop;
	const first = await api.chooseWorkspace();
	// 扩展先占到第一条、还没送达时键盘也发：键盘的接着排，它带的附件也跟着走。
	await api.pasteText(first, "键盘带的附件");
	let held = desktop.holdNextWorkerCall(({ type }) => type === "submit");
	const spoken = talk("send", first, "慢慢查资料", { call: "call-1", said: "查资料" });
	await held.held;
	const typed = api.submit(first, "我也说一句", true, undefined, { later: true });
	held.release();
	assert.ok((await spoken).requestId);
	assert.ok((await typed).queued);
	await release("慢慢查资料");
	await until(async () => (await turns(first)).at(-1) === "写:我也说一句:succeeded", "两条都做完");
	assert.deepEqual(await turns(first), ["说:慢慢查资料:succeeded", "写:我也说一句:succeeded"]);
	assert.deepEqual(
		(await api.history(first)).map(({ attachments }) => attachments?.length ?? 0),
		[0, 1],
	);
	// 反过来，键盘先占到：扩展的接着排，不会各建一个首条。
	const second = await api.newSession(first);
	held = desktop.holdNextWorkerCall(({ type }) => type === "submit");
	const typedFirst = api.submit(second, "我先说", true);
	await held.held;
	const recorded = talk("record", second, said("后说的", "好。"));
	held.release();
	await done((await typedFirst).requestId);
	await recorded;
	await until(async () => (await turns(second)).length === 2, "第二条落进会话");
	assert.deepEqual(await turns(second), ["写:我先说:succeeded", "说:后说的:succeeded"]);

	// 撤掉还在排队的一件；停下在跑的一件时，用户自己排着的照常接着做。
	const running = await talk("send", second, "慢慢整理", { call: "call-2", said: "整理" });
	const queued = await talk("send", second, "不做了的", { call: "call-2", said: "算了" });
	await api.submit(second, "我自己排的", false, undefined, { later: true });
	assert.equal(await talk("cancel", second, queued.queued), true);
	assert.equal(await talk("cancel", first, running.requestId), false, "不是这个会话的不停");
	assert.equal(await talk("cancel", second, running.requestId), true);
	assert.equal((await done(running.requestId)).status, "cancelled");
	await until(async () => (await turns(second)).includes("写:我自己排的:succeeded"), "自己排的接着做");
	assert.equal(await talk("cancel", second, running.requestId), false, "已经结束的不算停下");
	assert.ok(!(await turns(second)).some((row) => row.includes("不做了的")));

	// 用排队编号也能停下已经开始的那一轮。
	await api.selectSession(second);
	const keyboard = await api.submit(second, "慢慢写");
	const later = await talk("send", second, "慢慢核对", { call: "call-2", said: "核对" });
	await release("慢慢写");
	await done(keyboard.requestId);
	const requestId = await started(later.queued);
	assert.equal(await talk("cancel", second, later.queued), true);
	assert.equal((await done(requestId)).status, "cancelled");

	// 用户点了停止：队列暂停，补记照写，要跑模型的停住。
	const stopped = await api.submit(second, "慢慢算");
	await talk("record", second, said("停之前", "嗯。"));
	await api.submit(second, "停住的", false, undefined, { later: true });
	const { runId } = await desktop.event((event) => event.requestId === stopped.requestId && event.type === "started");
	await api.cancel(second, stopped.requestId, runId);
	await until(async () => (await turns(second)).at(-1) === "说:停之前:succeeded", "暂停时也补记");
	const { queue } = await api.state();
	assert.deepEqual([queue.items.map(({ input }) => input), queue.paused], [["停住的"], true]);
	await api.removeQueueItem(second, queue.items[0].id);

	// 没来得及写就退出：重启后不用点什么就补上；它排到了被中断的那一轮后面，「继续」仍找得到那一轮。
	const stored = join(root, "profile", "local-workbench", "workbench.json");
	await api.submit(second, "慢慢再算");
	await talk("record", second, said("退出前说的", "好。"));
	const { queue: kept } = JSON.parse(await readFile(stored, "utf8")).sessions.find(({ id }) => id === second);
	await desktop.restart();
	await desktop.state((state) => state.ready && state.interrupted.some(({ id }) => id === second));
	await until(async () => (await turns(second)).at(-1) === "说:退出前说的:succeeded", "重启后补上");
	assert.ok(
		(await desktop.api.state()).interrupted.some(({ id }) => id === second),
		"补上之后横幅还在",
	);
	// 重启前卡着的那次请求已经断开，别放行错了。
	slow.length = 0;
	await desktop.api.resumeInterrupted([second]);
	await release("慢慢再算");
	await until(async () => (await turns(second)).at(-1) === "写:慢慢再算:succeeded", "继续做完");
	assert.deepEqual((await turns(second)).slice(-3), [
		"写:慢慢再算:interrupted",
		"说:退出前说的:succeeded",
		"写:慢慢再算:succeeded",
	]);

	// 写完还没来得及移出排队就退出：重启后认得出已经写过，不会记两遍，没写的照样补上。
	const before = await turns(second);
	await desktop.close();
	const workbench = JSON.parse(await readFile(stored, "utf8"));
	const fresh = { ...kept[0], id: randomUUID(), input: "还没写的" };
	workbench.sessions.find(({ id }) => id === second).queue = [...kept, fresh];
	await writeFile(stored, JSON.stringify(workbench));
	desktop.updates.length = 0;
	await desktop.launch();
	await desktop.state((state) => state.ready);
	await until(async () => (await turns(second)).at(-1) === "说:还没写的:succeeded", "重启后补上");
	assert.deepEqual(await turns(second), [...before, "说:还没写的:succeeded"]);

	// 排队栏的「继续」与补记互不妨碍：重启后补记自己写进去，要跑模型的等用户点继续再发。
	await desktop.api.submit(second, "慢慢收尾");
	await talk("record", second, said("收尾前说的", "好。"));
	await desktop.api.submit(second, "退出前排的", false, undefined, { later: true });
	await desktop.restart();
	await desktop.state((state) => state.ready && state.interrupted.some(({ id }) => id === second));
	await until(async () => (await turns(second)).at(-1) === "说:收尾前说的:succeeded", "补上");
	const after = (await desktop.api.state()).queue;
	assert.deepEqual([after.items.map(({ input }) => input), after.paused], [["退出前排的"], true]);
	await desktop.api.resumeQueue(second);
	await until(async () => (await turns(second)).at(-1) === "写:退出前排的:succeeded", "点继续后发出");
});

test("口头裁决与点卡片走同一段：只允许这一次，切到只读后拒绝，审计记 voice；提问与计划也能口头答；目标开着时不接", {
	timeout: 90000,
}, async (t) => {
	const { desktop, talk, done, turns } = await setup(t);
	const { api } = desktop;
	const first = await api.chooseWorkspace();
	const send = (text) => talk("send", first, text, { call: "call-1", said: text });
	const card = (kind) =>
		until(async () => ((await talk("pending", first))?.kind === kind ? talk("pending", first) : undefined), kind);
	const command = "跑：node -e \"console.log('口头')\"";

	const job = await send(command);
	const second = await api.newSession(first);
	await desktop.state((state) => state.selected === second);
	const approval = await card("approval");
	assert.equal(approval.category, "command");
	assert.match(approval.command, /口头/);
	assert.deepEqual([approval.requestId, approval.remember, approval.prefixes], [job.requestId, undefined, undefined]);
	assert.equal(await api.decideApproval(approval.id, "once"), false, "界面上点的只认当前会话");
	await assert.rejects(talk("decide", approval.id, "always"), /只能允许这一次或拒绝/);
	assert.equal(await talk("decide", second, "once"), false, "编号不对不生效");
	assert.equal(await talk("decide", approval.id, "once"), true);
	assert.equal(await talk("decide", approval.id, "once"), false, "处理过的不再生效");
	assert.equal((await done(job.requestId)).status, "succeeded");
	assert.match((await talk("reply", first, job.requestId)).text, /口头/);

	// 同样的命令再来还要问：没有记住。拒绝后不运行。
	const denied = await send(command);
	const next = await card("approval");
	assert.equal(await talk("decide", next.id, "deny"), true);
	await done(denied.requestId);
	assert.doesNotMatch((await talk("reply", first, denied.requestId)).text, /结果：口头/);
	const events = await talk("events");
	assert.deepEqual(
		events.filter(({ event }) => event === "approval.decided").map(({ decision, by }) => [decision, by]),
		[
			["allow", "voice"],
			["deny", "voice"],
		],
	);
	assert.deepEqual(
		events
			.filter(({ event }) => event === "attention.needed")
			.map(({ session, requestId, kind }) => [session, requestId, kind]),
		[
			[first, job.requestId, "approval"],
			[first, denied.requestId, "approval"],
		],
	);

	// 等着批准时切成只读：卡片随之作废，再说「可以」也不运行。
	const guarded = await send(command);
	const stale = await card("approval");
	await api.selectSession(first);
	await api.setWriteMode(first, "read");
	assert.equal(await talk("decide", stale.id, "once"), false);
	await done(guarded.requestId);
	assert.doesNotMatch((await talk("reply", first, guarded.requestId)).text, /结果：口头/);
	await api.setWriteMode(first, "auto");
	await api.selectSession(second);

	// 任务说明是通话模型整理的，里面的网址不算用户给的，照样要问；用户亲口说过的才直接打开。
	const unknown = "https://unknown.invalid/a";
	const guessed = await talk("send", first, `看网页：${unknown}`, { call: "call-1", said: "帮我看看那个网站" });
	const page = await card("approval");
	assert.deepEqual([page.category, page.url], ["web", unknown]);
	await talk("decide", page.id, "deny");
	await done(guessed.requestId);
	const spokenUrl = "https://spoken.invalid/a";
	const given = await talk("send", first, `看网页：${spokenUrl}`, { call: "call-1", said: `打开 ${spokenUrl}` });
	await done(given.requestId);
	assert.equal(
		(await talk("events")).findLast(({ event }) => event === "approval.decided").reason,
		"known-link",
		"说过的网址不用再问",
	);

	// 提问：不停在那个会话也能答。
	const asked = await send("问我口径");
	const question = await card("question");
	assert.deepEqual(question.questions, questions);
	assert.equal(await api.answerQuestion(question.id, [{ selected: [1] }]), false);
	assert.equal(await talk("answer", question.id, [{ selected: [1] }]), true);
	await done(asked.requestId);
	assert.match((await talk("reply", first, asked.requestId)).text, /不含税/);

	// 计划模式开着：派的活按计划消息发，只读；口头批准后执行。
	await api.selectSession(first);
	await api.setPlanMode(first, true);
	const planned = await send("计划一下周报");
	await done(planned.requestId);
	const plan = await card("plan");
	assert.deepEqual([plan.requestId, plan.title], [planned.requestId, "整理周报"]);
	assert.equal((await api.history(first)).at(-1).plan, true);
	await api.selectSession(second);
	const approved = await talk("approvePlan", first, plan.requestId, plan.toolCallId);
	assert.equal((await done(approved.requestId)).status, "succeeded");
	assert.equal(await talk("pending", first), undefined);

	// 目标开着时不接，免得把派的活当成目标；补记不受影响。
	await api.selectSession(first);
	await api.setGoalMode(first, true);
	await assert.rejects(send("做事"), /「目标」开着/);
	await talk("record", first, said("闲聊", "嗯。"));
	assert.equal((await turns(first)).at(-1), "说:闲聊:succeeded");
});
