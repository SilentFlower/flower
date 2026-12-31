import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmdir, unlink } from "node:fs";
import { basename, extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensureRoot } from "./workspace.mjs";

const terminalOutputLimit = 256 * 1024;
const windowChange = "工作区已切换，请重新打开工具。";
/** 右栏网页与 AI 读网页共用的分区。 */
export const browserPartition = "persist:flower-browser";
// 从未显示过的后台网页按这个尺寸排版。
const defaultPageSize = { width: 1280, height: 800 };
const commandTimeout = 15000;
// 注入的弹窗函数经原生 alert（disableDialogs 下立即返回）回报，宿主从 CDP 的对话框事件按这个标记认出回报。
const dialogMark = "⁣flower-dialog⁣";
const dialogTypes = new Set(["alert", "confirm", "prompt"]);

/**
 * 发一条 CDP 命令，到时没有结果就报错。
 * @param {object} cdp webContents.debugger
 * @param {string} method 方法
 * @param {object} [params] 参数
 * @param {number} [wait] 最多等多久，毫秒；运行脚本这类本来就慢的命令由调用方放宽
 * @returns {Promise<object>} 结果
 */
function command(cdp, method, params, wait = commandTimeout) {
	let timer;
	const timeout = new Promise((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error("网页没有响应，请稍后重试。")), wait);
	});
	return Promise.race([cdp.sendCommand(method, params), timeout]).finally(() => clearTimeout(timer));
}

/**
 * 替换网页 alert、confirm、prompt 的脚本：不出系统对话框，confirm、prompt 按下次答复立即作答（默认取消），
 * 再把类型、内容、答复与用掉的答复编号带标记报给宿主。每个新文档在网页脚本之前运行；已替换的文档重新运行时只更新下次答复。
 * 下次答复存在顶层文档上，同源框架共用，每个编号只用一次；别的网站的文档不写入，网页脚本读不到它。
 * 跨源子框架与已自行改写 alert 的网页不替换，仍由 disableDialogs 自动取消。
 * @param {{id: number, origin: string, accept: true, text?: string} | null} preset 下次答复
 * @returns {string} 脚本
 */
function dialogScript(preset) {
	return `(() => {
	let same;
	try { same = window === top || top.location.origin === location.origin; } catch { same = false; }
	if (!same) return;
	const key = Symbol.for("flower.dialog");
	if (!Object.hasOwn(top, key)) Object.defineProperty(top, key, { value: { preset: null, used: new Set() } });
	const state = top[key];
	const next = ${JSON.stringify(preset)};
	state.preset = next && next.origin === location.origin && !state.used.has(next.id) ? next : null;
	const mine = Symbol.for("flower.dialog.window");
	const native = window.alert;
	if (Object.hasOwn(window, mine) || !/\\[native code\\]/.test(Function.prototype.toString.call(native))) return;
	Object.defineProperty(window, mine, { value: true });
	const take = () => {
		const preset = state.preset;
		if (!preset) return null;
		state.preset = null;
		state.used.add(preset.id);
		return preset;
	};
	const clip = (value) => String(value ?? "").slice(0, 2000);
	const tell = (data) => native.call(window, ${JSON.stringify(dialogMark)} + JSON.stringify(data));
	window.alert = function alert(message) { tell({ type: "alert", message: clip(message) }); };
	window.confirm = function confirm(message) {
		const preset = take();
		const accept = preset?.accept === true;
		tell({ type: "confirm", message: clip(message), accept, preset: preset?.id });
		return accept;
	};
	window.prompt = function prompt(message, value) {
		const preset = take();
		const text = preset?.accept === true ? (preset.text ?? String(value ?? "")) : null;
		tell({ type: "prompt", message: clip(message), accept: text !== null, text: text === null ? undefined : clip(text), preset: preset?.id });
		return text;
	};
})();`;
}

/**
 * 校验对话框的下次答复。
 * @param {unknown} accept 为真时下次 confirm 选确定、prompt 填 text；为假时恢复默认取消
 * @param {unknown} [text] prompt 要填的文字
 * @returns {{accept: true, text?: string} | null} 下次答复；恢复默认时为空
 */
function dialogPreset(accept, text) {
	if (typeof accept !== "boolean") throw new Error("对话框答复无效。");
	if (text !== undefined && (typeof text !== "string" || text.length > 1000))
		throw new Error("输入框文字不超过 1000 字。");
	return accept ? { accept, ...(text !== undefined && { text }) } : null;
}

/**
 * 网页给出的下载文件名：去掉路径与 Windows 不允许的字符、结尾的点与空格，避开设备名；过长时保留扩展名截短。
 * @param {unknown} raw Chromium 建议的文件名
 * @returns {string} 可以保存的文件名
 */
function downloadName(raw) {
	let name = String(raw ?? "")
		.replace(/[\p{Cc}<>:"/\\|?*]/gu, "_")
		.trim()
		.replace(/[. ]+$/u, "");
	if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) name = `_${name}`;
	if (!name) name = "下载";
	const chars = Array.from(name);
	if (chars.length <= 120) return name;
	const ext = Array.from(extname(name)).slice(0, 20);
	return [...chars.slice(0, 120 - ext.length), ...ext].join("");
}

/**
 * 下载文件夹里不重名的位置：重名时加「 (2)」「 (3)」…，也避开进行中的下载已占用的位置。
 * @param {string} directory 下载文件夹
 * @param {string} name 文件名
 * @param {Set<string>} taken 进行中的下载占用的位置（小写）
 * @returns {string} 保存位置
 */
function uniquePath(directory, name, taken) {
	const ext = extname(name);
	const stem = name.slice(0, name.length - ext.length);
	for (let index = 1; index < 1000; index++) {
		const path = join(directory, index === 1 ? name : `${stem} (${index})${ext}`);
		if (!taken.has(path.toLowerCase()) && !existsSync(path)) return path;
	}
	throw new Error("下载文件夹里同名文件过多。");
}

/** 右栏浏览器每个会话最多保留的标签数。 */
export const browserTabLimit = 5;
/** 全应用同时在内存中的网页数；超出时最久没用的后台标签休眠，保留地址与标题，切回时重新加载。 */
export const browserLiveLimit = 8;

function terminalSize(cols, rows) {
	if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 300 || rows < 1 || rows > 200)
		throw new Error("终端尺寸无效。");
	return { cols, rows };
}

async function openPty(workspace, size) {
	const cwd = await ensureRoot(workspace);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !/^(?:ELECTRON_|NODE_OPTIONS$|NODE_PATH$|FLOWER_)/i.test(key)),
	);
	let spawn;
	try {
		({ spawn } = await import("node-pty"));
	} catch {
		throw new Error("当前应用缺少原生终端组件。请使用完整的安装包。");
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

/** 管理本窗口的终端和网页视图。终端只属于当前会话；网页按会话分标签，共用持久登录，切换会话时留在后台。
 * @param {object} options 主窗口、当前选择、工作区复核、事件通道、当前代理配置 proxy 与测试替身；
 *   store 为标签记录的读写（异步 read、同步 writeSync），known 判断会话是否仍存在；
 *   downloadFolder 给出会话的下载文件夹 { directory, label? }（label 为结果里显示的相对位置），没有时不保存下载；
 *   beforeClear 在清空分区前停下也用这个分区的其他网页（读网页的隐藏窗口）；released 在终端关闭后调用，参数为它所在的工作区
 * @returns {object} 原生面板动作、标签、Agent 取用网页、代理变更、清除数据与关闭入口
 */
export function createNativePanelHost({
	window: getWindow,
	current,
	associate,
	send,
	proxy = () => ({ mode: "system" }),
	spawnTerminal = openPty,
	electron = () => import("electron"),
	store,
	known = () => true,
	downloadFolder = () => undefined,
	beforeClear = () => {},
	released = () => {},
}) {
	let epoch = 0;
	let openingTerminal = 0;
	let terminal;
	// 每个会话的标签，键为会话 ID（未选工作区的首页为空字符串）：{ tabs: [{ id, url, title, record? }], active, serial }。
	// 标签有 record 时网页在内存中；休眠或空白标签没有。
	const sessions = new Map();
	const opening = new Map();
	// 标签记录：第一次用到浏览器时读出，变化后防抖保存。文件只有几 KB，同步写，不存在在途的旧写入盖过新写入。
	let loaded;
	let restored = false;
	let saveTimer;
	let dirty = false;
	let network;
	let networkReady;
	let cleaning = Promise.resolve();
	// 当前会话网页在右栏中的位置；后台网页沿用最近一次的尺寸排版。
	let bounds;
	let lastSize = defaultPageSize;
	// 对话框编号全应用递增：界面据此判断提示条是否已关掉，Agent 据此取出动作期间新弹的对话框。
	let dialogSerial = 0;
	// 下次答复的编号：网页回报用掉的编号，宿主只清掉编号相同的答复，晚到的回报不会清掉之后新设的答复。
	let presetSerial = 0;
	// 下载：按编号查找（界面取消、打开所在文件夹）；编号全应用递增，Agent 据此取出动作期间开始的下载。
	const downloads = new Map();
	let downloadSerial = 0;
	// 进行中的下载占用的保存位置（小写），同时开始的同名下载不会选到同一个位置。
	const reserved = new Set();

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
		released(old.workspace);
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
		if (record === terminal && record.workspace.id === workspace.id && record.workspace.root === workspace.root)
			return record;
	}

	function desktopWindow() {
		const win = getWindow();
		if (!win || win.isDestroyed()) throw new Error("工作台窗口已关闭。");
		return win;
	}

	/** 会话的当前标签。@param {string} session 会话 ID @returns {object | undefined} 标签 */
	function activeTab(session) {
		const entry = sessions.get(session);
		return entry?.tabs.find(({ id }) => id === entry.active);
	}

	/** 内存中的全部网页。@returns {object[]} 网页记录 */
	function liveRecords() {
		return [...sessions.values()].flatMap(({ tabs }) => tabs.flatMap(({ record }) => (record ? [record] : [])));
	}

	/** 网页是否正显示在右栏：所在会话的浏览器在显示，且它是该会话的当前标签。 */
	function shown(record) {
		return bounds?.session === record.session && activeTab(record.session) === record.tab;
	}

	/**
	 * 在会话里新开一个空白标签并设为当前标签；没有标签表时新建。标签编号在会话内递增，不复用。
	 * @param {string} session 会话 ID
	 * @param {object} [after] 新标签放在它右边，缺省放在最后
	 * @returns {object} 新标签
	 */
	function addTab(session, after) {
		let entry = sessions.get(session);
		if (!entry) {
			entry = { tabs: [], active: "", serial: 1 };
			sessions.set(session, entry);
		}
		if (entry.tabs.length >= browserTabLimit)
			throw new Error(`每个会话最多 ${browserTabLimit} 个标签，请先关闭不用的标签。`);
		const tab = { id: `t${entry.serial++}`, url: "", title: "" };
		const index = after ? entry.tabs.indexOf(after) + 1 : 0;
		entry.tabs.splice(index > 0 ? index : entry.tabs.length, 0, tab);
		entry.active = tab.id;
		return tab;
	}

	/** 把会话的标签表与当前标签的网页状态推给界面。@param {string} session 会话 ID */
	function sendState(session) {
		const entry = sessions.get(session);
		const tab = activeTab(session);
		const record = tab?.record;
		const contents = record && !record.contents.isDestroyed() ? record.contents : undefined;
		const loading = (item) =>
			Boolean(item.record && !item.record.contents.isDestroyed() && item.record.contents.isLoadingMainFrame());
		send({
			kind: "native-panel",
			panel: "browser",
			type: "state",
			session,
			tab: tab?.id ?? "",
			url: contents ? (webAddress(contents.getURL(), true) ?? record.requested) : (tab?.url ?? ""),
			loading: Boolean(tab && loading(tab)),
			canGoBack: Boolean(contents?.navigationHistory.canGoBack()),
			canGoForward: Boolean(contents?.navigationHistory.canGoForward()),
			error: record?.error ?? "",
			agent: (record?.busy ?? 0) > 0,
			dialog: record?.dialogs.at(-1) ?? null,
			preset: record?.preset ?? null,
			tabs: (entry?.tabs ?? []).map((item) => ({
				id: item.id,
				title: item.title,
				url: item.url,
				active: item === tab,
				sleeping: !item.record && Boolean(item.url),
				loading: loading(item),
				agent: (item.record?.busy ?? 0) > 0,
			})),
		});
	}

	/** 网页的变化：只在它仍是所属标签的网页时推送。@param {object} record 网页 */
	function browserState(record) {
		if (record.tab.record === record && !record.contents.isDestroyed()) sendState(record.session);
	}

	/**
	 * 连接网页的 CDP（每个网页一条连接）：开启 Page、注册弹窗替换脚本并接收对话框事件。两条命令不等待依次发出，
	 * 脚本赶在第一个文档之前生效。Agent 的命令经 record.cdp.send 发出，DOM、Accessibility 第一次用到时开启。
	 * 连接没建好时断开，网页照常浏览，下次打开网址时重连；断开时宿主注册的脚本随之失效。
	 * @param {object} record 网页
	 * @returns {void}
	 */
	function connect(record) {
		const { debugger: cdp } = record.contents;
		if (record.cdp || cdp.isAttached()) return;
		try {
			cdp.attach("1.3");
		} catch {
			return;
		}
		const enabled = new Map();
		const listen = (_event, method, params) => {
			if (method === "Page.javascriptDialogOpening") dialogOpened(record, params);
			// Agent 操作期间截住的文件选择框（Page.setInterceptFileChooserDialog），upload 据此写入文件。
			if (method === "Page.fileChooserOpened") record.chooser = params;
			// Agent 运行脚本前开启 Runtime，浏览器逐个报出网页现有的执行环境，脚本据此只在获批的那个网页里运行。
			if (method === "Runtime.executionContextCreated") record.contexts?.push(params.context);
		};
		const connection = {
			async send(method, params, wait) {
				await ready;
				const domain = method.slice(0, method.indexOf("."));
				if (["DOM", "Accessibility"].includes(domain) && !enabled.has(domain)) {
					const enabling = command(cdp, `${domain}.enable`);
					enabled.set(domain, enabling);
					// 开启失败时下次重试。
					enabling.catch(() => enabled.delete(domain));
				}
				await enabled.get(domain);
				return command(cdp, method, params, wait);
			},
			/** 主动断开；只作用于这条连接，已被新连接取代时不动新连接。 */
			close() {
				if (record.cdp !== connection) return;
				drop();
				try {
					cdp.detach();
				} catch {
					// 网页进程可能已经结束。
				}
			},
		};
		const drop = () => {
			cdp.off("message", listen);
			cdp.off("detach", drop);
			if (record.cdp === connection) record.cdp = undefined;
		};
		cdp.on("message", listen);
		cdp.on("detach", drop);
		record.cdp = connection;
		record.script = undefined;
		const ready = Promise.all([command(cdp, "Page.enable"), inject(record, record.preset)]);
		ready.catch(() => connection.close());
	}

	/**
	 * 注册带下次答复的弹窗替换脚本，并立即作用于已打开的文档；注册成功后才记为当前答复。
	 * 先加新的再删旧的，中间没有不替换的空档；脚本按注册顺序运行，旧脚本删不掉也会被新脚本的答复覆盖。
	 * 命令按发出顺序执行，并发设定时以最后一次为准。
	 * @param {object} record 网页
	 * @param {object | null} preset 下次答复
	 * @returns {Promise<void>} 网页已收到
	 */
	async function inject(record, preset) {
		const cdp = record.contents.debugger;
		const { identifier } = await command(cdp, "Page.addScriptToEvaluateOnNewDocument", {
			source: dialogScript(preset),
			runImmediately: true,
		});
		const previous = record.script;
		record.script = identifier;
		record.preset = preset;
		browserState(record);
		if (previous)
			await command(cdp, "Page.removeScriptToEvaluateOnNewDocument", { identifier: previous }).catch(() => {});
	}

	/**
	 * 下次答复的设定与清除按网页排队执行：晚到的回报轮到时，之后新设的答复已经生效，编号对不上就不会清掉它。
	 * @param {object} record 网页
	 * @param {() => Promise<void>} task 操作
	 * @returns {Promise<void>} 完成
	 */
	function presetTask(record, task) {
		const next = (record.presetQueue ?? Promise.resolve()).catch(() => {}).then(task);
		record.presetQueue = next;
		return next;
	}

	/**
	 * 清掉仍符合条件的下次答复（已用掉，或离开了设定时的网站）。没能重新注册时断开连接，让旧脚本随之失效，不再生效第二次。
	 * @param {object} record 网页
	 * @param {(preset: object) => boolean} still 轮到时答复是否仍要清掉
	 * @returns {void}
	 */
	function dropPreset(record, still) {
		void presetTask(record, async () => {
			if (!record.preset || !still(record.preset)) return;
			const connection = record.cdp;
			try {
				if (!connection) throw new Error(windowChange);
				await inject(record, null);
			} catch {
				record.preset = null;
				browserState(record);
				connection?.close();
			}
		});
	}

	/**
	 * 网页弹出对话框：带标记的是替换函数的回报（含给出的答复）；其余是没有替换的框架里的原生对话框，已被自动取消。
	 * 记到网页上（保留最近 10 条）给界面与 Agent；下次答复被用掉后恢复默认。
	 * @param {object} record 网页
	 * @param {{type: string, message: string}} params CDP Page.javascriptDialogOpening 的参数
	 * @returns {void}
	 */
	function dialogOpened(record, params) {
		const raw = String(params.message ?? "");
		let data = { type: params.type, message: raw, auto: true };
		if (raw.startsWith(dialogMark)) {
			try {
				data = JSON.parse(raw.slice(dialogMark.length));
			} catch {
				return;
			}
		}
		if (!dialogTypes.has(data?.type)) return;
		const accept = data.type !== "alert" && data.accept === true;
		record.dialogs.push({
			at: ++dialogSerial,
			type: data.type,
			message: String(data.message ?? "").slice(0, 2000),
			accept,
			...(accept && data.type === "prompt" && { text: String(data.text ?? "").slice(0, 2000) }),
			...(data.auto === true && { auto: true }),
		});
		record.dialogs.splice(0, record.dialogs.length - 10);
		if (data.preset !== undefined) dropPreset(record, (preset) => preset.id === data.preset);
		// 网页连续弹框时合并推送。
		record.dialogTimer ??= setTimeout(() => {
			record.dialogTimer = undefined;
			browserState(record);
		}, 50);
	}

	/**
	 * 设定网页下一次 confirm、prompt 的答复，只对批准时的网站有效。
	 * @param {object} record 网页
	 * @param {{accept: true, text?: string} | null} answer 下次答复；为空时恢复默认取消
	 * @param {string} [origin] 批准设定时网页所在的网站，缺省为当前网站
	 * @returns {Promise<void>} 网页已收到；没收到时原答复不变
	 */
	async function presetDialog(record, answer, origin = URL.parse(record.contents.getURL())?.origin) {
		if (!record.cdp) throw new Error("这个网页暂时无法设定对话框答复，请刷新后重试。");
		await presetTask(record, async () => {
			// 审批期间网页跳到了别的网站：不设定，不把这个网站的批准用到别的网站上。
			if (URL.parse(record.contents.getURL())?.origin !== origin)
				throw new Error("网页已跳到别的网站，没有设定对话框答复，请重新设定。");
			await inject(record, answer && { id: ++presetSerial, origin, ...answer });
		});
	}

	/** 把下载的进度推给界面；进行中的进度合并推送，开始、等待审批与结束立即推送。 */
	function downloadEvent(entry, now = false) {
		const push = () => {
			entry.timer = undefined;
			const { id, session, name, received, total, state, waiting, reason } = entry;
			send({
				kind: "native-panel",
				panel: "browser",
				type: "download",
				session,
				id,
				name,
				received,
				total,
				state,
				waiting,
				reason,
			});
		};
		if (now) {
			clearTimeout(entry.timer);
			push();
		} else entry.timer ??= setTimeout(push, 250);
	}

	/**
	 * 网页发起的下载：当场定好保存位置（不弹保存框），存到会话工作区的「下载」文件夹，首页存系统下载文件夹。
	 * Agent 运行占用的标签上的下载先暂停，按工作区写入审批后继续或取消，计划消息里直接取消；其余下载归用户，直接保存。
	 * 不是标签发起的下载不保存。
	 * @param {object} event will-download 事件
	 * @param {object} item Electron DownloadItem
	 * @param {object} contents 发起下载的网页
	 * @returns {void}
	 */
	function startDownload(event, item, contents) {
		const record = liveRecords().find((page) => page.contents === contents);
		const folder = record && downloadFolder(record.session);
		if (!folder) {
			event.preventDefault();
			return;
		}
		let owner = record.tab.owner;
		// 运行已停止（结束、取消或工作进程退出）：标签不再归它，下载归用户。
		if (owner && !owner.active()) owner = record.tab.owner = undefined;
		// 网址转成了下载时网页不变：地址退回实际打开的网页，空白标签不记附件地址，休眠与重启后不会再次下载。
		const committed = webAddress(contents.getURL(), true);
		record.requested = committed ?? "";
		if (!committed && record.tab.record === record && record.tab.url) {
			record.tab.url = "";
			persist();
		}
		browserState(record);
		const done = Promise.withResolvers();
		const decided = Promise.withResolvers();
		const entry = {
			id: randomUUID().slice(0, 8),
			at: ++downloadSerial,
			session: record.session,
			name: downloadName(item.getFilename()),
			received: 0,
			total: Math.max(0, item.getTotalBytes()),
			state: "progressing",
			// Agent 等待审批与完成用。
			decided: decided.promise,
			done: done.promise,
		};
		entry.label = entry.name;
		const end = (state, reason) => {
			if (entry.state !== "progressing") return;
			entry.state = state;
			entry.reason ??= reason;
			entry.waiting = false;
			reserved.delete(entry.path?.toLowerCase());
			decided.resolve();
			done.resolve();
			downloadEvent(entry, true);
		};
		record.downloads.push(entry);
		record.downloads.splice(0, record.downloads.length - 10);
		downloads.set(entry.id, entry);
		// 只留最近 50 个，进行中的不删。
		for (const [id, old] of downloads) if (downloads.size > 50 && old.state !== "progressing") downloads.delete(id);
		// 计划消息与只读会话直接取消，不建下载文件夹。
		if (owner?.planned || owner?.readOnly()) {
			event.preventDefault();
			end("cancelled", owner.planned ? "planned" : "read");
			return;
		}
		let created = false;
		try {
			try {
				// 只建「下载」这一层：工作区本身不在了时不重新建出来。Chromium 定好位置就要用到这个文件夹，所以在审批前建。
				mkdirSync(folder.directory);
				created = true;
			} catch (error) {
				if (error.code !== "EEXIST") throw error;
			}
			entry.path = uniquePath(folder.directory, entry.name, reserved);
		} catch {
			event.preventDefault();
			end("interrupted", "folder");
			return;
		}
		reserved.add(entry.path.toLowerCase());
		entry.name = basename(entry.path);
		entry.label = folder.label ? `${folder.label}/${entry.name}` : entry.path;
		entry.item = item;
		item.setSavePath(entry.path);
		item.on("updated", () => {
			entry.received = item.getReceivedBytes();
			entry.total = Math.max(0, item.getTotalBytes());
			downloadEvent(entry);
		});
		item.once("done", (_event, state) => {
			entry.received = item.getReceivedBytes();
			// 存到 WSL 目录时，Windows 的来源标记会变成可见的「文件名:Zone.Identifier」文件，删掉；本机磁盘上它是隐藏的数据流，保留。
			if (state === "completed" && /^\\\\(?:wsl\$|wsl\.localhost)\\/i.test(entry.path))
				unlink(`${entry.path}:Zone.Identifier`, () => {});
			// 未获准的下载：为它新建的「下载」文件夹若仍是空的就删掉（有别的文件时删不掉，保留）。
			if (created && entry.reason && state !== "completed") rmdir(folder.directory, () => {});
			end(state === "completed" || state === "cancelled" ? state : "interrupted");
		});
		if (!owner) {
			decided.resolve();
			downloadEvent(entry, true);
			return;
		}
		// 归 Agent 的下载：暂停（不接收数据）等审批，界面可在审批期间取消。
		item.pause();
		entry.waiting = true;
		entry.approval = new AbortController();
		downloadEvent(entry, true);
		void owner
			.authorize(entry.path, entry.approval.signal)
			.catch(() => ({ decision: "deny" }))
			.then(({ decision, reason }) => {
				entry.waiting = false;
				decided.resolve();
				if (entry.state !== "progressing" || entry.stopped) return;
				if (decision === "allow") {
					item.resume();
					downloadEvent(entry, true);
					return;
				}
				entry.reason = decision === "read" ? "read" : "denied";
				// 企业扩展拒绝时带理由，随下载说明交给模型。
				if (reason) entry.denial = reason;
				item.cancel();
			});
	}

	/** 取消进行中的下载（含正在等审批的）。@param {object} entry 下载 */
	function stopDownload(entry) {
		if (entry.state !== "progressing") return;
		entry.stopped = true;
		entry.approval?.abort();
		entry.item?.cancel();
	}

	function applyBrowserBounds(record) {
		const rect = shown(record) ? bounds.rect : null;
		if (rect) {
			// 显示即算用过，休眠时不选正在看或刚看过的标签。
			record.lastUsed = Date.now();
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

	function applyAll() {
		for (const record of liveRecords()) applyBrowserBounds(record);
	}

	function initializeNetwork(session) {
		// 全应用共用一份持久分区：登录跨会话、跨重启保存，由设置里的「清除浏览数据」清空。
		const network = session.fromPartition(browserPartition);
		network.setPermissionCheckHandler(() => false);
		network.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
		network.setDisplayMediaRequestHandler((_request, callback) => callback({}));
		network.on("will-download", startDownload);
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

	function networkFor() {
		// 分区与模型请求使用同一代理设置，首次创建时套用，之后的变更经 setProxy 同步。网页与读网页可能同时第一次用到分区，
		// 共用同一次创建，代理套好之前谁都拿不到分区，第一个请求不会绕过代理。
		networkReady ??= (async () => {
			const { session } = await electron();
			network = initializeNetwork(session);
			try {
				await network.setProxy(proxy());
			} catch {
				// 保持 Chromium 默认，即跟随系统。
			}
			return network;
		})();
		return networkReady;
	}

	/** 关闭一个网页，返回网页进程解除绑定后完成的 Promise；标签本身保留。@param {object} record 网页 @returns {Promise<void>} */
	function closePage(record) {
		if (record.tab.record === record) record.tab.record = undefined;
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

	/** 新建网页前按上限让最久没用的后台标签休眠；正在显示的、有进行中 Agent 操作或下载的不休眠。 */
	function makeRoom() {
		for (;;) {
			const live = liveRecords();
			if (live.length < browserLiveLimit) return;
			const idle = live.filter(
				(record) => record.busy === 0 && !shown(record) && !record.downloads.some(({ state }) => state === "progressing"),
			);
			if (!idle.length) return;
			const oldest = idle.reduce((left, right) => (right.lastUsed < left.lastUsed ? right : left));
			// 休眠只关闭网页，保留地址与标题，切回时按原地址重新加载。
			oldest.tab.url = webAddress(oldest.contents.getURL(), true) ?? (oldest.requested || oldest.tab.url);
			void closePage(oldest);
			sendState(oldest.session);
		}
	}

	/** 打开地址，失败原因记在网页上。@param {object} record 网页 @param {string} url 已校验的地址 @returns {Promise<void>} */
	async function loadPage(record, url) {
		record.requested = url;
		record.error = "";
		const turn = ++record.navigation;
		const before = record.downloads.at(-1)?.at ?? 0;
		try {
			await record.contents.loadURL(url);
		} catch (error) {
			// 被新的跳转取代（-3）不算失败；did-fail-load 已记下的失败不重复。网址转成下载时也以 ERR_FAILED 拒绝、
			// 不发 did-fail-load，下载稍后才开始：最多等 1 秒，有下载就不算失败，没有（如返回 204）才如实报错。
			if (error?.errno !== -3 && !record.error) {
				const downloaded = () => record.downloads.some(({ at }) => at > before);
				for (let waited = 0; waited < 1000 && !downloaded(); waited += 50) await delay(50);
				// 等待期间又打开了别的网址（自己或网页发起）时不把错误记到新网页上。
				const still = turn === record.navigation && record.requested === url && record.tab.record === record;
				if (!downloaded() && still) record.error ||= "网页未能加载，请检查网址和连接。";
			}
		}
		browserState(record);
	}

	/** 网页里的新窗口：标签未满时在右边新开标签并切过去，满了在当前标签打开。 */
	async function openFromPage(record, url) {
		const entry = sessions.get(record.session);
		if (!entry || record.tab.record !== record) return;
		if (entry.tabs.length >= browserTabLimit) return loadPage(record, url);
		const tab = addTab(record.session, record.tab);
		tab.url = url;
		// 由 Agent 占用的标签打开的新标签同样归这次运行，它上面的下载照样审批。
		tab.owner = record.tab.owner;
		// 记在来源网页上：Agent 的操作据此跟到新标签，不把用户自己切换的标签当成新窗口。
		record.opened = tab.id;
		applyAll();
		sendState(record.session);
		persist();
		try {
			await loadPage(await pageFor(record.session, tab), url);
		} catch {
			// 窗口已关闭；标签保留地址，之后切回时再加载。
		}
	}

	/** 取得标签的网页，没有时新建（不加载地址）。@param {string} session 会话 ID @param {object} tab 标签 @returns {Promise<object>} 网页 */
	async function pageFor(session, tab) {
		const existing = tab.record;
		if (existing && !existing.contents.isDestroyed()) {
			existing.lastUsed = Date.now();
			return existing;
		}
		const key = `${session}\u0000${tab.id}`;
		if (opening.has(key)) return opening.get(key);
		const stamp = epoch;
		const task = (async () => {
			const { WebContentsView } = await electron();
			try {
				await cleaning;
			} catch {
				// 清除失败不影响新网页使用同一分区。
			}
			const network = await networkFor();
			// 等待期间窗口换了、标签被关掉或数据被清除，都不再建网页。
			if (stamp !== epoch || !sessions.get(session)?.tabs.includes(tab)) throw new Error(windowChange);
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
				session,
				tab,
				win,
				view,
				contents,
				error: "",
				requested: "",
				navigation: 0,
				lastUsed: Date.now(),
				busy: 0,
				// CDP 连接（第一次打开网址时建立）、最近的对话框与下次答复。
				cdp: undefined,
				dialogs: [],
				preset: null,
				// 这个网页发起的最近 10 个下载；Agent 操作期间截住的文件选择框。
				downloads: [],
				chooser: undefined,
			};
			tab.record = record;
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
			contents.setWindowOpenHandler(({ url }) => {
				const target = webAddress(url, true);
				if (target) void openFromPage(record, target);
				return { action: "deny" };
			});
			for (const event of ["did-start-loading", "did-stop-loading", "did-navigate-in-page"])
				contents.on(event, () => browserState(record));
			contents.on("did-navigate", () => {
				if (tab.record === record) tab.url = webAddress(contents.getURL(), true) ?? tab.url;
				// 下次答复只对设定时的网站有效（注入脚本同样核对），跳到别的网站时清掉。
				const origin = URL.parse(contents.getURL())?.origin;
				if (record.preset) dropPreset(record, (preset) => preset.origin !== origin);
				browserState(record);
				persist();
			});
			contents.on("page-title-updated", (_event, title) => {
				if (tab.record !== record) return;
				tab.title = String(title ?? "").slice(0, 200);
				browserState(record);
				persist();
			});
			contents.on("did-start-navigation", (event) => {
				if (event.isMainFrame && !event.isSameDocument) {
					record.requested = webAddress(event.url, true) ?? record.requested;
					record.error = "";
					// 网页进程在第一次打开网址时才建立，此时再连接；更早连接的命令会一直等待。
					if (webAddress(event.url, true)) connect(record);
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
		opening.set(key, task);
		try {
			return await task;
		} finally {
			if (opening.get(key) === task) opening.delete(key);
		}
	}

	/** 唤醒标签：没有网页时新建，并按保存的地址加载；并发唤醒共用同一次加载。@returns {Promise<object>} 网页 */
	function wake(session, tab) {
		if (tab.waking) return tab.waking;
		const task = (async () => {
			const record = await pageFor(session, tab);
			if (tab.url && !record.requested) await loadPage(record, tab.url);
			return record;
		})();
		tab.waking = task;
		const done = () => {
			if (tab.waking === task) tab.waking = undefined;
		};
		task.then(done, done);
		return task;
	}

	/** 右栏正在显示的会话若当前标签在休眠，加载它。 */
	function wakeShown() {
		const session = bounds?.rect ? bounds.session : undefined;
		const tab = session === undefined ? undefined : activeTab(session);
		if (tab && !tab.record && tab.url) void wake(session, tab).catch(() => {});
	}

	/**
	 * 新开、切换或关闭标签。新开时可带已校验的地址并立即加载。
	 * @param {string} session 会话 ID
	 * @param {"new"|"switch"|"close"} op 操作
	 * @param {string} [id] 切换或关闭的标签编号
	 * @param {string} [url] 新标签要打开的地址
	 * @param {object} [owner] Agent 的运行占用，记到新开或切到的标签上
	 * @returns {Promise<object | undefined>} 操作后的当前标签，会话没有标签时为空
	 */
	async function changeTab(session, op, id, url, owner) {
		if (op === "new") {
			const tab = addTab(session, activeTab(session));
			if (owner) tab.owner = owner;
			applyAll();
			sendState(session);
			if (url) {
				tab.url = url;
				await loadPage(await pageFor(session, tab), url);
			}
			persist();
			return tab;
		}
		const entry = sessions.get(session);
		const tab = entry?.tabs.find((item) => item.id === id);
		if (!tab || !["switch", "close"].includes(op)) throw new Error(tab ? "标签操作无效。" : `没有标签 ${id}。`);
		if (op === "switch") {
			entry.active = tab.id;
			if (owner) tab.owner = owner;
		} else {
			const index = entry.tabs.indexOf(tab);
			entry.tabs.splice(index, 1);
			if (tab.record) void closePage(tab.record);
			if (!entry.tabs.length) sessions.delete(session);
			else if (entry.active === tab.id) {
				entry.active = (entry.tabs[index] ?? entry.tabs[index - 1]).id;
				// 切到的相邻标签随即加载，同样归这次运行。
				if (owner) activeTab(session).owner = owner;
			}
		}
		applyAll();
		sendState(session);
		persist();
		wakeShown();
		return activeTab(session);
	}

	/** 保存用的标签记录：只存打开过地址的标签。@returns {object} browser-tabs.json 的内容 */
	function snapshot() {
		const saved = {};
		for (const [session, entry] of sessions) {
			const tabs = entry.tabs.filter(({ url }) => url).map(({ id, url, title }) => ({ id, url, title }));
			if (tabs.length)
				saved[session] = { active: tabs.some(({ id }) => id === entry.active) ? entry.active : tabs[0].id, tabs };
		}
		return { version: 1, sessions: saved };
	}

	/** 标签变化后约 1 秒保存一次；写入失败时等下次变化再写。 */
	function persist() {
		if (!store) return;
		dirty = true;
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => {
			try {
				saveNow();
			} catch {
				// Main 已记日志。
			}
		}, 1000);
	}

	/** 立即同步保存；读出保存的记录之前不写，避免覆盖，读完后补写。失败时抛出，标签仍算未保存。 */
	function saveNow() {
		clearTimeout(saveTimer);
		saveTimer = undefined;
		if (!store || !restored) return;
		dirty = false;
		try {
			store.writeSync(snapshot());
		} catch (error) {
			dirty = true;
			throw error;
		}
	}

	/** 第一次用到浏览器时读出上次保存的标签，全部为休眠状态。@returns {Promise<void>} 读取完成 */
	function ensureLoaded() {
		loaded ??= (async () => {
			const saved = await store?.read().catch(() => undefined);
			const list = saved?.version === 1 && saved.sessions && typeof saved.sessions === "object" ? saved.sessions : {};
			for (const [session, value] of Object.entries(list)) {
				// 已删除的会话不再恢复；读取期间界面已新开的标签优先。
				if (sessions.has(session) || !known(session) || !Array.isArray(value?.tabs)) continue;
				const tabs = [];
				for (const item of value.tabs) {
					const url = webAddress(item?.url, true);
					if (!url || !/^t\d{1,6}$/.test(item.id) || tabs.some(({ id }) => id === item.id)) continue;
					tabs.push({ id: item.id, url, title: typeof item.title === "string" ? item.title.slice(0, 200) : "" });
					if (tabs.length === browserTabLimit) break;
				}
				if (!tabs.length) continue;
				const serial = Math.max(...tabs.map(({ id }) => Number(id.slice(1)))) + 1;
				const active = tabs.some(({ id }) => id === value.active) ? value.active : tabs[0].id;
				sessions.set(session, { tabs, active, serial });
				sendState(session);
			}
			restored = true;
			if (dirty) persist();
		})();
		return loaded;
	}

	return {
		/** 代理设置变更后同步到已创建的浏览器分区。@param {object} config Electron 代理配置 @returns {Promise<void>} */
		async setProxy(config) {
			await network?.setProxy(config);
		},
		/**
		 * 读网页用的分区，就是右栏浏览器的持久分区，请求与渲染都带着这里的登录。
		 * 正在清除浏览数据时等清除完成，清除期间发起的读取不会用到旧登录。
		 * @returns {Promise<object>} Electron 会话
		 */
		async browserSession() {
			try {
				await cleaning;
			} catch {
				// 清除失败不影响继续使用同一分区。
			}
			return networkFor();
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
				workspace,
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
		/** 终端是不是开在这个目录里。@param {string} root 工作区目录 @returns {boolean} 是否 */
		terminalIn: (root) => terminal?.workspace.root === root,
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
			await ensureLoaded();
			requireCurrent(session);
			const tab = activeTab(session) ?? addTab(session);
			const record = await pageFor(session, tab);
			requireCurrent(session);
			if (tab.record !== record) throw new Error(windowChange);
			await loadPage(record, url);
			persist();
		},
		browserAction(session, action) {
			requireCurrent(session);
			if (!["back", "forward", "reload"].includes(action)) throw new Error("浏览器动作无效。");
			const tab = activeTab(session);
			const record = tab?.record;
			if (!record || record.contents.isDestroyed()) {
				if (action === "reload" && tab?.url) void wake(session, tab).catch(() => {});
				return;
			}
			const { contents } = record;
			record.error = "";
			record.lastUsed = Date.now();
			if (action === "reload") contents.reload();
			if (action === "back" && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
			if (action === "forward" && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
		},
		/**
		 * 用户在标签条上新开、切换或关闭标签。
		 * @param {string} session 会话 ID
		 * @param {"new"|"switch"|"close"} op 操作
		 * @param {string} [id] 切换或关闭的标签编号
		 * @returns {Promise<void>} 完成
		 */
		async browserTab(session, op, id) {
			requireCurrent(session);
			await ensureLoaded();
			requireCurrent(session);
			await changeTab(session, op, id);
		},
		/**
		 * 用户在提示条上设定当前标签下一次对话框的答复。
		 * @param {string} session 会话 ID
		 * @param {boolean} accept 为真时下次 confirm 选确定、prompt 填 text；为假时恢复默认取消
		 * @param {string} [text] prompt 要填的文字
		 * @returns {Promise<void>} 网页已收到
		 */
		async browserDialog(session, accept, text) {
			requireCurrent(session);
			const preset = dialogPreset(accept, text);
			const record = activeTab(session)?.record;
			if (!record || record.contents.isDestroyed()) throw new Error("请先打开网页。");
			await presetDialog(record, preset);
		},
		/**
		 * 用户在下载条上取消下载，或打开下载所在的文件夹。
		 * @param {string} session 会话 ID
		 * @param {string} id 下载编号
		 * @param {"cancel"|"reveal"} op 操作
		 * @returns {Promise<void>} 完成
		 */
		async browserDownload(session, id, op) {
			requireCurrent(session);
			const entry = downloads.get(id);
			if (entry?.session !== session) throw new Error("这个下载已不在列表中。");
			if (op === "cancel") stopDownload(entry);
			else if (op === "reveal" && entry.state === "completed") (await electron()).shell.showItemInFolder(entry.path);
			else throw new Error("下载操作无效。");
		},
		browserBounds(session, value) {
			requireCurrent(session);
			const rect = layoutBounds(desktopWindow(), value);
			bounds = { session, rect };
			applyAll();
			// 第一次显示浏览器时读出保存的标签；显示的会话当前标签在休眠时加载它。
			void ensureLoaded().then(() => {
				applyAll();
				wakeShown();
			});
		},
		/**
		 * Agent 用：取得会话当前标签的网页，没有标签时新开一个空白标签，休眠时唤醒；不要求是当前选中的会话。
		 * 标签记下运行占用：这次运行进行期间，标签上的下载归 Agent，按工作区写入审批；运行停止后归用户。
		 * @param {string} session 会话 ID
		 * @param {{active: () => boolean, planned: boolean, readOnly: () => boolean, authorize: (path: string, signal: AbortSignal) => Promise<{decision: string, reason?: string}>}} [owner]
		 *   运行占用：运行是否仍在进行、是否计划消息、会话当前是否只读、下载的写入审批（返回 allow、deny 或 read）
		 * @returns {Promise<object>} 网页（contents、view 与状态）
		 */
		agentPage(session, owner) {
			if (typeof session !== "string" || !session) throw new Error("只有会话可以操作浏览器。");
			return ensureLoaded().then(() => {
				let tab = activeTab(session);
				if (!tab) {
					tab = addTab(session);
					sendState(session);
				}
				// 已停止的运行（取消后才轮到这里）不再登记，不会盖掉之后的运行。
				if (owner?.active()) tab.owner = owner;
				return wake(session, tab);
			});
		},
		/**
		 * Agent 用：列出会话的标签。
		 * @param {string} session 会话 ID
		 * @returns {Promise<{id: string, title: string, url: string, active: boolean, sleeping: boolean}[]>} 标签
		 */
		async agentTabs(session) {
			await ensureLoaded();
			const tab = activeTab(session);
			return (sessions.get(session)?.tabs ?? []).map((item) => ({
				id: item.id,
				title: item.title,
				url: item.record ? (webAddress(item.record.contents.getURL(), true) ?? item.url) : item.url,
				active: item === tab,
				sleeping: !item.record && Boolean(item.url),
			}));
		},
		/**
		 * Agent 用：新开、切换或关闭标签，返回操作后当前标签的网页（唤醒），会话没有标签时为空。
		 * @param {string} session 会话 ID
		 * @param {"new"|"switch"|"close"} op 操作
		 * @param {string} [id] 切换或关闭的标签编号
		 * @param {string} [url] 新标签要打开的已审批地址
		 * @param {object} [owner] 运行占用（见 agentPage），记到新开或切到的标签上
		 * @returns {Promise<object | undefined>} 网页
		 */
		async agentTab(session, op, id, url, owner) {
			await ensureLoaded();
			const tab = await changeTab(session, op, id, url && webAddress(url, true), owner?.active() ? owner : undefined);
			// Agent 改动标签时右栏跟过去（用户正看这个会话时）。
			send({ kind: "native-panel", panel: "browser", type: "reveal", session });
			return tab ? wake(session, tab) : undefined;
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
		/**
		 * Agent 用：设定网页下一次对话框的答复，用一次后恢复默认取消。
		 * @param {object} record agentPage 给出的网页
		 * @param {boolean} accept 为真时下次 confirm 选确定、prompt 填 text；为假时恢复默认取消
		 * @param {string} [text] prompt 要填的文字
		 * @param {string} origin 批准设定时网页所在的网站
		 * @returns {Promise<void>} 网页已收到
		 */
		async agentDialog(record, accept, text, origin) {
			await presetDialog(record, dialogPreset(accept, text), origin);
		},
		/** Agent 用：打开已审批的地址。@param {object} record 网页 @param {string} url 地址 @returns {Promise<void>} */
		agentLoad(record, url) {
			const target = webAddress(url, true);
			if (!target) throw new Error("请提供 HTTP 或 HTTPS 网页地址。");
			return loadPage(record, target);
		},
		/**
		 * 隐藏全部网页（企业登录关卡关上时：原生视图盖在页面之上，页面的遮罩挡不住）。网页与终端都留着，
		 * 页面回到开放后重新报位置再显示。@returns {void}
		 */
		hide() {
			bounds = undefined;
			applyAll();
		},
		/** 切换会话：结束终端，网页保留在后台。@returns {void} */
		switchSession() {
			finishTerminal();
			bounds = undefined;
			applyAll();
		},
		/** 会话删除（已保存）后关闭它的全部标签，稍后保存；重启读取时也会剔除已删除的会话。@param {string} session 会话 ID @returns {Promise<void>} 读出记录并排好保存 */
		closeSession(session) {
			const entry = sessions.get(session);
			if (entry) {
				sessions.delete(session);
				for (const { record } of entry.tabs) if (record) void closePage(record);
			}
			// 重启后还没用过浏览器时记录尚未读出：先读（按 known 剔除已删除的会话）再保存，文件里不留它的网址。
			return ensureLoaded().then(persist);
		},
		/** 关闭全部网页、清掉标签记录，再清空登录、存储、授权与缓存。@returns {Promise<void>} */
		async clearBrowserData() {
			// 读取保存记录期间清除时，等读完再清，避免读出的旧标签在清除之后才出现。
			await ensureLoaded();
			const affected = [...sessions.keys()];
			opening.clear();
			const closing = Promise.all(liveRecords().map(closePage));
			sessions.clear();
			for (const session of affected) sendState(session);
			let failed;
			try {
				saveNow();
			} catch (error) {
				failed = error;
			}
			cleaning = closing.then(async () => {
				// 读网页的隐藏窗口不是标签，同样用这个分区：先停下，免得登录后的网页在清除后继续运行、把存储写回来。
				await beforeClear();
				const target = await networkFor();
				await target.closeAllConnections();
				await Promise.all([target.clearStorageData(), target.clearAuthCache(), target.clearCache()]);
			});
			await cleaning;
			// 登录与缓存照常清掉；标签记录没删掉时如实报告，否则重启会恢复这些地址。
			if (failed) throw new Error(`浏览数据已清除，但标签记录没能删除：${failed.message}`);
		},
		/** 窗口关闭或页面进程结束：结束终端，关闭全部网页（标签转为休眠），同步保存标签。@returns {void} */
		close() {
			epoch++;
			bounds = undefined;
			finishTerminal();
			opening.clear();
			// 退出时取消进行中的下载，Chromium 清理没下完的中间文件。
			for (const entry of downloads.values()) stopDownload(entry);
			for (const record of liveRecords()) {
				record.tab.url = webAddress(record.contents.getURL(), true) ?? (record.requested || record.tab.url);
				void closePage(record);
			}
			// 最后保存一次；读出保存的记录之前没有可保存的变化。
			try {
				saveNow();
			} catch {
				// Main 已记日志。
			}
		},
	};
}
