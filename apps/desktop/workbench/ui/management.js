(() => {
	const by = (id) => document.getElementById(id);
	const root = by("management-page");
	const workbench = by("workbench");
	const conversation = workbench.querySelector(".conversation");
	const settings = by("settings-page");
	const sidebarSettings = by("sidebar-settings");
	const top = root.querySelector(".management-top");
	const closeButton = by("settings-close-dialog");
	window.flowerUI.softScroll(root);
	const panes = {
		models: by("model-dialog"),
		usage: by("usage-settings"),
		appearance: by("appearance-page"),
		instructions: by("instructions-dialog"),
		memory: by("memory-settings"),
		mcp: by("mcp-settings"),
		permissions: by("permission-settings"),
		notify: by("notify-settings"),
		web: by("web-settings"),
		update: by("desktop-update"),
		diagnostics: by("diagnostics-settings"),
		shortcuts: by("shortcut-settings"),
		automation: by("automation-settings"),
		extensions: by("extension-settings"),
		partners: by("partner-settings"),
		groups: by("group-settings"),
	};
	const settingsTabs = [...sidebarSettings.querySelectorAll("[data-setting]")];
	const primaryNav = {
		automation: by("sidebar-automation"),
		extensions: by("sidebar-extensions"),
	};
	const names = {
		...Object.fromEntries(settingsTabs.map((tab) => [tab.dataset.setting, tab.textContent.trim()])),
		automation: "自动化",
		extensions: "技能与扩展",
		partners: "伙伴",
		groups: "群聊",
	};
	// 各页面登记的「有未保存修改」判断；离开前任一为真则先确认。
	const guards = new Map();
	let active;
	let opener;
	let ask;
	// 用户已在本次离开中选择放弃，同一次切换的后续步骤不再重复询问；切换结束或失败后复位。
	let discarded = false;

	function updateNavigation(section) {
		const tab = settingsTabs.find(({ dataset }) => dataset.setting === section);
		settings.hidden = !tab;
		for (const control of settingsTabs) control.setAttribute("aria-current", control === tab ? "page" : "false");
		by("theme-open").setAttribute("aria-current", tab ? "page" : "false");
		for (const [key, control] of Object.entries(primaryNav))
			control.setAttribute("aria-current", key === section ? "page" : "false");
	}

	function notify(type, view) {
		panes[view]?.dispatchEvent(new CustomEvent(type, { detail: view }));
	}

	function setActive() {
		root.hidden = !active;
		if (active) workbench.dataset.management = active;
		else delete workbench.dataset.management;
		// 设置栏目时侧栏换成设置栏目，返回按钮随之移到侧栏顶部；自动化与技能页仍用会话侧栏。
		const kind = !active ? "" : settingsTabs.some(({ dataset }) => dataset.setting === active) ? "settings" : "page";
		if (kind) workbench.dataset.managementKind = kind;
		else delete workbench.dataset.managementKind;
		sidebarSettings.hidden = kind !== "settings";
		if (kind === "settings") sidebarSettings.prepend(closeButton);
		else top.prepend(closeButton);
		conversation.hidden = Boolean(active);
		workbench.dispatchEvent(new CustomEvent("managementchange", { detail: active }));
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
			discarded = await ask("放弃未保存的修改？", `「${names[active]}」里的修改还没有保存。`, "放弃");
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
			panes[active].hidden = true;
		}
		for (const popover of document.querySelectorAll(":popover-open")) popover.hidePopover();
		active = section;
		const pane = panes[section];
		pane.hidden = false;
		setActive();
		root.scrollTop = 0;
		notify("managemententer", section);
		by(pane.getAttribute("aria-labelledby"))?.focus({ preventScroll: true });
	}

	function exit(restore) {
		notify("managementleave", active);
		panes[active].hidden = true;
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
		if (!Object.hasOwn(panes, section)) return Promise.resolve(false);
		if (active === section) return Promise.resolve(true);
		return transition(() => enter(section, trigger));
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

	for (const tab of settingsTabs) tab.onclick = () => void show(tab.dataset.setting, tab);
	for (const [key, control] of Object.entries(primaryNav)) control.onclick = () => void show(key, control);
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
		/** 注入工作台的确认框。@param {(title: string, detail: string, apply: string) => Promise<boolean>} confirm 确认函数 @returns {void} */
		useConfirm(confirm) {
			ask = confirm;
		},
	};
})();
