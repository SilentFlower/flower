/**
 * 插件交互入口在主进程这一侧（页面里的登记见 ui/kernel/entries.js）：
 * - 通用右键菜单向页面要插件条目：页面报来有条目的目标种类，没有相应种类时照旧立即弹出；有时发 menu-target，最多等 150 毫秒；
 * - 系统通知：免打扰、每个插件每分钟 5 条、窗口在前台（交回页面改成提示条）与系统不支持时不发，标题写成「插件名：标题」；
 * - 托盘菜单的插件条目：按插件分组，组间分隔。
 * 页面重新加载、崩溃或窗口关闭时 reset 清空，新页面按需重报。
 */
import { pluginMenuItems } from "./context-menu.mjs";

const menuWait = 150;
const nativeKinds = new Set(["link", "selection", "composer", "message"]);
const noticeLimit = 5;
const noticeWindow = 60_000;
const pageId = /^[a-z0-9][a-z0-9-]{0,63}$/;
const trayPerPlugin = 5;

/**
 * 托盘菜单：打开 / 插件条目（按插件分组，组间分隔）/ 退出。
 * @param {{product: string, open: () => void, quit: () => void, items: {key: string, label: string, group: string}[], choose: (key: string) => void}} options 菜单内容
 * @returns {Electron.MenuItemConstructorOptions[]} 菜单项
 */
export function trayTemplate({ product, open, quit, items, choose }) {
	const groups = [];
	for (const item of items) {
		if (groups.at(-1)?.[0].group === item.group) groups.at(-1).push(item);
		else groups.push([item]);
	}
	return [
		// 托盘属于系统层面，两项都用产品名（原先「退出」写的是短名，与「打开」不一致）。
		{ label: `打开 ${product}`, click: open },
		{ type: "separator" },
		...groups.flatMap((group) => [
			...group.map(({ key, label }) => ({ label, click: () => choose(key) })),
			{ type: "separator" },
		]),
		{ label: `退出 ${product}`, click: quit },
	];
}

/**
 * 主进程一侧的插件交互入口状态。
 * @param {{send: (message: object) => void, wait?: number, now?: () => number}} options 发给页面的消息；等待页面的毫秒数与时钟（测试用）
 * @returns {object} 菜单、通知与托盘的操作
 */
export function createPluginEntries({ send, wait = menuWait, now = Date.now }) {
	let kinds = new Set();
	let token = 0;
	// 在等页面交回条目的那次菜单：{ token, resolve, timer }。
	let pending;
	let trayItems = [];
	// 插件 id → 最近一分钟里发出（或改成提示条）的时刻。随进程结束，页面重载不清零。
	const sent = new Map();

	/**
	 * 结束在等的那次菜单。
	 * @param {unknown} items 页面交回的条目；超时为空列表（只弹内置条目）；被新的右键或页面换了作废时为 null（不再弹出）
	 * @returns {void}
	 */
	function settle(items) {
		const current = pending;
		pending = undefined;
		if (!current) return;
		clearTimeout(current.timer);
		current.resolve(items);
	}

	return Object.freeze({
		/**
		 * 页面报来有插件条目的目标种类（链接、选中文字、输入框、消息），整份替换。
		 * @param {unknown} list 种类 @returns {void}
		 */
		kinds(list) {
			if (!Array.isArray(list) || !list.every((kind) => nativeKinds.has(kind))) throw new Error("菜单目标种类无效");
			kinds = new Set(list);
		},

		/**
		 * 通用右键菜单要不要向页面要插件条目。没有可能用到的种类时返回 undefined，调用方照旧立即弹出。
		 * 新的右键（不论这次要不要等）作废上一次还没等到的：那次不再弹出，迟到的条目也不再收。
		 * @param {{x: number, y: number, isEditable?: boolean, linkURL?: string, selectionText?: string}} params 右键参数
		 * @param {boolean} separate 前面是否有内置条目（有才加分隔线）
		 * @returns {Promise<Electron.MenuItemConstructorOptions[] | null> | undefined} 插件条目，最多等 150 毫秒；被作废时为 null
		 */
		menu(params, separate) {
			settle(null);
			const wanted = params.isEditable
				? kinds.has("composer")
				: kinds.has("message") ||
					(kinds.has("link") && Boolean(params.linkURL)) ||
					(kinds.has("selection") && Boolean(params.selectionText?.trim()));
			if (!wanted) return;
			const current = ++token;
			return new Promise((resolve) => {
				pending = { token: current, resolve, timer: setTimeout(() => pending?.token === current && settle([]), wait) };
				send({
					kind: "menu-target",
					token: current,
					x: params.x,
					y: params.y,
					linkURL: String(params.linkURL ?? ""),
					selectionText: String(params.selectionText ?? ""),
					isEditable: Boolean(params.isEditable),
				});
			}).then((items) =>
				items === null
					? null
					: pluginMenuItems(items, (key) => send({ kind: "plugin-menu", token: current, key }), separate),
			);
		},

		/**
		 * 页面交回某次菜单的插件条目；不是在等的那次（已超时、又右键了）就丢掉。
		 * @param {unknown} answer 菜单编号 @param {unknown} items 条目 @returns {void}
		 */
		items(answer, items) {
			if (pending && pending.token === answer) settle(items);
		},

		/**
		 * 插件发系统通知。免打扰的会话不发、不计数；每个插件每分钟最多 5 条（改成页面提示条的也算）。
		 * @param {{id: string, name: string}} plugin 生效中的插件（名字取主进程的记录）
		 * @param {unknown} options 页面交来的 { title?, body, session?, page? }
		 * @param {{focused: () => boolean, muted: (id: string) => boolean, supported: () => boolean, show: (title: string, body: string, activate: () => void) => void}} env 窗口与通知
		 * @returns {{shown: boolean, reason?: "focused" | "muted" | "limited" | "unsupported"}} 是否发出与原因
		 */
		notify(plugin, options, env) {
			const { title = "", body, session, page } = options ?? {};
			if (
				typeof title !== "string" ||
				[...title].length > 64 ||
				typeof body !== "string" ||
				!body.trim() ||
				[...body].length > 200 ||
				(session !== undefined && typeof session !== "string") ||
				(page !== undefined && (typeof page !== "string" || !pageId.test(page)))
			)
				throw new Error("通知内容无效");
			if (session !== undefined && env.muted(session)) return { shown: false, reason: "muted" };
			const recent = (sent.get(plugin.id) ?? []).filter((at) => now() - at < noticeWindow);
			sent.set(plugin.id, recent);
			if (recent.length >= noticeLimit) return { shown: false, reason: "limited" };
			recent.push(now());
			if (env.focused()) return { shown: false, reason: "focused" };
			if (!env.supported()) return { shown: false, reason: "unsupported" };
			// 标题前加插件名，插件冒充不了 Flower 或别的插件；点击回到工作台后再打开会话或插件自己的页面。
			// 通知可能在通知中心留很久：带上插件 id，页面在点击时复核页面仍归它（停用后别的插件可能登记了同名页面）。
			env.show(title.trim() ? `${plugin.name}：${title.trim()}` : plugin.name, body.trim(), () => {
				if (session !== undefined) send({ kind: "focus-session", id: session });
				else if (page !== undefined) send({ kind: "plugin-page", page, plugin: plugin.id });
			});
			return { shown: true };
		},

		/**
		 * 页面交来全部托盘条目（整份替换，空列表即清空）。
		 * @param {unknown} items { key, label, group } 列表，同组相邻 @returns {void}
		 */
		tray(items) {
			const valid =
				Array.isArray(items) &&
				items.every(
					(item) =>
						typeof item?.key === "string" &&
						item.key.length <= 32 &&
						typeof item.label === "string" &&
						item.label.length <= 120 &&
						typeof item.group === "string" &&
						item.group.length <= 64,
				) &&
				[...Map.groupBy(items, ({ group }) => group).values()].every((group) => group.length <= trayPerPlugin);
			if (!valid) throw new Error("托盘条目无效");
			trayItems = items.map(({ key, label, group }) => ({ key, label, group }));
		},

		/** 当前的托盘条目。@returns {{key: string, label: string, group: string}[]} 条目 */
		trayItems: () => trayItems,

		/**
		 * 页面换了：清空目标种类、作废在等的菜单（不再弹出）、清空托盘条目。
		 * @returns {boolean} 是否清掉了托盘条目（清掉了才要重建托盘菜单）
		 */
		reset() {
			kinds = new Set();
			settle(null);
			const had = trayItems.length > 0;
			trayItems = [];
			return had;
		},
	});
}
