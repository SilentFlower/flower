/**
 * 操作电脑的驱动子进程（utilityProcess 入口）：加载 Cua Driver，只把 Main 的请求转成驱动调用，没有业务判断。
 * 单独一个进程：读别的软件的界面可能卡死或崩溃，Main 到时直接结束它，工作台不受影响。
 * 只用后台方式（background）：不切换前台窗口、不移动鼠标；做不到的由驱动拒绝，不自动改用前台。
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pageFlow } from "./computer-agent.mjs";

// 驱动把动态库路径直接交给系统加载，系统读不了 app.asar 里的文件：安装包把它整个放在归档外，从真实目录导入。
const packed = "/app.asar/";
const entry = import.meta.url.includes(packed)
	? new URL("../node_modules/@trycua/cua-driver/dist/index.js", import.meta.url).href.replace(
			packed,
			"/app.asar.unpacked/",
		)
	: "@trycua/cua-driver";
// macOS 15 起，软件第一次直接截屏时系统会再问一次。驱动发现还没问过就跳过截图，要用户去跑它自己的命令行；
// 嵌入时没有那个命令行，系统永远不会问，也就永远截不到。让它照常截，由系统弹出那次询问，用户选过「允许」就不再出现。
process.env.CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT = "1";
const { CuaDriver, ListWindowsInput } = await import(entry);

const driver = CuaDriver.create(undefined);

/** 驱动的 bigint 编号换成数字才能放进 JSON。@param {unknown} value 值 @returns {number | undefined} 数字 */
const number = (value) => (value === undefined || value === null ? undefined : Number(value));

/** 网页控件助手（computer-helper，仅 Windows），第一次用到时启动，在本进程结束后自己退出。 */
let helper;

/** 问助手一件事，没在运行就先启动。@param {object} request 请求 @returns {Promise<object>} 答复 */
const ask = (request) => {
	helper ??= startHelper();
	return helper.ask(request);
};

/** 启动网页控件助手。@returns {{ask: (request: object) => Promise<object>}} 一次一个请求；它退出后为空，下次重新启动 */
function startHelper() {
	// detached：否则系统会在本进程结束时把它一起杀掉，它来不及恢复被锁住的窗口（见 act）。它读到输入结束后自己退出。
	const child = spawn(process.argv[2], [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, detached: true });
	let waiting;
	const end = (message) => {
		if (helper === started) helper = undefined;
		waiting?.reject(new Error(message));
		waiting = undefined;
	};
	const started = {
		ask: (request) =>
			new Promise((resolve, reject) => {
				waiting = { resolve, reject };
				child.stdin.write(`${JSON.stringify(request)}\n`);
			}),
	};
	child.on("error", () => end("网页里的这一步没有执行：操作网页的助手程序打不开，可能被安全软件拦下了。请让用户检查。"));
	// 请求已经交出去：是没做还是做完才退出，这里分不清。
	child.on("exit", () => end("操作网页的助手程序中途退出了，这一步可能已经生效。请先重新 read 再决定，不要直接重做。"));
	// 写不进去说明它已经退出，由上面两处收尾。
	child.stdin.on("error", () => {});
	createInterface({ input: child.stdout }).on("line", (line) => {
		const { resolve } = waiting ?? {};
		waiting = undefined;
		resolve?.(JSON.parse(line));
	});
	return started;
}

const methods = {
	/** 列出桌面上的窗口。@returns {Promise<object[]>} 窗口 */
	async windows() {
		const { windows } = await driver.listWindows(ListWindowsInput.new({}));
		return windows.map((item) => ({
			pid: item.pid,
			id: number(item.windowId),
			app: item.appName,
			title: item.title,
			order: number(item.zIndex) ?? -1,
			visible: item.isOnScreen && item.minimized !== true,
			minimized: item.minimized === true,
			width: item.bounds.width,
			height: item.bounds.height,
		}));
	},
	/**
	 * 读一个窗口的界面结构，可带截图。密码框的值在这里就去掉，不出子进程。
	 * 走 callTool 而不是带类型的 getWindowState：Mac 的密码框只写在 subrole 里，后者不给这个字段。
	 * Windows 上先请助手让窗口能在后台读：最小化的不激活地还原到最后面，被挡住的网页类窗口恢复画面。助手起不来时照常读。
	 * @param {{pid: number, id: number, tree: boolean, image: boolean}} input 窗口与要读什么
	 * @returns {Promise<object>} 元素、只读文字、网页内容的先后顺序与截图（PNG 的 base64）
	 */
	async read({ pid, id, tree, image }) {
		const woken = process.argv[2] ? await ask({ method: "wake", window: id }).catch(() => undefined) : undefined;
		const began = Date.now();
		const reply = await driver.callTool(
			"get_window_state",
			JSON.stringify({
				pid,
				window_id: id,
				include_accessibility_tree: tree,
				include_screenshot: image,
				tree_format: "both",
				// 驱动默认只读 1 秒，Excel 读不完（实测约 2.5 秒）。
				timeout_ms: 5000,
				max_elements: 2000,
			}),
		);
		if (reply.isError || !reply.structuredJson) throw new Error(reply.text || "没有读到这个窗口。");
		const state = JSON.parse(reply.structuredJson);
		return {
			title: state.window_title ?? "",
			elements: (state.elements ?? []).map((item) => {
				const password = item.is_password === true || [item.role, item.subrole].includes("AXSecureTextField");
				return {
					token: item.element_token,
					role: item.role,
					name: item.label ?? "",
					value: password ? "" : (item.value ?? ""),
					id: item.automation_id ?? "",
					index: item.element_index,
					parent: item.parent_index,
					depth: item.depth,
					enabled: item.enabled !== false,
					selected: item.selected === true,
					password,
					// 网页内容要另走一条路（见 web），这几项只给它用。
					web: item.in_web_content === true,
					frame: item.frame,
					editable: item.actions?.includes("text") === true,
					scrolls: item.actions?.includes("scroll") === true,
				};
			}),
			texts: (state.observations ?? []).map((item) => item.label || item.value || ""),
			flow: pageFlow(state),
			truncated: state.truncated === true,
			degraded: state.degraded === true ? String(state.degraded_reason ?? "") : "",
			// 驱动只看窗口有没有被盖住就说内容可能是旧的；画面已经恢复时内容是新的。
			awake: woken?.asleep !== true && woken !== undefined,
			restored: woken?.restored === true,
			// 读取本身用的毫秒数，不含上面唤醒窗口的时间：唤醒要零点几秒到一秒，算进去会把网页类窗口当成读得慢的软件。
			took: Date.now() - began,
			image: reply.images[0]?.dataBase64,
			// 截图上的位置换算到屏幕要用：窗口在屏幕上的位置（驱动只随截图给）与截图缩小的比例。
			bounds: state.window_bounds,
			...(reply.images[0] && {
				shot: { width: state.screenshot_width, height: state.screenshot_height, scale: state.frame_scale || 1 },
			}),
			// 没截到的原因：Windows 给文字，Mac 给带 reason 的对象。
			imageError: String(state.screenshot_error?.reason ?? state.screenshot_error?.code ?? state.screenshot_error ?? ""),
		};
	},
	/**
	 * 执行一个动作。
	 * 驱动在网页类窗口里填写和滚动时会先把窗口禁用几十毫秒，免得它跳到前台；这时本进程被停掉，窗口就一直点不动、打不了字。
	 * 所以先请助手看着这个窗口，本进程一没它就恢复。助手起不来时照常执行：表格之类的软件本来用不到它。
	 * @param {{tool: string, args: object, window: number}} input 驱动工具名、参数与目标窗口
	 * @returns {Promise<{refused?: string, code?: string}>} 被驱动拒绝时带原因与代码
	 */
	async act({ tool, args, window }) {
		const guard = async (id) => {
			if (process.argv[2] && (tool === "set_value" || tool === "scroll"))
				await ask({ method: "guard", window: id }).catch(() => {});
		};
		// Mac 的 set_value 本来就只在后台写，不认 delivery_mode，多带会被当成无效参数拒绝。
		const mode = tool === "set_value" && process.platform === "darwin" ? {} : { delivery_mode: "background" };
		await guard(window);
		const reply = await driver.callTool(tool, JSON.stringify({ ...args, ...mode })).finally(() => guard(0));
		return reply.isError ? { refused: String(reply.text ?? "").slice(0, 600), code: reply.errorCode } : {};
	},
	/**
	 * 触发网页类窗口里的控件（仅 Windows）。驱动对它们只会按坐标投递点击：下拉选项在另一个弹出窗口里，点不到；
	 * 滚出可见范围的控件会点到那个位置上别的东西。
	 * gesture 是在画面的某个位置单击、双击、右键、长按或拖动（屏幕像素）；不是网页类窗口时答复为空，由调用方改走驱动。
	 * fill 填写被完全挡住的窗口里的输入框：驱动这时一律拒绝。
	 * @param {{method: "press" | "choose" | "key" | "gesture" | "fill", window: number, role?: string, name?: string, automationId?: string, frame?: object, text?: string, key?: string, clicked?: boolean, kind?: string, from?: object, to?: object, duration?: number}} request 控件与动作；clicked 为下拉框或输入框已经点过
	 * @returns {Promise<{done?: boolean, opened?: boolean, menu?: boolean}>} done 已执行；menu 右键弹出了浏览器自带的菜单、已经收起；opened 点开了但读不到选项；都没有时要按位置点，控件已露出来
	 */
	async web(request) {
		if (!process.argv[2]) throw new Error("网页里的这一步没有执行：缺少操作网页的助手程序。");
		const { error, ...reply } = await ask(request);
		if (error) throw new Error(error);
		return reply;
	},
};

process.parentPort.on("message", async ({ data }) => {
	const { id, method, args } = data;
	try {
		process.parentPort.postMessage({ id, result: await methods[method](args) });
	} catch (error) {
		process.parentPort.postMessage({ id, error: String(error?.message ?? error).slice(0, 600) });
	}
});
