import { randomUUID } from "node:crypto";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
	catalogModelId,
	describeContextWindow,
	describeMaxTokens,
	describeModel,
	describePrice,
	modelApis,
	normalizeBaseUrl,
	parseContextWindow,
	parseMaxTokens,
	parseModelApi,
	parseModelId,
	parsePrice,
} from "./model-settings.mjs";
import { nativeSearch, webSearchModes } from "./native-search.mjs";
import { readJson, storageKey, writeJson } from "./storage.mjs";

/** 推理档位全集，按从低到高排列。 */
export const reasoningLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const levels = reasoningLevels;
const modes = new Set(["auto", "none", "standard"]);
const catalogModels = [anthropicProvider, deepseekProvider, openaiProvider].flatMap((provider) =>
	provider().getModels(),
);
const inputKinds = new Map(catalogModels.map((model) => [model.id, model.input]));
const sdkModels = new Map(
	catalogModels
		.filter((model) => model.reasoning)
		.map((model) => [
			model.id,
			{
				provider: model.provider,
				levels: getSupportedThinkingLevels(model),
				standardOff: model.thinkingLevelMap?.off === "none",
			},
		]),
);
// 非 Chat Completions 接口按同接口官方服务商的目录条目识别：Anthropic、Gemini、OpenAI 各自只收本接口的模型。
const nativeModels = new Map(
	[anthropicProvider, googleProvider, openaiProvider].map((provider) => {
		const models = provider().getModels();
		return [models[0].api, new Map(models.map((model) => [model.id, model]))];
	}),
);
// pi 目录标为可关闭思考、但 Gemini 不接受 thinkingBudget: 0 的模型。
const geminiAlwaysThinks = new Set(["gemini-2.5-pro"]);

/** 查找服务所用接口下的官方目录条目。@param {object} service 服务 @param {string} id 模型 ID @returns {object|undefined} pi 模型 */
function nativeModel(service, id) {
	const api = parseModelApi(service?.api);
	return api === modelApis[0] ? undefined : nativeModels.get(api)?.get(catalogModelId(id));
}

/** 原生模型可发送的档位。@param {object} service 服务 @param {object} native pi 模型 @returns {string[]} 档位 */
function nativeLevels(service, native) {
	const supported = getSupportedThinkingLevels(native);
	return parseModelApi(service.api) === "google-generative-ai" && geminiAlwaysThinks.has(native.id)
		? supported.filter((level) => level !== "off")
		: supported;
}

function deepSeekDirect(service, model) {
	if (!service || model?.provider !== "deepseek") return false;
	const url = new URL(service.baseUrl);
	return url.origin === "https://api.deepseek.com" && ["/", "/v1"].includes(url.pathname);
}

function supportsEncryption(safeStorage) {
	return safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== "basic_text";
}

/** 校验 API Key：空为没有 Key，其余须是 1～8192 个可见 ASCII 字符。@param {unknown} value 输入 @returns {string|undefined} Key */
export function keyValue(value) {
	if (value === undefined || value === "") return undefined;
	if (typeof value !== "string" || !/^[!-~]{1,8192}$/.test(value.trim())) throw new Error("请输入有效的 API Key。");
	return value.trim();
}

/**
 * 模型声明的输入类型：只认只收文字或文字加图片两种。缺省时按目录推断（见 runtimeSelection）。
 * @param {unknown} value 声明 @returns {string[]|undefined} 输入类型
 */
function inputKindsOf(value) {
	if (value === undefined) return undefined;
	const kinds = JSON.stringify(value);
	if (kinds === '["text"]') return ["text"];
	if (kinds === '["text","image"]') return ["text", "image"];
	throw new Error('模型的 input 只能是 ["text"] 或 ["text", "image"]。');
}

function modelRecord(input) {
	const id = parseModelId(input?.id);
	const mode = input?.mode ?? "auto";
	if (!id || !modes.has(mode)) throw new Error("模型设置无效。");
	const allowed =
		mode === "standard" && Array.isArray(input.levels)
			? levels.filter((level) => input.levels.includes(level))
			: undefined;
	if (mode === "standard" && !allowed?.length) throw new Error("请至少选择一个服务支持的推理档位。");
	const contextWindow = parseContextWindow(input.contextWindow);
	const maxTokens = parseMaxTokens(input.maxTokens);
	const price = parsePrice(input.price);
	const kinds = inputKindsOf(input.input);
	return {
		id,
		mode,
		levels: allowed,
		effort: levels.includes(input.effort) ? input.effort : "default",
		...(contextWindow === undefined ? {} : { contextWindow }),
		...(maxTokens === undefined ? {} : { maxTokens }),
		...(price === undefined ? {} : { price }),
		...(kinds && { input: kinds }),
	};
}

function serviceName(value, baseUrl) {
	const name = value ?? new URL(baseUrl).host.slice(0, 64);
	if (typeof name !== "string" || !name.trim() || /\p{Cc}/u.test(name) || name.trim().length > 64)
		throw new Error("请输入有效的服务名称。");
	return name.trim();
}

function effortScope(service) {
	return storageKey([service.id, service.baseUrl, service.encryptedKey ?? null]);
}

function verifiedEffort(service, catalog) {
	if (!catalog?.size) return;
	const models = service.models.flatMap(({ id }) => {
		const declared = parseEffortLevels(catalog.get(id));
		return declared ? [[id, declared]] : [];
	});
	if (models.length) return { scope: effortScope(service), models };
}

function restoreService(input, safeStorage) {
	const baseUrl = normalizeBaseUrl(input.baseUrl);
	const modelId = input.modelId ? parseModelId(input.modelId) : "";
	if (modelId === undefined) throw new Error("请输入有效的模型名。");
	const models = (input.models ?? (modelId ? [{ id: modelId }] : [])).map(modelRecord);
	const service = {
		id: input.id ?? randomUUID(),
		name: serviceName(input.name, baseUrl),
		baseUrl,
		api: parseModelApi(input.api),
		webSearch: webSearchModes.includes(input.webSearch) ? input.webSearch : "auto",
		modelId,
		models,
		encryptedKey: input.encryptedKey,
		// 受信扩展提供的托管服务：标记随记录存盘，Key 不存盘（读库时由 mergeManaged 按扩展本次给的 Key 补上）。
		...(typeof input.managed === "string" && { managed: input.managed }),
	};
	const saved = input.verifiedEffort;
	if (saved?.scope === effortScope(service) && Array.isArray(saved.models)) {
		const entries = saved.models.filter((entry) => Array.isArray(entry) && entry.length === 2);
		service.verifiedEffort = verifiedEffort(service, new Map(entries));
	}
	if (!service.encryptedKey) return service;
	try {
		if (!supportsEncryption(safeStorage)) throw new Error();
		const apiKey = keyValue(safeStorage.decryptString(Buffer.from(service.encryptedKey, "base64")));
		if (!apiKey) throw new Error();
		return { ...service, apiKey };
	} catch {
		return { ...service, keyUnavailable: true };
	}
}

/** 读取本机服务并识别旧的单服务文件。@param {string} path 设置路径 @param {object} safeStorage 主进程凭据保护 @returns {Promise<object>} 主进程专用服务库 */
export async function loadModelLibrary(path, safeStorage) {
	const stored = await readJson(path);
	if (!stored) return { activeId: "", services: [] };
	if (stored.version === undefined) {
		const service = restoreService(stored, safeStorage);
		return { activeId: service.id, services: [service] };
	}
	if (stored.version !== 2 || !Array.isArray(stored.services)) throw new Error("模型设置版本无效。");
	const services = stored.services.map((service) => restoreService(service, safeStorage));
	return { activeId: stored.activeId, services };
}

/** 落盘服务目录与各自的加密凭据。@param {string} path 设置路径 @param {object} library 主进程服务库 @returns {Promise<void>} 写入结果 */
export function writeModelLibrary(path, library) {
	return writeJson(path, {
		version: 2,
		activeId: library.activeId,
		// 接口为缺省的 Chat Completions、联网搜索为缺省的 auto 时不写，旧版本读取新文件不受影响。托管服务的扩展名称每次启动由扩展给出，不写。
		services: library.services.map(({ apiKey, keyUnavailable, managedBy, api, webSearch, ...service }) => ({
			...service,
			...(api !== modelApis[0] && { api }),
			...(webSearch && webSearch !== "auto" && { webSearch }),
		})),
	});
}

/** 按稳定 ID 查找主进程保存的服务。@param {object} library 服务库 @param {string} id 服务 ID @returns {object|undefined} 匹配服务 */
export function findService(library, id = library.activeId) {
	return library.services.find((item) => item.id === id);
}

/** 受信扩展托管服务的稳定 ID：引用它的角色、伙伴等跨重启仍能找到。@param {string} extension 扩展 id @returns {string} 服务 ID */
export function managedServiceId(extension) {
	return `ext:${extension}`;
}

/**
 * 校验受信扩展给出的托管服务规格（api.models.provide）。地址规则与员工保存服务商相同。
 * @param {unknown} spec `{ name, baseUrl, api?, models: [{ id, contextWindow?, maxTokens?, input? }] }`
 * @returns {{name: string, baseUrl: string, api: string, models: object[]}} 规范化的规格
 */
export function parseManagedSpec(spec) {
	if (!spec || typeof spec !== "object") throw new Error("模型服务规格要是对象。");
	const baseUrl = normalizeBaseUrl(spec.baseUrl);
	if (!Array.isArray(spec.models) || !spec.models.length || spec.models.length > 50)
		throw new Error("模型服务要有 1～50 个模型。");
	const models = spec.models.map(({ id, contextWindow, maxTokens, input } = {}) =>
		modelRecord({ id, contextWindow, maxTokens, input }),
	);
	if (new Set(models.map(({ id }) => id)).size !== models.length) throw new Error("模型服务的模型名不能重复。");
	return { name: serviceName(spec.name ?? "", baseUrl), baseUrl, api: parseModelApi(spec.api), models };
}

/**
 * 把受信扩展本次提供的托管服务合进服务库：规格按扩展覆盖，保留员工选过的模型与档位；Key 取扩展给的，没有时不可用。
 * 本次没有提供的托管记录去掉（扩展被移出安装包或激活失败），引用它的地方按「模型不见了」回退。
 * select 只在读库与托管 Key 到位时给：当前服务不可用时（新装企业版的常态）改用第一个可用的托管服务；当前服务已不存在
 * （托管记录被去掉）时没有可用的托管服务也改用第一个可用的服务。员工自己保存、选用服务时不给：刚建还没加模型的自建服务
 * 也是「不可用」，每次都被换回托管服务就没法给它加第一个模型。当前服务在但不可用时不擅自换成员工别的自建服务。
 * @param {object} library 服务库
 * @param {Map<string, {spec: object, key?: string, label: string}>} provided 扩展 id → 规格、Key 与扩展名称
 * @param {{select?: boolean}} [options] 是否按上面的规则改选当前服务
 * @returns {object} 新服务库
 */
export function mergeManaged(library, provided, { select = false } = {}) {
	// 用户自建服务的 ID 是 UUID；以 ext: 开头的一定是托管记录（旧版本改写过文件时 managed 标记可能已丢）。
	const owner = (service) => service.managed ?? (service.id.startsWith("ext:") ? service.id.slice(4) : undefined);
	// 开源版与没有托管服务的企业版原样返回：读库与改库的对象身份不变。
	if (!provided.size && !library.services.some(owner)) return library;
	const merged = (extension, previous) => {
		const { spec, key, label } = provided.get(extension);
		const models = spec.models.map((model) => {
			const effort = previous?.models.find(({ id }) => id === model.id)?.effort;
			return effort ? { ...model, effort } : model;
		});
		return {
			id: managedServiceId(extension),
			name: spec.name,
			baseUrl: spec.baseUrl,
			api: spec.api,
			webSearch: "auto",
			modelId: models.some(({ id }) => id === previous?.modelId) ? previous.modelId : models[0].id,
			models,
			managed: extension,
			managedBy: label,
			...(key ? { apiKey: key } : { keyUnavailable: true }),
		};
	};
	const services = library.services.flatMap((service) => {
		const extension = owner(service);
		if (!extension) return [service];
		return provided.has(extension) && service.id === managedServiceId(extension) ? [merged(extension, service)] : [];
	});
	for (const extension of provided.keys())
		if (!services.some((service) => service.managed === extension)) services.push(merged(extension));
	const usable = (service) => service && !service.keyUnavailable && service.modelId;
	const current = findService({ services }, library.activeId);
	const fallback =
		!select || usable(current)
			? undefined
			: (services.find((service) => service.managed && usable(service)) ?? (current ? undefined : services.find(usable)));
	return { activeId: fallback?.id ?? library.activeId, services };
}

/** 保存已加入服务的模型档位。@param {object} library 服务库 @param {string} id 服务 ID @param {Map} catalog 本次服务声明 @returns {object} 更新后的服务库 */
export function rememberModelEffortCatalog(library, id, catalog) {
	const service = findService(library, id);
	if (!service || service.keyUnavailable) return library;
	const verified = verifiedEffort(service, catalog);
	if (JSON.stringify(verified) === JSON.stringify(service.verifiedEffort)) return library;
	const services = library.services.map((item) => (item === service ? { ...item, verifiedEffort: verified } : item));
	return { ...library, services };
}

/** 解析服务明确公布的档位。@param {unknown} value 服务模型的 effort.supported_levels @returns {string[]|undefined} 经校验的档位 */
export function parseEffortLevels(value) {
	if (!Array.isArray(value) || value.length > levels.length) return;
	const declared = new Set(value.map((level) => (level === "none" ? "off" : level)));
	if ([...declared].some((level) => !levels.includes(level))) return;
	return levels.filter((level) => declared.has(level));
}

/**
 * 选出关闭思考的发送方式。
 * @param {object|undefined} model pi 目录中的推理模型
 * @param {string} fallback 非 DeepSeek 模型的方式
 * @returns {"deepseek"|"none"|"omit"} deepseek 发 thinking.type，none 发 reasoning_effort=none，omit 不带推理字段
 */
function offMethod(model, fallback) {
	// DeepSeek 不认 reasoning_effort=none，只能用自家的 thinking.type 关闭；兼容网关一般原样转发该字段。
	return model?.provider === "deepseek" ? "deepseek" : fallback;
}

function recommendation(service, id, catalog) {
	const saved = service?.keyUnavailable ? undefined : service?.verifiedEffort?.models;
	const declared = catalog ? catalog.get(id) : saved?.find(([modelId]) => modelId === id)?.[1];
	if (parseModelApi(service?.api) !== modelApis[0]) {
		// 只有 Responses 的模型列表可能带档位声明；DeepSeek 的 thinking.type 是 Chat Completions 专用字段。
		// 先于按地址判断 DeepSeek 直连：表单里尚未保存的新服务没有地址。
		if (declared) return { source: "service", off: "none", levels: declared };
		const native = nativeModel(service, id);
		if (!native?.reasoning) return { source: "default", levels: [] };
		return { source: "builtin", native, levels: nativeLevels(service, native) };
	}
	const model = sdkModels.get(catalogModelId(id));
	const format = deepSeekDirect(service, model) ? "deepseek" : "openai";
	if (declared) {
		// DeepSeek 的目录只列思考开启时的 effort。关闭通过单独的 thinking.type 发送。
		const addOff =
			model?.provider === "deepseek" && declared.length && model.levels.includes("off") && !declared.includes("off");
		return { source: "service", format, off: offMethod(model, "none"), levels: addOff ? ["off", ...declared] : declared };
	}
	if (!model) return { source: "default", levels: [] };
	// pi 目录已标明能否关闭思考；没有标准关闭字段的模型（如 Claude）不带推理字段即为关闭。
	return { source: "builtin", format, off: offMethod(model, model.standardOff ? "none" : "omit"), levels: model.levels };
}

/** 生成模型推理推荐摘要供设置页使用。@param {object} service 已保存服务 @param {string} value 模型名 @param {Map} catalog 服务声明 @returns {object} 来源与推荐档位 */
export function describeEffortPreset(service, value, catalog) {
	const { source, levels } = recommendation(service, parseModelId(value), catalog);
	return { source, levels };
}

function capability(service, model, catalog) {
	if (model?.mode === "none") return {};
	if (model?.mode === "standard") {
		if (parseModelApi(service?.api) !== modelApis[0]) return { off: "none", levels: model.levels };
		const native = sdkModels.get(catalogModelId(model.id));
		return {
			format: deepSeekDirect(service, native) ? "deepseek" : "openai",
			off: offMethod(native, "none"),
			levels: model.levels,
		};
	}
	return recommendation(service, model?.id, catalog);
}

/**
 * 模型支持的档位里离 wanted 最近的一档：在内原样；否则按档位顺序取距离最近的，一样近时取低的。
 * @param {string[]} available 模型支持的档位（按档位顺序） @param {string} wanted 想要的档位
 * @returns {string|undefined} 取用的档位，模型不支持推理时为 undefined
 */
function nearestEffort(available, wanted) {
	if (!available.length || available.includes(wanted)) return available.length ? wanted : undefined;
	const target = levels.indexOf(wanted);
	return available.reduce((best, level) =>
		Math.abs(levels.indexOf(level) - target) < Math.abs(levels.indexOf(best) - target) ? level : best,
	);
}

function selection(service, catalog, wanted) {
	const entry = service.models.find(({ id }) => id === service.modelId);
	const result = capability(service, entry, catalog);
	const available = result.levels ?? [];
	// 指定了档位（主代理给子代理选的）就近取用；否则用模型条目存的档位，未选过或已失效的落到最左档：能关闭思考时为关闭，否则为最低档。
	const preferred = wanted ? nearestEffort(available, wanted) : entry?.effort;
	const effort = available.includes(preferred) ? preferred : (available[0] ?? "default");
	return { ...result, available, effort };
}

/** 生成可发送给渲染器的设置摘要。@param {object} service 主进程服务 @param {Map} catalog 服务声明 @returns {object|undefined} 去除凭据的摘要 */
export function publicService(service, catalog) {
	if (!service) return;
	const { id, name, baseUrl, api, webSearch, modelId, models, encryptedKey, keyUnavailable, managed, managedBy } =
		service;
	const { available, effort } = selection(service, catalog);
	const context = modelId
		? describeContextWindow(modelId, models.find((entry) => entry.id === modelId)?.contextWindow)
		: undefined;
	return {
		id,
		name,
		baseUrl,
		api: parseModelApi(api),
		// 联网搜索的设置值与实际是否开启（auto 按官方地址判断）。
		webSearch: webSearch ?? "auto",
		nativeSearch: nativeSearch(service),
		modelId,
		// context、output 与 pricing 只用于展示，不写入 model.json。
		models: models.map((entry) => ({
			...entry,
			context: describeContextWindow(entry.id, entry.contextWindow),
			output: describeMaxTokens(entry.id, entry.maxTokens),
			pricing: describePrice(baseUrl, entry.id, entry.price),
		})),
		// 托管服务的 Key 只在内存，有没有看扩展是否已给出。
		hasKey: Boolean(managed ? service.apiKey : encryptedKey),
		keyUnavailable,
		...(managed && { managed: managedBy ?? managed }),
		available,
		effort,
		context,
	};
}

/**
 * 托管服务（受信扩展提供）的规格由扩展决定，员工只能选用、选模型与档位；编辑、删除、加减模型都在这里拒绝。
 * @param {object|undefined} service 服务
 * @returns {void}
 */
function requireUnmanaged(service) {
	if (service?.managed) throw new Error(`「${service.name}」由扩展提供，不能修改。`);
}

/** 保存一个服务并选用它，旧地址凭据仅属于原服务。@param {object} library 服务库 @param {object} input 表单值 @param {object} safeStorage 凭据保护 @returns {object} 新服务库 */
export function updateService(library, input, safeStorage) {
	const previousId = input.serviceId === undefined ? library.activeId : input.serviceId;
	const previous = previousId ? findService(library, previousId) : undefined;
	if (previousId && !previous) throw new Error("模型服务已变化，请重新打开设置。");
	requireUnmanaged(previous);
	const baseUrl = normalizeBaseUrl(input.baseUrl);
	const modelId = input.modelId ? parseModelId(input.modelId) : "";
	if (modelId === undefined) throw new Error("请输入有效的模型名。");
	const api = parseModelApi(input.api === undefined ? previous?.api : input.api);
	const sameAddress = previous?.baseUrl === baseUrl;
	const newKey = keyValue(input.apiKey);
	const keepKey = sameAddress && !newKey && input.clearKey !== true;
	const encryptedKey = keepKey ? previous.encryptedKey : undefined;
	// 服务声明的档位来自原接口的模型列表，换接口与换凭据一样需要重新读取。
	const keepDeclared = keepKey && parseModelApi(previous.api) === api;
	let prior = sameAddress ? previous.models : [];
	if (sameAddress && !keepDeclared && previous.verifiedEffort) {
		// 自动档位由原凭据验证。手动声明继续使用用户自己的设置。
		const verifiedIds = new Set(previous.verifiedEffort.models.map(([id]) => id));
		prior = prior.map((entry) =>
			entry.mode === "auto" && verifiedIds.has(entry.id) ? { ...entry, effort: "default" } : entry,
		);
	}
	const current = prior.find(({ id }) => id === modelId);
	const record = modelId && modelRecord({ ...current, ...input.capability, id: modelId });
	const chosen = record
		? current
			? prior.map((entry) => (entry.id === modelId ? record : entry))
			: [...prior, record]
		: prior;
	// 新建服务商时可一并带上其余模型（插件的服务商预填项），默认模型仍是表单里的那个；编辑已有服务时不收。
	const extra =
		!previous && Array.isArray(input.extraModels) && input.extraModels.length <= 50
			? input.extraModels.map(parseModelId)
			: [];
	if (extra.includes(undefined)) throw new Error("请输入有效的模型名。");
	const models = [
		...chosen,
		...[...new Set(extra)].filter((id) => !chosen.some((entry) => entry.id === id)).map((id) => modelRecord({ id })),
	];
	const next = {
		id: previous?.id ?? randomUUID(),
		name: serviceName(input.name ?? previous?.name, baseUrl),
		baseUrl,
		api,
		// 表单没有给出时沿用原设置。
		webSearch: webSearchModes.includes(input.webSearch) ? input.webSearch : (previous?.webSearch ?? "auto"),
		modelId: input.keepSelectedModel === true && current ? previous.modelId : modelId,
		models,
		encryptedKey,
		apiKey: keepKey ? previous.apiKey : undefined,
		keyUnavailable: keepKey ? previous.keyUnavailable : undefined,
		verifiedEffort: keepDeclared ? previous.verifiedEffort : undefined,
	};
	if (newKey && input.clearKey !== true) {
		if (!supportsEncryption(safeStorage)) throw new Error("系统凭据保护不可用。可留空，用无 Key 的服务。");
		next.encryptedKey = safeStorage.encryptString(newKey).toString("base64");
		next.apiKey = newKey;
	}
	// 从服务商列表编辑非当前服务时只改它自己；新建服务与编辑当前服务仍在保存后选用它。
	const keepActive = previous && previous.id !== library.activeId && findService(library);
	return replaceService(library, next, keepActive ? library.activeId : next.id);
}

function replaceService(library, service, activeId = service.id) {
	const services = library.services.some(({ id }) => id === service.id)
		? library.services.map((item) => (item.id === service.id ? service : item))
		: [...library.services, service];
	return { activeId, services };
}

/** 被删项之后的一项，没有则取之前的一项。@param {object[]} items 删除前的列表 @param {number} index 被删项位置 @returns {object|undefined} 接替项 */
function neighbour(items, index) {
	return items[index + 1] ?? items[index - 1];
}

/**
 * 删除一个模型；删的是该服务的当前模型时改用下一个，只剩一个时拒绝。
 * @param {object} library 服务库
 * @param {string} serviceId 服务 ID
 * @param {string} modelId 模型 ID
 * @returns {object} 新服务库，当前服务不变
 */
export function removeModel(library, serviceId, modelId) {
	const service = findService(library, serviceId);
	if (!service) throw new Error("模型服务已变化，请重新打开设置。");
	requireUnmanaged(service);
	const index = service.models.findIndex(({ id }) => id === modelId);
	if (index < 0) throw new Error("模型已变化，请重新打开设置。");
	if (service.models.length === 1) throw new Error("至少保留一个模型。");
	const models = service.models.filter((_, position) => position !== index);
	const selected = service.modelId === modelId ? neighbour(service.models, index).id : service.modelId;
	return replaceService(library, { ...service, modelId: selected, models }, library.activeId);
}

/**
 * 删除一个服务及其凭据；删的是当前服务时切到下一个，只剩一个时拒绝。
 * @param {object} library 服务库
 * @param {string} serviceId 服务 ID
 * @returns {object} 新服务库，写盘后不再含该服务的加密 Key
 */
export function removeService(library, serviceId) {
	const index = library.services.findIndex(({ id }) => id === serviceId);
	if (index < 0) throw new Error("模型服务已变化，请重新打开设置。");
	requireUnmanaged(library.services[index]);
	if (library.services.length === 1) throw new Error("至少保留一个模型服务。");
	// 接替的当前服务跳过还没拿到 Key 的托管服务（未登录时选了它就没有能用的模型）；都不行时仍按相邻取。
	const others = library.services.filter((_, position) => position !== index);
	const ready = (service) => !(service.managed && service.keyUnavailable);
	const after = others.slice(index).find(ready) ?? others.slice(0, index).reverse().find(ready);
	const activeId = library.activeId === serviceId ? (after ?? neighbour(library.services, index)).id : library.activeId;
	return { activeId, services: library.services.filter(({ id }) => id !== serviceId) };
}

/**
 * 给服务批量登记模型，能力按推荐、上下文自动识别；已有的跳过。
 * @param {object} library 服务库
 * @param {string} serviceId 服务 ID
 * @param {string[]} ids 1–50 个模型名
 * @returns {object} 新服务库；不改当前模型，服务原本没有模型时选第一个
 */
export function addModels(library, serviceId, ids) {
	const service = findService(library, serviceId);
	if (!service) throw new Error("模型服务已变化，请重新打开设置。");
	requireUnmanaged(service);
	const parsed = Array.isArray(ids) && ids.length <= 50 ? ids.map(parseModelId) : [];
	if (!parsed.length || parsed.includes(undefined)) throw new Error("请选择要添加的模型。");
	const known = new Set(service.models.map(({ id }) => id));
	const added = [...new Set(parsed)].filter((id) => !known.has(id)).map((id) => modelRecord({ id }));
	if (!added.length) return library;
	const modelId = service.modelId || added[0].id;
	return replaceService(library, { ...service, modelId, models: [...service.models, ...added] }, library.activeId);
}

/** 更换当前服务的模型。@param {object} library 服务库 @param {string} value 模型 ID @returns {object} 新服务库 */
export function selectModel(library, value) {
	const service = findService(library);
	const id = parseModelId(value);
	if (!service || !id) throw new Error("请输入有效的模型名。");
	const known = service.models.some((model) => model.id === id);
	if (!known && service.managed) throw new Error(`「${service.name}」只能选它提供的模型。`);
	const models = known ? service.models : [...service.models, modelRecord({ id })];
	return replaceService(library, { ...service, modelId: id, models });
}

/** 校验并保存当前模型的推理档位。@param {object} library 服务库 @param {string} effort 推理档位 @param {Map} catalog 服务声明 @returns {object} 新服务库 */
export function setModelEffort(library, effort, catalog) {
	const service = findService(library);
	const available = service?.modelId && selection(service, catalog).available;
	if (!available?.includes(effort)) {
		throw new Error("当前模型不支持此推理档位。");
	}
	const models = service.models.map((entry) => (entry.id === service.modelId ? { ...entry, effort } : entry));
	return replaceService(library, { ...service, models });
}

/**
 * 生成 pi 描述与当前发送所需的推理策略。
 * @param {object} service 主进程服务 @param {Map} catalog 服务声明
 * @param {string} [wanted] 本次请求指定的档位（如主代理给子代理选的），按模型支持的档位就近取用；缺省用模型条目存的档位
 * @returns {object} 非敏感模型及强度
 */
export function runtimeSelection(service, catalog, wanted) {
	const model = describeModel(service);
	if (!model) return {};
	const { available, format, off, effort, native } = selection(service, catalog, wanted);
	const entry = native ?? nativeModel(service, model.id);
	// 模型条目声明了输入类型（托管服务由扩展给出）时以它为准；未收录的兼容网关由服务端协商图片输入；已知纯文本模型在发送前提示。
	const declared = service.models.find(({ id }) => id === model.id)?.input;
	model.input = declared ?? entry?.input ?? inputKinds.get(catalogModelId(model.id)) ?? ["text", "image"];
	if (entry) {
		// 原生条目的请求兼容项（如 Claude 的自适应思考）随模型带上；服务端备用模型会另发 beta 字段，网关多半不支持。
		const { allowedFallbackModels, ...compat } = entry.compat ?? {};
		model.compat = compat;
		if (entry.promptCache) model.promptCache = entry.promptCache;
	}
	if (!available.length) return { model };
	const thinkingLevelMap = Object.fromEntries(
		levels.map((level) => [level, available.includes(level) && level !== "off" ? level : null]),
	);
	if (model.api !== modelApis[0]) {
		// 推荐档位沿用目录映射（如 gpt-5.2 关闭为 none）；手动与服务声明的档位按所选生成。
		// off 为 null 表示不能关闭：网关据此在标题、摘要等不带档位的请求里改用最低档。
		const map = native ? { ...native.thinkingLevelMap } : { ...thinkingLevelMap, off: off === "none" ? "none" : null };
		if (!available.includes("off")) map.off = null;
		return {
			model: { ...model, reasoning: true, thinkingLevelMap: map },
			reasoning: effort === "off" ? undefined : effort,
		};
	}
	let thinkingFormat = format;
	if (effort === "off") {
		// pi 在未指定档位时按 thinkingLevelMap.off 关闭：DeepSeek 格式下键缺省即发 thinking.type=disabled，
		// 标准协议下为字符串时发 reasoning_effort，为 null 时不带推理字段。
		if (off === "deepseek") {
			thinkingFormat = "deepseek";
			delete thinkingLevelMap.off;
		} else if (off === "none") thinkingLevelMap.off = "none";
	}
	return {
		model: {
			...model,
			reasoning: true,
			thinkingLevelMap,
			compat: { ...model.compat, thinkingFormat, supportsReasoningEffort: true },
		},
		reasoning: effort === "off" ? undefined : effort,
	};
}
