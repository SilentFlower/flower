import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { changelogView } from "../workbench/changelog.mjs";
import assert from "./dom-assert.mjs";

const read = (path) => readFileSync(new URL(`../workbench/${path}`, import.meta.url), "utf8");
const settled = () => new Promise((resolve) => setImmediate(resolve));
const entries = [
	{ version: "0.1.34", date: "2027-01-05", stable: true, notes: "修复\n删除：WSL 里的文件能删了\n启动：更快" },
	{ version: "0.1.33", date: "2027-01-03", stable: false, notes: "新功能\n渠道：可以选测试版" },
	{ version: "0.1.32", date: "2027-01-02", stable: true, notes: "改进\n日志：<b>分组</b>显示" },
	{ version: "0.1.30", date: "2026-12-28", stable: true, notes: "修复消息发两遍的问题。" },
];

/** 真实页面加更新脚本；bridge 记录调用，answers 依次回答确认框。 */
function page({ view, answers = [], stored = {} } = {}) {
	const { window, document } = parseHTML(read("index.html"));
	const store = new Map(Object.entries(stored));
	window.localStorage = {
		getItem: (key) => store.get(key) ?? null,
		setItem: (key, value) => store.set(key, String(value)),
		removeItem: (key) => store.delete(key),
	};
	const prototype = window.HTMLElement.prototype;
	prototype.showModal = function () {
		this.setAttribute("open", "");
	};
	prototype.close = function () {
		this.removeAttribute("open");
		this.dispatchEvent(new window.Event("close"));
	};
	prototype.checkVisibility = () => true;
	window.flowerManagement = { show() {} };
	const scope = { window, document, Intl, Event: window.Event, queueMicrotask, setTimeout, ResizeObserver: undefined };
	for (const path of ["ui/kernel/brand.js", "ui/foundation.js", "ui/updates.js"]) runInNewContext(read(path), scope);
	const calls = [];
	const asked = [];
	const record =
		(name) =>
		async (...args) => {
			calls.push([name, ...args]);
			return undefined;
		};
	const ui = {
		desktopChangelog: async (options) => {
			calls.push(["changelog", options]);
			return typeof view === "function" ? view(options) : view;
		},
		setUpdateTrack: record("track"),
		returnToStable: record("return"),
		checkDesktopUpdate: record("check"),
		restartDesktopUpdate: record("restart"),
		scheduleDesktopUpdate: record("schedule"),
		desktopUpdateState: record("state"),
		openReplyLink: record("open"),
	};
	const sync = window.flowerUpdates.mount({
		ui,
		confirm: async (...args) => {
			asked.push(args);
			return answers.shift() ?? false;
		},
	});
	const by = (id) => document.getElementById(id);
	by("desktop-update").hidden = false;
	// 主进程总会给出给人看的写法；0.2.0 之前的版本两种写法相同。
	const labelled = (state) =>
		sync({ currentLabel: state.currentVersion, ...(state.version && { label: state.version }), ...state });
	return { window, document, by, sync: labelled, calls, asked, store };
}
const base = { channel: "stable", tracks: ["stable", "beta"], scheduled: false, canRestart: false };

test("更新页：版本、测试版标记、状态与上次检查；新版本露出前三条要点；两个渠道写明最新版本；更新记录可展开", async () => {
	const target = { version: "0.1.34", notes: "" };
	const view = {
		...changelogView({ entries, current: "0.1.30", target, track: "beta" }),
		latest: { stable: "0.1.32", beta: "0.1.34" },
	};
	const { by, sync, document } = page({ view });
	sync({
		...base,
		phase: "ready",
		currentVersion: "0.1.30",
		track: "beta",
		beta: true,
		version: "0.1.34",
		size: 3 * 1048576,
		checkedAt: Date.now(),
		canRestart: true,
	});
	await settled();
	assert.equal(by("desktop-update-version").textContent, "Flower Desktop 0.1.30");
	assert.deepEqual([by("desktop-update-beta").hidden, by("desktop-version-beta").hidden], [false, false]);
	assert.match(by("desktop-update-checked").textContent, /^上次检查：/);
	assert.equal(by("desktop-update-release").textContent, "新版本 0.1.34");
	assert.deepEqual(
		[...by("desktop-update-notes").querySelectorAll("strong")].map((node) => node.textContent),
		["渠道", "日志", "删除"],
	);
	assert.equal(by("desktop-update-notes-open").textContent, "查看全部 4 条更新内容");
	assert.deepEqual(
		[...document.querySelectorAll(".update-track-latest")].map((node) => node.textContent),
		["最新 0.1.32", "最新 0.1.34"],
	);
	assert.deepEqual([by("desktop-update-restart").hidden, by("desktop-update-schedule").hidden], [false, false]);
	const rows = by("desktop-update-history-list").children;
	assert.equal(rows.length, 1);
	assert.match(rows[0].textContent, /0\.1\.30.*修复消息发两遍.*2026 年 12 月 28 日/);
	assert.equal(by("desktop-update-history-more").hidden, true);
});

test("更新状态的说明：切回稳定版后写明还在用哪一版；测试版还没发布；没有测试版的安装包不显示渠道", async () => {
	const { by, sync } = page({ view: { history: [] } });
	const text = () => by("desktop-update-feedback").textContent;
	sync({ ...base, phase: "current", currentVersion: "0.1.33", track: "stable", ahead: "0.1.32" });
	assert.equal(text(), "现在仍是 0.1.33，稳定版是 0.1.32。稳定版追上后会自动更新，也可以现在就装回。");
	sync({ ...base, phase: "current", currentVersion: "0.1.33", track: "stable", ahead: "0.1.32", beta: true });
	assert.match(text(), /^现在仍是测试版 0\.1\.33，稳定版是 0\.1\.32。/);
	// 比测试版还新、或没有渠道可选时没有装回这一说。
	sync({ ...base, phase: "current", currentVersion: "0.1.33", track: "beta", ahead: "0.1.32" });
	assert.match(text(), /这一版比测试版的 0\.1\.32 新，先继续用/);
	assert.equal(by("desktop-update-return").hidden, true);
	sync({ ...base, phase: "current", currentVersion: "0.1.33", track: "beta" });
	assert.equal(text(), "当前已是最新的测试版。");
	sync({ ...base, phase: "unpublished", currentVersion: "0.1.33", track: "beta" });
	assert.equal(text(), "测试版还没有发布。");
	assert.equal(by("desktop-update-track").hidden, false);
	sync({ ...base, tracks: undefined, phase: "current", currentVersion: "0.1.33", track: "stable" });
	assert.equal(text(), "当前已是最新版本。");
	assert.equal(by("desktop-update-track").hidden, true);
	sync({ ...base, tracks: undefined, phase: "unavailable", currentVersion: "0.1.33", managed: true });
	assert.equal(text(), "新版本由管理员发布，这里不检查更新。");
	await settled();
	assert.equal(by("desktop-update-history").hidden, true, "没有日志时不留空的更新记录");
});

test("重新检查时版面不动：说明与上次检查原样留着，按钮写「正在检查…」；换了渠道就不沿用旧说明", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { by, sync, calls, window } = page({
		view: () => changelogView({ entries, current: "0.1.33", track: "stable" }),
	});
	const now = { ...base, currentVersion: "0.1.33", track: "stable", ahead: "0.1.32", checkedAt: Date.now() };
	const look = () => ["feedback", "checked", "check"].map((id) => by(`desktop-update-${id}`).textContent);
	sync({ ...now, phase: "current" });
	const [said, checked] = look();
	assert.deepEqual(look(), [said, checked, "检查更新"]);
	by("desktop-update-check").dispatchEvent(new window.Event("click"));
	sync({ ...now, phase: "checking" });
	assert.deepEqual(look(), [said, checked, "正在检查…"]);
	// 查完得很快时按钮也要停一会儿，看得出查过了。
	sync({ ...now, phase: "current" });
	await settled();
	assert.deepEqual(look(), [said, checked, "正在检查…"]);
	assert.equal(by("desktop-update-check").disabled, true);
	t.mock.timers.tick(600);
	await settled();
	await settled();
	assert.deepEqual(look(), [said, checked, "检查更新"]);
	assert.equal(by("desktop-update-check").disabled, false);
	assert.equal(calls.filter(([name]) => name === "check").length, 1);
	const [row] = by("desktop-update-history-list").children;
	assert(row);
	sync({ ...now, phase: "current", log: 2 });
	await settled();
	assert.equal(by("desktop-update-history-list").children[0], row, "日志重取后内容没变就不重画");

	sync({ ...now, phase: "checking", track: "beta", ahead: undefined, checkedAt: undefined });
	assert.deepEqual(look(), ["正在检查更新…", "", "正在检查…"]);
	assert.equal(by("desktop-update").hasAttribute("data-checking"), true, "占住「上次检查」那一行");
	sync({ ...now, phase: "error", error: "连不上", track: "beta" });
	sync({ ...now, phase: "checking", track: "beta" });
	assert.equal(look()[0], "正在检查更新…", "出错后重试时不留着旧的错误");
	// Mac 原生更新的状态没有渠道，首次检查与失败重试也照常画出来。
	for (const phase of ["idle", "checking", "error", "checking"])
		sync({ ...now, tracks: undefined, track: undefined, ahead: undefined, phase, error: undefined });
	assert.equal(look()[0], "正在检查更新…");
});

test("日志弹窗的「立即重启」只在看可更新的新版本且已就绪时出现，关掉提醒卡也一样", async () => {
	const target = { version: "0.1.34", notes: "" };
	const { by, sync } = page({ view: changelogView({ entries, current: "0.1.32", target, track: "stable" }) });
	const state = { ...base, currentVersion: "0.1.32", track: "stable" };
	sync({ ...state, phase: "current" });
	await settled();
	by("desktop-update-history-list").firstElementChild.click();
	assert.equal(by("update-notes-action").hidden, true, "没有更新时");
	sync({ ...state, phase: "ready", version: "0.1.34", canRestart: true });
	await settled();
	assert.equal(by("update-notes-action").hidden, true, "正在看旧版本");
	by("update-reminder-close").click();
	by("desktop-update-notes-open").click();
	assert.deepEqual([by("update-notes-action").hidden, by("update-notes-action").disabled], [false, false]);
	sync({ ...state, phase: "ready", version: "0.1.34", canRestart: false });
	assert.equal(by("update-notes-action").disabled, true, "有任务在处理");
});

test("线上日志比清单晚到时重取一次；状态没变时不重取", async () => {
	let view = { history: [], latest: {} };
	const { sync, calls, document } = page({ view: () => view });
	const state = { ...base, phase: "current", currentVersion: "0.1.33", track: "beta", checkedAt: 1 };
	const reads = () => calls.filter(([name]) => name === "changelog").length;
	sync({ ...state, log: 0 });
	await settled();
	sync({ ...state, log: 0 });
	assert.equal(reads(), 1);
	view = { history: [], latest: { stable: "0.1.32", beta: "0.1.33" } };
	sync({ ...state, log: 1 });
	await settled();
	assert.equal(reads(), 2);
	assert.equal(document.querySelector(".update-track-latest").textContent, "最新 0.1.32");
});

test("手动安装的 Mac 包：写明不会自动更新，给出下载页面，不标成验收包", async () => {
	const { by, sync, calls } = page({ view: { history: [] } });
	const state = { ...base, tracks: undefined, currentVersion: "0.1.33", channel: "qa", installPolicy: "on-exit" };
	sync({ ...state, phase: "unavailable" });
	assert.equal(by("desktop-update-version").textContent, "Flower Desktop 0.1.33");
	assert.match(by("desktop-update-feedback").textContent, /不会自动更新.*下载页面/);
	assert.deepEqual([by("desktop-update-download").hidden, by("desktop-update-check").hidden], [false, true]);
	by("desktop-update-download").click();
	await settled();
	assert.deepEqual(calls.at(-1), ["open", "https://github.com/SilentFlower/flower/releases"]);
	sync({ ...state, phase: "current" });
	assert.equal(by("desktop-update-download").hidden, true);
});

test("切换渠道：换到测试版先说明，取消时选项退回；不比稳定版新时，换回稳定版不用问", async () => {
	const { window, document, by, sync, calls, asked } = page({ view: { history: [] }, answers: [false, true] });
	const state = { ...base, phase: "current", currentVersion: "0.1.30" };
	sync({ ...state, track: "stable" });
	const [stable, beta] = document.querySelectorAll("#desktop-update-track input");
	const pick = async (input) => {
		for (const other of [stable, beta]) other.checked = other === input;
		input.dispatchEvent(new window.Event("change"));
		await settled();
	};
	await pick(beta);
	assert.match(asked[0].join(), /换到测试版？.*随时可以换回稳定版/);
	assert.deepEqual([stable.checked, beta.checked], [true, false]);
	const tracks = () => calls.filter(([name]) => name === "track");
	assert.deepEqual(tracks(), []);
	await pick(beta);
	assert.deepEqual(tracks(), [["track", "beta", false]]);
	sync({ ...state, track: "beta" });
	await pick(stable);
	assert.equal(asked.length, 2);
	assert.deepEqual(tracks().at(-1), ["track", "stable", false]);
	assert.equal(by("desktop-update-track").hidden, false);
});

test("用着更新的测试版时点「稳定版」：确认后换渠道并开始装回，取消时选项退回测试版", async (t) => {
	const { window, document, sync, calls, asked } = page({
		view: { history: [], latest: { stable: "0.1.32", beta: "0.2.0-beta.2", behind: true } },
		answers: [false, true, true],
	});
	const state = { ...base, phase: "current", currentVersion: "0.2.0-2", currentLabel: "0.2.0-beta.2", beta: true };
	const [stable, beta] = document.querySelectorAll("#desktop-update-track input");
	const tracks = () => calls.filter(([name]) => name === "track");
	const pickStable = async () => {
		sync({ ...state, track: "beta" });
		await settled();
		beta.checked = false;
		stable.checked = true;
		stable.dispatchEvent(new window.Event("change"));
		await settled();
	};
	await pickStable();
	assert.deepEqual(asked[0], [
		"换回稳定版 0.1.32？",
		"对话、设置和文件都保留，测试版才有的功能会消失。下载好以后，由你选什么时候重启。",
		"换回稳定版",
	]);
	assert.deepEqual([stable.checked, beta.checked, tracks()], [false, true, []], "取消后什么都不变");
	await pickStable();
	assert.deepEqual(tracks(), [["track", "stable", true]]);
	// linkedom 的 window 会写到全局，用完要清掉，免得后面的测试也当成 Mac。
	window.flower = { platform: "darwin" };
	t.after(() => {
		delete window.flower;
	});
	await pickStable();
	assert.match(asked.at(-1)[1], /装回后要重新登录/);
});

test("装回稳定版：确认后才开始；下载、备好、失败重试与提醒卡都写「装回」，不当成新版本，也不留「已更新到」", async () => {
	const { window, by, sync, calls, asked, store } = page({ view: { history: [] }, answers: [false, true] });
	const names = () => calls.map(([name]) => name).filter((name) => name !== "changelog");
	const click = async (id) => {
		by(id).dispatchEvent(new window.Event("click"));
		await settled();
	};
	const state = { ...base, currentVersion: "0.2.0-2", currentLabel: "0.2.0-beta.2", track: "stable", ahead: "0.1.32" };
	sync({ ...state, phase: "current", beta: true });
	const back = by("desktop-update-return");
	assert.deepEqual([back.hidden, back.disabled, back.textContent], [false, false, "装回稳定版 0.1.32"]);
	await click("desktop-update-return");
	assert.match(asked[0].join(), /装回稳定版 0\.1\.32？.*对话、设置和文件都保留.*由你选什么时候重启/);
	assert.doesNotMatch(asked[0].join(), /重新登录/);
	assert.deepEqual(names(), [], "点了取消什么都不做");
	await click("desktop-update-return");
	assert.deepEqual(names(), ["return"]);
	sync({ ...state, phase: "checking", beta: true });
	assert.deepEqual([back.hidden, back.disabled], [false, true]);

	const going = { ...state, version: "0.1.32", returning: true, size: 100 };
	sync({ ...going, phase: "downloading", received: 40 });
	assert.equal(by("desktop-update-feedback").textContent, "正在后台下载稳定版 0.1.32。你可以继续使用工作台。");
	assert.equal(by("desktop-update-label").textContent, "下载稳定版 40%");
	assert.equal(by("update-reminder-title").textContent, "正在下载稳定版 0.1.32");
	assert.equal(by("desktop-update-candidate").hidden, true, "以前的版本不当成新版本介绍");
	assert.equal(back.hidden, true);

	sync({ ...going, phase: "error", error: "网络不可用" });
	assert.equal(by("desktop-update-check").textContent, "重试");
	by("update-reminder-action").dispatchEvent(new window.Event("click"));
	await settled();
	assert.deepEqual(names(), ["return", "return"], "重试接着装回，不是重新检查更新");

	sync({ ...going, phase: "ready", canRestart: true });
	assert.equal(by("desktop-update-feedback").textContent, "稳定版 0.1.32 已备好，重启后装回。不重启就继续用这一版。");
	assert.deepEqual(
		[by("desktop-update-restart").textContent, by("desktop-update-restart").hidden, by("desktop-update-schedule").hidden],
		["重启并装回", false, true],
	);
	assert.equal(by("update-reminder-detail").textContent, "重启后装回稳定版");
	assert.equal(by("update-reminder-notes").hidden, true);
	assert.equal(store.has("flower.desktop.update.notice"), false);
	await click("desktop-update-restart");
	assert.equal(names().at(-1), "restart");

	// 装回的那一版起不来、又回到这一版：原因和现在是哪一版都要说，按钮还在。
	sync({ ...state, phase: "current", beta: true, error: "当前版本启动失败，已恢复上一版。" });
	assert.match(
		by("desktop-update-feedback").textContent,
		/^上次换版没成功：当前版本启动失败，已恢复上一版。现在仍是测试版 0\.2\.0-beta\.2，稳定版是 0\.1\.32。/,
	);
	assert.deepEqual([back.hidden, by("desktop-update-check").textContent], [false, "检查更新"]);

	// 0.1.33 及更早的 Mac 版读不了后来的密钥存法，先说清楚。
	window.flower = { platform: "darwin" };
	sync({ ...state, phase: "current", beta: true });
	await click("desktop-update-return");
	assert.match(asked.at(-1).join(), /装回后要重新登录.*MCP 密钥也要重填/);
	for (const ahead of ["0.1.34", "0.2.0"]) {
		sync({ ...state, phase: "current", ahead });
		await click("desktop-update-return");
		assert.doesNotMatch(asked.at(-1).join(), /重新登录/, ahead);
	}
});

test("更新日志弹窗：跳过几版时先看合并的，能只看一版；内容当文字显示；取不到时说明原因并能重试", async () => {
	let broken = false;
	const target = { version: "0.1.34", notes: "" };
	const { window, by, sync, document } = page({
		view: () => {
			if (broken) throw new Error("Error invoking remote method 'x': Error: 请先登录");
			return { ...changelogView({ entries, current: "0.1.30", target, track: "beta" }), latest: {} };
		},
	});
	sync({ ...base, phase: "ready", currentVersion: "0.1.30", track: "beta", version: "0.1.34", canRestart: true });
	await settled();
	const click = async (node) => {
		node.dispatchEvent(new window.Event("click"));
		await settled();
		await settled();
	};
	await click(by("desktop-update-notes-open"));
	const kinds = () => [...by("update-notes-body").querySelectorAll(".changelog-kind")].map((node) => node.textContent);
	const versions = () => [...by("update-notes-versions").children];
	assert(by("update-notes-dialog").hasAttribute("open"));
	assert.equal(by("update-notes-title").textContent, "Flower 0.1.34");
	assert.equal(by("update-notes-meta").textContent, "从 0.1.30 起，合并 3 个版本的更新");
	assert.deepEqual(kinds(), ["新功能", "改进", "修复"]);
	assert.deepEqual(
		versions().map((node) => [node.textContent, node.getAttribute("aria-pressed")]),
		[
			["全部", "true"],
			["0.1.34", "false"],
			["0.1.33", "false"],
			["0.1.32", "false"],
		],
	);
	assert.equal(by("update-notes-body").querySelector("b"), null);
	assert.match(by("update-notes-body").textContent, /<b>分组<\/b>显示/);
	await click(versions()[2]);
	assert.deepEqual(kinds(), ["新功能"]);
	assert.equal(by("update-notes-meta").textContent, "测试版2027 年 1 月 3 日");

	by("update-notes-dialog").close();
	await click(document.querySelector(".update-history-row"));
	assert.equal(by("update-notes-title").textContent, "Flower 0.1.30");
	assert.equal(by("update-notes-versions").hidden, true);
	broken = true;
	await click(document.querySelector(".update-history-row"));
	assert.match(by("update-notes-body").textContent, /请先登录/);
	broken = false;
	await click(by("update-notes-body").querySelector("button"));
	assert.deepEqual(kinds(), ["修复"]);
});

test("更新完成后的提醒：记得从哪一版来，日志给出这一段的改动；旧版本留下的记录照样能看", async () => {
	const key = "flower.desktop.update.notice";
	const first = page({ view: { history: [] } });
	first.sync({ ...base, phase: "ready", currentVersion: "0.1.30", track: "stable", version: "0.1.34", notes: "说明" });
	assert.deepEqual(JSON.parse(first.store.get(key)), { version: "0.1.34", notes: "说明", from: "0.1.30" });

	const updated = changelogView({
		entries,
		current: "0.1.30",
		target: { version: "0.1.34", notes: "" },
		track: "stable",
	}).pending;
	const { window, by, sync, calls } = page({
		stored: { [key]: first.store.get(key) },
		view: { ...changelogView({ entries, current: "0.1.34", track: "stable" }), updated, latest: {} },
	});
	sync({ ...base, phase: "current", currentVersion: "0.1.34", track: "stable" });
	assert.equal(by("update-reminder-title").textContent, "已更新到 0.1.34");
	by("update-reminder-notes").dispatchEvent(new window.Event("click"));
	await settled();
	await settled();
	assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(["changelog", { since: "0.1.30", notes: "说明" }]));
	assert.equal(by("update-notes-meta").textContent, "从 0.1.30 起，合并 2 个版本的更新");
	by("update-reminder-close").dispatchEvent(new window.Event("click"));
	assert.equal(first.store.has(key), true);
	assert.equal(by("update-reminder").hidden, true);
});

test("带后缀的版本：侧栏、更新页、提醒与更新记录都用给人看的写法，写明所用的开源版本；转正后只换显示", async () => {
	const log = (stable) => [
		{ version: "1.0.0-3", stable: false, notes: "修复\n丙：三" },
		{ version: "1.0.0-2", stable, notes: "修复\n乙：二" },
		{ version: "1.0.0", stable: false, notes: "新功能\n甲：一" },
	];
	const target = { version: "1.0.0-3", notes: "" };
	let view = { ...changelogView({ entries: log(false), current: "1.0.0", target, track: "beta" }), latest: {} };
	const { window, by, sync } = page({ view: () => view });
	const state = { ...base, channel: "enterprise", currentVersion: "1.0.0", track: "beta", base: "Flower 0.2.0-4" };
	sync({
		...state,
		phase: "ready",
		currentLabel: "1.0.0-beta.1",
		version: "1.0.0-3",
		label: "1.0.0-beta.3",
		beta: true,
	});
	await settled();
	const texts = (...ids) => ids.map((id) => by(id).textContent);
	assert.deepEqual(texts("desktop-version", "sidebar-user-version"), ["1.0.0-beta.1", "1.0.0-beta.1"]);
	assert.match(by("theme-open").getAttribute("aria-label"), /版本 1\.0\.0-beta\.1/);
	assert.deepEqual(
		texts("desktop-update-version", "desktop-update-base", "desktop-update-release", "update-reminder-title"),
		["Flower Desktop 1.0.0-beta.1", "基于 Flower 0.2.0", "新版本 1.0.0-beta.3", "新版本 1.0.0-beta.3 已就绪"],
	);
	by("desktop-update-notes-open").dispatchEvent(new window.Event("click"));
	await settled();
	await settled();
	assert.equal(by("update-notes-title").textContent, "Flower 1.0.0-beta.3");
	assert.equal(by("update-notes-meta").textContent, "从 1.0.0-beta.1 起，合并 2 个版本的更新");
	assert.deepEqual(
		[...by("update-notes-versions").children].map((node) => node.textContent),
		["全部", "1.0.0-beta.3", "1.0.0-beta.2"],
	);

	// 手上的第 2 个测试版转成了稳定版：程序没换，取到日志后显示就变了。
	view = { ...changelogView({ entries: log(true).slice(1), current: "1.0.0-2", track: "stable" }), latest: {} };
	sync({ ...state, phase: "current", track: "stable", currentVersion: "1.0.0-2", currentLabel: "1.0.0", log: 2 });
	await settled();
	assert.deepEqual(texts("desktop-version", "desktop-update-version"), ["1.0.0", "Flower Desktop 1.0.0"]);
	assert.deepEqual([by("desktop-version-beta").hidden, by("desktop-update-beta").hidden], [true, true]);
	assert.deepEqual(
		[...by("desktop-update-history-list").querySelectorAll("strong")].map((node) => node.textContent),
		["1.0.0"],
	);
});
