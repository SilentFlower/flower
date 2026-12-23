/**
 * 回复扩展点：在助手回复的操作条里加插件按钮（addAction），按语言把回复里的代码块交给插件渲染（addBlock），
 * 重新编排提问气泡与回复卡片的内容（layout），用插件自己的实现替换回复正文（replace，见 ui/kernel/parts.js）。
 * 作用的地方由登记时的 surfaces 决定：main（主会话，缺省）、side（侧边追问）、group（群聊）。消息视图收到 extensions 时
 * 才按自己所在的地方读这里的登记（scope），导出与计划卡不读。
 * 登记变化时按地方分别推进版本并通知消息视图重画（与 views.js 的逐项视图相同）：只作用于群聊的登记不让主会话的历史回复重画；
 * 同一插件激活时的多次登记合并成一次通知，免得长会话里每登记一项就把全部回复重画一遍。
 */
(() => {
	const surfaceNames = ["main", "side", "group"];
	const actions = [];
	const blocks = [];
	const layouts = [];
	// 回复正文的替换：每段正文（首段与每条插话后的一段）各挂载一次。
	const bodies = [];
	const watchers = new Set();
	const versions = Object.fromEntries(
		["actions", "blocks", "layouts", "bodies"].map((kind) => [
			kind,
			Object.fromEntries(surfaceNames.map((surface) => [surface, 0])),
		]),
	);
	const valid = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
	// 代码块语言即围栏后的第一个词，按小写比较；允许 c++、c#、objective-c 一类的写法。
	const language = /^[a-z0-9][a-z0-9_+#.-]{0,39}$/;
	// 回复还没结束的状态：不给 when 的按钮这时不显示（群聊发言中是 running）。
	const unfinished = new Set(["queued", "running", "cancelling"]);
	// 开启扩展的消息视图登记的节点 → 按点到的元素给出这条消息（右键菜单的 message 目标与回复里选中文字的出处）。
	const owners = new WeakMap();
	let pending = false;

	/**
	 * 校验登记的 surfaces：缺省只作用于主会话，已有插件的行为不变。
	 * @param {unknown} value 登记给的值 @returns {Set<string>} 作用的地方
	 */
	function surfacesOf(value) {
		if (value === undefined) return new Set(["main"]);
		if (!Array.isArray(value) || !value.length || value.some((name) => !surfaceNames.includes(name)))
			throw new Error('surfaces 要是由 "main"、"side"、"group" 组成的非空数组');
		return new Set(value);
	}

	/**
	 * 登记变化：推进它作用的那几处的版本，本轮同步代码跑完后统一通知消息视图。
	 * @param {"actions" | "blocks" | "layouts" | "bodies"} kind 哪类登记 @param {Set<string>} surfaces 作用的地方
	 * @returns {void}
	 */
	function changed(kind, surfaces) {
		for (const surface of surfaces) versions[kind][surface]++;
		if (pending) return;
		pending = true;
		queueMicrotask(() => {
			pending = false;
			for (const watcher of watchers) {
				try {
					watcher();
				} catch (error) {
					console.warn("回复扩展重画出错：", error);
				}
			}
		});
	}

	/**
	 * 按登记的消息编排重排一条消息的内容：每次先按内置的父子关系与顺序放回全部零件（插件塞进零件里的东西一并清掉），
	 * 再从最后登记的往前试，第一个渲染成功的生效；抛错的撤掉它放的东西再试下一个，都不行就是内置版式。
	 * 零件始终在容器里：插件的版式放进容器里的外壳，没放的零件进容器里的隐藏容器，元素都在、照常更新。
	 * @param {string} surface 所在的地方
	 * @param {"prompt" | "reply" | "member"} kind 提问、回复还是群聊成员的发言
	 * @param {HTMLElement} host 消息容器（内核保留，标记、分享勾选与选中文字工具条靠它）
	 * @param {Record<string, HTMLElement>} parts 交给插件的零件
	 * @param {() => [HTMLElement, Node[]][]} homes 内置版式里各层的父元素与子元素（按顺序，取当前的：插话段会增加）
	 * @param {{turnId: string, info: () => object}} turn 这一轮
	 * @returns {void}
	 */
	function arrange(surface, kind, host, parts, homes, turn) {
		const focused = document.activeElement;
		const restore = () => {
			for (const [parent, children] of homes()) parent.replaceChildren(...children);
			host.classList.remove("message-arranged");
		};
		restore();
		for (const layout of [...layouts].reverse()) {
			if (!layout[kind] || layout.broken || !layout.surfaces.has(surface)) continue;
			try {
				const node = layout[kind](parts, turn);
				// 同步函数里调了异步代码：异步部分会在之后挪动零件，这一编排不再使用，结束后统一重排把零件收回。
				if (typeof node?.then === "function") {
					layout.broken = true;
					node.then(
						() => changed("layouts", layout.surfaces),
						() => changed("layouts", layout.surfaces),
					);
					throw new Error("消息编排须同步完成，不能返回 Promise");
				}
				if (node?.nodeType !== 1) throw new Error("消息编排要返回一个元素");
				const shell = document.createElement("div");
				shell.className = "message-layout";
				shell.dataset.plugin = layout.plugin;
				shell.append(node);
				const stash = document.createElement("div");
				stash.className = "message-stash";
				stash.hidden = true;
				host.append(shell, stash);
				// 零件按先外后内排列：消息头没放时署名、状态等随它一起隐藏，不再逐个拆出来。
				for (const part of Object.values(parts)) if (!shell.contains(part) && !stash.contains(part)) stash.append(part);
				host.classList.add("message-arranged");
				break;
			} catch (error) {
				const what = { prompt: "提问", reply: "回复", member: "成员发言" }[kind];
				console.warn(`插件「${layout.plugin}」的消息编排出错，第 ${turn.turnId} 轮的${what}不用它：`, error);
				restore();
			}
		}
		// 移动元素会让它失去焦点：焦点原在这条消息里（如键盘停在复制按钮上）时放回去。
		if (focused !== document.activeElement && host.contains(focused) && focused.getClientRects().length)
			focused.focus({ preventScroll: true });
	}

	/**
	 * 按登记生成一条回复要显示的插件按钮。when 抛错按不显示并告警；没给 when 的回复结束后显示。
	 * @param {string} surface 所在的地方
	 * @param {object} reply 判断用的回复 @param {() => object} latest 点击时取最新的回复
	 * @returns {HTMLElement[]} 按钮，按 order 排列
	 */
	function buttons(surface, reply, latest) {
		const { button, icon } = window.flowerUI;
		const finished = !unfinished.has(reply.status);
		const nodes = [];
		for (const entry of [...actions].sort((a, b) => a.order - b.order)) {
			if (!entry.surfaces.has(surface)) continue;
			let visible = false;
			try {
				visible = entry.when ? Boolean(entry.when(reply)) : finished;
			} catch (error) {
				console.warn(`插件「${entry.plugin}」的回复按钮「${entry.id}」判断是否显示时出错：`, error);
			}
			if (!visible) continue;
			const node = button("", () => entry.onClick(latest(), node), "quiet message-action");
			node.title = entry.title;
			node.setAttribute("aria-label", entry.title);
			node.append(icon(entry.icon));
			Object.assign(node.dataset, { part: "message-action", id: entry.id, plugin: "true" });
			nodes.push(node);
		}
		return nodes;
	}

	/**
	 * 一段回复正文的控制器：没有替换时就是内置 Markdown 视图；有替换时内置视图暂停（只记下最新原文），
	 * 插件内容挂进正文元素里的容器，按原文与状态更新。接口与 Markdown 视图相同，消息视图照常调用。
	 * @param {string} surface 所在的地方
	 * @param {HTMLElement} root 正文元素（外层由内核保留：选中文字工具条、分享勾选、编排都靠它）
	 * @param {object} markdown 这段正文的 Markdown 视图
	 * @param {{reply: () => object, segment: number, openLink: (url: string) => void}} context
	 *   回复信息（取最新：surface、会话或群、turnId、status 等，值要是文字、数字、真假或不变的对象）、
	 *   第几段（0 为首段，之后是每条插话后的一段）与打开链接
	 * @returns {{update: (source: string, done?: boolean) => void, redraw: () => void, flush: () => void, dispose: () => void}} 控制器
	 */
	function body(surface, root, markdown, { reply, segment, openLink }) {
		let source = "";
		let done = true;
		let version;
		const slot = window.flowerParts.slot(
			root,
			"body",
			// 插件画的链接经 Flower 打开（窗口本身不导航），与正文里的链接同一路径。
			(token) =>
				Object.freeze({
					openLink(url) {
						if (token.alive) openLink(String(url));
					},
				}),
			{
				replaced(on) {
					if (on) markdown.suspend();
					else markdown.resume();
				},
			},
		);
		// 回复信息里的 text 是整条回复，这里换成这一段的原文。
		const state = () => ({ ...reply(), text: source, done, segment });
		const layers = () => bodies.filter((entry) => entry.surfaces.has(surface));
		/**
		 * 登记变了才重新套用（流式逐帧只比一次版本），再把最新原文交给生效的替换。
		 * 先于内置视图的更新：要替换时内置视图先暂停，不会先画一遍再清掉。
		 * @returns {void}
		 */
		const paint = () => {
			if (version !== versions.bodies[surface]) {
				version = versions.bodies[surface];
				slot.apply(layers(), state());
			}
			if (!slot.active()) return;
			// 内置视图暂停期间由这里写显隐：空正文照旧隐藏，与内置一致。
			root.toggleAttribute("hidden", !source);
			slot.update(state());
		};
		return {
			update(text, finished = true) {
				source = text;
				done = finished;
				paint();
				markdown.update(text, finished);
			},
			redraw() {
				paint();
				markdown.redraw();
			},
			flush: () => markdown.flush(),
			dispose: () => slot.dispose(),
		};
	}

	/**
	 * 某一处的登记视图：消息视图按自己所在的地方取，只看作用于这里的登记与这里的版本。
	 * @param {string} surface 所在的地方 @returns {object} 这一处的回复按钮、代码块、编排与正文替换
	 */
	function scopeOf(surface) {
		return Object.freeze({
			surface,
			actions: Object.freeze({
				/** @returns {number} 这一处回复按钮的登记版本，相关的登记或注销时加一 */
				version: () => versions.actions[surface],
				/** @param {object} reply 判断用的回复 @param {() => object} latest 点击时的最新回复 @returns {HTMLElement[]} 按钮 */
				buttons: (reply, latest) => buttons(surface, reply, latest),
			}),
			blocks: Object.freeze({
				/**
				 * 某语言的代码块渲染；同一语言后登记的生效。
				 * @param {string} lang 小写的语言名 @returns {{lang: string, render: Function, plugin: string} | undefined} 登记项
				 */
				find: (lang) => blocks.findLast((entry) => entry.lang === lang && entry.surfaces.has(surface)),
				/** @returns {number} 这一处代码块渲染的登记版本 */
				version: () => versions.blocks[surface],
			}),
			layouts: Object.freeze({
				/** @returns {boolean} 这一处是否有消息编排 */
				any: () => layouts.some((entry) => entry.surfaces.has(surface)),
				/** @returns {number} 这一处消息编排的登记版本，登记、注销或编排失效时加一 */
				version: () => versions.layouts[surface],
				arrange: (kind, host, parts, homes, turn) => arrange(surface, kind, host, parts, homes, turn),
			}),
			body: (root, markdown, context) => body(surface, root, markdown, context),
		});
	}
	const scopes = new Map(surfaceNames.map((surface) => [surface, scopeOf(surface)]));

	window.flowerMessages = Object.freeze({
		/**
		 * 某一处的登记视图。
		 * @param {"main" | "side" | "group"} surface 所在的地方 @returns {object} 登记视图
		 */
		scope: (surface) => scopes.get(surface),
		/**
		 * 登记变化时通知消息视图重画。
		 * @param {() => void} callback 重画 @returns {void}
		 */
		watch(callback) {
			watchers.add(callback);
		},
		/**
		 * 消息视图登记自己的节点：右键菜单按点到的元素找到所在的消息。节点移出页面后随之回收。
		 * @param {HTMLElement} node 轮次或发言的节点
		 * @param {(element: Element) => {surface: string, sessionId?: string, groupId?: string, turnId: string, role: "user" | "assistant", text: string}} resolve
		 *   按点到的元素给出这条消息（提问与回复在同一节点里时按元素区分）
		 * @returns {void}
		 */
		own(node, resolve) {
			owners.set(node, resolve);
		},
		/**
		 * 元素所在的消息：从元素往上找最近的登记节点。
		 * @param {Element | null} element 元素 @returns {object | undefined} 消息，不在开启扩展的消息里时为空
		 */
		at(element) {
			for (let node = element; node; node = node.parentElement) {
				const resolve = owners.get(node);
				if (resolve) return resolve(element);
			}
		},
	});

	window.flowerPlugins.registry("messages", {
		/**
		 * 在助手回复的操作条里加一个图标按钮，排在内置按钮之前。
		 * @param {{id: string, title: string, icon?: string, order?: number, when?: (reply: object) => boolean, onClick: (reply: object, button: HTMLElement) => void, surfaces?: string[]}} item
		 *   按钮；不给 when 时回复结束后显示；surfaces 缺省只在主会话
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		addAction({ id, title, icon, order, when, onClick, surfaces }, plugin) {
			if (!valid(id)) throw new Error("回复按钮 id 只能用小写字母、数字与连字符");
			if (actions.some((entry) => entry.id === id)) throw new Error(`回复按钮「${id}」已登记`);
			if (typeof onClick !== "function") throw new Error("回复按钮要提供 onClick");
			if (when !== undefined && typeof when !== "function") throw new Error("回复按钮的 when 要是函数");
			const entry = Object.freeze({
				id,
				title: String(title || id),
				icon: icon ?? "sparkle",
				order: Number(order) || 0,
				when,
				onClick,
				surfaces: surfacesOf(surfaces),
				plugin: plugin.id,
			});
			actions.push(entry);
			changed("actions", entry.surfaces);
			return {
				dispose() {
					actions.splice(actions.indexOf(entry), 1);
					changed("actions", entry.surfaces);
				},
			};
		},
		/**
		 * 把回复里标了该语言的代码块交给插件渲染。
		 * @param {{lang: string, render: (code: string, el: HTMLElement, state: {done: boolean}) => void, surfaces?: string[]}} item 语言与渲染函数
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		addBlock({ lang, render, surfaces }, plugin) {
			const name = String(lang ?? "").toLowerCase();
			if (!language.test(name)) throw new Error("代码块语言只能用字母、数字与 _ + # . -，最长 40 个字符");
			if (typeof render !== "function") throw new Error("代码块渲染要提供 render");
			const entry = Object.freeze({ lang: name, render, surfaces: surfacesOf(surfaces), plugin: plugin.id });
			blocks.push(entry);
			changed("blocks", entry.surfaces);
			return {
				dispose() {
					blocks.splice(blocks.indexOf(entry), 1);
					changed("blocks", entry.surfaces);
				},
			};
		},
		/**
		 * 重新编排提问气泡、回复卡片与群聊成员发言的内容：Flower 交出零件，插件放进自己的版式并返回它。
		 * 每轮首次显示与登记变化时调用，不随流式输出逐帧调用；后登记的生效，某轮渲染出错时那一轮回到前一个编排或内置版式。
		 * @param {{prompt?: Function, reply?: Function, member?: Function, surfaces?: string[]}} item
		 *   编排：prompt 提问（主会话、侧边追问与群聊的用户发言）、reply 回复（主会话与侧边追问）、member 群聊成员的发言
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		layout({ prompt, reply, member, surfaces }, plugin) {
			if (prompt === undefined && reply === undefined && member === undefined)
				throw new Error("消息编排要提供 prompt、reply 或 member");
			for (const render of [prompt, reply, member]) {
				if (render !== undefined && typeof render !== "function")
					throw new Error("消息编排的 prompt、reply 与 member 要是函数");
				// 异步渲染会在零件已交出、版式还没返回时让出：这期间消息照常更新，零件却不在页面里。
				if (render?.constructor?.name === "AsyncFunction") throw new Error("消息编排须同步完成，不能是 async 函数");
			}
			const places = surfacesOf(surfaces);
			if (member && !places.has("group")) throw new Error('编排群聊成员的发言要在 surfaces 里写 "group"');
			const entry = { prompt, reply, member, surfaces: places, plugin: plugin.id, broken: false };
			layouts.push(entry);
			changed("layouts", places);
			return {
				dispose() {
					layouts.splice(layouts.indexOf(entry), 1);
					changed("layouts", places);
				},
			};
		},
		/**
		 * 用插件自己的实现替换回复正文：每段正文挂载一次，原文或状态变化时调用 update（流式输出中逐帧，只有变了才调）。
		 * 正文元素、选中文字工具条、分享勾选与在编排里的位置不变；替换后其他插件的代码块与正文里的路径链接由替换的插件自己处理。
		 * 后登记的生效；某段挂载或更新出错时只这一段回到前一层或内置正文。
		 * @param {{part: "body", mount: (el: HTMLElement, api: {openLink: (url: string) => void}) => ({update?: (state: object) => void, dispose?: () => void} | void), surfaces?: string[]}} item
		 *   零件与挂载函数
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		replace({ part, mount, surfaces }, plugin) {
			if (part !== "body") throw new Error(`没有可替换的消息零件「${part}」，只能是 body`);
			window.flowerParts.check(mount, "回复正文");
			const entry = { mount, surfaces: surfacesOf(surfaces), plugin: plugin.id };
			bodies.push(entry);
			changed("bodies", entry.surfaces);
			return {
				dispose() {
					bodies.splice(bodies.indexOf(entry), 1);
					changed("bodies", entry.surfaces);
				},
			};
		},
	});
})();
