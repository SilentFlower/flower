window.flowerUI = (() => {
	/** 创建带可选样式和纯文本的 DOM 元素。@param {string} tag 标签 @param {string} style 样式类 @param {string} text 文本 @returns {HTMLElement} 元素 */
	function element(tag, style = "", text = "") {
		const node = document.createElement(tag);
		if (style) node.className = style;
		if (text) node.textContent = text;
		return node;
	}

	/**
	 * 创建原生按钮。
	 * @param {string} text 文本
	 * @param {Function} click 点击动作
	 * @param {string} variant 样式类名，空格分隔；其中的 danger 不作类名，改写成 data-tone="danger"（危险操作的唯一钩子）
	 * @returns {HTMLButtonElement} 按钮
	 */
	function button(text, click, variant = "quiet") {
		const names = variant.split(/\s+/).filter(Boolean);
		const node = element("button", ["button", ...names.filter((name) => name !== "danger")].join(" "), text);
		if (names.includes("danger")) node.dataset.tone = "danger";
		node.type = "button";
		node.addEventListener("click", click);
		return node;
	}

	/** 引用工作台内置的装饰图标。@param {string} name 图标名 @returns {SVGSVGElement} 图标元素 */
	function icon(name) {
		const namespace = "http://www.w3.org/2000/svg";
		const svg = document.createElementNS(namespace, "svg");
		const use = document.createElementNS(namespace, "use");
		svg.setAttribute("class", "icon");
		svg.setAttribute("aria-hidden", "true");
		use.setAttribute("href", `#icon-${name}`);
		svg.append(use);
		return svg;
	}

	/** 创建与助手姓名并列展示的装饰头像。@param {string} size 尺寸类 @returns {HTMLImageElement} 助手头像 */
	function mark(size = "") {
		const node = element("img", `flower ${size}`.trim());
		node.src = "./ui/flower-avatar.webp";
		node.alt = "";
		node.decoding = "async";
		return node;
	}

	/** 更新状态反馈。@param {HTMLElement} node 状态区域 @param {string} text 内容 @param {string} tone 语气 @returns {void} */
	function feedback(node, text, tone = "neutral") {
		node.dataset.tone = tone;
		if (node.textContent !== text) node.textContent = text;
	}

	/**
	 * 使用自动隐藏的细滚动条：静止时只保留命中区，滚动或指针移到右缘时显示滑块，停止操作 2 秒后隐藏。
	 * @param {HTMLElement} node 滚动容器
	 * @returns {void}
	 */
	function softScroll(node) {
		node.classList.add("soft-scroll");
		let timer;
		const reveal = () => {
			node.toggleAttribute("data-scrolling", true);
			clearTimeout(timer);
			timer = setTimeout(() => node.removeAttribute("data-scrolling"), 2000);
		};
		node.addEventListener("scroll", reveal, { passive: true });
		node.addEventListener(
			"mousemove",
			(event) => {
				if (node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth) return;
				const rect = node.getBoundingClientRect();
				// 滚动条宽 12 像素，指针进入右缘或下缘时提前显示滑块，便于抓取。
				const right = rect.right - event.clientX;
				const bottom = rect.bottom - event.clientY;
				if ((right >= 0 && right <= 12) || (bottom >= 0 && bottom <= 12)) reveal();
			},
			{ passive: true },
		);
	}

	/**
	 * 创建开关。点击时切换 aria-checked，并派发冒泡的 change 事件，供即改即存的设置项使用。
	 * @param {string} label 无障碍名称
	 * @param {boolean} checked 初始状态
	 * @returns {HTMLButtonElement} 开关按钮
	 */
	function toggle(label, checked) {
		const node = element("button", "switch");
		node.type = "button";
		node.setAttribute("role", "switch");
		node.setAttribute("aria-label", label);
		node.setAttribute("aria-checked", String(Boolean(checked)));
		node.addEventListener("click", () => {
			node.setAttribute("aria-checked", String(node.getAttribute("aria-checked") !== "true"));
			node.dispatchEvent(new Event("change", { bubbles: true }));
		});
		return node;
	}

	/**
	 * 工作区路径的显示形式：附加目录内的路径（「:<目录 ID>/…」）换成「目录名/…」，其余原样。
	 * @param {string} path 工作区路径
	 * @param {{id: string, label: string}[]} [roots] 当前工作区的附加目录
	 * @returns {string} 显示路径
	 */
	function rootLabel(path, roots) {
		const match = /^:([a-f\d]{64})(?=\/|$)/.exec(path);
		const root = match && roots?.find(({ id }) => id === match[1]);
		return root ? root.label + path.slice(match[0].length) : path;
	}

	return { element, button, icon, mark, feedback, softScroll, toggle, rootLabel };
})();
