import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { listAvailableModels, openModelStream } from "../workbench/gateway.mjs";
import {
	addModels,
	describeEffortPreset,
	findService,
	loadModelLibrary,
	mergeManaged,
	parseManagedSpec,
	publicService,
	rememberModelEffortCatalog,
	removeModel,
	removeService,
	runtimeSelection,
	selectModel,
	setModelEffort,
	updateService,
	writeModelLibrary,
} from "../workbench/model-library.mjs";
import { startMockModel } from "./mock-model.mjs";

const safeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (value) => Buffer.from(`测试保护:${value}`),
	decryptString: (value) => value.toString().slice("测试保护:".length),
};
const empty = { activeId: "", services: [] };

test("上下文窗口按模型保存，可清除声明并回到 pi 目录或标识的兜底", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-model-context-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "model.json");
	const known = "claude-fable-5-1";
	const baseUrl = "http://localhost:4012/v1";
	const builtinLimit = getBuiltinModel("anthropic", known).contextWindow;
	let library = updateService(empty, { baseUrl, modelId: known }, safeStorage);
	assert.deepEqual(publicService(findService(library)).context, { limit: builtinLimit, source: "catalog" });
	library = updateService(library, { baseUrl, modelId: known, capability: { contextWindow: "4096" } }, safeStorage);
	await writeModelLibrary(path, library);
	library = await loadModelLibrary(path, safeStorage);
	assert.equal(runtimeSelection(findService(library)).model.contextWindow, 4096);
	assert.deepEqual(publicService(findService(library)).context, { limit: 4096, source: "custom" });
	library = selectModel(library, "unknown-model-local");
	assert.deepEqual(publicService(findService(library)).context, { limit: 32768, source: "fallback" });
	library = selectModel(library, known);
	library = updateService(library, { baseUrl, modelId: known, capability: { contextWindow: "" } }, safeStorage);
	await writeModelLibrary(path, library);
	library = await loadModelLibrary(path, safeStorage);
	assert.equal(runtimeSelection(findService(library)).model.contextWindow, builtinLimit);
	assert.throws(
		() => updateService(library, { baseUrl, modelId: known, capability: { contextWindow: 2.5 } }, safeStorage),
		/整数/,
	);
});

test("单价按模型保存：手动优先，其次按服务地址、官方服务商识别，聚合服务与零价套餐不作数", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-model-price-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "model.json");
	const official = getBuiltinModel("anthropic", "claude-sonnet-5-5").cost;
	const pricing = (library, id) => publicService(findService(library)).models.find((entry) => entry.id === id).pricing;
	// 公司网关地址不在目录中：按官方服务商的标价识别，带上来源。
	let library = updateService(empty, { baseUrl: "http://localhost:4012/v1", modelId: "claude-sonnet-5-5" }, safeStorage);
	assert.deepEqual(pricing(library, "claude-sonnet-5-5"), {
		source: "catalog",
		currency: "USD",
		provider: "anthropic",
		...official,
	});
	assert.deepEqual(runtimeSelection(findService(library)).model.cost, {
		input: official.input,
		output: official.output,
		cacheRead: official.cacheRead,
		cacheWrite: official.cacheWrite,
	});
	// 服务地址命中目录中的服务商时采用该服务商的价格，即使是聚合服务。
	const routed = getBuiltinModel("openrouter", "deepseek/deepseek-v4-pro").cost;
	library = updateService(
		empty,
		{ baseUrl: "https://openrouter.ai/api/v1", modelId: "deepseek/deepseek-v4-pro" },
		safeStorage,
	);
	assert.equal(pricing(library, "deepseek/deepseek-v4-pro").provider, "openrouter");
	assert.equal(pricing(library, "deepseek/deepseek-v4-pro").input, routed.input);
	// 只有聚合或套餐服务收录的模型：地址不命中时不识别；套餐地址命中但标价为 0 也视为没有单价。
	library = updateService(
		empty,
		{ baseUrl: "http://localhost:4012/v1", modelId: "deepseek/deepseek-v4-pro" },
		safeStorage,
	);
	assert.equal(pricing(library, "deepseek/deepseek-v4-pro"), undefined);
	library = updateService(
		empty,
		{ baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1", modelId: "glm-5.3" },
		safeStorage,
	);
	assert.equal(pricing(library, "glm-5.3"), undefined);
	assert.deepEqual(runtimeSelection(findService(library)).model.cost, {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
	});
	// 手动单价写盘并在重启后生效；缓存命中留空、缓存写入都按输入单价计算。
	const baseUrl = "http://localhost:4012/v1";
	library = updateService(empty, { baseUrl, modelId: "claude-sonnet-5-5" }, safeStorage);
	library = updateService(
		library,
		{
			baseUrl,
			modelId: "claude-sonnet-5-5",
			capability: { price: { currency: "CNY", input: "14.5", output: "72", cacheRead: "" } },
		},
		safeStorage,
	);
	await writeModelLibrary(path, library);
	assert.deepEqual(JSON.parse(await readFile(path, "utf8")).services[0].models[0].price, {
		currency: "CNY",
		input: 14.5,
		output: 72,
	});
	library = await loadModelLibrary(path, safeStorage);
	assert.deepEqual(pricing(library, "claude-sonnet-5-5"), {
		source: "custom",
		currency: "CNY",
		input: 14.5,
		output: 72,
		cacheRead: 14.5,
		cacheWrite: 14.5,
	});
	assert.deepEqual(runtimeSelection(findService(library)).model.cost, {
		input: 14.5,
		output: 72,
		cacheRead: 14.5,
		cacheWrite: 14.5,
	});
	// 编辑服务商（不带模型能力）保留手动单价；三项清空后回到自动识别。
	library = updateService(library, { baseUrl, modelId: "claude-sonnet-5-5", name: "公司网关" }, safeStorage);
	assert.equal(pricing(library, "claude-sonnet-5-5").source, "custom");
	library = updateService(
		library,
		{
			baseUrl,
			modelId: "claude-sonnet-5-5",
			capability: { price: { currency: "CNY", input: "", output: "", cacheRead: "" } },
		},
		safeStorage,
	);
	assert.equal(findService(library).models[0].price, undefined);
	assert.equal(pricing(library, "claude-sonnet-5-5").source, "catalog");
	for (const [price, message] of [
		[{ currency: "USD", input: "", output: "", cacheRead: "0.3" }, /同时填写输入和输出/],
		[{ currency: "USD", input: "3", output: "", cacheRead: "" }, /同时填写输入和输出/],
		[{ currency: "USD", input: "-1", output: "2" }, /0 到 10000/],
		[{ currency: "USD", input: "1.0000001", output: "2" }, /最多 6 位小数/],
		[{ currency: "USD", input: "3", output: "10001" }, /0 到 10000/],
		[{ currency: "EUR", input: "3", output: "15" }, /币种/],
	]) {
		assert.throws(
			() => updateService(library, { baseUrl, modelId: "claude-sonnet-5-5", capability: { price } }, safeStorage),
			message,
		);
	}
});

test("迁移旧 Key，服务与模型各自保存能力，改变地址不复用凭据", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-model-library-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "model.json");
	await writeFile(
		path,
		JSON.stringify({
			baseUrl: "http://localhost:4001/v1",
			modelId: "deepseek-arbitrary",
			encryptedKey: safeStorage.encryptString("key-alpha").toString("base64"),
		}),
	);
	let library = await loadModelLibrary(path, safeStorage);
	const a = findService(library);
	assert.equal(a.apiKey, "key-alpha");
	assert.deepEqual(publicService(a).available, []);
	library = updateService(
		library,
		{
			serviceId: a.id,
			baseUrl: a.baseUrl,
			modelId: a.modelId,
			capability: { mode: "standard", levels: ["low", "high"] },
		},
		safeStorage,
	);
	library = setModelEffort(library, "high");
	assert.throws(() => setModelEffort(library, "medium"), /不支持/);
	library = updateService(
		library,
		{
			serviceId: "",
			name: "另一服务",
			baseUrl: "http://localhost:4002/v1",
			modelId: a.modelId,
			apiKey: "key-beta",
		},
		safeStorage,
	);
	const b = findService(library);
	assert.notEqual(b.id, a.id);
	assert.deepEqual(publicService(b).available, []);
	await writeModelLibrary(path, library);
	assert.doesNotMatch(await readFile(path, "utf8"), /key-alpha|key-beta/);
	library = await loadModelLibrary(path, safeStorage);
	assert.equal(findService(library, a.id).apiKey, "key-alpha");
	assert.equal(findService(library).apiKey, "key-beta");
	assert.equal(publicService(findService(library, a.id)).effort, "high");
	assert.doesNotMatch(
		JSON.stringify(library.services.map((service) => publicService(service))),
		/key-alpha|key-beta|encryptedKey|apiKey/,
	);
	const edited = updateService(
		library,
		{
			serviceId: a.id,
			baseUrl: "http://localhost:5001/v1",
			modelId: a.modelId,
		},
		safeStorage,
	);
	// 从服务商列表编辑非当前服务，当前服务不变。
	assert.equal(edited.activeId, b.id);
	assert.equal(findService(edited, a.id).apiKey, undefined);
	assert.deepEqual(publicService(findService(edited, a.id)).available, []);
	assert.equal(findService(edited, b.id).apiKey, "key-beta");
});

test("锁定的 pi 协议发出各自的实际字段，未选档位落到最左档，不支持模型略去覆写", async (t) => {
	const deepSeekIds = ["deepseek-v4-pro", "deepseek-flash"];
	const unknownId = "deepseek-other";
	const standardId = "gpt-5-mini";
	const extraSdkModel = "gpt-5.2";
	const nonReasoningModel = "gpt-4.1-mini";
	const sonnet = "claude-sonnet-5-5";
	const omittedOff = "claude-sonnet-5";
	const fable = "claude-fable-5-1";
	const remote = await startMockModel({
		model: deepSeekIds[0],
		alternatives: [deepSeekIds[1], unknownId, standardId, sonnet, omittedOff, fable, extraSdkModel, nonReasoningModel],
	});
	t.after(() => remote.close());
	const context = { messages: [{ role: "user", content: "延续刚才的会话", timestamp: Date.now() }] };
	async function run(library, catalog) {
		const settings = findService(library);
		let terminal;
		let fields;
		for await (const event of openModelStream({
			settings,
			...runtimeSelection(settings, catalog),
			context,
			signal: new AbortController().signal,
			fetcher(input, options) {
				assert.equal(input instanceof Request ? input.url : String(input), `${settings.baseUrl}/chat/completions`);
				const body = JSON.parse(options.body);
				assert.equal(body.model, settings.modelId);
				assert.equal(Object.hasOwn(body, "output_config"), false);
				assert.equal(settings.apiKey, undefined);
				assert.equal(new Headers(options.headers).get("authorization"), null);
				fields = Object.fromEntries(
					["reasoning_effort", "thinking"].filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]]),
				);
				return fetch(`${remote.baseUrl}/chat/completions`, options);
			},
		}))
			terminal = event;
		assert.equal(terminal?.type, "done");
		return fields;
	}
	const disabled = { thinking: { type: "disabled" } };
	const cases = [
		["off", disabled],
		["low", { reasoning_effort: "low", thinking: { type: "enabled" } }],
		["max", { reasoning_effort: "max", thinking: { type: "enabled" } }],
	];
	let deep = updateService(empty, { baseUrl: "https://api.deepseek.com/v1", modelId: deepSeekIds[0] }, safeStorage);
	for (const id of deepSeekIds) {
		deep = selectModel(deep, id);
		const projected = id === "deepseek-flash" ? ["low", "high", "max"] : ["high", "max"];
		assert.deepEqual(publicService(findService(deep)).available, ["off", ...projected]);
		// 官方服务可用 /models 声明补齐锁定 SDK 的目录，例如 V4 Pro 的 low。
		const directCatalog = new Map([[id, ["low", "high", "max"]]]);
		assert.deepEqual(await run(deep, directCatalog), disabled, `${id} 未选档位`);
		for (const [effort, expected] of cases) {
			const fields = await run(setModelEffort(deep, effort, directCatalog), directCatalog);
			assert.deepEqual(fields, expected, `${id} ${effort}`);
			t.diagnostic(`${id} ${effort} ${JSON.stringify(fields)}`);
		}

		// 经兼容网关也用 DeepSeek 的 thinking.type 关闭，其他档位仍走 reasoning_effort。
		const gateway = updateService(empty, { baseUrl: remote.baseUrl, modelId: id }, safeStorage);
		assert.deepEqual(publicService(findService(gateway)).available, ["off", ...projected]);
		assert.equal(publicService(findService(gateway)).effort, "off");
		assert.throws(() => setModelEffort(gateway, "default"), /不支持/);
		assert.deepEqual(await run(gateway), disabled);
		assert.deepEqual(await run(setModelEffort(gateway, "off")), disabled);
		assert.deepEqual(await run(setModelEffort(gateway, "max")), { reasoning_effort: "max" });
		const declared = updateService(
			gateway,
			{ baseUrl: remote.baseUrl, modelId: id, capability: { mode: "standard", levels: ["off", "low"] } },
			safeStorage,
		);
		assert.deepEqual(publicService(findService(declared)).available, ["off", "low"]);
		assert.deepEqual(await run(setModelEffort(declared, "low")), { reasoning_effort: "low" });
		assert.deepEqual(await run(setModelEffort(declared, "off")), disabled);
	}
	deep = selectModel(deep, unknownId);
	assert.deepEqual(publicService(findService(deep)).available, []);
	assert.deepEqual(await run(deep), {});
	const standard = updateService(
		empty,
		{
			baseUrl: remote.baseUrl,
			modelId: standardId,
			capability: { mode: "standard", levels: ["off", "low", "high"] },
		},
		safeStorage,
	);
	assert.deepEqual(await run(setModelEffort(standard, "low")), { reasoning_effort: "low" });
	assert.deepEqual(await run(setModelEffort(standard, "off")), { reasoning_effort: "none" });
	assert.deepEqual(await run(standard), { reasoning_effort: "none" });
	const claude = updateService(empty, { baseUrl: remote.baseUrl, modelId: sonnet }, safeStorage);
	const sonnetLevels = ["low", "medium", "high", "xhigh", "max"];
	assert.deepEqual(describeEffortPreset(findService(claude), sonnet), { source: "builtin", levels: sonnetLevels });
	assert.deepEqual(describeEffortPreset(undefined, "anthropic/claude-sonnet-5.5"), {
		source: "builtin",
		levels: sonnetLevels,
	});
	assert.deepEqual(describeEffortPreset(undefined, "extra/claude-sonnet-5-5"), { source: "default", levels: [] });
	assert.deepEqual(describeEffortPreset(undefined, "deepseek-flash-preview"), { source: "default", levels: [] });
	// 不能关闭思考的模型默认停在最低档。
	assert.equal(publicService(findService(claude)).effort, "low");
	assert.deepEqual(await run(claude), { reasoning_effort: "low" });
	for (const effort of sonnetLevels) {
		assert.deepEqual(await run(setModelEffort(claude, effort)), { reasoning_effort: effort });
	}
	const declared = new Map([[sonnet, ["low", "medium", "high"]]]);
	assert.deepEqual(publicService(findService(claude), declared).available, ["low", "medium", "high"]);
	assert.throws(() => setModelEffort(claude, "max", declared), /不支持/);
	// pi 支持关闭但没有标准关闭字段的模型，关闭时不带推理字段。
	const omitted = selectModel(claude, omittedOff);
	assert.deepEqual(publicService(findService(omitted)).available, [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	assert.deepEqual(await run(omitted), {});
	assert.deepEqual(await run(setModelEffort(omitted, "low")), { reasoning_effort: "low" });
	const fableLibrary = selectModel(claude, fable);
	const fableLevels = ["minimal", ...sonnetLevels];
	assert.deepEqual(publicService(findService(fableLibrary)).available, fableLevels);
	for (const effort of fableLevels) {
		assert.deepEqual(await run(setModelEffort(fableLibrary, effort)), { reasoning_effort: effort });
	}
	const sdk = selectModel(claude, extraSdkModel);
	assert.deepEqual(publicService(findService(sdk)).available, ["off", "low", "medium", "high", "xhigh"]);
	assert.deepEqual(await run(sdk), { reasoning_effort: "none" });
	assert.deepEqual(await run(setModelEffort(sdk, "xhigh")), { reasoning_effort: "xhigh" });
	assert.deepEqual(await run(setModelEffort(sdk, "off")), { reasoning_effort: "none" });
	const nonReasoning = selectModel(sdk, nonReasoningModel);
	assert.deepEqual(publicService(findService(nonReasoning)).available, []);
	assert.deepEqual(await run(nonReasoning), {});
	assert.equal(remote.observations.discovery.length, 0);
});

test("模型列表只接纳精确模型声明，手动覆盖和禁用优先", async () => {
	const catalog = new Map();
	const id = "claude-sonnet-5-5";
	const baseUrl = "http://localhost:4001/v1";
	const received = await listAvailableModels(
		{ baseUrl },
		async () =>
			Response.json({
				data: [
					{ id, effort: { supported_levels: ["high"] } },
					{ id: "unsupported", effort: { supported_levels: [] } },
					{ id: "ambiguous", effort: { supported_levels: ["low"] } },
					{ id: "ambiguous" },
					{ id: "invalid", effort: { supported_levels: ["extreme"] } },
				],
			}),
		catalog,
	);
	assert.deepEqual(received, [id, "unsupported", "ambiguous", "invalid"]);
	assert.deepEqual(
		[...catalog],
		[
			[id, ["high"]],
			["unsupported", []],
		],
	);
	let library = updateService(empty, { baseUrl, modelId: id }, safeStorage);
	const service = () => findService(library);
	assert.deepEqual(describeEffortPreset(service(), id, catalog), { source: "service", levels: ["high"] });
	assert.deepEqual(describeEffortPreset(service(), "unsupported", catalog), { source: "service", levels: [] });
	assert.deepEqual(publicService(service(), catalog).available, ["high"]);
	assert.throws(() => setModelEffort(library, "max", catalog), /不支持/);
	library = updateService(
		library,
		{ baseUrl, modelId: id, capability: { mode: "standard", levels: ["low", "max"] } },
		safeStorage,
	);
	assert.deepEqual(publicService(service(), catalog).available, ["low", "max"]);
	// 主代理给子代理指定档位时就近取用：在内原样，最近的一档，一样近时取低的。
	assert.equal(runtimeSelection(service(), catalog, "max").reasoning, "max");
	assert.equal(runtimeSelection(service(), catalog, "xhigh").reasoning, "max");
	assert.equal(runtimeSelection(service(), catalog, "high").reasoning, "low");
	library = updateService(library, { baseUrl, modelId: id, capability: { mode: "none" } }, safeStorage);
	assert.deepEqual(publicService(service(), catalog).available, []);
	assert.equal(runtimeSelection(service(), catalog).model.reasoning, false);
	// 不支持推理的模型指定了档位也不带。
	const unsupported = runtimeSelection(service(), catalog, "high");
	assert.equal(unsupported.model.reasoning, false);
	assert.equal(unsupported.reasoning, undefined);
});

test("同一服务重启恢复已保存模型的声明，换 Key 或地址后重新确认", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-effort-catalog-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "model.json");
	const baseUrl = "http://localhost:4001/v1";
	const input = { baseUrl, modelId: "custom-model", apiKey: "old-credential" };
	let library = updateService(empty, input, safeStorage);
	const id = library.activeId;
	const catalog = new Map([
		[input.modelId, ["low", "high"]],
		["unsaved-model", ["max"]],
	]);
	library = rememberModelEffortCatalog(library, id, catalog);
	assert.equal(rememberModelEffortCatalog(library, id, catalog), library);
	library = setModelEffort(library, "high");
	await writeModelLibrary(path, library);
	const disk = await readFile(path, "utf8");
	assert.doesNotMatch(disk, /old-credential|unsaved-model/);
	library = await loadModelLibrary(path, safeStorage);
	assert.equal(runtimeSelection(findService(library)).reasoning, "high");
	assert.deepEqual(describeEffortPreset(findService(library), input.modelId), {
		source: "service",
		levels: ["low", "high"],
	});
	assert.equal(publicService(findService(library)).verifiedEffort, undefined);
	const renamed = updateService(library, { baseUrl, modelId: input.modelId, name: "另一个显示名称" }, safeStorage);
	assert.equal(runtimeSelection(findService(renamed)).reasoning, "high");

	const masked = rememberModelEffortCatalog(library, id, new Map([[input.modelId, []]]));
	assert.deepEqual(describeEffortPreset(findService(masked), input.modelId), { source: "service", levels: [] });
	assert.equal(runtimeSelection(findService(masked)).reasoning, undefined);
	const removed = rememberModelEffortCatalog(library, id, new Map());
	assert.deepEqual(describeEffortPreset(findService(removed), input.modelId), { source: "default", levels: [] });

	for (const connection of [{ apiKey: "new-credential" }, { clearKey: true }, { baseUrl: "http://localhost:4002/v1" }]) {
		const updated = updateService(library, { baseUrl, modelId: input.modelId, ...connection }, safeStorage);
		await writeModelLibrary(path, updated);
		const reloaded = await loadModelLibrary(path, safeStorage);
		assert.deepEqual(publicService(findService(reloaded)).available, []);
		const rediscovered = rememberModelEffortCatalog(reloaded, id, catalog);
		// 原凭据验证的档位作废，重新确认后回到最左档。
		assert.equal(runtimeSelection(findService(rediscovered)).reasoning, "low");
	}
	const changedOnDisk = JSON.parse(disk);
	changedOnDisk.services[0].baseUrl = "http://localhost:4003/v1";
	await writeFile(path, JSON.stringify(changedOnDisk));
	const invalidScope = await loadModelLibrary(path, safeStorage);
	assert.deepEqual(publicService(findService(invalidScope)).available, []);
});

test("删除模型与服务时改用下一个，只剩一个时拒绝，被删服务的 Key 不再写盘", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-model-remove-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "model.json");
	let library = updateService(empty, { name: "甲", baseUrl: "http://localhost:4101/v1", modelId: "m-1" }, safeStorage);
	const first = findService(library);
	library = addModels(library, first.id, ["m-2", "m-3"]);
	library = selectModel(library, "m-2");
	library = updateService(
		library,
		{ serviceId: "", name: "乙", baseUrl: "http://localhost:4102/v1", modelId: "n-1", apiKey: "key-removed" },
		safeStorage,
	);
	const second = findService(library);
	library = updateService(
		library,
		{ serviceId: "", name: "丙", baseUrl: "http://localhost:4103/v1", modelId: "p-1" },
		safeStorage,
	);
	const third = findService(library);

	// 删非当前服务的当前模型：该服务改用下一个，当前服务不变。
	let next = removeModel(library, first.id, "m-2");
	assert.equal(next.activeId, third.id);
	assert.equal(findService(next, first.id).modelId, "m-3");
	assert.deepEqual(
		findService(next, first.id).models.map(({ id }) => id),
		["m-1", "m-3"],
	);
	// 删的是最后一个时取前一个；删非当前模型不改选择。
	next = removeModel(selectModel(library, "p-1"), first.id, "m-3");
	assert.equal(findService(next, first.id).modelId, "m-2");
	assert.equal(findService(removeModel(library, first.id, "m-1"), first.id).modelId, "m-2");
	assert.throws(() => removeModel(library, third.id, "p-1"), /至少保留一个模型。/);
	assert.throws(() => removeModel(library, "missing", "m-1"), /模型服务已变化/);
	assert.throws(() => removeModel(library, first.id, "missing"), /模型已变化/);

	// 删当前服务切到下一个；删最后一个服务时取前一个；删非当前服务不改当前。
	assert.equal(removeService({ ...library, activeId: second.id }, second.id).activeId, third.id);
	assert.equal(removeService(library, third.id).activeId, second.id);
	next = removeService(library, second.id);
	assert.equal(next.activeId, third.id);
	assert.deepEqual(
		next.services.map(({ name }) => name),
		["甲", "丙"],
	);
	await writeModelLibrary(path, next);
	const disk = await readFile(path, "utf8");
	assert.ok(!disk.includes(second.encryptedKey));
	assert.doesNotMatch(disk, /localhost:4102/);
	assert.equal((await loadModelLibrary(path, safeStorage)).services.length, 2);
	assert.throws(() => removeService(removeService(next, first.id), third.id), /至少保留一个模型服务。/);
	assert.throws(() => removeService(library, "missing"), /模型服务已变化/);
});

test("批量添加模型跳过已有并去重，不改当前模型，服务原本没有模型时选第一个", () => {
	let library = updateService(empty, { baseUrl: "http://localhost:4201/v1", modelId: "a-1" }, safeStorage);
	const service = findService(library);
	library = addModels(library, service.id, ["a-2", "a-1", "a-2", " a-3 "]);
	assert.equal(findService(library).modelId, "a-1");
	assert.deepEqual(
		findService(library).models.map(({ id, mode }) => [id, mode]),
		[
			["a-1", "auto"],
			["a-2", "auto"],
			["a-3", "auto"],
		],
	);
	assert.deepEqual(
		publicService(findService(library)).models.map(({ context }) => context.source),
		["fallback", "fallback", "fallback"],
	);
	assert.equal(addModels(library, service.id, ["a-1"]), library);
	let blank = updateService(empty, { baseUrl: "http://localhost:4202/v1" }, safeStorage);
	blank = addModels(blank, findService(blank).id, ["b-1", "b-2"]);
	assert.equal(findService(blank).modelId, "b-1");
	for (const ids of [[], Array.from({ length: 51 }, (_, index) => `c-${index}`), [""], ["a\u0000"], "a-9"])
		assert.throws(() => addModels(library, service.id, ids), /请选择要添加的模型。/);
	assert.throws(() => addModels(library, "missing", ["a-9"]), /模型服务已变化/);
});

test("新建服务商可一并带上预填的其余模型（去重，默认仍是表单里的）；编辑已有服务时不收", () => {
	let library = updateService(
		empty,
		{ serviceId: "", baseUrl: "http://localhost:4211/v1", modelId: "p-2", extraModels: ["p-1", "p-2", " p-3 ", "p-1"] },
		safeStorage,
	);
	const service = findService(library);
	assert.equal(service.modelId, "p-2");
	assert.deepEqual(
		service.models.map(({ id }) => id),
		["p-2", "p-1", "p-3"],
	);
	library = updateService(
		library,
		{ serviceId: service.id, baseUrl: service.baseUrl, modelId: "p-2", extraModels: ["p-9"] },
		safeStorage,
	);
	assert.equal(
		findService(library).models.some(({ id }) => id === "p-9"),
		false,
	);
	assert.throws(
		() =>
			updateService(
				empty,
				{ serviceId: "", baseUrl: "http://localhost:4212/v1", modelId: "q", extraModels: [""] },
				safeStorage,
			),
		/请输入有效的模型名/,
	);
});

test("新建服务仍成为当前，服务摘要的每个模型带上下文窗口说明", () => {
	const known = "claude-fable-5-1";
	let library = updateService(empty, { baseUrl: "http://localhost:4301/v1", modelId: known }, safeStorage);
	const first = findService(library);
	library = updateService(
		library,
		{ serviceId: first.id, baseUrl: first.baseUrl, modelId: "local-x", capability: { contextWindow: "8192" } },
		safeStorage,
	);
	assert.equal(library.activeId, first.id);
	assert.deepEqual(
		publicService(findService(library)).models.map(({ id, context }) => [id, context.source]),
		[
			[known, "catalog"],
			["local-x", "custom"],
		],
	);
	library = updateService(library, { serviceId: "", baseUrl: "http://localhost:4302/v1", modelId: "q-1" }, safeStorage);
	assert.notEqual(library.activeId, first.id);
});

test("托管服务：按扩展规格合并、保留员工选的模型与档位，Key 只在内存，员工不能改动；本次没提供的记录去掉", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-model-managed-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "model.json");
	const spec = parseManagedSpec({
		name: "示例业务模型",
		baseUrl: "https://models.example.com/v1/",
		models: [
			{ id: "office-flash", contextWindow: 32768, maxTokens: 4096, input: ["text"] },
			{ id: "office-pro", contextWindow: 32768, maxTokens: 4096, input: ["text"] },
		],
	});
	assert.equal(spec.baseUrl, "https://models.example.com/v1");
	assert.throws(
		() => parseManagedSpec({ name: "x", baseUrl: "http://models.example.com", models: [{ id: "a" }] }),
		/HTTPS/,
	);
	assert.throws(() => parseManagedSpec({ name: "x", baseUrl: "https://a.example.com", models: [] }), /1～50/);
	assert.throws(
		() => parseManagedSpec({ name: "x", baseUrl: "https://a.example.com", models: [{ id: "a" }, { id: "a" }] }),
		/重复/,
	);
	assert.throws(
		() => parseManagedSpec({ name: "x", baseUrl: "https://a.example.com", models: [{ id: "a", input: ["image"] }] }),
		/input/,
	);

	// 开源版与没有托管服务时原样返回：对象身份不变。
	const own = updateService(
		empty,
		{ baseUrl: "https://own.example.com/v1", modelId: "own-model", apiKey: "sk-own" },
		safeStorage,
	);
	assert.equal(mergeManaged(own, new Map()), own);

	// 读库前已有员工自建且可用的服务：合并后托管服务排在后面，当前服务不变。
	const provided = new Map([["office", { spec, label: "示例企业", key: "sk-employee-a" }]]);
	let library = mergeManaged(own, provided);
	assert.equal(library.activeId, own.activeId);
	const managed = findService(library, "ext:office");
	assert.equal(managed.apiKey, "sk-employee-a");
	assert.equal(managed.modelId, "office-flash");
	assert.deepEqual(publicService(managed).managed, "示例企业");
	assert.equal(publicService(managed).hasKey, true);
	// 声明只收文字的模型不会按「未收录的兼容网关」当作能收图片。
	assert.deepEqual(runtimeSelection(managed).model.input, ["text"]);

	// 员工只能选用、选模型与档位：编辑、删除、加减模型、选不在列表里的模型都被拒绝。
	library = { ...library, activeId: "ext:office" };
	assert.throws(
		() => updateService(library, { serviceId: "ext:office", baseUrl: spec.baseUrl, modelId: "x" }, safeStorage),
		/由扩展提供/,
	);
	assert.throws(() => removeModel(library, "ext:office", "office-pro"), /由扩展提供/);
	assert.throws(() => removeService(library, "ext:office"), /由扩展提供/);
	assert.throws(() => addModels(library, "ext:office", ["office-max"]), /由扩展提供/);
	assert.throws(() => selectModel(library, "office-max"), /只能选它提供的模型/);
	library = selectModel(library, "office-pro");
	assert.equal(findService(library).modelId, "office-pro");

	// 写盘：留下托管标记与员工的选择，不写 Key 与扩展名称；读回后没有 Key，合并时再补上。
	await writeModelLibrary(path, library);
	const stored = JSON.parse(await readFile(path, "utf8")).services.find(({ id }) => id === "ext:office");
	assert.equal(stored.managed, "office");
	assert.equal(stored.apiKey, undefined);
	assert.equal(stored.managedBy, undefined);
	assert.equal(stored.encryptedKey, undefined);
	assert.doesNotMatch(await readFile(path, "utf8"), /sk-employee-a/);
	const loaded = await loadModelLibrary(path, safeStorage);
	assert.equal(findService(loaded, "ext:office").apiKey, undefined);

	// 扩展换了规格（去掉 pro、加 max）：沿用的模型保留员工的选择，选中的模型没了时落到第一个。
	const changed = parseManagedSpec({ ...spec, models: [{ id: "office-flash" }, { id: "office-max" }] });
	const reloaded = mergeManaged(loaded, new Map([["office", { spec: changed, label: "示例企业" }]]));
	const updated = findService(reloaded, "ext:office");
	assert.deepEqual(
		updated.models.map(({ id }) => id),
		["office-flash", "office-max"],
	);
	assert.equal(updated.modelId, "office-flash");
	// 没有 Key（未登录、退出或到期）：不可用，当前模型不可描述。
	assert.equal(updated.keyUnavailable, true);
	assert.equal(runtimeSelection(updated).model, undefined);

	// 本次没有提供（扩展被移出安装包）：托管记录去掉，旧版本改写后丢了标记、只剩 ext: ID 的记录也算。
	const legacy = { ...loaded, services: loaded.services.map(({ managed: _managed, ...service }) => service) };
	const removed = mergeManaged(legacy, new Map(), { select: true });
	assert.equal(findService(removed, "ext:office"), undefined);
	assert.equal(removed.services.length, 1);
	// 被去掉的正是当前服务：改用员工自建的可用服务，而不是让工作台没有当前服务。
	assert.equal(legacy.activeId, "ext:office");
	assert.equal(removed.activeId, own.activeId);
});

test("托管服务：当前服务不存在或不可用时改用第一个可用的托管服务，退出后不切回别的服务", () => {
	const spec = parseManagedSpec({
		name: "示例业务模型",
		baseUrl: "https://models.example.com/v1",
		models: [{ id: "office-flash" }],
	});
	// 新装企业版：库是空的，登录后托管服务成为当前。
	const fresh = mergeManaged(empty, new Map([["office", { spec, label: "示例企业", key: "sk-a" }]]), { select: true });
	assert.equal(fresh.activeId, "ext:office");
	// 退出登录：Key 清空，当前仍是它（重新登录即恢复），不会自作主张换到员工别的服务。
	const own = updateService(
		fresh,
		{ serviceId: "", baseUrl: "https://own.example.com/v1", modelId: "own-model" },
		safeStorage,
	);
	const signedOut = mergeManaged(
		{ ...own, activeId: "ext:office" },
		new Map([["office", { spec, label: "示例企业" }]]),
		{
			select: true,
		},
	);
	assert.equal(signedOut.activeId, "ext:office");
	assert.equal(findService(signedOut).keyUnavailable, true);
	// 员工自己保存、选用服务时不改选：刚建、还没加模型的自建服务（不可用）仍是当前，才能给它加第一个模型。
	const draft = updateService(fresh, { serviceId: "", baseUrl: "https://own.example.com/v1", modelId: "" }, safeStorage);
	const kept = mergeManaged(draft, new Map([["office", { spec, label: "示例企业", key: "sk-a" }]]));
	assert.notEqual(kept.activeId, "ext:office");
	assert.equal(findService(kept).modelId, "");
});

test("删除当前自建服务时，接替的当前服务跳过还没拿到 Key 的托管服务", () => {
	const spec = parseManagedSpec({
		name: "示例业务模型",
		baseUrl: "https://models.example.com/v1",
		models: [{ id: "office-flash" }],
	});
	const own = updateService(empty, { baseUrl: "https://own.example.com/v1", modelId: "own-model" }, safeStorage);
	const merged = mergeManaged(
		own,
		new Map([
			["ready", { spec, label: "已登录", key: "sk-a" }],
			["waiting", { spec, label: "未登录" }],
		]),
	);
	// 顺序：自建（当前）、已登录托管、未登录托管；把未登录的挪到自建后面，相邻接替会选中它。
	const ordered = { ...merged, services: [merged.services[0], merged.services[2], merged.services[1]] };
	assert.equal(removeService(ordered, own.activeId).activeId, "ext:ready");
});
