/**
 * 插件样式与脚本检查：样式表只按公开标记选 Flower 的界面、只用公开变量；插件自己的类名、ID 与变量以插件 id 开头。
 * 公开清单直接读工作台源码（ui/kernel/tokens.js、markers.js、views.js、theme-preload.js 与 index.html 的图标），与应用同一份，不另抄。
 * 作者工具 flower-plugin.mjs 与示例皮肤的守卫测试共用。
 */
import { readdirSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");
const publicAttributes = new Set([
	"data-region",
	"data-part",
	"data-role",
	"data-id",
	"data-status",
	"data-scheme",
	"data-part-replaced",
	// 当前项（当前会话行、当前模型）：皮肤按它画选中态，1.3 起。
	"aria-current",
	// 侧栏展开或折叠（挂在 app 区域上）：皮肤据此收起侧栏里自己加的内容，1.3 起。
	"data-sidebar",
]);
const uncomment = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

/**
 * 当前版本的公开清单。
 * @returns {{tokens: Record<string, string>, markers: {regions: string[], parts: string[]}, icons: string[], views: string[], iconElements: string[], globals: string[]}} 变量（名 → 说明）、标记、图标名、可替换视图，以及皮肤图标允许的元素与工作台全局名
 */
export function publicLists() {
	const window = {};
	runInNewContext(read("ui/kernel/tokens.js"), { window, Object });
	runInNewContext(read("ui/kernel/markers.js"), { window, Object });
	const icons = [...read("index.html").matchAll(/<symbol id="icon-([a-z0-9-]+)"/g)].map(([, name]) => name);
	const source = read("ui/kernel/views.js");
	// 视图位写成 ["home", "home-suggestions", {…}]，逐项视图写成 ["session-row", …].map(…)。
	const slots = [...source.matchAll(/\[\s*"([a-z-]+)",\s*"[a-z-]+",\s*\{/g)].map(([, name]) => name);
	const items = [
		...(source.match(/\[((?:\s*"[a-z-]+",?)+)\]\.map\(\(name\) => \[name,/)?.[1] ?? "").matchAll(/"([a-z-]+)"/g),
	].map(([, name]) => name);
	const iconElements = [
		...(read("ui/theme-preload.js").match(/const iconElements = new Set\(\[([^\]]+)\]/)?.[1] ?? "").matchAll(/"(\w+)"/g),
	].map(([, name]) => name);
	// 工作台挂到 window 上的全局名（插件不该直接用，用了算后门），加上 preload 桥 flower。
	const globals = new Set(["flower"]);
	const scripts = [
		"renderer.js",
		...readdirSync(new URL("ui/", workbench), { recursive: true }).map((name) => `ui/${name}`),
	];
	for (const path of scripts.map((name) => name.replaceAll("\\", "/")).filter((name) => name.endsWith(".js")))
		for (const [, name] of read(path).matchAll(/window\.(flower[A-Za-z]*)\s*=/g)) globals.add(name);
	return {
		tokens: window.flowerTokens,
		markers: window.flowerMarkers,
		icons: [...new Set(icons)],
		views: [...slots, ...items],
		iconElements,
		globals: [...globals].sort(),
	};
}

/** 去掉注释后逐条取出样式规则的选择器（含 @container 等块里的）。@param {string} css 样式表 @returns {string[]} 选择器 */
export function selectors(css) {
	const plain = uncomment(css).replace(/"[^"]*"|'[^']*'/g, (text) => text.replace(/[{}]/g, ""));
	return [...plain.matchAll(/([^{};]+)\{/g)].map(([, text]) => text.trim()).filter((text) => !text.startsWith("@"));
}

/** 插件自己的名字：等于插件 id 或以「id-」开头。@param {string} name 名字 @param {string} [prefix] 插件 id @returns {boolean} 是否 */
const own = (name, prefix) => Boolean(prefix) && (name === prefix || name.startsWith(`${prefix}-`));

/**
 * 引用了清单外变量的地方（var() 里允许空白，注释里的不算）；插件自己定义的 --<id>-… 不算。
 * @param {string} text 样式或变量值 @param {Record<string, string>} tokens 公开变量 @param {string} [prefix] 插件 id
 * @returns {string[]} 变量名
 */
export function privateVars(text, tokens, prefix) {
	return [...uncomment(text).matchAll(/var\(\s*(--[\w-]+)/g)]
		.map(([, name]) => name)
		.filter((name) => !(name in tokens) && !own(name.slice(2), prefix));
}

/**
 * 把选择器按组合符（空白、>、+、~、逗号）拆成复合选择器，方括号与圆括号里的不拆。
 * @param {string} selector 选择器 @returns {string[]} 复合选择器
 */
function compounds(selector) {
	const parts = [];
	let depth = 0;
	let current = "";
	for (const char of selector) {
		if (char === "[" || char === "(") depth++;
		if (char === "]" || char === ")") depth--;
		if (depth === 0 && /[\s>+~,]/.test(char)) {
			if (current) parts.push(current);
			current = "";
		} else current += char;
	}
	if (current) parts.push(current);
	return parts;
}

/**
 * 列出样式表里违反公开接口的地方。选 Flower 自己的界面时，属性选择器（带不带引号都认）只能是公开标记且取值在清单里，
 * 深浅只能挂在 :root 上；含插件自己类名或 ID 的那一段是插件自己的元素，属性随便用。类名与 ID 只能是插件自己的
 * （不传插件 id 时一律不许，皮肤样式表就是这样）；变量只用公开清单里的。
 * @param {string} css 样式表 @param {{tokens: object, markers: object, prefix?: string}} lists 公开清单与插件 id
 * @returns {string[]} 违规说明
 */
export function cssProblems(css, { tokens, markers, prefix }) {
	const found = [];
	const attribute = /\[\s*([\w-]+)\s*(?:[~|^$*]?=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s*[is]?\s*)?\]/g;
	for (const selector of selectors(css)) {
		let foreign = false;
		for (const compound of compounds(selector)) {
			const names = [...compound.replace(/\[[^\]]*\]/g, "").matchAll(/[.#](-?[_a-zA-Z][\w-]*)/g)].map(([, name]) => name);
			if (!prefix && names.length) foreign = true;
			else
				for (const name of names.filter((item) => !own(item, prefix)))
					found.push(`${selector}：${name} 不是插件自己的类名或 ID（自己的以「${prefix}-」开头）`);
			// 只有直接选中插件自己元素的那一段才免查属性；:is()、:not() 等括号里的插件类名不算。
			const top = compound.replace(/\[[^\]]*\]/g, "").replace(/\([^()]*\)/g, "");
			if ([...top.matchAll(/[.#](-?[_a-zA-Z][\w-]*)/g)].some(([, name]) => own(name, prefix))) continue;
			for (const [, name, double, single, bare] of compound.matchAll(attribute)) {
				const value = double ?? single ?? bare;
				if (!publicAttributes.has(name)) found.push(`${selector}：非公开属性 ${name}`);
				if (name === "data-region" && !markers.regions.includes(value)) found.push(`${selector}：区域 ${value} 不在清单`);
				if (name === "data-part" && !markers.parts.includes(value)) found.push(`${selector}：部件 ${value} 不在清单`);
				if (name === "data-scheme" && !compound.startsWith(":root")) found.push(`${selector}：深浅只能挂在 :root 上`);
			}
		}
		if (foreign) found.push(`${selector}：用了类名或 ID`);
	}
	for (const name of privateVars(css, tokens, prefix)) found.push(`引用了非公开变量 ${name}`);
	return found;
}

/**
 * 皮肤图标是否合乎运行时的规则（与 theme-preload.js 的 iconNode 一致）：根元素是带 SVG 命名空间与 viewBox 的 svg，
 * 只用纯图形元素，没有事件属性与 style 属性，链接与 url() 只引用图标内的片段。
 * @param {string} svg SVG 文本 @param {string[]} elements 允许的元素 @returns {boolean} 是否合格
 */
export function validIcon(svg, elements) {
	const allowed = new Set(elements);
	// 设计工具导出的 SVG 常带 XML 声明与注释，属性单双引号都合法（运行时用 XML 解析器，同样接受）。
	const body = svg.replace(/^\s*<\?xml[^>]*\?>/, "").replace(/<!--[\s\S]*?-->/g, "");
	const attributes = (text) =>
		[...text.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, name, double, single]) => [
			name,
			double ?? single,
		]);
	const root = body.match(/^\s*<svg\b([^>]*)>/);
	const rootAttributes = new Map(root ? attributes(root[1]) : []);
	if (rootAttributes.get("xmlns") !== "http://www.w3.org/2000/svg" || !rootAttributes.get("viewBox")?.trim())
		return false;
	if ([...body.matchAll(/<([A-Za-z][\w-]*)/g)].some(([, name]) => !allowed.has(name))) return false;
	for (const [name, value] of attributes(body))
		if (
			/^on/i.test(name) ||
			name === "style" ||
			(/(^|:)href$/i.test(name) && !value.trim().startsWith("#")) ||
			/url\((?!\s*['"]?#)/i.test(value)
		)
			return false;
	return true;
}

/**
 * 脚本里绕过公开接口（后门）的写法：用 preload 桥或工作台全局、按 Flower 的类名或 ID 取元素。
 * 只是提醒：后门在开源版升级后可能失效，需要作者自己维护。
 * @param {string} code 脚本 @param {{prefix: string, markers: object, globals: string[]}} options 插件 id、公开标记与工作台全局名
 * @returns {string[]} 提醒
 */
export function scriptWarnings(code, { prefix, markers, globals }) {
	const found = [];
	// 去掉注释（地址里的 :// 不算行注释）。
	const text = code.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, "");
	const known = new Set(globals);
	// window.flowerXxx 怎么用都算（含赋给变量、可选链）；不带 window 的只认后面接着取成员的。
	for (const [, viaWindow, bare] of text.matchAll(
		/window\s*\??\.\s*(flower[A-Za-z]*)\b|(?<![\w$.])(flower[A-Za-z]*)\s*\??\./g,
	)) {
		const name = viaWindow ?? bare;
		if (known.has(name)) found.push(`用了工作台全局 ${name}，请改用 ctx 上的接口`);
	}
	for (const match of text.matchAll(
		/\.(querySelector|querySelectorAll|closest|matches|getElementById)\(\s*(["'`])((?:(?!\2)[^\n])*)\2/g,
	)) {
		const [, call, , value] = match;
		const selector = call === "getElementById" ? `#${value}` : value;
		if (cssProblems(`${selector}{}`, { tokens: {}, markers, prefix }).length)
			found.push(`${call}("${value}") 按 Flower 的内部结构取元素，请用公开标记或插件自己的类名`);
	}
	return [...new Set(found)];
}
