import assert from "node:assert/strict";
import test from "node:test";
import { listAvailableModels, openModelStream } from "../workbench/gateway.mjs";
import {
	classify,
	failureText,
	isFailureText,
	networkCode,
	retryAfter,
	retryPolicy,
	waitFor,
} from "../workbench/model-failure.mjs";
import { describeModel } from "../workbench/model-settings.mjs";
import { startMockModel } from "./mock-model.mjs";

// 毫秒级的重试策略，只用于缩短测试时间；判定规则与正式策略相同。
const fast = { delays: [10, 20, 40], jitter: 0, maxWaitMs: 60_000, idleMs: 300 };

async function fixture(t) {
	const remote = await startMockModel({ attachmentReply: () => ({ text: "最终回复。" }) });
	t.after(() => remote.close());
	const settings = { baseUrl: remote.baseUrl, modelId: remote.modelId };
	return { remote, settings, model: describeModel(settings) };
}

/** 读完一次模型流，返回全部事件、重试通知与日志。 */
async function run({ settings, model }, options = {}) {
	const events = [];
	const retries = [];
	const logs = [];
	for await (const event of openModelStream({
		settings,
		model,
		context: { messages: [{ role: "user", content: "可靠性用例", timestamp: Date.now() }] },
		signal: options.signal ?? new AbortController().signal,
		policy: options.policy ?? fast,
		onRetry: (info) => {
			retries.push(info);
			options.onRetry?.(info);
		},
		log: (entry) => logs.push(entry),
		admit: options.admit,
		done: options.done,
	}))
		events.push(event);
	const terminal = events.at(-1);
	return { events, retries, logs, terminal };
}

const text = (events) =>
	events
		.filter(({ type }) => type === "text_delta")
		.map(({ delta }) => delta)
		.join("");

test("正文输出前依次遇到 503、429、连接重置时自动重试，最终只发布一次正文", async (t) => {
	const setup = await fixture(t);
	setup.remote.faults.push({ status: 503 }, { status: 429, headers: { "retry-after-ms": "30" } }, { reset: true });
	const { events, retries, logs, terminal } = await run(setup);
	assert.equal(terminal.type, "done");
	assert.equal(text(events), "最终回复。");
	assert.equal(events.filter(({ type }) => type === "start").length, 1);
	assert.deepEqual(
		retries.map(({ attempt, reason, status, delayMs }) => [attempt, reason, status, delayMs]),
		[
			[1, "unavailable", 503, 10],
			[2, "rate", 429, 30],
			[3, "network", undefined, 40],
		],
	);
	assert.equal(setup.remote.observations.arrivals.length, 4);
	assert.deepEqual(
		logs.map(({ category }) => category),
		["model-retry", "model-retry", "model-retry", "model-attempt"],
	);
	assert.equal(logs.at(-1).retries, 3);
	assert.equal(logs.at(-1).host, new URL(setup.settings.baseUrl).host);
	// 每条记录都带本次尝试的耗时，便于排查慢连接与超时。
	assert(logs.every(({ durationMs }) => Number.isFinite(durationMs) && durationMs >= 0));
});

test("认证失败、长时间限流、额度不足与其他 4xx 不重试，失败说明带状态码", async (t) => {
	const setup = await fixture(t);
	const cases = [
		[{ status: 401 }, "认证失败，请在模型设置中检查 API Key。（HTTP 401）"],
		[{ status: 429, headers: { "retry-after": "120" } }, "请求过于频繁，请稍后重试。（HTTP 429）"],
		[
			{ status: 429, body: { error: { message: "You exceeded your current quota", code: "insufficient_quota" } } },
			"额度不足，请检查模型服务账户的余额或套餐。（HTTP 429）",
		],
		[
			{ status: 400, body: { error: { message: "unknown model" } } },
			"模型服务拒绝了请求，请检查模型名与服务设置。（HTTP 400）",
		],
		[{ status: 501 }, "模型服务暂不可用，请稍后重试。（HTTP 501）"],
	];
	for (const [fault, expected] of cases) {
		const before = setup.remote.observations.arrivals.length;
		setup.remote.faults.push(fault);
		const started = Date.now();
		const { retries, terminal, logs } = await run(setup);
		assert.equal(terminal.type, "error");
		assert.equal(terminal.reason, "error");
		assert.equal(terminal.error.errorMessage, expected);
		assert.equal(retries.length, 0, expected);
		assert.equal(setup.remote.observations.arrivals.length - before, 1, expected);
		assert(Date.now() - started < 5000, "不应等待 Retry-After");
		assert.equal(logs.at(-1).category, "model-failed");
		assert(Number.isFinite(logs.at(-1).durationMs));
	}
	assert.equal(
		(await run(setup, { policy: { ...fast, delays: [] } })).terminal.type,
		"done",
		"关闭重试后正常请求不受影响",
	);
});

test("上下文超长改写为运行时识别的标记，不重试", async (t) => {
	const setup = await fixture(t);
	setup.remote.faults.push({
		status: 400,
		body: { error: { message: "This model's maximum context length is 8192 tokens.", code: "context_length_exceeded" } },
	});
	const { retries, terminal, logs } = await run(setup);
	assert.equal(terminal.error.errorMessage, "exceeds the context window");
	assert.equal(retries.length, 0);
	assert.equal(logs.at(-1).kind, "overflow");
	assert.equal(logs.at(-1).code, "context_length_exceeded");
});

test("正文输出一半后断开不自动重试，已输出文字只转发一次并保留在失败消息中", async (t) => {
	const setup = await fixture(t);
	setup.remote.faults.push({ resetAfter: "已经输出的一半" });
	const { events, retries, terminal } = await run(setup);
	assert.equal(retries.length, 0);
	assert.equal(setup.remote.observations.arrivals.length, 1);
	assert.equal(text(events), "已经输出的一半");
	assert.equal(terminal.error.errorMessage, "无法连接模型服务，请检查网络或代理设置。");
	assert.equal(terminal.error.content.find(({ type }) => type === "text")?.text, "已经输出的一半");
});

test("重试等待期间停止：本次以取消结束，不再发起新的请求", async (t) => {
	const setup = await fixture(t);
	setup.remote.faults.push({ status: 503 });
	const controller = new AbortController();
	const { retries, logs, terminal } = await run(setup, {
		signal: controller.signal,
		policy: { ...fast, delays: [500] },
		onRetry: () => setTimeout(() => controller.abort(), 20),
	});
	assert.equal(retries.length, 1);
	assert.equal(terminal.reason, "aborted");
	assert.deepEqual([logs.at(-1).category, logs.at(-1).outcome], ["model-stopped", "aborted"], "每种结局都要有一行日志");
	await new Promise((resolve) => setTimeout(resolve, 700));
	assert.equal(setup.remote.observations.arrivals.length, 1);
});

test("空闲超时：未收到响应头时重试，已开始应答后静默则以请求超时失败", async (t) => {
	const setup = await fixture(t);
	setup.remote.faults.push({ hangMs: 600 });
	const first = await run(setup);
	assert.equal(first.terminal.type, "done");
	assert.deepEqual(
		first.retries.map(({ reason }) => reason),
		["timeout"],
	);

	setup.remote.faults.push({ silenceMs: 800, text: "静默之前" });
	const before = setup.remote.observations.arrivals.length;
	const second = await run(setup);
	assert.equal(second.retries.length, 0);
	assert.equal(setup.remote.observations.arrivals.length - before, 1);
	assert.equal(second.terminal.reason, "error");
	assert.equal(second.terminal.error.stopReason, "error");
	assert.equal(second.terminal.error.errorMessage, "请求超时：模型服务连续 120 秒没有返回数据。");
	assert.equal(text(second.events), "静默之前");
});

test("持续输出的长回复按空闲计时，总时长超过空闲上限也完整收到", async (t) => {
	const setup = await fixture(t);
	// 分片间隔远小于空闲上限，并发运行时计时稍有延迟也不会误判；总时长明显超过空闲上限。
	setup.remote.faults.push({ slow: { chunks: 9, gapMs: 100 } });
	const started = Date.now();
	const { events, terminal } = await run(setup, { policy: { ...fast, idleMs: 500 } });
	assert.equal(terminal.type, "done");
	assert(Date.now() - started > 750);
	assert.equal(text(events), [...Array(9).keys()].map((index) => `片段${index + 1}。`).join(""));
});

test("用户中止正在输出的回复时原样转发取消", async (t) => {
	const setup = await fixture(t);
	setup.remote.faults.push({ slow: { chunks: 20, gapMs: 50 } });
	const controller = new AbortController();
	const events = [];
	const logs = [];
	for await (const event of openModelStream({
		...setup,
		context: { messages: [{ role: "user", content: "可靠性用例", timestamp: Date.now() }] },
		signal: controller.signal,
		policy: fast,
		log: (entry) => logs.push(entry),
	})) {
		events.push(event);
		if (event.type === "text_delta" && event.delta === "片段2。") controller.abort();
	}
	assert.equal(events.at(-1).reason, "aborted");
	assert.deepEqual([logs.at(-1).category, logs.at(-1).outcome], ["model-stopped", "aborted"]);
	assert.equal(setup.remote.observations.arrivals.length, 1);
});

test("模型列表在拿到可用响应前按同一规则重试，失败文案保持模型列表专用说明", async () => {
	const settings = { baseUrl: "http://127.0.0.1:9/v1", modelId: "a" };
	const responses = [new Response(null, { status: 503 }), Response.json({ data: [{ id: "a" }, { id: "b" }] })];
	const logs = [];
	assert.deepEqual(
		await listAvailableModels(settings, async () => responses.shift(), undefined, {
			log: (entry) => logs.push(entry),
			policy: fast,
		}),
		["a", "b"],
	);
	assert.deepEqual(
		logs.map(({ category, purpose, status }) => [category, purpose, status]),
		[["model-retry", "models", 503]],
	);
	assert(Number.isFinite(logs[0].durationMs));
	let calls = 0;
	await assert.rejects(
		listAvailableModels(
			settings,
			async () => {
				calls++;
				throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
			},
			undefined,
			{ policy: fast },
		),
		/无法连接模型列表/,
	);
	assert.equal(calls, 4);
	calls = 0;
	await assert.rejects(
		listAvailableModels(
			settings,
			async () => {
				calls++;
				return new Response(null, { status: 401 });
			},
			undefined,
			{ policy: fast },
		),
		/服务拒绝读取模型列表/,
	);
	assert.equal(calls, 1);
});

test("失败分类矩阵与说明文案", () => {
	const cases = [
		[{ status: 503 }, "", "unavailable", true],
		[{ status: 529 }, "", "unavailable", true],
		[{ status: 505 }, "", "unavailable", false],
		[{ status: 429 }, "", "rate", true],
		[{ status: 429 }, '{"code":"insufficient_quota"}', "quota", false],
		[{ status: 402 }, "", "quota", false],
		[{ status: 401 }, "", "auth", false],
		[{ status: 403 }, "", "auth", false],
		[{ status: 408 }, "", "timeout", false],
		[{ status: 404 }, "", "rejected", false],
		[{ network: "ECONNRESET" }, "", "network", true],
		[{ network: "net::ERR_CONNECTION_REFUSED" }, "", "network", true],
		[{ network: "net::ERR_CERT_AUTHORITY_INVALID" }, "", "network", false],
		[{ network: "net::ERR_PROXY_AUTH_UNSUPPORTED" }, "", "network", false],
		[{ network: "redirect" }, "", "network", false],
		[{}, "已拒绝不匹配的模型请求地址。", "unknown", false],
		[{ status: 200, streamError: "net::ERR_INCOMPLETE_CHUNKED_ENCODING" }, "", "network", true],
		[{ status: 200 }, "Stream ended without finish_reason", "network", true],
		[{ status: 200 }, "server overloaded", "unavailable", true],
		[{ status: 200 }, "something else", "unknown", false],
	];
	for (const [probe, message, kind, retry] of cases)
		assert.deepEqual(
			[classify(probe, message).kind, classify(probe, message).retry],
			[kind, retry],
			JSON.stringify(probe),
		);
	assert.deepEqual(classify({}, "", true), { kind: "timeout", retry: true });
	assert.deepEqual(classify({ status: 200 }, "", true), { kind: "timeout", retry: false, status: 200 });

	assert.equal(failureText("timeout", 408), "请求超时，请稍后重试。（HTTP 408）");
	assert.equal(failureText("network", 200), "无法连接模型服务，请检查网络或代理设置。");
	assert.equal(failureText("其他"), "模型请求未完成，请重试。");
	for (const kind of ["auth", "rate", "quota", "unavailable", "network", "timeout", "rejected", "rewrite", "unknown"])
		assert(isFailureText(failureText(kind, 500)), kind);
	assert(!isFailureText("模型请求未完成"));
	assert(!isFailureText("Request was aborted"));

	assert.equal(retryAfter(new Headers({ "retry-after-ms": "1500", "retry-after": "9" })), 1500);
	assert.equal(retryAfter(new Headers({ "retry-after": "2" })), 2000);
	assert(Math.abs(retryAfter(new Headers({ "retry-after": new Date(Date.now() + 5000).toUTCString() })) - 5000) < 1500);
	assert.equal(retryAfter(new Headers()), undefined);
	assert.equal(waitFor({ retry: true }, 0, retryPolicy, 61_000), undefined);
	assert.equal(waitFor({ retry: true }, 3, retryPolicy), undefined);
	const jittered = waitFor({ retry: true }, 1, retryPolicy);
	assert(jittered >= 1600 && jittered <= 2400);

	// Electron net.fetch 的错误只在消息里带 net::ERR_*（Windows 实测）；Node fetch 的错误码在 cause 链中。
	assert.equal(networkCode(new Error("net::ERR_EMPTY_RESPONSE")), "net::ERR_EMPTY_RESPONSE");
	assert.equal(networkCode(new Error("Attempted to redirect, but redirect policy was 'error'")), "redirect");
	assert.equal(
		networkCode(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) })),
		"ECONNREFUSED",
	);
	assert.equal(networkCode(new TypeError("fetch failed", { cause: new Error("unexpected redirect") })), "redirect");
	assert.equal(networkCode(new DOMException("timeout", "TimeoutError")), "TimeoutError");
});

test("受信扩展的模型裁决：每次逻辑调用只问一次（自动重试不再问），拒绝时按普通失败结束并带说明、不发请求；结束时 done 只调一次", async (t) => {
	const setup = await fixture(t);
	setup.remote.faults.push({ status: 503 }, { status: 503 });
	const asked = [];
	const finished = [];
	const allowed = await run(setup, {
		admit: async (info) => {
			asked.push([info.model, typeof info.characters, info.signal instanceof AbortSignal]);
		},
		done: (outcome) => finished.push(outcome),
	});
	assert.equal(allowed.terminal.type, "done");
	assert.equal(allowed.retries.length, 2);
	assert.deepEqual(asked, [[setup.model.id, "number", true]], "重试两次也只问一次");
	assert.deepEqual(finished, [{ model: setup.model.id, ok: true }]);

	const before = setup.remote.observations.attempts.length;
	finished.length = 0;
	const refused = await run(setup, {
		admit: async () => "企业策略拒绝了这次模型调用：下班时间",
		done: (outcome) => finished.push(outcome),
	});
	assert.equal(refused.terminal.type, "error");
	assert.equal(refused.terminal.error.errorMessage, "企业策略拒绝了这次模型调用：下班时间");
	assert.equal(isFailureText(refused.terminal.error.errorMessage), true, "worker 原样交给对话");
	assert.deepEqual(refused.retries, []);
	assert.deepEqual([refused.logs.at(-1).category, refused.logs.at(-1).outcome], ["model-stopped", "refused"]);
	assert.equal(setup.remote.observations.attempts.length, before, "不发请求");
	assert.deepEqual(finished, [{ model: setup.model.id, ok: false, error: "企业策略拒绝了这次模型调用：下班时间" }]);
});
