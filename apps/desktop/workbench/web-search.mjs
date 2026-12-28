// 联网搜索服务：模型的 web_search 工具经 Main 调用用户选定的搜索服务。请求在 Main 发出，跟随代理设置；
// Key 用 safeStorage 加密保存，只在 Main 中解密，界面只知道「是否已填写」。
import { readJson, writeJson } from "./storage.mjs";

const timeout = 15_000;
const keyLimit = 512;
const snippetLimit = 500;

/**
 * 搜索服务，按设置页显示顺序：国内与免费额度的在前。keyOptional 表示不填 Key 也能用。
 * Tavily 免 Key 额度少、服务器在海外，排在其他服务之后；只因不填 Key 就能用，仍是没选过服务时的缺省。
 */
export const searchProviders = Object.freeze([
	{ id: "baidu", title: "百度千帆", site: "https://cloud.baidu.com/doc/qianfan-api/s/Wmbq4z7e5" },
	{ id: "langsearch", title: "LangSearch", site: "https://langsearch.com" },
	{ id: "bocha", title: "博查", site: "https://open.bochaai.com" },
	{ id: "zhipu", title: "智谱", site: "https://open.bigmodel.cn" },
	{ id: "tavily", title: "Tavily", site: "https://app.tavily.com", keyOptional: true },
	{ id: "exa", title: "Exa", site: "https://dashboard.exa.ai" },
	{ id: "brave", title: "Brave", site: "https://api-dashboard.search.brave.com" },
]);

/**
 * 联网方式：native 用对话模型自带的搜索（缺省），service 由模型调用 web_search 走所选搜索服务，off 不联网搜索。
 * 不在三者之间自动切换：对话模型不支持自带搜索时就不搜索，由用户在输入框或设置页改为搜索服务。
 */
export const webModes = Object.freeze(["native", "service", "off"]);
const providers = new Map(searchProviders.map((provider) => [provider.id, provider]));
// 「用模型自带搜索」选定的服务商与模型；由 Main 用该模型的服务商自带搜索代搜，不经这里的 HTTP 服务。
const modelChoice = (value) =>
	typeof value?.serviceId === "string" &&
	value.serviceId &&
	value.serviceId.length <= 200 &&
	typeof value.modelId === "string" &&
	value.modelId &&
	value.modelId.length <= 200
		? { serviceId: value.serviceId, modelId: value.modelId }
		: undefined;
const restricted = "企业策略只允许使用指定的搜索服务。";
const freshnessDays = { day: 1, week: 7, month: 31, year: 365 };
const bingFreshness = { day: "oneDay", week: "oneWeek", month: "oneMonth", year: "oneYear" };

/**
 * 按显示宽度截断查询：百度按汉字计 2 个字符，上限 72。
 * @param {string} query 查询
 * @param {number} limit 上限
 * @returns {string} 截断后的查询
 */
function clipWidth(query, limit) {
	let width = 0;
	let end = 0;
	for (const character of query) {
		width += character.codePointAt(0) > 0x7f ? 2 : 1;
		if (width > limit) break;
		end += character.length;
	}
	return query.slice(0, end);
}

const plain = (value) =>
	typeof value === "string"
		? value
				.replace(/<[^>]+>/g, "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, snippetLimit)
		: "";

/**
 * 各服务的请求与结果映射。结果统一为 { title, url, snippet, date }。
 * @type {Record<string, (input: {query: string, count: number, freshness?: string, key?: string}) => {url: string, method?: string, headers: object, body?: object, results: (json: any) => object[]}>}
 */
const requests = {
	tavily: ({ query, count, freshness, key }) => ({
		url: "https://api.tavily.com/search",
		// 没有 Key 时用免 Key 模式，响应格式与带 Key 相同。
		headers: key ? { authorization: `Bearer ${key}` } : { "x-tavily-access-mode": "keyless" },
		body: { query, max_results: count, ...(freshness && { time_range: freshness }) },
		results: (json) =>
			(json.results ?? []).map((item) => ({
				title: item.title,
				url: item.url,
				snippet: item.content,
				date: item.published_date,
			})),
	}),
	baidu: ({ query, count, freshness, key }) => ({
		url: "https://qianfan.baidubce.com/v2/ai_search/web_search",
		headers: { authorization: `Bearer ${key}` },
		body: {
			messages: [{ role: "user", content: clipWidth(query, 72) }],
			resource_type_filter: [{ type: "web", top_k: count }],
			// 「最近」只有周、月、半年、年；一天用日期范围表示。
			...(freshness === "day"
				? { search_filter: { range: { page_time: { gte: "now-1d/d", lte: "now/d" } } } }
				: freshness && { search_recency_filter: freshness }),
		},
		results: (json) =>
			(json.references ?? []).map((item) => ({
				title: item.title,
				url: item.url,
				snippet: item.snippet || item.content,
				date: item.date,
			})),
	}),
	langsearch: ({ query, count, freshness, key }) => ({
		url: "https://api.langsearch.com/v1/web-search",
		headers: { authorization: `Bearer ${key}` },
		body: { query, count, freshness: bingFreshness[freshness] ?? "noLimit" },
		results: bingResults,
	}),
	bocha: ({ query, count, freshness, key }) => ({
		url: "https://api.bochaai.com/v1/web-search",
		headers: { authorization: `Bearer ${key}` },
		body: { query, count, freshness: bingFreshness[freshness] ?? "noLimit", summary: true },
		results: bingResults,
	}),
	zhipu: ({ query, count, freshness, key }) => ({
		url: "https://open.bigmodel.cn/api/paas/v4/web_search",
		headers: { authorization: `Bearer ${key}` },
		body: {
			search_query: query.slice(0, 70),
			search_engine: "search_std",
			search_intent: false,
			count,
			...(freshness && { search_recency_filter: bingFreshness[freshness] }),
		},
		results: (json) =>
			(json.search_result ?? []).map((item) => ({
				title: item.title,
				url: item.link,
				snippet: item.content,
				date: item.publish_date,
			})),
	}),
	exa: ({ query, count, freshness, key }) => ({
		url: "https://api.exa.ai/search",
		headers: { "x-api-key": key },
		body: {
			query,
			numResults: count,
			contents: { highlights: true },
			...(freshness && {
				startPublishedDate: new Date(Date.now() - freshnessDays[freshness] * 86_400_000).toISOString(),
			}),
		},
		results: (json) =>
			(json.results ?? []).map((item) => ({
				title: item.title,
				url: item.url,
				snippet: (item.highlights ?? []).join(" … ") || item.text,
				date: item.publishedDate,
			})),
	}),
	brave: ({ query, count, freshness, key }) => {
		const params = new URLSearchParams({ q: query, count: String(count), text_decorations: "false" });
		if (freshness) params.set("freshness", `p${freshness[0]}`);
		return {
			url: `https://api.search.brave.com/res/v1/web/search?${params}`,
			method: "GET",
			headers: { "x-subscription-token": key, accept: "application/json" },
			results: (json) =>
				(json.web?.results ?? []).map((item) => ({
					title: item.title,
					url: item.url,
					snippet: item.description,
					date: item.page_age ?? item.age,
				})),
		};
	},
};

/** 博查与 LangSearch 的结果兼容必应格式，在 data.webPages.value 中。 */
function bingResults(json) {
	return (json.data?.webPages?.value ?? []).map((item) => ({
		title: item.name,
		url: item.url,
		snippet: item.summary || item.snippet,
		date: item.datePublished,
	}));
}

/**
 * 把服务的错误响应翻译成中文原因。
 * @param {object} provider 服务
 * @param {number} status HTTP 状态
 * @param {any} json 响应体
 * @param {boolean} keyless 是否为 Tavily 免 Key 模式
 * @returns {Error} 错误
 */
function failure(provider, status, json, keyless) {
	const code = json?.code ?? json?.error?.code;
	if (code === "QUOTA_USER_DAILY_FREE") return new Error("百度搜索今天的免费额度已用完。");
	if (status === 401 || status === 403)
		return new Error(
			keyless
				? "Tavily 拒绝了免 Key 请求，可以在设置 › 联网 填一个免费 Key。"
				: `${provider.title} 的 Key 无效或没有权限。`,
		);
	if ([429, 432, 433].includes(status))
		return new Error(
			keyless
				? "Tavily 免 Key 额度已用完，可以在设置 › 联网 填一个免费 Key。"
				: `${provider.title} 的额度已用完或请求太频繁。`,
		);
	const message = [json?.message, json?.msg, json?.error?.message, json?.detail?.error, json?.detail]
		.find((value) => typeof value === "string" && value.trim())
		?.trim()
		.slice(0, 200);
	return new Error(`${provider.title} 返回 ${status}${message ? `：${message}` : ""}。`);
}

/**
 * 调用一个搜索服务。
 * @param {object} input 输入
 * @param {string} input.provider 服务 ID
 * @param {string} [input.key] Key，Tavily 可省略
 * @param {string} input.query 查询
 * @param {number} [input.count] 条数，1～10，缺省 5
 * @param {string} [input.freshness] day、week、month 或 year
 * @param {typeof fetch} input.fetch 网络请求
 * @param {AbortSignal} [input.signal] 取消信号
 * @returns {Promise<{title: string, url: string, snippet: string, date?: string}[]>} 结果
 */
export async function webSearch({ provider: id, key, query, count = 5, freshness, fetch, signal }) {
	const provider = providers.get(id);
	if (!provider) throw new Error("请先在设置 › 联网 选择搜索服务。");
	if (!key && !provider.keyOptional) throw new Error(`请先在设置 › 联网 填写 ${provider.title} 的 Key。`);
	if (typeof query !== "string" || !query.trim()) throw new Error("请提供搜索内容。");
	const size = Number.isInteger(count) ? Math.min(Math.max(count, 1), 10) : 5;
	const spec = requests[id]({
		query: query.trim().slice(0, 400),
		count: size,
		freshness: freshness in freshnessDays ? freshness : undefined,
		key,
	});
	const deadline = AbortSignal.timeout(timeout);
	const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
	let response;
	try {
		response = await fetch(spec.url, {
			method: spec.method ?? "POST",
			headers: { ...spec.headers, ...(spec.body && { "content-type": "application/json" }) },
			...(spec.body && { body: JSON.stringify(spec.body) }),
			credentials: "omit",
			signal: active,
		});
	} catch (error) {
		if (signal?.aborted) throw signal.reason ?? error;
		if (deadline.aborted) throw new Error(`${provider.title} 搜索超时。`);
		throw new Error(
			`无法连接 ${provider.title}，请检查网络或代理设置。${id === "tavily" ? "Tavily 服务器在海外，国内需要代理。" : ""}`,
		);
	}
	const json = await response.json().catch(() => undefined);
	if (!response.ok) throw failure(provider, response.status, json, id === "tavily" && !key);
	// 博查等在 HTTP 200 中用 code 表示业务错误。
	if (json && typeof json.code === "number" && json.code !== 200 && json.code !== 0)
		throw failure(provider, json.code, json, false);
	return spec
		.results(json ?? {})
		.filter((item) => typeof item.url === "string" && /^https?:\/\//i.test(item.url))
		.slice(0, size)
		.map((item) => ({
			title: plain(item.title) || item.url,
			url: item.url,
			snippet: plain(item.snippet),
			...(typeof item.date === "string" && item.date.trim() && { date: item.date.trim().slice(0, 40) }),
		}));
}

/**
 * 联网方式与搜索服务的设置与调用。设置保存在 web-search.json：{ mode, provider, model?, keys: { <id>: 密文 } }；
 * 缺失或损坏时为模型自带搜索、搜索服务为 Tavily 免 Key；`provider: "model"` 表示用 model 指定的服务商与模型代搜。
 * @param {object} options 选项
 * @param {string} options.path 设置文件
 * @param {object} options.safeStorage Electron safeStorage
 * @param {typeof fetch} options.fetch 网络请求（正式包为 net.fetch，跟随代理）
 * @param {readonly string[]} [options.allowed] 企业策略允许的搜索服务（含代搜的 "model"），缺省不限；
 *   以前存的服务不在其中时改用允许的，存的 Key 留在文件里不动
 * @returns 设置读写、配置查询、搜索与测试
 */
export function createWebSearch({ path, safeStorage, fetch, allowed }) {
	// 企业策略限定了搜索服务时，只有这些能选、能存、能搜；没限定时全部可用。
	const permitted = (id) => !allowed || allowed.includes(id);
	// 没选过服务，或选的不在允许范围内时用它：开源版是不填 Key 就能用的 Tavily。
	const fallback = permitted("tavily") ? "tavily" : allowed.find((id) => providers.has(id));
	let settings;
	let pending = Promise.resolve();
	// 与模型 Key 相同：basic_text 后端等于明文，视为不可用。
	const sealable = () =>
		safeStorage?.isEncryptionAvailable?.() === true && safeStorage.getSelectedStorageBackend?.() !== "basic_text";

	async function load() {
		if (settings) return settings;
		let stored;
		try {
			stored = await readJson(path);
		} catch {
			stored = undefined;
		}
		const model = modelChoice(stored?.model);
		const known = providers.has(stored?.provider) || (stored?.provider === "model" && model);
		const provider = known && permitted(stored.provider) ? stored.provider : (fallback ?? "model");
		// 旧版文件没有 mode：存过搜索服务（含代搜）的继续用搜索服务；存的是「关闭」或没有文件时用模型自带搜索，
		// 旧版「关闭」本来就不影响服务商自带搜索，行为不变。
		const legacy = stored?.provider === undefined || stored.provider === "off" ? "native" : "service";
		const mode = webModes.includes(stored?.mode) ? stored.mode : legacy;
		const keys = Object.fromEntries(
			Object.entries(stored?.keys ?? {}).filter(([id, sealed]) => providers.has(id) && typeof sealed === "string"),
		);
		settings = { mode, provider, keys, ...(model && { model }) };
		return settings;
	}

	function keyOf(current, id) {
		const sealed = current.keys[id];
		if (!sealed) return undefined;
		try {
			if (!sealable()) throw new Error();
			return safeStorage.decryptString(Buffer.from(sealed, "base64"));
		} catch {
			throw new Error(`无法读取 ${providers.get(id).title} 的 Key，请在设置 › 联网 重新填写。`);
		}
	}

	// 所选搜索服务能否使用：需要 Key 却没填时为 null；代搜为 "model"。与联网方式无关，界面据此提示是否已配置。
	const usable = (current) => {
		if (current.provider === "model") return current.model ? "model" : null;
		const provider = providers.get(current.provider);
		return provider && (provider.keyOptional || current.keys[provider.id]) ? provider.id : null;
	};

	const view = (current) => ({
		mode: current.mode,
		provider: current.provider,
		model: current.model ?? null,
		ready: usable(current) !== null,
		configured: Object.fromEntries(searchProviders.map(({ id }) => [id, Boolean(current.keys[id])])),
		encryption: sealable(),
		...(allowed && { providers: [...allowed] }),
	});

	return {
		/** 所选搜索服务的接口地址（协议与主机），诊断页看能不能连上用；代搜没有。@returns {Promise<string | undefined>} 地址 */
		async origin() {
			const { provider } = await load();
			return requests[provider] && new URL(requests[provider]({ query: "", count: 1, key: "" }).url).origin;
		},

		/** 各搜索服务保存着的 Key 原文，只给诊断包脱敏用；解不开的跳过。@returns {Promise<string[]>} Key */
		async secrets() {
			const current = await load();
			return searchProviders.flatMap(({ id }) => {
				try {
					return keyOf(current, id) ?? [];
				} catch {
					return [];
				}
			});
		},

		/** 企业策略不允许这个搜索服务时抛错；代搜由 Main 执行，测试前也先过这里。@param {string} provider 服务 @returns {void} */
		requirePermitted(provider) {
			if (!permitted(provider)) throw new Error(restricted);
		},

		/** 设置页与输入框数据：联网方式、所选服务及其是否可用、代搜的服务商与模型，以及各服务是否已填写 Key。 */
		async view() {
			return view(await load());
		},

		/**
		 * 保存联网方式，或所选服务与 Key；两者可分开保存，没给的一项保持不变。
		 * key 为 undefined 或空字符串时保留已保存的 Key，null 表示清除；
		 * 选「指定模型代搜」时 model 为 { serviceId, modelId }，没给时沿用已保存的。
		 * @param {{mode?: string, provider?: string, key?: string | null, model?: {serviceId: string, modelId: string}}} input 设置
		 * @returns {Promise<object>} 新的设置数据
		 */
		save({ mode, provider, key, model } = {}) {
			const operation = pending.then(async () => {
				if (mode === undefined && provider === undefined) throw new Error("请选择联网方式或搜索服务。");
				if (mode !== undefined && !webModes.includes(mode)) throw new Error("请选择联网方式。");
				if (provider !== undefined && provider !== "model" && !providers.has(provider)) throw new Error("请选择搜索服务。");
				if (provider !== undefined && !permitted(provider)) throw new Error(restricted);
				const next = structuredClone(await load());
				if (mode !== undefined) next.mode = mode;
				if (provider === "model") {
					// 只在没传时沿用已保存的；传了却无效（如所选服务商还没有模型）时拒绝，免得界面与实际不一致。
					const chosen = model === undefined ? next.model : modelChoice(model);
					if (!chosen) throw new Error("请选择用于搜索的服务商与模型。");
					next.model = chosen;
				}
				if (provider !== undefined) next.provider = provider;
				if (key === null && providers.has(provider)) delete next.keys[provider];
				else if (typeof key === "string" && key.trim() && providers.has(provider)) {
					if (key.trim().length > keyLimit) throw new Error("Key 太长。");
					if (!sealable()) throw new Error("系统加密不可用，无法保存 Key。");
					next.keys[provider] = safeStorage.encryptString(key.trim()).toString("base64");
				}
				await writeJson(path, next);
				settings = next;
				return view(next);
			});
			pending = operation.catch(() => {});
			return operation;
		},

		/**
		 * 所选搜索服务能否使用：需要 Key 却没填时为 null；代搜为 "model"。不看联网方式，由调用方判断。
		 * @returns {Promise<string | null>} 服务 ID
		 */
		async available() {
			return usable(await load());
		},

		/**
		 * 代搜时选定的服务商与模型；不是代搜时为空。
		 * @returns {Promise<{serviceId: string, modelId: string} | undefined>} 服务商与模型
		 */
		async searchModel() {
			const current = await load();
			return current.provider === "model" ? current.model : undefined;
		},

		/**
		 * 用当前设置搜索（代搜由 Main 先经 searchModel 判断并处理）。
		 * 不看联网方式：是否提供 web_search 已在每轮授权时按联网方式决定，一轮中途切换方式不影响这一轮已有的搜索。
		 * @param {{query: string, count?: number, freshness?: string}} input 搜索输入
		 * @param {AbortSignal} [signal] 取消信号
		 * @returns {Promise<{provider: string, results: object[]}>} 服务名与结果
		 */
		async search(input, signal) {
			const current = await load();
			const results = await webSearch({
				...input,
				provider: current.provider,
				key: keyOf(current, current.provider),
				fetch,
				signal,
			});
			return { provider: providers.get(current.provider).title, results };
		},

		/**
		 * 设置页「测试」：用填写中的 Key（未填写时用已保存的）搜一次「Flower」。
		 * @param {{provider: string, key?: string}} input 服务与 Key
		 * @param {AbortSignal} [signal] 取消信号
		 * @returns {Promise<{count: number, ms: number}>} 结果条数与耗时
		 */
		async test({ provider, key } = {}, signal) {
			if (!providers.has(provider)) throw new Error("请选择搜索服务。");
			if (!permitted(provider)) throw new Error(restricted);
			const typed = typeof key === "string" && key.trim() ? key.trim() : undefined;
			const started = Date.now();
			const results = await webSearch({
				provider,
				key: typed ?? keyOf(await load(), provider),
				query: "Flower",
				count: 5,
				fetch,
				signal,
			});
			return { count: results.length, ms: Date.now() - started };
		},
	};
}
