import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function text(message) {
	return typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("\n");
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

/**
 * 启动带回环模型的桌面：对话回复按 replies 队列给出（用完时回「已回答。」），并记下每次请求的消息。
 * @param {import("node:test").TestContext} t 测试上下文
 * @param {object} [options] 回环模型的额外选项
 * @returns {Promise<object>} 桌面、接口、提问与重启函数、回复队列与观察记录
 */
async function setup(t, options = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-memory-auto-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const replies = [];
	const requests = [];
	const fixture = await startMockModel({
		...options,
		attachmentReply(messages) {
			requests.push(messages);
			return replies.shift() ?? { text: "已回答。" };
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
	await api.saveModel({ serviceId: "", name: "回环夹具", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	const ask = async (id, input) => {
		if ((await api.state()).selected !== id) await api.selectSession(id);
		const { requestId } = await api.submit(id, input);
		const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
		assert.equal(terminal.status, "succeeded", terminal.failure?.message);
		return { requestId, system: text(requests.at(-1)?.find(({ role }) => role === "system")) };
	};
	// 空闲计时 5 分钟，测试中不等待：重启后启动扫描补做摘要。
	const restart = async () => {
		await desktop.restart();
		await desktop.state((state) => state.ready);
	};
	desktop.choose(workspace);
	const first = await api.chooseWorkspace();
	// 工作区在第一条消息发出后才进入列表，用到时再取。
	const page = async () => (await api.memoryState()).workspaces.find(({ current }) => current);
	return { root, desktop, api, fixture, replies, requests, ask, restart, first, page };
}

test("自动归纳：整理摘要后归纳长期做法，核对引文后记到本工作区并排在手动偏好之后；删掉不再归纳，关掉不请求，整理期间清空丢弃，转为手动", {
	timeout: 180000,
}, async (t) => {
	let learned = [];
	let hold;
	const { api, fixture, ask, restart, first, page } = await setup(t, {
		learnReply: async () => {
			await hold;
			return { text: JSON.stringify({ preferences: learned }) };
		},
	});
	const learns = () => fixture.observations.learns;

	// 一、不说「记住」：整理后把原话与已有偏好交给模型（关推理），只存引文对得上、合规的。
	await ask(first, "以后金额都用万元，保留两位小数。这次先列表格。");
	learned = [
		{ text: "金额用万元，保留两位小数", quote: "以后金额都用万元，保留两位小数" },
		{ text: "每次都先列表格", quote: "这次先列个表格" },
		{ text: "用 sk-abcdefghijklmnop 调接口", quote: "以后金额都用万元" },
	];
	await restart();
	await until(() => learns().length === 1);
	const { workspaceId } = await page();
	assert.match(learns()[0].body, /<preferences>\n（无）\n<\/preferences>/);
	assert.match(learns()[0].body, /<user_words>\n以后金额都用万元，保留两位小数。这次先列表格。\n<\/user_words>/);
	assert.equal(learns()[0].reasoning, null);
	const entries = await until(async () => {
		const { entries: list } = await page();
		return list.length && list;
	});
	const title = (await api.state()).sessions.find(({ id }) => id === first).title;
	assert.deepEqual(
		entries.map(({ entry, text: value, auto }) => [entry, value, auto.quote, auto.session, auto.title]),
		[["w1", "金额用万元，保留两位小数", "以后金额都用万元，保留两位小数", first, title]],
	);

	// 下一个请求：手动的本工作区、全局在前，自动归纳在后并注明优先级更低。
	await api.saveMemoryPreference({ scope: "workspace", workspaceId, text: "结论写在开头" });
	await api.saveMemoryPreference({ scope: "global", text: "回答用中文" });
	const { system } = await ask(first, "下一问");
	assert.match(
		system,
		/标「自动归纳」的是从用户以前的话里推断的，优先级低于其余条目。\n- w2（本工作区）结论写在开头\n- g1（全局）回答用中文\n- w1（本工作区 · 自动归纳）金额用万元，保留两位小数/,
	);

	// 二、删掉后同样的话不再归纳回来；同一批里新的一条照常存。
	await api.deleteMemoryPreference({ scope: "workspace", workspaceId, entry: "w1" });
	await ask(first, "再说一遍：以后金额都用万元，保留两位小数；以后日期都写全");
	learned = [
		{ text: "金额用万元，保留两位小数", quote: "以后金额都用万元，保留两位小数" },
		{ text: "日期写全", quote: "以后日期都写全" },
	];
	await restart();
	await until(() => learns().length === 2);
	assert.match(learns()[1].body, /- w2（本工作区）结论写在开头\n- g1（全局）回答用中文/);
	const after = await until(async () => {
		const { entries: list } = await page();
		return list.some(({ text: value }) => value === "日期写全") && list;
	});
	assert.deepEqual(
		after.map(({ entry, text: value, auto }) => [entry, value, Boolean(auto)]),
		[
			["w2", "结论写在开头", false],
			["w3", "日期写全", true],
		],
	);

	// 三、转为手动：去掉来源，开始占手动偏好的额度。
	const kept = await api.keepMemoryPreference({ workspaceId, entry: "w3" });
	assert.equal(
		kept.workspaces.find(({ current }) => current).entries.some(({ auto }) => auto),
		false,
	);

	// 四、关掉自动归纳后摘要照常，不再发归纳请求。
	await api.setMemoryAutoLearn(false);
	assert.equal((await api.memoryState()).autoLearn, false);
	const summaries = fixture.observations.memory.length;
	await ask(first, "以后报表都加页码");
	await restart();
	await until(() => fixture.observations.memory.length === summaries + 1);
	await delay(800);
	assert.equal(learns().length, 2);

	// 五、整理期间清空本工作区：归纳结果丢弃。
	await api.setMemoryAutoLearn(true);
	let release;
	hold = new Promise((resolve) => {
		release = resolve;
	});
	learned = [{ text: "报表加页码", quote: "以后报表都加页码" }];
	await ask(first, "以后报表都加页码，别漏了");
	await restart();
	await until(() => learns().length === 3);
	await api.clearMemory({ workspaceId });
	release();
	await delay(800);
	assert.deepEqual((await page()).entries, []);
});

test("归纳失败时记 memory-learn-failed，摘要照常写入", { timeout: 120000 }, async (t) => {
	const { root, fixture, ask, restart, first, page } = await setup(t, {
		learnReply: async () => ({ status: 400 }),
	});
	await ask(first, "以后金额都用万元");
	await restart();
	await until(async () => (await page()).summaries.length === 1);
	const failed = await until(async () => {
		const text = await readFile(join(root, "profile", "logs", "flower-desktop.log"), "utf8").catch(() => "");
		return text
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.find(({ c }) => c === "memory-learn-failed");
	});
	assert.equal(typeof failed.reason, "string");
	assert.equal(fixture.observations.learns.length, 1);
	assert.deepEqual((await page()).entries, []);
});

test("本次用到的记忆：回复末尾的标记在流式、历史、复制、导出、搜索、摘要与下一轮上下文里都去掉；历史行带用到的条目与读过的会话，重启后还在", {
	timeout: 180000,
}, async (t) => {
	const { desktop, api, fixture, replies, requests, ask, restart, first: old, page } = await setup(t);
	await ask(old, "核对预算表 B7 的差额");
	const { workspaceId } = await page();
	await api.saveMemoryPreference({ scope: "workspace", workspaceId, text: "金额用万元" });
	await api.saveMemoryPreference({ scope: "global", text: "回答用中文" });
	const first = await api.newSession(old);

	// 先读以前的会话，再回复；标记跨分片，带一个对不上的编号。
	replies.push(
		{ toolCall: { name: "memory", args: { action: "read", conversation: old } } },
		{ chunks: ["金额已按万元", "列出。\n<mem", "ory-used>w1 g1 w9</memory-used>"] },
	);
	const { requestId, system } = await ask(first, "接着上次的预算表");
	assert.match(system, /另起一行写 <memory-used>/);
	const deltas = desktop.updates
		.filter(({ kind, event }) => kind === "event" && event.requestId === requestId && event.type === "text_delta")
		.map(({ event }) => event.delta);
	assert.equal(deltas.join(""), "金额已按万元列出。");
	const row = async () => (await api.history(first)).find((item) => item.requestId === requestId);
	// 读过的会话记下读取时的标题。
	const oldTitle = (await api.state()).sessions.find(({ id }) => id === old).title;
	const expected = {
		entries: [
			{ entry: "w1", text: "金额用万元" },
			{ entry: "g1", text: "回答用中文" },
		],
		conversations: [{ conversation: old, title: oldTitle }],
	};
	assert.equal((await row()).text, "金额已按万元列出。");
	assert.deepEqual((await row()).memoryUsed, expected);

	// 复制、导出与搜索都看不到标记。
	await api.copyReply(first, requestId);
	assert.equal(desktop.clipboardWrites.at(-1).text, "金额已按万元列出。");
	await api.copySessionMarkdown(first);
	assert.match(desktop.clipboardWrites.at(-1).text, /金额已按万元列出。/);
	assert.doesNotMatch(desktop.clipboardWrites.at(-1).text, /memory-used/);
	assert.deepEqual(await api.searchSessions("memory-used"), []);
	assert.equal((await api.searchSessions("按万元列出")).length, 1);

	// 没有标记时不显示；不在末尾、不是编号的原样保留。
	replies.push({ text: "这次没有用到记忆。" });
	const plain = await ask(first, "普通问题");
	replies.push({ text: "可以用 <memory-used>w1</memory-used> 标注，见上。" });
	const inline = await ask(first, "标记怎么写");
	const rows = await api.history(first);
	assert.equal(rows.find((item) => item.requestId === plain.requestId).memoryUsed, undefined);
	const kept = rows.find((item) => item.requestId === inline.requestId);
	assert.equal(kept.text, "可以用 <memory-used>w1</memory-used> 标注，见上。");
	assert.equal(kept.memoryUsed, undefined);

	// 下一轮上下文里的上一条回复也已去掉标记。
	const context = requests
		.at(-1)
		.filter(({ role }) => role === "assistant")
		.map(text);
	assert(context.some((value) => value.includes("金额已按万元列出。")));
	assert(!context.some((value) => /<memory-used>w1 g1/.test(value)));

	// 重启后历史行仍带用到的记忆；摘要的输入里没有标记。
	await restart();
	assert.deepEqual((await row()).memoryUsed, expected);
	const summary = await until(() => fixture.observations.memory.find(({ body }) => body.includes("金额已按万元列出。")));
	assert.doesNotMatch(summary.body, /<memory-used>w1 g1/);
});

test("群聊成员的发言去掉回复末尾的标记", { timeout: 120000 }, async (t) => {
	const { desktop, api, replies } = await setup(t);
	const member = (name, preset) => ({
		name,
		intro: `${name}的简介`,
		persona: `${name}的人设`,
		writeMode: "read",
		model: null,
		avatar: { preset },
	});
	const writer = await api.savePartner(member("写手", "a01"));
	const checker = await api.savePartner(member("校对", "a02"));
	const groupWorkspace = await api.pickGroupWorkspace();
	const group = await api.saveGroup({
		name: "周报",
		members: [writer.id, checker.id],
		leader: writer.id,
		workspaceId: groupWorkspace,
		autoDivide: false,
	});
	await api.selectGroup(group.id);
	replies.push({ chunks: ["周报按万元", "写好了。\n<memory-used>p1</memory-used>"] }, { text: "NO_REPLY" });
	await api.sendGroup(group.id, "@写手 写一下周报");
	await desktop.state((state) => state.group?.running === false, 30000);
	const history = await until(async () => {
		const list = await api.groupHistory(group.id);
		return JSON.stringify(list).includes("周报按万元写好了。") && list;
	});
	assert.doesNotMatch(JSON.stringify(history), /memory-used/);
});

test("整理以前的会话：显示数量与预计读入字数，从新到旧逐个生成摘要、可停止且不归纳；删过摘要与清空前的会话不在其中", {
	timeout: 180000,
}, async (t) => {
	let release;
	let hold;
	const { api, fixture, ask, restart, first } = await setup(t, {
		memoryReply: async (body) => {
			await hold;
			return { text: `摘要：${body.match(/用户：(\S+)/)?.[1] ?? ""}` };
		},
	});
	const backfill = async () => (await api.memoryState()).backfill;
	// 新建会话要从当前选中的会话出发。
	const fresh = async () => api.newSession((await api.state()).selected);

	// 清空前的会话不整理。
	await ask(first, "清空前的会话");
	await api.clearMemory({ all: true });
	// 删过摘要的会话：先整理出摘要再删掉，留下删除记录。
	const deleted = await fresh();
	await ask(deleted, "删过摘要的会话");
	await restart();
	const workspaceId = (await api.memoryState()).workspaces.find(({ current }) => current).workspaceId;
	await until(async () => (await api.memoryState()).workspaces.some(({ summaries }) => summaries.length));
	for (const id of [first, deleted]) await api.deleteMemorySummary(workspaceId, id).catch(() => {});
	// 关闭期间结束的两个会话：重新打开后平时不会整理。
	await api.setMemoryEnabled(false);
	const older = await fresh();
	await ask(older, "较早的会话");
	await delay(20);
	const newer = await fresh();
	await ask(newer, "较新的会话");
	await api.setMemoryEnabled(true);
	const reply = [..."已回答。"].length;
	assert.deepEqual(await backfill(), {
		pending: 2,
		chars: [..."较早的会话"].length + [..."较新的会话"].length + reply * 2,
	});

	// 开始后先整理较新的；整理中停止，正在整理的做完为止。
	const before = fixture.observations.memory.length;
	hold = new Promise((resolve) => {
		release = resolve;
	});
	const started = await api.startMemoryBackfill();
	assert.equal(started.backfill.running, true);
	await until(() => fixture.observations.memory.length === before + 1);
	assert.match(fixture.observations.memory.at(-1).body, /用户：较新的会话/);
	assert.deepEqual(await backfill().then(({ running, done, total }) => ({ running, done, total })), {
		running: true,
		done: 0,
		total: 2,
	});
	const stopped = await api.stopMemoryBackfill();
	assert.equal(stopped.backfill.total, 1);
	release();
	await until(async () => !(await backfill()).running);
	assert.equal(fixture.observations.memory.length, before + 1);
	assert.deepEqual(await backfill(), { pending: 1, chars: [..."较早的会话"].length + reply });
	const summaries = (await api.memoryState()).workspaces.find(({ current }) => current).summaries;
	assert.deepEqual(
		summaries.map(({ session, content }) => [session, content]),
		[[newer, "摘要：较新的会话"]],
	);

	// 再开始一次整理剩下的，之后都已整理；整理旧会话不归纳。
	await api.startMemoryBackfill();
	await until(async () => (await backfill()).pending === 0 && !(await backfill()).running);
	assert.match(fixture.observations.memory.at(-1).body, /用户：较早的会话/);
	assert.equal(fixture.observations.learns.length, 1);
});
