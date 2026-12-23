/**
 * 回复扩展点：在主会话助手回复的操作条里加插件按钮（addAction），按语言把回复里的代码块交给插件渲染（addBlock），
 * 重新编排提问气泡与回复卡片的内容（layout），用插件自己的实现替换回复正文（replace，见 ui/kernel/parts.js）。
 * 只在主会话开启：消息视图收到 extensions 时才读这里的登记，群聊、侧边追问与导出不受影响。
 * 登记变化时推进版本并通知消息视图重画（与 views.js 的逐项视图相同）；同一插件激活时的多次登记合并成一次通知，
 * 免得长会话里每登记一项就把全部回复重画一遍。
 */
(() => {
	const actions = [];
	const blocks = [];
	const layouts = [];
	// 回复正文的替换：每段正文（首段与每条插话后的一段）各挂载一次。
	const bodies = [];
	const watchers = new Set();
	const versions = { actions: 0, blocks: 0, layouts: 0, bodies: 0 };
	const valid = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
	// 代码块语言即围栏后的第一个词，按小写比较；允许 c++、c#、objective-c 一类的写法。
	const language = /^[a-z0-9][a-z0-9_+#.-]{0,39}$/;
	let pending = false;

	/** 登记变化：推进版本，本轮同步代码跑完后统一通知消息视图。@param {"actions" | "blocks" | "layouts" | "bodies"} kind 哪类登记 @returns {void} */
	function changed(kind) {
		versions[kind]++;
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
	 * 按登记的消息编排重排一条提问或回复的内容：每次先按内置的父子关系与顺序放回全部零件（插件塞进零件里的东西一并清掉），
	 * 再从最后登记的往前试，第一个渲染成功的生效；抛错的撤掉它放的东西再试下一个，都不行就是内置版式。
	 * 零件始终在容器里：插件的版式放进容器里的外壳，没放的零件进容器里的隐藏容器，元素都在、照常更新。
	 * @param {"prompt" | "reply"} kind 提问还是回复
	 * @param {HTMLElement} host 提问或回复容器（内核保留，标记、分享勾选与选中文字工具条靠它）
	 * @param {Record<string, HTMLElement>} parts 交给插件的零件
	 * @param {() => [HTMLElement, Node[]][]} homes 内置版式里各层的父元素与子元素（按顺序，取当前的：插话段会增加）
	 * @param {{sessionId: string, turnId: string, info: () => object}} turn 这一轮
	 * @returns {void}
	 */
	function arrange(kind, host, parts, homes, turn) {
		const focused = document.activeElement;
		const restore = () => {
			for (const [parent, children] of homes()) parent.replaceChildren(...children);
			host.classList.remove("message-arranged");
		};
		restore();
		for (const layout of [...layouts].reverse()) {
			if (!layout[kind] || layout.broken) continue;
			try {
				const node = layout[kind](parts, turn);
				// 同步函数里调了异步代码：异步部分会在之后挪动零件，这一编排不再使用，结束后统一重排把零件收回。
				if (typeof node?.then === "function") {
					layout.broken = true;
					node.then(
						() => changed("layouts"),
						() => changed("layouts"),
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
				console.warn(
					`插件「${layout.plugin}」的消息编排出错，第 ${turn.turnId} 轮的${kind === "prompt" ? "提问" : "回复"}不用它：`,
					error,
				);
				restore();
			}
		}
		// 移动元素会让它失去焦点：焦点原在这条消息里（如键盘停在复制按钮上）时放回去。
		if (focused !== document.activeElement && host.contains(focused) && focused.getClientRects().length)
			focused.focus({ preventScroll: true });
	}

	/**
	 * 一段回复正文的控制器：没有替换时就是内置 Markdown 视图；有替换时内置视图暂停（只记下最新原文），
	 * 插件内容挂进正文元素里的容器，按原文与状态更新。接口与 Markdown 视图相同，消息视图照常调用。
	 * @param {HTMLElement} root 正文元素（外层由内核保留：选中文字工具条、分享勾选、编排都靠它）
	 * @param {object} markdown 这段正文的 Markdown 视图
	 * @param {{reply: () => {sessionId: string, turnId: string, status: string}, segment: number, openLink: (url: string) => void}} context
	 *   回复信息（取最新）、第几段（0 为首段，之后是每条插话后的一段）与打开链接
	 * @returns {{update: (source: string, done?: boolean) => void, redraw: () => void, flush: () => void, dispose: () => void}} 控制器
	 */
	function body(root, markdown, { reply, segment, openLink }) {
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
		const state = () => {
			const { sessionId, turnId, status } = reply();
			return { text: source, done, status, segment, sessionId, turnId };
		};
		/**
		 * 登记变了才重新套用（流式逐帧只比一次版本），再把最新原文交给生效的替换。
		 * 先于内置视图的更新：要替换时内置视图先暂停，不会先画一遍再清掉。
		 * @returns {void}
		 */
		const paint = () => {
			if (version !== versions.bodies) {
				version = versions.bodies;
				slot.apply(bodies, state());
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

	window.flowerMessages = Object.freeze({
		body,
		actions: Object.freeze({
			/** @returns {object[]} 当前登记的回复按钮，按 order 排列 */
			list: () => [...actions].sort((a, b) => a.order - b.order),
			/** @returns {number} 回复按钮的登记版本，登记或注销时加一 */
			version: () => versions.actions,
		}),
		blocks: Object.freeze({
			/**
			 * 某语言的代码块渲染；同一语言后登记的生效。
			 * @param {string} lang 小写的语言名 @returns {{lang: string, render: Function, plugin: string} | undefined} 登记项
			 */
			find: (lang) => blocks.findLast((entry) => entry.lang === lang),
			/** @returns {number} 代码块渲染的登记版本，登记或注销时加一 */
			version: () => versions.blocks,
		}),
		layouts: Object.freeze({
			/** @returns {boolean} 是否有消息编排 */
			any: () => layouts.length > 0,
			/** @returns {number} 消息编排的登记版本，登记、注销或编排失效时加一 */
			version: () => versions.layouts,
			arrange,
		}),
		/**
		 * 登记变化时通知消息视图重画。
		 * @param {() => void} callback 重画 @returns {void}
		 */
		watch(callback) {
			watchers.add(callback);
		},
	});

	window.flowerPlugins.registry("messages", {
		/**
		 * 在主会话助手回复的操作条里加一个图标按钮，排在内置按钮之前。
		 * @param {{id: string, title: string, icon?: string, order?: number, when?: (reply: object) => boolean, onClick: (reply: object, button: HTMLElement) => void}} item 按钮；不给 when 时回复结束后显示
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		addAction({ id, title, icon, order, when, onClick }, plugin) {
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
				plugin: plugin.id,
			});
			actions.push(entry);
			changed("actions");
			return {
				dispose() {
					actions.splice(actions.indexOf(entry), 1);
					changed("actions");
				},
			};
		},
		/**
		 * 把主会话回复里标了该语言的代码块交给插件渲染。
		 * @param {{lang: string, render: (code: string, el: HTMLElement, state: {done: boolean}) => void}} item 语言与渲染函数
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		addBlock({ lang, render }, plugin) {
			const name = String(lang ?? "").toLowerCase();
			if (!language.test(name)) throw new Error("代码块语言只能用字母、数字与 _ + # . -，最长 40 个字符");
			if (typeof render !== "function") throw new Error("代码块渲染要提供 render");
			const entry = Object.freeze({ lang: name, render, plugin: plugin.id });
			blocks.push(entry);
			changed("blocks");
			return {
				dispose() {
					blocks.splice(blocks.indexOf(entry), 1);
					changed("blocks");
				},
			};
		},
		/**
		 * 重新编排主会话的提问气泡与回复卡片的内容：Flower 交出零件，插件放进自己的版式并返回它。
		 * 每轮首次显示与登记变化时调用，不随流式输出逐帧调用；后登记的生效，某轮渲染出错时那一轮回到前一个编排或内置版式。
		 * @param {{prompt?: (parts: object, turn: object) => HTMLElement, reply?: (parts: object, turn: object) => HTMLElement}} item 编排
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		layout({ prompt, reply }, plugin) {
			if (prompt === undefined && reply === undefined) throw new Error("消息编排要提供 prompt 或 reply");
			for (const render of [prompt, reply]) {
				if (render !== undefined && typeof render !== "function") throw new Error("消息编排的 prompt 与 reply 要是函数");
				// 异步渲染会在零件已交出、版式还没返回时让出：这期间消息照常更新，零件却不在页面里。
				if (render?.constructor?.name === "AsyncFunction") throw new Error("消息编排须同步完成，不能是 async 函数");
			}
			const entry = { prompt, reply, plugin: plugin.id, broken: false };
			layouts.push(entry);
			changed("layouts");
			return {
				dispose() {
					layouts.splice(layouts.indexOf(entry), 1);
					changed("layouts");
				},
			};
		},
		/**
		 * 用插件自己的实现替换主会话回复的正文：每段正文挂载一次，原文或状态变化时调用 update（流式输出中逐帧，只有变了才调）。
		 * 正文元素、选中文字工具条、分享勾选与在编排里的位置不变；替换后其他插件的代码块与正文里的路径链接由替换的插件自己处理。
		 * 后登记的生效；某段挂载或更新出错时只这一段回到前一层或内置正文。
		 * @param {{part: "body", mount: (el: HTMLElement, api: {openLink: (url: string) => void}) => ({update?: (state: object) => void, dispose?: () => void} | void)}} item 零件与挂载函数
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		replace({ part, mount }, plugin) {
			if (part !== "body") throw new Error(`没有可替换的消息零件「${part}」，只能是 body`);
			window.flowerParts.check(mount, "回复正文");
			const entry = { mount, plugin: plugin.id };
			bodies.push(entry);
			changed("bodies");
			return {
				dispose() {
					bodies.splice(bodies.indexOf(entry), 1);
					changed("bodies");
				},
			};
		},
	});
})();
