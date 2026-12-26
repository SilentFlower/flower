// 模型请求失败的分类、可重试判定与用户可见文案。Main 的 gateway 与 worker 共用，均为纯函数。

/** 各类失败的说明；有 HTTP 状态码时由 failureText 在末尾追加。 */
const texts = {
	auth: "认证失败，请在模型设置中检查 API Key。",
	rate: "请求过于频繁，请稍后重试。",
	quota: "额度不足，请检查模型服务账户的余额或套餐。",
	unavailable: "模型服务暂不可用，请稍后重试。",
	network: "无法连接模型服务，请检查网络或代理设置。",
	timeout: "请求超时：模型服务连续 120 秒没有返回数据。",
	rejected: "模型服务拒绝了请求，请检查模型名与服务设置。",
	"output-limit": "输出上限超出模型服务允许的范围，请在模型设置里调小「输出上限」。",
	// 扩展的报错原文只进运行日志：放进这句话里，「prompt too long」之类会被运行时当成上下文超长去压缩重试。
	rewrite: "模型请求没有发出：企业扩展改写请求时出错，请联系管理员。",
	unknown: "模型请求未完成，请重试。",
};
// 服务以 408 明确回复超时，与本机空闲计时的文案区分。
const requestTimeoutText = "请求超时，请稍后重试。";
/** 企业扩展拒绝一次模型调用时的说明前缀（后接理由）；worker 把它原样交给对话，不改写成「模型请求未完成」。 */
export const policyDeniedText = "企业策略拒绝了这次模型调用：";
const prefixes = [...Object.values(texts), requestTimeoutText, policyDeniedText];

/** 自动重试的默认策略：最多 3 次，按约 1、2、4 秒退避；服务要求等待超过 60 秒时不再重试；连续 120 秒没有数据判定超时。 */
export const retryPolicy = Object.freeze({
	delays: [1000, 2000, 4000],
	jitter: 0.2,
	maxWaitMs: 60_000,
	idleMs: 120_000,
});

const retryableStatuses = new Set([500, 502, 503, 504, 529]);
const quotaPattern = /insufficient_quota|quota|billing|余额|欠费/i;
const overloadPattern = /overloaded|server_busy/i;
// 各接口的输出上限字段：max_tokens、max_completion_tokens、max_output_tokens 与 Gemini 的 maxOutputTokens。
const outputLimitPattern = /max_(?:completion_|output_)?tokens|maxOutputTokens/i;
// 2xx 之后响应体中断：Node fetch 为 terminated，pi 在缺少结束标记时报 Stream ended without finish_reason。
const interruptedPattern = /Stream ended without finish_reason|terminated|ECONNRESET|socket hang up|net::ERR_/i;
// 证书、TLS、代理认证与跳转被拒是确定性错误，重试也不会成功。
const deterministicNetwork = /^(net::)?ERR_(CERT_|SSL_|BAD_SSL|PROXY_AUTH|TOO_MANY_REDIRECTS)|^redirect$/;

/**
 * 生成失败说明。
 * @param {string} kind 失败类别，未知类别按 unknown 处理
 * @param {number} [status] HTTP 状态码，非 2xx 时追加在说明末尾
 * @returns {string} 用户可见的失败说明
 */
export function failureText(kind, status) {
	const text = kind === "timeout" && status === 408 ? requestTimeoutText : (texts[kind] ?? texts.unknown);
	return Number.isInteger(status) && (status < 200 || status >= 300) ? `${text}（HTTP ${status}）` : text;
}

/**
 * 判断一段文字是否由 failureText 生成，供 Host 与 worker 白名单放行。
 * @param {unknown} text 待判断的文字
 * @returns {boolean} 是分类失败说明时为 true
 */
export function isFailureText(text) {
	return typeof text === "string" && prefixes.some((prefix) => text.startsWith(prefix));
}

/**
 * 按一次尝试的探针与错误文本分类，并给出是否值得重试。是否已输出正文由调用方另行判断。
 * @param {{status?: number, network?: string, streamError?: string}} probe 本次尝试的状态码、连接错误与响应体读取错误
 * @param {string} [message] 模型库给出的错误原文，只用于识别额度不足、过载与流中断
 * @param {boolean} [idleFired] 是否因空闲超时而中止
 * @returns {{kind: string, retry: boolean, status?: number}} 类别、可否重试与可展示的状态码
 */
export function classify(probe, message = "", idleFired = false) {
	const { status } = probe;
	const verdict = (kind, retry) => ({ kind, retry, ...(status !== undefined && { status }) });
	// 未收到响应头就超时可视为连接问题；已开始应答后静默，多半是服务端卡住，不再重发。
	if (idleFired) return verdict("timeout", status === undefined);
	if (status !== undefined && (status < 200 || status >= 300)) {
		if (status === 402 || (status === 429 && quotaPattern.test(message))) return verdict("quota", false);
		if (status === 429) return verdict("rate", true);
		if (status >= 500) return verdict("unavailable", retryableStatuses.has(status));
		if (status === 401 || status === 403) return verdict("auth", false);
		if (status === 408) return verdict("timeout", false);
		// 输出上限按目录自动识别，经网关时实际上限可能更低，说明须指向可调的设置。
		if (status === 400 && outputLimitPattern.test(message)) return verdict("output-limit", false);
		return verdict("rejected", false);
	}
	if (status === undefined) {
		if (!probe.network) return verdict("unknown", false);
		return verdict("network", !deterministicNetwork.test(probe.network));
	}
	if (probe.streamError || interruptedPattern.test(message)) return verdict("network", true);
	if (overloadPattern.test(message)) return verdict("unavailable", true);
	if (quotaPattern.test(message)) return verdict("quota", false);
	return verdict("unknown", false);
}

/**
 * 计算下一次重试前的等待时间。
 * @param {{retry: boolean}} verdict classify 的结果
 * @param {number} attempt 已失败的尝试序号，从 0 起
 * @param {{delays: number[], jitter: number, maxWaitMs: number}} policy 重试策略
 * @param {number} [retryAfterMs] 服务要求的等待时间
 * @returns {number | undefined} 等待毫秒数；不应再重试时为 undefined
 */
export function waitFor(verdict, attempt, policy, retryAfterMs) {
	if (!verdict.retry || attempt >= policy.delays.length) return undefined;
	if (retryAfterMs !== undefined) return retryAfterMs > policy.maxWaitMs ? undefined : retryAfterMs;
	return Math.round(policy.delays[attempt] * (1 - policy.jitter + Math.random() * 2 * policy.jitter));
}

/**
 * 读取服务要求的等待时间：先取 retry-after-ms，再取 retry-after（秒数或 HTTP 日期）。
 * @param {Headers} headers 响应头
 * @returns {number | undefined} 等待毫秒数，缺省或无法解析时为 undefined
 */
export function retryAfter(headers) {
	const milliseconds = Number.parseFloat(headers.get("retry-after-ms") ?? "");
	if (Number.isFinite(milliseconds)) return Math.max(0, milliseconds);
	const value = headers.get("retry-after");
	if (!value) return undefined;
	const seconds = Number(value);
	const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
	return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/**
 * 从 fetch 抛出的错误中提取连接错误代码。
 * Node fetch 把系统错误码放在 cause 链中（如 ECONNRESET）；Electron net.fetch 只在消息里给出 net::ERR_*。
 * @param {unknown} error fetch 抛出的错误
 * @returns {string} 错误代码；跳转被拒为 redirect，其余无法识别时为错误名
 */
export function networkCode(error) {
	let code;
	const messages = [];
	for (let item = error, depth = 0; item && typeof item === "object" && depth < 5; item = item.cause, depth++) {
		if (typeof item.code === "string") code = item.code;
		messages.push(String(item.message ?? ""));
	}
	if (code) return code;
	const text = messages.join("\n");
	const chromium = text.match(/net::ERR_[A-Z_]+/)?.[0];
	if (chromium) return chromium;
	if (/redirect/i.test(text)) return "redirect";
	return error?.name === "TimeoutError" ? "TimeoutError" : String(error?.name ?? "Error");
}

/**
 * 从模型服务的错误原文中提取错误代码（如 insufficient_quota），只用于日志，不展示原文。
 * @param {string} [message] 错误原文
 * @returns {string | undefined} 错误代码
 */
export function errorCode(message) {
	return typeof message === "string" ? message.match(/"(?:code|type)"\s*:\s*"([\w.-]{1,64})"/)?.[1] : undefined;
}
