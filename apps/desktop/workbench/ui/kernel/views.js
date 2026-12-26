/**
 * 替换类视图：插件可替换首页建议区（home）、新对话的标识区（empty）、侧栏会话行的内容（session-row）、
 * 助手消息头的署名（message-header）、上下文详情卡的内容（context），以及企业版关卡里的登录界面（login，只收策略指定的登录扩展）。外层元素、事件与标记由内核保留，插件的 render(data) 拿到与内置实现相同的数据，
 * 返回内容元素；同一视图后登记的生效，注销、渲染出错或返回 null（这份数据不替换，如伙伴的新对话）时露出下面一层，
 * 全部注销时恢复内置内容。
 * 首页与标识区是页面上的单个视图位，数据由拥有它的模块经 refresh 交来；会话行与消息头是逐项的视图，
 * 由生成它们的模块在内容或 version 变化时调用 fill，登记变化时经 watch 通知它们重画。
 */
(() => {
	const { element } = window.flowerUI;
	const slots = new Map(
		[
			// 首页建议区：内置内容也是一个插件（ui/plugins/home），停用后这里为空。
			["home", "home-suggestions", { connected: true, allowCustom: true }],
			// 新对话的标识区：内置内容是页面里的头像与字标、伙伴介绍和自定义标题。
			["empty", "empty", { partner: null, title: "" }],
			// 上下文详情卡（输入框里圆环的浮层）的内容：底部的说明与压缩按钮不在替换范围。
			["context", "context-body", { tokens: null, limit: 0, percent: 0, level: "normal", items: [] }],
			// 企业版登录界面（ui/kernel/gate.js 的遮罩里）：内置内容是「没有提供登录界面」的说明。
			["login", "gate-login", { product: "" }],
		].map(([name, id, data]) => [name, { container: document.getElementById(id), data, key: "", layers: [] }]),
	);
	const items = new Map(
		["session-row", "message-header"].map((name) => [name, { layers: [], version: 0, watchers: new Set() }]),
	);
	for (const { container } of slots.values()) container.classList.add("view-slot");

	/**
	 * 用最上面一层的内容替换宿主里的内置内容；返回 null 的层安静跳过，出错的层跳过并告警，都不可用时露出内置内容。
	 * @param {HTMLElement} host 宿主（外层元素）
	 * @param {string} name 视图名
	 * @param {object[]} layers 登记的各层
	 * @param {object} data 与内置实现相同的数据
	 * @returns {boolean} 是否已替换
	 */
	function fill(host, name, layers, data) {
		if (!layers.length && !host.dataset.viewReplaced) return false;
		for (const node of [...host.children]) if (node.classList.contains("view-replacement")) node.remove();
		delete host.dataset.viewReplaced;
		for (const layer of [...layers].reverse()) {
			try {
				const content = layer.render(data);
				// 只有 null 表示这份数据不替换；漏写 return 得到的 undefined 照常告警，方便插件作者发现。
				if (content === null) continue;
				if (content?.nodeType !== 1) throw new Error("render 要返回一个元素或 null");
				// 外壳不参与排版（display: contents），内容按宿主原有的版式排布；用 span 以便放进按钮。
				const holder = element("span", "view-replacement");
				holder.dataset.view = name;
				holder.append(content);
				host.classList.add("view-slot");
				host.append(holder);
				host.dataset.viewReplaced = "true";
				return true;
			} catch (error) {
				console.warn(`插件「${layer.plugin}」替换的视图「${name}」未能显示：`, error);
			}
		}
		return false;
	}

	/** 登记变化后：视图位直接重画，逐项的视图推进版本并通知生成它们的模块。@param {string} name 视图名 @returns {void} */
	function changed(name) {
		const slot = slots.get(name);
		if (slot) {
			fill(slot.container, name, slot.layers, slot.data);
			return;
		}
		const item = items.get(name);
		item.version++;
		for (const watcher of item.watchers) {
			try {
				watcher();
			} catch (error) {
				console.warn(`视图「${name}」重画出错：`, error);
			}
		}
	}

	window.flowerViews = Object.freeze({
		/**
		 * 视图位的数据有变化时重画（内容相同不重画）。由拥有这块界面的内核模块调用。
		 * @param {"home" | "empty" | "context"} name 视图位
		 * @param {object} data 与内置实现相同的数据
		 * @returns {void}
		 */
		refresh(name, data) {
			const slot = slots.get(name);
			const key = JSON.stringify(data);
			if (!slot || key === slot.key) return;
			slot.key = key;
			slot.data = data;
			fill(slot.container, name, slot.layers, data);
		},
		/**
		 * 按当前登记填充一项逐项的视图（会话行、消息头）；没有登记时露出内置内容。
		 * @param {"session-row" | "message-header"} name 视图名
		 * @param {HTMLElement} host 外层元素
		 * @param {object} data 与内置实现相同的数据
		 * @returns {boolean} 是否已替换
		 */
		fill: (name, host, data) => fill(host, name, items.get(name).layers, data),
		/**
		 * 逐项视图的登记版本，登记或注销时加一；生成方把它算进是否重画的判断。
		 * @param {"session-row" | "message-header"} name 视图名
		 * @returns {number} 版本
		 */
		version: (name) => items.get(name).version,
		/**
		 * 登记变化时通知生成方重画。
		 * @param {"session-row" | "message-header"} name 视图名
		 * @param {() => void} callback 重画
		 * @returns {void}
		 */
		watch(name, callback) {
			items.get(name).watchers.add(callback);
		},
	});

	window.flowerPlugins.registry("views", {
		/**
		 * 替换一个视图的内容。
		 * @param {{view: "home" | "empty" | "context" | "session-row" | "message-header" | "login", render: (data: object) => Element}} item 视图与渲染函数
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		replace({ view, render }, plugin) {
			const target = slots.get(view) ?? items.get(view);
			if (!target) throw new Error(`没有可替换的视图「${view}」`);
			// 登录界面收集的是员工的账号：只让企业策略指定的登录扩展提供，别的插件不能冒充。
			if (view === "login" && plugin.id !== window.flower?.policy?.login)
				throw new Error("只有企业策略指定的登录扩展能替换登录界面");
			if (typeof render !== "function") throw new Error("替换视图要提供 render");
			const layer = { plugin: plugin.id, render };
			target.layers.push(layer);
			changed(view);
			return {
				dispose() {
					target.layers.splice(target.layers.indexOf(layer), 1);
					changed(view);
				},
			};
		},
	});
})();
