// 读网页的脚本渲染：正文要靠脚本生成时，在隐藏窗口里打开网页，等脚本执行后取 HTML。
// 用右栏浏览器的分区，带着用户在那里的登录渲染；分区的权限、下载、可加载地址与代理都由内置浏览器宿主设好，
// 这里不再另设，也不清空存储（会清掉用户的登录）。窗口不能弹窗、开新窗口。

const renderLimit = 2;
const settle = 1500;
const timeout = 20_000;

const httpUrl = (value) => {
	const url = URL.parse(value);
	return url && (url.protocol === "http:" || url.protocol === "https:") ? url : undefined;
};

/**
 * 创建隐藏窗口渲染器。最多同时打开两个窗口，其余排队。
 * @param {object} electron Electron 模块
 * @param {Function} electron.BrowserWindow 窗口类
 * @param {() => Promise<object>} network 取右栏浏览器的分区（正在清除浏览数据时等清除完成）
 * @returns {{render: (url: string, signal?: AbortSignal) => Promise<{url: string, html: string} | {redirect: string}>, stop: () => void}} 渲染器
 */
export function createWebRenderer({ BrowserWindow }, network) {
	let active = 0;
	const waiting = [];
	// 正在渲染的窗口与让这次渲染立即失败的方法，清除浏览数据前全部停下。
	const rendering = new Set();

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
		let pageSession;
		try {
			pageSession = await network();
			// 等分区（如正在清除浏览数据）期间已取消的，不再打开窗口。
			signal?.throwIfAborted();
		} catch (error) {
			release();
			throw error;
		}
		const window = new BrowserWindow({
			show: false,
			width: 1280,
			height: 900,
			webPreferences: {
				session: pageSession,
				// 隐藏的网页调用 alert、confirm 也会弹出系统框，一律自动取消。
				disableDialogs: true,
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
		const entry = { window };
		rendering.add(entry);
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
				entry.stop = (error) => finish(reject, error);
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
			rendering.delete(entry);
			if (!window.isDestroyed()) window.destroy();
			release();
		}
	}

	return {
		render,
		/**
		 * 停下全部进行中的渲染并立即关掉窗口（清除浏览数据前调用）：隐藏窗口里登录后的网页不再继续运行、把存储写回分区。
		 * 还在排队的渲染之后照常进行，取分区时会等清除完成。
		 * @returns {void}
		 */
		stop() {
			for (const { window, stop } of rendering) {
				stop(new Error("浏览数据已清除，请重新读取网页。"));
				if (!window.isDestroyed()) window.destroy();
			}
		},
	};
}
