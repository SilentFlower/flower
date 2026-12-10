import { createAssistantMessageEventStream, isContextOverflow } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { classify, errorCode, failureText, networkCode, retryAfter, retryPolicy, waitFor } from "./model-failure.mjs";
import { parseEffortLevels } from "./model-library.mjs";
import { normalizeBaseUrl, parseModelId } from "./model-settings.mjs";

// 首个实质内容事件之前的占位事件：先缓存，确认本次尝试已开始输出后再转发，失败时可无痕重试。
const bufferable = new Set(["start", "text_start", "thinking_start", "toolcall_start"]);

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
	const endpoint = `${normalizeBaseUrl(settings.baseUrl)}/models`;
	const host = new URL(endpoint).host;
	let response;
	let signal;
	for (let attempt = 0; ; attempt++) {
		const probe = {};
		const started = Date.now();
		signal = AbortSignal.timeout(8000);
		try {
			response = await fetcher(endpoint, {
				headers: settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {},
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
		if (!Array.isArray(catalog?.data)) throw new Error();
		const ids = new Set();
		for (const item of catalog.data) {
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

/** 在 Host 内连接用户配置的 OpenAI 兼容模型。
 * 正文开始输出前遇到连接失败、未收到响应的超时、限流或服务暂不可用时自动重试；连续 120 秒没有收到数据判定超时。
 * 每次安排重试前调用 onRetry({ attempt, delayMs, reason, status? })：attempt 为即将进行的第几次重试，reason 为失败类别。
 * 最终失败的说明改写为分类文案，原文不离开本模块；上下文超长改写为运行时识别的标记。
 * 本次调用产出终态（完成、失败或取消）时调用一次 onUsage({ purpose, usage, outputMs })：usage 为 pi 按模型单价算好费用的用量，
 * outputMs 为本次尝试从首个实质内容到结束的用时，没有输出时为 0；被放弃并重试的尝试不计。
 * @param options 私有模型设置、运行上下文、取消信号、可替换的 HTTP 调用、用途（chat、summary、title，写入日志）、
 * 重试通知 onRetry、用量回调 onUsage、运行日志回调 log，以及仅供测试缩短等待的 policy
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
	onRetry,
	onUsage,
	log,
	policy = retryPolicy,
}) {
	if (!settings || !model || model.baseUrl !== settings.baseUrl || model.id !== settings.modelId) {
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
		throw Object.assign(new Error("会话上下文超出模型请求限制。"), { code: "context-limit" });
	}
	const endpoint = new URL(`${settings.baseUrl}/chat/completions`).href;
	const host = new URL(endpoint).host;
	const outgoing = createAssistantMessageEventStream();
	// 先记账再转发终态，Main 在运行时提交终态、界面重读历史之前已有本轮用量。
	const report = (message, outputAt) => {
		if (!onUsage || !message?.usage) return;
		try {
			onUsage({ purpose, usage: message.usage, outputMs: outputAt ? Date.now() - outputAt : 0 });
		} catch {
			log?.({ category: "usage-failed", purpose });
		}
	};
	const attemptOnce = (probe, idle, attemptSignal) =>
		streamSimple(model, context, {
			// pi 要求构造客户端时给出非空值。无 Key 时显式省略线上授权头。
			apiKey: settings.apiKey ?? "unused",
			headers: settings.apiKey ? undefined : { authorization: null },
			signal: attemptSignal,
			reasoning,
			maxTokens: Number.isSafeInteger(maxTokens) && maxTokens > 0 ? Math.min(maxTokens, model.maxTokens) : undefined,
			fetch: async (input, options) => {
				const url = new URL(input instanceof Request ? input.url : input);
				if (url.href !== endpoint) throw new Error("已拒绝不匹配的模型请求地址。");
				const headers = new Headers(options?.headers);
				if (settings.apiKey) headers.set("authorization", `Bearer ${settings.apiKey}`);
				else headers.delete("authorization");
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
		for (let attempt = 0; ; attempt++) {
			const probe = {};
			const started = Date.now();
			const attemptAbort = new AbortController();
			const idle = idleWatch(attemptAbort, policy.idleMs);
			const attemptSignal = signal ? AbortSignal.any([signal, attemptAbort.signal]) : attemptAbort.signal;
			let failure;
			let published = false;
			let outputAt;
			let pending = [];
			try {
				for await (const event of attemptOnce(probe, idle, attemptSignal)) {
					if (event.type === "error") {
						failure = event;
						break;
					}
					if (!published && bufferable.has(event.type)) {
						pending.push(event);
						continue;
					}
					// 首个实质内容事件（任何 delta、end、done）到达后本请求不再自动重试，避免重复输出与重复执行工具。
					for (const item of pending) outgoing.push(item);
					pending = [];
					published = true;
					outputAt ??= Date.now();
					if (event.type === "done") report(event.message, outputAt);
					outgoing.push(event);
					if (event.type === "done") {
						log?.({
							category: "model-attempt",
							purpose,
							host,
							attempt: attempt + 1,
							status: probe.status,
							durationMs: Date.now() - started,
							outcome: "ok",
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
				report(failure.error, outputAt);
				outgoing.push(failure);
				return;
			}
			const message = failure.error.errorMessage ?? "";
			const code = probe.network ?? probe.streamError ?? errorCode(message);
			if (!idle.fired && isContextOverflow(failure.error)) {
				log?.({ category: "model-failed", ...entry, kind: "overflow", retries: attempt, code });
				report(failure.error, outputAt);
				outgoing.push(rewrite(failure, "exceeds the context window"));
				return;
			}
			const verdict = classify(probe, message, idle.fired);
			const delayMs = published ? undefined : waitFor(verdict, attempt, policy, probe.retryAfterMs);
			if (delayMs === undefined) {
				log?.({ category: "model-failed", ...entry, kind: verdict.kind, retries: attempt, code });
				report(failure.error, outputAt);
				outgoing.push(rewrite(failure, failureText(verdict.kind, verdict.status)));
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
				outgoing.push({
					type: "error",
					reason: "aborted",
					error: { ...failure.error, stopReason: "aborted", errorMessage: "Request was aborted" },
				});
				return;
			}
		}
	})()
		.catch(() => {
			outgoing.push({ type: "error", reason: "error", error: failedMessage(model, failureText("unknown")) });
		})
		.finally(() => outgoing.end());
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
