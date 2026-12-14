// 读网页的脚本渲染：正文要靠脚本生成时，在隐藏窗口里打开网页，等脚本执行后取 HTML。
// 用独立的不保存分区，不共用右栏浏览器或默认会话的 Cookie；窗口不能弹窗、下载或申请权限。

const partition = "flower-web-render";
const renderLimit = 2;
const settle = 1500;
const timeout = 20_000;

const httpUrl = (value) => {
	const url = URL.parse(value);
	return url && (url.protocol === "http:" || url.protocol === "https:") ? url : undefined;
};

/**
 * 创建隐藏窗口渲染器。最多同时打开两个窗口，其余排队；没有渲染在进行时清空分区的存储。
 * @param {object} electron Electron 模块
 * @param {Function} electron.BrowserWindow 窗口类
 * @param {object} electron.session 会话模块
 * @param {() => object} proxy 读取当前代理配置（proxyConfig 的结果）
 * @returns {{render: (url: string, signal?: AbortSignal) => Promise<{url: string, html: string} | {redirect: string}>, setProxy: (config: object) => Promise<void>}} 渲染器；setProxy 只同步已建立的分区，之后新建时按 proxy() 取值
 */
export function createWebRenderer({ BrowserWindow, session }, proxy) {
	let network;
	let active = 0;
	const waiting = [];

	// 首次渲染前等代理设好，否则第一张页面可能绕过代理。
	async function networkSession() {
		if (network) return network;
		const created = session.fromPartition(partition, { cache: false });
		await created.setProxy(proxy()).catch(() => {});
		if (network) return network;
		network = created;
		network.setPermissionCheckHandler(() => false);
		network.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
		network.setDisplayMediaRequestHandler((_request, callback) => callback({}));
		network.on("will-download", (event) => event.preventDefault());
		// 页面只能加载 http、https 资源，以及内嵌的 data、blob 子资源。
		network.webRequest.onBeforeRequest((details, done) => {
			const embedded = /^(?:data|blob):/i.test(details.url) && details.resourceType !== "mainFrame";
			done({ cancel: !httpUrl(details.url) && !embedded && details.url !== "about:blank" });
		});
		return network;
	}

	async function acquire(signal) {
		while (active >= renderLimit) {
			await new Promise((resolve, reject) => {
				const entry = { resolve, reject };
				waiting.push(entry);
				signal?.addEventListener(
					"abort",
					() => {
						waiting.splice(waiting.indexOf(entry), 1);
						reject(signal.reason);
					},
					{ once: true },
				);
			});
		}
		active++;
	}

	function release() {
		active--;
		waiting.shift()?.resolve();
		if (!active && network) void network.clearStorageData().catch(() => {});
	}

	/**
	 * 在隐藏窗口里打开网页，加载完成后再等脚本渲染一会儿取 HTML。
	 * 主框架跳到别的网站时停止并返回新地址，由调用方先审批该网站。
	 * @param {string} url 已获准的网址
	 * @param {AbortSignal} [signal] 取消信号
	 * @returns {Promise<{url: string, html: string} | {redirect: string}>} 渲染结果或跨网站跳转
	 */
	async function render(url, signal) {
		const start = httpUrl(url);
		if (!start) throw new Error("只能读取 http 或 https 网址。");
		await acquire(signal);
		const pageSession = await networkSession().catch((error) => {
			release();
			throw error;
		});
		const window = new BrowserWindow({
			show: false,
			width: 1280,
			height: 900,
			webPreferences: {
				session: pageSession,
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				images: false,
				spellcheck: false,
				backgroundThrottling: false,
			},
		});
		const contents = window.webContents;
		contents.setAudioMuted(true);
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		try {
			return await new Promise((resolve, reject) => {
				let settled = false;
				let wait;
				const finish = (settleWith, value) => {
					if (settled) return;
					settled = true;
					clearTimeout(deadline);
					clearTimeout(wait);
					signal?.removeEventListener("abort", abort);
					settleWith(value);
				};
				const abort = () => finish(reject, signal.reason);
				const deadline = setTimeout(() => finish(reject, new Error(`渲染 ${start.host} 超时。`)), timeout);
				signal?.addEventListener("abort", abort, { once: true });
				const guard = (event, legacyUrl) => {
					const target = httpUrl(event.url ?? legacyUrl);
					if (event.isMainFrame === false) return;
					if (!target) {
						event.preventDefault();
						return;
					}
					if (target.host !== start.host) {
						event.preventDefault();
						finish(resolve, { redirect: target.href });
					}
				};
				contents.on("will-navigate", guard);
				contents.on("will-redirect", guard);
				contents.on("did-fail-load", (_event, code, description, _url, mainFrame) => {
					// -3 为导航被取消（如上面拦下的跨网站跳转）。
					if (mainFrame && code !== -3) finish(reject, new Error(`无法打开网页：${description}`));
				});
				contents.on("did-finish-load", () => {
					clearTimeout(wait);
					wait = setTimeout(() => {
						contents.executeJavaScript("document.documentElement.outerHTML").then(
							(html) => finish(resolve, { url: contents.getURL(), html: String(html) }),
							(error) => finish(reject, error),
						);
					}, settle);
				});
				contents.loadURL(start.href).catch(() => {});
			});
		} finally {
			window.destroy();
			release();
		}
	}

	return {
		render,
		async setProxy(config) {
			await network?.setProxy(config);
		},
	};
}
