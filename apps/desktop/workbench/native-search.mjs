// 服务商自带的联网搜索：按接口往对话请求里加搜索字段，并从服务商事件中记下搜索次数、搜索词与来源。
// pi 只把搜索后的正文交给运行时，服务端搜索块被跳过，这里旁路读取同一批已解析事件，不改动交给 pi 的数据。

/**
 * 服务条目的 webSearch：auto（缺省）与 on 都是开启，off 为关闭。
 * 开启时不判断服务商是否支持：联网方式为「模型自带搜索」时对话请求总带上搜索字段，服务商以 400 拒绝的由 gateway 去掉字段重试。
 */
export const webSearchModes = Object.freeze(["auto", "on", "off"]);
const queryLimit = 10;
const sourceLimit = 20;
// DeepSeek 的搜索工具与函数工具并存时，模型常以为自己只有函数工具；实测写明已开启后才稳定去搜。
const searchHint = "本轮已开启服务商自带的联网搜索：需要最新信息时直接用它搜索，不要说没有搜索工具。";

/**
 * 在首条系统消息末尾接上已开启搜索的提示；没有系统消息时在最前面插入一条。
 * @param {object[]} [messages] pi 组好的 Chat Completions 消息
 * @returns {object[]} 新的消息数组
 */
function withSearchHint(messages = []) {
	const [first, ...rest] = messages;
	if ((first?.role === "system" || first?.role === "developer") && typeof first.content === "string")
		return [{ ...first, content: `${first.content}\n\n${searchHint}` }, ...rest];
	return [{ role: "system", content: searchHint }, ...messages];
}

/**
 * 服务是否开启自带联网搜索：没有在服务商设置中关闭就算开启。
 * @param {{webSearch?: string}} [service] 服务
 * @returns {boolean} 是否开启
 */
export function nativeSearch(service) {
	return Boolean(service) && service.webSearch !== "off";
}

/**
 * 模型能否用自带联网搜索：只有托管服务的扩展会声明某个模型不支持（条目的 webSearch 为 false），其余都当作能，由服务商答复。
 * @param {{modelId?: string, models?: {id: string, webSearch?: boolean}[]}} [service] 服务
 * @param {string} [modelId] 模型，缺省为服务当前的模型
 * @returns {boolean} 没有声明不支持时为真
 */
export function modelSearchable(service, modelId = service?.modelId) {
	return service?.models?.find(({ id }) => id === modelId)?.webSearch !== false;
}

/**
 * 是否为经 Chat Completions 接入的 DeepSeek 模型：看模型名或条目声明的 catalog；智谱地址优先按智谱处理。
 * @param {string} [api] 接口，缺省为 Chat Completions
 * @param {string} baseUrl 服务地址
 * @param {(string | undefined)[]} ids 模型名与目录模型 ID
 * @returns {boolean} 是否为 DeepSeek
 */
function deepseekChat(api, baseUrl, ids) {
	return (
		(api ?? "openai-completions") === "openai-completions" &&
		URL.parse(baseUrl)?.host !== "open.bigmodel.cn" &&
		ids.some((id) => /deepseek/i.test(id ?? ""))
	);
}

/**
 * 自带搜索是否改由 Flower 的 web_search 工具发起、另发一次只搜索的请求，而不是夹在对话请求里。
 * DeepSeek 的搜索工具与函数工具放在同一请求时，模型说完「我去查」后搜索可能没有执行，响应却以 stop 正常结束，
 * 运行循环分辨不出来，这一轮就停在半路；单独发起时没搜成是一次失败的工具调用，模型会接着处理。
 * @param {{api?: string, baseUrl?: string, modelId?: string, models?: {id: string, catalog?: string}[]}} [service] 服务
 * @returns {boolean} 是否由工具发起
 */
export function searchByTool(service) {
	if (!service) return false;
	const catalog = service.models?.find(({ id }) => id === service.modelId)?.catalog;
	return deepseekChat(service.api, service.baseUrl, [service.modelId, catalog]);
}

/**
 * 按接口往请求体加入搜索字段，返回新的请求体。
 * Chat Completions 下智谱按地址识别；DeepSeek 按模型名识别，经网关接入的也算，追加它自己的搜索工具并在系统提示里写明已开启。
 * 企业网关可以给模型另起名字（如 gw-flash），名字里看不出来时按条目声明的 catalog（等同于目录里的哪个模型）识别。
 * @param {string} api 接口
 * @param {string} baseUrl 服务地址
 * @param {object} payload pi 组好的请求体
 * @param {string} [catalog] 模型条目声明的目录模型 ID
 * @returns {object} 带搜索字段的请求体
 */
export function withSearch(api, baseUrl, payload, catalog) {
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
	// DeepSeek Chat 忽略 web_search_options，与搜索工具同时出现还会 400；new-api 原样转发这个工具。
	if (deepseekChat(api, baseUrl, [payload.model, catalog]))
		return {
			...payload,
			messages: withSearchHint(payload.messages),
			tools: [...(payload.tools ?? []), { type: "deepseek_web_search" }],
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
			const delta = data.choices?.[0]?.delta;
			for (const note of delta?.annotations ?? [])
				if (note?.type === "url_citation") addSource(note.url_citation?.url, note.url_citation?.title);
			for (const item of Array.isArray(data.web_search) ? data.web_search : []) addSource(item?.link, item?.title);
			// DeepSeek 在最后一块给出全部步骤；读网页（open_page）不算搜索，引用会出现在 annotations 里。
			for (const step of Array.isArray(delta?.server_tool_calls) ? delta.server_tool_calls : [])
				for (const call of Array.isArray(step?.calls) ? step.calls : []) {
					// 响应结束时还没有结果的调用标为 failed：没有真的搜到，不能记成搜索过。
					if (call?.action?.type !== "search" || call.status === "failed") continue;
					calls++;
					for (const query of Array.isArray(call.action.queries) ? call.action.queries : []) addQuery(query);
					for (const item of Array.isArray(call.sources) ? call.sources : []) addSource(item?.url, item?.title);
				}
			const used = data.usage?.server_tool_use?.tool_search;
			if (Number.isSafeInteger(used)) count = Math.max(count, used);
		},
		result() {
			// 服务商报告的次数优先；没报告时按看到的搜索调用或搜索词计，只看到来源时至少一次。
			const total = Math.max(count, calls, queries.length, sources.length ? 1 : 0);
			return total ? { count: total, queries: [...queries], sources: [...sources] } : undefined;
		},
	};
}
