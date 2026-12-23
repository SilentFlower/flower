/**
 * 输入框与悬浮层的插件登记入口：主会话输入框按钮、「+」菜单条目、输入框编排、悬浮层。
 * 内置的输入框按钮仍是页面里的静态结构；插件按钮只带图标（名称在提示与无障碍名称里），按 order 排在内置按钮之后
 * （起始一侧）或之前（末尾一侧，发送键始终在最后）。群聊输入框不受影响。
 * 输入框编排：插件拿到输入框的零件（Flower 的元素，只移动不重建）放进自己的版式，版式始终在 #composer 里，
 * 附件拖放与粘贴、自动高度、「@」「/」补全的定位照常。每次变化先放回内置结构，再从最后登记的往前试。
 * 零件替换（ui/kernel/parts.js）：发送键与输入区可由插件提供自己的实现。#prompt 仍是唯一的文字来源（发送、草稿、召回、补全都读它），
 * 插件编辑器经接口写入文字、转交按键；Flower 自己改了文字时通知插件。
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

	const prompt = byId("prompt");
	// api.sync 写入期间要写的值：同值的写入是插件自己的改动，不当成 Flower 改的再通知回去。
	let syncing;
	let inputPending = false;
	let sendPending = false;
	const focusable = "input, textarea, select, button, [contenteditable='true'], [tabindex]:not([tabindex='-1'])";
	/** @returns {{state: string, label: string, disabled: boolean}} 发送键的状态 */
	const sendState = () => ({
		state: parts.send.dataset.state || "send",
		label: parts.send.title,
		disabled: parts.send.disabled,
	});
	/** @returns {{text: string, caret: number, placeholder: string, disabled: boolean, maxLength: number}} 输入区的状态 */
	const inputState = () => ({
		text: prompt.value,
		caret: prompt.selectionStart ?? prompt.value.length,
		placeholder: prompt.placeholder,
		disabled: prompt.disabled,
		// 编辑器按它限制长度：程序写入不受 maxlength 约束，超长的草稿发送时才会被拒。
		maxLength: prompt.maxLength,
	});

	/**
	 * 交给替换输入区的插件的接口。每次挂载一份，撤下或切换会话后作废（调用无效、返回 false），
	 * 防止旧编辑器迟到的写入落进另一个会话的输入框。
	 * @param {{alive: boolean}} token 这次挂载是否仍有效
	 * @returns {object} 接口
	 */
	function inputApi(token) {
		return Object.freeze({
			/** @returns {string | false} 输入框当前的文字；接口已作废时为 false（不读另一个会话的草稿） */
			text: () => token.alive && prompt.value,
			/**
			 * 把插件编辑器里的文字与光标写进输入框。文字变了才发 input（发送键、草稿、「@」「/」补全照常触发），
			 * 只移光标时发 flower-caret，补全列表按新光标重查。
			 * @param {string} text 文字 @param {number} [caret] 光标位置，缺省为末尾 @returns {boolean} 是否写入
			 */
			sync(text, caret) {
				if (!token.alive) return false;
				const value = String(text ?? "");
				const at = Math.max(0, Math.min(Number.isInteger(caret) ? caret : value.length, value.length));
				if (value !== prompt.value) {
					syncing = value;
					try {
						prompt.value = value;
						prompt.setSelectionRange(at, at);
						prompt.dispatchEvent(new Event("input", { bubbles: true }));
					} finally {
						syncing = undefined;
					}
				} else if (prompt.selectionStart !== at || prompt.selectionEnd !== at) {
					prompt.setSelectionRange(at, at);
					prompt.dispatchEvent(new Event("flower-caret"));
				}
				// 插件编辑器里已是这份文字：记作去重基准，Flower 随后改回原来的内容（发送后清空、选中补全项删去查询）也会通知。
				// 按插件写入的值记，派发 input 期间 Flower 若又改了文字，与基准不同照样通知。
				replaceable.input.slot.note({ ...inputState(), text: value, caret: at });
				return true;
			},
			/**
			 * 把插件编辑器的按键交给 Flower：回车发送、↑↓/Esc 召回、补全列表的方向键与确认都在输入框上处理。
			 * 组字中的按键不转交（确认候选字的回车不能发送）。
			 * @param {KeyboardEvent} event 插件编辑器上的 keydown @returns {boolean} Flower 是否已处理（插件应阻止自己的默认行为）
			 */
			key(event) {
				if (!token.alive || !event || event.isComposing || event.keyCode === 229) return false;
				const forwarded = new KeyboardEvent("keydown", {
					key: event.key,
					code: event.code,
					shiftKey: Boolean(event.shiftKey),
					ctrlKey: Boolean(event.ctrlKey),
					altKey: Boolean(event.altKey),
					metaKey: Boolean(event.metaKey),
					repeat: Boolean(event.repeat),
					bubbles: true,
					cancelable: true,
				});
				prompt.dispatchEvent(forwarded);
				return forwarded.defaultPrevented;
			},
		});
	}

	// 可替换的输入框零件：登记的各层、零件位与状态。
	const replaceable = {
		send: {
			layers: [],
			slot: window.flowerParts.slot(parts.send, "send", () => Object.freeze({})),
			state: sendState,
		},
		input: {
			layers: [],
			slot: window.flowerParts.slot(parts.input, "input", inputApi, {
				// 被替换时 #prompt 退出 Tab 顺序：它收到焦点就转给插件，留在顺序里会让 Shift+Tab 出不去。
				replaced(on) {
					if (on) prompt.setAttribute("tabindex", "-1");
					else prompt.removeAttribute("tabindex");
				},
			}),
			state: inputState,
		},
	};

	/** 本轮同步代码里的多次变化合并成一次通知。@param {"send" | "input"} part 零件 @returns {void} */
	function notify(part) {
		if (part === "send" ? sendPending : inputPending) return;
		if (part === "send") sendPending = true;
		else inputPending = true;
		queueMicrotask(() => {
			if (part === "send") sendPending = false;
			else inputPending = false;
			const target = replaceable[part];
			target.slot.update(target.state());
		});
	}

	let watching = false;
	/**
	 * 第一次有零件替换登记时开始观察：发送键的状态属性，输入框的提示文字与可用，以及 Flower 对文字的每一次写入
	 * （在 #prompt 上拦截 value 的写入，草稿恢复、发送后清空等不发 input 的路径也算在内）。不装插件时什么都不挂。
	 * @returns {void}
	 */
	function watch() {
		if (watching) return;
		watching = true;
		new MutationObserver(() => notify("send")).observe(parts.send, {
			attributes: true,
			attributeFilter: ["data-state", "title", "disabled"],
		});
		new MutationObserver(() => notify("input")).observe(prompt, {
			attributes: true,
			attributeFilter: ["placeholder", "disabled"],
		});
		let owner = Object.getPrototypeOf(prompt);
		while (owner && !Object.getOwnPropertyDescriptor(owner, "value")) owner = Object.getPrototypeOf(owner);
		const native = Object.getOwnPropertyDescriptor(owner, "value");
		Object.defineProperty(prompt, "value", {
			configurable: true,
			get() {
				return native.get.call(this);
			},
			set(next) {
				native.set.call(this, next);
				if (syncing === undefined || String(next) !== syncing) notify("input");
			},
		});
		prompt.addEventListener("input", () => {
			if (syncing === undefined) notify("input");
		});
		// Flower 各处的 prompt.focus() 照旧：#prompt 收到焦点时转给插件编辑器。
		prompt.addEventListener("focus", () => {
			const holder = replaceable.input.slot.holder();
			if (!holder) return;
			try {
				const instance = replaceable.input.slot.instance();
				if (typeof instance?.focus === "function") instance.focus();
				else holder.querySelector(focusable)?.focus();
			} catch (error) {
				console.warn("插件输入区未能取得焦点：", error);
			}
		});
		// 组字与失焦由内核桥接到 #prompt：回车发送与补全列表靠它们判断是否在组字、何时关上列表。
		for (const type of ["compositionstart", "compositionend"])
			parts.input.addEventListener(type, (event) => {
				if (event.target !== prompt && replaceable.input.slot.holder()?.contains(event.target))
					prompt.dispatchEvent(new Event(type));
			});
		parts.input.addEventListener("focusout", (event) => {
			const holder = replaceable.input.slot.holder();
			if (!holder?.contains(event.target)) return;
			const next = event.relatedTarget;
			if (next === prompt || holder.contains(next)) return;
			prompt.dispatchEvent(new Event("blur"));
		});
	}

	window.flowerComposer = Object.freeze({
		/**
		 * 输入框换了主人（切换会话、恢复草稿）后调用：替换输入区的插件重新挂载、拿到新会话的文字，旧接口作废。
		 * @returns {void}
		 */
		rebind() {
			replaceable.input.slot.remount(inputState());
		},
	});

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
		// 输入区被插件替换时，替换容器随输入区一起放回，编辑器不离开页面（发送键的容器在按钮里，不受影响）。
		const holder = replaceable.input.slot.holder();
		if (holder) parts.input.append(holder);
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
		 * 用插件自己的实现替换输入框的一个零件：外层元素（发送键按钮、输入区）、ID、事件与在编排里的位置不变，
		 * 插件内容挂进外层里的容器，状态变化时调用 update。后登记的生效，注销或出错时露出前一个，都没有时是内置实现。
		 * @param {{part: "input" | "send", mount: (el: HTMLElement, api: object) => ({update?: (state: object) => void, focus?: () => void, dispose?: () => void} | void)}} item 零件与挂载函数
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		replace({ part, mount }, plugin) {
			const target = Object.hasOwn(replaceable, part) ? replaceable[part] : undefined;
			if (!target) throw new Error(`没有可替换的输入框零件「${part}」，只能是 input 或 send`);
			window.flowerParts.check(mount, "输入框零件");
			watch();
			const layer = { mount, plugin: plugin.id };
			target.layers.push(layer);
			const failure = target.slot.apply(target.layers, target.state());
			// 新登记的这个挂载失败：撤掉它（露出前一个），按插件加载失败处理。
			if (failure) {
				target.layers.splice(target.layers.indexOf(layer), 1);
				target.slot.apply(target.layers, target.state());
				throw failure;
			}
			return {
				dispose() {
					target.layers.splice(target.layers.indexOf(layer), 1);
					target.slot.apply(target.layers, target.state());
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
