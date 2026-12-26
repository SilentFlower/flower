import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { openModelStream } from "../workbench/gateway.mjs";
import { describeModel } from "../workbench/model-settings.mjs";
import { createUsageLedger, dateKey } from "../workbench/usage-ledger.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const childMarker = "你是主会话派出的子代理";
// 每次对话调用的用量：提示 1000（其中缓存命中 600）、输出 200（其中推理 40）。
const chatUsage = {
	prompt_tokens: 1000,
	completion_tokens: 200,
	prompt_tokens_details: { cached_tokens: 600 },
	completion_tokens_details: { reasoning_tokens: 40 },
};
const titleUsage = { prompt_tokens: 50, completion_tokens: 10 };

// 在独立上下文中创建的数组原型不同，比较前转成本上下文的普通值。
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadFormat(window = {}) {
	runInNewContext(readFileSync(new URL("../workbench/ui/usage-format.js", import.meta.url), "utf8"), { window });
	return window.flowerUsage;
}

async function until(check, timeout = 15000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const result = await check();
		if (result) return result;
		if (Date.now() > deadline) throw new Error("等待条件超时");
		await delay(30);
	}
}

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

const systemOf = (messages) => textOf(messages.find(({ role }) => role === "system" || role === "developer"));

/** 本轮用户消息之后已有几条工具结果。 */
const toolResults = (messages) =>
	messages.slice(messages.findLastIndex(({ role }) => role === "user") + 1).filter(({ role }) => role === "tool").length;

test("格式化：tokens 按万、亿简写，费用按大小取位数，两种币种分开，速度与旧回答明细", () => {
	const format = loadFormat();
	assert.equal(format.tokens(9999), "9,999");
	assert.equal(format.tokens(10_000), "1 万");
	assert.equal(format.tokens(18_340), "1.8 万");
	assert.equal(format.tokens(123_000_000), "1.2 亿");
	assert.equal(format.money(12.345, "USD"), "$12.35");
	assert.equal(format.money(0.0421, "USD"), "$0.042");
	assert.equal(format.money(0.00423, "CNY"), "¥0.0042");
	assert.equal(format.money(0.00004, "USD"), "<$0.0001");
	assert.equal(format.money(0, "USD"), "$0.00");
	assert.equal(format.costs({ CNY: 0.3, USD: 0.042 }), "$0.042 + ¥0.300");
	assert.equal(format.costs({}), "");
	assert.equal(format.speed(420, 10_000), "42 tokens/秒");
	assert.equal(format.speed(420, 0), "");
	assert.equal(format.speed(600, 2), "300,000 tokens/秒");
	const usage = {
		calls: 4,
		subagentCalls: 2,
		input: 4340,
		cacheRead: 8000,
		cacheWrite: 0,
		output: 1204,
		reasoning: 310,
		outputMs: 28_667,
		models: ["claude-sonnet-5-5"],
		costs: { USD: 0.042 },
	};
	assert.equal(format.summary(usage), "1.4 万 tokens · $0.042");
	assert.deepEqual(plain(format.details(usage, false)), [
		["模型", "claude-sonnet-5-5"],
		["输入", "12,340（缓存命中 8,000）"],
		["输出", "1,204（推理 310）"],
		["速度", "42 tokens/秒"],
		["调用", "4 次模型（子代理 2 次）"],
		["费用", "$0.042"],
	]);
	// 升级前的回答只有归档 tokens，没有费用、速度与调用次数。
	const legacy = { input: 300, cacheRead: 0, cacheWrite: 0, output: 50, reasoning: 0 };
	assert.equal(format.summary(legacy), "350 tokens");
	assert.deepEqual(plain(format.details(legacy, true)), [
		["输入", "300"],
		["输出", "50"],
	]);
	// 服务没有返回用量时不显示。
	assert.equal(format.summary({ ...legacy, input: 0, output: 0 }), "");
});

test("企业策略指定显示币种：各处花费合成一种币种，按汇率折算；没有单价的仍为空", () => {
	const unified = (usage) => loadFormat({ flower: { policy: { usage } } });
	const yuan = unified({ currency: "CNY", rate: 7.3 });
	assert.equal(yuan.costs({ USD: 1, CNY: 0.7 }), "¥8.00");
	assert.equal(yuan.costs({ CNY: 0.7 }), "¥0.700");
	assert.equal(yuan.costs({}), "");
	assert.deepEqual(plain(yuan.amounts({ USD: 0.5 })), [{ currency: "CNY", amount: 3.65 }]);
	assert.equal(unified({ currency: "USD", rate: 7.3 }).costs({ USD: 1, CNY: 7.3 }), "$2.00");
	// 开源版没有这项策略：两种币种分开。
	assert.deepEqual(plain(loadFormat().amounts({ CNY: 1, USD: 2 })), [
		{ currency: "USD", amount: 2 },
		{ currency: "CNY", amount: 1 },
	]);
});

test("账本：按本机日期、服务、模型、币种累加，子代理计入父轮次，删除会话后统计不变，坏文件按空处理", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-usage-ledger-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sessionsDirectory = join(root, "sessions");
	let clock = new Date(2026, 11, 10, 9, 30).getTime();
	const errors = [];
	const open = () =>
		createUsageLedger({ directory: root, sessionsDirectory, now: () => clock, onError: (path) => errors.push(path) });
	let ledger = open();
	const used = (input, output, total = 0) => ({
		input,
		cacheRead: 10,
		cacheWrite: 0,
		output,
		reasoning: 1,
		cost: { total },
	});
	const owner = { session: "s-1", requestId: "r-1" };
	await ledger.add({
		owner,
		service: "公司网关",
		model: "m-a",
		currency: "USD",
		usage: used(100, 20, 0.5),
		outputMs: 400,
	});
	const turn = await ledger.add({
		owner,
		subagent: true,
		service: "公司网关",
		model: "m-a",
		currency: "USD",
		usage: used(50, 10, 0.25),
		outputMs: 100,
	});
	assert.deepEqual(turn, {
		calls: 2,
		subagentCalls: 1,
		input: 150,
		cacheRead: 20,
		cacheWrite: 0,
		output: 30,
		reasoning: 2,
		outputMs: 500,
		models: ["m-a"],
		costs: { USD: 0.75 },
	});
	// 没有单价的调用只计 tokens；没有归属的调用（自动标题、手动压缩）只进统计。
	assert.equal(await ledger.add({ service: "公司网关", model: "m-b", usage: used(40, 4, 9) }), undefined);
	clock = new Date(2026, 11, 11, 8, 0).getTime();
	await ledger.add({
		owner: { session: "s-2", requestId: "r-9" },
		service: "本机",
		model: "m-c",
		currency: "CNY",
		usage: used(5, 5, 0.1),
	});
	await ledger.flush();

	const today = await ledger.stats("today");
	assert.equal(today.series, undefined);
	assert.equal(today.tokens, 20);
	assert.deepEqual(today.costs, [{ currency: "CNY", amount: 0.1 }]);
	const week = await ledger.stats("7d");
	assert.equal(week.since, new Date(2026, 11, 10, 9, 30).getTime());
	assert.equal(week.series.length, 7);
	assert.deepEqual(week.series.slice(-2), [
		{ label: "12-10", tokens: 130 + 70 + 54 },
		{ label: "12-11", tokens: 20 },
	]);
	assert.deepEqual(
		week.costs.sort((a, b) => a.currency.localeCompare(b.currency)),
		[
			{ currency: "CNY", amount: 0.1 },
			{ currency: "USD", amount: 0.75 },
		],
	);
	assert.deepEqual(
		week.models.map(({ service, model, calls, input, costs }) => [service, model, calls, input, costs]),
		[
			["公司网关", "m-a", 2, 150, { USD: 0.75 }],
			["公司网关", "m-b", 1, 40, {}],
			["本机", "m-c", 1, 5, { CNY: 0.1 }],
		],
	);
	await assert.rejects(ledger.stats("week"), /无效的统计时间段/);

	// 重新打开后从文件恢复；删除会话只删每轮用量。
	ledger = open();
	assert.equal((await ledger.requests("s-1"))["r-1"].calls, 2);
	await ledger.remove(["s-1"]);
	await assert.rejects(access(join(sessionsDirectory, "usage", "s-1.json")));
	assert.deepEqual(await ledger.requests("s-1"), {});
	assert.equal((await ledger.stats("all")).tokens, 274);
	// 删除后迟到的调用只计入统计。
	assert.equal(await ledger.add({ owner, service: "公司网关", model: "m-a", usage: used(1, 1) }), undefined);
	await ledger.flush();
	await assert.rejects(access(join(sessionsDirectory, "usage", "s-1.json")));

	// 「全部」跨度超过 60 天时按月汇总。
	clock = new Date(2027, 2, 1, 12, 0).getTime();
	const all = await ledger.stats("all");
	assert.deepEqual(
		all.series.map(({ label }) => label),
		["2026-12", "2027-01", "2027-02", "2027-03"],
	);
	assert.equal(all.series[0].tokens, 286);

	// 坏文件按空账本处理并报告，不阻塞记账。
	await writeFile(join(root, "usage.json"), "{坏");
	ledger = open();
	assert.equal((await ledger.stats("all")).since, undefined);
	assert(errors.some((path) => path.endsWith("usage.json")));
	assert.equal(dateKey(new Date(2026, 0, 2, 23, 59).getTime()), "2026-01-02");
});

test("gateway：每次调用的终态恰好记一次用量，放弃重试的尝试不计，费用按模型单价，停止时记已消耗部分", async (t) => {
	const remote = await startMockModel({ attachmentReply: () => ({ text: "最终回复。" }), usage: chatUsage });
	t.after(() => remote.close());
	const settings = {
		baseUrl: remote.baseUrl,
		modelId: remote.modelId,
		models: [{ id: remote.modelId, price: { currency: "CNY", input: 2, output: 8 } }],
	};
	const model = describeModel(settings);
	const fast = { delays: [10, 20, 40], jitter: 0, maxWaitMs: 60_000, idleMs: 300 };
	const run = async (signal) => {
		const reports = [];
		const events = [];
		for await (const event of openModelStream({
			settings,
			model,
			context: { messages: [{ role: "user", content: "用量用例", timestamp: Date.now() }] },
			signal: signal ?? new AbortController().signal,
			policy: fast,
			onUsage: (info) => reports.push(info),
		}))
			events.push(event);
		return { reports, events };
	};
	remote.faults.push({ status: 503 });
	const { reports, events } = await run();
	assert.equal(events.at(-1).type, "done");
	assert.equal(reports.length, 1);
	const [{ purpose, usage, outputMs }] = reports;
	assert.equal(purpose, "chat");
	assert.deepEqual([usage.input, usage.cacheRead, usage.output, usage.reasoning], [400, 600, 200, 40]);
	// 缓存命中留空时按输入单价：(400 + 600) × 2 + 200 × 8，每百万 tokens。
	assert.ok(Math.abs(usage.cost.total - 0.0036) < 1e-12);
	assert.ok(Number.isFinite(outputMs) && outputMs >= 0);

	// 正文输出后用户停止：没有用量分片，仍按终态记一次，输出用时从首段正文算起。
	remote.faults.push({ silenceMs: 2000, text: "停止前的内容。" });
	const controller = new AbortController();
	const stopped = run(controller.signal);
	await delay(400);
	controller.abort();
	const aborted = await stopped;
	assert.equal(aborted.reports.length, 1);
	assert.equal(aborted.reports[0].usage.output, 0);
	assert.ok(aborted.reports[0].outputMs >= 300);
});

/**
 * 启动工作台、配置带用量的回环模型并选好工作区。
 * @returns 工作台、模型夹具、首个会话与资料目录
 */
async function setup(t, prefix, reply, capability) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const workspace = join(root, "合成工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "notes.txt"), "行动项：核对库存清单。");
	const fixture = await startMockModel({
		attachmentReply: (messages) => reply({ system: systemOf(messages), last: messages.at(-1), messages }),
		usage: ({ kind }) => (kind === "title" ? titleUsage : chatUsage),
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	await desktop.state((state) => state.ready);
	// 记忆摘要在重启后异步整理，会让统计的调用次数不确定；它的用量由 memory-desktop.test.mjs 核对。
	await desktop.api.setMemoryEnabled(false);
	await desktop.api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
		capability: { mode: "none", contextWindow: "65536", levels: [], ...capability },
		// 自带搜索缺省开启：注入的 400 会触发去掉搜索字段的重试，改变失败轮次与调用次数；这里只核对用量。
		webSearch: "off",
	});
	desktop.choose(workspace);
	const session = await desktop.api.chooseWorkspace();
	return { root, data: join(root, "profile", "local-workbench"), desktop, fixture, session };
}

test("经真实 Main：一轮三次调用累计到标题行，统计计入自动标题与手动压缩，重启保留，删除会话后统计不变", {
	timeout: 60000,
}, async (t) => {
	const { data, desktop, session } = await setup(
		t,
		"flower-usage-desktop-",
		({ system, messages }) => {
			if (system.includes("会话检查点")) return { text: "摘要：已读取行动项。" };
			const done = toolResults(messages);
			if (done === 0) return { toolCall: { name: "read_text_file", args: { path: "notes.txt" } } };
			if (done === 1) return { toolCall: { name: "list_workspace", args: { directory: "." } } };
			return { text: "已核对行动项。" };
		},
		{ price: { currency: "CNY", input: "2", output: "8", cacheRead: "" } },
	);
	const { api } = desktop;
	const { requestId } = await api.submit(session, "读取并核对行动项");
	const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
	assert.equal(terminal.status, "succeeded", terminal.failure?.message);
	const pushes = desktop.updates.filter((message) => message.kind === "usage" && message.requestId === requestId);
	assert.deepEqual(
		pushes.map(({ usage }) => usage.calls),
		[1, 2, 3],
	);
	const turn = pushes.at(-1).usage;
	assert.equal(pushes.at(-1).sessionId, session);
	assert.deepEqual(
		[turn.calls, turn.subagentCalls, turn.input, turn.cacheRead, turn.output, turn.reasoning, turn.models],
		[3, 0, 1200, 1800, 600, 120, ["local-test"]],
	);
	assert.ok(Math.abs(turn.costs.CNY - 0.0108) < 1e-9);
	const [row] = await api.history(session);
	assert.deepEqual(row.usage, turn);
	// 新回答也带归档 tokens，界面以 Main 记账的 usage 为准。
	assert.equal(row.archivedUsage.output, 600);

	// 自动标题只计入统计：3 次对话加 1 次标题。
	let stats = await until(async () => {
		const value = await api.usageStats("today");
		return value.models[0]?.calls === 4 && value;
	});
	assert.equal(stats.tokens, 3 * 1200 + 60);
	assert.equal(stats.costs.length, 1);
	assert.ok(Math.abs(stats.costs[0].amount - (0.0108 + 0.00018)) < 1e-9);
	assert.equal(stats.series, undefined);
	const week = await api.usageStats("7d");
	assert.equal(week.series.length, 7);
	assert.equal(week.series.at(-1).tokens, stats.tokens);
	await assert.rejects(api.usageStats("forever"), /无效的统计时间段/);

	// 手动压缩不属于任何轮次。
	assert.equal(await api.compactContext(session), true);
	stats = await until(async () => {
		const value = await api.usageStats("today");
		return value.models[0]?.calls === 5 && value;
	});
	assert.deepEqual((await api.history(session))[0].usage, turn);

	await desktop.restart();
	await desktop.state((state) => state.ready);
	// 重启后换了一份 preload 接口。
	const restarted = desktop.api;
	assert.deepEqual((await restarted.history(session))[0].usage, turn);
	assert.deepEqual(await restarted.usageStats("today"), stats);

	const turnFile = join(data, "sessions", "usage", `${session}.json`);
	await access(turnFile);
	await restarted.manageSidebar("session", session, "delete");
	await until(async () => {
		try {
			await access(turnFile);
			return false;
		} catch {
			return true;
		}
	});
	assert.deepEqual(await restarted.usageStats("today"), stats);
	assert.equal(JSON.parse(await readFile(join(data, "usage.json"), "utf8")).version, 1);
});

test("失败轮次记下已完成调用；没有单价时只计 tokens；子代理的调用计入派出它的父轮次", { timeout: 60000 }, async (t) => {
	const { desktop, fixture, session } = await setup(t, "flower-usage-subagent-", ({ system, last, messages }) => {
		if (system.includes(childMarker)) {
			if (last.role !== "tool") return { toolCall: { name: "read_text_file", args: { path: "notes.txt" } } };
			return { text: "子代理：行动项为核对库存清单" };
		}
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		if (input.includes("派子代理")) {
			if (last.role === "tool") return { text: `汇总：${textOf(last)}` };
			return { toolCall: { name: "subagent", args: { agent: "scout", task: "读取 notes.txt 的行动项" } } };
		}
		if (toolResults(messages) === 0) return { toolCall: { name: "read_text_file", args: { path: "notes.txt" } } };
		return { text: "不应到达" };
	});
	const { api } = desktop;
	// 第一次调用正常完成工具调用，第二次调用被服务拒绝。
	fixture.faults.push(null, { status: 400 });
	const failed = await api.submit(session, "读取后失败");
	const failedTerminal = await desktop.event(
		(event) => event.requestId === failed.requestId && event.type === "terminal",
		30000,
	);
	assert.equal(failedTerminal.status, "failed");
	const [failedRow] = await api.history(session);
	assert.deepEqual(
		[failedRow.usage.calls, failedRow.usage.input, failedRow.usage.output, failedRow.usage.costs],
		[2, 400, 200, {}],
	);
	assert.equal(failedRow.archivedUsage, undefined);

	const parent = await api.submit(session, "请派子代理读取行动项");
	const parentTerminal = await desktop.event(
		(event) => event.requestId === parent.requestId && event.type === "terminal",
		30000,
	);
	assert.equal(parentTerminal.status, "succeeded", parentTerminal.failure?.message);
	const row = await until(async () => {
		const found = (await api.history(session)).find(({ requestId }) => requestId === parent.requestId);
		return found?.usage?.calls === 4 && found;
	});
	// 父会话 2 次、子代理 2 次。
	assert.deepEqual([row.usage.calls, row.usage.subagentCalls, row.usage.output], [4, 2, 800]);
});

test("侧边追问的回答带上已记账的用量并收到推送；分叉出的会话沿用复制轮次的用量，统计不重复计入", {
	timeout: 60000,
}, async (t) => {
	const { data, desktop, session } = await setup(t, "flower-usage-side-fork-", ({ system }) =>
		system.includes("当前是侧边追问") ? { text: "侧边回答。" } : { text: "主会话回答。" },
	);
	const { api } = desktop;
	const { requestId } = await api.submit(session, "先回答一轮");
	assert.equal(
		(await desktop.event((event) => event.requestId === requestId && event.type === "terminal")).status,
		"succeeded",
	);
	const [row] = await api.history(session);
	assert.equal(row.usage.calls, 1);
	// 等自动标题记账完，统计不再变化：1 次对话 + 1 次标题。
	const before = await until(async () => {
		const value = await api.usageStats("today");
		return value.models[0]?.calls === 2 && value;
	});

	// 侧边追问：历史行带 usage，运行中按侧边追问会话推送。
	const side = await api.openSideChat(session);
	const asked = await api.submitSideChat(session, "侧边：再问一句");
	assert.equal(
		(await desktop.event((event) => event.requestId === asked.requestId && event.type === "terminal")).status,
		"succeeded",
	);
	const [sideRow] = await api.sideChatHistory(session);
	assert.deepEqual(
		[sideRow.usage.calls, sideRow.usage.input, sideRow.usage.cacheRead, sideRow.usage.output],
		[1, 400, 600, 200],
	);
	assert(
		desktop.updates.some(
			(message) => message.kind === "usage" && message.sessionId === side.id && message.requestId === asked.requestId,
		),
	);
	const afterSide = await until(async () => {
		const value = await api.usageStats("today");
		return value.models[0]?.calls === 3 && value;
	});
	assert.equal(afterSide.tokens, before.tokens + 1200);

	// 分叉：复制来的轮次与原会话显示相同的 usage，统计不变。
	const proposal = await api.sessionRevisionPreview(session, requestId, "fork");
	const { id: fork } = await api.applySessionRevision(session, requestId, "fork", proposal.revision, "", []);
	const [forkRow] = await api.history(fork);
	assert.equal(forkRow.requestId, requestId);
	assert.deepEqual(forkRow.usage, row.usage);
	await access(join(data, "sessions", "usage", `${fork}.json`));
	assert.deepEqual(await api.usageStats("today"), afterSide);
});

test("账本：服务商自带搜索并入本轮，次数累加，搜索词与来源去重，重读后仍在", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-usage-search-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sessionsDirectory = join(root, "sessions");
	const usage = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0, cost: { total: 0 } };
	const owner = { session: "s-search", requestId: "r-1" };
	let ledger = createUsageLedger({ directory: root, sessionsDirectory });
	await ledger.add({ owner, service: "Claude", model: "c", usage });
	assert.equal((await ledger.requests("s-search"))["r-1"].search, undefined);
	await ledger.add({
		owner,
		service: "Claude",
		model: "c",
		usage,
		search: { count: 2, queries: ["Flower"], sources: [{ title: "A", url: "https://a.example/" }] },
	});
	const turn = await ledger.add({
		owner,
		service: "Claude",
		model: "c",
		usage,
		search: {
			count: 1,
			queries: ["Flower", "发布"],
			sources: [
				{ title: "A", url: "https://a.example/" },
				{ title: "B", url: "https://b.example/" },
			],
		},
	});
	assert.deepEqual(turn.search, {
		count: 3,
		queries: ["Flower", "发布"],
		sources: [
			{ title: "A", url: "https://a.example/" },
			{ title: "B", url: "https://b.example/" },
		],
	});
	await ledger.flush();
	ledger = createUsageLedger({ directory: root, sessionsDirectory });
	assert.deepEqual((await ledger.requests("s-search"))["r-1"].search, turn.search);
});
