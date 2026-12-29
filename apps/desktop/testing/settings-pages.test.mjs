import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import assert from "./dom-assert.mjs";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * 用真实页面结构载入管理页与要测的设置页脚本，不载入 renderer.js。
 * @param {{scripts?: string[], policy?: object}} [options] 另外载入的脚本与企业策略
 * @returns {object} 页面、内核与按 ID 取元素的方法
 */
function page({ scripts = [], policy } = {}) {
	const { window, document } = parseHTML(read("index.html"));
	const store = new Map();
	window.localStorage = {
		getItem: (key) => store.get(key) ?? null,
		setItem: (key, value) => store.set(key, String(value)),
		removeItem: (key) => store.delete(key),
	};
	window.flowerTheme = { register: () => () => {} };
	window.flowerSelect = { mirror: () => () => {} };
	if (policy) window.flower = { policy };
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
		matchMedia: () => ({ matches: true }),
	};
	for (const path of [
		"ui/foundation.js",
		"ui/kernel/plugins.js",
		"ui/management.js",
		"ui/kernel/parts.js",
		"ui/kernel/slots.js",
		"ui/kernel/views.js",
		"ui/plugins/extensions/plugin.js",
		"ui/plugins/usage/plugin.js",
		"ui/plugins/web/plugin.js",
		...scripts,
	])
		runInNewContext(read(path), scope);
	const { element, toggle, icon, button, group, row } = window.flowerUI;
	window.flowerPlugins.activate({
		state: () => ({}),
		host: {},
		actions: {},
		components: { element, toggle, icon, button, group, row },
	});
	return {
		window,
		document,
		plugins: window.flowerPlugins,
		management: window.flowerManagement,
		by: (id) => document.getElementById(id),
	};
}

/** 造一条按模型的用量。@param {string} model 模型 @param {number} input 输入 @param {object} costs 花费 @param {object} [rest] 其余字段 @returns {object} 一行 */
const used = (model, input, costs, rest = {}) => ({
	model,
	service: "网关",
	calls: 2,
	input,
	cacheRead: 0,
	cacheWrite: 0,
	output: 0,
	costs,
	...rest,
});
const dayAgo = (count) => new Date().setHours(12, 0, 0, 0) - count * 86_400_000;

/** 打开用量页。@param {object} stats 统计结果 @param {object} [policy] 企业策略 @returns {Promise<object>} 页面 */
async function usagePage(stats, policy) {
	const built = page({ scripts: ["ui/usage-format.js", "ui/usage.js"], policy });
	const asked = [];
	built.window.createUsagePage({
		usageStats: async (range) => {
			asked.push(range);
			return typeof stats === "function" ? stats(range) : stats;
		},
	});
	await built.management.show("usage");
	await settle();
	return { ...built, asked };
}

test("用量页：合计写花费、tokens、调用与缓存命中，平均按有记录的天数算；柱状图刻度取整、最高一根标数值", async () => {
	const { document, by, asked } = await usagePage({
		// 三天前才开始记录：近 7 天的平均除以 4 天，不除以 7。
		since: dayAgo(3),
		tokens: 40_000,
		costs: [{ currency: "USD", amount: 2 }],
		series: [0, 0, 0, 5000, 0, 23_000, 12_000].map((tokens, index) => ({ label: `12-${20 + index}`, tokens })),
		models: [
			used("m-a", 10_000, { USD: 0.5 }, { cacheRead: 10_000 }),
			used("m-b", 20_000, { USD: 1.5 }),
			used("m-c", 0, {}, { calls: 1 }),
		],
	});
	assert.deepEqual(asked, ["7d"]);
	const totals = [...by("usage-totals").querySelectorAll(".usage-total")].map((node) =>
		[...node.children].map((child) => child.textContent),
	);
	assert.deepEqual(totals, [
		["近 7 天花费", "$2.00", "按公开标价或手动单价估算"],
		["tokens", "4 万", "平均每天 1 万"],
		["模型调用", "5 次", "平均每天 1 次"],
		["缓存命中", "25%", "", "命中的部分更便宜"],
	]);
	assert.deepEqual(
		[...document.querySelectorAll(".usage-grid span")].map((node) => node.textContent),
		["0", "1 万", "2 万", "3 万"],
	);
	const bars = [...document.querySelectorAll(".usage-bar")];
	assert.equal(bars.length, 7);
	assert.deepEqual(
		bars.map((bar) => bar.querySelector(".usage-bar-peak")?.textContent ?? ""),
		["", "", "", "", "", "2.3 万", ""],
	);
	assert.equal(bars.at(-1).getAttribute("aria-label"), "今天，12,000 tokens");
	assert.deepEqual(
		bars.map((bar) => bar.getAttribute("tabindex")),
		["-1", "-1", "-1", "-1", "-1", "-1", "0"],
		"整张图只占一个 Tab 停靠点",
	);
	// 只有一种币种：按花费排序与占比；没有单价的写明。
	assert.deepEqual(
		[...by("usage-shares").children].map((row) => [
			row.querySelector(".usage-model").textContent,
			row.querySelector(".usage-share-bar .usage-service").textContent,
			row.querySelector(".usage-share-cost").textContent,
		]),
		[
			["m-b", "2 万 tokens，占花费 75%", "$1.50"],
			["m-a", "2 万 tokens，占花费 25%", "$0.500"],
			["m-c", "0 tokens，没有单价", "—"],
		],
	);
	assert.equal(by("usage-table-scroll").hidden, true);
	by("usage-view").click();
	assert.equal(by("usage-table-scroll").hidden, false);
	assert.equal(by("usage-shares").hidden, true);
	assert.equal(by("usage-models").children.length, 3);
});

test("用量页：美元与人民币并存时分两行、占比改按 tokens；企业策略指定币种后合成一个数并写明汇率", async () => {
	const stats = {
		since: dayAgo(0),
		tokens: 40_000,
		costs: [
			{ currency: "USD", amount: 1 },
			{ currency: "CNY", amount: 0.7 },
		],
		models: [used("m-a", 10_000, { USD: 1 }), used("m-b", 30_000, { CNY: 0.7 })],
	};
	const open = await usagePage(stats);
	const spent = (built) =>
		[...built.by("usage-totals").firstElementChild.querySelectorAll(".usage-money")].map((node) => node.textContent);
	const shares = (built) =>
		[...built.document.querySelectorAll(".usage-share-bar .usage-service")].map((node) => node.textContent);
	assert.deepEqual(spent(open), ["$1.00美元", "¥0.700人民币"]);
	assert.deepEqual(shares(open), ["3 万 tokens，占 tokens 75%", "1 万 tokens，占 tokens 25%"]);
	const unified = await usagePage(stats, { usage: { currency: "CNY", rate: 7.3 } });
	assert.deepEqual(spent(unified), ["¥8.00"]);
	assert.match(unified.by("usage-totals").firstElementChild.textContent, /按 1 美元 = 7\.3 元折算/);
	assert.deepEqual(shares(unified), ["1 万 tokens，占花费 91%", "3 万 tokens，占花费 9%"]);
	assert.doesNotMatch(unified.document.getElementById("usage-settings").textContent, /\$/);
	// 企业用积分时不出现金额，占比不变。
	const usage = { currency: "CNY", rate: 7.3, points: { name: "积分", per: 100 } };
	const scored = await usagePage(stats, { usage });
	assert.deepEqual(spent(scored), ["800 积分"]);
	assert.match(scored.by("usage-totals").firstElementChild.textContent, /按模型单价估算/);
	assert.doesNotMatch(
		scored.document.getElementById("usage-settings").textContent,
		/100 积分| = /,
		"换算比例不给用户看",
	);
	assert.deepEqual(shares(scored), shares(unified));
	assert.doesNotMatch(scored.document.getElementById("usage-settings").textContent, /[$¥]/);
	const { money, costs } = scored.window.flowerUsage;
	assert.deepEqual(
		[0, 0.004, 0.126, 3.24, 1234.5].map((amount) => money(amount, "积分")),
		["0 积分", "<0.01 积分", "0.13 积分", "3.2 积分", "1,235 积分"],
	);
	assert.equal(costs({ USD: 0.01 }), "7.3 积分");
	assert.equal(money(0.5, "USD"), "$0.500", "模型单价的说明仍按标价");
});

test("用量页：切回窗口而数据没变时不重画，正在看的柱条与焦点不丢", async () => {
	let tokens = 100;
	const { window, by, document } = await usagePage(() => ({
		since: dayAgo(1),
		tokens,
		costs: [],
		series: [
			{ label: "12-25", tokens: 0 },
			{ label: "12-26", tokens },
		],
		models: [used("m", tokens, {})],
	}));
	assert.match(by("usage-totals").textContent, /用到的模型都没有单价/);
	const bar = document.querySelector(".usage-bar");
	window.dispatchEvent(new window.Event("focus"));
	await settle();
	assert.ok(document.querySelector(".usage-bar") === bar);
	tokens = 200;
	window.dispatchEvent(new window.Event("focus"));
	await settle();
	assert.ok(document.querySelector(".usage-bar") !== bar);
});

test("用量页：插件加的内容按顺序排在合计下面，停用即移除；别的页面与出错的 render 登记失败、不留空块", async () => {
	const { by, plugins } = page();
	const extra = by("usage-extra");
	const ended = [];
	plugins.define({
		id: "qa-wallet",
		name: "余额",
		apply(ctx) {
			for (const [id, order] of [
				["later", 20],
				["first", 10],
			])
				ctx.settings.addSection({
					page: "usage",
					id,
					order,
					render(el) {
						el.append(ctx.components.element("p", "", id));
						return () => ended.push(id);
					},
				});
		},
	});
	assert.equal(extra.textContent, "firstlater");
	for (const [id, item, message] of [
		["qa-page", { page: "models", id: "x", render() {} }, /设置页「models」不能加内容，可以加的有：usage/],
		["qa-render", { page: "usage", id: "x" }, /要提供 render/],
		[
			"qa-throw",
			{
				page: "usage",
				id: "x",
				render() {
					throw new Error("画不出来");
				},
			},
			/画不出来/,
		],
	]) {
		plugins.define({ id, name: id, apply: (ctx) => ctx.settings.addSection(item) });
		assert.match(plugins.list().find((plugin) => plugin.id === id).error, message);
	}
	assert.equal(extra.children.length, 2);
	assert.equal(await plugins.setEnabled("qa-wallet", false), true);
	assert.equal(extra.children.length, 0);
	assert.deepEqual(ended.sort(), ["first", "later"]);
});

/** 打开联网页。@param {object} [initial] 已保存的设置 @param {object} [state] 工作台状态 @returns {Promise<object>} 页面与保存记录 */
async function webPage(initial = {}, state = {}) {
	const built = page({ scripts: ["ui/web-settings.js"] });
	// linkedom 的下拉没有可写的 value，换成普通属性。
	for (const id of ["web-search-service", "web-search-model"])
		Object.defineProperty(built.by(id), "value", { value: "", writable: true });
	let saved = {
		mode: "service",
		provider: "tavily",
		model: null,
		ready: true,
		configured: {},
		encryption: true,
		...initial,
	};
	const calls = [];
	built.window.createWebSettings(
		{
			webSearchSettings: async () => saved,
			state: async () => ({
				modelSettings: { id: "s-1", name: "DeepSeek", modelId: "m" },
				modelServices: [{ id: "s-1", name: "DeepSeek", nativeSearch: true, modelId: "m", models: [{ id: "m" }] }],
				webSearch: { native: true },
				...state,
			}),
			setWebMode: async (mode) => {
				saved = { ...saved, mode };
				return saved;
			},
			saveWebSearch: async (input) => {
				calls.push(input);
				await built.hold;
				if (input.key === "坏") throw new Error("Error invoking remote method 'save-web-search': Error: Key 太长。");
				saved = {
					...saved,
					provider: input.provider,
					model: input.model ?? saved.model,
					configured: { ...saved.configured, ...(input.key && { [input.provider]: true }) },
				};
				return saved;
			},
			testNativeSearch: async () => ({ result: "confirmed", ms: 1500 }),
		},
		{ confirm: async () => true },
	);
	await built.management.show("web");
	await settle();
	const option = (id) => built.document.querySelector(`input[name="web-provider"][value="${id}"]`);
	// 直接加在 built 上而不是复制一份：保存函数读的是 built.hold，用例要写到同一个对象才拦得住保存。
	return Object.assign(built, {
		calls,
		option,
		/** 让之后的保存停在半路。@returns {() => Promise<void>} 放行并等页面处理完 */
		holdSaves() {
			let release;
			built.hold = new Promise((resolve) => {
				release = resolve;
			});
			return async () => {
				release();
				await settle();
			};
		},
		async choose(id) {
			for (const input of built.document.querySelectorAll('input[name="web-provider"]')) input.checked = false;
			option(id).checked = true;
			option(id).dispatchEvent(new built.window.Event("change"));
			await settle();
		},
	});
}

test("联网页：只展开当前方式要设的内容；常用三家列成卡片，其余收起，正在用的在其中时展开", async () => {
	const { document, by, window } = await webPage();
	const ids = (host) => [...by(host).querySelectorAll("input")].map(({ value }) => value);
	assert.deepEqual(ids("web-provider-main"), ["baidu", "bocha", "zhipu"]);
	assert.deepEqual(ids("web-provider-rest"), ["langsearch", "tavily", "exa", "brave", "model"]);
	assert.equal(by("web-provider-more").open, true);
	assert.equal(by("web-search-form").hidden, false);
	assert.equal(by("web-native").hidden, true);
	const native = document.querySelector('input[name="web-mode"][value="native"]');
	native.checked = true;
	native.dispatchEvent(new window.Event("change"));
	await settle();
	assert.equal(by("web-search-form").hidden, true);
	assert.equal(by("web-native").hidden, false);
	assert.equal(by("web-native-title").textContent, "由「DeepSeek」去搜");
	by("web-native-test").click();
	await settle();
	assert.equal(by("web-native-title").textContent, "「DeepSeek」可以搜索");
});

test("联网页：能直接用的服务即选即存；缺 Key 的先填写，保存前仍用原来的并计入离开确认；保存失败留在原处", async () => {
	const { by, calls, choose, option, management, window } = await webPage({ configured: { bocha: true } });
	await choose("bocha");
	assert.deepEqual(plain(calls), [{ provider: "bocha" }]);
	assert.equal(by("web-search-status").textContent, "已保存，改用「博查」。");
	assert.equal(by("web-provider-more").open, false, "选了上面的卡片就收起");
	assert.match(option("bocha").parentElement.textContent, /正在用/);
	await choose("baidu");
	assert.equal(calls.length, 1, "还没填 Key，不保存");
	assert.equal(by("web-search-status").textContent, "填好 Key 并保存后启用，现在仍用「博查」。");
	assert.equal(by("web-search-key-label").textContent, "「百度千帆」的 API Key");
	assert.match(option("bocha").parentElement.textContent, /正在用/);
	by("web-search-form").dispatchEvent(new window.Event("submit"));
	await settle();
	assert.equal(calls.length, 1, "空着 Key 不能保存成用不了的服务");
	assert.equal(by("web-search-status").textContent, "请先填 API Key。");
	by("web-search-key").value = "坏";
	by("web-search-form").dispatchEvent(new window.Event("submit"));
	await settle();
	assert.equal(by("web-search-status").textContent, "Key 太长。");
	assert.equal(option("baidu").checked, true);
	// 选了还没保存：离开先确认，取消则留在本页。
	const asked = [];
	management.useConfirm(async (title) => {
		asked.push(title);
		return false;
	});
	assert.equal(await management.leave(false), false);
	assert.deepEqual(asked, ["放弃未保存的修改？"]);
	assert.equal(management.current(), "web");
});

test("联网页：保存返回前又选了别的，新的选择和正在填的 Key 都保留，只更新正在用哪个", async () => {
	const { by, calls, choose, option, holdSaves } = await webPage({ configured: { bocha: true } });
	const release = holdSaves();
	await choose("bocha");
	assert.equal(calls.length, 1);
	assert.match(option("tavily").parentElement.textContent, /正在用/, "保存还没返回");
	await choose("baidu");
	by("web-search-key").value = "bce-填到一半";
	await release();
	assert.equal(option("baidu").checked, true);
	assert.equal(by("web-search-key").value, "bce-填到一半");
	assert.equal(by("web-search-key-label").textContent, "「百度千帆」的 API Key");
	assert.match(option("bocha").parentElement.textContent, /正在用/);
	assert.equal(by("web-search-status").textContent, "填好 Key 并保存后启用，现在仍用「博查」。");
});

test("联网页：保存返回前又选回原来的服务，最终用的就是原来那个", async () => {
	const { by, calls, choose, option, holdSaves } = await webPage({ configured: { bocha: true } });
	const release = holdSaves();
	await choose("bocha");
	await choose("tavily");
	assert.deepEqual(plain(calls), [{ provider: "bocha" }, { provider: "tavily" }]);
	await release();
	assert.equal(option("tavily").checked, true);
	assert.match(option("tavily").parentElement.textContent, /正在用/);
	assert.equal(by("web-search-status").textContent, "已保存，改用「Tavily」。");
	// 都保存完了，再点正在用的那个不用再存一次。
	await choose("tavily");
	assert.equal(calls.length, 2);
});

test("联网页：保存返回前又换了代搜模型或又填了 Key，后来改的算还没保存，离开先确认", async () => {
	const service = { id: "s-1", name: "DeepSeek", nativeSearch: true, modelId: "m", models: [{ id: "m" }, { id: "m2" }] };
	const { by, calls, holdSaves, management, window, choose } = await webPage(
		{ provider: "model", model: { serviceId: "s-1", modelId: "m2" } },
		{ modelServices: [service] },
	);
	const submit = () => by("web-search-form").dispatchEvent(new window.Event("submit"));
	let asked = 0;
	management.useConfirm(async () => {
		asked += 1;
		return false;
	});
	by("web-search-model").value = "m";
	let release = holdSaves();
	submit();
	by("web-search-model").value = "m2";
	await release();
	assert.deepEqual(plain(calls), [{ provider: "model", model: { serviceId: "s-1", modelId: "m" } }]);
	assert.equal(by("web-search-status").textContent, "刚才的已保存，后来改的还没保存。");
	assert.equal(await management.leave(false), false);
	assert.equal(asked, 1);
	await choose("baidu");
	by("web-search-key").value = "第一个";
	release = holdSaves();
	submit();
	by("web-search-key").value = "第二个";
	await release();
	assert.equal(by("web-search-key").value, "第二个", "正在填的不能被清掉");
	assert.equal(await management.leave(false), false);
	assert.equal(asked, 2);
	submit();
	await settle();
	assert.equal(calls.at(-1).key, "第二个");
	assert.equal(by("web-search-key").value, "");
	assert.equal(await management.leave(false), true, "都保存了就不再问");
	assert.equal(asked, 2);
});

test("联网页：只允许代搜且没选过模型时写「还没选模型」；下拉自动落在第一个上不算改动", async () => {
	const { by, option, management } = await webPage({ provider: "model", ready: false, providers: ["model"] });
	assert.match(option("model").parentElement.textContent, /还没选模型/);
	assert.equal(by("web-search-service").value, "s-1");
	management.useConfirm(async () => assert.fail("没改过东西，不该问要不要放弃"));
	assert.equal(await management.show("usage"), true);
});

test("联网页：保存过的代搜模型后来不支持自带搜索：标出来要重选，不悄悄换成别的；没动过不问，选好保存才恢复", async () => {
	const models = [{ id: "m", webSearch: false }, { id: "m2" }];
	const { by, calls, option, management, window } = await webPage(
		{ provider: "model", model: { serviceId: "s-1", modelId: "m" } },
		{ modelServices: [{ id: "s-1", name: "公司模型", nativeSearch: true, modelId: "m2", models }] },
	);
	assert.equal(by("web-search-model").value, "");
	assert.deepEqual(
		[...by("web-search-model").children].map(({ textContent }) => textContent),
		["重新选择模型", "m2"],
	);
	assert.match(option("model").parentElement.textContent, /要重选模型/);
	assert.match(by("web-search-status").textContent, /「m」不支持自带搜索/);
	let asked = 0;
	management.useConfirm(async () => {
		asked += 1;
		return false;
	});
	by("web-search-model").value = "m2";
	assert.equal(await management.leave(false), false);
	assert.equal(asked, 1, "选了还没保存");
	by("web-search-form").dispatchEvent(new window.Event("submit"));
	await settle();
	assert.deepEqual(plain(calls), [{ provider: "model", model: { serviceId: "s-1", modelId: "m2" } }]);
	assert.match(option("model").parentElement.textContent, /正在用/);
	assert.equal(await management.leave(false), true);
	assert.equal(asked, 1);
});

test("联网页：企业策略限定服务时只列允许的，不出现「更多服务」", async () => {
	const { by, option } = await webPage({
		provider: "baidu",
		configured: { baidu: true },
		providers: ["bocha", "baidu"],
	});
	assert.equal(by("web-provider-main").children.length, 2);
	assert.equal(by("web-provider-more").hidden, true);
	assert.ok(!option("tavily"));
	assert.equal(option("baidu").checked, true);
});

test("联网页：当前服务商关闭或拒绝自带搜索时写明原因", async () => {
	const service = { id: "s-1", name: "DeepSeek", modelId: "m" };
	const off = await webPage({ mode: "native" }, { modelSettings: { ...service, nativeSearch: false } });
	assert.equal(off.by("web-native-title").textContent, "「DeepSeek」关闭了联网搜索");
	assert.equal(off.by("web-native-test").hidden, true);
	const rejected = await webPage({ mode: "native" }, { webSearch: { native: false, nativeReason: "rejected" } });
	assert.equal(rejected.by("web-native-title").textContent, "「DeepSeek」拒绝了搜索工具");
	assert.equal(rejected.by("web-native-test").hidden, false);
	// 企业扩展声明这个模型不支持：写明是模型的原因，不给试搜。
	const models = [{ id: "m", webSearch: false }, { id: "m2" }];
	const unsupported = await webPage(
		{ mode: "native", provider: "model" },
		{ modelSettings: { ...service, models }, modelServices: [{ ...service, nativeSearch: true, models }] },
	);
	assert.equal(unsupported.by("web-native-title").textContent, "「m」不支持自带搜索");
	assert.equal(unsupported.by("web-native-test").hidden, true);
	assert.deepEqual(
		[...unsupported.by("web-search-model").children].map(({ value }) => value),
		["m2"],
		"代搜的下拉不列它",
	);
	// 选中伙伴对话时被拒的是伙伴的服务商，不写到当前模型的服务商头上。
	const partner = await webPage(
		{ mode: "native" },
		{
			webSearch: { native: false, nativeReason: "rejected" },
			selected: "p",
			sessions: [{ id: "p", partner: { id: "x", name: "小王" } }],
		},
	);
	assert.equal(partner.by("web-native-title").textContent, "由「DeepSeek」去搜");
});

/**
 * 打开技能与扩展页：内置技能与子代理、个人技能，以及随工作区变化的技能。
 * @param {Record<string, object[]>} workspaces 工作区 id → 该工作区自己的技能 @returns {Promise<object>} 页面与切换工作区的方法
 */
async function libraryPage(workspaces) {
	const built = page();
	const { window } = built;
	// 下拉、正文渲染与两个编辑表单不在本测试范围，换成替身。
	window.flowerSelect = Object.assign(() => ({ render() {} }), { mirror: () => () => {} });
	window.flowerMarkdown = { view: () => ({ update() {} }) };
	window.createSkillEditor = () => ({ dirty: () => false, edit() {} });
	window.createAgentEditor = () => ({ dirty: () => false, edit() {}, showRuntime() {} });
	const enabled = [];
	const calls = [];
	// 当前对话能选用的技能。
	const usable = [{ id: "report", place: "personal" }];
	const own = [
		{
			kind: "skill",
			ref: "personal:report",
			id: "report",
			name: "报价核对",
			description: "比对多家报价",
			place: "personal",
			enabled: true,
		},
		{
			kind: "skill",
			ref: "builtin:creator",
			name: "skill-creator",
			description: "写技能",
			place: "builtin",
			enabled: true,
		},
	];
	const agents = [
		{
			kind: "agent",
			ref: "builtin:scout",
			name: "scout",
			label: "调研",
			description: "调研子代理（向用户提及时这样称呼）：只读",
			summary: "查找并读取文件",
			place: "builtin",
			enabled: true,
			scope: { write: false },
		},
	];
	runInNewContext(read("ui/workbench-automation.js"), {
		window,
		document: built.document,
		Event: window.Event,
		// 脚本用 new Option(文字, 值) 造下拉项，用普通函数替身即可。
		Option: function Option(text, value) {
			const node = built.document.createElement("option");
			node.textContent = text;
			node.value = value;
			return node;
		},
		console,
		setTimeout,
		clearTimeout,
	});
	const session = (id) => ({ id: `s-${id}`, workspaceId: id, workspace: `工作区 ${id}`, path: `/w/${id}` });
	const settings = window.createAutomationSettings(
		{
			// 真实接口经进程间传递，每次都是新的副本。
			listSkills: async (id) => plain({ skills: [...(workspaces[id?.slice(2)] ?? []), ...own] }),
			listLocalExtensions: async () => [],
			listAgents: async () => ({ agents, runtime: {} }),
			async skillDetail(id, ref) {
				calls.push(["detail", id, ref]);
				return plain({ ...own.find((item) => item.ref === ref), body: "正文", location: "位置", files: [] });
			},
			removeSkill: async (id, ref) => calls.push(["remove", id, ref]),
			composerSkills: async () => usable,
			enableSkill: async (_id, ref, on) => {
				enabled.push([ref, on]);
				const item = [...own, ...Object.values(workspaces).flat()].find((entry) => entry.ref === ref);
				item.enabled = on;
			},
		},
		{
			confirm: async () => true,
			showMenu() {},
			menuNavigation() {},
			pickWorkspace() {},
			selectSkill: ({ id }) => calls.push(["use", id]),
		},
	);
	const open = async (id) => {
		settings.sync({ sessions: Object.keys(workspaces).map(session), selected: `s-${id}` });
		await settle();
	};
	/** 换到一条不选工作区的直接对话。 */
	const openDirect = async () => {
		settings.sync({
			sessions: [{ id: "s-direct", workspaceId: "0", workspace: "对话", direct: true }],
			selected: "s-direct",
		});
		await settle();
	};
	return { ...built, own, usable, enabled, calls, open, openDirect };
}

test("技能与扩展：按放在哪里分组，名称后写类别、说明用给人看的一句；没装 JSON 扩展时不列这个筛选；换工作区照常重画", async () => {
	const local = {
		kind: "skill",
		ref: "project:check",
		name: "check",
		description: "跑检查",
		place: "project",
		enabled: true,
	};
	const { by, document, management, open } = await libraryPage({ a: [local], b: [] });
	await open("a");
	await management.show("extensions");
	await settle();
	const groups = () =>
		Object.fromEntries(
			[...document.querySelectorAll("[data-package-group]")]
				.filter((node) => !node.hidden)
				.map((node) => [
					node.dataset.packageGroup,
					[...node.querySelectorAll(".directory-row")].map((row) => row.getAttribute("aria-label")),
				]),
		);
	assert.deepEqual(groups(), { workspace: ["check"], personal: ["报价核对"], builtin: ["skill-creator", "调研"] });
	const scout = document.querySelector('[data-extension="builtin:scout"]');
	assert.equal(scout.querySelector(".package-type").textContent, "子代理 · 只读");
	assert.equal(scout.querySelector(".directory-caption").textContent, "查找并读取文件");
	assert.equal(document.querySelector('[data-package-filter="extension"]').hidden, true);
	// 页面开着时换工作区：分组还在，只换掉「当前工作区」里的内容，换工作区的入口不丢。
	await open("b");
	assert.deepEqual(groups(), { workspace: [], personal: ["报价核对"], builtin: ["skill-creator", "调研"] });
	assert.equal(by("extension-workspace-label").textContent, "工作区 b");
	assert.match(by("extension-workspace-none").textContent, /这个工作区没有自己的技能与子代理/);
	await open("a");
	assert.deepEqual(groups().workspace, ["check"]);
});

test("技能与扩展：直接对话里按没选工作区显示，照样能打开详情、用于本次对话与删除", async () => {
	const { by, document, management, own, usable, calls, openDirect } = await libraryPage({});
	const plugin = { id: "flower-office", name: "Office 文档", official: true };
	own.push({ ...own[0], ref: "plugin:deck", id: "deck", name: "deck", place: "plugin", plugin });
	// linkedom 没有弹出层。
	by("extension-package-menu").hidePopover = () => {};
	await openDirect();
	await management.show("extensions");
	await settle();
	assert.equal(by("extension-workspace-label").textContent, "选择工作区");
	const open = async (ref = "personal:report") => {
		document.querySelector(`[data-extension="${ref}"]`).click();
		await settle();
		assert.equal(by("extension-detail").hidden, false, "点开后是详情");
	};
	const press = async (root, text) => {
		const target = [...root.querySelectorAll("button")].find((node) => node.textContent === text);
		// linkedom 的点击不看按钮能不能用。
		assert.equal(target.disabled, false, text);
		target.click();
		await settle();
	};
	await open();
	assert.match(by("extension-heading").textContent, /^报价核对/);
	document.querySelector("#extension-detail-actions .row-more").click();
	await press(by("extension-package-menu"), "删除");
	assert.deepEqual(calls, [
		["detail", undefined, "personal:report"],
		["remove", undefined, "personal:report"],
	]);
	await open();
	await press(by("extension-detail-actions"), "用于本次对话");
	assert.deepEqual(calls.at(-1), ["use", "report"]);
	// 官方技能会单独更新：这条对话用的那一版里没有后来新增的，当场说明，不等发送时才失败。
	await management.show("extensions");
	await settle();
	await open("plugin:deck");
	await press(by("extension-detail-actions"), "用于本次对话");
	assert.match(by("extension-status").textContent, /新建对话就能用/);
	assert.equal(calls.at(-1)[0], "detail");
	usable.push({ id: "deck", place: "partner" });
	await press(by("extension-detail-actions"), "用于本次对话");
	assert.match(by("extension-status").textContent, /伙伴有同名的专属技能/);
	usable.at(-1).place = "plugin";
	await press(by("extension-detail-actions"), "用于本次对话");
	assert.deepEqual(calls.at(-1), ["use", "deck"]);
});

test("技能与扩展：行尾直接启停；搜索按名称与说明筛，没有结果时说明，Esc 先清空搜索", async () => {
	const { by, window, document, management, open, enabled } = await libraryPage({ a: [] });
	await open("a");
	await management.show("extensions");
	await settle();
	const row = () => document.querySelector('[data-extension="personal:report"]').parentElement;
	row().querySelector(".switch").click();
	await settle();
	assert.deepEqual(enabled, [["personal:report", false]]);
	assert.ok(row().hasAttribute("data-off"));
	assert.equal(row().querySelector(".switch").getAttribute("aria-checked"), "false");
	assert.equal(by("extension-status").textContent, "已保存，「报价核对」已停用。");
	const search = by("extension-search");
	const type = (value) => {
		search.value = value;
		search.dispatchEvent(new window.Event("input"));
	};
	const names = () => [...document.querySelectorAll(".directory-row")].map((node) => node.getAttribute("aria-label"));
	type("报价");
	assert.deepEqual(names(), ["报价核对"]);
	assert.equal(document.querySelector('[data-package-filter="all"] small').textContent, "1");
	assert.equal(document.querySelector('[data-package-group="workspace"]').hidden, true);
	type("没有这个");
	assert.deepEqual(names(), []);
	assert.match(by("extension-none").textContent, /没有找到/);
	const pressed = new window.Event("keydown", { bubbles: true, cancelable: true });
	pressed.key = "Escape";
	search.dispatchEvent(pressed);
	assert.equal(search.value, "");
	assert.equal(management.current(), "extensions");
	assert.equal(names().length, 3);
});

test("上下文详情卡：插件可替换内容，底部的说明与压缩按钮不受影响，停用后露出内置内容", async () => {
	const { by, plugins, window } = page();
	const body = by("context-body");
	plugins.define({
		id: "qa-context",
		name: "详情卡",
		apply: (ctx) =>
			ctx.views.replace({
				view: "context",
				render: (data) => ctx.components.element("p", "qa", `${data.state} ${data.items.map(({ name }) => name)}`),
			}),
	});
	window.flowerViews.refresh("context", { state: "很宽裕", items: [{ id: "memory", name: "记忆", detail: "" }] });
	assert.equal(body.querySelector(".qa").textContent, "很宽裕 记忆");
	assert.equal(body.dataset.viewReplaced, "true");
	assert.ok(!body.contains(by("context-compact")));
	assert.equal(await plugins.setEnabled("qa-context", false), true);
	assert.ok(!body.querySelector(".qa"));
	assert.ok(!body.dataset.viewReplaced);
	assert.ok(body.contains(by("context-amount")));
});
