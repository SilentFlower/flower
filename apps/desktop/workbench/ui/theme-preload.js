/**
 * 主题服务：在首帧前应用皮肤与外观偏好，管理皮肤登记、本机外观偏好与窗口外观同步。
 * 层叠顺序：样式表默认值 < 皮肤变量（行内写在 <html>）< 用户在外观页改过的强调色、成功色、危险色。
 */
window.flowerTheme = (() => {
	const storageKey = "flower.desktop.appearance.v2";
	// 0.1.17 及以前的外观记录会把三种颜色连默认值一起写入，迁移时等于默认值的视为没改过。
	const legacyKey = "flower.desktop.appearance.v1";
	// 当前皮肤的快照。首帧前插件还没激活，只能按上次的快照套用变量、样式表与图标。
	const skinKey = "flower.desktop.skin.v1";
	// 快照是按企业默认皮肤自动套上的（值为当时策略里的皮肤 id）：员工没主动选过，下次启动跟着当前策略走。
	const policyKey = "flower.desktop.skin.policy";
	// 第一项为默认强调色。
	const presets = [
		["花红", "#c8304f"],
		["花瓣紫", "#6c54b4"],
		["深海蓝", "#2f6bd8"],
		["松石绿", "#0f9f8f"],
		["暮光橙", "#e2742b"],
		["玫瑰红", "#d64a7b"],
		["石墨", "#3d4352"],
	];
	const base = Object.freeze({
		mode: "system",
		accent: presets[0][1],
		success: "#1f7d4f",
		danger: "#b8303a",
		title: "你想完成什么？",
		prompt: "描述你想完成的工作…",
	});
	// 外观页的三种颜色各自对应的变量。
	const colorNames = Object.freeze({ accent: "--accent", success: "--good", danger: "--danger" });
	// 企业策略的默认皮肤（appearance.skin）：员工没选过皮肤时用它，员工在外观页主动选过的（含内置皮肤）以员工为准。
	const policySkin = window.flower?.policy?.appearance?.skin;
	// 内置皮肤不用产品名：企业版换了助手名字后，皮肤列表里不出现开源版的品牌。企业指定了默认皮肤时它已不是默认的，
	// 再叫「默认」会让员工以为选它才是公司的样子，改叫「经典」。
	const flower = Object.freeze({
		id: "flower",
		name: policySkin ? "经典" : "默认",
		tokens: Object.freeze({ light: {}, dark: {} }),
	});
	const skins = new Map([[flower.id, flower]]);
	// 皮肤图标只收纯图形元素；脚本、样式、外部内容与事件属性一律拒绝。
	const iconElements = new Set([
		"svg",
		"g",
		"path",
		"circle",
		"ellipse",
		"line",
		"polyline",
		"polygon",
		"rect",
		"defs",
		"clipPath",
		"mask",
		"linearGradient",
		"radialGradient",
		"stop",
		"title",
		"desc",
		"use",
	]);
	// 图标根元素上的绘制属性搬到替换后的 <g> 上，其余根属性丢弃。
	const iconPaint = ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "fill-rule", "clip-rule"];
	const system = window.matchMedia("(prefers-color-scheme: dark)");
	const root = document.documentElement;
	let skin = flower;
	// 安全启动时没套用的外部插件皮肤快照：恢复加载插件后该皮肤登记了就换回，没登记也不清快照。
	let held;
	// 暂存的是企业默认皮肤（不是安全启动暂存的员工快照）：换上后记成「按策略自动套上」。
	let heldByPolicy = false;
	let saved = { mode: base.mode, overrides: {}, title: base.title, prompt: base.prompt };
	let active = saved;
	let written = new Set();
	// 被替换的图标：symbol id → 原来的 viewBox 与子节点；iconsOf 为已套用的皮肤与插件图标版本。
	// 插件图标盖在皮肤图标之上：图标名 → 依次登记的 SVG，最后登记的生效，注销后露出下面一层。
	const pluginIcons = new Map();
	let iconsVersion = 0;
	let iconsAt;
	const replaced = new Map();
	let iconsOf;
	let link;
	let sent;
	let probe;

	function plainText(value, fallback, limit) {
		if (typeof value !== "string") return fallback;
		return value.trim().slice(0, limit) || fallback;
	}

	function validColor(value) {
		return typeof value === "string" && /^#[\da-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
	}

	function luminance(rgb) {
		const [r, g, b] = rgb.map((channel) => {
			const v = channel / 255;
			return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	}

	function contrast(a, b) {
		return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
	}

	function hex(rgb) {
		return `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
	}

	/** 把 CSS 颜色解析成 RGB。十六进制直接算，其余格式借画布解析；含 var() 等无法解析时返回 undefined。@param {unknown} color 颜色 @returns {number[] | undefined} RGB */
	function rgbOf(color) {
		if (typeof color !== "string") return;
		const value = color.trim();
		if (/^#[\da-f]{6}$/i.test(value))
			return value
				.slice(1)
				.match(/../g)
				.map((pair) => Number.parseInt(pair, 16));
		probe ??= document.createElement?.("canvas").getContext("2d", { willReadFrequently: true }) ?? null;
		if (!probe || !value) return;
		// 无效颜色不会改变 fillStyle：先后以黑、白为底各试一次，结果不同就是无效值。
		probe.fillStyle = "#000";
		probe.fillStyle = value;
		const first = probe.fillStyle;
		probe.fillStyle = "#fff";
		probe.fillStyle = value;
		if (probe.fillStyle !== first) return;
		probe.clearRect(0, 0, 1, 1);
		probe.fillRect(0, 0, 1, 1);
		const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
		return a ? [r, g, b] : undefined;
	}

	/**
	 * 强调色可读性的参照亮度：取皮肤底色里对比最弱的一个。页面加载后按解析出的实际底色算（皮肤样式表也可能改底色），
	 * 首帧前样式表还没加载，只看皮肤变量；Flower 沿用原先的固定底色。
	 */
	function backdrop(vars, dark) {
		const fixed = luminance(dark ? [42, 42, 42] : [234, 234, 231]);
		if (skin === flower) return fixed;
		const css = document.readyState === "loading" ? undefined : getComputedStyle(root);
		const grounds = ["--hover", "--sidebar", "--canvas", "--surface"]
			.map((name) => rgbOf(css ? css.getPropertyValue(name) : vars[name]))
			.filter(Boolean)
			.map(luminance);
		if (!grounds.length) return fixed;
		return dark ? Math.max(...grounds) : Math.min(...grounds);
	}

	function readableColor(color, dark, ground) {
		const seed = rgbOf(color);
		let rgb = seed;
		// 同一强调色同时出现在按钮和文字上。极亮及极暗种子须在对应背景上仍可读。
		for (let step = 1; contrast(luminance(rgb), ground) < 4.6 && step <= 20; step++) {
			rgb = seed.map((channel) => Math.round(channel + ((dark ? 255 : 0) - channel) * (step / 20)));
		}
		return hex(rgb);
	}

	/** 由一种颜色推出同组变量。成功色、危险色只有用户改过时才重算浅底，默认浅底沿用样式表。 */
	function derived(key, color, override) {
		if (key !== "accent") {
			const name = colorNames[key];
			return { [name]: color, ...(override && { [`${name}-tint`]: `color-mix(in srgb, ${color} 13%, var(--surface))` }) };
		}
		const brightness = luminance(rgbOf(color));
		const foreground = contrast(1, brightness) >= contrast(0, brightness) ? "#ffffff" : "#000000";
		return {
			"--accent": color,
			"--on-accent": foreground,
			"--accent-hover": `color-mix(in srgb, ${color} 88%, ${foreground === "#ffffff" ? "black" : "white"})`,
			"--accent-tint": `color-mix(in srgb, ${color} 13%, var(--surface))`,
			"--focus": color,
		};
	}

	/** 皮肤的种子色（先取浅色一组，再取深色一组）。外观页显示它，用户的改动与它比较。 */
	function seed(key) {
		const name = colorNames[key];
		return validColor(skin.tokens.light[name]) ?? validColor(skin.tokens.dark[name]) ?? base[key];
	}

	function defaults() {
		return {
			mode: base.mode,
			accent: seed("accent"),
			success: seed("success"),
			danger: seed("danger"),
			title: base.title,
			prompt: base.prompt,
		};
	}

	/**
	 * 把外观页与测试脚本使用的平铺记录转成内部记录。颜色与皮肤种子色相同视为没改过，
	 * 但已保存的改动原样保留（否则用户改的颜色恰好等于当前皮肤的种子色时会被丢掉）。
	 * @param {object} value 平铺的外观设置 @param {object} [seeds] 比较用的种子色 @returns {object} 内部记录
	 */
	function fromFlat(value, seeds = defaults()) {
		const overrides = {};
		for (const key of Object.keys(colorNames)) {
			const color = validColor(value?.[key]);
			if (color && (color !== seeds[key] || saved.overrides[key] === color)) overrides[key] = color;
		}
		return {
			mode: ["system", "light", "dark"].includes(value?.mode) ? value.mode : base.mode,
			overrides,
			title: plainText(value?.title, base.title, 64),
			prompt: plainText(value?.prompt, base.prompt, 120),
		};
	}

	function flat(state) {
		const seeds = defaults();
		return {
			mode: state.mode,
			accent: state.overrides.accent ?? seeds.accent,
			success: state.overrides.success ?? seeds.success,
			danger: state.overrides.danger ?? seeds.danger,
			title: state.title,
			prompt: state.prompt,
		};
	}

	function scheme() {
		return active.mode === "system" ? (system.matches ? "dark" : "light") : active.mode;
	}

	/** 校验皮肤并只留下公开清单里的变量。@param {object} value 皮肤定义 @returns {object} 冻结的皮肤 */
	function normalizeSkin(value) {
		const id = value?.id;
		if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id))
			throw new Error("皮肤 id 只能用小写字母、数字、点、下划线与连字符");
		const pick = (source) => {
			const tokens = {};
			for (const [name, token] of Object.entries(source ?? {})) {
				if (!Object.hasOwn(window.flowerTokens ?? {}, name))
					console.warn(`皮肤「${id}」的 ${name} 不在公开变量清单里，已忽略`);
				else if (typeof token === "string" && token.trim() && token.length <= 2000) tokens[name] = token.trim();
			}
			return Object.freeze(tokens);
		};
		const icons = Object.fromEntries(
			Object.entries(value.icons ?? {}).filter(
				([name, markup]) => /^[a-z0-9-]+$/.test(name) && typeof markup === "string" && markup.length <= 20000,
			),
		);
		const css = typeof value.css === "string" ? value.css.trim() : "";
		const material = ["mica", "acrylic"].includes(value.window?.material) ? value.window.material : undefined;
		return Object.freeze({
			id,
			name: plainText(value.name, id, 40),
			tokens: Object.freeze({ light: pick(value.tokens?.light), dark: pick(value.tokens?.dark) }),
			...(css && { css }),
			...(Object.keys(icons).length && { icons: Object.freeze(icons) }),
			...(material && { window: Object.freeze({ material }) }),
			// 外部插件登记的皮肤（由插件内核加上），安全启动时首帧不套用这类快照。
			...(value.external === true && { external: true }),
		});
	}

	/** 解析并校验皮肤图标，要求有 viewBox。@param {string} markup SVG 文本 @returns {Element | undefined} 通过校验的根元素 */
	function iconNode(markup) {
		const svg = new DOMParser().parseFromString(markup, "image/svg+xml").documentElement;
		// 没有声明 SVG 命名空间的标记解析出来是普通 XML 元素，挂进精灵也画不出来。
		if (
			svg.localName !== "svg" ||
			svg.getAttribute("xmlns") !== "http://www.w3.org/2000/svg" ||
			!svg.getAttribute("viewBox")
		)
			return;
		for (const node of [svg, ...svg.querySelectorAll("*")]) {
			if (!iconElements.has(node.localName)) return;
			for (const { name, value } of node.attributes)
				if (
					/^on/i.test(name) ||
					name === "style" ||
					(/(^|:)href$/i.test(name) && !value.trim().startsWith("#")) ||
					// 绘制属性里的 url() 只许引用本图标内的片段（渐变、裁剪），不许指向外部文件。
					/url\((?!\s*['"]?#)/i.test(value)
				)
					return;
		}
		return svg;
	}

	/** 换皮肤后替换精灵里对应的图标；先恢复上一款皮肤换掉的图标。只换已有图标，模型厂商图标不在其中。 */
	function paintIcons() {
		const sprite = document.querySelector(".icon-definitions");
		// 按皮肤对象本身比较（同 id 的皮肤升级后是新对象），另比插件图标版本。
		if (!sprite || (iconsOf === skin && iconsAt === iconsVersion)) return;
		iconsOf = skin;
		iconsAt = iconsVersion;
		for (const [id, original] of replaced) {
			const symbol = document.getElementById(id);
			symbol?.replaceChildren(...original.nodes);
			symbol?.setAttribute("viewBox", original.viewBox);
		}
		replaced.clear();
		const wanted = { ...skin.icons };
		for (const [name, stack] of pluginIcons) if (stack.length) wanted[name] = stack.at(-1).markup;
		for (const [name, markup] of Object.entries(wanted)) {
			const symbol = document.getElementById(`icon-${name}`);
			if (symbol?.parentNode !== sprite) continue;
			const svg = iconNode(markup);
			if (!svg) {
				console.warn(`图标 ${name} 未通过校验，已跳过`);
				continue;
			}
			replaced.set(symbol.id, { viewBox: symbol.getAttribute("viewBox"), nodes: [...symbol.childNodes] });
			drawIcon(symbol, svg);
		}
	}

	/** 把校验过的 SVG 画进精灵里的一个图标。@param {SVGSymbolElement} symbol 精灵图标 @param {SVGSVGElement} svg 图形 @returns {void} */
	function drawIcon(symbol, svg) {
		const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
		for (const attribute of iconPaint)
			if (svg.hasAttribute(attribute)) group.setAttribute(attribute, svg.getAttribute(attribute));
		group.append(...[...svg.childNodes].map((node) => document.importNode(node, true)));
		symbol.replaceChildren(group);
		symbol.setAttribute("viewBox", svg.getAttribute("viewBox"));
	}

	/** 登记插件给的图标前校验，免得不合格的 SVG 用上或盖住合法图标。@param {string} name 图标名 @param {unknown} markup SVG 文本 @returns {SVGSVGElement} 图形 */
	function checkedIcon(name, markup) {
		const svg = typeof markup === "string" && markup.length <= 20000 ? iconNode(markup) : undefined;
		if (!svg) throw new Error(`图标 ${name} 的 SVG 未通过校验`);
		return svg;
	}

	/** 把实际的会话区底色、正文色与材质告诉 Main：标题栏按钮颜色、窗口底色与下次启动的底色都按它。 */
	function syncWindow(current) {
		if (document.readyState === "loading" || typeof window.flower?.setWindowTheme !== "function") return;
		const css = getComputedStyle(root);
		const dark = current === "dark";
		// 带材质的皮肤可能把会话区底色设成全透明，取不到实色时用内置配色兜底：开着材质时 Main 用透明底，
		// 这一色只在下次启动、系统不支持材质时用到；材质与标题栏按钮颜色照常同步。
		const background = rgbOf(css.getPropertyValue("--canvas")) ?? (dark ? [19, 20, 22] : [243, 243, 241]);
		const symbol = rgbOf(css.getPropertyValue("--ink")) ?? (dark ? [236, 236, 238] : [23, 24, 27]);
		const theme = {
			// 记下的是已保存的模式：外观页预览中途的模式不影响下次启动。
			mode: saved.mode,
			scheme: current,
			skin: skin.id,
			background: hex(background),
			symbol: hex(symbol),
			material: skin.window?.material ?? "none",
		};
		// 按颜色组合去重：同为深色的两款皮肤互切时也要同步。
		const key = JSON.stringify(theme);
		if (key === sent) return;
		sent = key;
		Promise.resolve(window.flower.setWindowTheme(theme)).catch(() => {
			if (sent === key) sent = undefined;
		});
	}

	/** 按当前皮肤、外观偏好与深浅写变量、首页文案与图标，并通知终端、代码查看器等跟着换色。 */
	function paint() {
		const current = scheme();
		const dark = current === "dark";
		root.dataset.scheme = current;
		const vars = { ...skin.tokens[current] };
		// 先写皮肤变量并去掉上一次留下的，再按（可能已含皮肤样式表的）实际底色校正三种颜色。
		for (const name of written) if (!Object.hasOwn(vars, name)) root.style.removeProperty(name);
		for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
		const ground = backdrop(vars, dark);
		const colors = {};
		for (const key of Object.keys(colorNames)) {
			const override = active.overrides[key];
			const own = vars[colorNames[key]];
			// 皮肤这一深浅自带的颜色原样使用，只补它没给的派生色；非十六进制的皮肤颜色派生色由皮肤自己负责。
			// 只给了另一深浅的颜色时，用皮肤的种子色按当前深浅校正，与外观页显示的颜色一致。
			if (!override && own !== undefined && !validColor(own)) continue;
			const color = override ? readableColor(override, dark, ground) : (own ?? readableColor(seed(key), dark, ground));
			for (const [name, value] of Object.entries(derived(key, color, Boolean(override))))
				if (override || vars[name] === undefined) colors[name] = value;
		}
		for (const [name, value] of Object.entries(colors)) root.style.setProperty(name, value);
		written = new Set([...Object.keys(vars), ...Object.keys(colors)]);
		const title = document.querySelector("[data-theme-home-title], #empty-title");
		const prompt = document.querySelector("[data-theme-prompt], #prompt");
		if (title) {
			title.textContent = active.title;
			title.hidden = active.title === base.title;
		}
		if (prompt) prompt.placeholder = active.prompt;
		paintIcons();
		syncWindow(current);
		window.dispatchEvent(new Event("flower-theme"));
	}

	/**
	 * 把当前皮肤的样式表挂到所有内置样式表之后。首帧由 ui/skin-link.js 在最后一个样式表之后调用，
	 * blocking="render" 保证它在首帧前加载完；之后换皮肤时由 use() 调用。
	 * @returns {void}
	 */
	function mountStyles() {
		if (link?.dataset.href === skin.css) return;
		link?.remove();
		link = undefined;
		if (!skin.css) return;
		const next = document.createElement("link");
		next.rel = "stylesheet";
		next.setAttribute("blocking", "render");
		// 插件样式表插在皮肤样式表之前，皮肤始终最后生效（ui/kernel/external.js 按这个标记找位置）。
		next.dataset.skin = skin.id;
		next.dataset.href = skin.css;
		next.href = skin.css;
		next.addEventListener("load", () => {
			// 皮肤样式表里也可能改底色，加载完再同步一次窗口与终端。
			if (link === next) paint();
		});
		// 只看事件是否属于当前挂着的样式表：同地址的样式表会被按最新定义登记的同名皮肤沿用。
		next.addEventListener("error", () => {
			if (link !== next) return;
			console.warn(`皮肤「${skin.id}」的样式表加载失败，改用 Flower`);
			choose(flower);
		});
		link = next;
		document.head.append(next);
	}

	/**
	 * 换成指定皮肤并更新快照。快照写不进去时只影响下次启动的首帧。
	 * @param {object} next 皮肤 @param {boolean} [chosen] 员工在外观页主动选的（不是皮肤没登记时的自动回落）
	 * @param {boolean} [byPolicy] 按企业默认皮肤自动套上的
	 */
	function choose(next, chosen = false, byPolicy = false) {
		// 用户或插件换了皮肤，暂存的快照（安全启动或企业默认皮肤）就作废了。
		held = undefined;
		heldByPolicy = false;
		skin = next;
		try {
			// 有企业默认皮肤时，员工主动选内置皮肤也写快照，免得下次启动又换回默认皮肤；皮肤没登记的自动回落照旧清掉快照，
			// 扩展修好后下次启动重新按策略暂存，而不是一次故障就让默认皮肤永久失效。
			if (next === flower && !(chosen && policySkin)) window.localStorage.removeItem(skinKey);
			else window.localStorage.setItem(skinKey, JSON.stringify(next));
			// 自动套上的快照跟着策略走（企业换了或撤销默认皮肤时不再沿用），员工主动选过的以员工为准。
			if (byPolicy) window.localStorage.setItem(policyKey, next.id);
			else if (chosen || next === flower) window.localStorage.removeItem(policyKey);
		} catch {
			console.warn("皮肤快照保存失败，下次启动的首帧先按 Flower 显示");
		}
		mountStyles();
		paint();
	}

	/**
	 * 登记一款皮肤。
	 * @param {{id: string, name?: string, tokens?: {light?: object, dark?: object}, css?: string, icons?: object, window?: {material?: "mica"|"acrylic"}}} value 皮肤定义：tokens 只认公开清单里的变量，css 为样式表地址，icons 按图标名给 SVG
	 * @returns {() => void} 注销函数；注销的是当前皮肤时回落 Flower
	 */
	function register(value) {
		const next = normalizeSkin(value);
		if (skins.has(next.id)) throw new Error(`皮肤「${next.id}」已登记`);
		skins.set(next.id, next);
		return () => {
			if (skins.get(next.id) !== next) return;
			skins.delete(next.id);
			if (skin.id === next.id) choose(flower);
		};
	}

	/**
	 * 插件替换一个已有图标，盖在皮肤图标之上（校验规则同皮肤图标）。
	 * @param {string} name 图标名（精灵里的 icon-<name>） @param {string} markup SVG 文本
	 * @returns {() => void} 注销函数，注销后恢复下面一层
	 */
	function replaceIcon(name, markup) {
		if (typeof name !== "string" || !/^[a-z0-9-]+$/.test(name)) throw new Error("图标名只能用小写字母、数字与连字符");
		checkedIcon(name, markup);
		const entry = { markup };
		if (!pluginIcons.has(name)) pluginIcons.set(name, []);
		pluginIcons.get(name).push(entry);
		iconsVersion++;
		paintIcons();
		return () => {
			const stack = pluginIcons.get(name);
			const index = stack.indexOf(entry);
			if (index < 0) return;
			stack.splice(index, 1);
			iconsVersion++;
			paintIcons();
		};
	}

	/**
	 * 插件往精灵里加一个自己的图标，用「插件 id:图标名」引用，与内置图标、别的插件都不重名。
	 * @param {string} plugin 插件 id @param {string} name 图标名 @param {string} markup SVG 文本（校验规则同皮肤图标）
	 * @returns {() => void} 注销函数
	 */
	function addIcon(plugin, name, markup) {
		if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))
			throw new Error("图标名只能用小写字母、数字与连字符");
		const symbol = document.createElementNS("http://www.w3.org/2000/svg", "symbol");
		symbol.id = `icon-${plugin}:${name}`;
		if (document.getElementById(symbol.id)) throw new Error(`图标「${name}」已登记`);
		drawIcon(symbol, checkedIcon(name, markup));
		document.querySelector(".icon-definitions").append(symbol);
		return () => symbol.remove();
	}

	/** 换成已登记的皮肤（员工在外观页的选择）。@param {string} id 皮肤 id @returns {void} */
	function use(id) {
		const next = skins.get(id);
		if (!next) throw new Error(`没有登记皮肤「${id}」`);
		// 有暂存的皮肤（安全启动或企业默认皮肤还没登记）时，选当前显示的皮肤也算数：清掉暂存、记下选择。
		if (next !== skin || held) choose(next, true);
	}

	/**
	 * 皮肤登记完毕后核对快照：快照里的皮肤没有登记（插件停用或卸载）就回落 Flower，登记过的按最新定义重新套用。
	 * 外部插件异步加载，由 ui/kernel/external.js 在它们加载完（含失败、安全启动）后调用。
	 * @returns {void}
	 */
	function settle() {
		if (held) {
			const restored = skins.get(held.id);
			if (!restored) return;
			choose(restored, false, heldByPolicy);
			return;
		}
		const registered = skins.get(skin.id);
		if (!registered) console.warn(`皮肤「${skin.id}」没有登记，改用默认皮肤`);
		if (registered !== skin) choose(registered ?? flower);
	}

	/** 即时预览外观和首页内容，不保存。@param {object} value 平铺的外观设置 @returns {void} */
	function apply(value) {
		active = fromFlat(value);
		paint();
	}

	function store(next) {
		window.localStorage.setItem(storageKey, JSON.stringify(next));
		saved = next;
		active = next;
		paint();
	}

	/** 将外观偏好写入此桌面应用的本机存储。@param {object} value 平铺的外观设置 @returns {void} */
	function save(value) {
		store(fromFlat(value));
	}

	/** 恢复默认外观：清掉颜色改动，三种颜色回到当前皮肤的取值。@returns {void} */
	function reset() {
		store({ mode: base.mode, overrides: {}, title: base.title, prompt: base.prompt });
	}

	try {
		const snapshot = window.localStorage.getItem(skinKey);
		const value = snapshot && normalizeSkin(JSON.parse(snapshot));
		const automatic = window.localStorage.getItem(policyKey);
		// 快照是按企业默认皮肤自动套上的，而策略已换成别的或撤销：不再沿用，按当前策略重新暂存（撤销时用内置皮肤）。
		if (value && automatic === value.id && automatic !== policySkin) {
			window.localStorage.removeItem(skinKey);
			window.localStorage.removeItem(policyKey);
			if (policySkin) {
				held = { id: policySkin };
				heldByPolicy = true;
			}
		}
		// 员工主动选过内置皮肤（只在有企业默认皮肤时才记）：用内置皮肤本身，settle 时不再改选。
		else if (value?.id === flower.id) skin = flower;
		// 安全启动（上次加载插件卡死或崩溃）时不套外部插件的皮肤，界面保证可用；快照留着，正常启动后恢复。
		else if (value?.external && window.flower?.plugins?.safe) held = value;
		else if (value) skin = value;
		// 没选过皮肤：暂存企业默认皮肤，随包扩展登记后由 settle 换上（首次启动的首帧是内置皮肤）。
		else if (policySkin) {
			held = { id: policySkin };
			heldByPolicy = true;
		}
	} catch {
		// 快照损坏时按 Flower 显示并清掉它。
		try {
			window.localStorage.removeItem(skinKey);
		} catch {}
	}
	try {
		const stored = window.localStorage.getItem(storageKey);
		const legacy = stored ? undefined : window.localStorage.getItem(legacyKey);
		if (stored) {
			const value = JSON.parse(stored);
			saved = fromFlat(value);
			for (const key of Object.keys(colorNames)) {
				const color = validColor(value?.overrides?.[key]);
				if (color) saved.overrides[key] = color;
			}
		} else if (legacy) saved = fromFlat(JSON.parse(legacy), base);
	} catch {
		// 旧资料或不可读的本地存储使用默认外观，工作台照常打开。
	}
	active = saved;
	paint();
	// 企业版：页面里写死的是开源版的首页，扩展加载完才换成企业的。准备好之前只显示底色（ui/gate.css），再一次露出来。
	if (window.flower?.policy?.brand) document.documentElement.dataset.starting = "";
	// 页面加载完按解析出的实际颜色再画一次；核对快照（settle）等外部插件加载完再做。
	document.addEventListener("DOMContentLoaded", () => paint(), { once: true });
	system.addEventListener("change", () => {
		if (active.mode === "system") paint();
	});
	return Object.freeze({
		presets,
		apply,
		save,
		reset,
		register,
		use,
		replaceIcon,
		addIcon,
		mountStyles,
		settle,
		/** 企业版准备好了，露出工作台。@returns {void} */
		reveal() {
			delete document.documentElement.dataset.starting;
		},
		get defaults() {
			return defaults();
		},
		get saved() {
			return flat(saved);
		},
		get skin() {
			return skin.id;
		},
		get skins() {
			return [...skins.values()].map(({ id, name }) => ({ id, name }));
		},
	});
})();
