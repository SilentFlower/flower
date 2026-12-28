import { createAssistantMessageEventStream, isContextOverflow } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { classify, errorCode, failureText, networkCode, retryAfter, retryPolicy, waitFor } from "./model-failure.mjs";
import { parseEffortLevels } from "./model-library.mjs";
import { normalizeBaseUrl, parseModelApi, parseModelId, sdkBaseUrl } from "./model-settings.mjs";
import { createSearchRecorder, withSearch } from "./native-search.mjs";

// 首个实质内容事件之前的占位事件：先缓存，确认本次尝试已开始输出后再转发，失败时可无痕重试。
const bufferable = new Set(["start", "text_start", "thinking_start", "toolcall_start"]);
// 各接口的 pi 实现。Anthropic 与 Gemini 的 SDK 较大，首次用到时才加载，不拖慢启动。
const adapters = {
	"openai-completions": () => import("@earendil-works/pi-ai/api/openai-completions"),
	"openai-responses": () => import("@earendil-works/pi-ai/api/openai-responses"),
	"anthropic-messages": () => import("@earendil-works/pi-ai/api/anthropic-messages"),
	"google-generative-ai": () => import("@earendil-works/pi-ai/api/google-generative-ai"),
};
// Anthropic 与 Gemini 的密钥头；官方地址只认这一种，遇到无效的 Bearer 会按其他凭据处理而拒绝。
const keyHeaders = { "anthropic-messages": "x-api-key", "google-generative-ai": "x-goog-api-key" };
const officialHosts = {
	"anthropic-messages": "api.anthropic.com",
	"google-generative-ai": "generativelanguage.googleapis.com",
};

/** 按接口写入鉴权头，先清掉 SDK 自带的各种鉴权头，无 Key 时不带任何鉴权。
 * @param {Headers} headers 待发送的请求头
 * @param {object} settings 服务设置
 * @returns {void}
 */
function authorize(headers, settings) {
	for (const name of ["authorization", "x-api-key", "x-goog-api-key"]) headers.delete(name);
	if (!settings.apiKey) return;
	const api = parseModelApi(settings.api);
	const name = keyHeaders[api];
	if (name) headers.set(name, settings.apiKey);
	// 国内服务商的 Anthropic 兼容地址多按 Bearer（ANTHROPIC_AUTH_TOKEN）鉴权，非官方地址两种都带。
	if (!name || new URL(settings.baseUrl).hostname !== officialHosts[api]) {
		headers.set("authorization", `Bearer ${settings.apiKey}`);
	}
}

/** 本次对话请求唯一允许的地址：只核对路径与接口自带的查询串，不放行其他地址。
 * @param {object} settings 服务设置
 * @returns {(url: URL) => boolean} 地址检查
 */
function requestTarget(settings) {
	const api = parseModelApi(settings.api);
	const base = sdkBaseUrl(api, settings.baseUrl);
	const [path, searches] = {
		"openai-completions": ["/chat/completions", [""]],
		"openai-responses": ["/responses", [""]],
		// pi 经 Anthropic 的 beta 接口发送，带 ?beta=true。
		"anthropic-messages": ["/v1/messages", ["", "?beta=true"]],
		"google-generative-ai": [`/models/${settings.modelId}:streamGenerateContent`, ["?alt=sse"]],
	}[api];
	const expected = new URL(`${base}${path}`);
	return (url) => url.origin === expected.origin && url.pathname === expected.pathname && searches.includes(url.search);
}

/** 从 Host 已配置的服务读取模型名，认证信息和原始响应留在 Host。
 * 连接失败、限流与服务暂不可用时按自动重试策略重试，每次尝试限时 8 秒。
 * @param settings 当前服务设置
 * @param fetcher HTTP 调用，测试时可替换
 * @param effortCatalog 可选容器，仅接收服务明确声明的档位
 * @param options 可选的运行日志回调 log，以及仅供测试缩短等待的 policy
 * @returns 经校验和去重的模型名
 */
export async function listAvailableModels(
	settings,
	fetcher = fetch,
	effortCatalog,
	{ log, policy = retryPolicy } = {},
) {
	if (!settings) throw new Error("请先配置模型服务。");
	if (settings.keyUnavailable) throw new Error("请在模型设置中重新输入或清除已保存的 API Key。");
	const api = parseModelApi(settings.api);
	const base = sdkBaseUrl(api, normalizeBaseUrl(settings.baseUrl));
	// Anthropic 与 Gemini 一页最多 1000 个，只读第一页。
	const endpoint =
		{
			"anthropic-messages": `${base}/v1/models?limit=1000`,
			"google-generative-ai": `${base}/models?pageSize=1000`,
		}[api] ?? `${base}/models`;
	const headers = new Headers(api === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {});
	authorize(headers, settings);
	const host = new URL(endpoint).host;
	let response;
	let signal;
	for (let attempt = 0; ; attempt++) {
		const probe = {};
		const started = Date.now();
		signal = AbortSignal.timeout(8000);
		try {
			response = await fetcher(endpoint, {
				headers,
				redirect: "error",
				credentials: "omit",
				signal,
			});
			probe.status = response.status;
			probe.retryAfterMs = retryAfter(response.headers);
		} catch (error) {
			response = undefined;
			probe.network = networkCode(error);
		}
		if (response?.ok && response.body) break;
		const verdict = classify(probe);
		const delayMs = waitFor(verdict, attempt, policy, probe.retryAfterMs);
		const entry = { purpose: "models", host, attempt: attempt + 1, kind: verdict.kind, status: probe.status };
		if (delayMs === undefined) {
			log?.({
				category: "model-failed",
				...entry,
				retries: attempt,
				code: probe.network,
				durationMs: Date.now() - started,
			});
			break;
		}
		void response?.body?.cancel().catch(() => {});
		log?.({ category: "model-retry", ...entry, delayMs, code: probe.network, durationMs: Date.now() - started });
		await sleep(delayMs);
	}
	if (!response) throw new Error("无法连接模型列表，可手动输入模型名。");
	if (!response.ok || !response.body) {
		void response.body?.cancel().catch(() => {});
		if ([401, 403].includes(response.status)) throw new Error("服务拒绝读取模型列表，请检查模型设置。");
		if ([404, 405, 501].includes(response.status)) throw new Error("服务未提供模型列表，可手动输入模型名。");
		throw new Error("暂时无法读取模型列表，可手动输入模型名。");
	}
	const reader = response.body.getReader();
	const chunks = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > 1_048_576) throw new Error();
			chunks.push(value);
		}
		const catalog = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
		// Gemini 以 models/<ID> 命名，只列能生成内容的模型；其他接口为 OpenAI 格式的 data[].id。
		const items =
			api === "google-generative-ai"
				? catalog?.models
						?.filter(
							(item) =>
								Array.isArray(item?.supportedGenerationMethods) && item.supportedGenerationMethods.includes("generateContent"),
						)
						.map((item) => ({ id: typeof item.name === "string" ? item.name.replace(/^models\//, "") : undefined }))
				: catalog?.data;
		if (!Array.isArray(items)) throw new Error();
		const ids = new Set();
		for (const item of items) {
			const id = parseModelId(item?.id);
			if (!id || id === settings.apiKey) continue;
			const allowed = parseEffortLevels(item.effort?.supported_levels);
			// 重复模型 ID 的元数据存在歧义，交回本机预设判断。
			if (ids.has(id)) effortCatalog?.delete(id);
			else if (allowed) effortCatalog?.set(id, allowed);
			ids.add(id);
		}
		if (ids.size > 1000) throw new Error();
		return [...ids];
	} catch {
		void reader.cancel().catch(() => {});
		throw new Error("模型列表无效、过大或读取超时，可手动输入模型名。");
	} finally {
		reader.releaseLock();
	}
}

/** 在 Host 内按服务商的接口（Chat Completions、Responses、Anthropic、Gemini）连接用户配置的模型。
 * 正文开始输出前遇到连接失败、未收到响应的超时、限流或服务暂不可用时自动重试；连续 120 秒没有收到数据判定超时。
 * 每次安排重试前调用 onRetry({ attempt, delayMs, reason, status? })：attempt 为即将进行的第几次重试，reason 为失败类别。
 * 最终失败的说明改写为分类文案，原文不离开本模块；上下文超长改写为运行时识别的标记。
 * 本次调用产出终态（完成、失败或取消）时调用一次 onUsage({ purpose, usage, outputMs })：usage 为 pi 按模型单价算好费用的用量，
 * outputMs 为本次尝试从首个实质内容到结束的用时，没有输出时为 0；被放弃并重试的尝试不计。
 * search 为真时对话请求（purpose 为 chat）带上服务商自带联网搜索的字段，用量回调另带 search（次数、搜索词与来源）；
 * 服务商以 400 拒绝时去掉字段重试一次，重试成功后调用 onSearchRejected；searchFallback 为假时不重试，调用 onSearchRejected 后以失败结束。
 * @param options 私有模型设置、运行上下文、取消信号、可替换的 HTTP 调用、用途（chat、summary、title，写入日志）、
 * 自带搜索开关 search、被拒时是否去掉字段重试 searchFallback 与被拒回调 onSearchRejected、重试通知 onRetry、用量回调 onUsage、
 * 运行日志回调 log，仅供测试缩短等待的 policy，以及受信扩展用的 admit（第一次尝试前调用一次，交来 { model, characters, signal }，
 * 返回拒绝说明时以普通失败结束）与 done（结束时调用一次，交来 { model, ok, error? }）
 * @returns 可转发给运行时的 pi 模型事件
 */
export function openModelStream({
	settings,
	model,
	reasoning,
	context,
	signal,
	maxTokens,
	fetcher = fetch,
	purpose = "chat",
	search = false,
	searchFallback = true,
	onSearchRejected,
	onRetry,
	onUsage,
	log,
	policy = retryPolicy,
	admit,
	done,
}) {
	const api = settings && parseModelApi(settings.api);
	if (
		!settings ||
		!model ||
		model.api !== api ||
		model.baseUrl !== sdkBaseUrl(api, settings.baseUrl) ||
		model.id !== settings.modelId
	) {
		throw new Error("请先配置模型。");
	}
	let imageCharacters = 0;
	const textLength = JSON.stringify(context ?? {}, (_key, part) => {
		if (part?.type !== "image" || typeof part.data !== "string") return part;
		imageCharacters += part.data.length;
		return { ...part, data: "" };
	}).length;
	if (
		!Array.isArray(context?.messages) ||
		context.messages.length > 500 ||
		textLength > 1_500_000 ||
		imageCharacters > 32 * 1024 * 1024
	) {
		log?.({ category: "model-stopped", purpose, outcome: "context-limit" });
		throw Object.assign(new Error("会话上下文超出模型请求限制。"), { code: "context-limit" });
	}
	const allowed = requestTarget(settings);
	const host = new URL(settings.baseUrl).host;
	// 标题、压缩摘要不带档位即关闭思考；Gemini 不能关闭思考的模型（如 gemini-2.5-pro）收到 thinkingBudget: 0 会拒绝，改用最低档。
	const levels =
		api === "google-generative-ai" && !reasoning && model.reasoning ? getSupportedThinkingLevels(model) : [];
	const effort = levels.length && !levels.includes("off") ? levels[0] : reasoning;
	const outgoing = createAssistantMessageEventStream();
	// 本次逻辑调用的结局：成功（done）或最终失败（error），结束时交给 done 一次（受信扩展的 model.finished）。
	let outcome;
	const publish = (event) => {
		if (event.type === "done") outcome = { ok: true };
		else if (event.type === "error") outcome = { ok: false, error: event.error?.errorMessage };
		outgoing.push(event);
	};
	// 本次尝试的自带搜索记录；每次重试重新开始。
	let recorder;
	// 先记账再转发终态，Main 在运行时提交终态、界面重读历史之前已有本轮用量。
	const report = (message, outputAt) => {
		if (!onUsage || !message?.usage) return;
		const searched = recorder?.result();
		try {
			onUsage({
				purpose,
				usage: message.usage,
				outputMs: outputAt ? Date.now() - outputAt : 0,
				...(searched && { search: searched }),
			});
		} catch {
			log?.({ category: "usage-failed", purpose });
		}
	};
	const attemptOnce = (streamSimple, probe, idle, attemptSignal, searching) =>
		streamSimple(model, context, {
			// 自带搜索：发送前加字段，搜索块由 pi 跳过，这里旁路记下搜索词与来源。扩展改写放在最后，看到的就是要发出的内容。
			...((searching || settings.request) && {
				onPayload: (payload) => {
					const catalog = settings.models?.find(({ id }) => id === model.id)?.catalog;
					const body = searching ? withSearch(api, settings.baseUrl, payload, catalog) : payload;
					try {
						return rewriteBody(settings, body, { model: model.id, purpose, search: searching });
					} catch (error) {
						probe.rewrite = error.message;
						throw error;
					}
				},
			}),
			...(searching && { onProviderStreamEvent: (event) => recorder?.event(event) }),
			// pi 要求构造客户端时给出非空值。无 Key 时显式省略线上授权头，fetch 包装里再统一清理。
			apiKey: settings.apiKey ?? "unused",
			headers: settings.apiKey || !api.startsWith("openai") ? undefined : { authorization: null },
			signal: attemptSignal,
			reasoning: effort,
			maxTokens: Number.isSafeInteger(maxTokens) && maxTokens > 0 ? Math.min(maxTokens, model.maxTokens) : undefined,
			fetch: async (input, options) => {
				const url = new URL(input instanceof Request ? input.url : input);
				if (!allowed(url)) throw new Error("已拒绝不匹配的模型请求地址。");
				const headers = new Headers(options?.headers ?? (input instanceof Request ? input.headers : undefined));
				authorize(headers, settings);
				idle.touch();
				let response;
				try {
					// 经 Electron 网络栈时不带上、也不写入默认会话的 Cookie；Node fetch 忽略该项。
					response = await fetcher(input, { ...options, headers, redirect: "error", credentials: "omit" });
				} catch (error) {
					if (!options?.signal?.aborted) probe.network = networkCode(error);
					throw error;
				}
				probe.status = response.status;
				probe.retryAfterMs = retryAfter(response.headers);
				idle.touch();
				return response.body ? new Response(tracked(response.body, idle, probe), response) : response;
			},
		});
	void (async () => {
		// 企业裁决（model.request）：每次逻辑调用只问一次，放在尝试循环之前，自动重试与搜索降级都不再问。
		// 返回拒绝说明时按普通失败结束这次调用。
		const refused = await admit?.({ model: model.id, characters: textLength, signal });
		if (refused) {
			log?.({ category: "model-stopped", purpose, host, outcome: "refused" });
			publish({ type: "error", reason: "error", error: failedMessage(model, refused) });
			return;
		}
		const { streamSimple } = await adapters[api]();
		// 服务商拒绝搜索字段后，本次请求余下的尝试都不再带；去掉后成功才通知调用方。
		let stripped = false;
		let rejected = false;
		for (let attempt = 0; ; attempt++) {
			const searching = search && purpose === "chat" && !stripped;
			recorder = searching ? createSearchRecorder() : undefined;
			const probe = {};
			const started = Date.now();
			const attemptAbort = new AbortController();
			const idle = idleWatch(attemptAbort, policy.idleMs);
			const attemptSignal = signal ? AbortSignal.any([signal, attemptAbort.signal]) : attemptAbort.signal;
			let failure;
			let published = false;
			let outputAt;
			// 输出中途最长的停顿：用来分清「吐字卡顿」是模型服务断续还是本机处理慢。
			let eventAt;
			let stallMs = 0;
			let pending = [];
			try {
				for await (const event of attemptOnce(streamSimple, probe, idle, attemptSignal, searching)) {
					if (event.type === "error") {
						failure = event;
						break;
					}
					if (!published && bufferable.has(event.type)) {
						pending.push(event);
						continue;
					}
					// 首个实质内容事件（任何 delta、end、done）到达后本请求不再自动重试，避免重复输出与重复执行工具。
					for (const item of pending) publish(item);
					pending = [];
					published = true;
					const now = Date.now();
					outputAt ??= now;
					stallMs = Math.max(stallMs, now - (eventAt ?? now));
					eventAt = now;
					if (event.type === "done") report(event.message, outputAt);
					publish(event);
					if (event.type === "done" && rejected) {
						rejected = false;
						onSearchRejected?.();
					}
					if (event.type === "done") {
						log?.({
							category: "model-attempt",
							purpose,
							host,
							attempt: attempt + 1,
							status: probe.status,
							durationMs: Date.now() - started,
							firstMs: outputAt - started,
							stallMs,
							outcome: "ok",
							stop: event.reason,
							retries: attempt,
						});
						return;
					}
				}
			} finally {
				idle.stop();
			}
			if (!failure) return;
			const entry = { purpose, host, attempt: attempt + 1, status: probe.status, durationMs: Date.now() - started };
			if (signal?.aborted) {
				log?.({ category: "model-stopped", ...entry, outcome: "aborted", retries: attempt });
				report(failure.error, outputAt);
				publish(failure);
				return;
			}
			const message = failure.error.errorMessage ?? "";
			// 扩展改写出错：请求没有发出，重试也一样。排在上下文超长之前判断：扩展的报错里可能正好有那类字样。
			if (probe.rewrite !== undefined) {
				log?.({ category: "model-failed", ...entry, kind: "rewrite", retries: attempt, message: probe.rewrite });
				publish(rewrite(failure, failureText("rewrite")));
				return;
			}
			const code = probe.network ?? probe.streamError ?? errorCode(message);
			if (!idle.fired && isContextOverflow(failure.error)) {
				log?.({ category: "model-failed", ...entry, kind: "overflow", retries: attempt, code });
				report(failure.error, outputAt);
				publish(rewrite(failure, "exceeds the context window"));
				return;
			}
			// 服务商不认搜索字段时以 400 拒绝：去掉字段立即重试一次，不计入重试次数。
			// 代搜与检测只要搜索结果，不回退：通知调用方后按普通失败结束，不白发一次不带搜索的请求。
			if (searching && !published && probe.status === 400) {
				log?.({ category: "web-search-rejected", ...entry });
				if (searchFallback) {
					stripped = true;
					rejected = true;
					attempt--;
					continue;
				}
				onSearchRejected?.();
			}
			const verdict = classify(probe, message, idle.fired);
			const delayMs = published ? undefined : waitFor(verdict, attempt, policy, probe.retryAfterMs);
			if (delayMs === undefined) {
				log?.({ category: "model-failed", ...entry, kind: verdict.kind, retries: attempt, code });
				report(failure.error, outputAt);
				publish(rewrite(failure, failureText(verdict.kind, verdict.status)));
				return;
			}
			log?.({ category: "model-retry", ...entry, kind: verdict.kind, delayMs, code });
			onRetry?.({
				attempt: attempt + 1,
				delayMs,
				reason: verdict.kind,
				...(verdict.status && { status: verdict.status }),
			});
			// 等待期间用户停止即结束本请求，不再发起新的尝试。
			if (!(await sleep(delayMs, signal))) {
				log?.({ category: "model-stopped", ...entry, outcome: "aborted", retries: attempt });
				publish({
					type: "error",
					reason: "aborted",
					error: { ...failure.error, stopReason: "aborted", errorMessage: "Request was aborted" },
				});
				return;
			}
		}
	})()
		.catch((error) => {
			log?.({ category: "model-failed", purpose, host, kind: "unknown", message: String(error?.message ?? error) });
			publish({ type: "error", reason: "error", error: failedMessage(model, failureText("unknown")) });
		})
		.finally(() => {
			outgoing.end();
			try {
				done?.({ model: model.id, ...(outcome ?? { ok: false }) });
			} catch {
				// 结束事件出错不影响模型调用。
			}
		});
	return outgoing;
}

/** 把失败事件改写为给定说明，保留已输出的内容。
 * @param failure pi 的错误事件
 * @param errorMessage 新的说明
 * @returns 以 error 结束的新事件
 */
function rewrite(failure, errorMessage) {
	return { type: "error", reason: "error", error: { ...failure.error, stopReason: "error", errorMessage } };
}

/**
 * 让提供托管服务的受信扩展在发送前改写请求体（规格里的 request），只用于发往它自己那个服务的请求。
 * 不许改 model 与 stream：计费、推理档位与流的解析都按原来的走。
 * @param {object} settings 服务，request 为扩展给的函数
 * @param {object} body 即将发出的请求体
 * @param {{model: string, purpose: string, search: boolean}} info 模型、用途与这次要不要自带搜索
 * @returns {object} 要发出的请求体；扩展没有返回时用原来的（它可以直接改传入的对象）
 */
function rewriteBody(settings, body, info) {
	if (!settings.request) return body;
	const { model, stream } = body;
	let returned;
	try {
		returned = settings.request(body, Object.freeze(info));
	} catch (error) {
		// 报错原文会进运行日志，而它可能抄着对话内容（JSON.parse 会把解析不了的文字写进报错），只留错误类型。
		throw new Error(`扩展抛出 ${/^\w{1,40}$/.test(error?.name) ? error.name : "错误"}`);
	}
	// 写成 async 的：拒收之外还要接住它自己的失败，否则成了主进程的未处理拒绝。
	if (typeof returned?.then === "function") Promise.resolve(returned).catch(() => {});
	// 只有没返回才算原地改；null 多半是扩展自己转换失败，按原样发出去会绕过它要做的改写。
	const next = returned === undefined ? body : returned;
	if (!next || typeof next !== "object" || Array.isArray(next) || typeof next.then === "function")
		throw new Error("要同步返回请求体对象");
	if (next.model !== model || next.stream !== stream) throw new Error("不能改 model 与 stream");
	return next;
}

/** 构造没有任何输出的失败消息，用于意外异常时仍给出终态。
 * @param model 当前模型
 * @param errorMessage 失败说明
 * @returns pi 助手消息
 */
function failedMessage(model, errorMessage) {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: Date.now(),
	};
}

/** 空闲计时：每次收到数据时重置，到期中止本次尝试。
 * @param controller 本次尝试的中止控制器
 * @param ms 允许的最长静默时间
 * @returns touch 重置、stop 停止，fired 表示是否已到期
 */
function idleWatch(controller, ms) {
	let timer;
	const watch = {
		fired: false,
		touch() {
			clearTimeout(timer);
			timer = setTimeout(() => {
				watch.fired = true;
				controller.abort();
			}, ms);
		},
		stop() {
			clearTimeout(timer);
		},
	};
	return watch;
}

/** 包装响应体：每个分片重置空闲计时，读取失败记入探针后原样抛出。
 * 服务端的心跳注释与空增量也算收到数据，持续输出的长回复不会被判定超时。
 * @param body 原始响应体
 * @param idle 空闲计时
 * @param probe 本次尝试的探针
 * @returns 新的响应体
 */
function tracked(body, idle, probe) {
	const reader = body.getReader();
	return new ReadableStream({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				idle.touch();
				if (done) controller.close();
				else controller.enqueue(value);
			} catch (error) {
				probe.streamError = networkCode(error);
				controller.error(error);
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
}

/** 可被中止的等待。
 * @param ms 等待毫秒数
 * @param signal 可选的中止信号
 * @returns 等满时为 true，被中止时为 false
 */
function sleep(ms, signal) {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const done = (completed) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", aborted);
			resolve(completed);
		};
		const aborted = () => done(false);
		const timer = setTimeout(() => done(true), ms);
		signal?.addEventListener("abort", aborted, { once: true });
	});
}
