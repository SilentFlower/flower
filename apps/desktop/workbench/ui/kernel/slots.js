/**
 * 输入框与悬浮层的插件登记入口：主会话输入框按钮、「+」菜单条目、输入框编排、悬浮层。
 * 内置的输入框按钮仍是页面里的静态结构；插件按钮只带图标（名称在提示与无障碍名称里），按 order 排在内置按钮之后
 * （起始一侧）或之前（末尾一侧，发送键始终在最后）。群聊输入框不受影响。
 * 输入框编排：插件拿到输入框的零件（Flower 的元素，只移动不重建）放进自己的版式，版式始终在 #composer 里，
 * 附件拖放与粘贴、自动高度、「@」「/」补全的定位照常。每次变化先放回内置结构，再从最后登记的往前试。
 */
(() => {
	const { element, icon } = window.flowerUI;
	const composer = document.getElementById("composer");
	const start = composer.querySelector(".composer-start");
	const end = composer.querySelector(".composer-end");
	const menu = document.getElementById("composer-add-menu");
	const overlay = document.querySelector('[data-region="overlay"]');
	const byId = (id) => document.getElementById(id);
	const toolbar = composer.querySelector(".composer-toolbar");
	// 输入框的零件与内置版式里的位置：放回时按这里的顺序重新放进原来的父元素。
	const parts = Object.freeze({
		input: composer.querySelector(".composer-field"),
		attachments: byId("attachment"),
		chips: composer.querySelector(".composer-chips"),
		toolbar,
		start,
		end,
		add: byId("composer-add"),
		workspace: byId("workspace"),
		permission: byId("write-mode-open"),
		plan: byId("plan-mode"),
		goal: byId("goal-mode"),
		web: byId("web-mode-open"),
		context: byId("context-meter"),
		model: byId("model-picker-open"),
		send: byId("send"),
	});
	const homes = [
		[composer, [byId("mention-list"), parts.attachments, parts.chips, parts.input, toolbar]],
		[parts.input, [...parts.input.children]],
		[parts.chips, [...parts.chips.children]],
		[toolbar, [start, end]],
		[start, [parts.add, parts.workspace, parts.permission, parts.plan, parts.goal, parts.web]],
		[end, [parts.context, parts.model, parts.send]],
	];
	// 待发送的内容（附件、技能与点名标签）不能藏起来：插件没放时留在输入框顶部的默认位置。
	const visible = new Set([parts.attachments, parts.chips]);
	const stash = element("div", "composer-stash");
	stash.hidden = true;
	const layouts = [];
	let shell;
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

	/**
	 * 把零件放回内置的父子关系与顺序：按内置清单重建各层的子元素，插件塞进零件里的东西一并清掉（版式外壳与隐藏容器也在其中），
	 * 插件按钮再按登记规则重排。
	 * @returns {void}
	 */
	function restore() {
		shell = undefined;
		for (const [parent, children] of homes) parent.replaceChildren(...children);
		renderButtons("start");
		renderButtons("end");
	}

	/**
	 * 套用当前的输入框编排：先放回内置结构，再从最后登记的往前试，第一个渲染成功的生效；没放的按钮进隐藏容器（元素与 ID 都在、照常工作），
	 * 附件与标签留在默认位置。都失败或没有编排时是内置版式。
	 * @returns {Error | undefined} 最后登记的那个编排失败的原因
	 */
	function arrange() {
		// 零件搬动会让正在输入的地方失焦（补全列表随之关上），编排完把焦点还回去。
		const focused = document.activeElement;
		restore();
		let failure;
		for (const layout of [...layouts].reverse()) {
			if (layout.broken) continue;
			try {
				const node = layout.render(parts);
				// 须同步完成：异步的等到回调时零件已经放回，再挪就会把输入区从页面上带走。这个编排以后不再调用，
				// 异步结束时（成功或失败）按当前有效的编排再放一次，把它挪走的零件收回。
				if (typeof node?.then === "function") {
					layout.broken = true;
					node.then(arrange, arrange);
					throw new Error("输入框编排的 render 须同步完成，不能返回 Promise");
				}
				if (node?.nodeType !== 1) throw new Error("输入框编排的 render 要返回一个元素");
				shell = element("div", "composer-layout");
				shell.dataset.plugin = layout.plugin;
				shell.append(node);
				composer.append(shell);
				for (const part of Object.values(parts)) {
					if (shell.contains(part)) continue;
					if (visible.has(part)) composer.insertBefore(part, shell);
					else stash.append(part);
				}
				composer.append(stash);
				break;
			} catch (error) {
				failure ??= layout === layouts.at(-1) ? error : undefined;
				console.warn(`插件「${layout.plugin}」的输入框编排未能套用：`, error);
				restore();
			}
		}
		if (focused !== document.activeElement && composer.contains(focused) && focused.getClientRects().length)
			focused.focus({ preventScroll: true });
		// 工具栏按按钮现在所在的组重算宽度（renderer.js）。
		composer.dispatchEvent(new Event("flower-composer-layout"));
		return failure;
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
		 * 编排主会话输入框：render 拿到零件，返回放好零件的元素；后登记的生效，出错或注销时露出前一个，都没有时是内置版式。
		 * @param {{render: (parts: object) => Element}} item 编排
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		layout({ render }, plugin) {
			if (typeof render !== "function") throw new Error("输入框编排要提供 render");
			if (render.constructor?.name === "AsyncFunction")
				throw new Error("输入框编排的 render 须同步完成，不能是 async 函数");
			const layout = { render, plugin: plugin.id };
			layouts.push(layout);
			const failure = arrange();
			// 新登记的这个渲染失败：撤掉它（露出前一个），按插件加载失败处理。
			if (failure) {
				layouts.splice(layouts.indexOf(layout), 1);
				arrange();
				throw failure;
			}
			return {
				dispose() {
					layouts.splice(layouts.indexOf(layout), 1);
					arrange();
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
