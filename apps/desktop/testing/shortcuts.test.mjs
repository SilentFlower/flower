import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

function load() {
	const window = {};
	runInNewContext(readFileSync(new URL("../workbench/ui/shortcuts.js", import.meta.url), "utf8"), { window });
	return window.flowerShortcuts;
}

const press = (key, modifiers = {}) => ({ key, keyCode: key.toUpperCase().charCodeAt(0), ...modifiers });

test("Windows 只认 Ctrl，macOS 只认 Cmd；macOS 的 Ctrl 组合交还给文本框", () => {
	const { match } = load();
	for (const [key, action] of [
		["n", "new"],
		["b", "sidebar"],
		["j", "panel"],
		["k", "search"],
		[",", "settings"],
		["/", "help"],
	]) {
		assert.equal(match(press(key, { ctrlKey: true }), false), action);
		assert.equal(match(press(key, { metaKey: true }), true), action);
		assert.equal(match(press(key, { metaKey: true }), false), undefined);
		assert.equal(match(press(key, { ctrlKey: true }), true), undefined);
	}
	// 大写锁定时键值为大写字母。
	assert.equal(match(press("N", { ctrlKey: true }), false), "new");
	assert.equal(match(press("x", { ctrlKey: true }), false), undefined);
	assert.equal(match(press("n"), false), undefined);
	assert.equal(match(press("n", { ctrlKey: true, metaKey: true }), false), undefined);
	assert.equal(match(press("k", { ctrlKey: true, metaKey: true }), true), undefined);
});

test("输入法组字、按住重复、Alt、Shift 与已被接管的按键都不触发", () => {
	const { match } = load();
	const ctrl = { ctrlKey: true };
	assert.equal(match(press("n", { ...ctrl, isComposing: true }), false), undefined);
	assert.equal(match({ key: "Process", keyCode: 229, ctrlKey: true }, false), undefined);
	assert.equal(match({ key: "n", keyCode: 229, ctrlKey: true }, false), undefined);
	assert.equal(match(press("n", { ...ctrl, repeat: true }), false), undefined);
	assert.equal(match(press("n", { ...ctrl, altKey: true }), false), undefined);
	assert.equal(match(press("n", { ...ctrl, shiftKey: true }), false), undefined);
	assert.equal(match(press("n", { ...ctrl, defaultPrevented: true }), false), undefined);
});

test("按平台写出显示按键与 aria-keyshortcuts，清单覆盖全部动作", () => {
	const { keys, table } = load();
	// vm 中创建的数组与对象原型不同，比较前复制到当前环境。
	const plain = (value) => JSON.parse(JSON.stringify(value));
	assert.deepEqual(plain(table.map(({ action }) => action)), [
		"new",
		"sidebar",
		"panel",
		"search",
		"settings",
		"help",
		"switch-session",
	]);
	assert.deepEqual(plain(keys("new", false)), { keys: ["Ctrl", "N"], aria: "Control+N" });
	assert.deepEqual(plain(keys("help", true)), { keys: ["⌘", "/"], aria: "Meta+/" });
	assert.deepEqual(plain(keys("settings", false).keys), ["Ctrl", ","]);
});

test("输入法吞掉按下时凭抬起补发，正常按键只触发一次", () => {
	const { tracker } = load();
	const keys = tracker(false);
	const comma = (type, modifiers = {}) => ({ type, key: ",", code: "Comma", keyCode: 188, ...modifiers });
	// 只收到抬起：按快捷键处理。
	assert.equal(keys.up(comma("keyup", { ctrlKey: true })), "settings");
	// 按下与抬起都收到：按下时已处理，抬起不再补发。
	keys.down(comma("keydown", { ctrlKey: true }));
	assert.equal(keys.up(comma("keyup", { ctrlKey: true })), undefined);
	// 记录只抵消一次，下一次只有抬起时照常补发。
	assert.equal(keys.up(comma("keyup", { ctrlKey: true })), "settings");
	// 先松开 Ctrl：抬起不带修饰键，不补发。
	assert.equal(keys.up(comma("keyup")), undefined);
	// 组字中与非快捷键不补发。
	assert.equal(keys.up(comma("keyup", { ctrlKey: true, isComposing: true })), undefined);
	assert.equal(keys.up({ key: "x", code: "KeyX", keyCode: 88, ctrlKey: true }), undefined);
	// 失焦清空记录：按下后窗口失焦，回来后只收到抬起时仍补发。
	keys.down(comma("keydown", { ctrlKey: true }));
	keys.reset();
	assert.equal(keys.up(comma("keyup", { ctrlKey: true })), "settings");
	// macOS 只认 Cmd。
	assert.equal(tracker(true).up(comma("keyup", { metaKey: true })), "settings");
	assert.equal(tracker(true).up(comma("keyup", { ctrlKey: true })), undefined);
});

test("快捷键清单分「全局」「输入框」「右栏」三组，按平台写出修饰键", () => {
	const shortcuts = load();
	// 脚本在独立的 vm 上下文中运行，数组原型不同，转成本上下文的值再比较。
	const local = (value) => JSON.parse(JSON.stringify(value));
	assert.deepEqual(local(shortcuts.reference.map(({ group }) => group)), ["输入框", "右栏"]);
	for (const mac of [false, true]) {
		const listed = local(shortcuts.groups(mac));
		assert.deepEqual(
			listed.map(({ group }) => group),
			["全局", "输入框", "右栏"],
		);
		for (const { items } of listed) assert(items.length > 0);
		const combos = (group, label) =>
			listed.find((entry) => entry.group === group).items.find((item) => item.label === label).combos;
		assert.deepEqual(combos("全局", "打开设置"), [[mac ? "⌘" : "Ctrl", ","]]);
		assert.deepEqual(combos("全局", "切到侧栏第 1～9 个会话（按住片刻显示序号）"), [[mac ? "⌘" : "Ctrl", "1…9"]]);
		assert.deepEqual(combos("输入框", "发送；运行中直接插话"), [["Enter"]]);
		assert.deepEqual(combos("输入框", "运行中排到下一轮"), [[mac ? "⌘" : "Ctrl", mac ? "Return" : "Enter"]]);
		assert.deepEqual(combos("输入框", "调整排队消息的顺序"), [
			[mac ? "⌥" : "Alt", "↑"],
			[mac ? "⌥" : "Alt", "↓"],
		]);
		assert.deepEqual(combos("右栏", "提交 Git 变更"), [mac ? ["⌘", "Return"] : ["Ctrl", "Enter"]]);
		assert.deepEqual(combos("右栏", "在源码中查找"), [[mac ? "⌘" : "Ctrl", "F"]]);
	}
});

test("Ctrl+1～9（macOS 为 Cmd）按物理键位切到第 N 个会话：主键盘与小键盘都认，0、Shift 与组字不认；只按修饰键可识别", () => {
	const { match, modifierOnly, tracker } = load();
	const digit = (code, key, modifiers = {}) => ({ key, code, keyCode: 49, ...modifiers });
	assert.equal(match(digit("Digit1", "1", { ctrlKey: true }), false), "switch-session-1");
	assert.equal(match(digit("Numpad9", "9", { ctrlKey: true }), false), "switch-session-9");
	// 关掉 Num Lock 时小键盘是编辑键（End、Home 等），Ctrl 加它们留给文本框。
	assert.equal(match(digit("Numpad1", "End", { ctrlKey: true }), false), undefined);
	assert.equal(match(digit("Numpad7", "Home", { ctrlKey: true }), false), undefined);
	// AZERTY 布局不按 Shift 时数字键的键值是符号，按物理键位仍认作数字。
	assert.equal(match(digit("Digit2", "é", { ctrlKey: true }), false), "switch-session-2");
	assert.equal(match(digit("Digit3", "3", { metaKey: true }), true), "switch-session-3");
	assert.equal(match(digit("Digit3", "3", { metaKey: true }), false), undefined);
	assert.equal(match(digit("Digit0", "0", { ctrlKey: true }), false), undefined);
	assert.equal(match(digit("Digit1", "!", { ctrlKey: true, shiftKey: true }), false), undefined);
	assert.equal(match(digit("Digit1", "1", { ctrlKey: true, isComposing: true }), false), undefined);
	assert.equal(match(digit("Digit1", "1"), false), undefined);
	// 输入法吞掉按下时同样凭抬起补发。
	assert.equal(tracker(false).up(digit("Digit4", "4", { ctrlKey: true })), "switch-session-4");
	assert.equal(modifierOnly({ key: "Control" }, false), true);
	assert.equal(modifierOnly({ key: "Meta" }, true), true);
	assert.equal(modifierOnly({ key: "Control" }, true), false);
	assert.equal(modifierOnly({ key: "1", ctrlKey: true }, false), false);
});

test("插件快捷键：只认 Mod+Shift+字母（按物理键位），保留键与被占用的提示后不生效，先登记的生效、撤下后轮到下一个；清单加「插件」分组", () => {
	const registries = new Map();
	const events = [];
	const toasts = [];
	const warnings = [];
	const window = {
		flower: { platform: "win32" },
		Event: class {
			constructor(type) {
				this.type = type;
			}
		},
		dispatchEvent: (event) => events.push(event.type),
		flowerPlugins: { registry: (name, methods) => registries.set(name, methods) },
	};
	runInNewContext(readFileSync(new URL("../workbench/ui/shortcuts.js", import.meta.url), "utf8"), {
		window,
		console: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
	});
	const { match, press, groups, tracker } = window.flowerShortcuts;
	const { add } = registries.get("shortcuts");
	const kernel = { components: { toast: (text, options) => toasts.push([text, options?.tone]) } };
	const alpha = { id: "alpha", name: "甲" };
	const beta = { id: "beta", name: "乙" };
	const pressed = [];
	const key = (code, modifiers = { ctrlKey: true, shiftKey: true }) => ({
		key: code.slice(3),
		code,
		keyCode: 75,
		...modifiers,
	});

	for (const [item, message] of [
		[{ id: "Bad", key: "Mod+Shift+K", title: "看板", onPress() {} }, /id 只能用/],
		[{ id: "board", key: "Ctrl+Shift+K", title: "看板", onPress() {} }, /只能是 "Mod\+Shift\+<A-Z>"/],
		[{ id: "board", key: "Mod+K", title: "看板", onPress() {} }, /只能是/],
		[{ id: "board", key: "Mod+Shift+1", title: "看板", onPress() {} }, /只能是/],
		[{ id: "board", key: "Mod+Shift+K", title: " ", onPress() {} }, /要有标题/],
		[{ id: "board", key: "Mod+Shift+K", title: "看板" }, /要提供 onPress/],
	])
		assert.throws(() => add(item, alpha, kernel), message);

	const board = add(
		{ id: "board", key: "Mod+Shift+K", title: "打开看板", onPress: () => pressed.push("甲") },
		alpha,
		kernel,
	);
	assert.deepEqual(events, ["flower-shortcuts"]);
	assert.throws(() => add({ id: "board", key: "Mod+Shift+L", title: "重复", onPress() {} }, alpha, kernel), /已登记/);
	assert.equal(match(key("KeyK"), false), "plugin-K");
	assert.equal(match(key("KeyK", { metaKey: true, shiftKey: true }), true), "plugin-K", "macOS 用 Cmd");
	assert.equal(match(key("KeyK", { ctrlKey: true, shiftKey: true, altKey: true }), false), undefined, "带 Alt 的不认");
	assert.equal(match(key("KeyL"), false), undefined, "没登记的字母不认");
	assert.equal(match({ ...key("KeyK"), isComposing: true }, false), undefined);
	assert.equal(press(match(key("KeyK"), false)), true);
	assert.deepEqual(pressed, ["甲"]);
	// 输入法吞掉按下时凭抬起补发，插件快捷键同样适用。
	assert.equal(tracker(false).up(key("KeyK")), "plugin-K");

	// 被占用：提示并告警，不生效；保留键同样。
	const second = add(
		{ id: "other", key: "Mod+Shift+K", title: "别的看板", onPress: () => pressed.push("乙") },
		beta,
		kernel,
	);
	add({ id: "redo", key: "Mod+Shift+Z", title: "重做", onPress: () => pressed.push("保留") }, beta, kernel);
	assert.deepEqual(toasts, [
		["插件「乙」的快捷键 Ctrl+Shift+K 与「甲」冲突，未生效", "error"],
		["插件「乙」的快捷键 Ctrl+Shift+Z 是保留键，未生效", "error"],
	]);
	assert.equal(warnings.length, 2);
	assert.equal(match(key("KeyZ"), false), undefined);
	press("plugin-K");
	assert.deepEqual(pressed, ["甲", "甲"]);
	const plugins = groups(false).find(({ group }) => group === "插件");
	assert.deepEqual(
		JSON.parse(JSON.stringify(plugins.items)),
		[{ label: "打开看板 · 甲", combos: [["Ctrl", "Shift", "K"]] }],
		"只列生效的",
	);

	// 先登记的撤下后轮到下一个；onPress 出错只告警。
	board.dispose();
	press("plugin-K");
	assert.deepEqual(pressed, ["甲", "甲", "乙"]);
	second.dispose();
	assert.equal(match(key("KeyK"), false), undefined);
	assert.equal(press("plugin-K"), false);
	assert.equal(
		groups(false).find(({ group }) => group === "插件"),
		undefined,
		"没有插件快捷键时不列分组",
	);
	add(
		{
			id: "broken",
			key: "Mod+Shift+B",
			title: "出错",
			onPress() {
				throw new Error("坏了");
			},
		},
		alpha,
		kernel,
	);
	assert.equal(press("plugin-B"), true);
	assert.match(warnings.at(-1), /插件「甲」的快捷键「出错」出错/);
});
