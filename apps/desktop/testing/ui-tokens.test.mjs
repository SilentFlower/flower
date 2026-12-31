import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import assert from "./dom-assert.mjs";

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
/** 工作台的全部样式表（不含第三方 katex 与独立内嵌页的两份）。 */
const sheets = [
	"style.css",
	...readdirSync(new URL("ui/", workbench))
		.filter((name) => name.endsWith(".css"))
		.map((name) => `ui/${name}`),
].filter((path) => !/katex|code-viewer\.css|native-terminal\.css/.test(path));
// 内部变量：标题栏高度与原生标题栏叠加区绑定，品牌渐变只用于字标，皮肤都不能改。
const internal = new Set(["--titlebar-height", "--brand-end"]);

/** 取某个选择器块里定义的自定义属性名。@param {string} css 样式表 @param {string} selector 选择器 @returns {string[]} 属性名 */
function defined(css, selector) {
	const start = css.indexOf(`${selector} {`);
	assert.notEqual(start, -1, `缺少 ${selector}`);
	const body = css.slice(start, css.indexOf("}", start));
	return [...body.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]);
}

/** 逐条列出样式表里的声明及其所在选择器。@param {string} css 样式表 @returns {{selector: string, property: string, value: string}[]} 声明 */
function declarations(css) {
	const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
	return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selector, body]) =>
		[...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map(([, property, value]) => ({
			selector: selector.trim(),
			property,
			value,
		})),
	);
}

test("公开变量清单与 tokens.css 一致：清单里的都有定义，tokens.css 定义的都在清单或内部名单里", () => {
	const css = read("ui/tokens.css");
	const light = defined(css, ":root");
	for (const name of Object.keys(tokens)) assert.ok(light.includes(name), `${name} 在清单里却没有定义`);
	for (const name of light) assert.ok(name in tokens || internal.has(name), `${name} 定义了却不在公开清单`);
	// 每个公开变量都要有消费点（样式表里的 var()、其他变量的引用或 @container style() 查询），清单里不留空接口。
	const consumers = sheets.map(read).join("\n");
	for (const name of Object.keys(tokens))
		assert.match(consumers, new RegExp(`var\\(${name}\\s*[,)]|style\\(${name}\\s*:`), `${name} 没有任何样式在用`);
	// 深色只覆盖公开的语义变量，不另起新名字。
	for (const name of defined(read("ui/theme.css"), ':root[data-scheme="dark"]'))
		assert.ok(name in tokens, `深色覆盖了清单外的 ${name}`);
});

test("样式表不再写死颜色、小字号与常用圆角，统一从变量取（装饰性的推理花瓣与 PDF 白纸除外）", () => {
	const offenders = [];
	for (const path of sheets) {
		if (/tokens\.css|theme\.css|code-highlight\.css/.test(path)) continue;
		for (const { selector, property, value } of declarations(read(path))) {
			const where = `${path} ${selector} { ${property}: ${value} }`;
			if (/#[\da-f]{3,8}\b/i.test(value) && property !== "mask-image" && !/effort|petal/.test(selector))
				offenders.push(where);
			if (property === "font-size" && /^\d+(\.\d+)?px$/.test(value.trim()) && Number.parseFloat(value) < 18)
				offenders.push(where);
			if (property === "font" && /(^|\s)(9|1[0-7])(\.\d+)?px/.test(value)) offenders.push(where);
			if (/radius$/.test(property) && /(^|\s)(4|6|8|12|99|999)px/.test(value)) offenders.push(where);
		}
	}
	assert.deepEqual(offenders, []);
});

test("静态区域与部件标记在页面上都存在，动态部件由生成代码打上", () => {
	const { document } = parseHTML(read("index.html"));
	const dynamic = new Set([
		"menu",
		"session-row",
		"session-title",
		"turn",
		"message",
		"message-header",
		"message-author",
		"message-status",
		"message-action",
		"message-buttons",
		"message-content",
		"message-steps",
		"message-body",
		"message-steer",
		"message-progress",
		"message-block",
		"thinking",
		"step-list",
		"toast-item",
		"panel-tab",
		"home-suggestion",
		"page-body",
		"page-header",
		"page-crumbs",
		"list-mark",
		"empty-state",
		"template-card",
		"template-note",
		"partner-row",
		"partner-name",
		"partner-stack",
		"avatar-option",
		"group-message",
		"group-avatar",
		"group-name",
		"group-plan",
		"group-member-option",
	]);
	for (const region of markers.regions) {
		if (region === "menu") continue;
		// 插件区域由布局模块在登记时生成。
		if (region === "plugin") {
			assert.match(read("ui/kernel/layout.js"), /region: "plugin"/);
			continue;
		}
		assert.ok(document.querySelector(`[data-region="${region}"]`), `页面缺少区域 ${region}`);
	}
	assert.ok(document.querySelectorAll('[data-region="menu"]').length >= 20, "弹出菜单都应标为 menu");
	for (const part of markers.parts) {
		if (dynamic.has(part)) continue;
		assert.ok(document.querySelector(`[data-part="${part}"]`), `页面缺少部件 ${part}`);
	}
	const scripts = [
		"ui/agent.js",
		"ui/markdown.js",
		"ui/toast.js",
		"ui/select.js",
		"ui/workspace-panel.js",
		"ui/plugins/home/plugin.js",
		// 插件的回复按钮由回复扩展的内核生成（主会话、侧边追问与群聊共用）。
		"ui/kernel/messages.js",
		"ui/management.js",
		"ui/partner-settings.js",
		"ui/workbench-automation.js",
		"ui/group-chat.js",
		"ui/group-settings.js",
	]
		.map(read)
		.join("\n");
	for (const part of dynamic) {
		if (part === "menu") continue;
		assert.match(scripts, new RegExp(`(dataset\\.part = |part: |data-part=)"${part}"`), `生成代码没有打上部件 ${part}`);
	}
	assert.match(scripts, /menu\.dataset\.region = "menu"/);
});
