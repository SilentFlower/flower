/**
 * 替换类视图：插件可替换首页建议区（home）与新对话的标识区（empty）。
 * 每个视图位的外层元素、事件与标记由内核保留，插件的 render(data) 拿到与内置实现相同的数据，返回内容元素；
 * 同一视图位后登记的生效，注销或渲染出错时露出下面一层，全部注销时恢复页面里的内置内容。
 */
(() => {
	const { element } = window.flowerUI;
	const slots = new Map(
		[
			// 首页建议区：内置内容也是一个插件（ui/plugins/home），停用后这里为空。
			["home", "home-suggestions", { connected: true }],
			// 新对话的标识区：内置内容是页面里的头像与字标、伙伴介绍和自定义标题。
			["empty", "empty", { partner: null, title: "" }],
		].map(([name, id, data]) => [name, { container: document.getElementById(id), data, key: "", layers: [] }]),
	);
	// 隐藏内置内容的样式按 .view-slot 加重，盖过「伙伴介绍显示时为 flex」这类同级规则。
	for (const { container } of slots.values()) container.classList.add("view-slot");

	/** 按最上面一层重画视图位；出错的层跳过并告警，都不可用时露出内置内容。@param {string} name 视图位 @returns {void} */
	function paint(name) {
		const slot = slots.get(name);
		slot.holder?.remove();
		slot.holder = undefined;
		delete slot.container.dataset.viewReplaced;
		for (const layer of [...slot.layers].reverse()) {
			try {
				const content = layer.render(slot.data);
				if (content?.nodeType !== 1) throw new Error("render 要返回一个元素");
				// 外壳不参与排版（display: contents），内容按视图位原有的版式排布。
				const holder = element("div", "view-replacement");
				holder.dataset.view = name;
				holder.append(content);
				slot.container.append(holder);
				slot.container.dataset.viewReplaced = "true";
				slot.holder = holder;
				return;
			} catch (error) {
				console.warn(`插件「${layer.plugin}」替换的视图「${name}」未能显示：`, error);
			}
		}
	}

	window.flowerViews = Object.freeze({
		/**
		 * 视图位的数据有变化时重画（内容相同不重画）。由拥有这块界面的内核模块调用。
		 * @param {string} name 视图位
		 * @param {object} data 与内置实现相同的数据
		 * @returns {void}
		 */
		refresh(name, data) {
			const slot = slots.get(name);
			const key = JSON.stringify(data);
			if (!slot || key === slot.key) return;
			slot.key = key;
			slot.data = data;
			if (slot.layers.length) paint(name);
		},
	});

	window.flowerPlugins.registry("views", {
		/**
		 * 替换一个视图位的内容。
		 * @param {{view: "home" | "empty", render: (data: object) => Element}} item 视图位与渲染函数
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		replace({ view, render }, plugin) {
			if (!slots.has(view)) throw new Error(`没有可替换的视图「${view}」`);
			if (typeof render !== "function") throw new Error("替换视图要提供 render");
			const layer = { plugin: plugin.id, render };
			slots.get(view).layers.push(layer);
			paint(view);
			return {
				dispose() {
					const { layers } = slots.get(view);
					layers.splice(layers.indexOf(layer), 1);
					paint(view);
				},
			};
		},
	});
})();
