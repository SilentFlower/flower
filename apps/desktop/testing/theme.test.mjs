import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { DOMParser, parseHTML } from "linkedom";
import assert from "./dom-assert.mjs";

const source = readFileSync(new URL("../workbench/ui/theme-preload.js", import.meta.url), "utf8");
const tokens = {};
runInNewContext(readFileSync(new URL("../workbench/ui/kernel/tokens.js", import.meta.url), "utf8"), {
	window: {
		set flowerTokens(value) {
			Object.assign(tokens, value);
		},
	},
	Object,
});
// 页面脚本在独立上下文里运行，取出的对象先转成本上下文的普通值再比较。
const plain = (value) => JSON.parse(JSON.stringify(value));
const svg = (body, root = 'viewBox="0 0 16 16"') => `<svg xmlns="http://www.w3.org/2000/svg" ${root}>${body}</svg>`;

/**
 * 加载首帧外观入口，模拟系统深浅变化、跨启动的本机存储与页面加载完成。
 * @param {object} [options] 初始状态
 * @param {Record<string, string>} [options.storage] 本机存储
 * @param {boolean} [options.ready] 页面是否已加载完（加载完才同步窗口外观）
 * @param {Record<string, string>} [options.computed] 样式表里的变量取值，行内值优先
 * @param {boolean} [options.safe] 是否为安全启动（上次加载插件卡死或崩溃）
 * @param {object} [options.policy] 企业策略里页面要用的部分（如 { appearance: { skin } }）
 * @returns {object} 主题入口、行内变量与各种记录
 */
function start({ storage = {}, ready = false, computed = {}, safe = false, policy } = {}) {
	const store = new Map(Object.entries(storage));
	const style = new Map();
	const root = {
		dataset: {},
		style: {
			setProperty: (key, value) => style.set(key, value),
			removeProperty: (key) => style.delete(key),
		},
	};
	const media = {
		matches: false,
		addEventListener: (_name, callback) => {
			media.changed = callback;
		},
	};
	const { document: dom } = parseHTML(
		`<html><head></head><body><svg class="icon-definitions"><symbol id="icon-plus" viewBox="0 0 24 24"><path d="M12 5v14"/></symbol></svg></body></html>`,
	);
	const links = [];
	const listeners = {};
	const sent = [];
	const events = [];
	const warnings = [];
	const document = {
		documentElement: root,
		readyState: ready ? "complete" : "loading",
		head: { append: (node) => links.push(node) },
		querySelector: (selector) => dom.querySelector(selector),
		getElementById: (id) => dom.getElementById(id),
		createElementNS: (namespace, name) => dom.createElementNS(namespace, name),
		importNode: (node, deep) => dom.importNode(node, deep),
		createElement: (name) =>
			name === "link"
				? {
						dataset: {},
						setAttribute(key, value) {
							this[key] = value;
						},
						addEventListener(type, callback) {
							this[type] = callback;
						},
						remove() {
							this.removed = true;
						},
					}
				: { getContext: () => null },
		addEventListener: (name, callback) => {
			listeners[name] = callback;
		},
	};
	const window = {
		matchMedia: () => media,
		localStorage: {
			getItem: (key) => store.get(key) ?? null,
			setItem: (key, value) => store.set(key, String(value)),
			removeItem: (key) => store.delete(key),
		},
		flowerTokens: tokens,
		flower: { setWindowTheme: async (theme) => sent.push(theme), plugins: { safe }, ...(policy && { policy }) },
		dispatchEvent: (event) => events.push(event.type),
	};
	runInNewContext(source, {
		document,
		window,
		DOMParser,
		Event: class {
			constructor(type) {
				this.type = type;
			}
		},
		getComputedStyle: () => ({ getPropertyValue: (name) => style.get(name) ?? computed[name] ?? "" }),
		console: { warn: (message) => warnings.push(message) },
	});
	const loaded = () => {
		document.readyState = "interactive";
		listeners.DOMContentLoaded();
	};
	return { theme: window.flowerTheme, style, root, media, store, links, sent, events, warnings, loaded, dom };
}

test("主题草稿可还原；保存后首页文案与外观跨启动恢复", () => {
	const { theme, root, store } = start({ storage: { "flower.desktop.appearance.v2": "损坏的本地记录" } });
	assert.equal(root.dataset.scheme, "light");
	theme.apply({ ...theme.saved, mode: "dark", title: "草稿" });
	assert.equal(root.dataset.scheme, "dark");
	assert.equal(theme.saved.title, theme.defaults.title);
	theme.apply(theme.saved);
	assert.equal(root.dataset.scheme, "light");
	theme.save({ mode: "dark", accent: "#abcdef", success: "#237854", title: "我的工作台", prompt: "从这里开始" });
	const next = start({ storage: Object.fromEntries(store) });
	assert.equal(next.root.dataset.scheme, "dark");
	assert.equal(next.theme.saved.prompt, "从这里开始");
	assert.equal(next.theme.saved.title, "我的工作台");
	assert.equal(next.theme.saved.accent, "#abcdef");
	assert.equal(next.theme.saved.success, "#237854");
});

test("企业版从首帧起只显示底色，准备好后露出来；开源版不受影响", () => {
	assert.equal(start().root.dataset.starting, undefined);
	const { theme, root } = start({ policy: { brand: { product: "示例智能办公" } } });
	assert.equal(root.dataset.starting, "");
	theme.reveal();
	assert.equal(root.dataset.starting, undefined);
});

test("跟随系统即时响应，极端配色保持可见，无效字段逐项恢复默认", () => {
	const { theme, style, media, root } = start();
	theme.apply({ ...theme.saved, accent: "#ffffff" });
	assert.notEqual(style.get("--accent"), "#ffffff");
	media.matches = true;
	media.changed();
	assert.equal(root.dataset.scheme, "dark");
	theme.save({ mode: "unknown", accent: "url(test)", title: " ", prompt: "保留" });
	assert.equal(theme.saved.accent, theme.defaults.accent);
	assert.equal(theme.saved.title, theme.defaults.title);
	assert.equal(theme.saved.prompt, "保留");
	theme.apply({ ...theme.saved, mode: "light" });
	media.changed();
	assert.equal(root.dataset.scheme, "light");
});

test("旧版外观记录迁移：等于旧默认值的颜色视为没改过，改过的保留为用户改动", () => {
	const legacy = {
		mode: "dark",
		accent: "#c8304f",
		success: "#1f7d4f",
		danger: "#123456",
		title: "旧标题",
		prompt: "旧提示",
	};
	const { theme, store } = start({ storage: { "flower.desktop.appearance.v1": JSON.stringify(legacy) } });
	assert.deepEqual(plain(theme.saved), legacy);
	theme.save(theme.saved);
	assert.deepEqual(JSON.parse(store.get("flower.desktop.appearance.v2")).overrides, { danger: "#123456" });
	// 旧记录原样保留，回退到旧版本时仍可读。
	assert.equal(store.get("flower.desktop.appearance.v1"), JSON.stringify(legacy));
});

test("层叠：皮肤变量盖过样式表，用户改过的颜色盖过皮肤；换皮肤后改动仍在，恢复默认跟随皮肤", () => {
	const { theme, style, warnings } = start();
	const flowerAccent = style.get("--accent");
	theme.register({
		id: "ocean",
		name: "海洋",
		tokens: {
			light: { "--accent": "#2255aa", "--canvas": "#eef4fb", "--accent-hover": "#113377", "--not-public": "1px" },
			dark: { "--canvas": "#0b1622" },
		},
	});
	assert.match(warnings[0], /--not-public 不在公开变量清单/);
	theme.use("ocean");
	assert.equal(theme.skin, "ocean");
	assert.equal(style.get("--canvas"), "#eef4fb");
	assert.equal(style.has("--not-public"), false);
	// 皮肤的强调色原样使用，皮肤给了的派生色不被覆盖，没给的按皮肤强调色补齐。
	assert.equal(style.get("--accent"), "#2255aa");
	assert.equal(style.get("--accent-hover"), "#113377");
	assert.equal(style.get("--focus"), "#2255aa");
	assert.equal(theme.saved.accent, "#2255aa");
	// 皮肤只给了浅色的强调色：深色下按同一种子色校正，不退回 Flower 的红色。
	theme.apply({ ...theme.saved, mode: "dark" });
	assert.notEqual(style.get("--accent"), flowerAccent);
	assert.equal(style.get("--accent"), style.get("--focus"));
	assert.ok(Number.parseInt(style.get("--accent").slice(5, 7), 16) > 0xaa, "深色下提亮");
	theme.apply(theme.saved);
	// 改标题不会把皮肤的强调色记成用户改动。
	theme.save({ ...theme.saved, title: "海边" });
	assert.equal(theme.saved.accent, "#2255aa");
	theme.save({ ...theme.saved, accent: "#005a2d", success: "#3355ff" });
	assert.equal(style.get("--accent"), "#005a2d");
	assert.notEqual(style.get("--accent-hover"), "#113377");
	assert.match(style.get("--good-tint"), /#3355ff/);
	theme.use("flower");
	assert.equal(style.has("--canvas"), false);
	assert.equal(style.get("--accent"), "#005a2d");
	// 改动恰好等于另一款皮肤的种子色：在那款皮肤上改别的设置也不丢。
	theme.save({ ...theme.saved, accent: "#2255aa" });
	theme.use("ocean");
	theme.save({ ...theme.saved, title: "仍是海边" });
	theme.use("flower");
	assert.equal(theme.saved.accent, "#2255aa");
	theme.reset();
	assert.equal(style.get("--accent"), flowerAccent);
	assert.equal(style.has("--good-tint"), false);
	theme.use("ocean");
	assert.equal(theme.saved.accent, "#2255aa");
	assert.throws(() => theme.register({ id: "ocean" }), /已登记/);
	assert.throws(() => theme.register({ id: "../海洋" }), /皮肤 id/);
	assert.throws(() => theme.use("missing"), /没有登记/);
});

test("对比度按皮肤底色校正：深色皮肤底色偏亮时，用户的强调色提亮更多", () => {
	const plain = start();
	plain.theme.save({ ...plain.theme.saved, mode: "dark", accent: "#8a2040" });
	const skinned = start();
	skinned.theme.register({ id: "slate", tokens: { dark: { "--hover": "#5a5f6a" } } });
	skinned.theme.use("slate");
	skinned.theme.save({ ...skinned.theme.saved, mode: "dark", accent: "#8a2040" });
	const level = (hex) => Number.parseInt(hex.slice(1, 3), 16);
	assert.ok(level(skinned.style.get("--accent")) > level(plain.style.get("--accent")));
});

test("页面加载后按解析出的实际底色校正：皮肤样式表改的底色也算数", () => {
	const accent = (computed) => {
		const { theme, style } = start({ ready: true, computed });
		theme.register({ id: "css-ground", css: "./skins/css-ground.css" });
		theme.use("css-ground");
		theme.save({ ...theme.saved, mode: "dark", accent: "#8a2040" });
		return Number.parseInt(style.get("--accent").slice(1, 3), 16);
	};
	assert.ok(accent({ "--hover": "#5a5f6a" }) > accent({ "--hover": "#2a2b30" }));
});

test("首帧按快照套用，皮肤登记完后按最新定义刷新；快照里的皮肤没登记就回落 Flower 并清快照", () => {
	const snapshot = JSON.stringify({
		id: "ocean",
		tokens: { light: { "--canvas": "#eef4fb" }, dark: {} },
		css: "./skins/ocean.css",
	});
	const first = start({ storage: { "flower.desktop.skin.v1": snapshot } });
	assert.equal(first.style.get("--canvas"), "#eef4fb");
	// 样式表由紧跟最后一个内置样式表的脚本挂上，阻塞首帧渲染。
	first.theme.mountStyles();
	assert.equal(first.links.length, 1);
	assert.equal(first.links[0].blocking, "render");
	assert.equal(first.links[0].href, "./skins/ocean.css");
	first.theme.register({ id: "ocean", tokens: { light: { "--canvas": "#e0ecf8" } }, css: "./skins/ocean.css" });
	first.loaded();
	// 核对快照等外部插件加载完由 ui/kernel/external.js 调用，页面加载完本身不核对。
	first.theme.settle();
	assert.equal(first.style.get("--canvas"), "#e0ecf8");
	assert.equal(JSON.parse(first.store.get("flower.desktop.skin.v1")).tokens.light["--canvas"], "#e0ecf8");
	// 样式表地址没变，不重挂；沿用的样式表加载失败照样回落。
	assert.equal(first.links.length, 1);
	first.links[0].error();
	assert.equal(first.theme.skin, "flower");
	assert.equal(first.style.has("--canvas"), false);
	assert.equal(first.store.has("flower.desktop.skin.v1"), false);

	const orphan = start({ storage: { "flower.desktop.skin.v1": snapshot } });
	orphan.theme.mountStyles();
	orphan.loaded();
	assert.equal(orphan.theme.skin, "ocean", "页面加载完还不核对快照");
	orphan.theme.settle();
	assert.equal(orphan.theme.skin, "flower");
	assert.equal(orphan.style.has("--canvas"), false);
	assert.equal(orphan.links[0].removed, true);
	assert.equal(orphan.store.has("flower.desktop.skin.v1"), false);
	assert.match(orphan.warnings.at(-1), /没有登记/);

	const broken = start({ storage: { "flower.desktop.skin.v1": "{坏的" } });
	assert.equal(broken.theme.skin, "flower");
	assert.equal(broken.store.has("flower.desktop.skin.v1"), false);
});

test("外部插件的皮肤带标记进快照；安全启动时首帧不套这类快照但保留它，正常启动恢复；皮肤样式表带 data-skin", () => {
	const { theme, store, links } = start({ ready: true });
	theme.register({
		id: "dusk",
		tokens: { light: { "--canvas": "#202020" } },
		css: "flower-plugin://dusk/a/dusk.css",
		external: true,
	});
	theme.use("dusk");
	assert.equal(links.at(-1).dataset.skin, "dusk");
	const snapshot = store.get("flower.desktop.skin.v1");
	assert.equal(JSON.parse(snapshot).external, true);

	const safe = start({ storage: { "flower.desktop.skin.v1": snapshot }, safe: true });
	assert.equal(safe.theme.skin, "flower");
	assert.equal(safe.style.has("--canvas"), false);
	safe.theme.mountStyles();
	assert.equal(safe.links.length, 0, "不挂插件皮肤的样式表");
	safe.theme.settle();
	assert.equal(safe.store.get("flower.desktop.skin.v1"), snapshot, "快照留着");
	// 在原页恢复加载插件后，皮肤登记了就换回。
	safe.theme.register({ id: "dusk", tokens: { light: { "--canvas": "#202020" } }, external: true });
	safe.theme.settle();
	assert.equal(safe.theme.skin, "dusk");
	assert.equal(safe.style.get("--canvas"), "#202020");
	// 安全启动期间用户换了别的皮肤：暂存的快照作废，恢复后不再换回。
	const picked = start({ storage: { "flower.desktop.skin.v1": snapshot }, safe: true });
	picked.theme.register({ id: "mint" });
	picked.theme.use("mint");
	picked.theme.register({ id: "dusk", external: true });
	picked.theme.settle();
	assert.equal(picked.theme.skin, "mint");

	const normal = start({ storage: { "flower.desktop.skin.v1": snapshot } });
	assert.equal(normal.theme.skin, "dusk");
	assert.equal(normal.style.get("--canvas"), "#202020");
	// 内置皮肤的快照不受安全启动影响。
	const builtin = JSON.stringify({ id: "clear", tokens: { light: { "--canvas": "#ffffff" }, dark: {} } });
	assert.equal(start({ storage: { "flower.desktop.skin.v1": builtin }, safe: true }).theme.skin, "clear");
});

test("皮肤样式表加载失败或皮肤被注销时回落 Flower", () => {
	const { theme, links, style, store } = start({ ready: true });
	const dispose = theme.register({ id: "paper", tokens: { light: { "--canvas": "#fffdf5" } }, css: "./missing.css" });
	theme.use("paper");
	assert.equal(style.get("--canvas"), "#fffdf5");
	links[0].error();
	assert.equal(theme.skin, "flower");
	assert.equal(style.has("--canvas"), false);
	assert.equal(store.has("flower.desktop.skin.v1"), false);
	theme.use("paper");
	dispose();
	assert.equal(theme.skin, "flower");
	assert.deepEqual(plain(theme.skins), [{ id: "flower", name: "默认" }]);
});

test("窗口外观按实际颜色组合同步：同为深色的两款皮肤互切也会同步，预览强调色不重复发送", async () => {
	const computed = { "--canvas": "#f3f3f1", "--ink": "#17181b" };
	const { theme, sent, events } = start({ ready: true, computed });
	theme.register({ id: "night-a", tokens: { dark: { "--canvas": "#101010", "--ink": "#eeeeee" } } });
	theme.register({
		id: "night-b",
		tokens: { dark: { "--canvas": "#000814", "--ink": "#eeeeee" } },
		window: { material: "mica" },
	});
	theme.save({ ...theme.saved, mode: "dark" });
	theme.use("night-a");
	theme.apply({ ...theme.saved, accent: "#336699" });
	theme.use("night-b");
	await Promise.resolve();
	assert.deepEqual(plain(sent.map(({ skin, scheme, background, material }) => [skin, scheme, background, material])), [
		["flower", "light", "#f3f3f1", "none"],
		["flower", "dark", "#f3f3f1", "none"],
		["night-a", "dark", "#101010", "none"],
		["night-b", "dark", "#000814", "mica"],
	]);
	assert.equal(sent.at(-1).mode, "dark");
	assert.equal(sent.at(-1).scheme, "dark");
	// 带材质的皮肤把会话区底色设成全透明：材质照常同步，底色用内置深色兜底。
	theme.register({ id: "glass", tokens: { dark: { "--canvas": "transparent" } }, window: { material: "acrylic" } });
	theme.use("glass");
	await Promise.resolve();
	assert.deepEqual(plain([sent.at(-1).skin, sent.at(-1).background, sent.at(-1).material]), [
		"glass",
		"#131416",
		"acrylic",
	]);
	// 终端、代码查看器与浏览器视图靠这个事件跟着换色、刷新位置。
	assert.ok(events.every((type) => type === "flower-theme") && events.length >= 4);
});

test("皮肤图标替换精灵里已有的图标，拒绝脚本、事件属性与外链，换回皮肤时恢复原图标", () => {
	const { theme, dom, warnings, loaded } = start();
	theme.register({
		id: "icons",
		icons: {
			plus: svg('<circle cx="8" cy="8" r="3"/>', 'viewBox="0 0 16 16" fill="currentColor" onload="x()"'),
			more: svg("<path/>"),
		},
	});
	theme.register({
		id: "unsafe",
		icons: {
			plus: svg('<circle cx="8" cy="8" r="3" onclick="x()"/>'),
		},
	});
	theme.register({ id: "linked", icons: { plus: svg('<use href="https://example.com/a.svg#x"/>') } });
	theme.register({ id: "scripted", icons: { plus: svg("<script>x()</script>") } });
	theme.register({ id: "painted", icons: { plus: svg('<path fill="url(other.svg#brand)"/>') } });
	theme.register({ id: "no-box", icons: { plus: svg("<path/>", "") } });
	loaded();
	const symbol = dom.getElementById("icon-plus");
	const original = symbol.innerHTML;
	// 根元素带事件属性同样拒绝。
	theme.use("icons");
	assert.equal(symbol.innerHTML, original);
	assert.match(warnings.at(-1), /图标 plus 未通过校验/);
	for (const id of ["unsafe", "linked", "scripted", "painted", "no-box"]) {
		theme.use(id);
		assert.equal(symbol.innerHTML, original, id);
	}
	theme.register({
		id: "round",
		icons: { plus: svg('<circle cx="8" cy="8" r="3"/>', 'viewBox="0 0 16 16" fill="currentColor"') },
	});
	theme.use("round");
	assert.equal(symbol.getAttribute("viewBox"), "0 0 16 16");
	assert.equal(symbol.innerHTML, '<g fill="currentColor"><circle cx="8" cy="8" r="3"></circle></g>');
	// 引用本图标内的渐变是合法的，url() 里带空白或引号也一样。
	for (const [id, fill] of [
		["gradient", "url(#brand)"],
		["gradient-spaced", "url( #brand )"],
		["gradient-quoted", "url( '#brand' )"],
	]) {
		theme.register({ id, icons: { plus: svg(`<defs><linearGradient id="brand"/></defs><path fill="${fill}"/>`) } });
		theme.use(id);
		assert.match(symbol.innerHTML, /<path fill=/, id);
	}
	theme.use("flower");
	assert.equal(symbol.getAttribute("viewBox"), "0 0 24 24");
	assert.equal(symbol.innerHTML, original);
	// 插件图标盖在皮肤图标之上，后登记的生效；注销后露出下面一层，全部注销回到原图标。
	theme.use("round");
	const first = theme.replaceIcon("plus", svg('<rect width="4" height="4"/>'));
	const second = theme.replaceIcon("plus", svg('<line x1="0" y1="0" x2="4" y2="4"/>'));
	assert.match(symbol.innerHTML, /<line/);
	second();
	assert.match(symbol.innerHTML, /<rect/);
	first();
	assert.match(symbol.innerHTML, /<circle cx="8"/);
	theme.use("flower");
	assert.equal(symbol.innerHTML, original);
	assert.throws(() => theme.replaceIcon("../x", svg("<path/>")), /图标名/);
});

test("插件加自己的图标：按「插件 id:图标名」放进精灵，不影响内置与别的插件；换皮肤不丢，注销即移除；重名与不合格的拒绝", () => {
	const { theme, dom } = start();
	const user = svg('<circle cx="12" cy="8" r="4"/>', 'viewBox="0 0 24 24" fill="none"');
	const remove = theme.addIcon("account", "user", user);
	const other = theme.addIcon("other", "user", svg("<path/>"));
	const symbol = dom.getElementById("icon-account:user");
	assert.equal(symbol.parentNode, dom.querySelector(".icon-definitions"));
	assert.equal(symbol.getAttribute("viewBox"), "0 0 24 24");
	assert.match(symbol.innerHTML, /^<g fill="none"><circle/);
	theme.register({ id: "round", icons: { plus: svg("<path/>") } });
	theme.use("round");
	theme.use("flower");
	assert.match(symbol.innerHTML, /<circle/);
	assert.throws(() => theme.addIcon("account", "user", user), /已登记/);
	for (const name of ["", "User", "a:b", "../x", undefined])
		assert.throws(() => theme.addIcon("account", name, user), /图标名/, String(name));
	for (const markup of [svg("<script>x()</script>"), svg("<path/>", ""), "x".repeat(20001), undefined])
		assert.throws(() => theme.addIcon("account", "bad", markup), /未通过校验/);
	assert.equal(dom.getElementById("icon-account:bad"), null, "不合格的不留空图标");
	remove();
	assert.equal(dom.getElementById("icon-account:user"), null);
	assert.ok(dom.getElementById("icon-other:user"));
	other();
	theme.addIcon("account", "user", user)();
});

test("同 id 的皮肤升级后按新定义换图标，插件图标的增减不影响判断；不合格的插件图标登记时就被拒", () => {
	const snapshot = JSON.stringify({
		id: "pack",
		tokens: { light: {}, dark: {} },
		icons: { plus: svg('<circle cx="8" cy="8" r="3"/>') },
	});
	const { theme, dom, loaded } = start({ storage: { "flower.desktop.skin.v1": snapshot } });
	const symbol = dom.getElementById("icon-plus");
	assert.match(symbol.innerHTML, /<circle/);
	// 别的插件改了一个精灵里没有的图标，图标版本变了。
	theme.replaceIcon("absent", svg("<path/>"));
	theme.register({ id: "pack", icons: { plus: svg('<rect width="4" height="4"/>') } });
	loaded();
	theme.settle();
	assert.match(symbol.innerHTML, /<rect/);
	// 缺命名空间的 SVG 登记即失败，下面一层的合法图标不受影响。
	assert.throws(() => theme.replaceIcon("plus", '<svg viewBox="0 0 16 16"><path/></svg>'), /未通过校验/);
	assert.match(symbol.innerHTML, /<rect/);
});

test("企业默认皮肤：没选过时扩展登记后换上并记快照；扩展没登记的自动回落不算员工选过；员工主动选内置皮肤（这时叫「经典」）后重启仍是它", () => {
	const policy = { appearance: { skin: "brand" } };
	const brand = { id: "brand", name: "品牌", tokens: { light: { "--accent": "#a3202a" }, dark: {} } };
	const restart = (previous) => start({ storage: Object.fromEntries(previous.store), policy });

	// 新装：首帧是内置皮肤，随包扩展登记后换上企业皮肤；内置皮肤不再是默认的，外观页叫「经典」。
	const first = start({ policy });
	assert.equal(first.theme.skin, "flower");
	assert.equal(first.theme.skins.find(({ id }) => id === "flower").name, "经典");
	first.theme.register(brand);
	first.theme.settle();
	assert.equal(first.theme.skin, "brand");

	// 重启后首帧就是企业皮肤；这次扩展没登记：回落默认皮肤但不记成员工的选择，扩展修好后又换回企业皮肤。
	const broken = restart(first);
	assert.equal(broken.theme.skin, "brand");
	broken.theme.settle();
	assert.equal(broken.theme.skin, "flower");
	const repaired = restart(broken);
	repaired.theme.register(brand);
	repaired.theme.settle();
	assert.equal(repaired.theme.skin, "brand");

	// 员工在外观页选「经典」：重启后仍是它，扩展登记后也不换。
	repaired.theme.use("flower");
	const chosen = restart(repaired);
	chosen.theme.register(brand);
	chosen.theme.settle();
	assert.equal(chosen.theme.skin, "flower");

	// 企业皮肤还没登记时就确认「经典」（当前显示的就是它）：同样算数。
	const early = start({ policy });
	early.theme.use("flower");
	early.theme.register(brand);
	early.theme.settle();
	assert.equal(early.theme.skin, "flower");

	// 开源版（没有默认皮肤）：选「默认」照旧不留快照。
	const open = start();
	open.theme.register(brand);
	open.theme.use("brand");
	open.theme.use("flower");
	assert.equal(open.store.has("flower.desktop.skin.v1"), false);
});

test("企业默认皮肤跟着策略走：自动套上的在策略换皮肤或撤销后不再沿用；员工主动选的不受策略变化影响", () => {
	const skinA = { id: "brand-a", name: "甲", tokens: { light: {}, dark: {} } };
	const skinB = { id: "brand-b", name: "乙", tokens: { light: {}, dark: {} } };
	const boot = (previous, skin) =>
		start({ storage: Object.fromEntries(previous?.store ?? []), ...(skin && { policy: { appearance: { skin } } }) });
	const settle = (page) => {
		page.theme.register(skinA);
		page.theme.register(skinB);
		page.theme.settle();
		return page.theme.skin;
	};

	// 策略默认甲，员工没选过：自动套上甲；企业改成乙后重启，换成乙。
	const first = boot(undefined, "brand-a");
	assert.equal(settle(first), "brand-a");
	const changed = boot(first, "brand-b");
	assert.equal(changed.theme.skin, "flower", "旧的自动快照不再当首帧");
	assert.equal(settle(changed), "brand-b");

	// 企业撤销默认皮肤：回到内置皮肤，不再沿用自动套上的乙。
	const revoked = boot(changed);
	assert.equal(revoked.theme.skin, "flower");
	assert.equal(settle(revoked), "flower");
	assert.equal(revoked.store.has("flower.desktop.skin.v1"), false);

	// 员工主动选了甲：之后企业撤销默认皮肤也仍是甲。
	const chosen = boot(undefined, "brand-b");
	settle(chosen);
	chosen.theme.use("brand-a");
	const later = boot(chosen);
	assert.equal(later.theme.skin, "brand-a");
	assert.equal(settle(later), "brand-a");
});
