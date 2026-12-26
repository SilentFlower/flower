import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { scheduleFields } from "../workbench/automation-schedule.mjs";
import assert from "./dom-assert.mjs";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * 用真实页面结构载入管理页、起步内容与要测的页面脚本，不载入 renderer.js。
 * @param {string[]} [scripts] 另外载入的脚本 @returns {object} 页面、内核、告警与按 ID 取元素的方法
 */
function page(scripts = []) {
	const { window, document } = parseHTML(read("index.html"));
	const store = new Map();
	const warnings = [];
	window.localStorage = {
		getItem: (key) => store.get(key) ?? null,
		setItem: (key, value) => store.set(key, String(value)),
		removeItem: (key) => store.delete(key),
	};
	window.flowerTheme = { register: () => () => {} };
	// 主题下拉的替身：只建出按钮，页面会按「<字段 ID>-choice」找它。
	window.flowerSelect = Object.assign(() => ({ render() {} }), {
		mirror(field) {
			const choice = document.createElement("button");
			choice.id = `${field.id}-choice`;
			field.after(choice);
			return () => {};
		},
	});
	// linkedom 的表单没有 reset；页面随后会逐项写入字段，这里不用真的清空。
	for (const form of document.querySelectorAll("form")) form.reset = () => {};
	window.flowerBrand = { name: "Flower" };
	window.flowerScheduleFields = scheduleFields;
	const query = document.querySelectorAll.bind(document);
	document.querySelectorAll = (selector) => (selector === ":popover-open" ? [] : query(selector));
	document.adoptedStyleSheets = [];
	const scope = {
		window,
		document,
		CustomEvent: window.CustomEvent,
		Event: window.Event,
		Node: window.Node,
		URL,
		Option: class {
			constructor(text, value) {
				const node = document.createElement("option");
				node.textContent = text;
				node.setAttribute("value", value);
				// biome-ignore lint/correctness/noConstructorReturn: 替身要交回真实的 option 元素
				return node;
			}
		},
		// 只记下规则文字：真实浏览器里的换图效果由界面截图核对。
		CSSStyleSheet: class {
			replaceSync(text) {
				this.text = text;
			}
		},
		console: { ...console, warn: (...args) => warnings.push(args.map(String).join(" ")) },
		setTimeout,
		clearTimeout,
		queueMicrotask,
		MutationObserver: window.MutationObserver,
		matchMedia: () => ({ matches: true }),
		requestAnimationFrame: (run) => setTimeout(run, 0),
		cancelAnimationFrame: clearTimeout,
	};
	for (const path of [
		"ui/foundation.js",
		"ui/kernel/plugins.js",
		"ui/kernel/starters.js",
		"ui/management.js",
		"ui/plugins/partners/plugin.js",
		"ui/plugins/groups/plugin.js",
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
	return { window, document, warnings, plugins: window.flowerPlugins, by: (id) => document.getElementById(id) };
}

/** 登记一个插件并取回它的 ctx；登记出错时交回告警。@param {object} built 页面 @param {string} id 插件 id @param {(ctx: object) => void} apply 登记 @returns {void} */
const define = ({ plugins }, id, apply) => plugins.define({ id, name: id, apply });
const partner = (extra = {}) => ({
	name: "核对",
	description: "比对两份清单",
	persona: "先看口径。\n再逐项核对。",
	writeMode: "read",
	avatar: "a08",
	...extra,
});
const plan = (extra = {}) => ({
	title: "每日核对",
	icon: "check",
	description: "每天 09:00",
	prompt: "核对清单",
	writeMode: "read",
	frequency: "daily",
	time: "09:00",
	...extra,
});

test("模板登记：整份替换、后登记的生效，注销露出下面一层或内置；交出的是冻结的规范化副本", () => {
	const built = page();
	const { flowerStarters: starters } = built.window;
	const seen = [];
	starters.watch((kind) => seen.push(kind));
	assert.equal(starters.partners(), undefined);
	const given = partner({ extra: "多余字段" });
	const drop = {};
	define(built, "qa-one", (ctx) => {
		drop.one = ctx.partners.templates([given]);
	});
	define(built, "qa-two", (ctx) => {
		drop.two = ctx.partners.templates([partner({ name: "第二份", intro: "一句话" })]);
		ctx.automation.templates([
			{ title: "日常", items: [plan(), plan({ title: "周报", frequency: "weekly", weekday: 5, time: "17:00" })] },
		]);
	});
	assert.deepEqual(plain(starters.partners()), [
		{
			name: "第二份",
			description: "比对两份清单",
			intro: "一句话",
			persona: "先看口径。\n再逐项核对。",
			writeMode: "read",
			avatar: { preset: "a08" },
		},
	]);
	assert.deepEqual(
		plain(starters.automation()[0].items.map(({ title, frequency, time, weekday }) => [title, frequency, time, weekday])),
		[
			["每日核对", "daily", "09:00", 0],
			["周报", "weekly", "17:00", 5],
		],
	);
	assert.ok(Object.isFrozen(starters.partners()[0]) && Object.isFrozen(starters.automation()[0].items));
	assert.deepEqual(seen, ["partners", "partners", "automation"]);
	// 注销上面那层露出下面一层，登记后再改原对象不影响它；都注销后回到内置。
	given.name = "登记后再改";
	drop.two();
	assert.equal(starters.partners()[0].name, "核对");
	assert.equal("extra" in starters.partners()[0], false);
	drop.one();
	assert.equal(starters.partners(), undefined);
	assert.deepEqual(seen, ["partners", "partners", "automation", "partners", "partners"]);
});

test("模板登记：不合规的在登记时报出第几项与原因，插件整个不生效；执行时间按主进程的规则核对", () => {
	const built = page();
	const { flowerStarters: starters } = built.window;
	const cases = [
		[(ctx) => ctx.partners.templates([]), /伙伴模板要是 1～24 项的列表/],
		[(ctx) => ctx.partners.templates([partner(), partner({ avatar: "a13" })]), /伙伴模板第 2 项的 avatar 要是 a01～a12/],
		[(ctx) => ctx.partners.templates([partner({ name: "名".repeat(21) })]), /第 1 项的 name 超过 20 字/],
		[(ctx) => ctx.partners.templates([partner({ name: "两\n行" })]), /第 1 项的 name 含有不能用的字符/],
		[(ctx) => ctx.partners.templates([partner({ persona: " " })]), /第 1 项缺少 persona/],
		// 模板不能替用户预选完全访问。
		[(ctx) => ctx.partners.templates([partner({ writeMode: "full" })]), /writeMode 要是 "read" 或 "auto"/],
		[
			(ctx) => ctx.automation.templates([{ title: "组", items: [plan({ frequency: "interval", every: 90 })] }]),
			/第 1 组第 1 项「每日核对」的执行时间无效：请选择有效的间隔/,
		],
		[
			(ctx) =>
				ctx.automation.templates([{ title: "组", items: [plan(), plan({ frequency: "cron", cron: "0 0 31 2 *" })] }]),
			/第 1 组第 2 项「每日核对」的执行时间无效/,
		],
		[(ctx) => ctx.automation.templates([{ title: "组", items: [] }]), /第 1 组的 items 要是 1～24 项的列表/],
	];
	for (const [index, [apply, reason]] of cases.entries()) {
		define(built, `qa-bad-${index}`, (ctx) => {
			// 前面登记成功的要随失败一起撤下。
			ctx.partners.avatars({ a01: "flower-plugin://qa/a.svg" });
			apply(ctx);
		});
		assert.match(built.warnings.at(-1), reason);
	}
	assert.equal(starters.partners(), undefined);
	assert.equal(starters.automation(), undefined);
	assert.equal(built.document.adoptedStyleSheets.length, 0);
});

test("内置头像换图：按编号各自层叠，注销只撤自己的；只收插件包里的图片与 blob 地址", () => {
	const built = page();
	const drop = {};
	define(built, "qa-one", (ctx) => {
		drop.one = ctx.partners.avatars({ a01: "flower-plugin://one/a.svg", a02: "blob:flower/2" });
	});
	define(built, "qa-two", (ctx) => {
		drop.two = ctx.partners.avatars({ a02: "flower-plugin://two/b.svg" });
	});
	const rules = () => [...built.document.adoptedStyleSheets].map(({ text }) => text);
	assert.deepEqual(rules(), [
		'img[data-preset="a01"] { content: url("flower-plugin://one/a.svg"); }\nimg[data-preset="a02"] { content: url("blob:flower/2"); }',
		'img[data-preset="a02"] { content: url("flower-plugin://two/b.svg"); }',
	]);
	drop.one();
	assert.deepEqual(rules(), ['img[data-preset="a02"] { content: url("flower-plugin://two/b.svg"); }']);
	drop.two();
	assert.deepEqual(rules(), []);
	for (const [images, reason] of [
		[{}, /至少一张/],
		[{ a13: "blob:x" }, /没有编号为「a13」/],
		[{ a01: "https://example.com/a.png" }, /要用插件包里的图片/],
		[{ a01: "./a.svg" }, /要用插件包里的图片/],
	]) {
		define(built, `qa-image-${Math.abs(JSON.stringify(images).length)}`, (ctx) => ctx.partners.avatars(images));
		assert.match(built.warnings.at(-1), reason);
	}
	assert.deepEqual(rules(), []);
});

/** 打开新建伙伴页。@param {object} [host] 桌面接口替身 @returns {Promise<object>} 页面与记录 */
async function partnerPage(host = {}) {
	const built = page(["ui/partner-settings.js"]);
	const chats = [];
	built.window.createPartnerResources = () => ({ show() {}, hide() {} });
	const settings = built.window.createPartnerSettings(
		{
			listPartners: async () => ({ partners: [], memory: { enabled: true } }),
			partnerNotes: async () => ({ entries: [], chars: 0, limit: 2000 }),
			...host,
		},
		{
			confirm: async () => true,
			showMenu() {},
			menuNavigation() {},
			services: () => [],
			openChat: async (...args) => chats.push(args),
			run() {},
			groups: {},
			openPlan() {},
		},
	);
	settings.create();
	await settle();
	return { ...built, settings, chats };
}

test("新建伙伴：插件的模板进模板库并预填表单，开着时登记变化跟着重画；保存不带模板编号；新建成功后给「开始对话」", async () => {
	const saved = [];
	const built = await partnerPage({
		savePartner: async (input) => {
			saved.push(plain(input));
			return { id: "p1", name: input.name, avatar: { preset: input.avatar.preset } };
		},
	});
	const { document, by, chats } = built;
	const titles = () => [...by("partner-library").querySelectorAll("strong")].map((node) => node.textContent);
	assert.deepEqual(titles(), ["代码审查", "测试", "文档", "调研", "空白伙伴"]);
	let drop;
	define(built, "qa-partners", (ctx) => {
		drop = ctx.partners.templates([partner(), partner({ name: "汇总", writeMode: "auto" })]);
	});
	assert.deepEqual(titles(), ["核对", "汇总", "空白伙伴"]);
	const cards = [...document.querySelectorAll('#partner-library [data-part="template-card"]')];
	assert.deepEqual(
		cards.map((card) => [card.dataset.id, card.querySelector('[data-part="template-note"]')?.textContent]),
		[
			["1", "只读"],
			["2", "可写文件"],
			["3", undefined],
		],
	);
	assert.equal(cards[0].querySelector("img").dataset.preset, "a08");
	cards[0].click();
	assert.equal(by("partner-heading").textContent, "核对");
	assert.equal(by("partner-persona").value, "先看口径。\n再逐项核对。");
	assert.equal(by("partner-chat").hidden, true);
	// 表单开着时撤下模板：正在填的内容不动。
	drop();
	assert.equal(by("partner-name").value, "核对");
	by("partner-form").dispatchEvent(new built.window.Event("submit", { bubbles: true, cancelable: true }));
	await settle();
	assert.equal(saved.length, 1);
	assert.equal("template" in saved[0], false);
	assert.deepEqual(saved[0].avatar, { preset: "a08" });
	assert.equal(by("partner-chat").hidden, false);
	// 接着补充再保存：入口还在。
	by("partner-form").dispatchEvent(new built.window.Event("submit", { bubbles: true, cancelable: true }));
	await settle();
	assert.equal(saved.length, 2);
	assert.equal(by("partner-chat").hidden, false);
	by("partner-chat").click();
	assert.deepEqual(chats, [["p1", true]]);
});

test("自动化模板库：插件登记时，正开着的模板库与被它盖住的首屏一起换上；从面包屑返回看到的是同一份", async () => {
	const built = page(["ui/plugins/automation/plugin.js", "ui/workbench-automation.js"]);
	const { window, by } = built;
	window.flowerMarkdown = { view: () => ({ update() {} }) };
	for (const name of ["createSkillEditor", "createAgentEditor"])
		window[name] = () => ({ dirty: () => false, show() {}, hide() {}, close() {} });
	const calls = { state: 0 };
	window.createAutomationSettings(
		{
			automationState: async () => {
				calls.state++;
				return { plans: [], runs: [] };
			},
			notifyChannels: async () => [],
		},
		{ confirm: async () => true, showMenu() {}, menuNavigation() {}, pickWorkspace() {}, showTasks() {} },
	);
	const titles = (id) =>
		[...by(id).querySelectorAll('[data-part="template-card"] strong')].map((node) => node.textContent);
	const register = (title) => (ctx) => ctx.automation.templates([{ title: "组", items: [plan({ title })] }]);
	// 没在自动化页时登记：不读计划，打开时再画。
	define(built, "qa-first", register("登记一"));
	assert.equal(calls.state, 0);
	await window.flowerManagement.show("automation");
	await settle();
	assert.deepEqual(titles("automation-plans"), ["登记一"]);

	by("automation-templates").click();
	assert.equal(by("automation-overview").hidden, true);
	define(built, "qa-second", register("登记二"));
	await settle();
	assert.deepEqual(titles("automation-library"), ["登记二"]);
	by("automation-crumbs").querySelector("button").click();
	assert.equal(by("automation-overview").hidden, false);
	assert.deepEqual(titles("automation-plans"), ["登记二"]);
});

test("群设置：勾选的先后标成发言顺序，取消后重排并读给读屏；伙伴不足两位时直接给「新建伙伴」", async () => {
	const built = page(["ui/partner-settings.js", "ui/group-settings.js"]);
	const { document, window, by } = built;
	const opened = [];
	const groups = window.createGroupSettings(
		{},
		{ confirm: async () => true, open: async () => {}, createPartner: (trigger) => opened.push(trigger.textContent) },
	);
	const people = ["甲", "乙", "丙"].map((name, index) => ({ id: `p${index}`, name, avatar: { preset: "a01" } }));
	const state = { partners: people, groups: [], sessions: [], workspaces: [{ workspaceId: "w1", workspace: "资料" }] };
	groups.sync(state);
	groups.create();
	await settle();
	const option = (name) =>
		[...document.querySelectorAll('[data-part="group-member-option"]')].find((node) => node.textContent.includes(name));
	const orders = () => people.map(({ name }) => option(name).querySelector(".group-member-order").textContent);
	const tick = (name, on) => {
		const input = option(name).querySelector("input");
		input.checked = on;
		input.dispatchEvent(new window.Event("change", { bubbles: true }));
	};
	assert.deepEqual(orders(), ["", "", ""]);
	tick("丙", true);
	tick("甲", true);
	assert.deepEqual(orders(), ["2", "", "1"]);
	assert.equal(option("甲").querySelector(".sr-only").textContent, "，第 2 位发言");
	tick("丙", false);
	assert.deepEqual(orders(), ["1", "", ""]);
	assert.equal(document.querySelector(".group-members-short"), null);

	groups.sync({ ...state, partners: people.slice(0, 1) });
	await window.flowerManagement.leave(false);
	groups.create();
	await settle();
	assert.match(by("group-members").textContent, /只有一位伙伴，至少要两位才能建群/);
	document.querySelector(".group-members-short button").click();
	assert.deepEqual(opened, ["新建伙伴"]);
});
