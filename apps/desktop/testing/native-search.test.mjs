import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { openModelStream } from "../workbench/gateway.mjs";
import { describeModel } from "../workbench/model-settings.mjs";
import {
	createSearchRecorder,
	modelSearchable,
	nativeSearch,
	searchByTool,
	withSearch,
} from "../workbench/native-search.mjs";

test("服务商没有关闭联网搜索就算开启：自动与开启相同，不按地址判断", () => {
	for (const service of [
		{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
		{ baseUrl: "https://api.deepseek.com/v1" },
		{ baseUrl: "https://ai.flower-cli.com/v1" },
		{ api: "anthropic-messages", baseUrl: "https://ai.flower-cli.com" },
	]) {
		assert.equal(nativeSearch(service), true, JSON.stringify(service));
		assert.equal(nativeSearch({ ...service, webSearch: "auto" }), true);
		assert.equal(nativeSearch({ ...service, webSearch: "on" }), true);
		assert.equal(nativeSearch({ ...service, webSearch: "off" }), false);
	}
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

test("模型能否自带搜索：只有条目写明 webSearch 为 false 才算不支持，缺省看服务当前的模型", () => {
	const service = { modelId: "pro", models: [{ id: "pro", webSearch: false }, { id: "flash" }] };
	assert.equal(modelSearchable(service), false);
	assert.equal(modelSearchable(service, "flash"), true);
	assert.equal(modelSearchable(service, "没列出的"), true);
	assert.equal(modelSearchable(undefined), true);
});

test("DeepSeek：按模型名追加它自己的搜索工具并写明已开启，不带 web_search_options，不改原请求体", () => {
	const hint = "本轮已开启服务商自带的联网搜索：需要最新信息时直接用它搜索，不要说没有搜索工具。";
	const tools = [{ type: "function", function: { name: "read_text_file" } }];
	const messages = [
		{ role: "system", content: "基础提示" },
		{ role: "user", content: "杭州天气" },
	];
	const payload = { model: "deepseek-flash", messages, tools };
	const viaGateway = withSearch("openai-completions", "https://ai.flower-cli.com/v1", payload);
	assert.deepEqual(viaGateway, {
		model: "deepseek-flash",
		messages: [{ role: "system", content: `基础提示\n\n${hint}` }, messages[1]],
		tools: [...tools, { type: "deepseek_web_search" }],
	});
	assert.equal("web_search_options" in viaGateway, false);
	assert.deepEqual(payload, { model: "deepseek-flash", messages, tools });
	assert.equal(messages[0].content, "基础提示");
	// 不分大小写、不看地址；没有工具时只带搜索工具。
	assert.deepEqual(
		withSearch("openai-completions", "https://api.deepseek.com/v1", {
			model: "DeepSeek-V4-Flash",
			messages: [{ role: "developer", content: "开发者提示" }],
		}),
		{
			model: "DeepSeek-V4-Flash",
			messages: [{ role: "developer", content: `开发者提示\n\n${hint}` }],
			tools: [{ type: "deepseek_web_search" }],
		},
	);
	// 没有系统消息时在最前面插入一条。
	assert.deepEqual(
		withSearch("openai-completions", "https://ai.flower-cli.com/v1", { model: "deepseek-flash", messages: [messages[1]] })
			.messages,
		[{ role: "system", content: hint }, messages[1]],
	);
	// 智谱地址优先；其他接口与非 DeepSeek 模型不变。
	assert.equal(
		withSearch("openai-completions", "https://open.bigmodel.cn/api/paas/v4", { model: "deepseek-x", messages }).tools[0]
			.type,
		"web_search",
	);
	assert.deepEqual(
		withSearch("anthropic-messages", "https://api.deepseek.com/anthropic", { model: "deepseek-flash", messages }),
		{ model: "deepseek-flash", messages, tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }] },
	);
	// 企业网关给模型另起了名字：按条目声明的目录模型认，请求里的模型名不变。
	const renamed = withSearch(
		"openai-completions",
		"https://ai.flower-cli.com/v1",
		{ model: "gw-flash", messages },
		"deepseek-flash",
	);
	assert.deepEqual([renamed.model, renamed.tools], ["gw-flash", [{ type: "deepseek_web_search" }]]);
	assert.equal("web_search_options" in renamed, false);
	assert.deepEqual(withSearch("openai-completions", "https://ai.flower-cli.com/v1", { model: "glm-5", messages }), {
		model: "glm-5",
		messages,
		web_search_options: {},
	});
});

test("DeepSeek：从 server_tool_calls 与 usage.server_tool_use 记下搜索，读网页不计", () => {
	const recorder = createSearchRecorder();
	recorder.event({ choices: [{ index: 0, delta: { content: "杭州" }, server_tool_event: { type: "call_started" } }] });
	recorder.event({
		choices: [
			{
				index: 0,
				delta: {
					server_tool_calls: [
						{
							index: 0,
							calls: [
								{
									type: "deepseek_web_search",
									kind: "deep_search",
									action: { type: "search", queries: ["杭州 天气", "杭州 今日 天气"] },
									status: "completed",
									sources: [{ type: "url", url: "https://w.example/hz", title: "杭州天气" }],
								},
							],
						},
						{
							index: 1,
							calls: [
								{
									type: "deepseek_web_search",
									kind: "deep_search",
									action: { type: "open_page", url: "https://p.example/" },
									status: "completed",
									page: {},
								},
							],
						},
					],
					annotations: [{ type: "url_citation", url_citation: { url: "https://p.example/", title: "预报" } }],
				},
				finish_reason: "stop",
			},
		],
	});
	recorder.event({ choices: [], usage: { server_tool_use: { tool_search: 2, tool_fetch: 1, tool_image_search: 0 } } });
	assert.deepEqual(recorder.result(), {
		count: 2,
		queries: ["杭州 天气", "杭州 今日 天气"],
		sources: [
			{ url: "https://p.example/", title: "预报" },
			{ url: "https://w.example/hz", title: "杭州天气" },
		],
	});
});

test("DeepSeek：没有结果的搜索（failed）不记成搜索过", () => {
	const recorder = createSearchRecorder();
	const call = { type: "deepseek_web_search", action: { type: "search", queries: ["杭州 天气"] }, status: "failed" };
	recorder.event({
		choices: [{ index: 0, delta: { server_tool_calls: [{ index: 0, calls: [call] }] }, finish_reason: "stop" }],
	});
	assert.equal(recorder.result(), undefined);
});

test("由工具发起自带搜索：只有 Chat Completions 的 DeepSeek 模型，网关另起的名字按 catalog 认", () => {
	const gateway = "https://ai.flower-cli.com/v1";
	const renamed = { baseUrl: gateway, modelId: "gw-flash", models: [{ id: "gw-flash", catalog: "deepseek-flash" }] };
	assert.equal(searchByTool({ baseUrl: gateway, modelId: "DeepSeek-V4-Flash" }), true);
	assert.equal(searchByTool({ ...renamed, api: "openai-completions" }), true);
	assert.equal(searchByTool({ baseUrl: gateway, modelId: "glm-5" }), false);
	assert.equal(searchByTool({ baseUrl: "https://open.bigmodel.cn/api/paas/v4", modelId: "deepseek-x" }), false);
	const claude = { api: "anthropic-messages", baseUrl: "https://api.deepseek.com/anthropic", modelId: "deepseek-flash" };
	assert.equal(searchByTool(claude), false);
	assert.equal(searchByTool(undefined), false);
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

test("网关：DeepSeek 模型带上搜索工具与提示，正文不受影响并记下搜索；被拒时工具与提示一起去掉", async (t) => {
	const { bodies, baseUrl } = await server(t, (input, res) => {
		const searching = input.tools?.some((tool) => tool.type === "deepseek_web_search");
		if (searching && input.messages.at(-1).content.includes("拒绝")) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "unknown tool type deepseek_web_search" } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (data) =>
			res.write(
				`data: ${JSON.stringify({ id: "d", object: "chat.completion.chunk", created: 1, model: input.model, ...data })}\n\n`,
			);
		send({ choices: [{ index: 0, delta: { role: "assistant", content: "杭州今天小雨。" }, finish_reason: null }] });
		send({
			choices: [
				{
					index: 0,
					delta: searching
						? {
								server_tool_calls: [
									{
										index: 0,
										calls: [
											{
												type: "deepseek_web_search",
												action: { type: "search", queries: ["杭州 天气"] },
												status: "completed",
												sources: [{ type: "url", url: "https://w.example/hz", title: "杭州天气" }],
											},
										],
									},
								],
							}
						: {},
					finish_reason: "stop",
				},
			],
		});
		send({
			choices: [],
			usage: {
				prompt_tokens: 10,
				completion_tokens: 5,
				total_tokens: 15,
				...(searching && { server_tool_use: { tool_search: 1, tool_fetch: 0, tool_image_search: 0 } }),
			},
		});
		res.end("data: [DONE]\n\n");
	});
	const settings = { baseUrl, modelId: "deepseek-flash" };
	const model = describeModel(settings);
	const usages = [];
	const context = (content) =>
		normalizeContext({ systemPrompt: "基础提示", messages: [{ role: "user", content, timestamp: Date.now() }] });
	const events = await drain({
		settings,
		model,
		search: true,
		context: context("杭州天气"),
		onUsage: (info) => usages.push(info),
	});
	const done = events.at(-1);
	assert.equal(done.type, "done");
	assert.deepEqual(
		done.message.content.filter((part) => part.type === "text").map((part) => part.text),
		["杭州今天小雨。"],
	);
	const sent = JSON.parse(bodies[0]);
	assert.deepEqual(sent.tools, [{ type: "deepseek_web_search" }]);
	assert.equal("web_search_options" in sent, false);
	assert.match(sent.messages[0].content, /^基础提示\n\n本轮已开启服务商自带的联网搜索/);
	assert.deepEqual(usages[0].search, {
		count: 1,
		queries: ["杭州 天气"],
		sources: [{ url: "https://w.example/hz", title: "杭州天气" }],
	});
	let rejected = 0;
	const before = bodies.length;
	const retried = await drain({
		settings,
		model,
		search: true,
		context: context("拒绝搜索工具"),
		onSearchRejected: () => rejected++,
	});
	assert.equal(retried.at(-1).type, "done");
	assert.equal(rejected, 1);
	const [first, second] = bodies.slice(before).map((body) => JSON.parse(body));
	assert.deepEqual(first.tools, [{ type: "deepseek_web_search" }]);
	assert.equal(second.tools, undefined);
	assert.equal(second.messages[0].content, "基础提示");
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

test("网关：托管服务的扩展在发送前改写请求体，看到的是加好搜索字段的内容；不能改 model 与 stream，出错时不发出也不重试", async (t) => {
	const { bodies, baseUrl } = await server(t, (input, res) => {
		if (input.tools?.length && input.messages.at(-1).content.includes("拒绝")) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "unknown tool" } }));
			return;
		}
		chatReply(res, "答复");
	});
	const model = describeModel({ baseUrl, modelId: "gw" });
	const seen = [];
	const run = (request, options = {}) =>
		drain({ settings: { name: "公司模型", baseUrl, modelId: "gw", request }, model, ...options });
	const ask = (content) => ({ messages: [{ role: "user", content, timestamp: Date.now() }] });

	// 直接改传入的对象、不返回，或返回新对象，都算数；搜索与否、用途一并告诉扩展。
	await run(
		(body, info) => {
			seen.push({ info, had: "web_search_options" in body });
			delete body.web_search_options;
			body.tools = [{ type: "gw_search" }];
		},
		{ search: true },
	);
	assert.deepEqual(seen, [{ info: { model: "gw", purpose: "chat", search: true }, had: true }]);
	let sent = JSON.parse(bodies.at(-1));
	assert.deepEqual([sent.tools, sent.web_search_options, sent.model], [[{ type: "gw_search" }], undefined, "gw"]);
	await run((body, { search, purpose }) => ({ ...body, metadata: { search: String(search), purpose } }), {
		purpose: "summary",
		search: true,
	});
	sent = JSON.parse(bodies.at(-1));
	assert.deepEqual(sent.metadata, { search: "false", purpose: "summary" });

	// 服务商拒绝搜索后重发的那次 search 为假，扩展据此不再加。
	let rejected = 0;
	const events = await run((body, { search }) => (search ? { ...body, tools: [{ type: "gw_search" }] } : body), {
		search: true,
		context: ask("拒绝"),
		onSearchRejected: () => rejected++,
	});
	assert.deepEqual([events.at(-1).type, rejected, JSON.parse(bodies.at(-1)).tools], ["done", 1, undefined]);

	const before = bodies.length;
	const retries = [];
	const logs = [];
	const unhandled = [];
	const caught = (reason) => unhandled.push(reason);
	process.on("unhandledRejection", caught);
	t.after(() => process.off("unhandledRejection", caught));
	for (const [request, message] of [
		[(body) => ({ ...body, model: "别的模型" }), /不能改 model 与 stream/],
		[
			(body) => {
				body.stream = false;
			},
			/不能改 model 与 stream/,
		],
		[async (body) => body, /要同步返回请求体对象/],
		[
			async () => {
				throw new Error("异步里读不到配置");
			},
			/要同步返回请求体对象/,
		],
		[() => null, /要同步返回请求体对象/],
		[() => "x", /要同步返回请求体对象/],
		[
			() => {
				throw new Error("prompt is too long: 9 tokens > 8 maximum");
			},
			/^扩展抛出 Error$/,
		],
		[
			() => {
				JSON.parse("预算正文：甲方报价 42 万");
			},
			/^扩展抛出 SyntaxError$/,
		],
	]) {
		const failed = (await run(request, { onRetry: (info) => retries.push(info), log: (entry) => logs.push(entry) })).at(
			-1,
		);
		// 对话里是固定的一句，不带扩展的原文（里面的字样可能被当成上下文超长）；原因在运行日志里。
		assert.deepEqual(
			[failed.type, failed.error.errorMessage],
			["error", "模型请求没有发出：企业扩展改写请求时出错，请联系管理员。"],
		);
		assert.deepEqual([logs.at(-1).category, logs.at(-1).kind], ["model-failed", "rewrite"]);
		assert.match(logs.at(-1).message, message);
	}
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.doesNotMatch(JSON.stringify(logs), /预算|报价/, "扩展的报错原文可能抄着对话内容，不进日志");
	assert.equal(bodies.length, before, "出错时一个请求都不发出");
	assert.deepEqual([retries, unhandled], [[], []]);
});
