/**
 * 布局扩展点：插件在窗口四边加自己的区域（应用栏、公告条、状态栏）。
 * 内置网格不动：#workbench 按四边厚度留出内边距，区域固定定位在留出的位置；标题栏用负外边距伸到右边区域上方
 * （右上角是 Windows 系统按钮），上边区域落在主区、右栏与设置页的上外边距里。厚度只在登记与注销时变化。
 * 右栏的窄窗判定也在这里：按扣除左右区域后的可用宽度写 #workbench[data-narrow]（媒体查询量的是整个窗口，
 * 加了左右区域后会让右栏在实际已经放不下时仍按宽窗排布）。厚度或窄窗变化时发 flower-layout 事件，
 * 右栏与内置浏览器视图据此重排、重报位置。
 */
(() => {
	const workbench = document.getElementById("workbench");
	// 左右够放应用栏，上下够放公告条或状态栏；再厚会把右栏与聊天区挤坏。
	const limits = { left: 160, right: 160, top: 120, bottom: 120 };
	const narrowWidth = 980;
	const valid = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
	const regions = Object.fromEntries(Object.keys(limits).map((edge) => [edge, []]));
	const holders = Object.fromEntries(
		Object.keys(limits).map((edge) => {
			const node = document.createElement("div");
			node.className = "layout-edge";
			node.dataset.edge = edge;
			node.hidden = true;
			workbench.append(node);
			return [edge, node];
		}),
	);
	let narrow;

	/** @param {string} edge 哪条边 @returns {number} 这条边上区域的厚度之和（像素） */
	const thickness = (edge) => regions[edge].reduce((sum, region) => sum + region.size, 0);

	/** 重算窄窗；厚度变了或窄窗变了就通知。@param {boolean} changed 厚度是否已变 @returns {void} */
	function measure(changed) {
		const next = innerWidth - thickness("left") - thickness("right") <= narrowWidth;
		if (next !== narrow) {
			narrow = next;
			workbench.toggleAttribute("data-narrow", next);
			changed = true;
		}
		if (changed) window.dispatchEvent(new Event("flower-layout"));
	}

	/** 一条边上的区域变了：写入厚度、更新显隐与窄窗。@param {string} edge 哪条边 @returns {void} */
	function resized(edge) {
		holders[edge].hidden = !regions[edge].length;
		workbench.style.setProperty(`--edge-${edge}`, `${thickness(edge)}px`);
		measure(true);
	}

	addEventListener("resize", () => measure(false));
	measure(false);

	window.flowerLayout = Object.freeze({
		/** @returns {{left: number, right: number, top: number, bottom: number}} 四边区域的厚度（像素） */
		edges: () => Object.fromEntries(Object.keys(limits).map((edge) => [edge, thickness(edge)])),
		/** @returns {boolean} 扣除左右区域后是否为窄窗（右栏改为抽屉） */
		narrow: () => narrow,
	});

	window.flowerPlugins.registry("layout", {
		/**
		 * 在窗口一条边上加一块区域。先在未挂载的容器里渲染，成功后才挂上并计入厚度。
		 * @param {{id: string, edge: "left"|"right"|"top"|"bottom", size: number, order?: number, render: (el: HTMLElement) => ({dispose?: () => void} | void)}} item 区域
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		addRegion({ id, edge, size, order, render }, plugin) {
			if (!valid(id)) throw new Error("区域 id 只能用小写字母、数字与连字符");
			if (!(edge in limits)) throw new Error("区域的 edge 只能是 left、right、top 或 bottom");
			if (!Number.isInteger(size) || size < 1 || size > limits[edge])
				throw new Error(`区域的 size 要是 1–${limits[edge]} 的整数像素`);
			if (typeof render !== "function") throw new Error("区域要提供 render");
			if (Object.values(regions).some((list) => list.some((region) => region.id === id)))
				throw new Error(`区域「${id}」已登记`);
			const node = document.createElement("div");
			node.className = "layout-region";
			Object.assign(node.dataset, { region: "plugin", id, edge });
			node.style.flexBasis = `${size}px`;
			const mounted = render(node);
			// 与插件激活同一规则：渲染须同步完成。异步渲染失败时无从得知，区域会一直空着占位。
			if (typeof mounted?.then === "function") {
				mounted.then(undefined, () => {});
				throw new Error("区域的 render 须同步完成，不能返回 Promise");
			}
			const region = { id, size, order: Number(order) || 0, node, plugin: plugin.id };
			// 按 order 插到同一边的对应位置；只动这一块，别的区域留在原处（输入焦点不丢）。
			const list = regions[edge];
			const index = list.findIndex((item) => item.order > region.order);
			const next = index < 0 ? null : list[index].node;
			list.splice(index < 0 ? list.length : index, 0, region);
			holders[edge].insertBefore(node, next);
			resized(edge);
			return {
				dispose() {
					// 先撤下并复原布局，插件自己的清理出错也不影响。
					list.splice(list.indexOf(region), 1);
					node.remove();
					resized(edge);
					mounted?.dispose?.();
				},
			};
		},
	});
})();
