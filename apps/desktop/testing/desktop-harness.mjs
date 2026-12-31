import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

/**
 * 以假 Electron 启动真实 Main 与 preload，模型进程用 Node 子进程模拟 utilityProcess。
 * @param {string} root 测试目录，profile 与工作区都在其中
 * @param {{version?: string, safeStorage?: object, appData?: string, computer?: (method: string, args: object) => Promise<object>, mac?: {access: boolean, screen: string, microphone?: boolean}}} options 模拟应用安装版本；
 *   safeStorage 缺省为不可用，需要保存 API Key 的测试传入替身；computer 代替操作电脑的驱动子进程，给了就按 Windows x64 启动（Linux 没有这个功能）；
 *   给 appData 时像平常从图标打开那样启动（不带 --user-data-dir），资料目录由 Main 在它下面自己定；
 *   再给 mac 时按 Mac 启动，它是两项系统授权的当前状态，测试可以中途改
 * @returns {Promise<object>} preload 接口、界面收到的消息与重启、关闭操作
 */
export async function launchDesktop(root, { version = "test", safeStorage = {}, appData, computer, mac } = {}) {
	let profile = join(root, "profile");
	const handlers = new Map();
	// Main 登记的同步 IPC 监听（ipcMain.on，如首帧前 preload 取的企业策略）与自定义协议（如插件协议 flower-plugin）。
	const listeners = new Map();
	const protocols = new Map();
	const updates = [];
	const children = new Set();
	// 一次性的工作进程调用故障：返回错误文字时该帧不送达，Main 收到同名错误响应。
	let failWorkerCall;
	// 一次性的工作进程调用暂扣：命中的帧等放行后才送达，用来构造「调用往返期间」的时序。
	let holdWorkerCall;
	const clipboardWrites = [];
	let clipboardItems = [];
	class FixtureClipboardItem {
		constructor(payload) {
			this.types = Object.keys(payload);
			this.payload = payload;
		}
		async getType(type) {
			return this.payload[type];
		}
	}
	const prompts = [];
	// 默认会话收到的代理配置，按调用顺序记录。
	const proxies = [];
	// 主窗口的权限请求处理函数，测试经 permission() 模拟页面请求权限。
	let permissionHandler;
	// shell.openPath 打开过的路径；shell.trashItem 移到回收站的路径（替身直接删除）。
	const openedPaths = [];
	const trashedPaths = [];
	// Menu.buildFromTemplate 收到的菜单项，测试可调用其中的 click 模拟选择。
	const menus = [];
	// 窗口失焦时 Main 发出的系统通知与任务栏闪烁。窗口缺省聚焦，此时 Main 不提醒。
	const notices = [];
	const flashes = [];
	// 右栏浏览器的假网页：记录 CDP 命令；无障碍树由测试按网址给出（setBrowserTree）。
	const browserViews = [];
	// 分区按名称共用一个对象，测试可经 browserNetwork 发出下载等分区事件。
	const partitions = new Map();
	// shell.showItemInFolder 定位过的路径。
	const revealedPaths = [];
	let browserTree = () => [];
	let focused = true;
	// app.relaunch 收到的参数，按调用顺序记录。
	const relaunches = [];
	let sender;
	let mainWindow;
	let selectedPath;
	let savePath;
	let dialogAnswer = 0;
	let reloads = 0;
	// 系统登记的「文档」：直接对话的文件放在它下面。
	const documents = join(root, "文档");
	await mkdir(documents, { recursive: true });
	const bootstrap = join(root, "utility-shim.mjs");
	await writeFile(
		bootstrap,
		`
		const listeners = [];
		const pending = [];
		process.on("message", data => listeners.length ? listeners.forEach(listener => listener({ data })) : pending.push(data));
		Object.defineProperty(process, "parentPort", { value: {
			postMessage: (value) => process.send(value),
			on: (_kind, listener) => { listeners.push(listener); for (const data of pending.splice(0)) listener({ data }); },
		} });
		await import(process.argv[2]);
	`,
	);
	// Main 拦下退出后由 app.quit 重新触发时通知 stopChildren（见下）。
	let requeued;
	const app = Object.assign(new EventEmitter(), {
		commandLine: { hasSwitch: (name) => name === "user-data-dir" && !appData, appendSwitch() {} },
		getPath: (name) => ({ logs: join(profile, "logs"), documents, ...(appData && { appData }) })[name] ?? profile,
		setPath: (name, path) => {
			if (name === "userData") profile = path;
		},
		getVersion: () => version,
		setAppUserModelId() {},
		setAppLogsPath() {},
		requestSingleInstanceLock: () => true,
		relaunch: (options) => relaunches.push(options),
		getAppMetrics: () => [],
		getGPUInfo: async () => ({
			gpuDevice: Array(2).fill({ vendorId: 0x8086, deviceId: 0x9a49, active: true }),
		}),
		getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
		// 真实的 app.quit 会重新走一遍退出流程；Main 等受信扩展与 MCP 收尾后据此再次退出。
		quit: () => {
			const settle = requeued;
			requeued = undefined;
			app.emit("will-quit", { preventDefault() {} });
			settle?.();
		},
	});
	const electron = {
		app,
		BrowserWindow: class extends EventEmitter {
			constructor(options) {
				super();
				// 创建参数与之后改过的窗口底色，供窗口外观测试核对。
				this.options = options;
				app.emit("web-contents-created", {}, this.webContents);
			}
			// 依次记下窗口外观调用（标题栏按钮、材质、底色），核对顺序与取值。
			appearance = [];
			setBackgroundColor(color) {
				this.appearance.push(["background", color]);
			}
			setBackgroundMaterial(material) {
				this.appearance.push(["material", material]);
			}
			setTitleBarOverlay(overlay) {
				this.appearance.push(["overlay", overlay.symbolColor]);
			}
			webContents = Object.assign(new EventEmitter(), {
				send: (_channel, message) => updates.push(message),
				// 重新加载窗口（企业阻断页的「重试」）只记次数，不重放页面加载。
				reload: () => reloads++,
				setWindowOpenHandler() {},
				getZoomFactor: () => 1,
				session: {
					setPermissionRequestHandler(handler) {
						permissionHandler = handler;
					},
				},
			});
			destroyed = false;
			isDestroyed = () => this.destroyed;
			destroy() {
				this.destroyed = true;
			}
			isFocused = () => focused;
			// 替身没有真的窗口。
			isVisible = () => false;
			contentView = { addChildView() {}, removeChildView() {} };
			getContentSize = () => [1282, 801];
			flashFrame(value) {
				flashes.push(value);
			}
			isMaximized = () => false;
			isFullScreen = () => false;
			getMinimumSize = () => [640, 560];
			getBounds = () => ({ x: 0, y: 0, width: 1282, height: 801 });
			getNormalBounds = () => ({ x: 0, y: 0, width: 1282, height: 801 });
			loadFile(path) {
				sender = this.webContents;
				mainWindow = this;
				sender.mainFrame = { url: pathToFileURL(path).href };
				sender.emit("dom-ready");
			}
		},
		ipcMain: {
			handle: (name, action) => handlers.set(name, action),
			on: (name, listener) => listeners.set(name, listener),
		},
		protocol: { registerSchemesAsPrivileged() {}, handle: (scheme, handler) => protocols.set(scheme, handler) },
		ClipboardItem: FixtureClipboardItem,
		clipboard: {
			async writeText(text) {
				clipboardWrites.push({ text });
			},
			async read() {
				return clipboardItems;
			},
			async write(items) {
				if (!Array.isArray(items) || items.some((item) => !(item instanceof FixtureClipboardItem)))
					throw new TypeError("剪贴板需要 ClipboardItem 数组。");
				for (const item of items) {
					const mime = "image/png";
					const blob = await item.getType(mime);
					if (!(blob instanceof Blob) || blob.type !== mime) throw new TypeError("剪贴板需要 PNG Blob。");
					clipboardWrites.push({ png: Buffer.from(await blob.arrayBuffer()) });
				}
				clipboardItems = items;
			},
		},
		dialog: {
			// 窗口还没建时不带窗口参数。
			showMessageBox: async (...args) => {
				prompts.push(args.at(-1));
				return { response: dialogAnswer };
			},
			// choose 可给一个路径，或给多个路径（多选对话框）。
			showOpenDialog: async () => {
				const filePaths = [selectedPath ?? []].flat().filter(Boolean);
				return { canceled: !filePaths.length, filePaths };
			},
			showSaveDialog: async () => ({ canceled: !savePath, filePath: savePath }),
		},
		Menu: {
			setApplicationMenu() {},
			buildFromTemplate: (items) => {
				menus.push(items);
				return { popup() {} };
			},
		},
		// 只在测试让窗口失焦后可用，聚焦时的行为与原先「不支持通知」一致。
		Notification: class extends EventEmitter {
			static isSupported = () => !focused;
			constructor({ title, body }) {
				super();
				Object.assign(this, { title, body });
			}
			show() {
				notices.push({ title: this.title, body: this.body });
			}
		},
		nativeImage: {
			// 不解码：尺寸记为 1×1，裁剪与缩放原样返回，toPNG、toJPEG 给回原字节。
			createFromBuffer: (buffer) => {
				const image = {
					isEmpty: () => !buffer.length,
					getSize: () => ({ width: 1, height: 1 }),
					toPNG: () => Buffer.from(buffer),
					toJPEG: () => Buffer.from(buffer),
				};
				image.crop = () => image;
				image.resize = () => image;
				return image;
			},
		},
		nativeTheme: { shouldUseDarkColors: false },
		// 未打包时模型请求与 MCP 走 Node fetch，调用到这里说明分支判断有误。
		net: {
			fetch: () => Promise.reject(new Error("测试环境不应调用 net.fetch")),
		},
		safeStorage,
		// 用户早已停手；快捷键只登记、不触发。
		powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleTime: () => 60 }),
		globalShortcut: { register: () => true, unregister() {} },
		systemPreferences: {
			isTrustedAccessibilityClient(prompt) {
				if (prompt) mac.asked.push("access");
				return mac.access;
			},
			getMediaAccessStatus: () => mac.screen,
			async askForMediaAccess(kind) {
				mac.asked.push(kind);
				return mac.microphone === true;
			},
		},
		desktopCapturer: {
			async getSources() {
				mac.asked.push("screen");
				return [];
			},
		},
		screen: {
			getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
			getAllDisplays: () => [
				{
					id: 1,
					size: { width: 1920, height: 1080 },
					scaleFactor: 1.5,
					workArea: { x: 0, y: 0, width: 1920, height: 1040 },
				},
			],
		},
		session: {
			defaultSession: {
				async setProxy(config) {
					proxies.push(config);
				},
			},
			fromPartition(partition) {
				if (!partitions.has(partition))
					partitions.set(
						partition,
						Object.assign(new EventEmitter(), {
							partition,
							setPermissionCheckHandler() {},
							setPermissionRequestHandler() {},
							setDisplayMediaRequestHandler() {},
							webRequest: { onBeforeRequest() {} },
							async setProxy() {},
							async closeAllConnections() {},
							async clearStorageData() {},
							async clearAuthCache() {},
							async clearCache() {},
						}),
					);
				return partitions.get(partition);
			},
		},
		WebContentsView: class extends EventEmitter {
			constructor(options) {
				super();
				this.options = options;
				const contents = new EventEmitter();
				const history = [];
				const commands = [];
				let scripts = 0;
				const reply = (method) =>
					({
						"Accessibility.getFullAXTree": () => ({ nodes: browserTree(history.at(-1) ?? "") }),
						"DOM.getContentQuads": () => ({ quads: [[0, 0, 20, 0, 20, 10, 0, 10]] }),
						"DOM.describeNode": () => ({ node: { attributes: [] } }),
						"Page.getLayoutMetrics": () => ({
							cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
							cssContentSize: { height: 600 },
						}),
						"Page.captureScreenshot": () => ({ data: "aW1n" }),
						"Page.addScriptToEvaluateOnNewDocument": () => ({ identifier: `s${++scripts}` }),
					})[method]?.() ?? {};
				// 假 CDP：可收发事件，宿主第一次打开网址时连接。
				const debug = Object.assign(new EventEmitter(), {
					attached: false,
					isAttached: () => debug.attached,
					attach() {
						debug.attached = true;
					},
					detach() {
						debug.attached = false;
					},
					async sendCommand(method, params) {
						commands.push([method, params]);
						return reply(method);
					},
				});
				this.webContents = Object.assign(contents, {
					commands,
					debugger: debug,
					isDestroyed: () => Boolean(contents.closed),
					close() {
						contents.closed = true;
						contents.emit("destroyed");
					},
					setWindowOpenHandler() {},
					navigationHistory: { canGoBack: () => history.length > 1, canGoForward: () => false, goBack() {}, goForward() {} },
					getURL: () => history.at(-1) ?? "",
					getTitle: () => "夹具网页",
					isLoadingMainFrame: () => false,
					isFocused: () => false,
					async loadURL(url) {
						contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false });
						history.push(url);
						contents.emit("did-navigate");
					},
					reload() {},
				});
				browserViews.push(this);
			}
			setBounds(bounds) {
				this.bounds = bounds;
			}
			setVisible(visible) {
				this.visible = visible;
			}
		},
		utilityProcess: {
			fork(entry) {
				if (computer && entry.endsWith("computer-host.mjs")) {
					const child = new EventEmitter();
					child.postMessage = async ({ id, method, args }) => {
						const reply = await computer(method, args).then(
							(result) => ({ id, result }),
							(error) => ({ id, error: error.message }),
						);
						child.emit("message", structuredClone(reply));
					};
					child.kill = () => child.emit("exit", 0);
					return child;
				}
				// 与 Electron utilityProcess 一样按结构化克隆传帧：写入与读取的快照内容是 Uint8Array。
				const child = fork(bootstrap, [pathToFileURL(entry).href], {
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					serialization: "advanced",
				});
				child.postMessage = (message) => {
					if (holdWorkerCall?.match(message)) {
						const hold = holdWorkerCall;
						holdWorkerCall = undefined;
						hold.capture(() => child.send(message));
						return true;
					}
					const error = failWorkerCall?.(message);
					if (!error) return child.send(message);
					failWorkerCall = undefined;
					setImmediate(() => child.emit("message", { protocol: message.protocol, kind: "response", id: message.id, error }));
				};
				children.add(child);
				child.once("exit", () => children.delete(child));
				return child;
			},
		},
		shell: {
			async openExternal(url) {
				openedPaths.push(url);
			},
			async openPath(path) {
				openedPaths.push(path);
				return "";
			},
			async trashItem(path) {
				trashedPaths.push(path);
				await rm(path, { recursive: true });
			},
			showItemInFolder(path) {
				revealedPaths.push(path);
			},
		},
	};
	const key = randomUUID();
	const fixture = Symbol.for(`flower.desktop-harness.electron.${key}`);
	const moduleURL = `data:text/javascript,${encodeURIComponent(
		`export const {app, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, ipcMain, Menu, Notification, nativeImage, nativeTheme, net, powerMonitor, globalShortcut, protocol, safeStorage, screen, session, shell, systemPreferences, Tray, utilityProcess, WebContentsView} = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(fixture))})];`,
	)}`;
	globalThis[fixture] = electron;
	const hooks = registerHooks({
		resolve: (specifier, context, next) =>
			specifier === "electron" ? { url: moduleURL, shortCircuit: true } : next(specifier, context),
	});
	const { launchWorkbench } = await import(`../workbench/main.mjs?harness=${key}`).finally(() => {
		hooks.deregister();
		delete globalThis[fixture];
	});
	let api;
	const preload = await readFile(new URL("../workbench/preload.cjs", import.meta.url), "utf8");
	runInNewContext(preload, {
		process: { platform: process.platform },
		// 在 Windows 上跑时预加载脚本会定时报画面，这里没有真的窗口，不报（见 graphics.test.mjs）。
		setInterval() {},
		addEventListener() {},
		require: () => ({
			contextBridge: {
				exposeInMainWorld(_name, value) {
					api = value;
				},
			},
			ipcRenderer: {
				invoke: (channel, ...args) => handlers.get(channel)({ sender, senderFrame: sender.mainFrame }, ...args),
				sendSync: () => false,
			},
		}),
	});
	async function stopChildren() {
		const exits = [...children].map((child) =>
			child.exitCode === null && child.signalCode === null ? once(child, "exit") : undefined,
		);
		// Main 拦下退出（等受信扩展与 MCP 收尾）时等它收尾完再次退出，免得那次迟到的退出落到 restart 后的新实例上。
		let prevented = false;
		let timer;
		const settled = new Promise((resolve, reject) => {
			requeued = resolve;
			timer = setTimeout(() => reject(new Error("Main 拦下退出后 10 秒内没有收尾完")), 10_000);
		});
		app.emit("will-quit", {
			preventDefault() {
				prevented = true;
			},
		});
		try {
			if (prevented) await settled;
		} finally {
			clearTimeout(timer);
			requeued = undefined;
		}
		for (const child of children) child.kill();
		await Promise.all(exits);
	}
	const desktop = {
		get api() {
			return api;
		},
		updates,
		proxies,
		openedPaths,
		trashedPaths,
		menus,
		clipboardWrites,
		seedClipboard(bytes) {
			clipboardItems = bytes ? [new FixtureClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })] : [];
		},
		prompts,
		notices,
		flashes,
		browserViews,
		revealedPaths,
		/** 右栏浏览器的持久分区（第一次打开网页后才有）。@returns {EventEmitter | undefined} 分区替身 */
		browserNetwork: () => partitions.get("persist:flower-browser"),
		/** 设置假网页的无障碍树。@param {(url: string) => object[]} tree 按网址返回节点 */
		setBrowserTree(tree) {
			browserTree = tree;
		},
		/**
		 * 设置窗口是否在前台。失焦后 Main 的提醒会闪烁任务栏并发出系统通知，分别记入 flashes 与 notices。
		 * @param {boolean} value 是否聚焦
		 * @returns {void}
		 */
		focus(value) {
			focused = value;
		},
		confirm(response) {
			dialogAnswer = response;
		},
		choose(path) {
			selectedPath = path;
		},
		save(path) {
			savePath = path;
		},
		/** 假 app，测试经它发出 child-process-gone 等应用事件。@returns {EventEmitter} 应用替身 */
		app,
		/** 当前主窗口（假 BrowserWindow）。@returns {object} 窗口替身 */
		get window() {
			return mainWindow;
		},
		/**
		 * 模拟页面请求权限（getUserMedia、通知等）。
		 * @param {string} name 权限名 @param {object} [details] 请求详情 @param {object} [contents] 请求方，缺省为主窗口页面
		 * @returns {Promise<boolean>} Main 是否放行
		 */
		permission: (name, details, contents = sender) =>
			new Promise((resolve) => permissionHandler(contents, name, resolve, details)),
		/** 主窗口重新加载的次数。@returns {number} 次数 */
		get reloads() {
			return reloads;
		},
		/** 设置系统是否为深色，下次创建窗口时生效。@param {boolean} value 是否深色 */
		systemDark(value) {
			electron.nativeTheme.shouldUseDarkColors = value;
		},
		/** 启动 Main。它先异步应用代理设置再创建窗口，等到本次启动的窗口加载后才返回。 */
		async launch() {
			const previous = mainWindow;
			app.removeAllListeners();
			handlers.clear();
			// 操作电脑只在 Windows x64 与 Mac 提供，是否可用在启动这一刻定下；只在这次同步调用里换掉平台。
			const real = ["platform", "arch"].map((key) => [key, Object.getOwnPropertyDescriptor(process, key)]);
			if (computer) {
				Object.defineProperty(process, "platform", { ...real[0][1], value: mac ? "darwin" : "win32" });
				Object.defineProperty(process, "arch", { ...real[1][1], value: "x64" });
			}
			try {
				launchWorkbench();
			} finally {
				for (const [key, descriptor] of real) Object.defineProperty(process, key, descriptor);
			}
			app.emit("ready");
			const deadline = Date.now() + 5000;
			while (mainWindow === previous) {
				if (Date.now() > deadline) throw new Error("等待主窗口创建超时");
				await delay(5);
			}
		},
		/** 等到界面收到满足条件的消息。 */
		async event(predicate, timeout = 15000) {
			const deadline = Date.now() + timeout;
			for (;;) {
				const found = updates.find((message) => message.kind === "event" && predicate(message.event));
				if (found) return found.event;
				if (Date.now() > deadline) throw new Error("等待运行事件超时");
				await delay(20);
			}
		},
		/** 等到界面收到满足条件的任意推送（如插件工具调用），不只运行事件。 */
		async update(predicate, timeout = 15000) {
			const deadline = Date.now() + timeout;
			for (;;) {
				const found = updates.find(predicate);
				if (found) return found;
				if (Date.now() > deadline) throw new Error("等待界面推送超时");
				await delay(20);
			}
		},
		/** 等到 Main 状态满足条件。 */
		async state(predicate, timeout = 15000) {
			const deadline = Date.now() + timeout;
			for (;;) {
				const current = await api.state();
				if (predicate(current)) return current;
				if (Date.now() > deadline) throw new Error("等待工作台状态超时");
				await delay(20);
			}
		},
		/**
		 * 按页面发出时的样子调 Main 的同步 IPC 监听，返回它交回的值（preload 只在启动替身时求值一次，取不到 Main 的值）。
		 * @param {string} channel 通道 @param {unknown[]} args 随消息带的值 @returns {unknown} event.returnValue
		 */
		sendSync(channel, ...args) {
			const event = { sender };
			listeners.get(channel)(event, ...args);
			return event.returnValue;
		},
		/** app.relaunch 收到的参数。@returns {object[]} 按调用顺序 */
		get relaunches() {
			return relaunches;
		},
		/** 经 Main 登记的自定义协议读取地址，如插件协议里随包扩展的文件。@param {string} url 地址 @returns {Promise<Response>} 响应 */
		fetchProtocol(url) {
			return protocols.get(new URL(url).protocol.slice(0, -1))({ url });
		},
		/** 模拟用户关闭主窗口；有未完成任务时 Main 会弹出关闭确认，答案用 confirm 预设。 */
		requestClose() {
			mainWindow.emit("close", { preventDefault() {} });
		},
		/**
		 * 让下一条匹配的 Main→工作进程调用不送达、直接以错误回应，用于构造工作进程在某一步失败的时序。
		 * @param {(frame: object) => string | undefined} match 返回错误文字时生效，只生效一次
		 * @returns {void}
		 */
		failNextWorkerCall(match) {
			failWorkerCall = match;
		},
		/**
		 * 扣住下一条匹配的 Main→工作进程调用，放行后才送达，用于构造调用往返期间的时序（如提交还没返回时发起方已停止）。
		 * @param {(frame: object) => boolean} match 命中时扣住，只生效一次
		 * @returns {{held: Promise<void>, release(): void}} 扣住时兑现的 held 与放行函数
		 */
		holdNextWorkerCall(match) {
			let deliver;
			let captured;
			const held = new Promise((done) => {
				captured = done;
			});
			holdWorkerCall = {
				match,
				capture(send) {
					deliver = send;
					captured();
				},
			};
			return { held, release: () => deliver?.() };
		},
		/** 向 Main 注入一帧工作进程消息，用于构造真实运行难以触发的时序（如停止后仍未结束的子代理）。 */
		injectWorkerMessage(frame) {
			for (const child of children) child.emit("message", frame);
		},
		async restart() {
			await stopChildren();
			updates.length = 0;
			await desktop.launch();
		},
		close: stopChildren,
	};
	await desktop.launch();
	return desktop;
}
