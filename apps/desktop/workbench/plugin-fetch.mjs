/**
 * 插件页面代码的网络请求（ctx.fetch）：由主进程代发，只放行插件清单 network 里声明的地址。
 * 打包后用 Electron net.request 逐跳请求（net.fetch 的手动跳转拿不到目标地址），每一跳都核对仍在声明范围内；
 * 不带 Cookie 与凭据，跟随代理。开发与测试用 Node fetch。设计见任务 12-23-desktop-plugin-capability 的 design.md 第 3.3 节。
 */

/** 请求体与响应体的上限（字节）。 */
export const pluginFetchLimit = 20 * 1024 * 1024;
const hopLimit = 5;
const timeout = 30_000;
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
// 浏览器管的请求头不交给插件设置：Cookie 与 Host 由宿主决定，免得插件借宿主身份或伪造目标。
const forbiddenHeaders = new Set([
	"cookie",
	"cookie2",
	"host",
	"content-length",
	"connection",
	"transfer-encoding",
	"proxy-authorization",
]);

const tooLarge = () => new Error(`请求或响应超过 ${pluginFetchLimit / 1024 / 1024} MB`);

/**
 * 网址是否在插件声明的范围里：协议、主机与端口都要对上；*.host 只匹配子域，不匹配 host 本身。
 * @param {string[]} declared 清单 network @param {string} value 网址 @returns {boolean} 是否放行
 */
export function networkAllows(declared, value) {
	const url = URL.parse(value);
	if (!url || url.username || url.password) return false;
	return declared.some((item) => {
		const rule = URL.parse(item.replace("://*.", "://wildcard."));
		if (!rule || rule.protocol !== url.protocol || rule.port !== url.port) return false;
		if (!item.includes("://*.")) return rule.hostname === url.hostname;
		const suffix = rule.hostname.slice("wildcard".length);
		return url.hostname.endsWith(suffix) && url.hostname.length > suffix.length;
	});
}

/**
 * 校验并整理插件给的请求参数。
 * @param {object} [init] { method, headers, body } @returns {{method: string, headers: Record<string, string>, body?: Buffer}} 请求
 */
function requestOf(init = {}) {
	const method = String(init.method ?? "GET").toUpperCase();
	if (!methods.has(method)) throw new Error(`不支持的请求方法 ${method}`);
	const headers = {};
	for (const [name, value] of Object.entries(init.headers ?? {})) {
		const key = String(name).toLowerCase();
		if (forbiddenHeaders.has(key) || key.startsWith("sec-") || key.startsWith("proxy-")) continue;
		headers[key] = String(value);
	}
	let body;
	if (init.body !== undefined && init.body !== null) {
		if (method === "GET") throw new Error("GET 请求不能带请求体");
		body =
			typeof init.body === "string"
				? Buffer.from(init.body)
				: init.body instanceof ArrayBuffer
					? Buffer.from(init.body)
					: ArrayBuffer.isView(init.body)
						? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
						: undefined;
		if (!body) throw new Error("请求体只能是文字或二进制数据");
		if (body.length > pluginFetchLimit) throw tooLarge();
	}
	return { method, headers, ...(body && { body }) };
}

/**
 * 按上限读完响应体。@param {AsyncIterable<Uint8Array>} chunks 响应体 @param {() => void} stop 超限时中止
 * @returns {Promise<Buffer>} 响应体
 */
async function bounded(chunks, stop) {
	const parts = [];
	let size = 0;
	for await (const chunk of chunks) {
		size += chunk.length;
		if (size > pluginFetchLimit) {
			stop();
			throw tooLarge();
		}
		parts.push(Buffer.from(chunk));
	}
	return Buffer.concat(parts);
}

/**
 * Electron `net.request` 的单跳请求（默认分区、不带 Cookie 与凭据，跟随代理设置）。
 * @param {object} net Electron 的 net 模块
 * @returns {(url: string, request: object, signal: AbortSignal) => Promise<object>} 单跳请求：跳转时给 { location, status }
 */
export function electronHop(net) {
	return (url, { method, headers, body }, signal) =>
		new Promise((resolve, reject) => {
			const request = net.request({ url, method, redirect: "manual", useSessionCookies: false, credentials: "omit" });
			for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
			let settled = false;
			const finish = (settle, value) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", abort);
				settle(value);
			};
			const abort = () => {
				request.abort();
				finish(reject, signal.reason);
			};
			signal.addEventListener("abort", abort, { once: true });
			request.on("redirect", (status, _method, location) => {
				request.abort();
				finish(resolve, { location, status });
			});
			request.on("response", (response) => {
				const values = Object.fromEntries(
					Object.entries(response.headers).map(([name, value]) => [name, [value].flat().join(", ")]),
				);
				if (Number(values["content-length"]) > pluginFetchLimit) {
					request.abort();
					finish(reject, tooLarge());
					return;
				}
				bounded(response, () => request.abort()).then(
					(data) =>
						finish(resolve, {
							status: response.statusCode,
							statusText: response.statusMessage ?? "",
							headers: values,
							body: data,
						}),
					(error) => finish(reject, error),
				);
			});
			request.on("error", (error) => finish(reject, error));
			if (body) request.write(body);
			request.end();
		});
}

/**
 * Node fetch 的单跳请求，供未打包运行与测试使用（不跟随代理设置）。
 * @param {string} url 网址 @param {object} request 请求 @param {AbortSignal} signal 取消信号 @returns {Promise<object>} 单跳结果
 */
export async function nodeHop(url, { method, headers, body }, signal) {
	const response = await fetch(url, { method, headers, body, redirect: "manual", credentials: "omit", signal });
	const location = response.headers.get("location");
	if (response.status >= 300 && response.status < 400 && location) {
		await response.body?.cancel().catch(() => {});
		return { location, status: response.status };
	}
	const data = response.body
		? await bounded(response.body, () => void response.body.cancel().catch(() => {}))
		: Buffer.alloc(0);
	return {
		status: response.status,
		statusText: response.statusText,
		headers: Object.fromEntries(response.headers),
		body: data,
	};
}

/**
 * 代发插件的请求：逐跳核对地址，最多 5 跳；301、302、303 改为 GET 并去掉请求体，307、308 原样重发；跨源跳转去掉 Authorization。
 * @param {(url: string, request: object, signal: AbortSignal) => Promise<object>} hop 单跳请求
 * @param {string[]} declared 插件声明的地址 @param {string} url 网址 @param {object} [init] 请求参数
 * @param {AbortSignal} [cancel] 页面卸载等外部取消
 * @returns {Promise<{ok: boolean, status: number, statusText: string, url: string, headers: Record<string, string>, body: ArrayBuffer}>} 响应
 */
export async function pluginFetch(hop, declared, url, init, cancel) {
	let request = requestOf(init);
	let target = String(url);
	const signal = AbortSignal.any([AbortSignal.timeout(timeout), ...(cancel ? [cancel] : [])]);
	for (let hops = 0; hops <= hopLimit; hops++) {
		if (!networkAllows(declared, target)) throw new Error(`插件没有声明可以访问 ${URL.parse(target)?.origin ?? target}`);
		const result = await hop(target, request, signal);
		if (result.location === undefined) {
			const body = result.body.buffer.slice(result.body.byteOffset, result.body.byteOffset + result.body.byteLength);
			return {
				ok: result.status >= 200 && result.status < 300,
				status: result.status,
				statusText: result.statusText ?? "",
				url: target,
				headers: result.headers,
				body,
			};
		}
		const next = new URL(result.location, target);
		// 与浏览器一样：跳到别的源时不带 Authorization，免得接口的令牌交给同样声明了的下载地址。
		if (next.origin !== new URL(target).origin) {
			const { authorization: _token, ...headers } = request.headers;
			request = { ...request, headers };
		}
		target = next.href;
		if ([301, 302, 303].includes(result.status)) {
			const { body: _body, ...rest } = request;
			request = { ...rest, method: "GET" };
		}
	}
	throw new Error("跳转次数过多");
}

/** 每个插件同时进行的请求数上限，多出的排队。 */
export const pluginFetchConcurrency = 8;

/**
 * 按插件管理 ctx.fetch：每个插件同时最多 8 个请求，多出的排队；插件停用、卸载或页面崩溃时中止它进行中与排队中的请求。
 * 排队结束才取插件声明的地址，等待期间插件被停用的直接失败。
 * @param {object} options 选项
 * @param {(url: string, request: object, signal: AbortSignal) => Promise<object>} options.hop 单跳请求
 * @param {(id: string) => string[]} options.declared 插件当前声明的地址（插件不在生效中时抛错）
 * @returns {{request: (id: string, url: string, init?: object) => Promise<object>, abort: (keep: Set<string>) => void}} 请求入口与中止
 */
export function createPluginRequests({ hop, declared }) {
	// id → { running: 进行中的数量, waiting: 排队的唤醒函数, controllers: 进行中与排队中的请求 }
	const plugins = new Map();
	return Object.freeze({
		async request(id, url, init) {
			declared(id);
			if (!plugins.has(id)) plugins.set(id, { running: 0, waiting: [], controllers: new Set() });
			const state = plugins.get(id);
			const controller = new AbortController();
			state.controllers.add(controller);
			try {
				if (state.running >= pluginFetchConcurrency)
					await new Promise((resolve, reject) => {
						const stop = () => {
							state.waiting.splice(state.waiting.indexOf(wake), 1);
							reject(controller.signal.reason);
						};
						const wake = () => {
							controller.signal.removeEventListener("abort", stop);
							resolve();
						};
						state.waiting.push(wake);
						controller.signal.addEventListener("abort", stop, { once: true });
					});
				state.running++;
				try {
					return await pluginFetch(hop, declared(id), url, init, controller.signal);
				} finally {
					state.running--;
					state.waiting.shift()?.();
				}
			} finally {
				state.controllers.delete(controller);
			}
		},
		abort(keep) {
			for (const [id, state] of plugins)
				if (!keep.has(id))
					for (const controller of state.controllers) controller.abort(new Error("插件已停用，请求已取消"));
		},
	});
}
