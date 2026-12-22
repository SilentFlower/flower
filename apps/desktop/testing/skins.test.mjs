import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");

/** 载入以 window 全局导出的清单脚本。@param {string} path 相对 workbench 的路径 @returns {object} window 上的导出 */
function load(path) {
	const window = {};
	runInNewContext(read(path), { window, Object });
	return window;
}

const tokens = load("ui/kernel/tokens.js").flowerTokens;
const markers = load("ui/kernel/markers.js").flowerMarkers;

/** 运行示例皮肤插件，取出它登记的皮肤。@returns {{plugin: object, skins: object[]}} 插件定义与皮肤 */
function sampleSkins() {
	let plugin;
	const skins = [];
	runInNewContext(read("ui/plugins/skins/plugin.js"), {
		window: { flowerPlugins: { define: (value) => (plugin = value) } },
	});
	plugin.apply({ theme: { register: (skin) => skins.push(JSON.parse(JSON.stringify(skin))) } });
	return { plugin, skins };
}

/** 去掉注释后逐条取出样式规则的选择器（含 @container 等块里的）。@param {string} css 样式表 @returns {string[]} 选择器 */
function selectors(css) {
	const plain = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/"[^"]*"|'[^']*'/g, (text) => text.replace(/[{}]/g, ""));
	return [...plain.matchAll(/([^{};]+)\{/g)].map(([, text]) => text.trim()).filter((text) => !text.startsWith("@"));
}

const publicAttributes = new Set(["data-region", "data-part", "data-role", "data-id", "data-scheme"]);
/** 引用了清单外变量的地方（var() 里允许空白）。@param {string} text 样式或变量值 @returns {string[]} 变量名 */
const privateVars = (text) =>
	[...text.matchAll(/var\(\s*(--[\w-]+)/g)].map(([, name]) => name).filter((name) => !(name in tokens));

/**
 * 列出皮肤样式表里违反公开接口的地方：属性选择器（带不带引号都认）只能是公开标记且取值在清单里，
 * 深浅只能挂在 :root 上，不许类名与 ID，变量只用公开清单里的。
 * @param {string} css 样式表 @returns {string[]} 违规说明
 */
function violations(css) {
	const found = [];
	for (const selector of selectors(css)) {
		const attribute = /\[\s*([\w-]+)\s*(?:[~|^$*]?=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s*[is]?\s*)?\]/g;
		for (const [, name, double, single, bare] of selector.matchAll(attribute)) {
			const value = double ?? single ?? bare;
			if (!publicAttributes.has(name)) found.push(`${selector}：非公开属性 ${name}`);
			if (name === "data-region" && !markers.regions.includes(value)) found.push(`${selector}：区域 ${value} 不在清单`);
			if (name === "data-part" && !markers.parts.includes(value)) found.push(`${selector}：部件 ${value} 不在清单`);
			if (name === "data-scheme" && !/^:root\[data-scheme=/.test(selector))
				found.push(`${selector}：深浅只能挂在 :root 上`);
		}
		if (/[.#]/.test(selector.replace(/\[[^\]]*\]/g, ""))) found.push(`${selector}：用了类名或 ID`);
	}
	for (const name of privateVars(css)) found.push(`引用了非公开变量 ${name}`);
	return found;
}

test("示例皮肤插件可停用，登记清朗、暖纸、紧凑三款，变量都在公开清单里且两种深浅都有", () => {
	const { plugin, skins } = sampleSkins();
	assert.equal(plugin.id, "skins");
	assert.ok(!plugin.basic, "示例皮肤须可停用");
	assert.deepEqual(
		skins.map(({ id, name }) => [id, name]),
		[
			["clear", "清朗"],
			["paper", "暖纸"],
			["compact", "紧凑"],
		],
	);
	for (const skin of skins) {
		for (const scheme of ["light", "dark"]) {
			const names = Object.keys(skin.tokens[scheme] ?? {});
			assert.ok(names.length, `${skin.id} 缺少 ${scheme} 变量`);
			for (const name of names) assert.ok(name in tokens, `${skin.id} 的 ${name} 不在公开清单`);
			const values = skin.tokens[scheme];
			if (values["--code-scheme"]) assert.match(values["--code-scheme"], /^(light|dark)$/);
			if (values["--layout-message-actions"]) assert.match(values["--layout-message-actions"], /^(top|bottom)$/);
		}
		// 浅色代码区必须连同代码区深浅一起声明，否则高亮、终端与查看器仍按深色取色。
		const light = skin.tokens.light;
		if (light["--code-bg"]) assert.ok(light["--code-scheme"], `${skin.id} 改了浅色代码底却没声明 --code-scheme`);
		if (skin.css) assert.ok(existsSync(new URL(skin.css, workbench)), `${skin.id} 的样式表不存在：${skin.css}`);
	}
});

test("皮肤样式表只按公开区域、部件标记与元素名选元素，变量只用公开清单里的", () => {
	const { skins } = sampleSkins();
	for (const { id, css: path, tokens: values } of skins) {
		if (path) assert.deepEqual(violations(read(path)), [], `${id} 的样式表`);
		for (const scheme of ["light", "dark"])
			assert.deepEqual(privateVars(Object.values(values[scheme]).join(" ")), [], `${id} 的 ${scheme} 变量值`);
	}
});

test("守卫拦得住常见的违规写法：无引号与单引号属性、清单外标记、类名与 ID、带空白的内部变量", () => {
	const css = [
		"[data-state=running] { color: red; }",
		"[data-part='bogus'] { color: var( --brand-end); }",
		'.assistant-head [data-region="main"] { color: var(--ink); }',
		"[data-region=main]#composer { color: var(--ink); }",
		'[data-part="message"][data-scheme="dark"] { color: var(--ink); }',
		":root[data-scheme='dark'] [data-part=message] { color: var(--ink); }",
	].join("\n");
	assert.deepEqual(violations(css), [
		"[data-state=running]：非公开属性 data-state",
		"[data-part='bogus']：部件 bogus 不在清单",
		'.assistant-head [data-region="main"]：用了类名或 ID',
		"[data-region=main]#composer：用了类名或 ID",
		'[data-part="message"][data-scheme="dark"]：深浅只能挂在 :root 上',
		"引用了非公开变量 --brand-end",
	]);
});

test("示例皮肤不出现第三方产品名", () => {
	const { skins } = sampleSkins();
	const sources = [
		read("ui/plugins/skins/plugin.js"),
		...skins.filter((skin) => skin.css).map((skin) => read(skin.css)),
	];
	for (const text of sources) assert.doesNotMatch(text, /deepseek|claude|anthropic|深度求索/i);
});

/**
 * 在假页面里运行外观页脚本，主题服务换成记录调用的替身：换肤与预览时同步派发 flower-theme（与真实主题服务一致），
 * 三种颜色未改动时随皮肤取各自的种子色。
 * @returns {object} 页面、替身与派发事件的入口
 */
function appearance() {
	const dom = parseHTML('<html><body><div id="appearance-page"></div></body></html>');
	const { document } = dom;
	// linkedom 的表单没有 elements，按名字补一个最小实现。
	Object.defineProperty(Object.getPrototypeOf(document.createElement("form")), "elements", {
		configurable: true,
		get() {
			return { namedItem: (name) => this.querySelector(`[name="${name}"]`) };
		},
	});
	const listeners = {};
	const emit = () => listeners["flower-theme"]?.();
	const used = [];
	const saves = [];
	const applied = [];
	const seeds = { flower: "#c8304f", clear: "#4d6bfe" };
	const theme = {
		list: [
			{ id: "flower", name: "Flower" },
			{ id: "clear", name: "清朗" },
		],
		skin: "flower",
		presets: [["花红", "#c8304f"]],
		get skins() {
			return this.list;
		},
		get saved() {
			return {
				mode: "system",
				accent: seeds[this.skin],
				success: "#1f7d4f",
				danger: "#b8303a",
				title: "你想完成什么？",
				prompt: "描述…",
			};
		},
		get defaults() {
			return this.saved;
		},
		apply(value) {
			applied.push({ ...value });
			emit();
		},
		save: (value) => saves.push({ ...value }),
		reset() {},
		use(id) {
			if (!this.list.some((skin) => skin.id === id)) throw new Error(`没有登记皮肤「${id}」`);
			used.push(id);
			this.skin = id;
			emit();
		},
	};
	const feedback = [];
	const window = {
		flowerTheme: theme,
		flowerUI: {
			element(tag, style = "", text = "") {
				const node = document.createElement(tag);
				if (style) node.className = style;
				if (text) node.textContent = text;
				return node;
			},
			button(text, click, variant) {
				const node = document.createElement("button");
				node.className = `button ${variant}`;
				node.textContent = text;
				node.addEventListener("click", click);
				return node;
			},
			feedback: (_node, text, tone) => feedback.push([text, tone ?? "neutral"]),
		},
	};
	runInNewContext(read("ui/theme-settings.js"), {
		window,
		document,
		Event: dom.Event,
		JSON,
		addEventListener: (name, callback) => {
			listeners[name] = callback;
		},
	});
	const panel = document.getElementById("appearance-page");
	const radios = () => [...panel.querySelectorAll('.theme-skins input[name="skin"]')];
	return {
		theme,
		used,
		saves,
		applied,
		feedback,
		radios,
		checked: () => radios().find((input) => input.checked)?.value,
		accent: () => panel.querySelector('[name="accent"]').value,
		modes: () => [...panel.querySelectorAll(".theme-modes input")].map((input) => input.value),
		enter: () => panel.dispatchEvent(new dom.Event("managemententer")),
		leave: () => panel.dispatchEvent(new dom.Event("managementleave")),
		themeEvent: emit,
		pick(id) {
			const input = radios().find((node) => node.value === id);
			input.checked = true;
			input.dispatchEvent(new dom.Event("change"));
		},
	};
}

test("外观页的皮肤选项：进入时列出已登记皮肤，选中即换并提示；换肤的同步重绘不重建选项，颜色换成新皮肤的取值", () => {
	const page = appearance();
	page.enter();
	assert.deepEqual(
		page.radios().map((input) => input.value),
		["flower", "clear"],
	);
	assert.equal(page.checked(), "flower");
	assert.deepEqual(page.modes(), ["system", "light", "dark"]);
	// 键盘在单选组里切换时焦点在原节点上，换肤同步派发的重绘不能把它换掉。
	const focused = page.radios()[1];
	page.pick("clear");
	assert.deepEqual(page.used, ["clear"]);
	assert.deepEqual(page.feedback.at(-1), ["已换成「清朗」皮肤。", "neutral"]);
	// 比较节点本身：失败时不让断言去打印整棵假 DOM。
	assert.ok(page.radios()[1] === focused, "换肤引起的重绘重建了选项");
	assert.equal(page.checked(), "clear");
	assert.equal(page.accent(), "#4d6bfe");
});

test("外观页的皮肤选项：皮肤被注销后选它给出提示并按最新清单重画；外部回落后勾选与颜色跟着变，离开时不把旧皮肤的颜色存成改动", () => {
	const page = appearance();
	page.enter();
	// 插件刚被停用：选项还在，皮肤已注销。
	page.theme.list = [{ id: "flower", name: "Flower" }];
	page.pick("clear");
	assert.deepEqual(page.used, []);
	assert.deepEqual(page.feedback.at(-1), ["这款皮肤已不可用，请换一款。", "error"]);
	assert.deepEqual(
		page.radios().map((input) => input.value),
		["flower"],
	);
	// 重新登记并选用清朗后，皮肤样式表加载失败、主题服务回落 Flower：勾选与强调色都回到 Flower。
	page.theme.list = [
		{ id: "flower", name: "Flower" },
		{ id: "clear", name: "清朗" },
	];
	page.themeEvent();
	page.pick("clear");
	assert.equal(page.accent(), "#4d6bfe");
	page.theme.skin = "flower";
	page.themeEvent();
	assert.equal(page.checked(), "flower");
	assert.equal(page.accent(), "#c8304f");
	assert.deepEqual(page.feedback.at(-1), ["", "neutral"], "回落后不该还显示换肤成功");
	page.leave();
	assert.ok(
		page.saves.every((value) => value.accent !== "#4d6bfe"),
		`离开时存了旧皮肤的强调色：${JSON.stringify(page.saves)}`,
	);
	// 外观页关着时别处换了皮肤：勾选照改，但不拿可能过期的草稿去预览（否则会把别处改过的深浅改回去）。
	const before = page.applied.length;
	page.theme.skin = "clear";
	page.themeEvent();
	assert.equal(page.checked(), "clear");
	assert.equal(page.applied.length, before, "外观页关着时不该用草稿预览");
});
