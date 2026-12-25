import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { listAvailableModels, openModelStream } from "../workbench/gateway.mjs";
import { failureText } from "../workbench/model-failure.mjs";
import {
	describeEffortPreset,
	findService,
	loadModelLibrary,
	publicService,
	rememberModelEffortCatalog,
	runtimeSelection,
	setModelEffort,
	updateService,
	writeModelLibrary,
} from "../workbench/model-library.mjs";
import { describeMaxTokens, parseMaxTokens, parseModelApi, sdkBaseUrl } from "../workbench/model-settings.mjs";
import { guessModelApi } from "../workbench/ui/model-apis.mjs";
import { startMockModel } from "./mock-model.mjs";
import { startMockProtocols } from "./mock-protocols.mjs";

const safeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (value) => Buffer.from(`测试保护:${value}`),
	decryptString: (value) => value.toString().slice("测试保护:".length),
};
const empty = { activeId: "", services: [] };
const fast = { delays: [10, 20, 40], jitter: 0, maxWaitMs: 60_000, idleMs: 2000 };
const keys = { anthropic: "anthropic-messages", gemini: "google-generative-ai", openai: "openai-responses" };
const readTool = {
	name: "read_file",
	description: "读取工作区文件",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

/** 建一个只含该服务的服务库。@returns {object} 服务库 */
function serviceFor(api, baseUrl, modelId, extra = {}) {
	return updateService(empty, { api, baseUrl, modelId, apiKey: "k-1", ...extra }, safeStorage);
}

/** 走完一次模型请求，收集事件与用量。@returns {Promise<object>} 终态、全部事件类型与用量回调 */
async function drain(library, context, options = {}) {
	const settings = findService(library);
	const { model, reasoning } = runtimeSelection(settings, options.catalog);
	const types = [];
	const retries = [];
	let terminal;
	let usage;
	for await (const event of openModelStream({
		settings,
		model,
		reasoning: options.reasoningOff ? undefined : reasoning,
		context,
		fetcher: options.fetcher ?? fetch,
		policy: fast,
		onRetry: (info) => retries.push(info),
		onUsage: (info) => {
			usage = info.usage;
		},
	})) {
		types.push(event.type);
		terminal = event;
	}
	return { terminal, types, retries, usage, model };
}

const question = (text = "读一下 a.txt") =>
	normalizeContext({
		systemPrompt: "你是工作台助手。",
		messages: [{ role: "user", content: text, timestamp: 1 }],
		tools: [readTool],
	});

test("接口：按服务保存，缺省不写盘，地址按接口换算，按地址推测，改接口保留 Key 并重读服务声明", async (t) => {
	assert.equal(parseModelApi(undefined), "openai-completions");
	assert.throws(() => parseModelApi("bedrock"), /接口类型无效。/);
	assert.equal(sdkBaseUrl("anthropic-messages", "https://api.anthropic.com"), "https://api.anthropic.com");
	assert.equal(
		sdkBaseUrl("anthropic-messages", "https://api.deepseek.com/anthropic/v1"),
		"https://api.deepseek.com/anthropic",
	);
	assert.equal(
		sdkBaseUrl("google-generative-ai", "https://generativelanguage.googleapis.com"),
		"https://generativelanguage.googleapis.com/v1beta",
	);
	assert.equal(sdkBaseUrl("google-generative-ai", "https://gw.example/v1beta"), "https://gw.example/v1beta");
	assert.equal(sdkBaseUrl("google-generative-ai", "https://gw.example/v1"), "https://gw.example/v1");
	assert.equal(sdkBaseUrl("openai-responses", "https://gw.example/v1"), "https://gw.example/v1");
	for (const [url, api] of [
		["https://api.anthropic.com", "anthropic-messages"],
		["https://api.deepseek.com/anthropic", "anthropic-messages"],
		["https://open.bigmodel.cn/api/anthropic", "anthropic-messages"],
		["https://generativelanguage.googleapis.com/v1beta", "google-generative-ai"],
		["https://api.openai.com/v1", "openai-responses"],
		["https://api.deepseek.com/v1", undefined],
		["http://127.0.0.1:11434/v1", undefined],
		["不是地址", undefined],
	]) {
		assert.equal(guessModelApi(url), api, url);
	}

	const root = await mkdtemp(join(tmpdir(), "flower-multi-protocol-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "model.json");
	let library = updateService(
		empty,
		{ baseUrl: "https://gw.example/v1", modelId: "gpt-5.2", apiKey: "k-1" },
		safeStorage,
	);
	library = updateService(
		library,
		{ serviceId: "", api: "anthropic-messages", baseUrl: "https://gw.example", modelId: "claude-sonnet-5-5" },
		safeStorage,
	);
	await writeModelLibrary(path, library);
	const disk = JSON.parse(await readFile(path, "utf8"));
	assert.equal(Object.hasOwn(disk.services[0], "api"), false, "Chat Completions 不写接口字段");
	assert.equal(disk.services[1].api, "anthropic-messages");
	library = await loadModelLibrary(path, safeStorage);
	assert.deepEqual(
		library.services.map((service) => publicService(service).api),
		["openai-completions", "anthropic-messages"],
	);
	assert.throws(
		() =>
			updateService(library, { serviceId: "", api: "vertex", baseUrl: "https://x.example", modelId: "m" }, safeStorage),
		/接口类型无效。/,
	);

	// 同一地址改接口：Key 保留，原接口模型列表声明的档位作废，自动档位回到默认。
	const first = library.services[0];
	library = rememberModelEffortCatalog(library, first.id, new Map([["gpt-5.2", ["low", "high"]]]));
	library = updateService(library, { serviceId: first.id, baseUrl: first.baseUrl, modelId: "gpt-5.2" }, safeStorage);
	assert.ok(findService(library, first.id).verifiedEffort, "接口不变时保留服务声明");
	library = updateService(
		library,
		{ serviceId: first.id, api: "openai-responses", baseUrl: first.baseUrl, modelId: "gpt-5.2" },
		safeStorage,
	);
	const switched = findService(library, first.id);
	assert.equal(switched.api, "openai-responses");
	assert.equal(switched.apiKey, "k-1");
	assert.equal(switched.verifiedEffort, undefined);
	// 省略 api 时沿用原接口（批量添加、只改名称等调用不会把接口改回缺省）。
	library = updateService(
		library,
		{ serviceId: first.id, name: "改名", baseUrl: first.baseUrl, modelId: "gpt-5.2" },
		safeStorage,
	);
	assert.equal(findService(library, first.id).api, "openai-responses");
});

test("输出上限：目录取保守值、手填优先、清空回到自动识别；Chat Completions 请求体只变 max_completion_tokens", async (t) => {
	assert.deepEqual(describeMaxTokens({ id: "claude-sonnet-5-5" }), { limit: 128000, source: "catalog" });
	assert.deepEqual(describeMaxTokens({ id: "anthropic/claude-sonnet-5.5" }), { limit: 128000, source: "catalog" });
	assert.deepEqual(describeMaxTokens({ id: "gemini-2.5-pro" }), { limit: 65536, source: "catalog" });
	assert.deepEqual(describeMaxTokens({ id: "unknown-local" }), { limit: 4096, source: "fallback" });
	assert.deepEqual(describeMaxTokens({ id: "unknown-local", maxTokens: 8192 }), { limit: 8192, source: "custom" });
	assert.equal(parseMaxTokens(""), undefined);
	assert.equal(parseMaxTokens("8192"), 8192);
	for (const bad of ["255", "1000001", 2.5, "abc"])
		assert.throws(() => parseMaxTokens(bad), /输出上限须为 256 到 1000000/);

	const remote = await startMockModel({
		model: "claude-sonnet-5-5",
		alternatives: ["gpt-5.2", "deepseek-v4-pro", "unknown-local"],
	});
	t.after(() => remote.close());
	// 2026-12-11 用改动前的网关对同一回环服务实测的请求体，只有 max_completion_tokens 为 4096。
	const before = {
		"claude-sonnet-5-5": { reasoning_effort: "low" },
		"gpt-5.2": { reasoning_effort: "none" },
		"deepseek-v4-pro": { thinking: { type: "disabled" } },
		"unknown-local": {},
	};
	const limits = { "claude-sonnet-5-5": 128000, "gpt-5.2": 128000, "deepseek-v4-pro": 384000, "unknown-local": 4096 };
	for (const [id, fields] of Object.entries(before)) {
		let body;
		const library = updateService(empty, { baseUrl: remote.baseUrl, modelId: id }, safeStorage);
		const { terminal } = await drain(
			library,
			{ messages: [{ role: "user", content: "延续", timestamp: 1 }] },
			{
				fetcher(input, options) {
					body = JSON.parse(options.body);
					return fetch(input, options);
				},
			},
		);
		assert.equal(terminal.type, "done");
		assert.deepEqual(
			body,
			{
				model: id,
				messages: [{ role: "user", content: "延续" }],
				stream: true,
				stream_options: { include_usage: true },
				store: false,
				max_completion_tokens: limits[id],
				...fields,
			},
			id,
		);
	}

	let library = updateService(
		empty,
		{ baseUrl: remote.baseUrl, modelId: "gpt-5.2", capability: { maxTokens: "8192" } },
		safeStorage,
	);
	assert.equal(runtimeSelection(findService(library)).model.maxTokens, 8192);
	assert.deepEqual(publicService(findService(library)).models[0].output, { limit: 8192, source: "custom" });
	library = updateService(
		library,
		{ baseUrl: remote.baseUrl, modelId: "gpt-5.2", capability: { maxTokens: "" } },
		safeStorage,
	);
	assert.equal(runtimeSelection(findService(library)).model.maxTokens, 128000);
});

test("三种接口：流式思考、正文与工具调用回合，用量带费用，请求路径、鉴权与输出上限字段", async (t) => {
	const mock = await startMockProtocols({
		apiKey: "k-1",
		reply: ({ round }) =>
			round === 0
				? { thinking: "先读文件。", text: "我来读取。", toolCall: { name: "read_file", arguments: { path: "a.txt" } } }
				: { text: "文件内容是你好。" },
	});
	t.after(() => mock.close());
	const models = { anthropic: "claude-sonnet-5-5", gemini: "gemini-2.5-pro", openai: "gpt-5.2" };
	for (const [key, api] of Object.entries(keys)) {
		const library = serviceFor(api, mock.baseUrls[key], models[key]);
		const first = await drain(library, question());
		assert.equal(first.terminal.type, "done", key);
		assert.equal(first.terminal.reason, "toolUse", key);
		for (const type of ["thinking_delta", "text_delta", "toolcall_end"])
			assert.ok(first.types.includes(type), `${key} ${type}`);
		assert.deepEqual([first.usage.input, first.usage.output], [12, 7], key);
		assert.ok(first.usage.cost.total > 0, `${key} 按目录单价计费`);
		const call = first.terminal.message.content.find((block) => block.type === "toolCall");
		assert.deepEqual(call.arguments, { path: "a.txt" });

		// 第二轮带上工具结果；同一服务回放本服务的思考签名。
		const context = normalizeContext({
			systemPrompt: "你是工作台助手。",
			tools: [readTool],
			messages: [
				{ role: "user", content: "读一下 a.txt", timestamp: 1 },
				first.terminal.message,
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: "read_file",
					content: [{ type: "text", text: "你好" }],
					isError: false,
					timestamp: 2,
				},
			],
		});
		const second = await drain(library, context);
		assert.equal(second.terminal.type, "done", key);
		assert.equal(second.terminal.message.content.at(-1).text, "文件内容是你好。");
		const [one, two] = mock.observations.requests.filter((request) => request.api === key);
		const replay = JSON.stringify(two.body);
		if (key === "anthropic") {
			assert.deepEqual([one.path, one.search], ["/anthropic/v1/messages", "?beta=true"]);
			assert.deepEqual([one.headers["x-api-key"], one.headers.authorization], ["k-1", "Bearer k-1"]);
			assert.equal(one.headers["anthropic-version"], "2023-06-01");
			assert.equal(one.body.max_tokens, 128000);
			assert.deepEqual(one.body.output_config, { effort: "low" });
			assert.match(replay, /"tool_use_id":"toolu_mock_1"/);
			assert.match(replay, /sig-anthropic-mock/);
		} else if (key === "gemini") {
			assert.deepEqual([one.path, one.search], ["/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent", "?alt=sse"]);
			assert.deepEqual([one.headers["x-goog-api-key"], one.headers.authorization], ["k-1", "Bearer k-1"]);
			assert.equal(one.body.generationConfig.maxOutputTokens, 65536);
			// gemini-2.5-pro 不能关闭思考，未选档位落到最低档。
			assert.equal(one.body.generationConfig.thinkingConfig.thinkingBudget, 128);
			assert.match(replay, /"functionResponse"/);
			assert.match(replay, /c2lnLWdlbWluaS10b29s/);
		} else {
			assert.deepEqual([one.path, one.search], ["/openai/v1/responses", ""]);
			assert.deepEqual([one.headers.authorization, one.headers["x-api-key"]], ["Bearer k-1", undefined]);
			assert.equal(one.body.max_output_tokens, 128000);
			assert.deepEqual(one.body.reasoning, { effort: "none" });
			assert.match(replay, /"call_id":"call_mock_1"/);
			assert.match(replay, /enc-openai-mock/);
		}
	}
});

test("推理档位：按同接口官方目录推荐，各接口的关闭思考字段，不能关闭的 Gemini 模型用最低档", async (t) => {
	const preset = (api, id) => describeEffortPreset({ api, baseUrl: "https://gw.example", models: [] }, id);
	assert.deepEqual(preset("anthropic-messages", "claude-sonnet-5-5"), {
		source: "builtin",
		levels: ["low", "medium", "high", "xhigh", "max"],
	});
	assert.deepEqual(preset("anthropic-messages", "claude-sonnet-4-5").levels, [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
	]);
	assert.deepEqual(preset("google-generative-ai", "gemini-2.5-pro").levels, ["minimal", "low", "medium", "high"]);
	assert.deepEqual(preset("google-generative-ai", "gemini-2.5-flash").levels, [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
	]);
	assert.deepEqual(preset("google-generative-ai", "gemini-3.1-pro-preview").levels, ["low", "medium", "high"]);
	assert.deepEqual(preset("openai-responses", "gpt-5.2").levels, ["off", "low", "medium", "high", "xhigh"]);
	assert.deepEqual(preset("anthropic-messages", "claude-custom"), { source: "default", levels: [] });
	// Gemini 接口不按 OpenAI 目录识别 gpt 模型。
	assert.deepEqual(preset("google-generative-ai", "gpt-5.2").levels, []);
	// 添加服务商表单尚未保存时只带接口、没有地址：DeepSeek 模型走 Anthropic 兼容地址按服务默认。
	assert.deepEqual(describeEffortPreset({ api: "anthropic-messages" }, "deepseek-v4-pro", new Map()), {
		source: "default",
		levels: [],
	});

	const mock = await startMockProtocols({
		models: {
			anthropic: ["claude-sonnet-4-5", "claude-custom"],
			gemini: ["gemini-2.5-pro", "gemini-2.5-flash"],
			openai: ["gpt-5.2"],
		},
	});
	t.after(() => mock.close());
	const body = async (library, options) => {
		await drain(library, question("你好"), options);
		return mock.observations.requests.at(-1).body;
	};
	const off = (api, key, id) => setModelEffort(serviceFor(api, mock.baseUrls[key], id, { apiKey: "" }), "off");
	assert.deepEqual((await body(off("anthropic-messages", "anthropic", "claude-sonnet-4-5"))).thinking, {
		type: "disabled",
	});
	const flash = await body(off("google-generative-ai", "gemini", "gemini-2.5-flash"));
	assert.deepEqual(flash.generationConfig.thinkingConfig, { thinkingBudget: 0 });
	assert.deepEqual((await body(off("openai-responses", "openai", "gpt-5.2"))).reasoning, { effort: "none" });

	// 标题与压缩摘要不带档位：gemini-2.5-pro 不接受 thinkingBudget: 0，改用最低档。
	const pro = serviceFor("google-generative-ai", mock.baseUrls.gemini, "gemini-2.5-pro", { apiKey: "" });
	const summary = await body(setModelEffort(pro, "high"), { reasoningOff: true });
	assert.equal(summary.generationConfig.thinkingConfig.thinkingBudget, 128);

	// 未识别模型的手动档位：Anthropic 按预算思考，关闭时明确关闭。
	const custom = serviceFor("anthropic-messages", mock.baseUrls.anthropic, "claude-custom", {
		apiKey: "",
		capability: { mode: "standard", levels: ["off", "low", "high"] },
	});
	assert.deepEqual(publicService(findService(custom)).available, ["off", "low", "high"]);
	const high = await body(setModelEffort(custom, "high"));
	assert.equal(high.thinking.type, "enabled");
	assert.ok(high.thinking.budget_tokens > 0 && high.thinking.budget_tokens < high.max_tokens);
	assert.deepEqual((await body(setModelEffort(custom, "off"))).thinking, { type: "disabled" });
});

test("鉴权：官方地址只带官方密钥头，其他地址另带 Bearer，无 Key 不带任何鉴权；模型列表按接口读取", async (t) => {
	const mock = await startMockProtocols({
		models: {
			anthropic: ["claude-sonnet-5-5", "claude-haiku-5"],
			gemini: ["gemini-2.5-pro"],
			openai: ["gpt-5.2", "gpt-5.2-mini"],
		},
	});
	t.after(() => mock.close());
	const seen = [];
	// 官方地址的请求转到回环服务的同名路径，只核对发出的请求头。
	const official = (prefix) => (input, options) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const headers = new Headers(options?.headers);
		seen.push({
			url: url.href,
			authorization: headers.get("authorization"),
			"x-api-key": headers.get("x-api-key"),
			"x-goog-api-key": headers.get("x-goog-api-key"),
			"anthropic-version": headers.get("anthropic-version"),
		});
		headers.delete("authorization");
		headers.delete("x-api-key");
		headers.delete("x-goog-api-key");
		return fetch(`${mock.origin}${prefix}${url.pathname}${url.search}`, { ...options, headers });
	};
	const anthropic = serviceFor("anthropic-messages", "https://api.anthropic.com/v1", "claude-sonnet-5-5");
	assert.equal((await drain(anthropic, question("你好"), { fetcher: official("/anthropic") })).terminal.type, "done");
	assert.deepEqual(await listAvailableModels(findService(anthropic), official("/anthropic")), [
		"claude-sonnet-5-5",
		"claude-haiku-5",
	]);
	const gemini = serviceFor("google-generative-ai", "https://generativelanguage.googleapis.com", "gemini-2.5-pro");
	assert.equal((await drain(gemini, question("你好"), { fetcher: official("/gemini") })).terminal.type, "done");
	// Gemini 只列能生成内容的模型，去掉 models/ 前缀。
	assert.deepEqual(await listAvailableModels(findService(gemini), official("/gemini")), ["gemini-2.5-pro"]);
	assert.deepEqual(
		seen.map(({ url, ...headers }) => [url, headers]),
		[
			[
				"https://api.anthropic.com/v1/messages?beta=true",
				{ authorization: null, "x-api-key": "k-1", "x-goog-api-key": null, "anthropic-version": "2023-06-01" },
			],
			[
				"https://api.anthropic.com/v1/models?limit=1000",
				{ authorization: null, "x-api-key": "k-1", "x-goog-api-key": null, "anthropic-version": "2023-06-01" },
			],
			[
				"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
				{ authorization: null, "x-api-key": null, "x-goog-api-key": "k-1", "anthropic-version": null },
			],
			[
				"https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
				{ authorization: null, "x-api-key": null, "x-goog-api-key": "k-1", "anthropic-version": null },
			],
		],
	);

	// 无 Key：回环服务只接受不带任何鉴权头的请求。
	for (const [key, api] of Object.entries(keys)) {
		const library = serviceFor(
			api,
			mock.baseUrls[key],
			key === "openai" ? "gpt-5.2" : key === "gemini" ? "gemini-2.5-pro" : "claude-sonnet-5-5",
			{
				apiKey: "",
			},
		);
		assert.equal((await drain(library, question("你好"))).terminal.type, "done", key);
		const request = mock.observations.requests.at(-1);
		assert.deepEqual(
			Object.values(request.headers).filter((value, index) => index < 3 && value),
			[],
			key,
		);
		assert.ok((await listAvailableModels(findService(library), fetch)).length > 0, key);
	}
	assert.deepEqual(
		await listAvailableModels(
			findService(serviceFor(keys.openai, mock.baseUrls.openai, "gpt-5.2", { apiKey: "" })),
			fetch,
		),
		["gpt-5.2", "gpt-5.2-mini"],
	);
	// 带错 Key 读取列表被拒。
	await assert.rejects(
		listAvailableModels(findService(serviceFor(keys.anthropic, mock.baseUrls.anthropic, "claude-sonnet-5-5")), fetch),
		/服务拒绝读取模型列表/,
	);
});

test("失败与地址：三种接口 429、529 自动重试，401 不重试，输出上限过大给出调小说明，接口或地址不符拒绝发送", async (t) => {
	const mock = await startMockProtocols({ apiKey: "k-1" });
	t.after(() => mock.close());
	const ids = { anthropic: "claude-sonnet-5-5", gemini: "gemini-2.5-pro", openai: "gpt-5.2" };
	for (const [key, api] of Object.entries(keys)) {
		const library = serviceFor(api, mock.baseUrls[key], ids[key]);
		mock.faults.push({ status: 429 }, { status: 529 });
		const retried = await drain(library, question("你好"));
		assert.equal(retried.terminal.type, "done", key);
		assert.deepEqual(
			retried.retries.map(({ reason, status }) => [reason, status]),
			[
				["rate", 429],
				["unavailable", 529],
			],
			key,
		);
		const before = mock.observations.requests.length;
		mock.faults.push({ status: 401 });
		const denied = await drain(library, question("你好"));
		assert.equal(denied.terminal.error.errorMessage, failureText("auth", 401), key);
		assert.equal(mock.observations.requests.length, before + 1, `${key} 401 不重试`);
		mock.faults.push({
			status: 400,
			body: {
				error: { type: "invalid_request_error", message: "max_tokens: 200000 > 128000, which is the maximum allowed" },
			},
		});
		const limited = await drain(library, question("你好"));
		assert.equal(limited.terminal.error.errorMessage, failureText("output-limit", 400), key);
		assert.match(limited.terminal.error.errorMessage, /调小「输出上限」/);
	}

	const library = serviceFor(keys.anthropic, mock.baseUrls.anthropic, ids.anthropic);
	const settings = findService(library);
	const { model } = runtimeSelection(settings);
	const context = question("你好");
	// 模型描述与服务的接口或地址不一致（如设置刚被改动）时不发送。
	assert.throws(
		() => openModelStream({ settings, model: { ...model, api: "openai-completions" }, context }),
		/请先配置模型。/,
	);
	assert.throws(
		() => openModelStream({ settings: { ...settings, baseUrl: `${mock.origin}/other` }, model, context }),
		/请先配置模型。/,
	);
	assert.throws(
		() => openModelStream({ settings: { ...settings, api: "openai-responses" }, model, context }),
		/请先配置模型。/,
	);
});

test("换服务商继续：Chat Completions 的工具与思考历史换到三种接口，换到同接口的另一服务不回放旧签名", async (t) => {
	const mock = await startMockProtocols({ apiKey: "k-1", reply: () => ({ text: "继续完成。" }) });
	t.after(() => mock.close());
	const completions = {
		role: "assistant",
		api: "openai-completions",
		provider: "flower-local",
		model: "deepseek-v4-pro",
		content: [
			{ type: "thinking", thinking: "先读文件。", thinkingSignature: "reasoning_content" },
			{ type: "text", text: "我来读取。" },
			{ type: "toolCall", id: "call_0_abc", name: "read_file", arguments: { path: "a.txt" } },
		],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	};
	const history = (assistant) =>
		normalizeContext({
			systemPrompt: "你是工作台助手。",
			tools: [readTool],
			messages: [
				{ role: "user", content: "读一下 a.txt", timestamp: 1 },
				assistant,
				{
					role: "toolResult",
					toolCallId: assistant.content.find((block) => block.type === "toolCall").id,
					toolName: "read_file",
					content: [{ type: "text", text: "你好" }],
					isError: false,
					timestamp: 3,
				},
				{ role: "user", content: "总结一下", timestamp: 4 },
			],
		});
	const ids = { anthropic: "claude-sonnet-5-5", gemini: "gemini-2.5-pro", openai: "gpt-5.2" };
	for (const [key, api] of Object.entries(keys)) {
		const result = await drain(serviceFor(api, mock.baseUrls[key], ids[key]), history(completions));
		assert.equal(result.terminal.type, "done", key);
		const body = JSON.stringify(mock.observations.requests.at(-1).body);
		assert.match(body, /你好/, `${key} 带上工具结果`);
		assert.doesNotMatch(body, /reasoning_content/, `${key} 不回放 Chat Completions 的思考字段`);
	}

	// 甲服务（Anthropic）留下带签名的思考，换到同接口的乙服务继续：按不同模型处理，不带甲的签名。
	const first = serviceFor(keys.anthropic, mock.baseUrls.anthropic, ids.anthropic);
	const second = serviceFor(keys.anthropic, mock.baseUrls.anthropic, ids.anthropic);
	const { model } = runtimeSelection(findService(first));
	const signed = {
		...completions,
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [
			{ type: "thinking", thinking: "先读文件。", thinkingSignature: "sig-from-first-service" },
			{ type: "toolCall", id: "toolu_first", name: "read_file", arguments: { path: "a.txt" } },
		],
	};
	assert.equal((await drain(first, history(signed))).terminal.type, "done");
	assert.match(JSON.stringify(mock.observations.requests.at(-1).body), /sig-from-first-service/, "同一服务回放签名");
	assert.equal((await drain(second, history(signed))).terminal.type, "done");
	assert.doesNotMatch(
		JSON.stringify(mock.observations.requests.at(-1).body),
		/sig-from-first-service/,
		"换服务不回放签名",
	);
});
