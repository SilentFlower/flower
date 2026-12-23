/**
 * 交互入口：插件的右键菜单条目（ctx.menus）、托盘菜单条目（ctx.tray）与系统通知（ctx.notify）。快捷键见 ui/shortcuts.js。
 * 右键菜单保持原生菜单（剪切、粘贴的可用状态只在主进程的右键参数里）：
 * - 渲染层自己弹的菜单（回复选区、路径、会话行）由调用方按目标取条目（items）带上，选中后交回 run；
 * - 主进程弹的通用菜单（消息、链接、输入框与其余选中文字）由主进程发 menu-target 来要，这里按点到的元素定目标、
 *   算 when 后经 plugin-menu-items 交回，主进程最多等 150 毫秒；没有这几类条目时主进程照旧直接弹出，零等待。
 * 条目只对最近一次菜单有效：点了旧菜单留下的条目不执行。设计见任务 12-23-desktop-ui-open-2 的 design.md 3.4。
 */
window.flowerEntries = (() => {
	const host = window.flower?.plugins;
	const targets = ["message", "selection", "link", "composer", "session", "file"];
	// 主进程弹的通用菜单里会出现的目标；会话行与路径的菜单由渲染层自己带条目。
	const native = ["link", "selection", "composer", "message"];
	const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
	const menuLimit = 8;
	const titleLimit = 40;
	const trayLimit = 5;
	const menus = [];
	const trays = [];
	let serial = 0;
	// 最近一次菜单的条目：key → { 登记, 目标 }。token 是主进程菜单的编号，渲染层自己弹的菜单没有。
	let current = { token: undefined, runs: new Map() };
	let kindsKey = "";
	let trayKey = "[]";
	let publishing = false;

	/** 页面是否已登记且归这个插件（通知点击时复核）。@param {string} page 页面 @param {string} plugin 插件 id @returns {boolean} 是否 */
	const pageOf = (page, plugin) => Boolean(plugin) && window.flowerManagement?.owner(page) === plugin;

	/** 插件回调出错只告警（同步抛错与被拒绝的 Promise 都算）。@param {string} what 说明 @param {() => unknown} call 回调 @returns {void} */
	function guarded(what, call) {
		const fail = (error) => console.warn(what, error);
		try {
			call()?.catch?.(fail);
		} catch (error) {
			fail(error);
		}
	}

	/**
	 * 核对登记的公共部分：id、标题、order 与回调。
	 * @param {object} item 登记 @param {object[]} list 已有登记 @param {{id: string}} plugin 插件 @param {string} what 名称
	 * @param {string} callback 回调名 @returns {string} 去掉首尾空白的标题
	 */
	function check(item, list, plugin, what, callback) {
		if (typeof item.id !== "string" || !idPattern.test(item.id))
			throw new Error(`${what} id 只能用小写字母、数字与连字符`);
		if (list.some((entry) => entry.plugin.id === plugin.id && entry.id === item.id))
			throw new Error(`${what}「${item.id}」已登记`);
		const title = String(item.title ?? "").trim();
		if (!title || [...title].length > titleLimit) throw new Error(`${what}要有标题 title，最多 ${titleLimit} 字`);
		if (item.order !== undefined && !Number.isFinite(item.order)) throw new Error(`${what}的 order 要是数字`);
		if (typeof item[callback] !== "function") throw new Error(`${what}要提供 ${callback}`);
		return title;
	}

	/**
	 * 同一轮里的多次登记合并成一次上报：主进程菜单要等的目标种类、托盘条目。页面重新加载时主进程先清空，新页面按需重报。
	 * @returns {void}
	 */
	function publish() {
		if (publishing || !host) return;
		publishing = true;
		queueMicrotask(() => {
			publishing = false;
			const kinds = native.filter((kind) => menus.some((entry) => entry.target === kind));
			if (kinds.join() !== kindsKey) {
				kindsKey = kinds.join();
				host.menuKinds(kinds).catch((error) => console.warn("插件菜单没能交给主进程", error));
			}
			// 托盘按插件分组（插件按首次登记的先后），组内按 order；主进程在组间加分隔线。
			const owners = [...new Set(trays.map((entry) => entry.plugin.id))];
			const items = [...trays]
				.sort(
					(a, b) => owners.indexOf(a.plugin.id) - owners.indexOf(b.plugin.id) || a.order - b.order || a.serial - b.serial,
				)
				.map(({ key, title, plugin }) => ({ key, label: `${title} · ${plugin.name}`, group: plugin.id }));
			if (JSON.stringify(items) === trayKey) return;
			trayKey = JSON.stringify(items);
			host.tray(items).catch((error) => console.warn("插件托盘条目没能交给主进程", error));
		});
	}

	/**
	 * 取一次菜单的插件条目，同时作废上一次菜单的条目。同一菜单可有多个目标（链接、选中文字与所在的消息），按目标先后、
	 * 目标内按 order 排；when 出错按不显示；超过 8 条时截掉后面的并告警。
	 * @param {object[]} list 目标 @param {number} [token] 主进程菜单编号
	 * @returns {{key: string, label: string}[]} 条目，标题后标插件名
	 */
	function items(list, token) {
		const runs = new Map();
		current = { token, runs };
		const found = [];
		for (const target of list) {
			const frozen = Object.freeze({ ...target });
			const matched = menus
				.filter((entry) => entry.target === target.kind)
				.sort((a, b) => a.order - b.order || a.serial - b.serial);
			for (const entry of matched) {
				try {
					if (entry.when && !entry.when(frozen)) continue;
				} catch (error) {
					console.warn(`插件「${entry.plugin.name}」的菜单条目「${entry.title}」判断出错，不显示`, error);
					continue;
				}
				found.push({ entry, target: frozen });
			}
		}
		if (found.length > menuLimit)
			console.warn(`右键菜单的插件条目超过 ${menuLimit} 条，后面 ${found.length - menuLimit} 条没有显示`);
		return found.slice(0, menuLimit).map(({ entry, target }) => {
			const key = String(++serial);
			runs.set(key, { entry, target });
			return { key, label: `${entry.title} · ${entry.plugin.name}` };
		});
	}

	/**
	 * 执行用户在菜单里选中的插件条目。只认最近一次菜单，执行后作废；菜单弹出后条目已注销（插件停用、开发中热重载）的不执行，
	 * 免得调用已释放作用域里的旧代码。
	 * @param {string} key 条目 @param {number} [token] 主进程菜单编号 @returns {boolean} 是否执行
	 */
	function run(key, token) {
		const chosen = current.token === token ? current.runs.get(key) : undefined;
		if (!chosen || !menus.includes(chosen.entry)) return false;
		current = { token: undefined, runs: new Map() };
		const { entry, target } = chosen;
		guarded(`插件「${entry.plugin.name}」的菜单条目「${entry.title}」出错`, () => entry.onClick(target));
		return true;
	}

	/**
	 * 主进程菜单的目标：输入框里只有 composer；其余按链接、选中文字、所在的消息依次给出。
	 * 回复里的 Markdown 链接 href 是 #，真实地址在 data-markdown-url 上。
	 * @param {{x: number, y: number, linkURL?: string, selectionText?: string, isEditable?: boolean}} request 右键参数
	 * @returns {object[]} 目标
	 */
	function nativeTargets({ x, y, linkURL, selectionText, isEditable }) {
		const element = document.elementFromPoint(x, y);
		if (isEditable)
			return element?.closest("#composer")
				? [{ kind: "composer", text: document.getElementById("prompt")?.value ?? "" }]
				: [];
		const list = [];
		const markdown = element?.closest("a[data-markdown-url]");
		const url = markdown?.dataset.markdownUrl || linkURL;
		if (url) list.push({ kind: "link", url: String(url), text: (element?.closest("a")?.textContent ?? "").trim() });
		const text = String(selectionText ?? "").trim();
		if (text) {
			const range = getSelection()?.rangeCount ? getSelection().getRangeAt(0) : undefined;
			const origin = window.flowerMessages?.at(range?.commonAncestorContainer ?? element);
			list.push({
				kind: "selection",
				text,
				...(origin && { surface: origin.surface, turnId: origin.turnId }),
				...(origin?.sessionId && { sessionId: origin.sessionId }),
				...(origin?.groupId && { groupId: origin.groupId }),
			});
		}
		const message = window.flowerMessages?.at(element);
		if (message) list.push({ kind: "message", ...message });
		return list;
	}

	window.flower?.subscribe((message) => {
		if (message?.kind === "menu-target") {
			let found = [];
			try {
				found = items(nativeTargets(message), message.token);
			} catch (error) {
				console.warn("插件菜单的目标没能确定", error);
			}
			host.menuItems(message.token, found).catch(() => {});
		} else if (message?.kind === "plugin-menu") run(String(message.key), message.token);
		else if (message?.kind === "plugin-tray") {
			const entry = trays.find(({ key }) => key === message.key);
			if (entry) guarded(`插件「${entry.plugin.name}」的托盘条目「${entry.title}」出错`, entry.onClick);
		}
		// 点了插件的系统通知：页面仍归发通知的插件时打开；停用后页面不在、或别的插件登记了同名页面时只回到工作台。
		else if (message?.kind === "plugin-page" && pageOf(message.page, message.plugin))
			void window.flowerManagement.show(message.page);
	});

	window.flowerPlugins.registry("menus", {
		/**
		 * 登记右键菜单条目。
		 * @param {{id: string, title: string, target: string, order?: number, when?: (target: object) => boolean, onClick: (target: object) => void}} item 条目
		 * @param {{id: string, name: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		add(item = {}, plugin) {
			const title = check(item, menus, plugin, "菜单条目", "onClick");
			if (!targets.includes(item.target)) throw new Error(`菜单条目的 target 只能是 ${targets.join("、")}`);
			if (item.when !== undefined && typeof item.when !== "function") throw new Error("菜单条目的 when 要是函数");
			const entry = {
				id: item.id,
				title,
				target: item.target,
				order: item.order ?? 0,
				when: item.when,
				onClick: item.onClick,
				plugin: { id: plugin.id, name: plugin.name },
				serial: ++serial,
			};
			menus.push(entry);
			publish();
			return {
				dispose() {
					menus.splice(menus.indexOf(entry), 1);
					publish();
				},
			};
		},
	});

	window.flowerPlugins.registry("tray", {
		/**
		 * 登记托盘菜单条目（只有 Windows 安装版有托盘，其余平台照常登记、不显示）。点击时先回到工作台再调 onClick。
		 * @param {{id: string, title: string, order?: number, onClick: () => void}} item 条目
		 * @param {{id: string, name: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		add(item = {}, plugin) {
			const title = check(item, trays, plugin, "托盘条目", "onClick");
			if (trays.filter((entry) => entry.plugin.id === plugin.id).length >= trayLimit)
				throw new Error(`每个插件最多 ${trayLimit} 个托盘条目`);
			const entry = {
				id: item.id,
				title,
				order: item.order ?? 0,
				onClick: item.onClick,
				plugin: { id: plugin.id, name: plugin.name },
				serial: ++serial,
				key: `t${serial}`,
			};
			trays.push(entry);
			publish();
			return {
				dispose() {
					trays.splice(trays.indexOf(entry), 1);
					publish();
				},
			};
		},
	});

	/**
	 * 发系统通知（ctx.notify）。标题由主进程写成「插件名：标题」；窗口在前台时不发，改成页面提示条（返回 focused）。
	 * 免打扰的会话（muted）、每个插件每分钟超过 5 条（limited）与不支持通知的系统（unsupported）都不发。
	 * @param {{title?: string, body: string, session?: string, page?: string}} options 通知；session 为点击后回到的会话，
	 *   page 为点击后打开的页面（只能是这个插件自己登记的）
	 * @param {{id: string, name: string}} plugin 发通知的插件
	 * @param {{state: () => object, actions: object, components: object}} kernel 内核能力
	 * @returns {Promise<{shown: boolean, reason?: string}>} 是否发出与原因
	 */
	async function notify(options, plugin, kernel) {
		const { title, body, session, page } = options ?? {};
		if (title !== undefined && (typeof title !== "string" || [...title.trim()].length > 64))
			throw new Error("通知标题 title 最多 64 字");
		if (typeof body !== "string" || !body.trim() || [...body.trim()].length > 200)
			throw new Error("通知要有正文 body，最多 200 字");
		if (session !== undefined && !kernel?.state()?.sessions?.some(({ id }) => id === session))
			throw new Error(`没有会话「${session}」`);
		if (page !== undefined && window.flowerManagement?.owner(page) !== plugin.id)
			throw new Error(`页面「${page}」不是这个插件登记的`);
		if (!host) return Object.freeze({ shown: false, reason: "unsupported" });
		const heading = title?.trim() ?? "";
		const text = body.trim();
		const result = await host.notify(plugin.id, {
			title: heading,
			body: text,
			...(session !== undefined && { session }),
			...(page !== undefined && { page }),
		});
		if (result?.reason === "focused") {
			const open = session
				? () => kernel.actions.openSession(session)
				: page
					? () => pageOf(page, plugin.id) && kernel.actions.openPage(page)
					: undefined;
			kernel.components.toast(
				`${plugin.name}：${heading ? `${heading} ` : ""}${text}`,
				open ? { action: { label: "查看", run: open } } : undefined,
			);
		}
		return Object.freeze({ shown: result?.shown === true, ...(result?.reason && { reason: String(result.reason) }) });
	}

	return Object.freeze({ items, run, notify });
})();
