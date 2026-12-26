/**
 * 设置搜索：设置栏目顶部的搜索框按页面名、分组名、设置项名称与说明查找，结果代替导航列出「页面 › 设置项」，
 * 打开后滚到该项并短暂高亮。索引在每次聚焦搜索框时从各设置页的元素重建，只收录所属页里当前看得见的项：
 * 页内另开的编辑子页、按条件隐藏的字段（如代理为跟随系统时的地址）不收，免得点了定位不到。
 * 外部插件的设置页（导航按钮带 data-external）只按页面名查找。结果不带 data-setting，设置导航的栏目数不变。
 */
(() => {
	const by = (id) => document.getElementById(id);
	const { element, button } = window.flowerUI;
	const nav = by("sidebar-settings");
	const input = by("settings-search");
	const results = by("settings-search-results");
	const limit = 40;
	let entries = [];
	let located;
	let locatedTimer = 0;

	/** @param {Node} node 元素 @returns {string} 去掉多余空白的文字 */
	const text = (node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();

	/**
	 * 元素在所属页里是否看得见：自身与页内的祖先都没有 hidden。所属页本身因别的页显示而隐藏不算。
	 * @param {HTMLElement} node 设置项 @param {HTMLElement} pane 所属页 @returns {boolean} 是否收录
	 */
	function shown(node, pane) {
		for (let at = node; at && at !== pane; at = at.parentElement) if (at.hidden) return false;
		return true;
	}

	/** 从各设置页重建索引：页面、分组标题、设置行、单选卡片与独立的设置字段（如下拉）。@returns {void} */
	function rebuild() {
		entries = [];
		for (const tab of nav.querySelectorAll("[data-setting]")) {
			const page = tab.title;
			const pane = by(tab.getAttribute("aria-controls"));
			entries.push({ id: tab.dataset.setting, page, label: "", hint: "", target: undefined });
			if (!pane || tab.hasAttribute("data-external")) continue;
			for (const node of pane.querySelectorAll(
				".settings-group-head h3, .settings-row, .settings-choice, label.settings-field",
			)) {
				if (!shown(node, pane)) continue;
				// 分组标题定位到整个分组；设置字段的标签里还有下拉选项的文字，只取标签自己的文字。
				const item = node.matches("h3")
					? { label: text(node), hint: "", target: node.parentElement.parentElement }
					: node.matches(".settings-row")
						? {
								label: text(node.querySelector(".settings-row-name")),
								hint: text(node.querySelector(".settings-row-hint")),
								target: node,
							}
						: node.matches(".settings-choice")
							? {
									label: text(node.querySelector("strong")),
									hint: text(node.querySelector(".settings-choice-hint, .settings-tags")),
									target: node,
								}
							: {
									label: [...node.childNodes]
										.filter(({ nodeType }) => nodeType === Node.TEXT_NODE)
										.map(({ textContent }) => textContent)
										.join("")
										.trim(),
									hint: "",
									target: node,
								};
				if (item.label) entries.push({ id: tab.dataset.setting, page, ...item });
			}
		}
	}

	/** 短暂高亮定位到的设置项。@param {HTMLElement} target 设置项 @returns {void} */
	function locate(target) {
		clearTimeout(locatedTimer);
		located?.removeAttribute("data-located");
		located = target;
		target.toggleAttribute("data-located", true);
		locatedTimer = setTimeout(() => target.removeAttribute("data-located"), 2000);
	}

	/**
	 * 打开结果所在的设置页（过离开确认），设置项仍看得见时滚到视口中间并高亮；看不见（打开后状态变了）时只打开页面。
	 * @param {object} entry 搜索结果 @returns {Promise<void>} 打开完成
	 */
	async function open(entry) {
		if (!(await window.flowerManagement.show(entry.id, input))) return;
		const { target } = entry;
		if (!target?.isConnected || !target.getClientRects().length) return;
		const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
		target.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
		locate(target);
	}

	/** 按输入筛选并列出结果；输入为空时回到设置导航。@returns {void} */
	function render() {
		const query = input.value.trim().toLocaleLowerCase();
		nav.toggleAttribute("data-searching", Boolean(query));
		results.hidden = !query;
		if (!query) {
			results.replaceChildren();
			return;
		}
		const found = entries
			.filter(({ page, label, hint }) => (label ? `${label} ${hint}` : page).toLocaleLowerCase().includes(query))
			.slice(0, limit);
		results.replaceChildren(
			...(found.length
				? found.map((entry) => {
						const item = button(entry.label ? `${entry.page} › ${entry.label}` : entry.page, () => void open(entry));
						item.title = entry.hint || item.textContent;
						return item;
					})
				: [element("p", "settings-search-empty", "没有找到相关设置")]),
		);
	}

	input.addEventListener("focus", () => {
		rebuild();
		render();
	});
	input.addEventListener("input", render);
	// 焦点在搜索框或结果上时 Esc 只清空搜索、回到搜索框，不触发管理页的 Esc 返回工作台。
	for (const region of [input, results])
		region.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing || !input.value) return;
			event.preventDefault();
			input.value = "";
			render();
			input.focus();
		});
	input.addEventListener("keydown", (event) => {
		if (event.isComposing) return;
		if (event.key === "Enter") {
			event.preventDefault();
			results.querySelector(".button")?.click();
		} else if (event.key === "ArrowDown") {
			event.preventDefault();
			results.querySelector(".button")?.focus();
		}
	});
})();
