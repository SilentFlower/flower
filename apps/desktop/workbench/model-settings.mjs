import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { modelApiNames } from "./ui/model-apis.mjs";

const loopback = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
const modelAliases = new Map([
	["claude-sonnet-5.5", "claude-sonnet-5-5"],
	["anthropic/claude-sonnet-5-5", "claude-sonnet-5-5"],
	["anthropic/claude-sonnet-5.5", "claude-sonnet-5-5"],
	["deepseek-ai/deepseek-flash", "deepseek-flash"],
	["deepseek-ai/deepseek-v4-pro", "deepseek-v4-pro"],
]);
// 地址未命中时信任的官方服务商，按优先顺序取第一家。聚合与转售服务（Bedrock、OpenRouter 等）的价格因渠道而异，只在服务地址直接命中时采用。
const officialProviders = [
	"anthropic",
	"openai",
	"google",
	"deepseek",
	"moonshotai",
	"moonshotai-cn",
	"zai",
	"xai",
	"mistral",
	"minimax",
	"minimax-cn",
	"xiaomi",
	"meta",
	"ant-ling",
];
const currencies = new Set(["USD", "CNY"]);
/** 服务商可选的接口，首项为缺省值（旧服务没有该字段）。 */
export const modelApis = Object.keys(modelApiNames);
let catalogLimits;
let catalogPrices;
let catalogIds;

/** 解析明确已知的兼容模型别名。@param {string} id 网关模型 ID @returns {string} pi 目录 ID */
export function catalogModelId(id) {
	return modelAliases.get(id) ?? id;
}

/**
 * 模型条目对应的 pi 目录 ID：条目声明了 catalog（托管服务的「等同于目录里的某个模型」）时用它，否则按已知别名解析模型 ID。
 * catalog 只随所属条目生效：两个服务里同名的模型互不影响，实际请求仍发条目自己的 id。
 * @param {{id?: string, catalog?: string}} [model] 模型条目 @returns {string|undefined} pi 目录 ID
 */
export function catalogIdOf(model) {
	return model?.catalog ?? catalogModelId(model?.id);
}

/** 内置 pi 目录里是否有这个模型 ID（不含「服务商/ID」写法）。@param {unknown} id 模型 ID @returns {boolean} 是否收录 */
export function isCatalogModel(id) {
	catalogIds ??= new Set(
		getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider).map((model) => model.id)),
	);
	return typeof id === "string" && catalogIds.has(id);
}

/** 校验用户声明的有效窗口。@param value 模型设置中的窗口大小 @returns {number|undefined} 清空时采用自动识别 */
export function parseContextWindow(value) {
	if (value === undefined || value === "") return undefined;
	const size = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	if (!Number.isSafeInteger(size) || size < 1024 || size > 10_000_000) {
		throw new Error("上下文窗口须为 1024 到 10000000 之间的整数。");
	}
	return size;
}

/** 校验用户声明的输出上限。@param value 模型设置中的上限 @returns {number|undefined} 清空时采用自动识别 */
export function parseMaxTokens(value) {
	if (value === undefined || value === "") return undefined;
	const size = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	if (!Number.isSafeInteger(size) || size < 256 || size > 1_000_000) {
		throw new Error("输出上限须为 256 到 1000000 之间的整数。");
	}
	return size;
}

/** 按模型 ID 汇总 pi 目录中的上下文窗口或输出上限。@param {"contextWindow"|"maxTokens"} field 字段 @returns {Map} 模型 ID（含「服务商/ID」写法）到大小 */
function catalogLimit(field) {
	if (!catalogLimits) {
		catalogLimits = { contextWindow: new Map(), maxTokens: new Map() };
		const floors = { contextWindow: 1024, maxTokens: 256 };
		for (const provider of getBuiltinProviders()) {
			for (const model of getBuiltinModels(provider)) {
				for (const [key, limits] of Object.entries(catalogLimits)) {
					const size = model[key];
					if (!Number.isSafeInteger(size) || size < floors[key]) continue;
					limits.set(`${provider}/${model.id}`, size);
					// 同一未限定 ID 在各服务商标值不同时（转售渠道常更低），采用目录中保守的值。
					limits.set(model.id, Math.min(limits.get(model.id) ?? size, size));
				}
			}
		}
	}
	return catalogLimits[field];
}

/**
 * 从本地 pi 目录和手动配置解析有效窗口。
 * @param {{id: string, catalog?: string, contextWindow?: number}} model 模型条目，contextWindow 为手动窗口
 * @returns {object} 窗口大小及来源
 */
export function describeContextWindow(model) {
	if (model.contextWindow !== undefined) return { limit: model.contextWindow, source: "custom" };
	const recorded = catalogLimit("contextWindow").get(catalogIdOf(model));
	return recorded === undefined ? { limit: 32768, source: "fallback" } : { limit: recorded, source: "catalog" };
}

/**
 * 从本地 pi 目录和手动配置解析每次请求的输出上限。
 * @param {{id: string, catalog?: string, maxTokens?: number}} model 模型条目，maxTokens 为手动上限
 * @returns {object} 上限及来源，目录不认识时为 4096
 */
export function describeMaxTokens(model) {
	if (model.maxTokens !== undefined) return { limit: model.maxTokens, source: "custom" };
	const recorded = catalogLimit("maxTokens").get(catalogIdOf(model));
	return recorded === undefined ? { limit: 4096, source: "fallback" } : { limit: recorded, source: "catalog" };
}

/** 解析服务商的接口。@param value 已保存或表单中的接口 @returns {string} 缺省为 Chat Completions */
export function parseModelApi(value) {
	if (value === undefined || value === null || value === "") return modelApis[0];
	if (!modelApis.includes(value)) throw new Error("接口类型无效。");
	return value;
}

/** 换算传给 pi 的服务地址：各 SDK 自行拼接的路径不同，用户按各自习惯填写即可。
 * @param {string} api 接口
 * @param {string} baseUrl 用户填写并已规范化的地址
 * @returns {string} Anthropic 去掉末尾 /v1（SDK 自拼 /v1/messages），Gemini 缺版本段时补 /v1beta，其他原样
 */
export function sdkBaseUrl(api, baseUrl) {
	if (api === "anthropic-messages") return baseUrl.replace(/\/v1$/, "");
	if (api === "google-generative-ai" && !/\/v1(?:beta|alpha)?$/.test(baseUrl)) return `${baseUrl}/v1beta`;
	return baseUrl;
}

/** 校验用户手动填写的单价（每百万 tokens）。
 * @param value 模型设置中的单价：currency 与 input、output、cacheRead
 * @returns {object|undefined} 规范化的单价，三项都留空时为空，表示采用自动识别
 */
export function parsePrice(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object") throw new Error("模型设置无效。");
	const [input, output, cacheRead] = ["input", "output", "cacheRead"].map((key) =>
		value[key] === undefined || value[key] === null ? "" : String(value[key]).trim(),
	);
	if (!input && !output && !cacheRead) return undefined;
	if (!input || !output) throw new Error("请同时填写输入和输出单价。");
	const amounts = [input, output, cacheRead].map((text) => {
		if (!text) return undefined;
		if (!/^\d+(?:\.\d{1,6})?$/.test(text) || Number(text) > 10000) {
			throw new Error("单价须为 0 到 10000 之间的数字，最多 6 位小数。");
		}
		return Number(text);
	});
	if (!currencies.has(value.currency)) throw new Error("请选择币种。");
	return {
		currency: value.currency,
		input: amounts[0],
		output: amounts[1],
		...(amounts[2] === undefined ? {} : { cacheRead: amounts[2] }),
	};
}

/** 解析模型的单价：手动单价优先，其次按服务地址、官方服务商在本地 pi 目录中识别标价。
 * @param {string} baseUrl 服务地址
 * @param {{id: string, catalog?: string, price?: object}} model 模型条目，price 为已校验的手动单价
 * @returns {object|undefined} 每百万 tokens 的四项单价、币种与来源，识别不到或标价为 0 时为空
 */
export function describePrice(baseUrl, model) {
	const { price } = model;
	if (price) {
		// 兼容服务很少单独公布缓存价：缓存命中留空、缓存写入都按输入单价计算。
		const { currency, input, output, cacheRead = input } = price;
		return { source: "custom", currency, input, output, cacheRead, cacheWrite: input };
	}
	if (!catalogPrices) {
		catalogPrices = { byUrl: new Map(), byHost: new Map(), byProvider: new Map() };
		for (const provider of getBuiltinProviders()) {
			for (const model of getBuiltinModels(provider)) {
				if (!model.cost) continue;
				const entry = { provider, cost: model.cost };
				const place = (map, key) => {
					if (!map.has(key)) map.set(key, new Map());
					// 同一地址下的同名模型取先出现的服务商。
					if (!map.get(key).has(model.id)) map.get(key).set(model.id, entry);
				};
				place(catalogPrices.byProvider, provider);
				try {
					const url = new URL(model.baseUrl);
					place(catalogPrices.byUrl, url.href.replace(/\/+$/, ""));
					place(catalogPrices.byHost, url.host);
				} catch {
					// 目录中带占位符的地址（如 Vertex 的 {location}）不参与地址匹配。
				}
			}
		}
	}
	let url;
	try {
		url = new URL(baseUrl);
	} catch {
		url = undefined;
	}
	// 先按原 ID 匹配（如 OpenRouter 的 anthropic/claude-sonnet-5.5），再按条目的目录 ID（声明的 catalog 或已知别名）匹配官方 ID。
	const ids = [model.id, catalogIdOf(model)];
	const lookup = (map, key) => ids.map((each) => map.get(key)?.get(each)).find(Boolean);
	const hit =
		(url && (lookup(catalogPrices.byUrl, url.href.replace(/\/+$/, "")) ?? lookup(catalogPrices.byHost, url.host))) ??
		officialProviders.map((provider) => lookup(catalogPrices.byProvider, provider)).find(Boolean);
	// 套餐类服务在目录中标价为 0，按没有单价处理，只统计 tokens。
	if (!hit || (!hit.cost.input && !hit.cost.output)) return undefined;
	return { source: "catalog", currency: "USD", provider: hit.provider, ...structuredClone(hit.cost) };
}

/** 解析服务当前模型的单价。@param config 已校验的 Host 设置 @returns {object|undefined} 同 describePrice */
export function currentPrice(config) {
	if (!config?.modelId) return undefined;
	const entry = config.models?.find(({ id }) => id === config.modelId) ?? { id: config.modelId };
	return describePrice(config.baseUrl, entry);
}

/** 校验并规范化用户输入的模型服务地址。
 * @param value 基础地址，包含服务要求的路径
 * @returns 去掉尾斜杠的地址
 */
export function normalizeBaseUrl(value) {
	if (typeof value !== "string" || value.length > 2048) throw new Error("请输入有效的 Base URL。");
	let url;
	try {
		url = new URL(value.trim());
	} catch {
		throw new Error("请输入有效的 Base URL。");
	}
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.test(url.hostname))) {
		throw new Error("请输入 HTTPS 地址或本机回环 HTTP 地址。");
	}
	if (url.username || url.password || /[?#]/.test(url.href)) {
		throw new Error("Base URL 请只填写主机、端口和 API 路径。");
	}
	return url.href.replace(/\/+$/, "");
}

/** 解析可用于同一模型服务的模型名。
 * @param value 模型发现或本机输入的值
 * @returns 去掉首尾空白的有效模型名，无效时为空
 */
export function parseModelId(value) {
	if (typeof value !== "string" || /\p{Cc}/u.test(value)) return undefined;
	const id = value.trim();
	return id && id.length <= 200 ? id : undefined;
}

/** 生成传给运行时的非敏感模型描述。
 * @param config 已校验的 Host 设置
 * @returns pi 模型描述，缺少可用配置时为空
 */
export function describeModel(config) {
	if (!config?.modelId || config.keyUnavailable) return undefined;
	const entry = config.models?.find(({ id }) => id === config.modelId) ?? { id: config.modelId };
	const api = parseModelApi(config.api);
	// pi 按这里的单价计算每次调用的费用，币种随单价来源，由 Main 记账时另行记录。
	const price = currentPrice(config);
	return {
		id: config.modelId,
		name: config.modelId,
		api,
		// pi 只在服务商、接口与模型都相同时回放思考签名；换服务后旧签名对新服务无效，非 Chat Completions 按服务区分。
		// Chat Completions 沿用原名，已有会话的历史仍按同一模型续接。
		provider: api === modelApis[0] ? "flower-local" : `flower-${config.id}`,
		baseUrl: sdkBaseUrl(api, config.baseUrl),
		contextWindow: describeContextWindow(entry).limit,
		maxTokens: describeMaxTokens(entry).limit,
		reasoning: false,
		input: ["text"],
		cost: price
			? {
					input: price.input,
					output: price.output,
					cacheRead: price.cacheRead,
					cacheWrite: price.cacheWrite,
					...(price.tiers && { tiers: price.tiers }),
				}
			: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}
