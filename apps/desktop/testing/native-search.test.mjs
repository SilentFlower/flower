import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { openModelStream } from "../workbench/gateway.mjs";
import { describeModel } from "../workbench/model-settings.mjs";
import { createSearchRecorder, nativeSearch, officialSearch, withSearch } from "../workbench/native-search.mjs";

test("自动开启只认官方地址与对应接口；开启、关闭按用户设置", () => {
	const cases = [
		[{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }, true],
		[{ api: "anthropic-messages", baseUrl: "https://api.deepseek.com/anthropic" }, true],
		[{ baseUrl: "https://api.deepseek.com/v1" }, false],
		[{ api: "openai-responses", baseUrl: "https://api.openai.com/v1" }, true],
		[{ baseUrl: "https://api.openai.com/v1" }, false],
		[{ api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" }, true],
		[{ baseUrl: "https://open.bigmodel.cn/api/paas/v4" }, true],
		[{ baseUrl: "https://ai.flower-cli.com/v1" }, false],
		[{ api: "anthropic-messages", baseUrl: "https://ai.flower-cli.com" }, false],
	];
	for (const [service, expected] of cases) {
		assert.equal(officialSearch(service), expected, JSON.stringify(service));
		assert.equal(nativeSearch({ ...service, webSearch: "auto" }), expected);
	}
	assert.equal(nativeSearch({ baseUrl: "https://ai.flower-cli.com/v1", webSearch: "on" }), true);
	assert.equal(
		nativeSearch({ api: "anthropic-messages", baseUrl: "https://api.anthropic.com", webSearch: "off" }),
		false,
	);
	assert.equal(nativeSearch(undefined), false);
});

test("各接口的搜索字段：追加在原有工具之后，不改动其他字段", () => {
	const tools = [{ name: "read_web_page" }];
	assert.deepEqual(withSearch("anthropic-messages", "https://api.anthropic.com", { model: "m", tools }), {
		model: "m",
		tools: [...tools, { type: "web_search_20250305", name: "web_search", max_uses: 5 }],
	});
	assert.deepEqual(withSearch("openai-responses", "https://api.openai.com/v1", { input: [] }).tools, [
		{ type: "web_search" },
	]);
	assert.deepEqual(
		withSearch("google-generative-ai", "", {
			model: "g",
			config: { tools: [{ functionDeclarations: [] }], temperature: 1 },
		}),
		{ model: "g", config: { tools: [{ functionDeclarations: [] }, { googleSearch: {} }], temperature: 1 } },
	);
	assert.deepEqual(withSearch("openai-completions", "https://open.bigmodel.cn/api/paas/v4", { tools }).tools.at(-1), {
		type: "web_search",
		web_search: { enable: true, search_engine: "search_std" },
	});
	assert.deepEqual(withSearch("openai-completions", "https://ai.flower-cli.com/v1", { tools }), {
		tools,
		web_search_options: {},
	});
});

test("记录搜索：Claude 格式、Responses、Gemini 与 Chat 注解；搜索词与来源去重并有上限", () => {
	const claude = createSearchRecorder();
	for (const event of [
		{ type: "message_start", message: { usage: { input_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "server_tool_use", name: "web_search", input: {} } },
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"Flower ' } },
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '0.1.13"}' } },
		{ type: "content_block_stop", index: 0 },
		{
			type: "content_block_start",
			index: 1,
			content_block: {
				type: "web_search_tool_result",
				content: [
					{ type: "web_search_result", url: "https://a.example/", title: "A" },
					{ type: "web_search_result", url: "javascript:x", title: "坏" },
				],
			},
		},
		{
			type: "content_block_delta",
			index: 2,
			delta: { type: "citations_delta", citation: { url: "https://b.example/", title: "B" } },
		},
		{
			type: "content_block_delta",
			index: 2,
			delta: { type: "citations_delta", citation: { url: "https://a.example/", title: "A" } },
		},
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { server_tool_use: { web_search_requests: 2 } } },
	])
		claude.event(event);
	assert.deepEqual(claude.result(), {
		count: 2,
		queries: ["Flower 0.1.13"],
		sources: [
			{ url: "https://a.example/", title: "A" },
			{ url: "https://b.example/", title: "B" },
		],
	});
	const responses = createSearchRecorder();
	responses.event({ type: "response.output_item.done", item: { type: "web_search_call", action: { query: "天气" } } });
	responses.event({
		type: "response.output_text.annotation.added",
		annotation: { type: "url_citation", url: "https://w.example/", title: "W" },
	});
	assert.deepEqual(responses.result(), {
		count: 1,
		queries: ["天气"],
		sources: [{ url: "https://w.example/", title: "W" }],
	});
	const gemini = createSearchRecorder();
	gemini.event({
		candidates: [
			{
				groundingMetadata: {
					webSearchQueries: ["q1", "q2"],
					groundingChunks: [{ web: { uri: "https://g.example/", title: "g.example" } }],
				},
			},
		],
	});
	assert.equal(gemini.result().count, 2);
	const chat = createSearchRecorder();
	chat.event({
		choices: [
			{ delta: { annotations: [{ type: "url_citation", url_citation: { url: "https://c.example/", title: "C" } }] } },
		],
	});
	chat.event({ web_search: [{ title: "智谱", link: "https://z.example/" }] });
	assert.deepEqual(chat.result(), {
		count: 1,
		queries: [],
		sources: [
			{ url: "https://c.example/", title: "C" },
			{ url: "https://z.example/", title: "智谱" },
		],
	});
	const many = createSearchRecorder();
	for (let i = 0; i < 30; i++)
		many.event({
			choices: [{ delta: { annotations: [{ type: "url_citation", url_citation: { url: `https://s${i}.example/` } }] } }],
		});
	assert.equal(many.result().sources.length, 20);
	assert.equal(createSearchRecorder().result(), undefined);
});

/** Chat Completions 的流式回复；annotations 给出时在首个增量中带上。 */
function chatReply(res, text, annotations) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	const chunk = (delta, finish = null) =>
		res.write(
			`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
		);
	chunk({ role: "assistant", content: text, ...(annotations && { annotations }) });
	chunk({}, "stop");
	res.end("data: [DONE]\n\n");
}

async function server(t, handle) {
	const bodies = [];
	const instance = createServer(async (req, res) => {
		let raw = "";
		for await (const part of req) raw += part;
		bodies.push(raw);
		handle(JSON.parse(raw), res, bodies.length);
	});
	await new Promise((resolve) => instance.listen(0, "127.0.0.1", resolve));
	t.after(() => instance.close());
	return { bodies, baseUrl: `http://127.0.0.1:${instance.address().port}` };
}

async function drain(options) {
	const events = [];
	for await (const event of openModelStream({
		context: { messages: [{ role: "user", content: "今天的新闻", timestamp: Date.now() }] },
		signal: new AbortController().signal,
		policy: { delays: [10], jitter: 0, maxWaitMs: 1000, idleMs: 2000 },
		...options,
	}))
		events.push(event);
	return events;
}

test("网关：只在对话请求加字段，关闭时请求体不变；网关以 400 拒绝时去掉重试并通知一次，用量带上搜索来源", async (t) => {
	const { bodies, baseUrl } = await server(t, (input, res) => {
		if (input.web_search_options && input.messages.at(-1).content.includes("拒绝")) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Unrecognized request argument supplied: web_search_options" } }));
			return;
		}
		chatReply(
			res,
			"答复",
			input.web_search_options && [{ type: "url_citation", url_citation: { url: "https://n.example/", title: "新闻" } }],
		);
	});
	const settings = { baseUrl, modelId: "m" };
	const model = describeModel(settings);
	const usages = [];
	const onUsage = (info) => usages.push(info);
	await drain({ settings, model, onUsage });
	await drain({ settings, model, onUsage, search: true });
	await drain({ settings, model, onUsage, search: true, purpose: "summary" });
	const [plain, searched, summary] = bodies.map((body) => JSON.parse(body));
	// 摘要请求即使开启也不加字段，与关闭时的请求体逐字节相同。
	assert.equal(bodies[2], bodies[0]);
	assert.deepEqual({ ...searched, web_search_options: undefined }, { ...plain, web_search_options: undefined });
	assert.deepEqual(searched.web_search_options, {});
	assert.equal(summary.web_search_options, undefined);
	assert.equal(usages[0].search, undefined);
	assert.deepEqual(usages[1].search, { count: 1, queries: [], sources: [{ url: "https://n.example/", title: "新闻" }] });
	let rejected = 0;
	const before = bodies.length;
	const events = await drain({
		settings,
		model,
		search: true,
		context: { messages: [{ role: "user", content: "拒绝搜索字段", timestamp: Date.now() }] },
		onSearchRejected: () => rejected++,
	});
	assert.equal(events.at(-1).type, "done");
	assert.equal(rejected, 1);
	const retried = bodies.slice(before).map((body) => JSON.parse(body));
	assert.deepEqual(
		retried.map((body) => "web_search_options" in body),
		[true, false],
	);
	// 代搜与检测不回退：被拒即通知并以失败结束，只发 1 次请求。
	const strict = bodies.length;
	const failed = await drain({
		settings,
		model,
		search: true,
		searchFallback: false,
		context: { messages: [{ role: "user", content: "拒绝搜索字段", timestamp: Date.now() }] },
		onSearchRejected: () => rejected++,
	});
	assert.equal(failed.at(-1).type, "error");
	assert.equal(rejected, 2);
	assert.equal(bodies.length, strict + 1);
});

test("网关：Claude 格式带上服务端搜索工具，搜索块被跳过但记下搜索词、来源与次数", async (t) => {
	const { bodies, baseUrl } = await server(t, (_input, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		send({
			type: "message_start",
			message: {
				id: "m1",
				type: "message",
				role: "assistant",
				model: "claude",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 5, output_tokens: 1 },
			},
		});
		send({
			type: "content_block_start",
			index: 0,
			content_block: { type: "server_tool_use", id: "s1", name: "web_search", input: {} },
		});
		send({
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: '{"query":"Flower 发布"}' },
		});
		send({ type: "content_block_stop", index: 0 });
		send({
			type: "content_block_start",
			index: 1,
			content_block: {
				type: "web_search_tool_result",
				tool_use_id: "s1",
				content: [{ type: "web_search_result", url: "https://r.example/", title: "发布说明" }],
			},
		});
		send({ type: "content_block_stop", index: 1 });
		send({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } });
		send({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "0.1.13 已发布。" } });
		send({ type: "content_block_stop", index: 2 });
		send({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 9, server_tool_use: { web_search_requests: 1 } },
		});
		send({ type: "message_stop" });
		res.end();
	});
	const settings = { baseUrl, modelId: "claude", api: "anthropic-messages", apiKey: "k" };
	const usages = [];
	const events = await drain({
		settings,
		model: describeModel(settings),
		search: true,
		onUsage: (info) => usages.push(info),
	});
	const done = events.at(-1);
	assert.equal(done.type, "done");
	assert.deepEqual(
		done.message.content.map(({ type, text }) => ({ type, text })),
		[{ type: "text", text: "0.1.13 已发布。" }],
	);
	assert.deepEqual(JSON.parse(bodies[0]).tools.at(-1), { type: "web_search_20250305", name: "web_search", max_uses: 5 });
	assert.deepEqual(usages[0].search, {
		count: 1,
		queries: ["Flower 发布"],
		sources: [{ url: "https://r.example/", title: "发布说明" }],
	});
});
