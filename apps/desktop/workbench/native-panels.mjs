import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { checkRoot } from "./workspace.mjs";

const terminalOutputLimit = 256 * 1024;
const windowChange = "工作区已切换，请重新打开工具。";
const browserPartition = "persist:flower-browser";
// 从未显示过的后台网页按这个尺寸排版。
const defaultPageSize = { width: 1280, height: 800 };

/** 右栏浏览器同时保留的网页数：每个会话一个，超出时关闭最久没用的。 */
export const browserPageLimit = 4;

function terminalSize(cols, rows) {
	if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 300 || rows < 1 || rows > 200)
		throw new Error("终端尺寸无效。");
	return { cols, rows };
}

async function openPty(workspace, size) {
	const cwd = await checkRoot(workspace);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !/^(?:ELECTRON_|NODE_OPTIONS$|NODE_PATH$|FLOWER_)/i.test(key)),
	);
	let spawn;
	try {
		({ spawn } = await import("node-pty"));
	} catch {
		throw new Error("当前应用缺少原生终端组件。请使用完整的 Flower Desktop 安装包。");
	}
	if (process.platform !== "win32") {
		return spawn("/bin/sh", ["-i"], { ...size, name: "xterm-256color", cwd, env });
	}
	const system = join(process.env.SystemRoot || "C:\\Windows", "System32");
	const wsl = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(.*)$/i.exec(cwd);
	if (wsl) {
		const linuxPath = wsl[2].replaceAll("\\", "/") || "/";
		return spawn(join(system, "wsl.exe"), ["--distribution", wsl[1], "--cd", linuxPath], {
			...size,
			name: "xterm-256color",
			cwd: system,
			env,
			useConpty: true,
			useConptyDll: true,
		});
	}
	return spawn(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile"], {
		...size,
		name: "xterm-256color",
		cwd,
		env,
		useConpty: true,
		useConptyDll: true,
	});
}

/**
 * 规范化网页地址：只接受不带账号密码的 HTTP、HTTPS；没写协议时按 HTTPS。
 * @param {unknown} value 用户或网页给出的地址
 * @param {boolean} [explicit] 是否必须自带协议
 * @returns {string | undefined} 规范化后的地址，不可用时为空
 */
export function webAddress(value, explicit = false) {
	if (typeof value !== "string" || value.length > 4096 || /[\\\p{Cc}]/u.test(value)) return undefined;
	const text = value.trim();
	if (!text.length) return undefined;
	const withScheme = explicit || /^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`;
	const url = URL.parse(withScheme);
	if (url?.hostname && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
}

function layoutBounds(host, value) {
	if (value === null) return null;
	const { x, y, width, height } = value ?? {};
	if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0) throw new Error("浏览器面板尺寸无效。");
	const zoom = host.webContents.getZoomFactor();
	const [availableWidth, availableHeight] = host.getContentSize();
	const left = Math.max(0, Math.round(x * zoom));
	const top = Math.max(0, Math.round(y * zoom));
	const right = Math.min(availableWidth, Math.round((x + width) * zoom));
	const bottom = Math.min(availableHeight, Math.round((y + height) * zoom));
	return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/** 管理本窗口的终端和网页视图。终端只属于当前会话；网页每个会话一个，共用持久登录，切换会话时留在后台。
 * @param {object} options 主窗口、当前选择、工作区复核、事件通道、当前代理配置 proxy 与测试替身
 * @returns {object} 原生面板动作、Agent 取用网页、代理变更、清除数据与关闭入口
 */
export function createNativePanelHost({
	window: getWindow,
	current,
	associate,
	send,
	proxy = () => ({ mode: "system" }),
	spawnTerminal = openPty,
	electron = () => import("electron"),
}) {
	let epoch = 0;
	let openingTerminal = 0;
	let terminal;
	// 每个会话一个网页，键为会话 ID（未选工作区的首页为空字符串）。
	const pages = new Map();
	const opening = new Map();
	let network;
	let cleaning = Promise.resolve();
	// 当前会话网页在右栏中的位置；后台网页沿用最近一次的尺寸排版。
	let bounds;
	let lastSize = defaultPageSize;

	function requireCurrent(id) {
		if (typeof id !== "string" || !current(id)) throw new Error(windowChange);
	}

	function finishTerminal(exited = false) {
		openingTerminal++;
		if (!terminal) return;
		const old = terminal;
		terminal = undefined;
		clearTimeout(old.timer);
		for (const subscription of old.subscriptions) subscription.dispose();
		if (!exited) {
			try {
				old.pty.kill();
			} catch {
				// 进程可能刚退出。面板已解除绑定。
			}
		}
	}

	function terminalEvent(record, payload) {
		if (terminal === record && current(record.session))
			send({ kind: "native-panel", panel: "terminal", session: record.session, id: record.id, ...payload });
	}

	function flushTerminal(record) {
		clearTimeout(record.timer);
		record.timer = undefined;
		const { data, overflow } = record;
		record.data = "";
		record.overflow = false;
		if (data || overflow) {
			const output = overflow ? `${data}\x1b[0m\r\n[输出过快，已省略一部分]\r\n` : data;
			terminalEvent(record, { type: "output", data: output });
		}
	}

	async function terminalOwner(session, id) {
		requireCurrent(session);
		const record = terminal;
		if (record?.session !== session || record.id !== id) return undefined;
		const workspace = await associate(session);
		requireCurrent(session);
		if (record === terminal && record.workspaceId === workspace.id) return record;
	}

	function desktopWindow() {
		const win = getWindow();
		if (!win || win.isDestroyed()) throw new Error("工作台窗口已关闭。");
		return win;
	}

	function browserState(record) {
		if (pages.get(record.session) !== record || record.contents.isDestroyed()) return;
		const contents = record.contents;
		send({
			kind: "native-panel",
			panel: "browser",
			type: "state",
			session: record.session,
			url: webAddress(contents.getURL(), true) ?? record.requested,
			loading: contents.isLoadingMainFrame(),
			canGoBack: contents.navigationHistory.canGoBack(),
			canGoForward: contents.navigationHistory.canGoForward(),
			error: record.error,
			agent: record.busy > 0,
		});
	}

	function applyBrowserBounds(record) {
		const rect = bounds?.session === record.session ? bounds.rect : null;
		if (rect) {
			lastSize = { width: rect.width, height: rect.height };
			record.size = lastSize;
			record.view.setBounds(rect);
		} else {
			// 隐藏的网页仍按显示过的尺寸排版，Agent 在后台取到的页面与截图和显示时一致。
			record.view.setBounds({ x: 0, y: 0, ...(record.size ?? lastSize) });
		}
		record.view.setVisible(Boolean(rect));
		if (!rect && record.win.isFocused() && record.contents.isFocused()) record.win.webContents.focus();
	}

	function initializeNetwork(session) {
		// 全应用共用一份持久分区：登录跨会话、跨重启保存，由设置里的「清除浏览数据」清空。
		const network = session.fromPartition(browserPartition);
		network.setPermissionCheckHandler(() => false);
		network.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
		network.setDisplayMediaRequestHandler((_request, callback) => callback({}));
		network.on("will-download", (event) => event.preventDefault());
		network.webRequest.onBeforeRequest((details, done) => {
			const internal = /^(?:about:blank|about:srcdoc)$/.test(details.url);
			const embedded = /^(?:data|blob):/i.test(details.url);
			const navigation = details.resourceType === "mainFrame" || details.resourceType === "subFrame";
			done({
				cancel:
					!webAddress(details.url, true) &&
					!(details.resourceType !== "mainFrame" && (internal || (embedded && !navigation))),
			});
		});
		return network;
	}

	async function networkFor() {
		const { session } = await electron();
		if (!network) {
			network = initializeNetwork(session);
			// 分区与模型请求使用同一代理设置，首次创建时套用，之后的变更经 setProxy 同步。
			try {
				await network.setProxy(proxy());
			} catch {
				// 保持 Chromium 默认，即跟随系统。
			}
		}
		return network;
	}

	/** 关闭一个网页，返回网页进程解除绑定后完成的 Promise。@param {object} record 网页 @returns {Promise<void>} */
	function closePage(record) {
		if (pages.get(record.session) === record) pages.delete(record.session);
		record.view.setVisible(false);
		if (!record.win.isDestroyed()) record.win.contentView.removeChildView(record.view);
		if (record.contents.isDestroyed()) return Promise.resolve();
		const destroyed = new Promise((resolve) => record.contents.once("destroyed", resolve));
		try {
			if (record.contents.debugger?.isAttached()) record.contents.debugger.detach();
		} catch {
			// 网页进程可能已经结束。
		}
		record.contents.close({ waitForBeforeUnload: false });
		return destroyed;
	}

	/** 告诉界面这个会话已经没有网页，error 为原因。@param {string} session 会话 ID @param {string} [error] 说明 */
	function blankState(session, error = "") {
		send({
			kind: "native-panel",
			panel: "browser",
			type: "state",
			session,
			url: "",
			loading: false,
			canGoBack: false,
			canGoForward: false,
			error,
			agent: false,
		});
	}

	/** 新建网页前按上限关闭最久没用的网页；正在显示的、有进行中 Agent 操作的不关。 */
	function makeRoom() {
		while (pages.size >= browserPageLimit) {
			const idle = [...pages.values()].filter((record) => record.busy === 0 && bounds?.session !== record.session);
			if (!idle.length) return;
			const oldest = idle.reduce((left, right) => (right.lastUsed < left.lastUsed ? right : left));
			void closePage(oldest);
			blankState(oldest.session, `网页已关闭：同时最多保留 ${browserPageLimit} 个网页。`);
		}
	}

	/** 打开地址，失败原因记在网页上。@param {object} record 网页 @param {string} url 已校验的地址 @returns {Promise<void>} */
	async function loadPage(record, url) {
		record.requested = url;
		record.error = "";
		const turn = ++record.navigation;
		try {
			await record.contents.loadURL(url);
		} catch {
			if (turn === record.navigation && pages.get(record.session) === record)
				record.error ||= "网页未能加载，请检查网址和连接。";
		}
		browserState(record);
	}

	/** 取得会话的网页，没有时新建。@param {string} id 会话 ID @returns {Promise<object>} 网页 */
	async function pageFor(id) {
		const existing = pages.get(id);
		if (existing && !existing.contents.isDestroyed()) {
			existing.lastUsed = Date.now();
			return existing;
		}
		if (opening.has(id)) return opening.get(id);
		const stamp = epoch;
		const task = (async () => {
			const { WebContentsView } = await electron();
			try {
				await cleaning;
			} catch {
				// 清除失败不影响新网页使用同一分区。
			}
			const network = await networkFor();
			if (stamp !== epoch) throw new Error(windowChange);
			const win = desktopWindow();
			makeRoom();
			const view = new WebContentsView({
				webPreferences: {
					session: network,
					sandbox: true,
					contextIsolation: true,
					nodeIntegration: false,
					webviewTag: false,
					navigateOnDragDrop: false,
					devTools: false,
					autoplayPolicy: "user-gesture-required",
					disableDialogs: true,
					disableHtmlFullscreenWindowResize: true,
					focusOnNavigation: false,
					// 后台会话的 Agent 操作不被降速。
					backgroundThrottling: false,
				},
			});
			const contents = view.webContents;
			const record = {
				session: id,
				win,
				view,
				contents,
				error: "",
				requested: "",
				navigation: 0,
				lastUsed: Date.now(),
				busy: 0,
			};
			pages.set(id, record);
			view.setVisible(false);
			win.contentView.addChildView(view);
			applyBrowserBounds(record);
			const guard = (event) => {
				if (webAddress(event.url, true) || (!event.isMainFrame && /^(?:about:blank|about:srcdoc)$/.test(event.url))) return;
				event.preventDefault();
				if (event.isMainFrame) {
					record.error = "浏览器只打开 HTTP 或 HTTPS 地址。";
					browserState(record);
				}
			};
			contents.on("will-frame-navigate", guard);
			contents.on("will-redirect", guard);
			contents.on("will-attach-webview", (event) => event.preventDefault());
			contents.on("content-bounds-updated", (event) => event.preventDefault());
			contents.on("will-prevent-unload", (event) => event.preventDefault());
			// 只有一个标签页：新窗口的网页地址改在当前网页打开。
			contents.setWindowOpenHandler(({ url }) => {
				const target = webAddress(url, true);
				if (target) void loadPage(record, target);
				return { action: "deny" };
			});
			for (const event of ["did-start-loading", "did-stop-loading", "did-navigate", "did-navigate-in-page"])
				contents.on(event, () => browserState(record));
			contents.on("did-start-navigation", (event) => {
				if (event.isMainFrame && !event.isSameDocument) {
					record.requested = webAddress(event.url, true) ?? record.requested;
					record.error = "";
				}
			});
			contents.on("did-fail-load", (_event, error, _detail, _url, isMainFrame) => {
				if (isMainFrame && error !== -3) {
					record.error ||= "网页未能加载，请检查网址和连接。";
					browserState(record);
				}
			});
			contents.on("render-process-gone", () => {
				record.error = "网页进程已结束，可刷新重试。";
				browserState(record);
			});
			return record;
		})();
		opening.set(id, task);
		try {
			return await task;
		} finally {
			if (opening.get(id) === task) opening.delete(id);
		}
	}

	function closePages() {
		opening.clear();
		return Promise.all([...pages.values()].map(closePage));
	}

	return {
		/** 代理设置变更后同步到已创建的浏览器分区。@param {object} config Electron 代理配置 @returns {Promise<void>} */
		async setProxy(config) {
			await network?.setProxy(config);
		},
		async terminalOpen(session, cols, rows) {
			requireCurrent(session);
			const size = terminalSize(cols, rows);
			if (!session) throw new Error("请先选定终端工作区。");
			finishTerminal();
			const stamp = openingTerminal;
			const workspace = await associate(session);
			requireCurrent(session);
			if (stamp !== openingTerminal) throw new Error(windowChange);
			const pty = await spawnTerminal(workspace, size);
			if (stamp !== openingTerminal || !current(session)) {
				pty.kill();
				throw new Error(windowChange);
			}
			const record = {
				id: randomUUID(),
				session,
				workspaceId: workspace.id,
				pty,
				data: "",
				overflow: false,
				timer: undefined,
				subscriptions: [],
			};
			terminal = record;
			record.subscriptions = [
				pty.onData((data) => {
					if (terminal !== record) return;
					const available = terminalOutputLimit - record.data.length;
					record.data += data.slice(0, available);
					record.overflow ||= data.length > available;
					record.timer ??= setTimeout(() => flushTerminal(record), 25).unref();
				}),
				pty.onExit(({ exitCode }) => {
					flushTerminal(record);
					terminalEvent(record, { type: "exit", exitCode });
					if (terminal === record) finishTerminal(true);
				}),
			];
			return { id: record.id };
		},
		async terminalInput(session, id, data) {
			if (typeof data !== "string" || !data || data.length > 65536) throw new Error("终端输入无效。");
			const record = await terminalOwner(session, id);
			if (!record) throw new Error("终端已关闭。");
			record.pty.write(data);
		},
		async terminalResize(session, id, cols, rows) {
			const size = terminalSize(cols, rows);
			const record = await terminalOwner(session, id);
			record?.pty.resize(size.cols, size.rows);
		},
		async terminalClose(session, id) {
			if (id === undefined) {
				requireCurrent(session);
				if (!session) return;
				const stamp = openingTerminal;
				await associate(session);
				if (stamp === openingTerminal && current(session)) finishTerminal();
				return;
			}
			const record = await terminalOwner(session, id);
			if (record) finishTerminal();
		},
		async browserNavigate(session, raw) {
			requireCurrent(session);
			const url = webAddress(raw);
			if (!url) throw new Error("请输入 HTTP 或 HTTPS 网页地址。");
			const record = await pageFor(session);
			requireCurrent(session);
			if (pages.get(session) !== record) throw new Error(windowChange);
			await loadPage(record, url);
		},
		browserAction(session, action) {
			requireCurrent(session);
			if (!["back", "forward", "reload"].includes(action)) throw new Error("浏览器动作无效。");
			const record = pages.get(session);
			if (!record || record.contents.isDestroyed()) return;
			const { contents } = record;
			record.error = "";
			record.lastUsed = Date.now();
			if (action === "reload") contents.reload();
			if (action === "back" && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
			if (action === "forward" && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
		},
		browserBounds(session, value) {
			requireCurrent(session);
			const rect = layoutBounds(desktopWindow(), value);
			bounds = { session, rect };
			for (const record of pages.values()) applyBrowserBounds(record);
		},
		/**
		 * Agent 用：取得会话的网页，没有时新建；不要求是当前选中的会话。
		 * @param {string} session 会话 ID
		 * @returns {Promise<object>} 网页（contents、view 与状态）
		 */
		agentPage(session) {
			if (typeof session !== "string" || !session) throw new Error("只有会话可以操作浏览器。");
			return pageFor(session);
		},
		/**
		 * Agent 用：标记一次操作开始或结束。第一次操作时请界面把右栏切到浏览器。
		 * @param {object} record agentPage 给出的网页
		 * @param {boolean} busy 开始为真，结束为假
		 * @returns {void}
		 */
		agentBusy(record, busy) {
			record.busy = Math.max(0, record.busy + (busy ? 1 : -1));
			record.lastUsed = Date.now();
			if (busy && !record.revealed) {
				record.revealed = true;
				send({ kind: "native-panel", panel: "browser", type: "reveal", session: record.session });
			}
			browserState(record);
		},
		/** Agent 用：打开已审批的地址。@param {object} record 网页 @param {string} url 地址 @returns {Promise<void>} */
		agentLoad(record, url) {
			const target = webAddress(url, true);
			if (!target) throw new Error("请提供 HTTP 或 HTTPS 网页地址。");
			return loadPage(record, target);
		},
		/** 切换会话：结束终端，网页保留在后台。@returns {void} */
		switchSession() {
			finishTerminal();
			bounds = undefined;
			for (const record of pages.values()) applyBrowserBounds(record);
		},
		/** 会话删除后关闭它的网页。@param {string} session 会话 ID @returns {void} */
		closeSession(session) {
			const record = pages.get(session);
			if (record) void closePage(record);
		},
		/** 关闭全部网页后清空登录、存储、授权与缓存。@returns {Promise<void>} */
		async clearBrowserData() {
			const sessions = [...pages.keys()];
			const closing = closePages();
			for (const session of sessions) blankState(session);
			cleaning = closing.then(async () => {
				const target = await networkFor();
				await target.closeAllConnections();
				await Promise.all([target.clearStorageData(), target.clearAuthCache(), target.clearCache()]);
			});
			await cleaning;
		},
		/** 窗口关闭或页面进程结束：结束终端并关闭全部网页。@returns {void} */
		close() {
			epoch++;
			bounds = undefined;
			finishTerminal();
			void closePages();
		},
	};
}
