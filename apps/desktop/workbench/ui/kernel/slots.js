/**
 * 输入框与悬浮层的插件登记入口：主会话输入框按钮、「+」菜单条目、悬浮层。
 * 内置的输入框按钮仍是页面里的静态结构；插件按钮只带图标（名称在提示与无障碍名称里），按 order 排在内置按钮之后
 * （起始一侧）或之前（末尾一侧，发送键始终在最后）。群聊输入框不受影响。
 */
(() => {
	const { element, icon } = window.flowerUI;
	const composer = document.getElementById("composer");
	const start = composer.querySelector(".composer-start");
	const end = composer.querySelector(".composer-end");
	const menu = document.getElementById("composer-add-menu");
	const overlay = document.querySelector('[data-region="overlay"]');
	const buttons = { start: [], end: [] };
	const items = [];
	const valid = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
	let separator;

	function renderButtons(side) {
		const sorted = buttons[side].sort((a, b) => a.order - b.order).map(({ node }) => node);
		// 起始一侧接在内置按钮之后；末尾一侧排在内置按钮（上下文、模型、发送）之前。
		if (side === "start") start.append(...sorted);
		else end.prepend(...sorted);
	}

	function renderItems() {
		const sorted = items.sort((a, b) => a.order - b.order).map(({ node }) => node);
		if (!sorted.length) {
			separator?.remove();
			separator = undefined;
			return;
		}
		separator ??= element("hr");
		separator.dataset.plugin = "true";
		menu.append(separator, ...sorted);
	}

	window.flowerPlugins.registry("composer", {
		/**
		 * 在主会话输入框加一个按钮，或交给插件自己渲染一块内容。
		 * @param {{id: string, title: string, icon?: string, side?: "start"|"end", order?: number, onClick?: (button: HTMLElement) => void, render?: (el: HTMLElement) => void}} item 按钮
		 */
		addButton({ id, title, icon: iconName, side = "start", order, onClick, render }) {
			if (!valid(id)) throw new Error("输入框按钮 id 只能用小写字母、数字与连字符");
			const lane = side === "end" ? "end" : "start";
			if ([...buttons.start, ...buttons.end].some((entry) => entry.id === id))
				throw new Error(`输入框按钮「${id}」已登记`);
			const label = String(title || id);
			let node;
			if (render) {
				node = element("span", "composer-plugin");
				render(node);
			} else {
				node = element("button", "button icon-button composer-plugin");
				node.type = "button";
				node.title = label;
				node.setAttribute("aria-label", label);
				node.append(icon(iconName ?? "sparkle"));
				node.addEventListener("click", () => onClick?.(node));
			}
			node.dataset.part = "composer-button";
			node.dataset.id = id;
			node.dataset.plugin = "true";
			const entry = { id, order: Number(order) || 0, node };
			buttons[lane].push(entry);
			renderButtons(lane);
			return {
				dispose() {
					buttons[lane].splice(buttons[lane].indexOf(entry), 1);
					node.remove();
				},
			};
		},
		/**
		 * 在「+」菜单末尾（分隔线之后）加一个条目。选中时先关菜单，再调用 onSelect。
		 * @param {{id: string, label: string, icon?: string, order?: number, onSelect: () => void}} item 条目
		 */
		addMenuItem({ id, label, icon: iconName, order, onSelect }) {
			if (!valid(id)) throw new Error("菜单条目 id 只能用小写字母、数字与连字符");
			if (items.some((entry) => entry.id === id)) throw new Error(`菜单条目「${id}」已登记`);
			const node = element("button", "button");
			node.type = "button";
			node.setAttribute("role", "menuitem");
			node.dataset.plugin = "true";
			node.dataset.id = id;
			node.append(icon(iconName ?? "sparkle"), document.createTextNode(String(label || id)));
			node.addEventListener("click", () => {
				menu.hidePopover();
				onSelect?.();
			});
			const entry = { id, order: Number(order) || 0, node };
			items.push(entry);
			renderItems();
			return {
				dispose() {
					items.splice(items.indexOf(entry), 1);
					node.remove();
					renderItems();
				},
			};
		},
	});

	window.flowerPlugins.registry("overlay", {
		/**
		 * 加一块悬浮内容。悬浮层盖在页面上但不拦点击，插件内容自己定位并接收点击；盖不住右栏里的原生浏览器视图。
		 * @param {{id: string, render: (el: HTMLElement) => void}} item 悬浮内容
		 */
		add({ id, render }) {
			if (!valid(id)) throw new Error("悬浮层 id 只能用小写字母、数字与连字符");
			if (overlay.querySelector(`[data-id="${id}"]`)) throw new Error(`悬浮层「${id}」已登记`);
			const node = element("div", "plugin-overlay-item");
			node.dataset.id = id;
			render(node);
			overlay.append(node);
			return { dispose: () => node.remove() };
		},
	});
})();
