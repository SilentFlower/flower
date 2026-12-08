window.flowerShortcuts = (() => {
	/** 全局快捷键。帮助对话框与设置栏目共用这份清单，按键对应的操作由 renderer.js 执行。 */
	const table = Object.freeze([
		{ action: "new", key: "n", label: "新建会话" },
		{ action: "sidebar", key: "b", label: "折叠或展开侧栏" },
		{ action: "panel", key: "j", label: "打开或关闭右栏" },
		{ action: "search", key: "k", label: "搜索会话" },
		{ action: "settings", key: ",", label: "打开设置" },
		{ action: "help", key: "/", label: "查看快捷键" },
	]);

	/**
	 * 判断按键是否为全局快捷键。macOS 只认 Cmd，其余平台只认 Ctrl，避免截获 macOS 文本框的 Ctrl 编辑键。
	 * 输入法组字、按住不放的重复、已被其他处理器接管的按键，以及带 Alt 或 Shift 的组合都不算。
	 * @param {KeyboardEvent} event 按键事件
	 * @param {boolean} mac 是否为 macOS
	 * @returns {string | undefined} 命中的动作
	 */
	function match(event, mac) {
		if (event.isComposing || event.keyCode === 229 || event.repeat || event.defaultPrevented) return;
		if (event.altKey || event.shiftKey) return;
		if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
		const key = event.key?.toLowerCase();
		return table.find((entry) => entry.key === key)?.action;
	}

	/**
	 * 按平台写出某个动作的按键。
	 * @param {string} action 动作
	 * @param {boolean} mac 是否为 macOS
	 * @returns {{keys: string[], aria: string}} 显示用的按键与 aria-keyshortcuts 值
	 */
	function keys(action, mac) {
		const { key } = table.find((entry) => entry.action === action);
		return { keys: [mac ? "⌘" : "Ctrl", key.toUpperCase()], aria: `${mac ? "Meta" : "Control"}+${key.toUpperCase()}` };
	}

	/**
	 * 在容器中写出快捷键清单。
	 * @param {HTMLElement} container 清单容器
	 * @param {boolean} mac 是否为 macOS
	 * @returns {void}
	 */
	function render(container, mac) {
		const { element } = window.flowerUI;
		const list = element("dl", "shortcut-list");
		for (const { action, label } of table) {
			const combo = element("dd");
			combo.append(...keys(action, mac).keys.map((key) => element("kbd", "", key)));
			list.append(element("dt", "", label), combo);
		}
		container.replaceChildren(list);
	}

	return { table, match, keys, render };
})();
