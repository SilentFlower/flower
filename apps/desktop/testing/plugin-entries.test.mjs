import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPluginEntries, trayTemplate } from "../workbench/plugin-entries.mjs";

const labels = (items) => items.map((item) => item.type ?? item.label);

test("托盘菜单：打开、按插件分组的条目（组间分隔）、退出；点插件条目交回 key", () => {
	const chosen = [];
	const template = trayTemplate({
		product: "Flower Desktop",
		open() {},
		quit() {},
		items: [
			{ key: "t1", label: "同步 · 甲", group: "a" },
			{ key: "t2", label: "暂停 · 甲", group: "a" },
			{ key: "t3", label: "看板 · 乙", group: "b" },
		],
		choose: (key) => chosen.push(key),
	});
	assert.deepEqual(labels(template), [
		"打开 Flower Desktop",
		"separator",
		"同步 · 甲",
		"暂停 · 甲",
		"separator",
		"看板 · 乙",
		"separator",
		"退出 Flower Desktop",
	]);
	template[5].click();
	assert.deepEqual(chosen, ["t3"]);
	assert.deepEqual(labels(trayTemplate({ product: "F", open() {}, quit() {}, items: [], choose() {} })), [
		"打开 F",
		"separator",
		"退出 F",
	]);
});

test("通用右键菜单：没有相应种类的登记时不等页面；有时发 menu-target，交回的条目排在内置条目之后，点了带上这次的编号", async () => {
	const sent = [];
	const entries = createPluginEntries({ send: (message) => sent.push(message), wait: 1000 });
	const blank = { x: 10, y: 20, isEditable: false, linkURL: "", selectionText: "" };
	assert.equal(entries.menu(blank, false), undefined, "没有插件菜单时照旧立即弹出");
	entries.kinds(["composer", "link", "selection"]);
	assert.equal(entries.menu(blank, false), undefined, "空白处只可能是消息目标");
	assert.equal(entries.menu({ ...blank, selectionText: "  " }, true), undefined);
	assert.ok(entries.menu({ ...blank, linkURL: "https://example.com/" }, false));
	assert.throws(() => entries.kinds(["file"]), /菜单目标种类无效/);

	entries.kinds(["message"]);
	assert.equal(entries.menu({ ...blank, isEditable: true }, true), undefined, "输入框里只看 composer");
	const pending = entries.menu(blank, true);
	const request = sent.at(-1);
	assert.deepEqual(
		{ ...request, token: typeof request.token },
		{ kind: "menu-target", token: "number", x: 10, y: 20, linkURL: "", selectionText: "", isEditable: false },
	);
	entries.items(request.token, [{ key: "7", label: "收藏 · 甲" }]);
	const items = await pending;
	assert.deepEqual(labels(items), ["separator", "收藏 · 甲"]);
	items[1].click();
	assert.deepEqual(sent.at(-1), { kind: "plugin-menu", token: request.token, key: "7" });
	// 前面没有内置条目时不加分隔线；格式不对的整份丢掉。
	const bare = entries.menu(blank, false);
	entries.items(sent.at(-1).token, [{ key: "8", label: "收藏 · 甲" }]);
	assert.deepEqual(labels(await bare), ["收藏 · 甲"]);
	const broken = entries.menu(blank, true);
	entries.items(sent.at(-1).token, [{ key: 8, label: "坏的" }]);
	assert.deepEqual(await broken, []);
});

test("通用右键菜单：页面超时不答只弹内置条目，迟到与过期的条目丢掉；新的右键作废上一次；页面换了作废在等的", async () => {
	const sent = [];
	const entries = createPluginEntries({ send: (message) => sent.push(message), wait: 20 });
	entries.kinds(["message"]);
	const blank = { x: 0, y: 0 };
	const slow = entries.menu(blank, true);
	const slowToken = sent.at(-1).token;
	assert.deepEqual(await slow, []);
	entries.items(slowToken, [{ key: "1", label: "迟到 · 甲" }]);

	const first = entries.menu(blank, true);
	const firstToken = sent.at(-1).token;
	const second = entries.menu(blank, true);
	assert.equal(await first, null, "又右键了，上一次作废、不再弹出");
	entries.items(firstToken, [{ key: "1", label: "过期 · 甲" }]);
	entries.items(sent.at(-1).token, [{ key: "2", label: "这次 · 甲" }]);
	assert.deepEqual(labels(await second), ["separator", "这次 · 甲"]);

	// 这次右键用不到插件条目（输入框里、只登记了消息）时，同样作废上一次，迟到的条目不再收。
	const earlier = entries.menu(blank, true);
	const earlierToken = sent.at(-1).token;
	assert.equal(entries.menu({ ...blank, isEditable: true }, true), undefined);
	assert.equal(await earlier, null);
	entries.items(earlierToken, [{ key: "3", label: "迟到 · 甲" }]);

	const waiting = entries.menu(blank, true);
	entries.reset();
	assert.equal(await waiting, null, "页面重新加载、崩溃时作废，不再弹出");
	assert.equal(entries.menu(blank, true), undefined, "目标种类一并清空，新页面按需重报");
	await delay(30);
});

test("插件通知：免打扰不发也不计数；每个插件每分钟 5 条（提示条也算）；前台交回页面；标题写成「插件名：标题」，点击回到会话或插件页面", () => {
	const sent = [];
	let clock = 0;
	const entries = createPluginEntries({ send: (message) => sent.push(message), now: () => clock });
	const shown = [];
	let focused = false;
	let supported = true;
	const env = {
		focused: () => focused,
		muted: (id) => id === "quiet",
		supported: () => supported,
		show: (title, body, activate) => shown.push({ title, body, activate }),
	};
	const plugin = { id: "qa", name: "测试插件" };
	assert.deepEqual(entries.notify(plugin, { body: "构建完成", session: "quiet" }, env), {
		shown: false,
		reason: "muted",
	});
	assert.deepEqual(entries.notify(plugin, { title: " 构建 ", body: " 完成了 ", session: "s1" }, env), { shown: true });
	assert.equal(shown[0].title, "测试插件：构建");
	assert.equal(shown[0].body, "完成了");
	shown[0].activate();
	assert.deepEqual(sent.at(-1), { kind: "focus-session", id: "s1" });
	entries.notify(plugin, { body: "看看看板", page: "qa-board" }, env);
	assert.equal(shown[1].title, "测试插件", "没有标题时只写插件名");
	shown[1].activate();
	assert.deepEqual(sent.at(-1), { kind: "plugin-page", page: "qa-board", plugin: "qa" }, "带上插件 id，点击时复核归属");
	focused = true;
	assert.deepEqual(entries.notify(plugin, { body: "三" }, env), { shown: false, reason: "focused" });
	focused = false;
	supported = false;
	assert.deepEqual(entries.notify(plugin, { body: "四" }, env), { shown: false, reason: "unsupported" });
	supported = true;
	entries.notify(plugin, { body: "五" }, env);
	assert.deepEqual(entries.notify(plugin, { body: "六" }, env), { shown: false, reason: "limited" });
	assert.deepEqual(
		entries.notify({ id: "other", name: "别的" }, { body: "一" }, env),
		{ shown: true },
		"按插件分别计数",
	);
	clock = 60_000;
	assert.deepEqual(entries.notify(plugin, { body: "一分钟后" }, env), { shown: true });
	for (const options of [
		{},
		{ body: " " },
		{ body: "x".repeat(201) },
		{ title: "x".repeat(65), body: "正文" },
		{ title: 1, body: "正文" },
		{ body: "正文", session: 1 },
		{ body: "正文", page: "../settings" },
	])
		assert.throws(() => entries.notify(plugin, options, env), /通知内容无效/);
});

test("托盘条目：整份替换、空列表清空；每个插件最多 5 条，格式不对拒收；页面换了清空", () => {
	const entries = createPluginEntries({ send() {} });
	const item = (key, group = "a") => ({ key, label: `条目 ${key}`, group });
	entries.tray([item("t1"), item("t2", "b")]);
	assert.deepEqual(entries.trayItems(), [item("t1"), item("t2", "b")]);
	assert.throws(() => entries.tray(["1", "2", "3", "4", "5", "6"].map((key) => item(key))), /托盘条目无效/);
	assert.throws(() => entries.tray([{ key: "t1", label: 1, group: "a" }]), /托盘条目无效/);
	assert.throws(() => entries.tray({}), /托盘条目无效/);
	assert.equal(entries.trayItems().length, 2, "拒收时保留原来的");
	assert.equal(entries.reset(), true, "清掉了托盘条目，调用方要重建托盘菜单");
	assert.deepEqual(entries.trayItems(), []);
	assert.equal(entries.reset(), false, "没有托盘条目时不必碰托盘");
});
