import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import hljs from "@highlightjs/cdn-assets/highlight.min.js";
import { parseHTML } from "linkedom";
import * as marked from "marked";
import { mentionsOf } from "../workbench/group-turns.mjs";
import * as flowerMarkdownSyntax from "../workbench/ui/markdown-syntax.mjs";
import assert from "./dom-assert.mjs";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");
const builtins = readdirSync(new URL("ui/plugins/", workbench));
// 页面脚本在独立上下文里运行，取出的对象先转成本上下文的普通值再比较。
const plain = (value) => JSON.parse(JSON.stringify(value));

/** 只载入插件内核，用假的本机存储。@param {Record<string, string>} [stored] 已存内容 @returns {object} 内核、存储与告警 */
function kernel(stored = {}) {
	const store = new Map(Object.entries(stored));
	const warnings = [];
	const window = {
		localStorage: {
			getItem: (key) => store.get(key) ?? null,
			setItem: (key, value) => store.set(key, String(value)),
			removeItem: (key) => store.delete(key),
		},
		addEventListener() {},
		flowerTheme: { register: () => () => {} },
	};
	runInNewContext(read("ui/kernel/plugins.js"), {
		window,
		console: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
	});
	return { plugins: window.flowerPlugins, store, warnings };
}

const core = { state: () => ({}), host: {}, actions: {}, components: {} };
// renderer.js 顶层的函数与常量（含解构出来的）在经典脚本之间共享，插件直接引用即绕过 ctx。
const renderer = read("renderer.js");
const rendererNames = [
	...[...renderer.matchAll(/^(?:async\s+)?function\s+([\w$]+)|^(?:const|let)\s+([\w$]+)\s*=/gm)].map(
		(match) => match[1] ?? match[2],
	),
	...[...renderer.matchAll(/^(?:const|let)\s*\{([^}]*)\}\s*=/gm)].flatMap(([, list]) =>
		list.split(",").map((name) => name.split(":").pop().trim()),
	),
].filter(Boolean);
// 内核全局：preload 桥 window.flower，与工作台脚本挂到 window 上的全部名字（window.agentUI、window.flowerUI 等）。
const kernelGlobals = [
	...new Set([
		"flower",
		...["renderer.js", ...readdirSync(new URL("ui/", workbench), { recursive: true }).map((name) => `ui/${name}`)]
			.filter((path) => path.endsWith(".js") && !path.startsWith("ui/plugins/"))
			.flatMap((path) => [...read(path).matchAll(/\bwindow\.([\w$]+)\s*=(?!=)/g)].map((match) => match[1])),
	]),
];

/**
 * 找出插件源码里绕过 ctx 的写法：内核全局（只许 window.flowerPlugins.define）、renderer.js 的顶层名字
 * （插件自己声明或从 ctx 解构的同名变量除外）。调用、取成员与当回调传递都算引用。
 * @param {string} source 插件源码 @returns {string[]} 违规处
 */
function bypasses(source) {
	const code = source.replace(/\/\/.*$/gm, "").replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
	const found = [];
	for (const name of kernelGlobals)
		for (const [text] of code.matchAll(new RegExp(`(?<![.\\w$])(?:window\\.)?${name}(?![\\w$])(?:\\.[\\w$]+)?`, "g")))
			if (text !== "window.flowerPlugins.define") found.push(text);
	const declared = new Set([...code.matchAll(/\b(?:const|let|var|function)\s+([\w$]+)/g)].map((match) => match[1]));
	for (const [, list] of code.matchAll(/\{([^{}]*)\}\s*=\s*ctx\b/g))
		for (const name of list.split(",")) declared.add(name.split(":").pop().trim());
	for (const [, list] of code.matchAll(/\(([\w$,\s]*)\)\s*(?:=>|\{)/g))
		for (const name of list.split(",")) declared.add(name.trim());
	for (const name of rendererNames)
		if (!declared.has(name) && new RegExp(`(?<![.\\w$])${name.replaceAll("$", "\\$")}(?![\\w$]|\\s*:)`).test(code))
			found.push(name);
	return found;
}

test("内置插件只经 ctx 使用内核：不碰内核全局与 renderer 内部函数，每个都在页面里按顺序载入", () => {
	const html = read("index.html");
	const scripts = [...html.matchAll(/<script src="\.\/([^"]+)"/g)].map((match) => match[1]);
	const kernelAt = scripts.indexOf("ui/kernel/plugins.js");
	const managementAt = scripts.indexOf("ui/management.js");
	const rendererAt = scripts.indexOf("renderer.js");
	assert.ok(kernelAt >= 0 && kernelAt < managementAt, "内核要在管理页模块之前载入");
	for (const id of builtins) {
		const path = `ui/plugins/${id}/plugin.js`;
		const at = scripts.indexOf(path);
		assert.ok(at > managementAt && at < rendererAt, `${path} 要在登记入口之后、renderer.js 之前载入`);
		assert.match(read(path), new RegExp(`id: "${id}"`), `${path} 的插件 id 应与目录同名`);
		// 插件目录里的每个脚本都查，不只 plugin.js。
		for (const file of readdirSync(new URL(`ui/plugins/${id}/`, workbench)).filter((name) => name.endsWith(".js")))
			assert.deepEqual(bypasses(read(`ui/plugins/${id}/${file}`)), [], `ui/plugins/${id}/${file} 绕过 ctx 用了内核内部`);
	}
	// 反例：这些写法都要被拦下。
	for (const [snippet, expected] of [
		['window.flowerPlugins.emit("navigate");', "window.flowerPlugins.emit"],
		["ui.selectSession(id);", "ui"],
		["openModelSettings(button);", "openModelSettings"],
		["management.show('usage');", "management"],
		["window.flower.state();", "window.flower.state"],
		["flowerUI.button('x');", "flowerUI.button"],
		["agentUI.stepProgress(step);", "agentUI.stepProgress"],
		["window.agentUI.stepProgress(step);", "window.agentUI.stepProgress"],
		['flowerPlugins.emit("navigate");', "flowerPlugins.emit"],
		['ctx.on("state", update);', "update"],
	])
		assert.ok(bypasses(snippet).includes(expected), `没拦下：${snippet}`);
	// 正例：插件自己的同名变量与从 ctx 解构的组件不算。
	assert.deepEqual(bypasses("const { toast, element } = ctx.components; toast('好'); element('p');"), []);
	assert.deepEqual(bypasses('window.flowerPlugins.define({ id: "x", apply(ctx) { ctx.state(); } });'), []);
});

test("激活按顺序，出错的插件回滚已登记的项、不影响其他插件；停用前过离开确认，取消则不停用", async () => {
	const { plugins, store, warnings } = kernel();
	const log = [];
	plugins.registry("things", (item) => {
		log.push(`add ${item.id}`);
		return {
			dispose: () => log.push(`dispose ${item.id}`),
			release: async () => item.release?.() ?? true,
		};
	});
	let leave = false;
	plugins.define({
		id: "late",
		name: "后激活",
		order: 20,
		apply(ctx) {
			ctx.things.add({ id: "late-a", release: () => leave });
			ctx.things.add({ id: "late-b" });
			ctx.on("state", (value) => log.push(`state ${value}`));
		},
	});
	plugins.define({
		id: "broken",
		name: "坏插件",
		order: 10,
		apply(ctx) {
			ctx.things.add({ id: "broken-a" });
			throw new Error("初始化失败");
		},
	});
	plugins.define({ id: "base", name: "基础", basic: true, order: 5, apply: (ctx) => ctx.things.add({ id: "base-a" }) });
	assert.throws(() => plugins.define({ id: "base", name: "重复", apply() {} }), /已定义/);
	assert.throws(() => plugins.define({ id: "坏", name: "非法", apply() {} }), /插件 id/);
	plugins.activate(core);
	assert.deepEqual(log, ["add base-a", "add broken-a", "dispose broken-a", "add late-a", "add late-b"]);
	assert.match(warnings[0], /坏插件/);
	assert.deepEqual(plain(plugins.list().map(({ id, enabled, error }) => [id, enabled, error ?? ""])), [
		["base", true, ""],
		["broken", true, "初始化失败"],
		["late", true, ""],
	]);
	plugins.emit("state", 1);
	// 离开确认返回假（如有未保存的修改且用户取消）：不停用，登记项原样保留。
	assert.equal(await plugins.setEnabled("late", false), false);
	assert.equal(store.has("flower.desktop.plugins.v1"), false);
	leave = true;
	assert.equal(await plugins.setEnabled("late", false), true);
	assert.deepEqual(log.slice(-2), ["dispose late-b", "dispose late-a"]);
	plugins.emit("state", 2);
	assert.equal(log.includes("state 2"), false, "停用后监听随作用域释放");
	assert.deepEqual(JSON.parse(store.get("flower.desktop.plugins.v1")), { disabled: ["late"] });
	// 下次启动直接按这时的记录：停用的插件不激活，基础插件照常激活。
	const next = kernel(Object.fromEntries(store));
	const started = [];
	next.plugins.define({ id: "late", name: "后激活", apply: () => started.push("late") });
	next.plugins.define({ id: "base", name: "基础", basic: true, apply: () => started.push("base") });
	next.plugins.activate(core);
	assert.deepEqual(started, ["base"]);
	assert.equal(await plugins.setEnabled("base", false), false, "基础插件不能停用");
	// 重新启用：重新激活，监听只有一份。
	assert.equal(await plugins.setEnabled("late", true), true);
	plugins.emit("state", 3);
	assert.equal(log.filter((line) => line === "state 3").length, 1);

	// 启用时激活失败：保持停用，列表里留下失败原因。
	let fail = true;
	plugins.define({
		id: "flaky",
		name: "时好时坏",
		apply() {
			if (fail) throw new Error("还没修好");
		},
	});
	assert.equal(await plugins.setEnabled("flaky", false), true);
	assert.equal(await plugins.setEnabled("flaky", true), false);
	const flaky = plugins.list().find(({ id }) => id === "flaky");
	assert.deepEqual([flaky.enabled, flaky.error], [false, "还没修好"]);
	fail = false;
	assert.equal(await plugins.setEnabled("flaky", true), true);
});

test("监听出错只记告警；插件存储带前缀；内核启动后才登记入口会报错", () => {
	const { plugins, store, warnings } = kernel();
	const seen = [];
	plugins.define({
		id: "store",
		name: "存储",
		apply(ctx) {
			ctx.on("push", () => {
				throw new Error("坏监听");
			});
			ctx.on("push", (message) => seen.push(message.kind));
			ctx.storage.set("count", { value: 2 });
			seen.push(ctx.storage.get("count").value);
		},
	});
	plugins.activate(core);
	plugins.emit("push", { kind: "notice" });
	assert.deepEqual(seen, [2, "notice"]);
	assert.match(warnings.at(-1), /push/);
	assert.equal(store.get("flower.plugin.store.count"), '{"value":2}');
	assert.throws(() => plugins.registry("late", () => ({ dispose() {} })), /激活前/);
});

/**
 * 用真实页面结构载入管理页模块与内置插件。
 * @param {{actions?: object, host?: object, components?: object, scripts?: string[], before?: (window: object) => void}} [extra]
 *   测试要用到的内核动作与公共部件、额外加载的脚本，以及加载脚本前对 window 的准备（如 preload 桥）
 * @returns {object} 页面、内核与管理页入口
 */
function workbenchPage(extra = {}) {
	const { window, document } = parseHTML(read("index.html"));
	const store = new Map();
	window.localStorage = {
		getItem: (key) => store.get(key) ?? null,
		setItem: (key, value) => store.set(key, String(value)),
		removeItem: (key) => store.delete(key),
	};
	window.flowerTheme = { register: () => () => {} };
	// linkedom 不认 :popover-open，测试里没有打开的弹层。
	const query = document.querySelectorAll.bind(document);
	document.querySelectorAll = (selector) => (selector === ":popover-open" ? [] : query(selector));
	const scope = {
		window,
		document,
		CustomEvent: window.CustomEvent,
		Event: window.Event,
		Node: window.Node,
		console,
		setTimeout,
		clearTimeout,
		queueMicrotask,
		MutationObserver: window.MutationObserver,
		// linkedom 没有 KeyboardEvent：替换输入区转交按键时用同名替身，带上按键字段。
		KeyboardEvent: class extends window.Event {
			constructor(type, init = {}) {
				super(type, init);
				for (const key of ["key", "code", "shiftKey", "ctrlKey", "altKey", "metaKey", "repeat", "isComposing"])
					Object.defineProperty(this, key, { value: init[key] ?? (key.endsWith("Key") || key === "repeat" ? false : "") });
				Object.defineProperty(this, "keyCode", { value: 0 });
			}
		},
		// 不排版的页面里按「减少动效」处理。
		matchMedia: () => ({ matches: true }),
	};
	extra.before?.(window);
	for (const path of [
		"ui/foundation.js",
		"ui/kernel/plugins.js",
		"ui/management.js",
		"ui/kernel/parts.js",
		"ui/kernel/slots.js",
		"ui/kernel/views.js",
		...builtins.map((id) => `ui/plugins/${id}/plugin.js`),
		...(extra.scripts ?? []),
	])
		runInNewContext(read(path), scope);
	const { flowerPlugins: plugins, flowerUI } = window;
	plugins.activate({
		...core,
		...(extra.state && { state: extra.state }),
		host: { ...core.host, ...extra.host },
		actions: { ...core.actions, ...extra.actions },
		components: {
			element: flowerUI.element,
			toggle: flowerUI.toggle,
			icon: flowerUI.icon,
			button: flowerUI.button,
			group: flowerUI.group,
			row: flowerUI.row,
			heading: flowerUI.heading,
			feedback() {
				const node = flowerUI.element("p", "feedback");
				return { node, show: (text) => (node.textContent = text) };
			},
			...extra.components,
		},
	});
	return { window, document, plugins, management: window.flowerManagement };
}

test("设置导航、整页与侧栏入口由登记生成：顺序、分组、沿用的 ID；停用后入口消失、页面留在原处", async () => {
	const { document, plugins, management } = workbenchPage();
	const nav = () =>
		[...document.querySelectorAll("#sidebar-settings > [data-setting], #sidebar-settings > hr")].map((node) =>
			node.localName === "hr" ? "—" : node.dataset.setting,
		);
	assert.deepEqual(nav(), [
		"models",
		"usage",
		"appearance",
		"instructions",
		"direct",
		"memory",
		"web",
		"mcp",
		"permissions",
		"notify",
		"—",
		"update",
		"diagnostics",
		"shortcuts",
		"plugins",
	]);
	// 旧脚本用的 ID 不变；页面里已有 settings-models（模型列表）时导航按钮不抢这个 ID。
	assert.equal(document.getElementById("settings-appearance").dataset.setting, "appearance");
	assert.equal(document.getElementById("settings-models").localName, "ul");
	assert.equal(document.getElementById("settings-usage").getAttribute("aria-controls"), "usage-settings");
	assert.deepEqual(
		[...document.querySelectorAll(".sidebar-workflows > button")].map((node) => node.id),
		["sidebar-automation", "sidebar-extensions"],
	);
	assert.equal(await management.show("usage"), true);
	assert.equal(document.getElementById("usage-settings").hidden, false);
	assert.equal(document.getElementById("settings-usage").getAttribute("aria-current"), "page");
	assert.equal(await management.show("automation"), true);
	assert.equal(document.getElementById("sidebar-automation").getAttribute("aria-current"), "page");
	assert.equal(document.getElementById("usage-settings").hidden, true);

	// 「插件」页列出全部插件，基础插件不能停用，合在「始终开启」一行里、不给开关。
	await management.show("plugins");
	const row = (id) => document.querySelector(`[data-plugin="${id}"]`);
	assert.ok(!row("models").querySelector(".switch"));
	assert.match(row("models").parentElement.textContent, /^始终开启：模型与服务商、外观、/);
	assert.equal(await plugins.setEnabled("usage", false), true);
	assert.ok(!document.getElementById("settings-usage"));
	assert.equal(await management.show("usage"), false);
	// 页面元素留在原处并隐藏，旧模块按 ID 写入不出错。
	assert.equal(document.getElementById("usage-settings").hidden, true);
	assert.match(row("usage").textContent, /已停用/);
	assert.equal(row("usage").querySelector(".switch").getAttribute("aria-checked"), "false");
	assert.equal(await plugins.setEnabled("usage", true), true);
	assert.equal(nav()[1], "usage");
	assert.equal(await management.show("usage"), true);
});

test("操作电脑：开关以主进程为准；用不了时不列；启用前先说明；启用后才有设置页，关掉即收起", async () => {
	const asked = [];
	const calls = [];
	let agree = false;
	let failing = false;
	const opened = [];
	const { document, plugins, management } = workbenchPage({
		actions: { openSettings: (id) => opened.push(id) },
		host: {
			platform: "darwin",
			async setComputerUse(enabled) {
				if (failing) throw new Error("磁盘已满");
				calls.push(enabled);
			},
			grantComputerUse: async () => calls.push("grant"),
		},
		components: {
			async confirm(title, detail) {
				asked.push([title, detail]);
				return agree;
			},
		},
	});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	const push = (computerUse) => plugins.sync({ computerUse });
	const listed = () => plugins.list().find(({ id }) => id === "computer");
	const entry = () => document.querySelector('#sidebar-settings [data-setting="computer"]');
	await management.show("plugins");
	const swap = () => document.querySelector('.plugin-switch[data-plugin="computer"] .switch');
	assert.equal(listed(), undefined, "还不知道能不能用时不列");
	push({ available: false, enabled: false, missing: [] });
	assert.equal(swap(), null, "这台电脑用不了");
	push({ available: true, enabled: false, missing: [] });
	assert.equal(swap().getAttribute("aria-checked"), "false", "默认关闭");
	assert.equal(entry(), null);

	// 不同意就不启用，也不去动主进程。
	swap().click();
	await settle();
	assert.match(asked[0][0], /启用「操作电脑」/);
	assert.match(asked[0][1], /所有打开的窗口.*发给模型/s);
	assert.deepEqual(calls, []);
	assert.equal(swap().getAttribute("aria-checked"), "false");
	agree = true;
	failing = true;
	swap().click();
	await settle();
	assert.equal(swap().getAttribute("aria-checked"), "false", "没存成功就不算启用");
	assert.equal(entry(), null);
	failing = false;
	swap().click();
	await settle();
	assert.deepEqual(calls, [true]);
	assert.equal(swap().getAttribute("aria-checked"), "true");
	assert.ok(entry());

	// 设置页：Mac 缺授权时才有那一块；拒绝规则跳到权限规则页。
	push({ available: true, enabled: true, missing: ["辅助功能"] });
	const access = document.getElementById("computer-access");
	assert.equal(access.hidden, false);
	assert.match(access.textContent, /还差：辅助功能/);
	document.getElementById("computer-grant").click();
	await settle();
	assert.equal(calls.at(-1), "grant");
	push({ available: true, enabled: true, missing: [] });
	assert.equal(access.hidden, true);
	const page = access.closest(".management-pane");
	assert.match(page.textContent, /Control\+Option\+Esc/);
	[...page.querySelectorAll("button")].find((node) => node.textContent === "管理规则").click();
	assert.deepEqual(opened, ["permissions"]);

	// 正开着它的设置页时关掉：先离开再收起。主进程那边变了，界面也跟着变。
	assert.equal(await management.show("computer"), true);
	assert.equal(await plugins.setEnabled("computer", false), true);
	assert.equal(calls.at(-1), false);
	assert.equal(entry(), null);
	assert.notEqual(management.current(), "computer");
	push({ available: true, enabled: true, missing: [] });
	assert.ok(entry());
	push({ available: true, enabled: false, missing: [] });
	assert.equal(entry(), null);
});

test("官方插件：单独一组；启用即开始下载，进度原地更新，失败可重试，停用后可删除文件；用不了的整组不显示", async () => {
	const calls = [];
	let failing = false;
	let checked = { version: "1.0.0" };
	// 与真实页面一样，激活时还没有工作台状态。
	let latest;
	const { document, plugins, management } = workbenchPage({
		state: () => latest,
		host: {
			setOfficialPlugin: async (id, enabled) => calls.push([id, enabled]),
			retryOfficialPlugin: async (id) => calls.push(["retry", id]),
			async removeOfficialPlugin(id) {
				if (failing) throw new Error("Error invoking remote method 'x': Error: 文件正在使用，没有删完。");
				calls.push(["remove", id]);
			},
			checkOfficialSkills: async () => checked,
		},
	});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	const mb = 1024 * 1024;

	const push = (office) => {
		latest = {
			officialPlugins: office
				? {
						"flower-office": {
							available: true,
							size: 110 * mb,
							received: 0,
							disk: 0,
							versions: { "office-view": "0.2.5-2", python: "3.12.14" },
							...office,
						},
					}
				: {},
		};
		plugins.sync(latest);
	};
	await management.show("plugins");
	const group = document.getElementById("plugins-official");
	push();
	assert.equal(group.hidden, true, "这台电脑用不了时整组不显示");
	push({ enabled: false, status: "absent" });
	assert.equal(group.hidden, false);
	const card = group.querySelector('[data-plugin="flower-office"]');
	const [hint, swap, bar] = [".settings-row-hint", ".switch", "progress"].map((selector) =>
		card.querySelector(selector),
	);
	const action = (text) => [...card.querySelectorAll("button")].find((node) => node.textContent === text);
	assert.match(hint.textContent, /未启用，启用后下载约 110 MB/);
	assert.equal(document.querySelector('.plugin-switch[data-plugin="flower-office"]'), null, "不再列进内置功能");
	assert.deepEqual([bar.hidden, action("重新下载").hidden, action("删除已下载的文件").hidden], [true, true, true]);

	swap.click();
	await settle();
	assert.deepEqual(calls, [["flower-office", true]]);
	push({ enabled: true, status: "downloading", received: 44 * mb });
	assert.match(hint.textContent, /正在下载 44 MB \/ 110 MB/);
	assert.deepEqual([bar.hidden, Number(bar.value)], [false, 40]);
	assert.equal(group.querySelector('[data-plugin="flower-office"]'), card, "进度更新不重建卡片");
	push({ enabled: true, status: "installing", received: 110 * mb });
	assert.match(hint.textContent, /正在安装/);

	push({ enabled: true, status: "failed", error: "连不上下载地址，请检查网络后重试。" });
	assert.match(hint.textContent, /没有下载好：连不上下载地址/);
	assert.equal(hint.dataset.tone, "danger");
	action("重新下载").click();
	await settle();
	assert.deepEqual(calls.at(-1), ["retry", "flower-office"]);

	push({ enabled: true, status: "ready", received: 110 * mb, disk: 300 * mb });
	assert.match(hint.textContent, /^已启用 · 转图片 0\.2\.5-2 · Python 3\.12\.14$/);
	assert.equal(action("删除已下载的文件").hidden, true, "启用中不能删");

	// 技能单独更新：写明版本；包里没有验签公钥时不能检查，不给按钮。
	const feedback = () => group.closest(".management-pane").querySelector(".feedback").textContent;
	const ready = { enabled: true, status: "ready", received: 110 * mb, disk: 300 * mb };
	push({ ...ready, skills: { version: "1.0.0", online: false } });
	assert.match(hint.textContent, / · Python 3\.12\.14 · 技能 1\.0\.0$/);
	assert.equal(action("检查技能更新").hidden, true);
	push({ ...ready, skills: { version: "1.0.0", online: true } });
	assert.equal(action("检查技能更新").hidden, false);
	for (const [answer, text] of [
		[{ version: "1.0.0" }, /^技能已是最新/],
		[{ version: "1.1.0" }, /^技能已换成 1\.1\.0，之后的新对话会用它/],
		[{ version: "1.0.0", error: "连不上下载地址，继续用本机已有的技能。" }, /^连不上下载地址/],
	]) {
		checked = answer;
		action("检查技能更新").click();
		await settle();
		assert.match(feedback(), text);
	}
	push({ enabled: false, status: "ready", received: 110 * mb, disk: 300 * mb });
	assert.equal(swap.getAttribute("aria-checked"), "false");
	assert.match(hint.textContent, /已停用，下载的文件占用 300 MB/);
	failing = true;
	action("删除已下载的文件").click();
	await settle();
	assert.match(feedback(), /^文件正在使用，没有删完/);
	failing = false;
	action("删除已下载的文件").click();
	await settle();
	assert.deepEqual(calls.at(-1), ["remove", "flower-office"]);
});

test("操作电脑：企业策略停用时列为不能启用，主进程报可用也不激活", async () => {
	const { document, plugins, management } = workbenchPage({
		before(window) {
			window.flower = { policy: { disabled: ["computer"] } };
		},
	});
	plugins.sync({ computerUse: { available: true, enabled: true, missing: [] } });
	await management.show("plugins");
	const cell = document.querySelector('.plugin-switch[data-plugin="computer"]');
	assert.match(cell.textContent, /企业策略停用/);
	assert.equal(cell.querySelector(".switch").disabled, true);
	assert.equal(await plugins.setEnabled("computer", true), false);
	assert.equal(document.querySelector('#sidebar-settings [data-setting="computer"]'), null);
});

test("设置搜索：按设置项名称与说明找到所在页，只收录看得见的项；外部插件页只按页面名；打开后滚到该项并高亮；Esc 只清空搜索", async () => {
	const { window, document, plugins, management } = workbenchPage({ scripts: ["ui/settings-search.js"] });
	// linkedom 不排版：页内被 hidden 的元素算看不见，其余算看得见。
	window.HTMLElement.prototype.getClientRects = function () {
		return this.isConnected && !this.closest("[hidden]") ? [{}] : [];
	};
	const scrolled = [];
	window.HTMLElement.prototype.scrollIntoView = function () {
		scrolled.push(this);
	};
	const input = document.getElementById("settings-search");
	const results = document.getElementById("settings-search-results");
	const nav = document.getElementById("sidebar-settings");
	const search = (value) => {
		input.dispatchEvent(new window.Event("focus"));
		input.value = value;
		input.dispatchEvent(new window.Event("input"));
		return [...results.querySelectorAll(".button")].map((node) => node.textContent);
	};
	// 模型页总览由 renderer.js 显示；正在编辑服务商时总览隐藏，里面的项搜不到（点了也定位不到）。
	const overview = document.getElementById("model-overview");
	assert.equal(overview.hidden, true);
	assert.ok(!search("压缩").includes("模型与服务商 › 自动压缩"));
	overview.hidden = false;
	assert.ok(search("压缩").includes("模型与服务商 › 自动压缩"));
	assert.equal(nav.hasAttribute("data-searching"), true);
	assert.equal(results.hidden, false);
	assert.ok(!results.querySelector("[data-setting]"), "结果不带栏目标记，设置导航的栏目数不变");
	// 说明里的字也能找到；分组标题与独立的下拉标签也收录。
	assert.ok(search("摘要").some((text) => text === "记忆 › 整理摘要用的模型"));
	assert.ok(search("网络代理").includes("诊断 › 网络代理"));
	// 按条件隐藏的字段不收：代理为跟随系统时地址行是 hidden。
	assert.deepEqual(search("HTTP 代理地址"), []);
	assert.equal(results.textContent, "没有找到相关设置");
	// 页面名匹配页面本身，排在该页的设置项之前。
	assert.deepEqual(search("诊断").slice(0, 2), ["诊断", "诊断 › 导出诊断包"]);
	// 外部插件的设置页登记时就生成了设置行，也只按页面名查找。
	await plugins.external({
		id: "qa-outside",
		name: "外部插件",
		version: "1.0.0",
		load: async () => (ctx) =>
			ctx.settings.add({
				id: "qa-outside",
				title: "外部设置",
				group: "main",
				mount(pane) {
					const row = ctx.components.element("div", "settings-row");
					row.append(ctx.components.element("span", "settings-row-name", "外部的开关"));
					pane.append(row);
					return {};
				},
			}),
	});
	const outside = search("外部");
	assert.equal(outside[0], "外部设置");
	assert.ok(!outside.some((text) => text.includes("外部的开关")));

	search("自动压缩");
	[...results.querySelectorAll(".button")].find((node) => node.textContent === "模型与服务商 › 自动压缩").click();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(management.current(), "models");
	const row = document.getElementById("compaction-auto-label").closest(".settings-row");
	assert.ok(scrolled.length === 1 && scrolled[0] === row);
	assert.equal(row.hasAttribute("data-located"), true);

	// linkedom 没有 KeyboardEvent：普通事件补上按键。
	// 焦点在结果上按 Esc 同样只清空搜索，不触发管理页的 Esc 返回工作台。
	search("自动压缩");
	const pressed = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
	results.querySelector(".button").dispatchEvent(pressed);
	assert.equal(pressed.defaultPrevented, true);
	assert.equal(management.current(), "models");
	assert.equal(input.value, "");
	assert.equal(results.hidden, true);
	assert.equal(nav.hasAttribute("data-searching"), false);
});

test("已自定义：改过时在设置名后标记并可恢复默认，重复调用只换恢复方法，改回默认时移除", () => {
	const { window, document } = parseHTML("<div><span id=name>自动压缩</span><span id=hint>说明</span></div>");
	runInNewContext(read("ui/foundation.js"), { window, document });
	const { customized } = window.flowerUI;
	const name = document.getElementById("name");
	const calls = [];
	customized(name, true, () => calls.push("一"));
	customized(name, true, () => calls.push("二"));
	const marks = document.querySelectorAll(".settings-custom");
	assert.equal(marks.length, 1);
	assert.ok(name.nextElementSibling === marks[0]);
	assert.equal(marks[0].querySelector(".settings-custom-tag").textContent, "已自定义");
	marks[0].querySelector(".settings-reset").click();
	assert.deepEqual(calls, ["二"]);
	customized(name, false, () => {});
	assert.ok(!document.querySelector(".settings-custom"));
	assert.equal(name.nextElementSibling.id, "hint");
});

test("挂载或销毁出错时登记清理干净；离开确认期间目标页面被停用时留在原页", async () => {
	const { document, plugins, management } = workbenchPage();
	const containers = () => document.querySelectorAll('[id^="plugin-page-"]').length;
	const before = containers();
	plugins.define({
		id: "qa-mount",
		name: "挂载失败",
		apply: (ctx) =>
			ctx.settings.add({
				id: "qa-mount",
				title: "挂载失败",
				mount() {
					throw new Error("挂载失败");
				},
			}),
	});
	assert.equal(containers(), before);
	assert.ok(!document.querySelector('[data-setting="qa-mount"]'));
	plugins.define({
		id: "qa-dispose",
		name: "销毁失败",
		apply: (ctx) =>
			ctx.settings.add({
				id: "qa-dispose",
				title: "销毁失败",
				mount: () => ({
					dispose() {
						throw new Error("销毁失败");
					},
				}),
			}),
	});
	assert.ok(document.querySelector('[data-setting="qa-dispose"]'));
	// 侧栏入口的 ID 与页面里已有的元素（如折叠按钮 sidebar-toggle）重名时登记失败，不抢走原元素。
	plugins.define({
		id: "qa-clash",
		name: "重名",
		apply: (ctx) => ctx.sidebar.add({ id: "toggle", title: "重名", onClick() {} }),
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-clash").error, /重名/);
	assert.equal(document.querySelectorAll("#sidebar-toggle").length, 1);
	assert.equal(await plugins.setEnabled("qa-dispose", false), true);
	assert.ok(!document.querySelector('[data-setting="qa-dispose"]'));
	assert.equal(containers(), before);

	// 当前页有未保存的修改，切去「用量」的确认框还开着时「用量」被停用：确认后留在原页，管理页照常可离开。
	let answer;
	management.useConfirm(
		() =>
			new Promise((resolve) => {
				answer = resolve;
			}),
	);
	plugins.define({
		id: "qa-dirty",
		name: "有改动",
		apply: (ctx) => ctx.settings.add({ id: "qa-dirty", title: "有改动", mount: () => ({ dirty: () => true }) }),
	});
	assert.equal(await management.show("qa-dirty"), true);
	const moving = management.show("usage");
	assert.equal(await plugins.setEnabled("usage", false), true);
	answer(true);
	assert.equal(await moving, false);
	assert.equal(management.current(), "qa-dirty");
	assert.equal(document.getElementById("plugin-page-qa-dirty").hidden, false);
	management.useConfirm(async () => true);
	assert.equal(await management.leave(false), true);
	assert.equal(management.current(), undefined);
});

test("输入框按钮、「+」菜单条目与悬浮层：按顺序插在内置控件旁，选中先关菜单，注销即移除", () => {
	const { document, plugins } = workbenchPage();
	const menu = document.getElementById("composer-add-menu");
	let hidden = 0;
	menu.hidePopover = () => hidden++;
	const picked = [];
	plugins.define({
		id: "qa-composer",
		name: "输入框",
		apply(ctx) {
			ctx.composer.addButton({ id: "late", title: "后", icon: "target", order: 20, onClick: () => picked.push("late") });
			ctx.composer.addButton({ id: "early", title: "先", icon: "target", order: 10, onClick: () => picked.push("early") });
			ctx.composer.addButton({ id: "meter", side: "end", render: (el) => el.append("42") });
			ctx.composer.addMenuItem({ id: "note", label: "插入备注", icon: "pencil", onSelect: () => picked.push("note") });
			ctx.overlay.add({ id: "badge", render: (el) => el.append(ctx.components.element("p", "qa-badge", "悬浮")) });
		},
	});
	const start = [...document.querySelectorAll("#composer .composer-start > [data-part]")].map((node) => node.dataset.id);
	assert.deepEqual(start.slice(-2), ["early", "late"], "起始一侧按 order 排在内置按钮之后");
	assert.equal(document.querySelector("#composer .composer-end").firstElementChild.dataset.id, "meter");
	assert.equal(document.querySelector('[data-id="meter"]').textContent, "42");
	assert.equal(document.querySelector('[data-id="early"]').getAttribute("aria-label"), "先");
	document.querySelector('[data-id="late"]').click();
	const item = menu.querySelector('[data-id="note"]');
	assert.equal(item.getAttribute("role"), "menuitem");
	assert.equal(item.previousElementSibling.localName, "hr");
	item.click();
	assert.deepEqual([picked, hidden], [["late", "note"], 1]);
	assert.equal(document.querySelector('[data-region="overlay"] .qa-badge').textContent, "悬浮");
	// 同 id 的条目再登记一次：该插件加载失败，原条目不受影响。
	plugins.define({
		id: "qa-twin",
		name: "重复",
		apply: (ctx) => ctx.composer.addMenuItem({ id: "note", label: "重复" }),
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-twin").error, /已登记/);
	assert.equal(menu.querySelectorAll('[data-id="note"]').length, 1);
	return plugins.setEnabled("qa-composer", false).then((done) => {
		assert.equal(done, true);
		assert.equal(document.querySelectorAll('[data-plugin="true"]').length, 0, "按钮、条目与分隔线都移除");
		assert.ok(!document.querySelector(".qa-badge"));
	});
});

test("输入框编排：零件放进插件版式且始终在输入框里，没放的按钮隐藏、附件与标签留在默认位置；后登记的生效、出错露出前一个，注销放回内置结构", async () => {
	const { window, document, plugins } = workbenchPage();
	const composer = document.getElementById("composer");
	const byId = (id) => document.getElementById(id);
	let relayouts = 0;
	composer.addEventListener("flower-composer-layout", () => relayouts++);
	const order = () => [...composer.children].map((node) => node.id || node.className);
	const ids = (group) => [...group.children].map((node) => node.dataset.id ?? node.id);
	const before = {
		composer: order(),
		start: ids(composer.querySelector(".composer-start")),
		end: ids(composer.querySelector(".composer-end")),
	};
	assert.deepEqual(before.composer, [
		"mention-list",
		"attachment",
		"composer-chips",
		"composer-field",
		"composer-toolbar",
	]);
	plugins.define({
		id: "qa-buttons",
		name: "按钮",
		apply(ctx) {
			ctx.composer.addButton({ id: "qa-left", title: "左", icon: "target" });
			ctx.composer.addButton({ id: "qa-right", title: "右", side: "end", icon: "target" });
		},
	});
	const withButtons = {
		start: ids(composer.querySelector(".composer-start")),
		end: ids(composer.querySelector(".composer-end")),
	};

	// 编排一：发送键放到输入区左边，其余按钮不放。
	plugins.define({
		id: "qa-compact",
		name: "精简输入框",
		apply(ctx) {
			ctx.composer.layout({
				render(parts) {
					const row = ctx.components.element("div", "qa-compact-row");
					row.append(parts.send, parts.input);
					return row;
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-compact").error, undefined);
	const shell = composer.querySelector(".composer-layout");
	assert.equal(shell.dataset.plugin, "qa-compact");
	assert.deepEqual(
		[...shell.querySelector(".qa-compact-row").children].map((node) => node.id || node.className),
		["send", "composer-field"],
	);
	// 「@」补全列表不动；附件与标签没放也留在版式前面；没放的按钮进隐藏容器，仍在输入框里。
	assert.deepEqual(order(), ["mention-list", "attachment", "composer-chips", "composer-layout", "composer-stash"]);
	const stash = composer.querySelector(".composer-stash");
	assert.equal(stash.hidden, true);
	assert.ok(stash.contains(byId("web-mode-open")) && stash.contains(byId("model-picker-open")));
	assert.ok(stash.querySelector('[data-id="qa-left"]'), "插件按钮随它所在的组");
	assert.ok(composer.contains(byId("prompt")) && composer.contains(byId("send")));
	assert.ok(relayouts >= 1);

	// 编排二后登记：拿到的工具栏是完整的（发送键已放回），出错时露出编排一。
	let complete;
	plugins.define({
		id: "qa-stacked",
		name: "叠放",
		apply(ctx) {
			ctx.composer.layout({
				render(parts) {
					complete = parts.toolbar.contains(parts.send) && parts.end.contains(parts.model);
					const stack = ctx.components.element("div", "qa-stacked");
					stack.append(parts.input, parts.toolbar);
					return stack;
				},
			});
		},
	});
	assert.equal(complete, true);
	assert.equal(composer.querySelector(".composer-layout").dataset.plugin, "qa-stacked");
	assert.equal(composer.querySelector(".composer-stash").children.length, 0);
	plugins.define({
		id: "qa-broken",
		name: "出错",
		apply(ctx) {
			ctx.composer.layout({
				render(parts) {
					// 先挪走一个零件再抛错：撤掉它放的东西，后面的编排拿到的仍是完整零件。
					document.body.append(parts.send);
					throw new Error("编排出错");
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-broken").error, "编排出错");
	assert.equal(composer.querySelector(".composer-layout").dataset.plugin, "qa-stacked");
	assert.ok(composer.querySelector(".qa-stacked").contains(byId("send")));

	// 逆序注销：先撤编排一（不在最上层，版式不变），再撤编排二，回到内置结构与按钮顺序。
	assert.equal(await plugins.setEnabled("qa-compact", false), true);
	assert.equal(composer.querySelector(".composer-layout").dataset.plugin, "qa-stacked");
	assert.equal(await plugins.setEnabled("qa-stacked", false), true);
	assert.ok(!composer.querySelector(".composer-layout"));
	assert.deepEqual(order(), before.composer);
	assert.deepEqual(ids(composer.querySelector(".composer-start")), withButtons.start);
	assert.deepEqual(ids(composer.querySelector(".composer-end")), withButtons.end);
	// 群聊输入框不受影响。
	assert.ok(!document.querySelector(".group-composer .composer-layout"));

	// 插件往零件里塞了自己的东西（按钮组里加说明、输入区里加提示）：注销与抛错后都清掉，零件仍完整。
	const extras = () => composer.querySelectorAll(".qa-extra").length;
	plugins.define({
		id: "qa-stuff",
		name: "塞东西",
		apply(ctx) {
			ctx.composer.layout({
				render(parts) {
					parts.start.append(ctx.components.element("span", "qa-extra", "说明"));
					parts.input.append(ctx.components.element("span", "qa-extra", "提示"));
					const box = ctx.components.element("div", "qa-stuff");
					box.append(parts.input, parts.toolbar);
					return box;
				},
			});
		},
	});
	assert.equal(extras(), 2);
	assert.equal(await plugins.setEnabled("qa-stuff", false), true);
	assert.equal(extras(), 0);
	assert.deepEqual(order(), before.composer);
	assert.deepEqual(ids(composer.querySelector(".composer-start")), withButtons.start);
	plugins.define({
		id: "qa-stuff-broken",
		name: "塞了再抛错",
		apply(ctx) {
			ctx.composer.layout({
				render(parts) {
					parts.end.prepend(ctx.components.element("span", "qa-extra", "残留"));
					throw new Error("塞完出错");
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-stuff-broken").error, "塞完出错");
	assert.equal(extras(), 0);
	assert.deepEqual(ids(composer.querySelector(".composer-end")), withButtons.end);

	// 异步编排：登记时就拒绝（不调用 render），返回 Promise 的同步函数按失败处理；输入区始终留在输入框里。
	let called = 0;
	plugins.define({
		id: "qa-async",
		name: "异步",
		apply(ctx) {
			ctx.composer.layout({
				async render(parts) {
					called++;
					await null;
					document.body.append(parts.input);
				},
			});
		},
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-async").error, /须同步完成/);
	plugins.define({
		id: "qa-promise",
		name: "返回 Promise",
		apply(ctx) {
			ctx.composer.layout({ render: () => Promise.reject(new Error("晚了")) });
		},
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-promise").error, /须同步完成/);
	// 普通函数包着异步辅助函数：拿到零件后等一会儿再挪走。异步结束时内核把零件收回。
	const later = async (parts) => {
		await new Promise((done) => setTimeout(done, 0));
		document.body.append(parts.input, parts.send);
	};
	plugins.define({
		id: "qa-helper",
		name: "异步辅助",
		apply(ctx) {
			ctx.composer.layout({ render: (parts) => later(parts) });
		},
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-helper").error, /须同步完成/);
	await new Promise((done) => setTimeout(done, 10));
	await new Promise((done) => setTimeout(done, 0));
	assert.equal(called, 0);
	assert.ok(composer.contains(byId("prompt")));
	assert.deepEqual(order(), before.composer);
	assert.equal(window.document, document);
});

test("零件替换：发送键与输入区由插件实现，外层与 #prompt 由内核保留；按键、组字、失焦与光标交给 Flower，Flower 改的文字通知插件；切会话后旧接口作废；与编排共存，注销复原", async () => {
	const { window, document, plugins } = workbenchPage({ scripts: ["ui/agent.js"] });
	const byId = (id) => document.getElementById(id);
	const prompt = byId("prompt");
	const send = byId("send");
	const field = document.querySelector(".composer-field");
	const { agentUI } = window;
	const tick = () => new Promise((resolve) => setImmediate(resolve));
	// linkedom 的 textarea 没有选区：给一个够用的替身。与真实输入框一样，写入文字后光标移到末尾。
	let selection = [0, 0];
	Object.defineProperties(prompt, {
		selectionStart: { configurable: true, get: () => selection[0] },
		selectionEnd: { configurable: true, get: () => selection[1] },
	});
	let owner = Object.getPrototypeOf(prompt);
	while (!Object.getOwnPropertyDescriptor(owner, "value")) owner = Object.getPrototypeOf(owner);
	const native = Object.getOwnPropertyDescriptor(owner, "value");
	Object.defineProperty(owner, "value", {
		configurable: true,
		get: native.get,
		set(next) {
			native.set.call(this, next);
			if (this === prompt) selection = [String(next).length, String(next).length];
		},
	});
	prompt.setSelectionRange = (start, end) => {
		selection = [start, end];
	};
	Object.defineProperty(prompt, "maxLength", { value: 16000 });
	// Flower 自己的按键处理：回车有字时点发送键，空输入时 ↑ 召回上一条。
	let sent = 0;
	send.addEventListener("click", () => sent++);
	agentUI.bindComposer(prompt, send, () => ["上一问"]);
	const heard = [];
	for (const type of ["input", "flower-caret", "compositionstart", "compositionend", "blur"])
		prompt.addEventListener(type, () => heard.push(type));
	const builtIn = [...field.children];

	// 发送键：插件内容挂进按钮里，按钮的状态属性变化时合并成一次 update。
	const sendStates = [];
	plugins.define({
		id: "qa-send",
		name: "发送键",
		apply(ctx) {
			ctx.composer.replace({
				part: "send",
				mount(el) {
					el.append(ctx.components.element("span", "qa-send-label", "发"));
					return { update: (state) => sendStates.push(state) };
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-send").error, undefined);
	assert.equal(send.dataset.partReplaced, "send");
	assert.equal(send.querySelector(".part-replacement").dataset.partReplacement, "send");
	assert.ok(send.querySelector(".qa-send-label"));
	assert.equal(sendStates.length, 1);
	assert.equal(sendStates[0].state, "send");
	agentUI.paintSend(send, "stop", "停止任务");
	send.disabled = true;
	await tick();
	assert.equal(sendStates.length, 2, "同一轮里的几处变化合并成一次");
	assert.deepEqual(plain(sendStates[1]), { state: "stop", label: "停止任务", disabled: true });
	send.disabled = false;

	// 输入区：插件编辑器经接口写文字、转交按键；#prompt 看不见但仍是文字来源，退出 Tab 顺序。
	let api;
	let mounts = 0;
	let disposed = 0;
	let focused = 0;
	const updates = [];
	plugins.define({
		id: "qa-editor",
		name: "编辑器",
		apply(ctx) {
			ctx.composer.replace({
				part: "input",
				mount(el, given) {
					mounts++;
					api = given;
					const editor = ctx.components.element("div", "qa-editor");
					editor.tabIndex = 0;
					el.append(editor);
					return {
						update: (state) => updates.push(plain(state)),
						focus: () => focused++,
						dispose: () => disposed++,
					};
				},
			});
		},
	});
	const holder = () => field.querySelector(".part-replacement");
	const editor = () => field.querySelector(".qa-editor");
	assert.equal(field.dataset.partReplaced, "input");
	assert.equal(prompt.getAttribute("tabindex"), "-1");
	assert.ok(field.contains(prompt), "#prompt 仍在输入区里");
	assert.deepEqual(updates, [
		{ text: "", caret: 0, placeholder: "描述你想完成的工作…", disabled: false, maxLength: 16000 },
	]);

	assert.equal(api.sync("你好", 2), true);
	assert.equal(prompt.value, "你好");
	assert.deepEqual(heard.splice(0), ["input"]);
	await tick();
	assert.equal(updates.length, 1, "插件自己写入的文字不再通知回去");
	assert.equal(api.text(), "你好");
	// 回车交给 Flower 发送；Shift+回车与组字中的回车不处理，插件自己换行或确认候选字。
	assert.equal(api.key({ key: "Enter", code: "Enter" }), true);
	assert.equal(sent, 1);
	assert.equal(api.key({ key: "Enter", shiftKey: true }), false);
	assert.equal(api.key({ key: "Enter", isComposing: true }), false);
	assert.equal(api.key({ key: "Enter", keyCode: 229 }), false);
	assert.equal(sent, 1);
	// Flower 改了文字（发送后清空、召回）：合并后通知插件，带光标。清空回到挂载时的空文字也要通知：
	// 插件编辑器里还是刚写的「你好」，漏掉的话会留着旧字。
	const beforeClear = updates.length;
	prompt.value = "";
	await tick();
	assert.equal(updates.length, beforeClear + 1);
	assert.equal(updates.at(-1).text, "");
	assert.equal(api.key({ key: "ArrowUp" }), true);
	assert.equal(prompt.value, "上一问");
	await tick();
	assert.deepEqual(updates.at(-1), {
		text: "上一问",
		caret: 3,
		placeholder: "描述你想完成的工作…",
		disabled: false,
		maxLength: 16000,
	});
	// 组字由内核转到 #prompt：组字期间的回车 Flower 不发送。
	heard.length = 0;
	editor().dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
	assert.equal(api.key({ key: "Enter" }), false);
	editor().dispatchEvent(new window.Event("compositionend", { bubbles: true }));
	assert.deepEqual(heard.splice(0), ["compositionstart", "compositionend"]);
	// 焦点离开整个编辑器时 #prompt 收到 blur（补全列表关上）；只移光标时发 flower-caret、不发 input。
	const away = new window.Event("focusout", { bubbles: true });
	Object.defineProperty(away, "relatedTarget", { value: document.body });
	editor().dispatchEvent(away);
	assert.equal(api.sync("上一问", 1), true);
	assert.deepEqual(heard.splice(0), ["blur", "flower-caret"]);
	// Flower 聚焦输入框时转给插件；提示文字变化时通知。
	prompt.dispatchEvent(new window.Event("focus"));
	assert.equal(focused, 1);
	prompt.setAttribute("placeholder", "继续说");
	await tick();
	assert.equal(updates.at(-1).placeholder, "继续说");

	// 切换会话：重新挂载，旧接口作废，迟到的写入不落进新会话的输入框。
	const old = api;
	prompt.value = "另一个会话的草稿";
	window.flowerComposer.rebind();
	assert.equal(disposed, 1);
	assert.equal(mounts, 2);
	assert.notEqual(api, old);
	assert.equal(updates.at(-1).text, "另一个会话的草稿");
	assert.equal(old.sync("迟到的字"), false);
	assert.equal(old.text(), false, "旧接口读不到另一个会话的草稿");
	assert.equal(old.key({ key: "Enter" }), false);
	assert.equal(prompt.value, "另一个会话的草稿");

	// 与输入框编排共存：编排挪动输入区、启停编排后，编辑器都还在输入区里。
	plugins.define({
		id: "qa-arrange",
		name: "编排",
		apply(ctx) {
			ctx.composer.layout({
				render(parts) {
					const box = ctx.components.element("div", "qa-box");
					box.append(parts.send, parts.input);
					return box;
				},
			});
		},
	});
	assert.ok(document.querySelector(".qa-box").contains(editor()));
	assert.ok(send.querySelector(".qa-send-label"));
	assert.equal(await plugins.setEnabled("qa-arrange", false), true);
	assert.ok(editor() && field.contains(holder()));
	assert.equal(mounts, 2, "编排变化不重新挂载");

	// 出错：新登记的挂载失败按插件加载失败处理，露出前一层；参数不对时登记即报错。
	plugins.define({
		id: "qa-bad-editor",
		name: "坏编辑器",
		apply(ctx) {
			ctx.composer.replace({
				part: "input",
				mount() {
					throw new Error("挂不上");
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-bad-editor").error, "挂不上");
	assert.ok(editor());
	for (const [item, message] of [
		[{ part: "model", mount() {} }, /没有可替换的输入框零件/],
		[{ part: "send" }, /要提供 mount/],
		[{ part: "send", async mount() {} }, /须同步完成/],
	]) {
		const id = `qa-wrong-${Math.random().toString(36).slice(2, 8)}`;
		plugins.define({ id, name: "参数", apply: (ctx) => ctx.composer.replace(item) });
		assert.match(plugins.list().find((entry) => entry.id === id).error, message);
	}
	// 更新时出错：这一层作废，露出下面的编辑器并拿到当前文字。
	let flakyCalls = 0;
	plugins.define({
		id: "qa-flaky",
		name: "更新出错",
		apply(ctx) {
			ctx.composer.replace({
				part: "input",
				mount: (el) => {
					el.append(ctx.components.element("span", "qa-flaky"));
					return {
						update() {
							if (++flakyCalls > 1) throw new Error("更新坏了");
						},
					};
				},
			});
		},
	});
	assert.ok(field.querySelector(".qa-flaky") && !editor());
	prompt.value = "触发更新";
	await tick();
	assert.ok(!field.querySelector(".qa-flaky") && editor());
	assert.equal(updates.at(-1).text, "触发更新");

	// 全部停用：内置输入区与发送键原样，#prompt 回到 Tab 顺序。
	for (const id of ["qa-flaky", "qa-editor", "qa-send"]) assert.equal(await plugins.setEnabled(id, false), true);
	assert.deepEqual([...field.children], builtIn);
	assert.equal(field.dataset.partReplaced, undefined);
	assert.equal(prompt.hasAttribute("tabindex"), false);
	assert.equal(send.dataset.partReplaced, undefined);
	assert.equal(send.querySelector(".part-replacement"), null);
	assert.ok(send.querySelector("svg"));
});

test("视图替换：首页建议由内置插件提供（4 条、换一批、点击追加、没有模型时显示连接卡片、不再显示可撤销）；插件可替换首页与标识区，出错的一层露出下一层", async () => {
	const appended = [];
	const opened = [];
	const toasts = [];
	const { window, document, plugins } = workbenchPage({
		actions: { appendPrompt: (text) => appended.push(text) > 0, openSettings: (id) => opened.push(id) },
		components: { toast: (text, options) => toasts.push([text, options]) },
	});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	const home = document.getElementById("home-suggestions");
	const cards = () => [...home.querySelectorAll('[data-part="home-suggestion"]')].map((card) => card.textContent);
	const tool = (label) => [...home.querySelectorAll(".home-tools .button")].find((node) => node.textContent === label);
	assert.equal(cards().length, 4);
	home.querySelector('[data-part="home-suggestion"]').click();
	assert.equal(appended.length, 1);
	assert.match(appended[0], /^请.+。$/);
	// 换一批：建议池有 20 条，新的一批与刚显示的不重复。
	const first = cards();
	tool("换一批").click();
	const second = cards();
	assert.equal(second.length, 4);
	assert.equal(second.filter((text) => first.includes(text)).length, 0);
	// 没有可用模型：上方显示连接卡片，按钮去模型设置；这一批建议不变。
	assert.ok(!home.querySelector(".home-connect"));
	window.flowerViews.refresh("home", { connected: false });
	home.querySelector(".home-connect .button").click();
	assert.deepEqual(opened, ["models"]);
	assert.deepEqual(cards(), second);

	plugins.define({
		id: "qa-views",
		name: "视图",
		apply(ctx) {
			const { element } = ctx.components;
			ctx.views.replace({
				view: "home",
				render: ({ connected }) => element("p", "qa-home", connected ? "已连接" : "未连接"),
			});
			ctx.views.replace({ view: "empty", render: ({ partner }) => element("p", "qa-empty", partner?.name ?? "没有伙伴") });
			ctx.views.replace({
				view: "empty",
				render() {
					throw new Error("坏了");
				},
			});
		},
	});
	assert.equal(home.querySelector(".qa-home").textContent, "未连接");
	assert.equal(cards().length, 0);
	const empty = document.getElementById("empty");
	assert.equal(empty.dataset.viewReplaced, "true");
	// 外层元素与内置内容留在原处（只是不显示），旧模块仍能按 ID 写入。
	assert.ok(document.getElementById("home-wordmark"));
	assert.equal(empty.querySelector(".qa-empty").textContent, "没有伙伴");
	window.flowerViews.refresh("empty", { partner: { name: "小助手" }, title: "" });
	assert.equal(empty.querySelector(".qa-empty").textContent, "小助手");
	plugins.define({
		id: "qa-login",
		name: "登录页",
		apply(ctx) {
			ctx.views.replace({ view: "nope", render: () => ctx.components.element("p") });
		},
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-login").error, /没有可替换的视图「nope」/);
	assert.equal(await plugins.setEnabled("qa-views", false), true);
	assert.equal(empty.dataset.viewReplaced, undefined);
	assert.ok(!empty.querySelector(".view-replacement"));
	assert.deepEqual(cards(), second);

	// 不再显示：停用首页建议插件，提示里可以撤销。
	tool("不再显示").click();
	await settle();
	assert.equal(cards().length, 0);
	assert.equal(toasts.at(-1)[0], "已隐藏首页建议，可在「设置 › 插件」重新打开。");
	toasts.at(-1)[1].action.run();
	await settle();
	assert.equal(cards().length, 4);
});

test("视图替换：会话行内容与消息头署名逐项替换；行本身、点击选中与读屏名字由内核保留，登记变化通知重画，注销后恢复内置", async () => {
	const { window, document } = parseHTML(read("index.html"));
	const store = new Map();
	window.localStorage = {
		getItem: (key) => store.get(key) ?? null,
		setItem: (key, value) => store.set(key, String(value)),
		removeItem: (key) => store.delete(key),
	};
	window.flowerTheme = { register: () => () => {} };
	// 正文渲染与署名无关，换成只写文字的替身；其余用真实模块。
	window.flowerMarkdown = {
		view: (root) => ({ update: (text) => (root.textContent = text), redraw() {}, flush() {} }),
	};
	const scope = { window, document, console, setInterval: () => 0, clearInterval() {}, Event: window.Event };
	for (const path of [
		"ui/kernel/brand.js",
		"ui/foundation.js",
		"ui/attachments.js",
		"ui/usage-format.js",
		"ui/kernel/plugins.js",
		"ui/kernel/views.js",
		"ui/agent.js",
	])
		runInNewContext(read(path), scope);
	const { flowerPlugins: plugins, flowerViews: views, agentUI, flowerUI } = window;
	plugins.activate({ ...core, components: { element: flowerUI.element } });
	const selected = [];
	const root = document.getElementById("sessions");
	const render = agentUI.sessionList(
		root,
		(id) => selected.push(id),
		() => {},
		() => {},
	);
	const items = [{ id: "s1", title: "季度报表", indicator: "running", at: Date.now() - 60_000 }];
	const show = () => render(items, { active: "s1", grouped: false });
	let redraws = 0;
	views.watch("session-row", () => {
		redraws++;
		show();
	});
	show();
	const row = () => root.querySelector('[data-part="session-row"]');
	assert.equal(row().dataset.viewReplaced, undefined);

	const seen = [];
	plugins.define({
		id: "qa-rows",
		name: "会话行",
		apply(ctx) {
			const { element } = ctx.components;
			ctx.views.replace({
				view: "session-row",
				render(data) {
					seen.push(data);
					return element("span", "qa-row", `${data.title}·${data.indicator}`);
				},
			});
			ctx.views.replace({
				view: "message-header",
				render: ({ author }) => element("strong", "qa-author", author ? author.name : "助手"),
			});
		},
	});
	assert.equal(redraws, 1);
	assert.equal(row().querySelector(".qa-row").textContent, "季度报表·running");
	assert.equal(row().dataset.viewReplaced, "true");
	assert.ok(row().querySelector('[data-part="session-title"]'), "内置元素仍在，只是不显示");
	assert.match(row().getAttribute("aria-label"), /^季度报表/);
	assert.deepEqual(Object.keys(seen.at(-1)).sort(), [
		"active",
		"archived",
		"at",
		"id",
		"indicator",
		"muted",
		"partner",
		"pinned",
		"title",
	]);
	row().click();
	assert.deepEqual(selected, ["s1"]);
	// 数据不变不重画，变了才重画。
	const count = seen.length;
	show();
	assert.equal(seen.length, count);
	items[0].title = "年度报表";
	show();
	assert.equal(row().querySelector(".qa-row").textContent, "年度报表·running");

	// 消息头署名：真实的消息视图；主会话与另一个时间线（如侧边追问）都跟着替换，伙伴改名后署名与插件拿到的资料都是新的。
	// linkedom 不排版：在页面里即视为有排版（时间线据此判断会话区是否被藏起）。
	window.HTMLElement.prototype.getClientRects = function () {
		return this.isConnected ? [{}] : [];
	};
	let partner = { id: "p1", name: "小助手", avatar: { emoji: "🌼" } };
	window.flowerPartnerAvatar = { node: (item) => flowerUI.element("span", "partner-avatar", item.avatar.emoji) };
	const record = { requestId: "r1", input: "你好", text: "收到", status: "succeeded", steps: [] };
	const main = agentUI.thread(
		document.getElementById("timeline"),
		document.getElementById("thread-scroll"),
		{ author: () => partner },
		document.getElementById("back-to-bottom"),
	);
	const sideRoot = flowerUI.element("div");
	document.body.append(sideRoot);
	const side = agentUI.thread(sideRoot, flowerUI.element("div"), { author: () => null }, flowerUI.element("button"));
	main.update([record]);
	side.update([{ ...record, requestId: "r2" }]);
	const mainSignature = () => document.querySelector("#timeline .message-author");
	assert.equal(mainSignature().querySelector(".qa-author").textContent, "小助手");
	assert.equal(sideRoot.querySelector(".message-author .qa-author").textContent, "助手");
	partner = { ...partner, name: "大助手" };
	main.update([record]);
	assert.equal(mainSignature().querySelector(".qa-author").textContent, "大助手");

	assert.equal(await plugins.setEnabled("qa-rows", false), true);
	assert.equal(row().dataset.viewReplaced, undefined);
	assert.ok(!row().querySelector(".qa-row"));
	// 没再更新的时间线也由登记变化直接重画，露出的是最新的内置署名。
	assert.equal(mainSignature().dataset.viewReplaced, undefined);
	assert.equal(mainSignature().querySelector("h2").textContent, "大助手");
	assert.ok(!sideRoot.querySelector(".message-author .qa-author"));
	assert.equal(sideRoot.querySelector(".message-author h2").textContent, "Flower");
});

/**
 * 真实的消息视图与插件内核（回复扩展、消息编排的单测共用）。
 * @param {string[]} [extra] 另外载入的工作台脚本
 * @param {{prepare?: (window: object, scope: object) => void, kernel?: object}} [options] 载入脚本前准备页面（如 preload 桥）；激活时另给的内核能力
 * @returns {{window: object, document: object, warnings: string[], plugins: object, agentUI: object, flowerUI: object, settled: () => Promise<void>}} 页面、告警与内核
 */
function messagePage(extra = [], { prepare, kernel: given = {} } = {}) {
	const { window, document } = parseHTML(read("index.html"));
	const store = new Map();
	window.localStorage = {
		getItem: (key) => store.get(key) ?? null,
		setItem: (key, value) => store.set(key, String(value)),
		removeItem: (key) => store.delete(key),
	};
	window.flowerTheme = { register: () => () => {} };
	// 真实的正文渲染（插件代码块经它渲染）；给一个空的 KaTeX，免得补载缺失的库。
	Object.assign(window, { marked, hljs, flowerMarkdownSyntax, katex: { render() {} } });
	const warnings = [];
	const scope = {
		window,
		document,
		URL,
		queueMicrotask,
		console: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
		setInterval: () => 0,
		clearInterval() {},
		Event: window.Event,
	};
	prepare?.(window, scope);
	for (const path of [
		"ui/kernel/brand.js",
		"ui/foundation.js",
		"ui/attachments.js",
		"ui/usage-format.js",
		"ui/markdown.js",
		"ui/kernel/plugins.js",
		"ui/kernel/views.js",
		"ui/kernel/parts.js",
		"ui/kernel/messages.js",
		"ui/agent.js",
		...extra,
	])
		runInNewContext(read(path), scope);
	const { flowerPlugins: plugins, agentUI, flowerUI } = window;
	plugins.activate({ ...core, ...given, components: { element: flowerUI.element, ...given.components } });
	window.HTMLElement.prototype.getClientRects = function () {
		return this.isConnected ? [{}] : [];
	};
	const settled = () => new Promise((resolve) => setImmediate(resolve));
	return { window, document, warnings, plugins, agentUI, flowerUI, settled };
}

test("回复扩展：插件按钮只加在主会话回复的操作条里、排在内置按钮之前，按状态与 when 显示，点击拿到最新回复；代码块按语言交给插件；停用即撤下", async () => {
	const { window, document, warnings, plugins, agentUI, flowerUI, settled } = messagePage();
	let record = { requestId: "r1", input: "画图", text: "看图：\n\n```QA-Chart\n1,2\n```", status: "running", steps: [] };
	const main = agentUI.thread(
		document.getElementById("timeline"),
		document.getElementById("thread-scroll"),
		{ extensions: { session: () => "s1" } },
		document.getElementById("back-to-bottom"),
	);
	const sideRoot = flowerUI.element("div");
	document.body.append(sideRoot);
	const side = agentUI.thread(sideRoot, flowerUI.element("div"), {}, flowerUI.element("button"));
	const show = () => {
		main.update([record]);
		side.update([{ ...record, requestId: "r2" }]);
	};
	show();
	const head = () => document.querySelector("#timeline .assistant-head");
	const shown = () => [...head().querySelectorAll('[data-part="message-action"]')].map((node) => node.dataset.id);

	const clicks = [];
	const connected = [];
	let judged = 0;
	plugins.define({
		id: "qa-reply",
		name: "回复",
		apply(ctx) {
			ctx.messages.addAction({
				id: "qa-speak",
				title: "朗读",
				icon: "sparkle",
				onClick: (reply, button) => clicks.push({ reply, button: button.dataset.id }),
			});
			ctx.messages.addAction({
				id: "qa-early",
				title: "运行中也在",
				order: -1,
				when: (reply) => {
					judged++;
					return reply.text.startsWith("看图");
				},
				onClick() {},
			});
			ctx.messages.addAction({
				id: "qa-broken",
				title: "判断出错",
				when: () => {
					throw new Error("坏了");
				},
				onClick() {},
			});
			ctx.messages.addBlock({
				lang: "qa-chart",
				render: (code, el, { done }) => {
					connected.push(el.isConnected);
					el.className = "qa-chart";
					el.textContent = `图表 ${code} ${done ? "完成" : "生成中"}`;
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-reply").error, undefined);
	// 登记变化在本轮同步代码跑完后统一通知：没再更新的回复也重画。
	await settled();
	// 运行中：没给 when 的不显示，when 抛错的不显示并告警；插件按钮排在内置按钮（取消任务）之前，带公开标记。
	assert.deepEqual(shown(), ["qa-early"]);
	assert.equal(head().querySelector(".cancel-task").previousElementSibling.dataset.id, "qa-early");
	assert.equal(head().querySelector('[data-id="qa-early"]').getAttribute("aria-label"), "运行中也在");
	assert.match(warnings.join("\n"), /插件「qa-reply」的回复按钮「qa-broken」判断是否显示时出错/);
	const body = () => document.querySelector('#timeline [data-part="message-body"]');
	assert.equal(body().querySelector('[data-part="message-block"] .qa-chart').textContent, "图表 1,2 生成中");
	// 侧边追问（没开启扩展）：没有插件按钮，代码块照常显示。
	assert.ok(!sideRoot.querySelector('[data-part="message-action"]'));
	assert.ok(!sideRoot.querySelector("[data-block]"));
	assert.ok(sideRoot.querySelector(".code-block"));

	// 流式输出的逐帧更新不重新判断 when；状态变了才判断。
	const before = judged;
	record = { ...record, text: `${record.text}\n\n继续` };
	show();
	assert.equal(judged, before);
	record = { ...record, status: "succeeded" };
	show();
	assert.equal(judged, before + 1);
	assert.deepEqual(shown(), ["qa-early", "qa-speak"]);
	assert.equal(body().querySelector(".qa-chart").textContent, "图表 1,2 完成");
	head().querySelector('[data-id="qa-speak"]').click();
	assert.deepEqual(plain(clicks), [
		{
			reply: { surface: "main", sessionId: "s1", turnId: "r1", text: record.text, status: "succeeded" },
			button: "qa-speak",
		},
	]);
	// 历史回复首次显示：时间线先更新再插入，插件拿到容器时它已经在页面里（量得到宽度）；
	// 而且在这次更新返回前（时间线定滚动位置之前）就画好，画出的高度算进贴底。
	const history = { requestId: "r3", input: "旧图", text: "```qa-chart\n3,4\n```", status: "succeeded", steps: [] };
	main.update([record, history]);
	assert.equal(document.querySelector('#timeline [data-request="r3"] .qa-chart').textContent, "图表 3,4 完成");
	assert.ok(connected.length >= 3 && connected.every(Boolean), JSON.stringify(connected));

	// 停用：按钮撤下，代码块变回普通代码块。
	assert.equal(await plugins.setEnabled("qa-reply", false), true);
	await settled();
	assert.deepEqual(shown(), []);
	assert.ok(!body().querySelector("[data-block]"));
	assert.ok(body().querySelector(".code-block"));
	// 同一 id 不能重复登记、代码块语言要合格：登记失败时整个插件回滚。
	plugins.define({
		id: "qa-twice",
		name: "重复",
		apply(ctx) {
			ctx.messages.addBlock({ lang: "ok", render() {} });
			ctx.messages.addAction({ id: "qa-same", title: "一", onClick() {} });
			ctx.messages.addAction({ id: "qa-same", title: "二", onClick() {} });
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-twice").error, "回复按钮「qa-same」已登记");
	assert.equal(window.flowerMessages.scope("main").blocks.find("ok"), undefined, "登记失败时已登记的代码块一并撤下");
	plugins.define({
		id: "qa-lang",
		name: "语言",
		apply: (ctx) => ctx.messages.addBlock({ lang: "坏 语言", render() {} }),
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-lang").error, /代码块语言只能用/);
	await settled();
	assert.deepEqual(shown(), []);
});

test("消息编排：零件放进插件版式且留在提问与回复容器里，流式与插话照常写入、不逐帧重排；没放的零件隐藏但照常更新；后登记的生效、某轮出错回到前一个，注销放回内置结构", async () => {
	const { document, warnings, plugins, agentUI, settled } = messagePage();
	const main = agentUI.thread(
		document.getElementById("timeline"),
		document.getElementById("thread-scroll"),
		{ extensions: { session: () => "s1" } },
		document.getElementById("back-to-bottom"),
	);
	const sideRoot = document.createElement("div");
	document.body.append(sideRoot);
	const side = agentUI.thread(sideRoot, document.createElement("div"), {}, document.createElement("button"));
	let record = { requestId: "r1", input: "第一问", text: "第一段", status: "running", steps: [] };
	let extra = [];
	const show = () => {
		main.update([record, ...extra]);
		side.update([{ ...record, requestId: "r2" }]);
	};
	show();
	const turn = (id) => document.querySelector(`#timeline [data-request="${id}"]`);
	const reply = (id) => turn(id).querySelector('[data-role="assistant"]');
	const prompt = (id) => turn(id).querySelector('[data-role="user"]');
	// 内置结构（按类名，不含插件按钮）：与没开扩展的侧边追问逐层一致。
	const outline = (node, depth = 3) =>
		[...node.children]
			.filter((child) => !child.classList.contains("message-action"))
			.map((child) => (depth && child.children.length ? [child.className, outline(child, depth - 1)] : child.className));
	const builtIn = () => outline(sideRoot.querySelector('[data-request="r2"]'));
	assert.deepEqual(outline(turn("r1")), builtIn());
	assert.deepEqual(
		[...reply("r1").children].map((child) => child.className),
		["assistant-head", "message-steps", "message-content", "message-failure", "message-details", "deliveries"],
		"成组的零件包在不参与排版的容器里，顺序与原来一致",
	);

	const calls = [];
	plugins.define({
		id: "qa-mark",
		name: "回复按钮",
		apply: (ctx) => ctx.messages.addAction({ id: "qa-mark", title: "标记", when: () => true, onClick() {} }),
	});
	plugins.define({
		id: "qa-layout",
		name: "卡片",
		apply(ctx) {
			ctx.messages.layout({
				reply(parts, info) {
					calls.push({
						kind: "reply",
						turnId: info.turnId,
						sessionId: info.sessionId,
						...info.info(),
						connected: parts.content.isConnected,
					});
					const card = document.createElement("div");
					card.className = "qa-card";
					const aside = document.createElement("aside");
					aside.className = "qa-side";
					aside.append(parts.steps);
					const foot = document.createElement("footer");
					foot.className = "qa-foot";
					foot.append(parts.status, parts.actions);
					card.append(parts.content, aside, foot);
					return card;
				},
				prompt(parts) {
					calls.push({ kind: "prompt" });
					const row = document.createElement("div");
					row.className = "qa-ask";
					row.append(parts.select, parts.text);
					return row;
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-layout").error, undefined);
	await settled();
	// 已显示的一轮在登记后统一重排：零件进插件版式，版式在回复容器里；没放的消息头（连同署名、用量）等进隐藏容器。
	const card = reply("r1").querySelector('.message-layout[data-plugin="qa-layout"] > .qa-card');
	assert.ok(card);
	assert.ok(reply("r1").classList.contains("message-arranged"));
	assert.ok(card.querySelector(':scope > [data-part="message-content"] [data-part="message-body"]'));
	assert.ok(card.querySelector('.qa-side > [data-part="message-steps"]'));
	assert.ok(card.querySelector('.qa-foot > [data-part="message-status"] + [data-part="message-buttons"]'));
	const stash = reply("r1").querySelector(":scope > .message-stash");
	assert.equal(stash.hidden, true);
	assert.deepEqual(
		[...stash.children].map((child) => child.className),
		["assistant-head", "message-failure", "message-details", "deliveries"],
	);
	assert.ok(stash.querySelector('[data-part="message-author"]'), "消息头里没单独放的署名随消息头隐藏");
	assert.deepEqual(
		[...prompt("r1").querySelector(".qa-ask").children].map((child) => child.className),
		["tier3-select-message", "user-message-body"],
	);
	assert.deepEqual(
		[...prompt("r1").querySelector(":scope > .message-stash").children].map((child) => child.className),
		["message-tags", "message-file file-chips", "button quiet copy-reply copy-input"],
	);
	// 插件按钮照常在按钮组里、排在内置按钮之前。
	assert.equal(card.querySelector('[data-part="message-buttons"]').firstElementChild.dataset.id, "qa-mark");
	assert.deepEqual(calls[0], { kind: "prompt" });
	assert.deepEqual(calls[1], {
		kind: "reply",
		turnId: "r1",
		sessionId: "s1",
		text: "第一段",
		status: "running",
		input: "第一问",
		connected: true,
	});

	// 流式输出与插话：内核照常原地更新，插话段插在正文组里、进展仍在最后；不逐帧重排。
	const before = calls.length;
	record = { ...record, text: "第一段继续" };
	show();
	record = { ...record, text: "第一段继续第二段", steers: [{ input: "插一句", textOffset: 5 }] };
	show();
	assert.equal(calls.length, before);
	const content = card.querySelector('[data-part="message-content"]');
	assert.deepEqual(
		[...content.children].map((child) => child.className),
		["tier3-share-piece", "steer-row", "step-list", "step-process", "tier3-share-piece", "reply-live"],
	);
	assert.equal(content.querySelectorAll('[data-part="message-body"]')[1].textContent.trim(), "第二段");
	assert.equal(card.querySelector('[data-part="message-status"]').textContent, "运行中");
	// 没放的零件照常更新：失败说明在隐藏容器里写好。
	record = { ...record, status: "failed", failure: "出错了" };
	show();
	assert.equal(stash.querySelector(".message-error").textContent, "出错了");
	assert.equal(turn("r1").dataset.status, "failed", "轮次状态公开在 data-status 上，插件按状态变样式用它");

	// 新的一轮：首次编排在拿到请求记录之后、插入页面之前。
	extra = [{ requestId: "r3", input: "第二问", text: "答", status: "succeeded", steps: [] }];
	show();
	assert.deepEqual(calls.at(-1), {
		kind: "reply",
		turnId: "r3",
		sessionId: "s1",
		text: "答",
		status: "succeeded",
		input: "第二问",
		connected: false,
	});
	assert.ok(reply("r3").querySelector(".qa-card"));

	// 后登记的生效；它在 r3 上出错时 r3 回到前一个编排，塞进零件里的东西撤掉时一并清掉。
	plugins.define({
		id: "qa-second",
		name: "第二种",
		apply(ctx) {
			ctx.messages.layout({
				reply(parts, info) {
					const residue = document.createElement("i");
					residue.className = "qa-residue";
					parts.content.append(residue);
					if (info.turnId === "r3") throw new Error("这轮画不了");
					const box = document.createElement("div");
					box.className = "qa-second";
					box.append(parts.header, parts.content);
					return box;
				},
			});
		},
	});
	await settled();
	assert.ok(reply("r1").querySelector('.message-layout[data-plugin="qa-second"] .qa-second'));
	assert.ok(reply("r3").querySelector('.message-layout[data-plugin="qa-layout"] .qa-card'));
	assert.ok(!reply("r3").querySelector(".qa-residue"));
	assert.match(warnings.join("\n"), /插件「qa-second」的消息编排出错，第 r3 轮的回复不用它/);
	// 它没给提问编排：提问仍用前一个。
	assert.ok(prompt("r1").querySelector(".qa-ask"));
	assert.equal(await plugins.setEnabled("qa-second", false), true);
	await settled();
	assert.ok(reply("r1").querySelector(".qa-card"));
	assert.ok(!document.querySelector("#timeline .qa-residue"));
	// 全部注销：内置结构与没开扩展的一致，插件按钮仍在按钮组最前；侧边追问从未受影响。
	assert.equal(await plugins.setEnabled("qa-layout", false), true);
	await settled();
	side.update([{ ...record, requestId: "r2" }]);
	assert.deepEqual(outline(turn("r1")), builtIn());
	assert.equal(reply("r1").classList.contains("message-arranged"), false);
	assert.equal(reply("r1").querySelector(".message-buttons").firstElementChild.dataset.id, "qa-mark");
	assert.ok(!document.querySelector(".message-layout, .message-stash"));

	// 编排须同步：async 函数登记即失败；同步函数里调了异步代码的，这一编排停用，异步部分结束后零件收回内置版式。
	plugins.define({ id: "qa-async", name: "异步", apply: (ctx) => ctx.messages.layout({ reply: async () => null }) });
	assert.match(plugins.list().find(({ id }) => id === "qa-async").error, /不能是 async 函数/);
	const holder = document.createElement("div");
	const later = async (parts) => {
		await null;
		holder.append(parts.content);
		return holder;
	};
	let tries = 0;
	plugins.define({
		id: "qa-helper",
		name: "异步辅助",
		apply: (ctx) =>
			ctx.messages.layout({
				reply(parts) {
					tries++;
					return later(parts);
				},
			}),
	});
	await settled();
	await settled();
	assert.match(warnings.join("\n"), /消息编排须同步完成，不能返回 Promise/);
	assert.equal(tries, 1, "失效后其他轮次不再调用");
	assert.equal(holder.children.length, 0);
	assert.ok(reply("r1").querySelector(':scope > [data-part="message-content"]'));
	assert.deepEqual(outline(turn("r1")), builtIn());
	assert.ok(!sideRoot.querySelector(".message-layout"));
});

test("正文替换：每段回复正文挂载一次、流式逐帧只 update；内置正文暂停不画、路径核对迟到也不碰；某段出错只这一段回到内置；与编排共存，注销按最新原文补画", async () => {
	const { document, warnings, plugins, agentUI, settled } = messagePage();
	// 路径核对：结果晚到时回调 refresh，借此确认暂停期间的重画不碰替换内容。
	const hydrations = [];
	const main = agentUI.thread(
		document.getElementById("timeline"),
		document.getElementById("thread-scroll"),
		{
			extensions: { session: () => "s1" },
			openLink: (url) => opened.push(url),
			paths: {
				resolve: () => undefined,
				check: () => ({ state: "file" }),
				open() {},
				menu() {},
				hydrate: (_root, refresh) => hydrations.push(refresh),
				openImage() {},
			},
		},
		document.getElementById("back-to-bottom"),
	);
	const opened = [];
	let record = { requestId: "r1", input: "问", text: "第一段 **粗**", status: "running", steps: [] };
	const show = () => main.update([record]);
	show();
	const bodies = () => [...document.querySelectorAll('#timeline [data-part="message-body"]')];
	assert.ok(bodies()[0].querySelector("strong"), "没有替换时是内置 Markdown");

	const mounted = [];
	const updates = [];
	let disposed = 0;
	let api;
	plugins.define({
		id: "qa-body",
		name: "正文",
		apply(ctx) {
			ctx.messages.replace({
				part: "body",
				mount(el, given) {
					api = given;
					const box = ctx.components.element("div", "qa-body");
					el.append(box);
					mounted.push(box);
					return {
						update(state) {
							updates.push(plain(state));
							box.textContent = state.text;
						},
						dispose: () => disposed++,
					};
				},
			});
		},
	});
	await settled();
	const first = bodies()[0];
	assert.equal(first.dataset.partReplaced, "body");
	assert.deepEqual(
		[...first.children].map((node) => node.className),
		["part-replacement"],
		"内置正文清空，只剩替换容器",
	);
	assert.equal(first.querySelector(".qa-body").textContent, "第一段 **粗**");
	assert.deepEqual(updates.at(-1), {
		surface: "main",
		text: "第一段 **粗**",
		done: false,
		status: "running",
		segment: 0,
		sessionId: "s1",
		turnId: "r1",
	});
	// 流式输出：逐帧只 update，不重新挂载；内容没变时不调用。
	const calls = updates.length;
	record = { ...record, text: "第一段 **粗** 继续" };
	show();
	show();
	assert.equal(mounted.length, 1);
	assert.equal(updates.length, calls + 1);
	// 路径核对晚到：内置视图暂停，不往正文里画。
	assert.ok(hydrations.length > 0, "替换前内置正文已发起过路径核对");
	for (const refresh of hydrations) refresh();
	assert.equal(first.querySelector("strong"), null);
	assert.equal(first.querySelector(".qa-body").textContent, "第一段 **粗** 继续");
	// 插话：后面一段各自挂载，segment 递增。
	record = {
		...record,
		text: "第一段 **粗** 继续第二段",
		steers: [{ input: "再说", textOffset: "第一段 **粗** 继续".length }],
	};
	show();
	assert.equal(mounted.length, 2);
	assert.deepEqual(
		updates.filter(({ segment }) => segment === 1).map(({ text }) => text),
		["第二段"],
	);
	// 插件画的链接经 Flower 打开。
	api.openLink("https://example.com/a");
	assert.deepEqual(opened, ["https://example.com/a"]);
	// 完成：done 变为 true，正文仍是插件的。
	record = { ...record, status: "succeeded" };
	show();
	assert.equal(updates.at(-1).done, true);

	// 与编排共存：编排把正文挪进卡片，替换内容随正文一起走。
	plugins.define({
		id: "qa-card",
		name: "卡片",
		apply(ctx) {
			ctx.messages.layout({
				reply(parts) {
					const card = ctx.components.element("div", "qa-card");
					card.append(parts.content);
					return card;
				},
			});
		},
	});
	await settled();
	assert.ok(document.querySelector(".qa-card .qa-body"));
	assert.equal(mounted.length, 2, "编排不重新挂载正文");

	// 某段更新出错：只这一段回到内置正文，另一段照常。
	plugins.define({
		id: "qa-body-flaky",
		name: "出错的正文",
		apply(ctx) {
			ctx.messages.replace({
				part: "body",
				mount(el) {
					el.append(ctx.components.element("span", "qa-flaky"));
					return {
						update(state) {
							if (state.segment === 1 && state.text.includes("更多")) throw new Error("这段坏了");
						},
					};
				},
			});
		},
	});
	await settled();
	assert.equal(document.querySelectorAll("#timeline .qa-flaky").length, 2);
	record = { ...record, text: `${record.text}更多` };
	show();
	assert.ok(bodies()[0].querySelector(".qa-flaky"));
	assert.equal(bodies()[1].querySelector(".qa-flaky"), null);
	assert.ok(bodies()[1].querySelector(".qa-body"), "出错的一层作废后露出下面一层");
	assert.ok(warnings.some((line) => line.includes("这段坏了")));

	// 全部停用：按最新原文补画内置正文，插件的清理都被调用。
	for (const id of ["qa-body-flaky", "qa-card", "qa-body"]) assert.equal(await plugins.setEnabled(id, false), true);
	await settled();
	assert.equal(document.querySelector("#timeline .part-replacement"), null);
	assert.equal(bodies()[0].dataset.partReplaced, undefined);
	assert.ok(bodies()[0].querySelector("strong"));
	assert.match(bodies()[1].textContent, /第二段更多/);
	assert.ok(disposed >= 2);

	// 参数不对：登记即报错，按插件加载失败回滚。
	for (const [item, message] of [
		[{ part: "status", mount() {} }, /没有可替换的消息零件/],
		[{ part: "body" }, /要提供 mount/],
	]) {
		const id = `qa-body-wrong-${Math.random().toString(36).slice(2, 8)}`;
		plugins.define({ id, name: "参数", apply: (ctx) => ctx.messages.replace(item) });
		assert.match(plugins.list().find((entry) => entry.id === id).error, message);
	}
});

test("群聊与侧边追问：登记按 surfaces 作用（缺省只在主会话）；群聊成员发言有自己的零件，按钮、代码块、编排与正文替换都拿到群与成员；只作用于群聊的登记不让主会话重画", async () => {
	const { window, document, warnings, plugins, agentUI, settled } = messagePage(["ui/group-chat.js"]);
	window.flowerPartnerAvatar = { node: () => document.createElement("span") };
	window.flowerDrafts = { get: () => "", flush() {}, schedule() {}, save() {}, clear() {} };
	// 主会话与侧边追问（与 side-chat.js 同样带 surface: "side"）。
	const main = agentUI.thread(
		document.getElementById("timeline"),
		document.getElementById("thread-scroll"),
		{ extensions: { session: () => "s1" } },
		document.getElementById("back-to-bottom"),
	);
	const sideRoot = document.createElement("div");
	document.body.append(sideRoot);
	const side = agentUI.thread(
		sideRoot,
		document.createElement("div"),
		{ extensions: { session: () => "s1", surface: "side" } },
		document.createElement("button"),
	);
	const chart = "```qa-chart\n1,2\n```";
	main.update([{ requestId: "r1", input: "画图", text: chart, status: "succeeded", steps: [] }]);
	side.update([{ requestId: "r2", input: "追问", text: chart, status: "succeeded", steps: [] }]);

	// 群聊：真实的群聊面板，成员发言在说（带插件代码块），用户发言带分工标记。
	let history = [
		{ id: "u1", kind: "user", text: "@甲 画个图", division: "request" },
		{
			id: "m1",
			kind: "member",
			requestId: "q1",
			partner: "pa",
			name: "甲",
			status: "running",
			text: "",
			record: { requestId: "q1", text: `看图\n\n${chart}`, status: "running", steps: [] },
		},
	];
	const groupChat = window.createGroupChat(
		{ groupHistory: async () => history, copyText: async () => {}, openReplyLink: async () => {} },
		{ apply() {}, toast() {}, errorText: () => "", settings() {} },
	);
	let revision = 1;
	const sync = async () => {
		groupChat.sync({
			groups: [{ id: "g1", lanes: ["lane-a"] }],
			group: { id: "g1", name: "群", revision: revision++, members: [{ id: "pa", name: "甲", lane: "lane-a" }] },
		});
		await settled();
		await settled();
	};
	await sync();
	const member = () => document.querySelector('#group-timeline [data-request="m1"]');
	const user = () => document.querySelector('#group-timeline [data-request="u1"]');
	assert.ok(member().querySelector(".message-buttons .copy-reply"), "复制按钮在按钮组里");

	// 只在主会话（缺省）的登记：群聊与侧边追问不受影响。主会话编排计数，用来确认只作用于群聊的登记不让它重排。
	let mainLayouts = 0;
	plugins.define({
		id: "qa-main",
		name: "主会话",
		apply(ctx) {
			ctx.messages.addAction({ id: "qa-main-action", title: "主会话按钮", when: () => true, onClick() {} });
			ctx.messages.layout({
				reply(parts) {
					mainLayouts++;
					const box = ctx.components.element("div", "qa-main-box");
					box.append(parts.header, parts.content);
					return box;
				},
			});
		},
	});
	await settled();
	assert.ok(document.querySelector("#timeline .qa-main-box"));
	assert.equal(sideRoot.querySelector(".qa-main-box"), null);
	assert.equal(document.querySelector('#group-timeline [data-id="qa-main-action"]'), null);
	assert.equal(sideRoot.querySelector('[data-id="qa-main-action"]'), null);
	const layoutsBefore = mainLayouts;

	// 侧边追问与群聊的登记。
	const clicks = [];
	const charts = [];
	const groupLayouts = [];
	const bodies = [];
	plugins.define({
		id: "qa-places",
		name: "多处",
		apply(ctx) {
			ctx.messages.addAction({
				id: "qa-group-action",
				title: "群聊按钮",
				surfaces: ["group", "side"],
				when: (reply) => reply.surface === "side" || reply.member?.name === "甲",
				onClick: (reply) => clicks.push(plain(reply)),
			});
			ctx.messages.addBlock({
				lang: "qa-chart",
				surfaces: ["side", "group"],
				render(code, el, { done }) {
					charts.push({ code, done, connected: el.isConnected });
					el.textContent = `图表 ${done ? "完成" : "生成中"}`;
					el.className = "qa-chart";
				},
			});
			ctx.messages.layout({
				surfaces: ["group"],
				member(parts, turn) {
					groupLayouts.push({ kind: "member", parts: Object.keys(parts), turn: plain({ ...turn, info: turn.info() }) });
					const card = ctx.components.element("div", "qa-member-card");
					card.append(parts.name, parts.body, parts.actions);
					return card;
				},
				prompt(parts, turn) {
					groupLayouts.push({
						kind: "prompt",
						parts: Object.keys(parts),
						text: turn.info().text,
						turnId: turn.turnId,
						tags: parts.tags.textContent,
						bubble: parts.text.textContent,
					});
					const row = ctx.components.element("div", "qa-user-row");
					row.append(parts.text);
					return row;
				},
			});
			ctx.messages.replace({
				part: "body",
				surfaces: ["group"],
				mount(el) {
					const box = ctx.components.element("p", "qa-member-body");
					el.append(box);
					return {
						update(state) {
							bodies.push(plain(state));
							box.textContent = state.text;
						},
					};
				},
			});
		},
	});
	await settled();
	assert.equal(mainLayouts, layoutsBefore, "只作用于群聊与侧边追问的登记不让主会话重排");
	assert.equal(document.querySelector("#timeline .qa-chart"), null, "主会话没声明，仍是普通代码块");
	assert.ok(sideRoot.querySelector(".qa-chart"), "侧边追问按语言画代码块");
	assert.ok(sideRoot.querySelector('[data-id="qa-group-action"]'));
	assert.equal(document.querySelector('#timeline [data-id="qa-group-action"]'), null);
	// 群聊成员发言：零件、编排、按钮在复制之前、正文替换拿到群与成员。
	assert.deepEqual(
		groupLayouts.find(({ kind }) => kind === "member"),
		{
			kind: "member",
			parts: ["header", "avatar", "name", "handoff", "status", "actions", "steps", "body", "files", "failure"],
			turn: {
				surface: "group",
				groupId: "g1",
				turnId: "m1",
				info: { text: `看图\n\n${chart}`, status: "running", member: { id: "pa", name: "甲" } },
			},
		},
	);
	assert.deepEqual(
		groupLayouts.find(({ kind }) => kind === "prompt"),
		{
			kind: "prompt",
			parts: ["tags", "text"],
			text: "@甲 画个图",
			turnId: "u1",
			tags: "安排分工",
			bubble: "@甲 画个图",
		},
	);
	assert.ok(user().querySelector(".qa-user-row .user-message"));
	const card = member().querySelector(".qa-member-card");
	assert.ok(card.querySelector(".qa-member-body"));
	assert.deepEqual(
		[...card.querySelector(".message-buttons").children].map(
			(node) => node.dataset.id ?? node.className.split(" ").at(-1),
		),
		["qa-group-action", "copy-reply"],
	);
	assert.deepEqual(bodies.at(-1), {
		surface: "group",
		groupId: "g1",
		turnId: "m1",
		text: `看图\n\n${chart}`,
		status: "running",
		member: { id: "pa", name: "甲" },
		done: false,
		segment: 0,
	});
	card.querySelector('[data-id="qa-group-action"]').click();
	assert.equal(clicks.at(-1).surface, "group");
	assert.deepEqual(clicks.at(-1).member, { id: "pa", name: "甲" });
	// 插件已启用时新出现的用户发言：首次编排就拿到分工标记与正文。
	history = [...history, { id: "u2", kind: "user", text: "补充一句", division: "note" }];
	await sync();
	assert.deepEqual(
		groupLayouts.filter(({ turnId }) => turnId === "u2").map(({ tags, bubble }) => ({ tags, bubble })),
		[{ tags: "补充", bubble: "补充一句" }],
	);

	// 停用正文替换后，群聊的代码块按完成状态画：说着时是「生成中」，说完再画最终结果；历史发言插入页面后补画。
	plugins.define({
		id: "qa-blocks-only",
		name: "只有代码块",
		apply(ctx) {
			ctx.messages.addBlock({
				lang: "qa-group",
				surfaces: ["group"],
				render(code, el, { done }) {
					charts.push({ code, done, connected: el.isConnected });
					el.className = "qa-group-chart";
				},
			});
		},
	});
	assert.equal(await plugins.setEnabled("qa-places", false), true);
	await settled();
	// 新的一条发言正在说（群聊重读时，进行中的发言以本地记录为准，所以换一条新的）。
	const speaking = {
		id: "m3",
		kind: "member",
		requestId: "q3",
		partner: "pa",
		name: "甲",
		status: "running",
		text: "",
		record: { requestId: "q3", text: "```qa-group\n9\n```", status: "running", steps: [] },
	};
	history = [...history, speaking];
	await sync();
	assert.deepEqual(charts.filter(({ code }) => code === "9").at(-1), { code: "9", done: false, connected: true });
	history = [
		...history.slice(0, 2),
		{ ...speaking, status: "spoke", text: "```qa-group\n9\n```" },
		{
			id: "m2",
			kind: "member",
			requestId: "q2",
			partner: "pa",
			name: "甲",
			status: "spoke",
			text: "```qa-group\n10\n```",
		},
	];
	await sync();
	assert.deepEqual(charts.filter(({ code }) => code === "9").at(-1), { code: "9", done: true, connected: true });
	assert.deepEqual(
		charts.filter(({ code }) => code === "10"),
		[{ code: "10", done: true, connected: true }],
	);
	// 停用后群聊回到内置版式。
	assert.equal(member().querySelector(".qa-member-card"), null);
	assert.equal(member().querySelector(".message-layout"), null);

	// 编排群聊成员发言却没写 group：登记即报错。
	plugins.define({
		id: "qa-member-wrong",
		name: "没写群聊",
		apply: (ctx) => ctx.messages.layout({ member: () => document.createElement("div") }),
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-member-wrong").error, /surfaces 里写 "group"/);
	plugins.define({
		id: "qa-surface-wrong",
		name: "地方不对",
		apply: (ctx) => ctx.messages.addBlock({ lang: "x", surfaces: ["export"], render() {} }),
	});
	assert.match(plugins.list().find(({ id }) => id === "qa-surface-wrong").error, /surfaces 要是/);
	assert.deepEqual(
		warnings.filter((line) => /出错/.test(line)),
		[],
	);
});

test("群聊点名与空群：读完没有记录时显示成员与用法；点头像在光标处补空格插入点名，主进程认得；退群的伙伴点不了；@ 列表带头像", async () => {
	const { window, document, settled } = messagePage(["ui/group-chat.js"]);
	window.flowerPartnerAvatar = {
		node: ({ id }) => {
			const node = document.createElement("i");
			node.dataset.avatar = id;
			return node;
		},
	};
	window.flowerDrafts = { get: () => "", flush() {}, schedule() {}, save() {}, clear() {} };
	const prompt = document.getElementById("group-prompt");
	const intro = document.getElementById("group-intro");
	const popup = document.getElementById("group-mention-menu");
	// linkedom 没有弹层与光标接口，按标准行为补上。
	const matches = popup.matches.bind(popup);
	popup.matches = (selector) => (selector === ":popover-open" ? popup.dataset.open === "" : matches(selector));
	popup.showPopover = () => (popup.dataset.open = "");
	popup.hidePopover = () => delete popup.dataset.open;
	let text = "";
	Object.defineProperty(prompt, "value", { get: () => text, set: (value) => (text = value), configurable: true });
	prompt.setRangeText = (insert, start, end) => {
		text = text.slice(0, start) + insert + text.slice(end);
		prompt.selectionStart = prompt.selectionEnd = start + insert.length;
	};
	const caret = (value) => {
		text = value;
		prompt.selectionStart = prompt.selectionEnd = value.length;
	};
	let history = [];
	let answer;
	const groupChat = window.createGroupChat(
		{ groupHistory: () => answer ?? Promise.resolve(history), copyText: async () => {}, openReplyLink: async () => {} },
		{ apply() {}, toast() {}, errorText: () => "", settings() {} },
	);
	const members = [
		{ id: "pa", name: "代码审查", lane: "lane-a" },
		{ id: "pb", name: "测试", lane: "lane-b" },
	];
	let revision = 1;
	const sync = async (group = {}) => {
		groupChat.sync({
			groups: [{ id: "g1", lanes: ["lane-a", "lane-b"] }],
			group: { id: "g1", name: "群", leader: "pb", members, revision: revision++, ...group },
		});
		await settled();
		await settled();
	};
	// 还没读完时不当成空群。
	let release;
	answer = new Promise((resolve) => (release = resolve));
	await sync();
	assert.equal(intro.hidden, true);
	release([]);
	answer = undefined;
	await settled();
	await settled();
	assert.equal(intro.hidden, false);
	assert.deepEqual(
		[...intro.querySelectorAll("button")].map((node) => node.getAttribute("aria-label")),
		["点名 代码审查", "点名 测试"],
	);
	assert.match(intro.textContent, /由测试拆成几步/);

	// 光标前紧挨着字时补一个空格：主进程把紧跟在字母、数字后的 @ 当成邮箱。
	caret("请");
	intro.querySelector("button").click();
	assert.equal(text, "请 @代码审查 ");
	assert.deepEqual(plain(mentionsOf(text, [{ partner: "pa", name: "代码审查" }])).partners, ["pa"]);
	caret("");
	intro.querySelectorAll("button")[1].click();
	assert.equal(text, "@测试 ");

	// 群聊暂不能发言时说明里的头像点不了，恢复后又能点。
	const usable = () => [...intro.querySelectorAll("button")].map((node) => !node.disabled);
	await sync({ blocked: "至少要两位伙伴" });
	assert.deepEqual(usable(), [false, false]);
	await sync();
	assert.deepEqual(usable(), [true, true]);

	// 有发言后收起说明；点发言的头像同样点名，用的是现在的名字。
	history = [
		{ id: "m1", kind: "member", requestId: "q1", partner: "pa", name: "旧名字", status: "spoke", text: "好的" },
		{ id: "m2", kind: "member", requestId: "q2", partner: "gone", name: "已退群", status: "spoke", text: "再见" },
	];
	await sync();
	assert.equal(intro.hidden, true);
	const face = (id) => document.querySelector(`#group-timeline [data-request="${id}"] [data-part="group-avatar"]`);
	caret("");
	face("m1").click();
	assert.equal(text, "@代码审查 ");
	assert.equal(face("m1").getAttribute("aria-label"), "点名 代码审查");
	assert.equal(face("m2").disabled, true);
	assert.equal(face("m2").getAttribute("aria-label"), "已退群");
	// 群聊暂不能发言时都点不了。
	await sync({ blocked: "工作区已移除" });
	assert.equal(face("m1").disabled, true);

	await sync();
	caret("@");
	prompt.dispatchEvent(new window.Event("input", { bubbles: true }));
	assert.deepEqual(
		[...popup.querySelectorAll('[role="option"]')].map((node) => [
			node.textContent,
			node.querySelector("i")?.dataset.avatar ?? "",
		]),
		[
			["代码审查", "pa"],
			["测试", "pb"],
			["所有人", ""],
		],
	);
	// 从列表里选同样补空格，主进程才认得；前面是空白或标点时不多加。
	for (const [typed, filled] of [
		["请@测", "请 @测试 "],
		["请 @测", "请 @测试 "],
		["好，@测", "好，@测试 "],
		["@测", "@测试 "],
	]) {
		caret(typed);
		prompt.dispatchEvent(new window.Event("input", { bubbles: true }));
		popup.querySelector('[role="option"]').click();
		assert.equal(text, filled);
		assert.deepEqual(plain(mentionsOf(text, [{ partner: "pb", name: "测试" }])).partners, ["pb"]);
	}
});

test("分享勾选：消息编排没放勾选框时，它带着勾选进了隐藏容器，不计入导出", async () => {
	const { window, document, plugins, agentUI, settled } = messagePage(["ui/conversation-actions.js"]);
	const main = agentUI.thread(
		document.getElementById("timeline"),
		document.getElementById("thread-scroll"),
		{ extensions: { session: () => "s1" }, revise() {} },
		document.getElementById("back-to-bottom"),
	);
	main.update([{ requestId: "r1", input: "第一问", text: "第一答", status: "succeeded", steps: [] }]);
	const exported = [];
	window.HTMLElement.prototype.hidePopover = () => {};
	window.flowerConversationActions.mount({
		ui: {
			sessionImageContent: async (session, list) => {
				exported.push({ session, list });
				throw new Error("只看交出的勾选");
			},
		},
		getSession: () => "s1",
		showMenu() {},
		menuNavigation() {},
		notify() {},
		restoreDraft() {},
	});
	document.querySelector('[data-share="image"]').click();
	const box = document.querySelector('#timeline [data-role="user"] .tier3-select-message input');
	// linkedom 的 :checked 只认属性。
	box.setAttribute("checked", "");
	box.dispatchEvent(new window.Event("change", { bubbles: true }));
	assert.equal(document.getElementById("conversation-selection-count").textContent, "已选 1 条");
	plugins.define({
		id: "qa-no-select",
		name: "不放勾选框",
		apply: (ctx) =>
			ctx.messages.layout({
				prompt(parts) {
					const ask = document.createElement("div");
					ask.append(parts.text);
					return ask;
				},
			}),
	});
	await settled();
	assert.ok(box.hasAttribute("checked") && box.closest(".message-stash"), "勾选框连同勾选状态进了隐藏容器");
	document.getElementById("conversation-selection-copy").click();
	await settled();
	assert.deepEqual(plain(exported), [{ session: "s1", list: [] }]);
});

test("公共部件：标题区、设置分组与设置行与内置设置页同一结构，名称与提示可传元素", () => {
	const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
	runInNewContext(read("ui/foundation.js"), { window, document });
	const { heading, group, row, button, element } = window.flowerUI;
	const top = heading(
		"你好",
		"一句说明",
		button("恢复默认", () => {}),
	);
	assert.equal(
		top.outerHTML.replace(/ type="button"/, ""),
		'<header class="management-heading"><div><h2>你好</h2><p>一句说明</p></div><div class="management-actions"><button class="button quiet">恢复默认</button></div></header>',
	);
	assert.equal(
		heading("只有标题").outerHTML,
		'<header class="management-heading"><div><h2>只有标题</h2></div></header>',
	);
	const section = group(
		"常规",
		button("全部重置", () => {}),
	);
	const state = element("span", "hello-state", "已开启");
	section.rows.append(
		row(
			"名字",
			state,
			button("改", () => {}),
		),
		row("<b>不是标签</b>"),
	);
	assert.equal(section.node.dataset.part, "settings-group");
	assert.equal(section.node.querySelector(".settings-group-head h3").textContent, "常规");
	const [first, second] = section.rows.children;
	assert.equal(first.dataset.part, "settings-row");
	assert.ok(first.querySelector(".settings-row-hint > .hello-state") === state);
	assert.equal(first.querySelector(".settings-row-control > .button").textContent, "改");
	// 文字一律当纯文本；没给提示时不放提示。
	assert.equal(second.querySelector(".settings-row-name").textContent, "<b>不是标签</b>");
	assert.ok(!second.querySelector(".settings-row-hint"));
});

test("四边区域：按边与顺序放进固定容器并写入厚度，窄窗按扣除左右区域后的宽度判定；先渲染后挂载，注销复原不受插件清理出错影响", async () => {
	const { window, document } = parseHTML(read("index.html"));
	window.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
	window.flowerTheme = { register: () => () => {} };
	const warnings = [];
	const scope = {
		window,
		document,
		Event: window.Event,
		innerWidth: 1200,
		addEventListener: window.addEventListener.bind(window),
		console: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
	};
	for (const path of ["ui/foundation.js", "ui/kernel/plugins.js", "ui/kernel/layout.js"])
		runInNewContext(read(path), scope);
	const { flowerPlugins: plugins, flowerLayout: layout } = window;
	plugins.activate(core);
	const workbench = document.getElementById("workbench");
	const edge = (name) => workbench.querySelector(`.layout-edge[data-edge="${name}"]`);
	const size = (name) => workbench.style.getPropertyValue(`--edge-${name}`);
	let events = 0;
	window.addEventListener("flower-layout", () => events++);
	assert.equal(workbench.hasAttribute("data-narrow"), false);
	assert.equal(edge("left").hidden, true);

	let cleaned = 0;
	plugins.define({
		id: "qa-edges",
		name: "四边",
		apply(ctx) {
			ctx.layout.addRegion({
				id: "qa-rail",
				edge: "left",
				size: 64,
				order: 2,
				render(el) {
					// 渲染时还没挂上页面。
					assert.equal(el.isConnected, false);
					el.append(document.createTextNode("应用栏"));
					return {
						dispose() {
							cleaned++;
							throw new Error("清理出错");
						},
					};
				},
			});
			ctx.layout.addRegion({ id: "qa-dock", edge: "left", size: 100, order: 1, render() {} });
			ctx.layout.addRegion({ id: "qa-notice", edge: "top", size: 32, render: (el) => el.append("公告") });
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-edges").error, undefined);
	assert.deepEqual(
		[...edge("left").children].map((node) => [node.dataset.region, node.dataset.id, node.dataset.edge]),
		[
			["plugin", "qa-dock", "left"],
			["plugin", "qa-rail", "left"],
		],
	);
	assert.equal(edge("left").hidden, false);
	assert.equal(edge("left").lastElementChild.textContent, "应用栏");
	assert.equal(edge("top").firstElementChild.textContent, "公告");
	// 没登记过区域的边不写行内值，用样式里的默认 0。
	assert.deepEqual([size("left"), size("top"), size("right"), size("bottom")], ["164px", "32px", "", ""]);
	assert.deepEqual(plain(layout.edges()), { left: 164, right: 0, top: 32, bottom: 0 });
	assert.ok(events >= 1);
	// 同一边又加又撤一块：已有的区域不被移出再插回（里面的输入框不丢焦点）。
	const moved = [];
	const watcher = new window.MutationObserver((records) => {
		for (const record of records) moved.push(...record.removedNodes);
	});
	watcher.observe(edge("left"), { childList: true });
	const kept = [...edge("left").children];
	plugins.define({
		id: "qa-edges-more",
		name: "再加一块",
		apply: (ctx) => ctx.layout.addRegion({ id: "qa-middle", edge: "left", size: 20, order: 1.5, render() {} }),
	});
	assert.deepEqual(
		[...edge("left").children].map((node) => node.dataset.id),
		["qa-dock", "qa-middle", "qa-rail"],
	);
	assert.equal(await plugins.setEnabled("qa-edges-more", false), true);
	await new Promise((done) => setTimeout(done, 0));
	watcher.disconnect();
	assert.deepEqual(
		moved.map((node) => node.dataset.id),
		["qa-middle"],
	);
	assert.ok(kept.every((node) => node.isConnected));
	// 窗口 1200 宽、左边占 164：可用 1036，不是窄窗；缩到 1100 后可用 936，是窄窗（只看窗口宽时还不是）。
	assert.equal(workbench.hasAttribute("data-narrow"), false);
	scope.innerWidth = 1100;
	window.dispatchEvent(new window.Event("resize"));
	assert.equal(workbench.hasAttribute("data-narrow"), true);

	// 停用：区域撤下、厚度归零、窄窗按整窗重算；插件的清理抛错也照样复原。
	const before = events;
	assert.equal(await plugins.setEnabled("qa-edges", false), true);
	assert.equal(cleaned, 1);
	assert.equal(edge("left").children.length, 0);
	assert.equal(edge("left").hidden, true);
	assert.deepEqual([size("left"), size("top")], ["0px", "0px"]);
	assert.equal(workbench.hasAttribute("data-narrow"), false);
	assert.ok(events > before);

	// 登记出错：参数不合格或 render 抛错时不挂载、不计厚度，整个插件回滚。
	for (const [item, message] of [
		[{ id: "qa-bad", edge: "middle", size: 10, render() {} }, /edge 只能是/],
		[{ id: "qa-bad", edge: "left", size: 161, render() {} }, /1–160 的整数像素/],
		[{ id: "qa-bad", edge: "top", size: 12.5, render() {} }, /1–120 的整数像素/],
		// 异步渲染：失败时无从得知，按加载失败处理，不留空白占位，也不留没处理的拒绝。
		[
			{
				id: "qa-bad",
				edge: "top",
				size: 30,
				render: async () => {
					throw new Error("异步出错");
				},
			},
			/render 须同步完成/,
		],
		[
			{
				id: "qa-bad",
				edge: "right",
				size: 40,
				render() {
					throw new Error("渲染出错");
				},
			},
			/渲染出错/,
		],
	]) {
		const id = `qa-fail-${Math.random().toString(36).slice(2, 8)}`;
		plugins.define({
			id,
			name: "出错",
			apply(ctx) {
				ctx.layout.addRegion({ id: "qa-ok", edge: "bottom", size: 20, render() {} });
				ctx.layout.addRegion(item);
			},
		});
		assert.match(plugins.list().find((plugin) => plugin.id === id).error, message);
		assert.equal(workbench.querySelectorAll('[data-region="plugin"]').length, 0);
		assert.deepEqual(plain(layout.edges()), { left: 0, right: 0, top: 0, bottom: 0 });
	}
});

test("骨架与标题栏编排：模板校验、变量与停靠方向；插件区域先渲染后挂载、随骨架生效与撤下；没放侧栏的骨架在设置页让位；标题栏零件放回原位", async () => {
	const { window, document } = parseHTML(read("index.html"));
	window.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
	window.flowerTheme = { register: () => () => {} };
	const warnings = [];
	// 网格算好的列宽（linkedom 不排版）：窄窗判定读它算主区与右栏以外各列占的宽度。
	let columns = "0px 1140px 260px";
	const scope = {
		window,
		document,
		Event: window.Event,
		MutationObserver: window.MutationObserver,
		innerWidth: 1400,
		addEventListener: window.addEventListener.bind(window),
		getComputedStyle: () => ({ gridTemplateColumns: columns }),
		console: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
	};
	for (const path of ["ui/foundation.js", "ui/kernel/plugins.js", "ui/kernel/layout.js"])
		runInNewContext(read(path), scope);
	const { flowerPlugins: plugins, flowerLayout: layout } = window;
	plugins.activate(core);
	const workbench = document.getElementById("workbench");
	const variable = (name) => workbench.style.getPropertyValue(name);
	const regions = () => [...workbench.querySelectorAll(":scope > .skeleton-region")].map((node) => node.dataset.area);
	const tick = () => new Promise((resolve) => setImmediate(resolve));
	let events = 0;
	window.addEventListener("flower-layout", () => events++);
	assert.equal(layout.skeleton(), undefined);

	// 侧栏在右、右栏在左、顶上一排插件导航。
	let navCleaned = 0;
	plugins.define({
		id: "qa-skeleton",
		name: "骨架",
		apply(ctx) {
			ctx.layout.arrange({
				areas: ["nav nav nav", "panel main sidebar"],
				columns: "var(--track-panel) var(--track-main) var(--track-sidebar)",
				rows: "48px minmax(0, 1fr)",
				regions: {
					nav(el) {
						assert.equal(el.isConnected, false, "先在未挂载的容器里渲染");
						el.append("导航");
						return { dispose: () => navCleaned++ };
					},
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-skeleton").error, undefined);
	assert.equal(workbench.dataset.skeleton, "qa-skeleton");
	assert.equal(workbench.dataset.skeletonSidebar, undefined);
	assert.equal(
		variable("--skeleton-areas"),
		'"titlebar titlebar titlebar" ". . ." "nav nav nav" "panel main sidebar"',
		"标题栏占满第一行，第二行给上边区域让出高度",
	);
	assert.equal(variable("--skeleton-columns"), "var(--track-panel) var(--track-main) var(--track-sidebar)");
	assert.equal(variable("--skeleton-rows"), "48px minmax(0, 1fr)");
	assert.deepEqual(plain(layout.skeleton()), { side: "left", sidebar: true });
	assert.deepEqual(regions(), ["nav"]);
	const nav = workbench.querySelector(':scope > [data-area="nav"]');
	assert.equal(nav.dataset.region, "plugin");
	assert.equal(nav.textContent, "导航");
	assert.match(nav.getAttribute("style"), /grid-area: ?nav/);
	assert.ok(events >= 1);
	// 换皮肤让侧栏变宽：主区与右栏并排放不下 310 + 320 时改抽屉，变回来再并排（换肤多在设置页里，回来时骨架没变）。
	assert.equal(layout.narrow(), false);
	columns = "0px 600px 800px";
	window.dispatchEvent(new window.Event("flower-theme"));
	assert.equal(layout.narrow(), true, "其余列占掉后不够并排");
	assert.equal(workbench.hasAttribute("data-narrow"), true);
	columns = "0px 1140px 260px";
	window.dispatchEvent(new window.Event("flower-theme"));
	assert.equal(layout.narrow(), false);

	// 后登记的生效：没放侧栏的骨架，前一个的区域撤下页面。
	plugins.define({
		id: "qa-bare",
		name: "无侧栏",
		apply(ctx) {
			ctx.layout.arrange({
				areas: ["main panel"],
				columns: "var(--track-main) var(--track-panel)",
				rows: "minmax(0, 1fr)",
			});
		},
	});
	assert.equal(workbench.dataset.skeleton, "qa-bare");
	assert.equal(workbench.dataset.skeletonSidebar, "none");
	assert.deepEqual(plain(layout.skeleton()), { side: "right", sidebar: false });
	assert.deepEqual(regions(), []);
	// 设置页期间回到内置网格（设置栏目导航与返回按钮在侧栏里），离开再套用。
	workbench.dataset.management = "plugins";
	await tick();
	assert.equal(workbench.hasAttribute("data-skeleton"), false);
	assert.equal(variable("--skeleton-areas"), "");
	assert.equal(layout.skeleton(), undefined);
	delete workbench.dataset.management;
	await tick();
	assert.equal(workbench.dataset.skeleton, "qa-bare");
	// 放了侧栏的骨架在设置页照常。
	assert.equal(await plugins.setEnabled("qa-bare", false), true);
	assert.equal(workbench.dataset.skeleton, "qa-skeleton");
	assert.deepEqual(regions(), ["nav"]);
	workbench.dataset.management = "plugins";
	await tick();
	assert.equal(workbench.dataset.skeleton, "qa-skeleton");
	delete workbench.dataset.management;
	await tick();

	// 模板出错：登记即报错，按插件加载失败回滚，生效的骨架不变。
	for (const [item, message] of [
		[{ areas: ["main sidebar"], columns: "var(--track-main) 1fr", rows: "1fr" }, /要放主区 main 与右栏 panel/],
		[{ areas: ["main", "panel"], columns: "var(--track-main) var(--track-panel)", rows: "1fr 1fr" }, /要在同一行/],
		[{ areas: ["main panel main"], columns: "var(--track-main) var(--track-panel) 1fr", rows: "1fr" }, /要是一块矩形/],
		[
			{ areas: ["main panel nav"], columns: "var(--track-main) var(--track-panel) 1fr", rows: "1fr" },
			/没定义的区域「nav」/,
		],
		[
			{ areas: ["main panel", "main"], columns: "var(--track-main) var(--track-panel)", rows: "1fr 1fr" },
			/每行格数要相同/,
		],
		[{ areas: ["main panel"], columns: "1fr var(--track-panel)", rows: "1fr" }, /main 要独占一列.*var\(--track-main\)/],
		// 主区与右栏换了左右、列宽没跟着换：右栏收起时主区会被压成 0 宽，登记时就拦下。
		[{ areas: ["panel main"], columns: "var(--track-main) var(--track-panel)", rows: "1fr" }, /main 要独占一列/],
		[
			{ areas: ["main panel"], columns: "var(--track-main) var(--track-panel) 200px", rows: "1fr" },
			/有 3 列，与 areas 每行的 2 格不一致/,
		],
		[{ areas: ["main panel"], columns: "repeat(2, var(--track-main))", rows: "1fr" }, /不要用 repeat\(\)/],
		[{ areas: ["main main panel"], columns: "var(--track-main) 1fr var(--track-panel)", rows: "1fr" }, /main 要独占一列/],
		[
			{ areas: ["main panel"], columns: "var(--track-main) var(--track-panel)", rows: "1fr", regions: { side: () => {} } },
			/没有放进 areas/,
		],
		[
			{ areas: ["main panel"], columns: "var(--track-main) var(--track-panel)", rows: "1fr", regions: { main: () => {} } },
			/不能与内置区域同名/,
		],
		[
			{
				areas: ["box main panel"],
				columns: "1fr var(--track-main) var(--track-panel)",
				rows: "1fr",
				regions: {
					box() {
						throw new Error("画不出来");
					},
				},
			},
			/画不出来/,
		],
	]) {
		const id = `qa-wrong-${Math.random().toString(36).slice(2, 8)}`;
		plugins.define({ id, name: "模板", apply: (ctx) => ctx.layout.arrange(item) });
		assert.match(plugins.list().find((entry) => entry.id === id).error, message);
		assert.equal(workbench.dataset.skeleton, "qa-skeleton");
	}

	// 标题栏编排：零件放进插件版式，没放的进隐藏容器；出错与注销都放回原位。
	const chrome = workbench.querySelector(".chrome-content");
	const builtIn = [...chrome.children];
	plugins.define({
		id: "qa-titlebar",
		name: "标题栏",
		apply(ctx) {
			ctx.layout.titlebar({
				render(parts) {
					const row = document.createElement("div");
					row.className = "qa-title-row";
					const tab = document.createElement("button");
					tab.textContent = "看板";
					row.append(tab, parts.title);
					return row;
				},
			});
		},
	});
	assert.deepEqual(
		[...chrome.children].map((node) => node.className),
		["chrome-layout", "chrome-stash"],
	);
	assert.ok(chrome.querySelector(".chrome-layout .qa-title-row .chrome-title #title"));
	const stash = chrome.querySelector(".chrome-stash");
	assert.equal(stash.hidden, true);
	assert.ok(stash.querySelector("#desktop-update-ready") && stash.querySelector("#conversation-actions-open"));
	plugins.define({
		id: "qa-titlebar-broken",
		name: "坏标题栏",
		apply(ctx) {
			ctx.layout.titlebar({
				render(parts) {
					document.body.append(parts.actions);
					throw new Error("标题栏坏了");
				},
			});
		},
	});
	assert.equal(plugins.list().find(({ id }) => id === "qa-titlebar-broken").error, "标题栏坏了");
	assert.ok(chrome.querySelector(".qa-title-row"), "露出前一个编排");
	assert.ok(chrome.contains(document.getElementById("conversation-actions-open")), "挪走的零件收回");
	assert.equal(await plugins.setEnabled("qa-titlebar", false), true);
	assert.deepEqual([...chrome.children], builtIn);

	// 全部停用：回到内置网格，变量与插件区域都撤下，区域的清理被调用。
	assert.equal(await plugins.setEnabled("qa-skeleton", false), true);
	assert.equal(workbench.hasAttribute("data-skeleton"), false);
	assert.equal(variable("--skeleton-columns"), "");
	assert.deepEqual(regions(), []);
	assert.equal(navCleaned, 1);
	assert.equal(layout.skeleton(), undefined);
});

test("「插件」页：开发中的文件夹即使现在只有样式表，确认框也按带代码提示（之后改动会直接生效）", async () => {
	const asked = [];
	const { window, document } = workbenchPage({
		components: {
			confirm: async (...args) => {
				asked.push(args);
				return true;
			},
		},
	});
	const summary = {
		token: "t",
		id: "looks",
		name: "外观",
		version: "1.0.0",
		code: false,
		styles: 1,
		themes: 0,
		change: "develop",
		path: "D:/dev/looks",
	};
	window.flowerExternal = {
		safe: false,
		develop: async () => summary,
		choose: async () => ({ ...summary, change: "install", path: undefined }),
		install: async () => ({ ok: true, enabled: true }),
	};
	await window.flowerManagement.show("plugins");
	document.getElementById("plugins-develop").click();
	await new Promise((resolve) => setTimeout(resolve, 10));
	const [title, detail, apply, danger] = asked[0];
	assert.equal(title, "加载开发中的插件「外观」？");
	assert.match(detail, /文件夹：D:\/dev\/looks/);
	assert.match(detail, /它能读取会话和工作区文件、修改文件、执行本机终端命令/);
	assert.equal(apply, "加载");
	assert.equal(danger, true);
	document.getElementById("plugins-install").click();
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.match(asked[1][1], /它会改变界面外观，可能遮挡或改变按钮与提示/, "插件包只有样式表时只提示外观");
	assert.equal(asked[1][3], false);
});

test("「插件」页：带能力的插件包确认框逐项列出技能、子代理、MCP、本机程序、网络、模型预填与配置项；有本机程序才按危险操作确认", async () => {
	const asked = [];
	const { window, document } = workbenchPage({
		components: {
			confirm: async (...args) => {
				asked.push(args);
				return false;
			},
		},
	});
	const summary = {
		token: "t",
		id: "kit",
		name: "工具箱",
		version: "1.0.0",
		code: false,
		styles: 0,
		themes: 0,
		change: "install",
		contributes: {
			skills: ["lookup"],
			agents: ["helper"],
			mcpServers: [
				{ name: "orders", command: "node server/orders.mjs" },
				{ name: "docs", url: "https://mcp.example.com" },
			],
			network: ["https://api.example.com"],
			models: ["示例服务商"],
			settings: ["令牌"],
		},
	};
	let next = summary;
	window.flowerExternal = { safe: false, choose: async () => next, discard: async () => {} };
	await window.flowerManagement.show("plugins");
	const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
	document.getElementById("plugins-install").click();
	await wait();
	const [, detail, , danger] = asked[0];
	assert.match(
		detail,
		/给 AI 加：1 个技能（lookup）；1 个子代理（helper）；MCP 服务 orders、docs（https:\/\/mcp\.example\.com）。/,
	);
	assert.match(detail, /会在本机运行程序：orders（node server\/orders\.mjs）。/);
	assert.match(detail, /可以访问：https:\/\/api\.example\.com。/);
	assert.match(detail, /模型服务商预填：示例服务商/);
	assert.match(detail, /配置项：令牌/);
	assert.match(detail, /它自带的程序在本机运行/);
	assert.doesNotMatch(detail, /包含：/, "没有界面内容时不写「包含」");
	assert.equal(danger, true);
	next = { ...summary, contributes: { skills: ["lookup"] } };
	document.getElementById("plugins-install").click();
	await wait();
	assert.match(asked[1][1], /交给 AI 使用，工具调用仍按审批规则询问/);
	assert.equal(asked[1][3], false);
});

test("「插件」页：启用中的外部插件有配置项时给「配置」，按类型即改即存、密钥只显示是否已填，重画沿用填写区；停用后收起", async () => {
	const { window, document } = workbenchPage();
	const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
	const settings = [
		{ key: "zone", label: "区域", type: "select", options: ["东", "西"] },
		{ key: "token", label: "令牌", type: "secret" },
		{ key: "verbose", label: "详细", type: "toggle" },
		{ key: "note", label: "备注", type: "text", description: "写点什么" },
	];
	let values = { zone: "东", token: false, verbose: false, note: "" };
	const saved = [];
	window.flower = {
		plugins: {
			setEnabled: async () => true,
			config: async () => ({ settings, values }),
			setConfig: async (id, key, value) => {
				saved.push([id, key, value]);
				if (value === "坏")
					throw new Error("Error invoking remote method 'flower:plugin-config-set': Error: 配置项「备注」的值不合法");
				values = { ...values, [key]: key === "token" ? value !== "" : value };
				return values;
			},
		},
	};
	window.flowerExternal = { safe: false, settings: (id) => (id === "kit" ? settings : []) };
	for (const [id, name] of [
		["kit", "工具箱"],
		["plain", "朴素"],
	])
		await window.flowerPlugins.external({ id, name, version: "1.0.0", load: async () => () => {} });
	await window.flowerManagement.show("plugins");
	const installed = document.getElementById("plugins-installed");
	assert.ok(!installed.querySelector('[data-plugin-configure="plain"]'), "没有配置项的不给「配置」");
	installed.querySelector('[data-plugin-configure="kit"]').click();
	await wait();
	const panel = installed.querySelector('[data-plugin-config="kit"]');
	assert.equal(panel.previousElementSibling.dataset.plugin, "kit");
	assert.deepEqual(
		[...panel.querySelectorAll(".settings-row-name")].map((node) => node.textContent),
		["区域", "令牌", "详细", "备注"],
	);
	const change = async (input, value) => {
		if (value !== undefined) input.value = value;
		input.dispatchEvent(new window.Event("change"));
		await wait();
	};
	const west = panel.querySelector('input[value="西"]');
	west.checked = true;
	await change(west);
	const secret = panel.querySelector('input[type="password"]');
	assert.equal(secret.placeholder, "未填写");
	await change(secret, "sk-1");
	assert.equal(secret.value, "", "密钥存好后清空输入框，不回显");
	assert.equal(secret.placeholder, "已填写，输入新值可替换");
	panel.querySelector("[role=switch]").click();
	await wait();
	assert.deepEqual(saved, [
		["kit", "zone", "西"],
		["kit", "token", "sk-1"],
		["kit", "verbose", true],
	]);
	await change(panel.querySelector('input[type="text"]'), "坏");
	const feedback = [...installed.parentElement.children].find((node) => node.matches("p.feedback"));
	assert.equal(feedback.textContent, "「备注」没有保存：配置项「备注」的值不合法");
	window.flowerPlugins.emit("plugins");
	assert.equal(installed.querySelector('[data-plugin-config="kit"]'), panel, "重画列表时沿用同一个填写区");
	assert.equal(await window.flowerPlugins.setEnabled("kit", false), true);
	assert.ok(!installed.querySelector('[data-plugin-config="kit"]'));
	assert.ok(!installed.querySelector('[data-plugin-configure="kit"]'), "停用的插件不能填配置");

	// 随安装包提供的扩展也可以有配置项，填写区跟在它自己那一组里。
	window.flowerExternal.settings = (id) => (id === "corp" ? settings : []);
	await window.flowerPlugins.external({
		id: "corp",
		name: "企业扩展",
		version: "1.0.0",
		bundled: true,
		load: async () => () => {},
	});
	const shipped = document.getElementById("plugins-bundled");
	shipped.querySelector('[data-plugin-configure="corp"]').click();
	await wait();
	assert.equal(shipped.querySelector('[data-plugin-config="corp"]').previousElementSibling.dataset.plugin, "corp");
});

test("「插件」页：随安装包提供的扩展单独一组，写明不能停用或卸载，开关不可用、没有卸载按钮；没有时整组隐藏", async () => {
	const { window, document } = workbenchPage();
	window.flowerExternal = { safe: false, settings: () => [] };
	await window.flowerManagement.show("plugins");
	assert.ok(document.getElementById("plugins-bundled").hidden);
	await window.flowerPlugins.external({
		id: "corp",
		name: "企业扩展",
		version: "1.2.0",
		bundled: true,
		load: async () => () => {},
	});
	const group = document.getElementById("plugins-bundled");
	assert.ok(!group.hidden);
	const row = group.querySelector('[data-plugin="corp"]');
	assert.equal(row.querySelector(".settings-row-name").textContent, "企业扩展 1.2.0");
	assert.equal(row.querySelector(".settings-row-hint").textContent, "随安装包提供，不能停用或卸载。");
	assert.ok(row.querySelector("[role=switch]").disabled);
	assert.ok(!row.querySelector("[data-plugin-uninstall]"));
	assert.ok(!document.getElementById("plugins-installed").querySelector('[data-plugin="corp"]'));

	// 有自己设置页的，卡片与侧栏用同一个图标；没有设置页或没给图标的用通用图标。
	const mark = (id) => group.querySelector(`[data-plugin="${id}"] .settings-tile use`).getAttribute("href");
	assert.equal(mark("corp"), "#icon-shield");
	// 插件自己加的图标，停用时随其他登记一起撤下。
	const added = [];
	window.flowerTheme = {
		addIcon(...entry) {
			added.push(entry);
			return () => added.splice(added.indexOf(entry), 1);
		},
	};
	for (const [id, icon] of [
		["account", "account:user"],
		["plain", undefined],
	])
		await window.flowerPlugins.external({
			id,
			name: id,
			version: "1.0.0",
			bundled: true,
			load: async () => (ctx) => {
				if (icon) ctx.icons.add("user", "<svg/>");
				ctx.settings.add({ id, title: id, icon, mount() {} });
			},
		});
	assert.equal(document.querySelector('[data-setting="account"] use').getAttribute("href"), "#icon-account:user");
	assert.deepEqual([mark("account"), mark("plain")], ["#icon-account:user", "#icon-shield"]);
	assert.deepEqual(added, [["account", "user", "<svg/>"]]);
	window.flowerPlugins.define({ id: "qa-icon", name: "图标", apply: (ctx) => void ctx.icons.add("star", "<svg/>") });
	assert.equal(added.length, 2);
	await window.flowerPlugins.setEnabled("qa-icon", false);
	assert.deepEqual(added, [["account", "user", "<svg/>"]]);
});

test("「插件」页：插件程序多次退出被停止时标红说明并给「重新启动」，重新启动后恢复", async () => {
	const { window, document } = workbenchPage();
	const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
	let programs = [{ key: "p:kit:orders", id: "kit", plugin: "工具箱", source: "orders", state: "stopped", tools: [] }];
	const restarted = [];
	window.flower = {
		plugins: {
			programs: async () => programs,
			setEnabled: async () => true,
			restart: async (id) => {
				restarted.push(id);
				programs = [{ ...programs[0], state: "connected" }];
			},
		},
	};
	window.flowerExternal = { safe: false, settings: () => [] };
	await window.flowerPlugins.external({ id: "kit", name: "工具箱", version: "1.0.0", load: async () => () => {} });
	await window.flowerManagement.show("plugins");
	// MCP 状态变化（mcpRevision）时重新读取插件程序的状态。
	window.flowerPlugins.emit("state", { mcpRevision: 1 });
	await wait();
	const row = () => document.getElementById("plugins-installed").querySelector('[data-plugin="kit"]');
	assert.equal(row().querySelector(".settings-row-hint").textContent, "插件程序多次退出，已停止：orders。");
	assert.equal(row().querySelector(".settings-row-hint").dataset.tone, "danger");
	row().querySelector('[data-plugin-restart="kit"]').click();
	await wait();
	assert.deepEqual(restarted, ["kit"]);
	assert.ok(!row().querySelector("[data-plugin-restart]"));
	assert.equal(row().querySelector(".settings-row-hint").textContent, "未验证 · 已启用。");
});

test("交互入口：右键菜单按目标收集插件条目（when、order、出错不显示、每个菜单最多 8 条），只认最近一次菜单；主进程菜单按点到的元素定目标；托盘与通知", async () => {
	const calls = { kinds: [], items: [], tray: [], notify: [] };
	let listener;
	let answer = { shown: true };
	let selection;
	const owners = { "qa-board": "qa-entries", "other-page": "other" };
	const toasts = [];
	const opened = [];
	const { window, document, warnings, plugins, agentUI, settled } = messagePage(["ui/kernel/entries.js"], {
		prepare(window, scope) {
			window.flower = {
				plugins: {
					menuKinds: async (kinds) => calls.kinds.push(kinds),
					menuItems: async (token, items) => calls.items.push({ token, items }),
					tray: async (items) => calls.tray.push(items),
					notify: async (id, options) => {
						calls.notify.push({ id, options });
						return answer;
					},
				},
				subscribe(callback) {
					listener = callback;
					return () => {};
				},
			};
			window.flowerManagement = {
				owner: (page) => owners[page],
				show: (page) => opened.push(page),
			};
			scope.getSelection = () => selection;
		},
		kernel: {
			state: () => ({ sessions: [{ id: "s1" }] }),
			actions: {
				openSession: (id) => opened.push(`session:${id}`),
				openPage: (id) => opened.push(`page:${id}`),
			},
			components: { toast: (text, options) => toasts.push({ text, action: options?.action }) },
		},
	});
	const entries = window.flowerEntries;
	const main = agentUI.thread(
		document.getElementById("timeline"),
		document.getElementById("thread-scroll"),
		{ extensions: { session: () => "s1" } },
		document.getElementById("back-to-bottom"),
	);
	main.update([
		{ requestId: "r1", input: "问一下", text: "回答见[文档](https://example.com/doc)。", status: "succeeded", steps: [] },
	]);
	const bubble = document.querySelector('#timeline [data-part="message"][data-role="user"]');
	const body = document.querySelector('#timeline [data-part="message-body"]');
	const link = body.querySelector("a[data-markdown-url]");
	assert.ok(link, "回复里的 Markdown 链接");

	// 消息视图登记了节点：按点到的元素区分提问与回复。
	assert.deepEqual(plain(window.flowerMessages.at(bubble)), {
		surface: "main",
		sessionId: "s1",
		turnId: "r1",
		role: "user",
		text: "问一下",
	});
	assert.equal(window.flowerMessages.at(link).role, "assistant");
	assert.equal(window.flowerMessages.at(link).text, "回答见[文档](https://example.com/doc)。");
	assert.equal(window.flowerMessages.at(document.getElementById("composer")), undefined);

	// 登记出错按插件加载失败回滚。
	for (const [id, apply, message] of [
		["qa-bad-target", (ctx) => ctx.menus.add({ id: "x", title: "x", target: "toolbar", onClick() {} }), /target 只能是/],
		[
			"qa-bad-title",
			(ctx) => ctx.menus.add({ id: "x", title: "长".repeat(41), target: "message", onClick() {} }),
			/最多 40 字/,
		],
		[
			"qa-bad-when",
			(ctx) => ctx.menus.add({ id: "x", title: "x", target: "message", when: 1, onClick() {} }),
			/when 要是函数/,
		],
		[
			"qa-bad-tray",
			(ctx) => {
				for (const index of [1, 2, 3, 4, 5, 6]) ctx.tray.add({ id: `t${index}`, title: `第 ${index} 项`, onClick() {} });
			},
			/最多 5 个托盘条目/,
		],
	]) {
		plugins.define({ id, name: id, apply });
		assert.match(plugins.list().find((item) => item.id === id).error, message);
	}

	const clicked = [];
	let ctx;
	plugins.define({
		id: "qa-entries",
		name: "入口",
		apply(api) {
			ctx = api;
			api.menus.add({ id: "pin", title: "收藏", target: "message", onClick: (target) => clicked.push(target) });
			api.menus.add({ id: "early", title: "靠前", target: "message", order: -1, onClick() {} });
			api.menus.add({
				id: "ask",
				title: "追问提问",
				target: "message",
				when: (target) => target.role === "user",
				onClick() {},
			});
			api.menus.add({
				id: "broken",
				title: "判断出错",
				target: "message",
				when() {
					throw new Error("坏了");
				},
				onClick() {},
			});
			api.menus.add({ id: "save-link", title: "存链接", target: "link", onClick: (target) => clicked.push(target) });
			api.menus.add({ id: "quote", title: "摘录", target: "selection", onClick: (target) => clicked.push(target) });
			api.menus.add({ id: "polish", title: "润色", target: "composer", onClick: (target) => clicked.push(target) });
			api.menus.add({ id: "rename", title: "改名", target: "session", onClick: (target) => clicked.push(target) });
			api.tray.add({ id: "sync", title: "同步", order: 2, onClick: () => clicked.push("sync") });
			api.tray.add({ id: "pause", title: "暂停", order: 1, onClick() {} });
		},
	});
	await settled();
	assert.deepEqual(
		plain(calls.kinds),
		[["link", "selection", "composer", "message"]],
		"主进程菜单要等的种类合并成一次上报",
	);
	assert.deepEqual(plain(calls.tray.at(-1).map(({ label, group }) => [label, group])), [
		["暂停 · 入口", "qa-entries"],
		["同步 · 入口", "qa-entries"],
	]);

	// 主进程弹的菜单：链接取 data-markdown-url 上的真实地址（href 是 #），所在的消息一并给出；when 出错的不显示。
	document.elementFromPoint = () => link;
	listener({
		kind: "menu-target",
		token: 5,
		x: 1,
		y: 2,
		linkURL: "file:///index.html#",
		selectionText: "",
		isEditable: false,
	});
	let menu = calls.items.at(-1);
	assert.equal(menu.token, 5);
	assert.deepEqual(plain(menu.items.map(({ label }) => label)), ["存链接 · 入口", "靠前 · 入口", "收藏 · 入口"]);
	assert.ok(warnings.some((text) => text.includes("「判断出错」判断出错")));
	listener({ kind: "plugin-menu", token: 4, key: menu.items[0].key });
	assert.equal(clicked.length, 0, "别的菜单的编号不执行");
	listener({ kind: "plugin-menu", token: 5, key: menu.items[0].key });
	assert.deepEqual(plain(clicked[0]), { kind: "link", url: "https://example.com/doc", text: "文档" });
	assert.ok(Object.isFrozen(clicked[0]));
	listener({ kind: "plugin-menu", token: 5, key: menu.items[2].key });
	assert.equal(clicked.length, 1, "一次菜单只执行一次");

	// 提问气泡上：消息目标是用户的提问，按 when 多出「追问提问」。
	document.elementFromPoint = () => bubble;
	listener({ kind: "menu-target", token: 6, x: 1, y: 2, linkURL: "", selectionText: "", isEditable: false });
	menu = calls.items.at(-1);
	assert.deepEqual(plain(menu.items.map(({ label }) => label)), ["靠前 · 入口", "收藏 · 入口", "追问提问 · 入口"]);
	listener({ kind: "plugin-menu", token: 6, key: menu.items[1].key });
	assert.deepEqual(plain(clicked[1]), {
		kind: "message",
		surface: "main",
		sessionId: "s1",
		turnId: "r1",
		role: "user",
		text: "问一下",
	});

	// 选中文字：带上选区所在的回复。
	document.elementFromPoint = () => body;
	selection = { rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: body.firstChild }) };
	listener({ kind: "menu-target", token: 7, x: 1, y: 2, linkURL: "", selectionText: " 文档 ", isEditable: false });
	menu = calls.items.at(-1);
	assert.equal(menu.items[0].label, "摘录 · 入口");
	listener({ kind: "plugin-menu", token: 7, key: menu.items[0].key });
	assert.deepEqual(plain(clicked[2]), {
		kind: "selection",
		text: "文档",
		surface: "main",
		turnId: "r1",
		sessionId: "s1",
	});

	// 输入框：只有 composer，文字取 #prompt；别的输入框没有插件条目。
	document.getElementById("prompt").value = "草稿";
	document.elementFromPoint = () => document.getElementById("prompt");
	listener({ kind: "menu-target", token: 8, x: 1, y: 2, linkURL: "", selectionText: "草", isEditable: true });
	menu = calls.items.at(-1);
	assert.deepEqual(plain(menu.items.map(({ label }) => label)), ["润色 · 入口"]);
	listener({ kind: "plugin-menu", token: 8, key: menu.items[0].key });
	assert.deepEqual(plain(clicked[3]), { kind: "composer", text: "草稿" });
	document.elementFromPoint = () => document.getElementById("session-search-input") ?? document.body;
	listener({ kind: "menu-target", token: 9, x: 1, y: 2, linkURL: "", selectionText: "", isEditable: true });
	assert.deepEqual(plain(calls.items.at(-1).items), []);

	// 渲染层自己弹的菜单（会话行、路径、回复选区）：取条目即作废上一次的。
	const stale = entries.items([{ kind: "session", sessionId: "s1" }]);
	const fresh = entries.items([{ kind: "session", sessionId: "s1" }]);
	assert.equal(entries.run(stale[0].key), false);
	assert.equal(entries.run(fresh[0].key), true);
	assert.deepEqual(plain(clicked[4]), { kind: "session", sessionId: "s1" });

	// 每个菜单最多 8 条，多出的截掉并告警。
	plugins.define({
		id: "qa-many",
		name: "多",
		apply(api) {
			for (let index = 0; index < 8; index++)
				api.menus.add({ id: `m${index}`, title: `条目 ${index}`, target: "session", onClick() {} });
		},
	});
	assert.equal(entries.items([{ kind: "session", sessionId: "s1" }]).length, 8);
	assert.ok(warnings.some((text) => text.includes("超过 8 条，后面 1 条没有显示")));

	// 托盘：点了交回的 key 执行。
	listener({ kind: "plugin-tray", key: calls.tray.at(-1)[1].key });
	assert.equal(clicked.at(-1), "sync");

	// 通知：参数核对在页面；前台时改成提示条，带「查看」回到会话。
	await assert.rejects(ctx.notify({}), /要有正文 body/);
	await assert.rejects(ctx.notify({ title: "长".repeat(65), body: "正文" }), /最多 64 字/);
	await assert.rejects(ctx.notify({ body: "正文", session: "nope" }), /没有会话「nope」/);
	await assert.rejects(ctx.notify({ body: "正文", page: "other-page" }), /不是这个插件登记的/);
	answer = { shown: false, reason: "focused" };
	assert.deepEqual(plain(await ctx.notify({ title: " 构建 ", body: " 完成 ", session: "s1" })), {
		shown: false,
		reason: "focused",
	});
	assert.deepEqual(plain(calls.notify.at(-1)), {
		id: "qa-entries",
		options: { title: "构建", body: "完成", session: "s1" },
	});
	assert.equal(toasts.at(-1).text, "入口：构建 完成");
	toasts.at(-1).action.run();
	assert.deepEqual(opened, ["session:s1"]);
	await ctx.notify({ body: "看板更新了", page: "qa-board" });
	toasts.at(-1).action.run();
	answer = { shown: true };
	assert.deepEqual(plain(await ctx.notify({ body: "看板更新了", page: "qa-board" })), { shown: true });
	// 点击时复核页面仍归发通知的插件：别的插件的同名页面、不在了的页面都只回到工作台。
	listener({ kind: "plugin-page", page: "qa-board", plugin: "qa-entries" });
	listener({ kind: "plugin-page", page: "other-page", plugin: "qa-entries" });
	listener({ kind: "plugin-page", page: "gone" });
	owners["qa-board"] = "other";
	listener({ kind: "plugin-page", page: "qa-board", plugin: "qa-entries" });
	toasts.at(-1).action.run();
	assert.deepEqual(opened, ["session:s1", "page:qa-board", "qa-board"], "归属变了的页面，提示条的「查看」同样不打开");
	owners["qa-board"] = "qa-entries";

	// 停用：主进程菜单要等的种类与托盘条目一并撤下；停用前弹出的菜单里的条目不再执行旧代码。
	const late = entries.items([{ kind: "session", sessionId: "s1" }]);
	const before = clicked.length;
	await plugins.setEnabled("qa-entries", false);
	assert.equal(entries.run(late[0].key), false);
	assert.equal(clicked.length, before);
	await settled();
	assert.deepEqual(plain(calls.kinds.at(-1)), []);
	assert.deepEqual(plain(calls.tray.at(-1)), []);
	assert.equal(entries.items([{ kind: "message", role: "user" }]).length, 0);
});

test("企业关卡遮罩：有关卡的企业版一开始就盖上等待；阻断页列出失败的必装扩展并可重试、导出诊断、退出；登录界面只收策略指定的登录扩展；开放后撤下并通知身份", async () => {
	const calls = [];
	let push;
	let answer;
	let revealed = 0;
	const { window, document, plugins } = workbenchPage({
		scripts: ["ui/kernel/brand.js", "ui/kernel/gate.js"],
		before(window) {
			// linkedom 没有 <dialog> 的 showModal：用 open 属性代替。
			const dialog = window.document.getElementById("gate");
			Object.defineProperty(dialog, "open", { get: () => dialog.hasAttribute("open") });
			dialog.showModal = () => dialog.setAttribute("open", "");
			dialog.close = () => dialog.removeAttribute("open");
			window.flower = {
				policy: { brand: { product: "示例智能办公" }, gate: true, login: "corp-login", load: 3 },
				subscribe: (listener) => {
					push = listener;
				},
				gate: {
					state: () => new Promise((resolve) => (answer = resolve)),
					signOut: async () => calls.push("signOut"),
					quit: async () => calls.push("quit"),
				},
				extensions: { retry: async () => calls.push("retry") },
				exportDiagnostics: async () => "D:\\诊断.txt",
			};
			window.flowerExternal = { reveal: () => revealed++ };
		},
	});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const dialog = document.getElementById("gate");
	const workbench = document.getElementById("workbench");
	const text = (id) => document.getElementById(id).textContent;
	const shown = (id) => !document.getElementById(id).hidden;
	assert.deepEqual([dialog.open, workbench.dataset.gate, text("gate-title")], [true, "loading", "正在加载企业组件…"]);
	answer({ state: "checking" });
	await settle();
	assert.deepEqual([workbench.dataset.gate, text("gate-title")], ["checking", "正在登录…"]);

	push({ kind: "gate", gate: { state: "blocked", problems: [{ name: "企业登录", reason: "主进程部分：超时" }] } });
	assert.equal(text("gate-title"), "企业组件 「企业登录」 未能加载");
	assert.equal(text("gate-problems"), "企业登录：主进程部分：超时");
	assert.deepEqual([shown("gate-actions"), shown("gate-retry"), shown("gate-login")], [true, true, false]);
	document.getElementById("gate-retry").dispatchEvent(new window.Event("click"));
	document.getElementById("gate-export").dispatchEvent(new window.Event("click"));
	document.getElementById("gate-quit").dispatchEvent(new window.Event("click"));
	await settle();
	assert.deepEqual(calls, ["retry", "quit"]);
	assert.equal(text("gate-feedback"), "已导出到 D:\\诊断.txt");

	push({ kind: "gate", gate: { state: "locked" } });
	assert.deepEqual(
		[text("gate-title"), shown("gate-login"), shown("gate-actions"), shown("gate-retry")],
		["登录 示例智能办公", true, true, false],
	);
	const heard = [];
	const seen = [];
	for (const id of ["other", "corp-login"])
		plugins.define({
			id,
			name: id,
			apply(ctx) {
				ctx.views.replace({
					view: "login",
					render: ({ product }) => ctx.components.element("form", "qa-login", `${product} 账号`),
				});
				ctx.on("identity", (identity) => heard.push(identity));
				seen.push(() => ctx.identity());
			},
		});
	assert.match(plugins.list().find(({ id }) => id === "other").error, /只有企业策略指定的登录扩展/);
	await settle();
	assert.equal(document.querySelector("#gate-login .qa-login").textContent, "示例智能办公 账号");
	assert.deepEqual(
		[shown("gate-actions"), shown("gate-export"), shown("gate-retry"), shown("gate-quit")],
		[true, true, false, false],
		"有登录界面时只留导出诊断：登录不上也要能把日志发出来",
	);

	const users = [];
	window.flowerGate.subscribe((user) => users.push(user?.name));
	assert.equal(revealed, 0, "没开放前不露出工作台");
	push({ kind: "gate", gate: { state: "open", user: { id: "u1", name: "张三" } } });
	assert.equal(revealed, 1);
	assert.deepEqual([dialog.open, workbench.dataset.gate], [false, undefined]);
	assert.deepEqual(JSON.parse(JSON.stringify(seen[0]())), { user: { id: "u1", name: "张三" } });
	push({ kind: "gate", gate: { state: "open", user: { id: "u1", name: "张三" } } });
	push({ kind: "gate", gate: { state: "locked" } });
	assert.equal(seen[0](), undefined);
	assert.deepEqual(users, [undefined, "张三", undefined]);
	assert.deepEqual(
		JSON.parse(JSON.stringify(heard)),
		[{ user: { id: "u1", name: "张三" } }, null],
		"身份不变不重复通知，退出后通知 undefined",
	);
	await window.flowerGate.signOut();
	assert.equal(calls.at(-1), "signOut");
});

test("视图替换：render 返回 null 时这份数据不替换，安静露出下一层（伙伴的新对话照旧显示内置标识）", () => {
	const { window, document, plugins } = workbenchPage();
	plugins.define({
		id: "qa-partial",
		name: "部分替换",
		apply(ctx) {
			ctx.views.replace({
				view: "empty",
				render: ({ partner }) => (partner ? null : ctx.components.element("p", "qa-partial-mark", "企业标识")),
			});
		},
	});
	const empty = document.getElementById("empty");
	assert.equal(empty.querySelector(".qa-partial-mark").textContent, "企业标识");
	window.flowerViews.refresh("empty", { partner: { name: "小助手" }, title: "" });
	assert.equal(empty.dataset.viewReplaced, undefined);
	assert.ok(!empty.querySelector(".qa-partial-mark"));
	window.flowerViews.refresh("empty", { partner: null, title: "" });
	assert.equal(empty.querySelector(".qa-partial-mark").textContent, "企业标识");
});

test("首页连接卡片：企业策略只用公司模型时不引导填服务商与 Key", () => {
	const opened = [];
	const { window, document } = workbenchPage({ actions: { openSettings: (id) => opened.push(id) } });
	// 视图数据带 allowCustom（renderer 按策略 models.allowCustom 给），替换首页的插件拿到的也是它。
	window.flowerViews.refresh("home", { connected: false, allowCustom: false });
	const card = document.querySelector("#home-suggestions .home-connect");
	assert.match(card.textContent, /模型服务暂不可用/);
	assert.doesNotMatch(card.textContent, /API Key/);
	card.querySelector(".button").click();
	assert.deepEqual(opened, ["models"]);
});
