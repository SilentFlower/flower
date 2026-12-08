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
	assert.deepEqual(plain(table.map(({ action }) => action)), ["new", "sidebar", "panel", "search", "settings", "help"]);
	assert.deepEqual(plain(keys("new", false)), { keys: ["Ctrl", "N"], aria: "Control+N" });
	assert.deepEqual(plain(keys("help", true)), { keys: ["⌘", "/"], aria: "Meta+/" });
	assert.deepEqual(plain(keys("settings", false).keys), ["Ctrl", ","]);
});
