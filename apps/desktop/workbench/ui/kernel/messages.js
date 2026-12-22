/**
 * 回复扩展点：在主会话助手回复的操作条里加插件按钮（addAction），按语言把回复里的代码块交给插件渲染（addBlock）。
 * 只在主会话开启：消息视图收到 extensions 时才读这里的登记，群聊、侧边追问与导出不受影响。
 * 登记变化时推进版本并通知消息视图重画（与 views.js 的逐项视图相同）；同一插件激活时的多次登记合并成一次通知，
 * 免得长会话里每登记一项就把全部回复重画一遍。
 */
(() => {
	const actions = [];
	const blocks = [];
	const watchers = new Set();
	const versions = { actions: 0, blocks: 0 };
	const valid = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
	// 代码块语言即围栏后的第一个词，按小写比较；允许 c++、c#、objective-c 一类的写法。
	const language = /^[a-z0-9][a-z0-9_+#.-]{0,39}$/;
	let pending = false;

	/** 登记变化：推进版本，本轮同步代码跑完后统一通知消息视图。@param {"actions" | "blocks"} kind 哪类登记 @returns {void} */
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

	window.flowerMessages = Object.freeze({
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
	});
})();
