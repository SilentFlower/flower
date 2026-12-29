import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { constants, runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import assert from "./dom-assert.mjs";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const tick = () => new Promise((resolve) => setImmediate(resolve));
// 入口模块：把 flower-plugin:// 地址映射成测试里给的源码，加载器里的 import() 走 Node 的模块加载。
const sources = new Map();
registerHooks({
	resolve: (specifier, context, next) =>
		sources.has(specifier)
			? { url: `data:text/javascript,${encodeURIComponent(sources.get(specifier))}`, shortCircuit: true }
			: next(specifier, context),
});

/**
 * 载入插件内核与外部插件加载器，主进程插件接口与皮肤服务用假的。
 * @param {object} [options] 选项
 * @param {object} [options.listed] host.list() 的返回 @param {Record<string, string>} [options.stored] 本机存储
 * @param {(plugins: object) => void} [options.setup] 内核激活前补登记入口
 * @returns {object} 内核、加载器、假的主进程与皮肤服务、提示与文档
 */
function page({ listed = { safe: false, notices: [], plugins: [] }, stored = {}, setup = () => {}, policy } = {}) {
	const { document } = parseHTML(
		'<html><head><link rel="stylesheet" href="./style.css"><link rel="stylesheet" data-skin="clear" href="./skin.css"></head><body></body></html>',
	);
	const store = new Map(Object.entries(stored));
	const calls = [];
	const skins = [];
	const theme = {
		skin: "flower",
		settled: 0,
		register(skin) {
			skins.push(skin);
			theme.registered = [...(theme.registered ?? []), skin];
			return () => {
				theme.registered = theme.registered.filter((item) => item !== skin);
				if (theme.skin === skin.id) theme.skin = "flower";
			};
		},
		get skins() {
			return (theme.registered ?? []).map(({ id }) => ({ id }));
		},
		use(id) {
			theme.skin = id;
		},
		settle() {
			theme.settled++;
		},
		revealed: 0,
		reveal() {
			theme.revealed++;
		},
	};
	// 开源版一直开放；企业版的关卡由主进程推进。
	const gate = { state: "open" };
	const host = {
		// 页面报给主进程的随包扩展结果（加载序号与各扩展的结果）。
		reports: [],
		safe: false,
		list: async () => {
			calls.push(["list"]);
			const value = typeof listed === "function" ? await listed() : listed;
			if (value instanceof Error) throw value;
			return value;
		},
		loading: async (on) => calls.push(["loading", on]),
		install: async () => calls.push(["install"]),
		commit: async (token) => {
			calls.push(["commit", token]);
			return host.next;
		},
		cancel: async (token) => calls.push(["cancel", token]),
		finalize: async (id) => calls.push(["finalize", id]),
		rollback: async (id) => {
			calls.push(["rollback", id]);
			return host.restored;
		},
		uninstall: async (id) => calls.push(["uninstall", id]),
		recover: async () => calls.push(["recover"]),
		invoke: async (...args) => {
			calls.push(["invoke", ...args]);
			if (host.invokeError) throw host.invokeError;
			return "结果";
		},
		setEnabled: async (id, enabled) => {
			calls.push(["setEnabled", id, enabled]);
			if (host.enableError) throw host.enableError;
			return true;
		},
		migrateDisabled: async (ids) => {
			calls.push(["migrateDisabled", ids]);
			if (host.migrateError) throw host.migrateError;
			return true;
		},
		config: async (id) => {
			calls.push(["config", id]);
			return { settings: [], values: { zone: "东", token: true } };
		},
		setConfig: async (id, key, value) => {
			calls.push(["setConfig", id, key, value]);
			return {};
		},
		tools: async (id, descriptors) => calls.push(["tools", id, descriptors]),
		toolResult: async (callId, result) => calls.push(["toolResult", callId, result]),
		fetch: async (id, url, init) => {
			calls.push(["fetch", id, url]);
			host.fetchInit = init;
			if (host.fetchError) throw host.fetchError;
			return host.fetched;
		},
	};
	const warnings = [];
	const listeners = [];
	const window = {
		localStorage: {
			getItem: (key) => store.get(key) ?? null,
			setItem: (key, value) => store.set(key, String(value)),
			removeItem: (key) => store.delete(key),
			key: (index) => [...store.keys()][index] ?? null,
			get length() {
				return store.size;
			},
		},
		addEventListener() {},
		flowerTheme: theme,
		flowerGate: { state: () => gate.state },
		flower: {
			plugins: host,
			policy,
			extensions: {
				invoke: (...args) => host.invoke(...args),
				ready: async (load, results) => host.reports.push([load, results]),
			},
			subscribe: (listener) => listeners.push(listener),
		},
	};
	const scope = {
		window,
		document,
		URL,
		Response,
		Headers,
		Blob,
		AbortController,
		queueMicrotask,
		setTimeout,
		clearTimeout,
		console: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
	};
	runInNewContext(read("ui/kernel/plugins.js"), scope);
	runInNewContext(read("ui/kernel/external.js"), scope, {
		importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
	});
	const plugins = window.flowerPlugins;
	setup(plugins);
	plugins.activate({ state: () => ({}), host: {}, actions: {}, components: {} });
	const toasts = [];
	const push = (message) => {
		for (const listener of listeners) listener(message);
	};
	return {
		plugins,
		external: window.flowerExternal,
		host,
		theme,
		gate,
		skins,
		calls,
		store,
		document,
		warnings,
		toasts,
		push,
	};
}

/** 主进程给的插件信息：只有样式表与皮肤（单测里不加载入口模块）。 */
const entry = (fields = {}) => ({
	id: "hello",
	name: "问候",
	version: "1.0.0",
	stamp: "aaaaaaaaaaaa",
	manifest: {
		id: "hello",
		name: "问候",
		version: "1.0.0",
		flower: "1.0",
		styles: ["ui.css"],
		themes: [{ id: "dusk", name: "暮色", tokens: { light: {}, dark: {} }, css: "dusk.css" }],
	},
	...fields,
});

test("外部插件：停用的不加载；启用时才加载且只加载一次；收尾函数与登记项随停用撤下；激活须同步", async () => {
	const { plugins, theme } = page({ stored: { "flower.desktop.plugins.v1": JSON.stringify({ disabled: ["lazy"] }) } });
	let loads = 0;
	let cleaned = 0;
	const events = [];
	const load = async () => {
		loads++;
		return (ctx) => {
			ctx.on("theme", () => events.push("theme"));
			ctx.theme.register({ id: "lazy-skin" });
			return () => cleaned++;
		};
	};
	assert.deepEqual(plain(await plugins.external({ id: "lazy", name: "懒加载", version: "1.0.0", load })), {
		enabled: false,
	});
	assert.equal(loads, 0, "停用中的插件不执行任何代码");
	assert.deepEqual(plain(plugins.list().find(({ id }) => id === "lazy")), {
		id: "lazy",
		name: "懒加载",
		basic: false,
		enabled: false,
		external: { version: "1.0.0", dev: false, description: "", kinds: [] },
	});
	assert.equal(await plugins.setEnabled("lazy", true), true);
	assert.equal(loads, 1);
	assert.equal(theme.registered[0].external, true, "外部插件登记的皮肤带标记");
	assert.equal(await plugins.setEnabled("lazy", false), true);
	assert.equal(cleaned, 1);
	assert.deepEqual(theme.registered, []);
	assert.equal(await plugins.setEnabled("lazy", true), true);
	assert.equal(loads, 1, "重新启用不再加载入口模块");

	const broken = await plugins.external({
		id: "broken",
		name: "坏的",
		version: "1.0.0",
		load: async () => () => {
			throw new Error("入口出错");
		},
	});
	assert.deepEqual(plain(broken), { enabled: false, error: "入口出错" });
	const late = [];
	const asyncResult = await plugins.external({
		id: "async",
		name: "异步",
		version: "1.0.0",
		load: async () => async (ctx) => {
			await tick();
			late.push(ctx.on("state", () => {}));
		},
	});
	assert.match(asyncResult.error, /须同步完成/);
	await tick();
	await tick();
	assert.equal(late.length, 1, "作用域释放后再登记会被立即撤下，不报错");
	assert.equal(plugins.list().find(({ id }) => id === "broken").error, "入口出错");
	await assert.rejects(plugins.external({ id: "broken", name: "重复", version: "1", load }), /已定义/);
});

test("撤销定义：释放登记、保留停用状态给新定义；卸载成功后 forget 才清掉停用记录；内置插件不能撤销", async () => {
	const { plugins, store } = page({ stored: { "flower.desktop.plugins.v1": JSON.stringify({ disabled: ["off"] }) } });
	await plugins.external({ id: "off", name: "停用的", version: "1.0.0", load: async () => () => {} });
	assert.equal(await plugins.undefine("off"), true);
	assert.equal(
		plugins.list().some(({ id }) => id === "off"),
		false,
	);
	assert.deepEqual(
		plain(await plugins.external({ id: "off", name: "停用的", version: "1.1.0", load: async () => () => {} })),
		{ enabled: false },
	);
	assert.equal(await plugins.undefine("off"), true);
	assert.deepEqual(JSON.parse(store.get("flower.desktop.plugins.v1")).disabled, ["off"], "撤销定义不改停用记录");
	plugins.forget("off");
	assert.deepEqual(JSON.parse(store.get("flower.desktop.plugins.v1")).disabled, []);
	assert.equal(await plugins.undefine("models"), false, "内置插件不能撤销定义");
});

test("企业版等扩展加载完、关卡也开放了才露出工作台，两者谁先到都一样；加载失败也会露出来", async () => {
	const early = page({ listed: { safe: false, plugins: [entry()] } });
	early.external.reveal();
	assert.equal(early.theme.revealed, 0, "关卡先开放：扩展还没加载完");
	await early.external.start({ toast() {} });
	assert.equal(early.theme.revealed, 1);

	const waiting = page({ listed: { safe: false, plugins: [entry()] } });
	waiting.gate.state = "checking";
	await waiting.external.start({ toast() {} });
	assert.equal(waiting.theme.revealed, 0, "还在登录");
	waiting.gate.state = "open";
	waiting.external.reveal();
	assert.equal(waiting.theme.revealed, 1);

	const failing = page({ listed: undefined });
	await failing.external.start({ toast() {} });
	assert.equal(failing.theme.revealed, 1);
});

test("加载外部插件：逐个定义、加载期间留标记、结束后核对皮肤；坏插件只标红自己；样式表插在皮肤样式表前", async () => {
	const listed = {
		safe: false,
		notices: ["上次升级「问候」没有完成，已保留 1.0.0。"],
		plugins: [entry(), entry({ id: "bad", name: "坏的", manifest: undefined, error: "缺少 flower-plugin.json" })],
	};
	const { external, plugins, calls, theme, document } = page({ listed });
	const toasts = [];
	await external.start({ toast: (text, options) => toasts.push({ text, options }) });
	assert.deepEqual(plain(calls), [["migrateDisabled", []], ["list"], ["loading", true], ["loading", false]]);
	assert.deepEqual([theme.settled, theme.revealed], [1, 1]);
	assert.deepEqual(
		toasts.map(({ text }) => text),
		["上次升级「问候」没有完成，已保留 1.0.0。"],
	);
	assert.equal(plugins.list().find(({ id }) => id === "bad").error, "缺少 flower-plugin.json");
	assert.deepEqual(
		theme.registered.map(({ id, css, external }) => ({ id, css, external })),
		[{ id: "dusk", css: "flower-plugin://hello/aaaaaaaaaaaa/dusk.css", external: true }],
	);
	const hrefs = [...document.head.querySelectorAll("link")].map((link) => link.getAttribute("href"));
	assert.deepEqual(hrefs, ["./style.css", "flower-plugin://hello/aaaaaaaaaaaa/ui.css", "./skin.css"]);
	assert.equal(await plugins.setEnabled("hello", false), true);
	assert.equal(document.head.querySelectorAll("link").length, 2, "停用后插件样式表移除");
});

test("外部插件的启停以主进程为准：旧名单迁移后去掉，迁移失败仍按停用；切换先写主进程，失败不切换；重新定义沿用已知启停", async () => {
	const key = "flower.desktop.plugins.v1";
	const listed = {
		safe: false,
		notices: [],
		plugins: [entry({ enabled: false }), entry({ id: "quiet", name: "安静" })],
	};
	const { external, plugins, calls, store, host, warnings } = page({
		listed,
		stored: { [key]: JSON.stringify({ disabled: ["hello", "inner"] }) },
		setup: (kernel) => kernel.define({ id: "inner", name: "内置", apply() {} }),
	});
	await external.start({ toast: () => {} });
	// 内置插件此时已定义，旧名单里只有外部插件交给主进程；迁移后本机名单只留内置的。
	assert.deepEqual(plain(calls.slice(0, 2)), [["migrateDisabled", ["hello"]], ["list"]]);
	assert.deepEqual(JSON.parse(store.get(key)).disabled, ["inner"]);
	const state = () => Object.fromEntries(plugins.list().map(({ id, enabled }) => [id, enabled]));
	assert.deepEqual(state(), { inner: false, hello: false, quiet: true });

	assert.equal(await plugins.setEnabled("hello", true), true);
	assert.deepEqual(plain(calls.at(-1)), ["setEnabled", "hello", true]);
	host.enableError = new Error("写不进去");
	assert.equal(await plugins.setEnabled("quiet", false), false);
	assert.equal(state().quiet, true, "主进程没记下就不停用");
	assert.match(warnings.at(-1), /停用没有保存/);
	assert.equal(await plugins.setEnabled("hello", false), false);
	assert.equal(state().hello, true);
	host.enableError = undefined;
	assert.equal(await plugins.setEnabled("quiet", false), true);
	assert.equal(await plugins.undefine("quiet"), true);
	// 重新定义时插件信息里的 enabled 可能是切换前取的，以页面已知的为准。
	assert.deepEqual(
		plain(
			await plugins.external({ id: "quiet", name: "安静", version: "1.1.0", enabled: true, load: async () => () => {} }),
		),
		{ enabled: false },
	);

	const failing = page({
		listed: { safe: false, notices: [], plugins: [entry()] },
		stored: { [key]: JSON.stringify({ disabled: ["hello"] }) },
	});
	failing.host.migrateError = new Error("磁盘满");
	await failing.external.start({ toast: () => {} });
	assert.equal(failing.plugins.list().find(({ id }) => id === "hello").enabled, false, "迁移失败时旧名单里的仍按停用");
	assert.deepEqual(JSON.parse(failing.store.get(key)).disabled, ["hello"]);
	assert.ok(failing.warnings.some((line) => /没能交给主进程/.test(line)));
	assert.equal(await failing.plugins.setEnabled("hello", true), true);
	assert.deepEqual(JSON.parse(failing.store.get(key)).disabled, [], "启用后本机名单也去掉");
});

test("外部插件的 ctx.fetch 返回标准 Response、错误去掉调用说明；ctx.config 读写配置项；内置插件没有这两项", async () => {
	let captured;
	let inner;
	const { plugins, host, calls } = page({
		setup: (kernel) =>
			kernel.define({
				id: "inner",
				name: "内置",
				apply: (ctx) => {
					inner = ctx;
				},
			}),
	});
	await plugins.external({
		id: "net",
		name: "联网",
		version: "1.0.0",
		load: async () => (ctx) => {
			captured = ctx;
		},
	});
	assert.equal(inner.fetch, undefined);
	assert.equal(inner.config, undefined);
	host.fetched = {
		ok: true,
		status: 200,
		statusText: "OK",
		url: "https://api.example.com/x",
		headers: { "content-type": "text/plain" },
		body: new TextEncoder().encode("好").buffer,
	};
	const response = await captured.fetch("https://api.example.com/x", {
		method: "POST",
		headers: new Headers({ "X-Key": "1" }),
		body: new Blob(["内容"]),
	});
	// 请求头与请求体换成能跨进程传的普通对象与 ArrayBuffer。
	assert.deepEqual(plain(host.fetchInit.headers), { "x-key": "1" });
	assert.equal(new TextDecoder().decode(host.fetchInit.body), "内容");
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("content-type"), "text/plain");
	assert.equal(await response.text(), "好");
	assert.deepEqual(plain(calls.at(-1)), ["fetch", "net", "https://api.example.com/x"]);
	host.fetched = { ...host.fetched, status: 204, body: new ArrayBuffer(0) };
	assert.equal((await captured.fetch("https://api.example.com/x")).status, 204);
	host.fetchError = new Error(
		"Error invoking remote method 'flower:plugin-fetch': Error: 插件没有声明可以访问 https://x.example",
	);
	await assert.rejects(
		captured.fetch("https://x.example/"),
		(error) => error.message === "插件没有声明可以访问 https://x.example",
	);
	assert.deepEqual(plain(await captured.config.values()), { zone: "东", token: true });
	await captured.config.set("zone", "西");
	assert.deepEqual(plain(calls.at(-1)), ["setConfig", "net", "zone", "西"]);
});

test("安全启动不加载外部插件并给恢复入口；取列表出错也照样核对皮肤", async () => {
	const safe = page({ listed: { safe: true, notices: [], plugins: [entry()] } });
	const toasts = [];
	let redraws = 0;
	safe.plugins.define({ id: "watch", name: "观察", apply: (ctx) => ctx.on("plugins", () => redraws++) });
	const before = redraws;
	await safe.external.start({ toast: (text, options) => toasts.push({ text, options }) });
	assert.equal(safe.external.safe, true);
	assert.equal(redraws, before + 1, "已画好的「插件」页收到通知，补上安全启动说明");
	assert.deepEqual(plain(safe.calls), [["migrateDisabled", []], ["list"]]);
	assert.equal(
		safe.plugins.list().some(({ id }) => id === "hello"),
		false,
	);
	assert.equal(safe.theme.settled, 1);
	assert.match(toasts[0].text, /本次没有加载外部插件/);
	toasts[0].options.action.run();
	await tick();
	await tick();
	assert.deepEqual(plain(safe.calls.slice(2, 4)), [["recover"], ["list"]], "提示里的恢复在原页重新取列表");
	assert.deepEqual(plain(safe.host.reports), [[null, []]], "安全启动也报（没有随包扩展），恢复后不再报");

	const failing = page({ listed: new Error("IPC 不可用") });
	await failing.external.start({ toast() {} });
	assert.equal(failing.theme.settled, 1);
	assert.deepEqual(plain(failing.host.reports), [[null, []]], "取列表失败也报：必装扩展按没加载算，停在阻断页");
});

test("升级：新版本激活失败恢复旧版本与选中的皮肤；成功则确认；替换被离开确认取消时放弃暂存", async () => {
	const { external, plugins, host, calls, theme } = page({ listed: { safe: false, notices: [], plugins: [entry()] } });
	await external.start({ toast() {} });
	theme.use("dusk");
	host.next = entry({
		version: "2.0.0",
		stamp: "bbbbbbbbbbbb",
		manifest: undefined,
		error: "入口模块没有导出 activate(ctx)",
	});
	host.restored = entry();
	calls.length = 0;
	const failed = await external.install({ token: "t1", id: "hello" });
	assert.deepEqual(plain(failed), { ok: false, error: "入口模块没有导出 activate(ctx)", kept: "1.0.0" });
	assert.deepEqual(calls, [
		["commit", "t1"],
		["rollback", "hello"],
	]);
	assert.equal(plugins.list().find(({ id }) => id === "hello").external.version, "1.0.0");
	assert.equal(theme.skin, "dusk", "旧版本重新登记后换回原来选中的皮肤");

	host.next = entry({ version: "2.0.0", stamp: "cccccccccccc" });
	calls.length = 0;
	assert.deepEqual(plain(await external.install({ token: "t2", id: "hello" })), { ok: true, enabled: true });
	assert.deepEqual(calls, [
		["commit", "t2"],
		["finalize", "hello"],
	]);
	assert.equal(theme.registered.at(-1).css, "flower-plugin://hello/cccccccccccc/dusk.css");
	assert.equal(theme.skin, "dusk");
});

test("入口模块：导出 activate(ctx) 即按作用域登记；没导出时标红；替换被离开确认取消时不提交、放弃暂存", async () => {
	let allow = false;
	const module = (stamp) => ({
		...entry({ stamp }),
		manifest: { ...entry().manifest, renderer: "ui.mjs", styles: [], themes: [] },
	});
	sources.set(
		"flower-plugin://hello/eeeeeeeeeeee/ui.mjs",
		"export function activate(ctx) { ctx.guard.add({ name: 'v1' }); return () => { globalThis.cleaned = (globalThis.cleaned ?? 0) + 1; }; }",
	);
	sources.set("flower-plugin://hello/ffffffffffff/ui.mjs", "export const nothing = 1;");
	const guarded = [];
	const { external, plugins, host, calls } = page({
		listed: { safe: false, notices: [], plugins: [module("eeeeeeeeeeee")] },
		setup: (kernel) =>
			kernel.registry("guard", (item) => {
				guarded.push(item.name);
				return { dispose: () => guarded.splice(guarded.indexOf(item.name), 1), release: async () => allow };
			}),
	});
	await external.start({ toast() {} });
	assert.deepEqual(guarded, ["v1"]);

	host.next = module("ffffffffffff");
	calls.length = 0;
	assert.deepEqual(plain(await external.install({ token: "t3", id: "hello" })), { ok: false, cancelled: true });
	assert.deepEqual(calls, [["cancel", "t3"]]);
	assert.deepEqual(guarded, ["v1"], "取消后旧版本照常在用");

	allow = true;
	host.restored = module("eeeeeeeeeeee");
	const failed = await external.install({ token: "t4", id: "hello" });
	assert.deepEqual(plain(failed), { ok: false, error: "入口模块没有导出 activate(ctx)", kept: "1.0.0" });
	assert.equal(globalThis.cleaned, 1, "撤销旧定义时调用了收尾函数");
	assert.deepEqual(guarded, ["v1"], "恢复旧版本后重新登记");
	assert.equal(plugins.list().find(({ id }) => id === "hello").external.version, "1.0.0");
	delete globalThis.cleaned;
});

test("卸载：撤销定义并清掉停用记录与本机存储，主进程删除失败时重新定义", async () => {
	const { external, plugins, calls, store } = page({
		listed: { safe: false, notices: [], plugins: [entry()] },
		stored: { "flower.plugin.hello.count": "3", "flower.plugin.other.count": "1" },
	});
	await external.start({ toast() {} });
	calls.length = 0;
	assert.deepEqual(plain(await external.uninstall("hello")), { ok: true });
	assert.deepEqual(calls, [["uninstall", "hello"]]);
	assert.equal(store.has("flower.plugin.hello.count"), false);
	assert.equal(store.has("flower.plugin.other.count"), true);
	assert.equal(
		plugins.list().some(({ id }) => id === "hello"),
		false,
	);
	assert.deepEqual(plain(await external.uninstall("hello")), { ok: false });

	const again = page({ listed: { safe: false, notices: [], plugins: [entry()] } });
	await again.external.start({ toast() {} });
	again.host.uninstall = async () => {
		throw new Error("Error invoking remote method 'flower:plugin-uninstall': Error: 文件被占用");
	};
	assert.deepEqual(plain(await again.external.uninstall("hello")), { ok: false, error: "文件被占用" });
	assert.equal(
		again.plugins.list().some(({ id }) => id === "hello"),
		true,
	);
});

test("出错原因为空也按激活失败处理；确认写盘失败如实提示；恢复写盘失败不说「已保留」", async () => {
	sources.set("flower-plugin://hello/gggggggggggg/ui.mjs", "export function activate() { throw new Error(); }");
	const withRenderer = (stamp, version = "1.0.0") => ({
		...entry({ stamp, version }),
		manifest: { ...entry().manifest, version, renderer: "ui.mjs", styles: [], themes: [] },
	});
	const { external, plugins, host } = page({ listed: { safe: false, notices: [], plugins: [entry()] } });
	await external.start({ toast() {} });
	host.next = withRenderer("gggggggggggg", "2.0.0");
	host.restored = entry();
	const empty = await external.install({ token: "t1", id: "hello" });
	assert.deepEqual(plain(empty), { ok: false, error: "插件出错，没有给出原因", kept: "1.0.0" });

	host.finalize = async () => {
		throw new Error("Error invoking remote method 'flower:plugin-install-finalize': Error: 磁盘已满");
	};
	host.next = entry({ version: "1.5.0", stamp: "hhhhhhhhhhhh" });
	assert.deepEqual(plain(await external.install({ token: "t2", id: "hello" })), {
		ok: true,
		enabled: true,
		warning: "安装结果没能记下（磁盘已满），下次启动会恢复到 1.0.0",
	});

	host.next = withRenderer("gggggggggggg", "3.0.0");
	host.rollback = async () => {
		throw new Error("磁盘已满");
	};
	const lost = await external.install({ token: "t3", id: "hello" });
	assert.equal(lost.ok, false);
	assert.equal(lost.kept, undefined);
	assert.equal(lost.error, "插件出错，没有给出原因；恢复旧版本也失败了（磁盘已满），重启后会恢复到 1.5.0");
	// 主进程仍记着新安装：按加载失败留在列表里，不再执行代码，可以卸载。
	assert.equal(plugins.list().find(({ id }) => id === "hello").error, "插件出错，没有给出原因");

	sources.set("flower-plugin://newbie/gggggggggggg/ui.mjs", "export function activate() { throw new Error(); }");
	const fresh = page();
	await fresh.external.start({ toast() {} });
	fresh.host.next = { ...withRenderer("gggggggggggg"), id: "newbie", name: "新插件" };
	fresh.host.rollback = async () => {
		throw new Error("磁盘已满");
	};
	const kept = await fresh.external.install({ token: "t4", id: "newbie" });
	assert.equal(kept.error, "插件出错，没有给出原因；没能撤销安装记录（磁盘已满），插件仍在列表里，请卸载");
	assert.equal(fresh.plugins.list().find(({ id }) => id === "newbie").error, "插件出错，没有给出原因");
	assert.deepEqual(plain(await fresh.external.uninstall("newbie")), { ok: true }, "留在列表里的插件可以卸载");
});

test("包内路径逐段编码后拼成插件地址", async () => {
	const spaced = entry({ manifest: { ...entry().manifest, styles: ["css/a b.css", "样式/主.css"], themes: [] } });
	const { external, document } = page({ listed: { safe: false, notices: [], plugins: [spaced] } });
	await external.start({ toast() {} });
	assert.deepEqual(
		[...document.head.querySelectorAll("link[data-plugin]")].map((link) => link.getAttribute("href")),
		[
			"flower-plugin://hello/aaaaaaaaaaaa/css/a%20b.css",
			`flower-plugin://hello/aaaaaaaaaaaa/${encodeURIComponent("样式")}/${encodeURIComponent("主.css")}`,
		],
	);
});

test("卸载失败保持原来的停用状态、不执行插件代码；成功后忘掉启停，同 id 再装按主进程给的", async () => {
	const { external, plugins, host, document } = page({
		listed: { safe: false, notices: [], plugins: [entry({ enabled: false })] },
	});
	await external.start({ toast() {} });
	host.uninstall = async () => {
		throw new Error("文件被占用");
	};
	assert.deepEqual(plain(await external.uninstall("hello")), { ok: false, error: "文件被占用" });
	assert.equal(plugins.list().find(({ id }) => id === "hello").enabled, false);
	assert.equal(document.head.querySelectorAll("link[data-plugin]").length, 0, "停用的插件没有被激活");
	host.uninstall = async () => {};
	assert.deepEqual(plain(await external.uninstall("hello")), { ok: true });
	assert.deepEqual(
		plain(await plugins.external({ id: "hello", name: "问候", version: "1.0.0", load: async () => () => {} })),
		{ enabled: true },
	);
});

test("启动加载与安装串行：启动还在取列表时开始升级，等旧版本登记完再替换；路径逐段编码", async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const slow = entry({ manifest: { ...entry().manifest, styles: ["css/a b.css"], themes: [] } });
	const { external, plugins, host, calls, document } = page({
		listed: async () => {
			await gate;
			return { safe: false, notices: [], plugins: [slow] };
		},
	});
	const starting = external.start({ toast() {} });
	host.next = entry({ version: "2.0.0", stamp: "iiiiiiiiiiii" });
	const installing = external.install({ token: "t1", id: "hello" });
	await tick();
	assert.deepEqual(plain(calls), [["migrateDisabled", []], ["list"]], "安装排在启动加载之后");
	release();
	await starting;
	assert.deepEqual(plain(await installing), { ok: true, enabled: true });
	assert.deepEqual(calls.slice(-2), [
		["commit", "t1"],
		["finalize", "hello"],
	]);
	assert.equal(plugins.list().find(({ id }) => id === "hello").external.version, "2.0.0");
	assert.equal(document.head.querySelectorAll('link[href*="a%20b.css"]').length, 0, "旧版本的样式表已撤下");
});

test("安全启动后在原页恢复：不重新加载页面，加载外部插件并去掉安全启动说明", async () => {
	let safe = true;
	const { external, plugins, calls, theme } = page({
		listed: () => ({ safe, notices: [], plugins: [entry()] }),
	});
	await external.start({ toast() {} });
	assert.equal(external.safe, true);
	safe = false;
	await external.recover();
	assert.deepEqual(plain(calls), [
		["migrateDisabled", []],
		["list"],
		["recover"],
		["list"],
		["loading", true],
		["loading", false],
	]);
	assert.equal(external.safe, false);
	assert.equal(
		plugins.list().some(({ id }) => id === "hello"),
		true,
	);
	assert.equal(theme.settled, 2);
	await external.recover();
	assert.equal(calls.filter(([name]) => name === "recover").length, 1, "已恢复后不再重复");
});

test("开发中的插件：文件变了按新标识重新定义、皮肤选择保持；首次加载出错也留着等改好；已安装的插件不受变化通知影响", async () => {
	const dev = (stamp, fields = {}) => entry({ stamp, dev: true, path: "D:/dev/hello", ...fields });
	const { external, plugins, host, push, theme } = page({
		listed: { safe: false, notices: [], plugins: [dev("dev-00000001")] },
	});
	await external.start({ toast() {} });
	assert.equal(plugins.list().find(({ id }) => id === "hello").external.dev, true);
	theme.use("dusk");
	push({ kind: "plugin-changed", plugin: dev("dev-00000002", { version: "1.0.1" }) });
	await tick();
	await tick();
	await tick();
	assert.equal(plugins.list().find(({ id }) => id === "hello").external.version, "1.0.1");
	assert.equal(theme.registered.at(-1).css, "flower-plugin://hello/dev-00000002/dusk.css");
	assert.equal(theme.skin, "dusk");
	push({
		kind: "plugin-changed",
		plugin: dev("dev-00000003", { manifest: undefined, error: "flower-plugin.json 不是有效的 JSON" }),
	});
	await tick();
	await tick();
	await tick();
	assert.equal(plugins.list().find(({ id }) => id === "hello").error, "flower-plugin.json 不是有效的 JSON");

	host.next = { ...dev("dev-00000004"), id: "fresh", name: "新开发", manifest: undefined, error: "入口出错" };
	assert.deepEqual(plain(await external.install({ token: "t1", id: "fresh" })), {
		ok: true,
		enabled: false,
		warning: "加载失败（入口出错），改好文件后会自动重新加载",
	});
	assert.equal(plugins.list().find(({ id }) => id === "fresh").error, "入口出错", "出错的开发中插件留在列表里");

	const installed = page({ listed: { safe: false, notices: [], plugins: [entry()] } });
	await installed.external.start({ toast() {} });
	installed.push({ kind: "plugin-changed", plugin: dev("dev-00000005", { version: "9.9.9" }) });
	await tick();
	await tick();
	assert.equal(installed.plugins.list().find(({ id }) => id === "hello").external.version, "1.0.0");
});

test("开发重载：连续多次改动只重载最新一次；清单写坏期间记住选中的皮肤，修好后换回", async () => {
	const dev = (stamp, fields = {}) => entry({ stamp, dev: true, path: "D:/dev/hello", ...fields });
	const { external, plugins, push, theme, skins, host } = page({
		listed: { safe: false, notices: [], plugins: [dev("dev-00000001")] },
	});
	await external.start({ toast() {} });
	theme.use("dusk");
	const before = skins.length;
	push({ kind: "plugin-changed", plugin: dev("dev-00000002", { version: "1.0.1" }) });
	push({ kind: "plugin-changed", plugin: dev("dev-00000003", { version: "1.0.2" }) });
	push({ kind: "plugin-changed", plugin: dev("dev-00000004", { version: "1.0.3" }) });
	for (let index = 0; index < 6; index++) await tick();
	assert.equal(plugins.list().find(({ id }) => id === "hello").external.version, "1.0.3");
	assert.equal(skins.length - before, 1, "排队期间的旧改动跳过，只激活了最新一次");
	assert.deepEqual(
		theme.registered.map(({ css }) => css),
		["flower-plugin://hello/dev-00000004/dusk.css"],
	);

	push({
		kind: "plugin-changed",
		plugin: dev("dev-00000005", { manifest: undefined, error: "flower-plugin.json 不是有效的 JSON" }),
	});
	for (let index = 0; index < 4; index++) await tick();
	assert.equal(theme.skin, "flower");
	push({ kind: "plugin-changed", plugin: dev("dev-00000006") });
	for (let index = 0; index < 4; index++) await tick();
	assert.equal(theme.skin, "dusk", "清单修好后换回原来选中的皮肤");

	// 清单写坏时移除：待恢复的皮肤一起作废，重新加载同 id 的插件后不会自动换回。
	push({ kind: "plugin-changed", plugin: dev("dev-00000007", { manifest: undefined, error: "坏了" }) });
	for (let index = 0; index < 4; index++) await tick();
	assert.equal(theme.skin, "flower");
	assert.deepEqual(plain(await external.uninstall("hello")), { ok: true });
	host.next = dev("dev-00000008");
	await external.install({ token: "t1", id: "hello" });
	push({ kind: "plugin-changed", plugin: dev("dev-00000009") });
	for (let index = 0; index < 4; index++) await tick();
	assert.equal(theme.skin, "flower");
});

test("随安装包提供的扩展：安全启动也加载且不写加载标记、排在用户插件前；不能停用或撤销，停用记录忽略；只有它的 ctx 有 invoke", async () => {
	const bundled = {
		id: "corp",
		name: "企业扩展",
		version: "1.0.0",
		stamp: "bundled-1.0.0",
		bundled: true,
		manifest: {
			id: "corp",
			name: "企业扩展",
			version: "1.0.0",
			flower: "1.0",
			renderer: "ui.mjs",
			styles: [],
			themes: [],
		},
	};
	sources.set(
		"flower-plugin://corp/bundled-1.0.0/ui.mjs",
		"export function activate(ctx) { globalThis.corpContext = ctx; }",
	);
	const invalid = {
		id: "Bad Name",
		name: "Bad Name",
		version: "",
		stamp: "bundled-0",
		bundled: true,
		error: "扩展目录名「Bad Name」不是合法的插件 id",
	};
	const view = page({
		listed: {
			safe: true,
			notices: [],
			plugins: [
				invalid,
				{ ...invalid, id: "models", name: "模型扩展", error: "id「models」与内置插件或随安装包提供的扩展重名" },
				bundled,
				entry(),
			],
		},
		stored: { "flower.desktop.plugins.v1": JSON.stringify({ disabled: ["corp"] }) },
	});
	let builtinInvoke = "未调用";
	// 与内置插件重名的随包扩展：列表里有同 id 的内置插件，但它自己没定义上，同样要提示。
	view.plugins.define({ id: "models", name: "模型", apply() {} });
	view.plugins.define({
		id: "watch",
		name: "观察",
		apply: (ctx) => {
			builtinInvoke = ctx.invoke;
		},
	});
	const toasts = [];
	await view.external.start({ toast: (text, options) => toasts.push({ text, tone: options?.tone }) });
	assert.deepEqual(
		plain(view.calls),
		// 旧名单里的随包扩展 id 一并交给主进程（主进程只认外部插件，忽略它）。
		[["migrateDisabled", ["corp"]], ["list"]],
		"随安装包提供的扩展不写加载标记，安全启动时用户插件不加载",
	);
	// 内核不收的定义（id 不合法）在「插件」页里看不到，改用提示说明主进程给的原因。
	// 第三条是安全启动的说明。
	assert.deepEqual(toasts.slice(0, 2), [
		{ text: "随安装包提供的扩展「Bad Name」未能加载：扩展目录名「Bad Name」不是合法的插件 id", tone: "error" },
		{ text: "随安装包提供的扩展「模型扩展」未能加载：id「models」与内置插件或随安装包提供的扩展重名", tone: "error" },
	]);
	const corp = view.plugins.list().find(({ id }) => id === "corp");
	assert.deepEqual(plain(corp), {
		id: "corp",
		name: "企业扩展",
		basic: true,
		enabled: true,
		external: { version: "1.0.0", dev: false, bundled: true, description: "", kinds: ["界面"] },
	});
	assert.equal(
		view.plugins.list().some(({ id }) => id === "hello"),
		false,
	);
	assert.equal(await view.plugins.setEnabled("corp", false), false);
	assert.equal(await view.plugins.undefine("corp"), false);
	assert.equal(builtinInvoke, undefined, "内置插件与用户插件的 ctx 没有 invoke");

	const ctx = globalThis.corpContext;
	assert.equal(await ctx.invoke("status", 1, { a: 2 }), "结果");
	assert.deepEqual(plain(view.calls.at(-1)), ["invoke", "corp", "status", [1, { a: 2 }]]);
	view.host.invokeError = new Error("Error invoking remote method 'flower:extension-invoke': Error: 缺少令牌");
	await assert.rejects(ctx.invoke("save"), (error) => error.message === "缺少令牌");
});

test("页面工具：登记后把描述整份交给主进程，按调用执行并交回整理过的结果；取消即中止不再交回；撤下交空列表；内置插件不能登记", async () => {
	const tick = () => new Promise((resolve) => setImmediate(resolve));
	let inner;
	const { plugins, calls, push } = page({
		setup: (kernel) =>
			kernel.define({
				id: "inner",
				name: "内置",
				apply: (ctx) => {
					inner = ctx;
				},
			}),
	});
	assert.throws(() => inner.tools.register({ name: "x", description: "x", run() {} }), /只有外部插件可以登记工具/);
	let release;
	const seen = [];
	await plugins.external({
		id: "kit",
		name: "工具箱",
		version: "1.0.0",
		load: async () => (ctx) => {
			ctx.tools.register({
				name: "lookup",
				description: "查询",
				readOnly: true,
				timeout: 30,
				run: async (input, { signal, session }) => {
					seen.push([input, session]);
					if (input.slow)
						await new Promise((resolve, reject) => {
							release = resolve;
							signal.addEventListener("abort", () => reject(signal.reason), { once: true });
						});
					if (input.fail) throw new Error("查不到");
					return input.object ? { content: [{ type: "text", text: "对象" }], isError: false } : `订单 ${input.id}`;
				},
			});
			assert.throws(() => ctx.tools.register({ name: "lookup", description: "重复", run() {} }), /已登记/);
			assert.throws(() => ctx.tools.register({ name: "Bad", description: "x", run() {} }), /工具名只能用/);
			assert.throws(() => ctx.tools.register({ name: "slow", description: "x", timeout: 0, run() {} }), /1～600 秒/);
		},
	});
	await tick();
	const published = plain(calls.filter(([kind]) => kind === "tools"));
	const { instance } = published[0][2][0];
	assert.deepEqual(published, [
		[
			"tools",
			"kit",
			[{ name: "lookup", description: "查询", readOnly: true, timeout: 30, instance: published[0][2][0].instance }],
		],
	]);

	push({
		kind: "plugin-tool-call",
		callId: "c1",
		id: "kit",
		name: "lookup",
		instance,
		input: { id: "A1" },
		session: "s1",
	});
	await tick();
	assert.deepEqual(plain(calls.at(-1)), ["toolResult", "c1", { content: [{ type: "text", text: "订单 A1" }] }]);
	assert.deepEqual(plain(seen[0]), [{ id: "A1" }, "s1"]);
	push({
		kind: "plugin-tool-call",
		callId: "c2",
		id: "kit",
		name: "lookup",
		instance,
		input: { fail: true },
		session: "s1",
	});
	await tick();
	assert.deepEqual(plain(calls.at(-1)), [
		"toolResult",
		"c2",
		{ content: [{ type: "text", text: "查不到" }], isError: true },
	]);
	push({ kind: "plugin-tool-call", callId: "c3", id: "kit", name: "missing", input: {}, session: "s1" });
	await tick();
	assert.equal(plain(calls.at(-1))[2].isError, true);
	// 主进程按旧登记审批的调用（期间重新登记过）：不执行当前代码。
	const ran = seen.length;
	push({
		kind: "plugin-tool-call",
		callId: "c5",
		id: "kit",
		name: "lookup",
		instance: instance + 100,
		input: {},
		session: "s1",
	});
	await tick();
	assert.deepEqual(plain(calls.at(-1)), [
		"toolResult",
		"c5",
		{ content: [{ type: "text", text: "插件工具已更新，请重试" }], isError: true },
	]);
	assert.equal(seen.length, ran);

	push({
		kind: "plugin-tool-call",
		callId: "c4",
		id: "kit",
		name: "lookup",
		instance,
		input: { slow: true },
		session: "s1",
	});
	await tick();
	const before = calls.length;
	push({ kind: "plugin-tool-cancel", callId: "c4" });
	await tick();
	release?.();
	await tick();
	assert.equal(calls.length, before, "取消后不再交回结果");

	assert.equal(await plugins.setEnabled("kit", false), true);
	await tick();
	assert.deepEqual(plain(calls.filter(([kind]) => kind === "tools").at(-1)), ["tools", "kit", []]);
});

test("企业策略：强制停用的内置功能不激活、不能启用、列表标 locked；不允许页面代码时用户插件只加载样式与皮肤，随包扩展照常运行入口模块", async () => {
	let applied = 0;
	const code = { ...entry().manifest, renderer: "ui.mjs" };
	globalThis.qaPolicyRan = [];
	for (const [id, stamp] of [
		["hello", "aaaaaaaaaaaa"],
		["corp", "bundled-1.0.0"],
	])
		sources.set(
			`flower-plugin://${id}/${stamp}/ui.mjs`,
			`export function activate() { globalThis.qaPolicyRan.push(${JSON.stringify(id)}); }`,
		);
	const listed = {
		safe: false,
		notices: [],
		plugins: [
			entry({
				id: "corp",
				name: "企业",
				stamp: "bundled-1.0.0",
				bundled: true,
				manifest: { ...code, id: "corp", name: "企业", themes: [] },
			}),
			entry({ manifest: code }),
		],
	};
	const { external, plugins, document, host } = page({
		listed,
		policy: { disabled: ["update"], plugins: { allowInstall: true, allowPageCode: false }, load: 7 },
		setup: (kernel) =>
			kernel.define({
				id: "update",
				name: "应用更新",
				apply: () => {
					applied++;
				},
			}),
	});
	assert.equal(applied, 0, "强制停用的不激活");
	assert.deepEqual(plain(plugins.list().find(({ id }) => id === "update")), {
		id: "update",
		name: "应用更新",
		basic: false,
		enabled: false,
		locked: true,
	});
	assert.equal(await plugins.setEnabled("update", true), false);
	assert.equal(applied, 0);
	await external.start({ toast() {} });
	for (let tries = 0; tries < 100 && !globalThis.qaPolicyRan.length; tries++) await tick();
	assert.deepEqual(globalThis.qaPolicyRan, ["corp"], "只有随包扩展的入口模块运行");
	assert.deepEqual(plain(host.reports), [[7, [{ id: "corp" }]]], "随包扩展的结果带加载序号报给主进程，只报一次");
	const hello = plugins.list().find(({ id }) => id === "hello");
	assert.deepEqual([hello.enabled, hello.error], [true, undefined]);
	assert.ok(document.head.querySelector('link[href="flower-plugin://hello/aaaaaaaaaaaa/ui.css"]'), "样式表照常");
	delete globalThis.qaPolicyRan;
});
