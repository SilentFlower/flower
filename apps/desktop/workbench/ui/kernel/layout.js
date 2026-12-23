/**
 * 布局扩展点：插件在窗口四边加自己的区域（应用栏、公告条、状态栏），用网格模板重排侧栏、主区、右栏与自己的区域（arrange），
 * 重排标题栏里的内容（titlebar）。
 * 内置网格不动：#workbench 按四边厚度留出内边距，区域固定定位在留出的位置；标题栏用负外边距伸到右边区域上方
 * （右上角是 Windows 系统按钮），上边区域落在主区、右栏与设置页的上外边距里。厚度只在登记与注销时变化。
 * 右栏的窄窗判定也在这里：按扣除左右区域后的可用宽度写 #workbench[data-narrow]（媒体查询量的是整个窗口，
 * 加了左右区域后会让右栏在实际已经放不下时仍按宽窗排布）。厚度、窄窗或骨架变化时发 flower-layout 事件，
 * 右栏与内置浏览器视图据此重排、重报位置。
 * 骨架：大零件不搬动 DOM（右栏里有 iframe，移动会重新加载），只写 #workbench[data-skeleton] 与模板变量，
 * 摆放与各状态的列宽见 ui/skeleton.css；标题栏固定在最上面、占满宽度。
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

	/**
	 * 重算窄窗；厚度变了或窄窗变了就通知。插件骨架里侧栏与插件自己的列可能比内置侧栏宽：主区那一行里其余的列占掉之后，
	 * 主区留不出 310、右栏留不出 320 时同样改为抽屉，否则右栏会被挤到比最小宽度还窄。
	 * @param {boolean} changed 厚度是否已变 @returns {void}
	 */
	function measure(changed) {
		const room = innerWidth - thickness("left") - thickness("right");
		const next = room <= narrowWidth || (Boolean(active) && room - besideWidth() < sideBySide);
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

	// 插件骨架：后登记的生效，注销后露出前一个，都没有时是内置网格。
	const builtinAreas = ["sidebar", "main", "panel"];
	const areaName = /^[a-z][a-z0-9-]{0,31}$/;
	const templateLimit = 500;
	// 并排时主区与右栏至少要的宽度（主区 310、右栏 320，与 ui/skeleton.css 和 workspace-panel.js 一致）。
	const sideBySide = 310 + 320;
	const skeletons = [];
	let active;
	let watching = false;

	/**
	 * 骨架里主区与右栏以外的列实际占的宽度：读网格算好的列宽（像素），这些列（侧栏、插件区域）在主区那一行同样占地方。
	 * 没有排版接口的环境按 0 算。
	 * @returns {number} 宽度（像素）
	 */
	function besideWidth() {
		if (typeof getComputedStyle !== "function") return 0;
		const widths = getComputedStyle(workbench)
			.gridTemplateColumns.replace(/\[[^\]]*\]/g, " ")
			.trim()
			.split(/\s+/)
			.map(Number.parseFloat);
		return widths.reduce(
			(sum, width, index) => (index === active.mainColumn || index === active.panelColumn ? sum : sum + (width || 0)),
			0,
		);
	}

	/**
	 * 把轨道列表按最外层的空格拆开，去掉网格线名（[名字]）。
	 * @param {string} value 轨道列表 @returns {string[]} 各列的轨道
	 */
	function tracks(value) {
		const found = [];
		let depth = 0;
		let current = "";
		for (const char of value.replace(/\[[^\]]*\]/g, " ")) {
			if (char === "(") depth++;
			if (char === ")") depth--;
			if (/\s/.test(char) && depth === 0) {
				if (current) found.push(current);
				current = "";
			} else current += char;
		}
		if (current) found.push(current);
		return found;
	}

	addEventListener("resize", () => measure(false));
	measure(false);

	/**
	 * 校验骨架模板并算出右栏停靠在主区哪一侧。
	 * @param {{areas: string[], columns: string, rows: string, regions?: Record<string, Function>}} item 模板
	 * @returns {{grid: string[][], side: "left" | "right", sidebar: boolean, columns: string, rows: string}} 模板
	 */
	function template({ areas, columns, rows, regions = {} }) {
		if (!Array.isArray(areas) || !areas.length || areas.length > 8) throw new Error("骨架的 areas 要是 1–8 行的数组");
		const grid = areas.map((row) => {
			if (typeof row !== "string") throw new Error("骨架的 areas 每一行要是文字");
			return row
				.trim()
				.split(/\s+/)
				.map((name) => (/^\.+$/.test(name) ? "." : name));
		});
		const width = grid[0].length;
		if (width > 8 || grid.some((row) => row.length !== width))
			throw new Error("骨架的 areas 每行格数要相同（最多 8 格）");
		if (!regions || typeof regions !== "object" || Array.isArray(regions)) throw new Error("骨架的 regions 要是对象");
		for (const [name, render] of Object.entries(regions)) {
			if (!areaName.test(name) || builtinAreas.includes(name) || name === "titlebar")
				throw new Error(`区域名「${name}」只能用小写字母、数字与连字符，以字母开头，且不能与内置区域同名`);
			if (typeof render !== "function") throw new Error(`区域「${name}」要提供渲染函数`);
		}
		const allowed = new Set([...builtinAreas, ...Object.keys(regions)]);
		const cells = new Map();
		for (const [row, names] of grid.entries())
			for (const [column, name] of names.entries()) {
				if (name === ".") continue;
				if (!allowed.has(name)) throw new Error(`骨架的 areas 里有没定义的区域「${name}」`);
				if (!cells.has(name)) cells.set(name, []);
				cells.get(name).push([row, column]);
			}
		// 每个区域都要是一块矩形，否则浏览器会整张模板作废。
		for (const [name, list] of cells) {
			const rowsOf = list.map(([row]) => row);
			const columnsOf = list.map(([, column]) => column);
			const [top, bottom] = [Math.min(...rowsOf), Math.max(...rowsOf)];
			const [left, right] = [Math.min(...columnsOf), Math.max(...columnsOf)];
			if (list.length !== (bottom - top + 1) * (right - left + 1)) throw new Error(`骨架的区域「${name}」要是一块矩形`);
		}
		for (const name of Object.keys(regions)) if (!cells.has(name)) throw new Error(`区域「${name}」没有放进 areas`);
		if (!cells.has("main") || !cells.has("panel")) throw new Error("骨架要放主区 main 与右栏 panel");
		// 右栏拖宽、窄窗抽屉与放大都按左右停靠计算：两者要在同一行，停靠方向取这一行里的先后。
		const shared = grid.find((names) => names.includes("main") && names.includes("panel"));
		if (!shared) throw new Error("骨架的主区 main 与右栏 panel 要在同一行");
		for (const [label, value] of [
			["columns", columns],
			["rows", rows],
		]) {
			if (typeof value !== "string" || !value.trim() || value.length > templateLimit)
				throw new Error(`骨架的 ${label} 要是不超过 ${templateLimit} 字的网格轨道`);
			if (globalThis.CSS?.supports && !CSS.supports(`grid-template-${label}`, value))
				throw new Error(`骨架的 ${label} 不是有效的网格轨道`);
		}
		// 主区与右栏的列宽要用内核的轨道变量：写死的列宽会让收起右栏、扩窗冻结与拖宽失效。
		// 逐列对上区域：主区与右栏各占一列、各用自己的轨道，换了左右或漏了一列时在登记时就报错，
		// 而不是等右栏收起时主区被压成 0 宽。
		const list = tracks(columns);
		if (list.some((track) => /^repeat\(/i.test(track)))
			throw new Error("骨架的 columns 不要用 repeat()，每一列写一个轨道");
		if (list.length !== width) throw new Error(`骨架的 columns 有 ${list.length} 列，与 areas 每行的 ${width} 格不一致`);
		const columnOf = (name, track) => {
			const used = new Set(cells.get(name).map(([, column]) => column));
			const [column] = used;
			if (
				used.size !== 1 ||
				list[column] !== `var(${track})` ||
				list.filter((item) => item === `var(${track})`).length !== 1
			)
				throw new Error(`骨架的 ${name} 要独占一列，这一列（也只有这一列）的轨道写 var(${track})`);
			return column;
		};
		return {
			grid,
			side: shared.indexOf("panel") > shared.indexOf("main") ? "right" : "left",
			sidebar: cells.has("sidebar"),
			mainColumn: columnOf("main", "--track-main"),
			panelColumn: columnOf("panel", "--track-panel"),
			columns,
			rows,
		};
	}

	/**
	 * 套用最后登记的骨架。模板没放侧栏时，设置页期间回到内置网格：设置栏目导航与返回按钮都在侧栏里，隐藏了就回不去。
	 * @returns {void}
	 */
	function applySkeleton() {
		const top = skeletons.at(-1);
		const next = top && (top.sidebar || !workbench.hasAttribute("data-management")) ? top : undefined;
		if (next === active) return;
		for (const node of active?.nodes ?? []) node.remove();
		active = next;
		const width = next?.grid[0].length ?? 0;
		const values = next && {
			"--skeleton-areas": [Array(width).fill("titlebar"), Array(width).fill("."), ...next.grid]
				.map((names) => `"${names.join(" ")}"`)
				.join(" "),
			"--skeleton-columns": next.columns,
			"--skeleton-rows": next.rows,
		};
		for (const name of ["--skeleton-areas", "--skeleton-columns", "--skeleton-rows"])
			if (values) workbench.style.setProperty(name, values[name]);
			else workbench.style.removeProperty(name);
		if (next) {
			workbench.dataset.skeleton = next.plugin;
			if (next.sidebar) delete workbench.dataset.skeletonSidebar;
			else workbench.dataset.skeletonSidebar = "none";
			workbench.append(...next.nodes);
		} else {
			delete workbench.dataset.skeleton;
			delete workbench.dataset.skeletonSidebar;
		}
		// 右栏按新的停靠方向重排，浏览器视图按零件的新位置重报（只平移、尺寸不变时 ResizeObserver 不触发）；
		// 窄窗按新骨架里其余列的宽度重算。
		measure(true);
	}

	// 标题栏编排：零件是 Flower 的元素，插件只移动；没放的进隐藏容器，元素与 ID 都在、照常更新。
	const chrome = workbench.querySelector(".chrome-content");
	const titleParts = Object.freeze({
		title: chrome.querySelector(".chrome-title"),
		update: document.getElementById("desktop-update-ready"),
		actions: document.getElementById("conversation-actions-open"),
	});
	const titleHome = Object.values(titleParts);
	const titleStash = document.createElement("span");
	titleStash.className = "chrome-stash";
	titleStash.hidden = true;
	const titleLayouts = [];

	/**
	 * 套用标题栏编排：先放回内置顺序，再从最后登记的往前试，第一个渲染成功的生效。
	 * @returns {Error | undefined} 最后登记的那个编排失败的原因
	 */
	function arrangeTitlebar() {
		const focused = document.activeElement;
		chrome.replaceChildren(...titleHome);
		let failure;
		for (const layout of [...titleLayouts].reverse()) {
			if (layout.broken) continue;
			try {
				const node = layout.render(titleParts);
				if (typeof node?.then === "function") {
					layout.broken = true;
					node.then(arrangeTitlebar, arrangeTitlebar);
					throw new Error("标题栏编排的 render 须同步完成，不能返回 Promise");
				}
				if (node?.nodeType !== 1) throw new Error("标题栏编排的 render 要返回一个元素");
				const shell = document.createElement("div");
				shell.className = "chrome-layout";
				shell.dataset.plugin = layout.plugin;
				shell.append(node);
				chrome.append(shell);
				for (const part of titleHome) if (!shell.contains(part)) titleStash.append(part);
				chrome.append(titleStash);
				break;
			} catch (error) {
				failure ??= layout === titleLayouts.at(-1) ? error : undefined;
				console.warn(`插件「${layout.plugin}」的标题栏编排未能套用：`, error);
				chrome.replaceChildren(...titleHome);
			}
		}
		if (focused !== document.activeElement && chrome.contains(focused) && focused.getClientRects().length)
			focused.focus({ preventScroll: true });
		return failure;
	}

	window.flowerLayout = Object.freeze({
		/** @returns {{left: number, right: number, top: number, bottom: number}} 四边区域的厚度（像素） */
		edges: () => Object.fromEntries(Object.keys(limits).map((edge) => [edge, thickness(edge)])),
		/** @returns {boolean} 扣除左右区域后是否为窄窗（右栏改为抽屉） */
		narrow: () => narrow,
		/** @returns {{side: "left" | "right", sidebar: boolean} | undefined} 生效的插件骨架：右栏停靠在主区哪一侧、有没有放侧栏 */
		skeleton: () => active && { side: active.side, sidebar: active.sidebar },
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
		/**
		 * 用网格模板重排标题栏以下的界面：侧栏、主区、右栏与插件自己的区域按区域名摆放。后登记的生效，注销后露出前一个。
		 * @param {{areas: string[], columns: string, rows: string, regions?: Record<string, (el: HTMLElement) => ({dispose?: () => void} | void)>}} item
		 *   模板：areas 每行一串区域名（. 为空格）；columns 里要有 var(--track-main) 与 var(--track-panel)；regions 是插件自己的区域
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		arrange({ areas, columns, rows, regions }, plugin) {
			const shape = template({ areas, columns, rows, regions });
			const nodes = [];
			const mounted = [];
			try {
				for (const [name, render] of Object.entries(regions ?? {})) {
					const node = document.createElement("div");
					node.className = "skeleton-region";
					Object.assign(node.dataset, { region: "plugin", area: name, plugin: plugin.id });
					node.style.gridArea = name;
					// 先在未挂载的容器里渲染，成功后随骨架生效才挂上；须同步完成，规则同四边区域。
					const result = render(node);
					if (typeof result?.then === "function") {
						result.then(undefined, () => {});
						throw new Error("区域的渲染须同步完成，不能返回 Promise");
					}
					nodes.push(node);
					mounted.push(result);
				}
			} catch (error) {
				for (const result of mounted) result?.dispose?.();
				throw error;
			}
			const entry = { ...shape, nodes, plugin: plugin.id };
			skeletons.push(entry);
			// 设置页的进出决定没放侧栏的骨架要不要暂时让位；侧栏折叠或展开、换皮肤（侧栏宽随皮肤变）改变其余列的宽度，窄窗要重算。
			// 换皮肤多在设置页里，回来时骨架没变、applySkeleton 不会重算，所以单独听 flower-theme。
			if (!watching) {
				watching = true;
				new MutationObserver((records) => {
					if (records.some(({ attributeName }) => attributeName === "data-management")) applySkeleton();
					else if (active) measure(false);
				}).observe(workbench, { attributes: true, attributeFilter: ["data-management", "data-sidebar"] });
				window.addEventListener("flower-theme", () => {
					if (active) measure(false);
				});
			}
			applySkeleton();
			return {
				dispose() {
					// 先撤下并复原布局，插件自己的清理出错也不影响。
					skeletons.splice(skeletons.indexOf(entry), 1);
					applySkeleton();
					for (const node of nodes) node.remove();
					for (const result of mounted) {
						try {
							result?.dispose?.();
						} catch (error) {
							console.warn(`插件「${plugin.id}」的骨架区域清理出错：`, error);
						}
					}
				},
			};
		},
		/**
		 * 编排标题栏里的内容：render 拿到零件（title 标题组、update 更新提示、actions 导出与分享），放进自己的元素后返回它。
		 * 标题栏本身固定在最上面、占满宽度；后登记的生效，出错或注销时露出前一个，都没有时是内置版式。
		 * @param {{render: (parts: object) => Element}} item 编排
		 * @param {{id: string}} plugin 登记的插件
		 * @returns {{dispose: () => void}} 注销
		 */
		titlebar({ render }, plugin) {
			if (typeof render !== "function") throw new Error("标题栏编排要提供 render");
			if (render.constructor?.name === "AsyncFunction")
				throw new Error("标题栏编排的 render 须同步完成，不能是 async 函数");
			const layout = { render, plugin: plugin.id };
			titleLayouts.push(layout);
			const failure = arrangeTitlebar();
			if (failure) {
				titleLayouts.splice(titleLayouts.indexOf(layout), 1);
				arrangeTitlebar();
				throw failure;
			}
			return {
				dispose() {
					titleLayouts.splice(titleLayouts.indexOf(layout), 1);
					arrangeTitlebar();
				},
			};
		},
	});
})();
