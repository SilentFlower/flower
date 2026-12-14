// 服务商自带的联网搜索：按接口往对话请求里加搜索字段，并从服务商事件中记下搜索次数、搜索词与来源。
// pi 只把搜索后的正文交给运行时，服务端搜索块被跳过，这里旁路读取同一批已解析事件，不改动交给 pi 的数据。
import { parseModelApi } from "./model-settings.mjs";

/** 服务条目的 webSearch：auto 按官方地址判断，on、off 为用户指定。 */
export const webSearchModes = Object.freeze(["auto", "on", "off"]);

// auto 时开启的官方地址：这些服务商在对应接口上确认支持自带搜索。网关等其他地址需要用户检测后手动开启。
const officialHosts = [
	["anthropic-messages", (url) => url.host === "api.anthropic.com"],
	["anthropic-messages", (url) => url.host === "api.deepseek.com" && /^\/anthropic(?:\/|$)/.test(url.pathname)],
	["openai-responses", (url) => url.host === "api.openai.com"],
	["google-generative-ai", (url) => url.host === "generativelanguage.googleapis.com"],
	["openai-completions", (url) => url.host === "open.bigmodel.cn"],
];
const queryLimit = 10;
const sourceLimit = 20;

/**
 * 服务的 webSearch 为 auto 时是否为确认支持自带搜索的官方地址。
 * @param {{api?: string, baseUrl?: string}} service 服务
 * @returns {boolean} 是否为官方地址
 */
export function officialSearch(service) {
	const url = URL.parse(service?.baseUrl ?? "");
	const api = parseModelApi(service?.api);
	return Boolean(url) && officialHosts.some(([kind, test]) => kind === api && test(url));
}

/**
 * 服务是否开启自带联网搜索。
 * @param {{api?: string, baseUrl?: string, webSearch?: string}} [service] 服务
 * @returns {boolean} 是否开启
 */
export function nativeSearch(service) {
	if (!service) return false;
	if (service.webSearch === "on") return true;
	if (service.webSearch === "off") return false;
	return officialSearch(service);
}

/**
 * 按接口往请求体加入搜索字段，返回新的请求体。
 * @param {string} api 接口
 * @param {string} baseUrl 服务地址
 * @param {object} payload pi 组好的请求体
 * @returns {object} 带搜索字段的请求体
 */
export function withSearch(api, baseUrl, payload) {
	if (api === "anthropic-messages")
		// 每轮最多搜 5 次：服务端多轮搜索触发 pause_turn 时，pi 会当作正常结束，回复停在半截。
		return {
			...payload,
			tools: [...(payload.tools ?? []), { type: "web_search_20250305", name: "web_search", max_uses: 5 }],
		};
	if (api === "openai-responses") return { ...payload, tools: [...(payload.tools ?? []), { type: "web_search" }] };
	if (api === "google-generative-ai")
		return { ...payload, config: { ...payload.config, tools: [...(payload.config?.tools ?? []), { googleSearch: {} }] } };
	if (URL.parse(baseUrl)?.host === "open.bigmodel.cn")
		return {
			...payload,
			tools: [...(payload.tools ?? []), { type: "web_search", web_search: { enable: true, search_engine: "search_std" } }],
		};
	// 其他 Chat Completions 服务用 OpenAI 的标准字段；new-api 等网关据此转成各家的搜索。
	return { ...payload, web_search_options: {} };
}

/**
 * 从服务商事件中记下本次请求的搜索。各接口的事件形状不同，按字段识别，不认识的事件忽略。
 * @returns {{event: (data: unknown) => void, result: () => ({count: number, queries: string[], sources: {title: string, url: string}[]} | undefined)}} 记录器
 */
export function createSearchRecorder() {
	const queries = [];
	const sources = [];
	const inputs = new Map();
	let count = 0;
	let calls = 0;

	const addQuery = (value) => {
		const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 200) : "";
		if (text && !queries.includes(text) && queries.length < queryLimit) queries.push(text);
	};
	const addSource = (url, title) => {
		if (typeof url !== "string" || !/^https?:\/\//i.test(url) || url.length > 2048) return;
		if (sources.some((item) => item.url === url) || sources.length >= sourceLimit) return;
		sources.push({ url, title: typeof title === "string" && title.trim() ? title.trim().slice(0, 200) : url });
	};

	function anthropic(event) {
		const block = event.content_block;
		if (event.type === "content_block_start" && block?.type === "server_tool_use" && block.name === "web_search") {
			calls++;
			inputs.set(event.index, "");
			addQuery(block.input?.query);
		} else if (
			event.type === "content_block_delta" &&
			event.delta?.type === "input_json_delta" &&
			inputs.has(event.index)
		) {
			inputs.set(event.index, inputs.get(event.index) + (event.delta.partial_json ?? ""));
		} else if (event.type === "content_block_stop" && inputs.has(event.index)) {
			try {
				addQuery(JSON.parse(inputs.get(event.index) || "{}").query);
			} catch {
				// 不完整的搜索参数不记搜索词。
			}
			inputs.delete(event.index);
		} else if (event.type === "content_block_start" && block?.type === "web_search_tool_result") {
			for (const item of Array.isArray(block.content) ? block.content : []) addSource(item?.url, item?.title);
		} else if (event.type === "content_block_delta" && event.delta?.type === "citations_delta") {
			addSource(event.delta.citation?.url, event.delta.citation?.title);
		} else if (event.type === "message_delta" || event.type === "message_start") {
			const used = (event.usage ?? event.message?.usage)?.server_tool_use?.web_search_requests;
			if (Number.isSafeInteger(used)) count = Math.max(count, used);
		}
	}

	return {
		event(data) {
			if (!data || typeof data !== "object") return;
			if (typeof data.type === "string" && data.type.startsWith("response.")) {
				if (data.type === "response.output_item.done" && data.item?.type === "web_search_call") {
					calls++;
					addQuery(data.item.action?.query);
					for (const query of data.item.action?.queries ?? []) addQuery(query);
				} else if (data.type === "response.output_text.annotation.added" && data.annotation?.type === "url_citation")
					addSource(data.annotation.url, data.annotation.title);
				return;
			}
			if (typeof data.type === "string") {
				anthropic(data);
				return;
			}
			const grounding = data.candidates?.[0]?.groundingMetadata;
			if (grounding) {
				for (const query of grounding.webSearchQueries ?? []) addQuery(query);
				for (const chunk of grounding.groundingChunks ?? []) addSource(chunk.web?.uri, chunk.web?.title);
			}
			// Chat Completions：OpenAI 的 url_citation 注解；智谱在 web_search 字段给出搜索结果。
			for (const note of data.choices?.[0]?.delta?.annotations ?? [])
				if (note?.type === "url_citation") addSource(note.url_citation?.url, note.url_citation?.title);
			for (const item of Array.isArray(data.web_search) ? data.web_search : []) addSource(item?.link, item?.title);
		},
		result() {
			// 服务商报告的次数优先；没报告时按看到的搜索调用或搜索词计，只看到来源时至少一次。
			const total = Math.max(count, calls, queries.length, sources.length ? 1 : 0);
			return total ? { count: total, queries: [...queries], sources: [...sources] } : undefined;
		},
	};
}
