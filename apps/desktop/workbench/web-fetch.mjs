// 读网页的下载：在 Main 中逐跳请求，跳转不自动跟随，每到一个新网站先经审批，
// 避免借已允许网站上的公开跳转把数据带到没审批过的网站。正式包经 Chromium 网络栈，用右栏浏览器的分区，
// 跟随它的代理并带上里面的登录。

/** 网页内容上限（字节）。 */
export const webPageLimit = 5 * 1024 * 1024;
const hopLimit = 5;
const timeout = 20_000;
const headers = {
	accept: "text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.8",
	"accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
};

const tooLarge = () => Object.assign(new Error("网页超过 5 MB，没有读取。"), { code: "too-large" });

/**
 * 校验并规范化要读取的网址：只接受 http 与 https，不带用户名密码，去掉片段。
 * @param {unknown} value 网址
 * @returns {URL} 规范化后的网址
 */
export function webUrl(value) {
	let url;
	try {
		if (typeof value !== "string" || value.length > 4096) throw new Error();
		url = new URL(value.trim());
	} catch {
		throw new Error("请提供有效的网址。");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只能读取 http 或 https 网址。");
	if (url.username || url.password) throw new Error("网址不能包含用户名或密码。");
	url.hash = "";
	return url;
}

/**
 * 逐块读取响应体，超过上限即停止。
 * @param {AsyncIterable<Uint8Array>} chunks 响应体
 * @param {() => void} stop 超限时中止请求
 * @returns {Promise<Buffer>} 内容
 */
async function bounded(chunks, stop) {
	const parts = [];
	let size = 0;
	for await (const chunk of chunks) {
		size += chunk.length;
		if (size > webPageLimit) {
			stop();
			throw tooLarge();
		}
		parts.push(chunk);
	}
	return Buffer.concat(parts);
}

/**
 * Electron `net.request` 的单跳请求。`net.fetch` 的 manual 模式拿不到跳转地址，follow 模式连最终网址都不给，
 * 只能用 `net.request` 的 redirect 事件。请求在右栏浏览器的分区里发出，带上那里的 Cookie，
 * 读到的就是用户在右栏登录后看到的网页；响应写回的 Cookie 也留在该分区。
 * @param {object} net Electron 的 net 模块
 * @param {() => Promise<object>} network 取右栏浏览器的分区（正在清除浏览数据时等清除完成）
 * @returns {(url: string, signal: AbortSignal) => Promise<{location: string} | {status: number, type: string, body: Buffer}>} 单跳请求
 */
export function chromiumRequest(net, network) {
	return async (url, signal) => {
		const session = await network();
		signal.throwIfAborted();
		return new Promise((resolve, reject) => {
			const request = net.request({ url, session, redirect: "manual", useSessionCookies: true, credentials: "include" });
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
			request.on("redirect", (_status, _method, location) => {
				request.abort();
				finish(resolve, { location });
			});
			request.on("response", (response) => {
				const header = (name) => [response.headers[name]].flat()[0] ?? "";
				if (Number(header("content-length")) > webPageLimit) {
					request.abort();
					finish(reject, tooLarge());
					return;
				}
				bounded(response, () => request.abort()).then(
					(body) => finish(resolve, { status: response.statusCode, type: header("content-type"), body }),
					(error) => finish(reject, error),
				);
			});
			request.on("error", (error) => finish(reject, error));
			request.end();
		});
	};
}

/**
 * Node fetch 的单跳请求，供未打包运行与测试使用（不跟随代理设置）。
 * @param {string} url 网址
 * @param {AbortSignal} signal 取消信号
 * @returns {Promise<{location: string} | {status: number, type: string, body: Buffer}>} 单跳结果
 */
export async function nodeRequest(url, signal) {
	const response = await fetch(url, { redirect: "manual", headers, signal });
	const location = response.headers.get("location");
	if (response.status >= 300 && response.status < 400 && location) {
		await response.body?.cancel();
		return { location };
	}
	if (Number(response.headers.get("content-length")) > webPageLimit) {
		await response.body?.cancel();
		throw tooLarge();
	}
	// 超限时跳出循环即取消响应流。
	const body = response.body ? await bounded(response.body, () => {}) : Buffer.alloc(0);
	return { status: response.status, type: response.headers.get("content-type") ?? "", body };
}

/**
 * 下载网页：每一跳都先确认该网站已获准，再发出请求；同一次读取中已获准的网站不再询问。
 * @param {object} input 输入
 * @param {string} input.url 模型给出的网址
 * @param {(url: string, signal: AbortSignal) => Promise<object>} input.request 单跳请求（chromiumRequest 或 nodeRequest）
 * @param {(target: URL) => Promise<void>} input.authorize 审批，未获准时抛错
 * @param {AbortSignal} [input.signal] 取消信号
 * @returns {Promise<{url: string, type: string, body: Buffer}>} 最终网址、类型与内容
 */
export async function fetchWebPage({ url, request, authorize, signal }) {
	let target = webUrl(url);
	const allowed = new Set();
	for (let hop = 0; ; hop++) {
		if (!allowed.has(target.host)) {
			await authorize(target);
			allowed.add(target.host);
		}
		// 审批等待不计入下载超时。
		const deadline = AbortSignal.timeout(timeout);
		const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
		let result;
		try {
			result = await request(target.href, active);
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			if (error?.code === "too-large") throw error;
			if (deadline.aborted) throw new Error(`读取 ${target.host} 超时。`);
			throw new Error(`无法连接 ${target.host}，请检查网络或代理设置。`);
		}
		if (typeof result.location === "string") {
			if (hop >= hopLimit) throw new Error("跳转次数过多。");
			target = webUrl(new URL(result.location, target).href);
			continue;
		}
		if (result.status < 200 || result.status >= 300) throw new Error(`网页返回 ${result.status}。`);
		return { url: target.href, type: result.type, body: result.body };
	}
}
