(() => {
	const by = (id) => document.getElementById(id);
	const root = by("management-page");
	const workbench = by("workbench");
	const conversation = workbench.querySelector(".conversation");
	const settings = by("settings-page");
	const sidebarSettings = by("sidebar-settings");
	const top = root.querySelector(".management-top");
	const closeButton = by("settings-close-dialog");
	const workflows = workbench.querySelector(".sidebar-workflows");
	for (const node of [root, sidebarSettings]) window.flowerUI.softScroll(node);
	// 设置栏目与整页都由插件登记：页面键 → { pane, title, kind: "settings"|"page" }；设置栏目另有侧栏导航按钮。
	const pages = new Map();
	const settingsTabs = [];
	// 侧栏工具入口：{ id, order, button, page? }，指向整页的入口随页面切换标出当前项。
	const primaryNav = [];
	// 各页面登记的「有未保存修改」判断；离开前任一为真则先确认。
	const guards = new Map();
	let active;
	let opener;
	let ask;
	// 用户已在本次离开中选择放弃，同一次切换的后续步骤不再重复询问；切换结束或失败后复位。
	let discarded = false;

	function updateNavigation(section) {
		const settingsPage = pages.get(section)?.kind === "settings";
		settings.hidden = !settingsPage;
		for (const { id, button } of settingsTabs)
			button.setAttribute("aria-current", settingsPage && id === section ? "page" : "false");
		by("theme-open").setAttribute("aria-current", settingsPage ? "page" : "false");
		for (const { page, button } of primaryNav)
			button.setAttribute("aria-current", page && page === section ? "page" : "false");
	}

	function notify(type, view) {
		pages.get(view)?.pane.dispatchEvent(new CustomEvent(type, { detail: view }));
	}

	function setActive() {
		root.hidden = !active;
		if (active) workbench.dataset.management = active;
		else delete workbench.dataset.management;
		// 设置栏目时侧栏换成设置栏目，返回按钮随之移到侧栏顶部；自动化与技能页仍用会话侧栏。
		const kind = active ? pages.get(active).kind : "";
		if (kind) workbench.dataset.managementKind = kind;
		else delete workbench.dataset.managementKind;
		sidebarSettings.hidden = kind !== "settings";
		if (kind === "settings") sidebarSettings.prepend(closeButton);
		else top.prepend(closeButton);
		conversation.hidden = Boolean(active);
		workbench.dispatchEvent(new CustomEvent("managementchange", { detail: active }));
		window.flowerPlugins.emit("navigate", active);
		updateNavigation(active);
	}

	function dirty(section) {
		return (guards.get(section) ?? []).some((check) => check());
	}

	function needsAsk() {
		return Boolean(active && !discarded && ask && dirty(active));
	}

	/**
	 * 当前页面有未保存的修改时先确认，确认后执行切换（可跨多步，如先打开会话再离开管理页）。
	 * 切换期间不再重复询问；切换结束或失败后复位，失败留在原页时下次离开会重新确认。
	 * @param {() => unknown} step 确认后的切换动作
	 * @returns {Promise<boolean>} 是否已确认并执行切换
	 */
	async function release(step) {
		if (needsAsk()) {
			discarded = await ask("放弃未保存的修改？", `「${pages.get(active).title}」里的修改还没有保存。`, "放弃");
			if (!discarded) return false;
		}
		try {
			await step();
		} finally {
			discarded = false;
		}
		return true;
	}

	/**
	 * 先过离开确认再执行切换。没有未保存的修改时同步切换，调用者紧接着移动焦点或打开右栏仍按原顺序生效。
	 * @param {() => void} step 切换动作
	 * @returns {Promise<boolean>} 是否已切换
	 */
	function transition(step) {
		if (needsAsk()) return release(step);
		step();
		return Promise.resolve(true);
	}

	function enter(section, trigger) {
		if (!active) opener = trigger;
		else {
			notify("managementleave", active);
			pages.get(active).pane.hidden = true;
		}
		for (const popover of document.querySelectorAll(":popover-open")) popover.hidePopover();
		active = section;
		const { pane } = pages.get(section);
		pane.hidden = false;
		setActive();
		root.scrollTop = 0;
		notify("managemententer", section);
		by(pane.getAttribute("aria-labelledby"))?.focus({ preventScroll: true });
	}

	function exit(restore) {
		notify("managementleave", active);
		pages.get(active).pane.hidden = true;
		active = undefined;
		setActive();
		if (restore) {
			const target = opener?.getClientRects().length && !opener.disabled ? opener : by("prompt");
			target.focus({ preventScroll: true });
		}
		opener = undefined;
	}

	/** 打开主区管理页面，保留第一次进入时的工作台焦点。@param {string} section 目标页面或设置栏目 @param {HTMLElement} trigger 入口 @returns {Promise<boolean>} 是否已切换到目标页面 */
	function show(section, trigger = document.activeElement) {
		if (!pages.has(section)) return Promise.resolve(false);
		if (active === section) return Promise.resolve(true);
		let entered = false;
		// 离开确认期间目标页面可能被停用：确认后再核对一次，目标已不在就留在原页。
		return transition(() => {
			if (!pages.has(section)) return;
			enter(section, trigger);
			entered = true;
		}).then((done) => done && entered);
	}

	/** 返回原工作台，按需交由调用者移动焦点。@param {boolean} restore 是否恢复入口焦点 @returns {Promise<boolean>} 是否已离开 */
	function leave(restore = true) {
		if (!active) return Promise.resolve(true);
		return transition(() => exit(restore));
	}

	/**
	 * 登记页面内表单的未保存判断。表单隐藏或已保存时应返回 false。
	 * @param {string} section 页面键
	 * @param {() => boolean} isDirty 判断函数
	 * @returns {void}
	 */
	function guard(section, isDirty) {
		guards.set(section, [...(guards.get(section) ?? []), isDirty]);
	}

	/**
	 * 子页返回上一级（面包屑、Esc）：有未保存的修改时先确认。
	 * @param {() => void} go 返回动作
	 * @returns {Promise<boolean>} 是否已返回
	 */
	function back(go) {
		return transition(go);
	}

	/**
	 * 渲染子页面包屑：前几级为按钮，经离开确认后返回；最后一级为当前页。传空数组时隐藏。
	 * @param {HTMLElement} nav 面包屑容器
	 * @param {{text: string, go?: () => void}[]} items 从栏目到当前页的各级
	 * @returns {void}
	 */
	function crumbs(nav, items) {
		const { element } = window.flowerUI;
		nav.hidden = !items.length;
		nav.replaceChildren(
			...items.flatMap((item, index) => {
				const current = index === items.length - 1;
				const node = current ? element("span", "", item.text) : element("button", "button quiet", item.text);
				if (current) node.setAttribute("aria-current", "page");
				else {
					node.type = "button";
					node.addEventListener("click", () => void back(item.go));
				}
				const separator = element("span", "management-crumbs-sep", "›");
				separator.setAttribute("aria-hidden", "true");
				return index ? [separator, node] : [node];
			}),
		);
	}

	/** 按分组与顺序重排设置导航：主栏目在前，系统栏目在分隔线之后。 */
	function renderSettingsNav() {
		for (const node of sidebarSettings.querySelectorAll("[data-setting], hr")) node.remove();
		const sorted = [...settingsTabs].sort((a, b) =>
			a.group === b.group ? a.order - b.order : a.group === "main" ? -1 : 1,
		);
		const nodes = sorted.flatMap((tab, index) =>
			index && tab.group !== sorted[index - 1].group ? [document.createElement("hr"), tab.button] : [tab.button],
		);
		sidebarSettings.append(...nodes);
	}

	function renderWorkflows() {
		workflows.replaceChildren(...primaryNav.sort((a, b) => a.order - b.order).map(({ button }) => button));
	}

	function navButton(title, icon) {
		const button = window.flowerUI.element("button", "button");
		button.type = "button";
		button.title = title;
		button.append(window.flowerUI.icon(icon), window.flowerUI.element("span", "", title));
		return button;
	}

	/**
	 * 登记一个管理页。挂载时可交回自己已有的页面元素（内置页面沿用页面里的静态结构），否则用内核给的空容器。
	 * 停用后页面隐藏但元素留在原处：旧模块仍按 ID 写入，不会因元素不在而出错。
	 * @param {"settings" | "page"} kind 设置栏目或独立页面 @param {{id: string, title?: string, mount?: Function}} item 页面
	 * @param {HTMLElement} parent 放页面的容器 @param {{id: string}} [plugin] 登记的插件（记下归属）
	 * @returns {{release: Function, dispose: Function, pane: HTMLElement}} 释放与页面元素
	 */
	function addPage(kind, { id, title, mount }, parent, plugin) {
		if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
			throw new Error("页面 id 只能用小写字母、数字与连字符");
		if (pages.has(id)) throw new Error(`页面「${id}」已登记`);
		const container = window.flowerUI.element("section", "management-pane");
		container.id = `plugin-page-${id}`;
		container.hidden = true;
		parent.append(container);
		let mounted;
		try {
			mounted = mount?.(container) ?? {};
		} catch (error) {
			// 挂载失败：登记不成立，内核拿不到释放句柄，空容器在这里收回。
			container.remove();
			throw error;
		}
		const pane = mounted.element ?? container;
		if (pane !== container) container.remove();
		pane.hidden = true;
		// 皮肤按标记认出是哪一页、页头与面包屑（没有上级时为空，可用 :empty 区分首层与子页）。
		Object.assign(pane.dataset, { part: "page-body", id });
		for (const { part, name } of [
			{ part: "page-header", name: "management-heading" },
			{ part: "page-crumbs", name: "management-crumbs" },
		]) {
			const node = pane.querySelector(`.${name}`);
			if (node) node.dataset.part = part;
		}
		pages.set(id, { pane, title: String(title || id), kind, plugin: plugin?.id });
		if (mounted.dirty) guard(id, mounted.dirty);
		return {
			pane,
			release: () => (active === id ? leave(false) : Promise.resolve(true)),
			dispose() {
				if (active === id) exit(false);
				pages.delete(id);
				const checks = guards.get(id)?.filter((check) => check !== mounted.dirty);
				if (checks) guards.set(id, checks);
				// 插件自己的清理出错时，内核负责的容器回收照常做完，错误交给内核记告警。
				try {
					mounted.dispose?.();
				} finally {
					if (pane === container) container.remove();
					else pane.hidden = true;
				}
			},
		};
	}

	/**
	 * 设置页里留给插件加内容的位置：页面键 → 容器。目前只有用量页（企业版放钱包余额等）；
	 * 内容按 order 排，各自一个容器，注销时只移除自己的。
	 */
	const extras = new Map([["usage", { host: by("usage-extra"), sections: [] }]]);

	/**
	 * 在内置设置页里加一块内容。
	 * @param {{page: string, id: string, order?: number, render: (el: HTMLElement) => unknown}} item 页面键、本插件内唯一的 id、
	 *   顺序与填充函数；render 可返回收尾函数
	 * @param {{id: string}} plugin 登记的插件 @returns {{dispose: () => void}} 注销
	 */
	function addSection({ page, id, order, render }, plugin) {
		const slot = extras.get(page);
		if (!slot) throw new Error(`设置页「${page}」不能加内容，可以加的有：${[...extras.keys()].join("、")}`);
		if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
			throw new Error("内容 id 只能用小写字母、数字与连字符");
		if (typeof render !== "function") throw new Error("加内容要提供 render");
		if (slot.sections.some((section) => section.plugin === plugin.id && section.id === id))
			throw new Error(`内容「${id}」已登记`);
		const node = window.flowerUI.element("div", "settings-extra-item");
		node.dataset.plugin = plugin.id;
		// 先填内容再放进页面：render 出错时登记不成立，页面上不留空块。
		const cleanup = render(node);
		const section = { plugin: plugin.id, id, order: Number(order) || 0, node };
		slot.sections.push(section);
		slot.sections.sort((a, b) => a.order - b.order);
		slot.host.replaceChildren(...slot.sections.map((entry) => entry.node));
		return {
			dispose() {
				slot.sections.splice(slot.sections.indexOf(section), 1);
				node.remove();
				if (typeof cleanup === "function") cleanup();
			},
		};
	}

	/** 登记一个设置栏目：页面与侧栏里的导航按钮。@param {object} item 设置页 @param {object} [plugin] 登记的插件 @returns {{release: Function, dispose: Function}} 释放 */
	function addSettings(item, plugin) {
		const page = addPage("settings", item, settings.querySelector(".settings-content"), plugin);
		const button = navButton(String(item.title || item.id), item.icon ?? "settings");
		button.dataset.setting = item.id;
		// 外部插件的设置页：设置搜索只按页面名查找，不收录页内内容。
		if (plugin?.external) button.dataset.external = "";
		// 沿用 settings-<id> 的 ID；页面里已有同名元素（如模型列表 settings-models）时不设。
		if (!by(`settings-${item.id}`)) button.id = `settings-${item.id}`;
		button.setAttribute("aria-controls", page.pane.id);
		button.onclick = () => void show(item.id, button);
		const tab = {
			id: item.id,
			button,
			group: item.group === "system" ? "system" : "main",
			order: Number(item.order) || 0,
			icon: item.icon,
			plugin: plugin?.id,
		};
		settingsTabs.push(tab);
		renderSettingsNav();
		return {
			release: page.release,
			dispose() {
				try {
					page.dispose();
				} finally {
					settingsTabs.splice(settingsTabs.indexOf(tab), 1);
					button.remove();
					renderSettingsNav();
				}
			},
		};
	}
	window.flowerPlugins.registry("settings", { add: addSettings, addSection });
	window.flowerPlugins.registry("pages", (item, plugin) => {
		const page = addPage("page", item, root.querySelector(".management-inner"), plugin);
		return { release: page.release, dispose: page.dispose };
	});
	window.flowerPlugins.registry("sidebar", ({ id, title, icon, order, page, onClick }) => {
		if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
			throw new Error("侧栏入口 id 只能用小写字母、数字与连字符");
		if (by(`sidebar-${id}`)) throw new Error(`侧栏入口 id「${id}」与页面里已有的元素 sidebar-${id} 重名`);
		const button = navButton(String(title || id), icon ?? "sparkle");
		button.id = `sidebar-${id}`;
		button.setAttribute("aria-label", button.title);
		if (page) button.setAttribute("aria-controls", pages.get(page)?.pane.id ?? "");
		button.onclick = () => (page ? void show(page, button) : onClick?.(button));
		const entry = { id, order: Number(order) || 0, button, page };
		primaryNav.push(entry);
		renderWorkflows();
		updateNavigation(active);
		return {
			dispose() {
				primaryNav.splice(primaryNav.indexOf(entry), 1);
				button.remove();
			},
		};
	});

	closeButton.onclick = () => void leave();
	function leaveOnEscape(event) {
		if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
		if (document.querySelector("dialog[open], :popover-open")) return;
		event.preventDefault();
		void leave();
	}
	// 设置栏目在侧栏里，焦点停在栏目上时 Esc 同样返回工作台。
	root.addEventListener("keydown", leaveOnEscape);
	sidebarSettings.addEventListener("keydown", leaveOnEscape);

	window.flowerManagement = {
		show,
		leave,
		release,
		back,
		guard,
		crumbs,
		current: () => active,
		/** 页面是否已登记（停用插件的页面不再登记）。@param {string} section 页面键 @returns {boolean} 是否可打开 */
		has: (section) => pages.has(section),
		/** 登记页面的插件（系统通知只能打开发通知的插件自己的页面）。@param {string} section 页面键 @returns {string | undefined} 插件 id */
		owner: (section) => pages.get(section)?.plugin,
		/** 插件的设置页在侧栏里用的图标，「插件」页的卡片沿用它。@param {string} plugin 插件 id @returns {string | undefined} 图标名，没有设置页或没给图标时为空 */
		iconOf: (plugin) => settingsTabs.find((tab) => tab.plugin === plugin && tab.icon)?.icon,
		/** 注入工作台的确认框。@param {(title: string, detail: string, apply: string) => Promise<boolean>} confirm 确认函数 @returns {void} */
		useConfirm(confirm) {
			ask = confirm;
		},
	};
})();
