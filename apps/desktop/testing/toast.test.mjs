import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import assert from "./dom-assert.mjs";

function stack(limit) {
	const window = {};
	runInNewContext(readFileSync(new URL("../workbench/ui/toast.js", import.meta.url), "utf8"), { window });
	return window.flowerToast.toastStack(limit);
}

test("Toast 最多保留三条，超出时先移除最早的非错误提示", () => {
	const toasts = stack();
	toasts.push({ text: "一", tone: "error" });
	toasts.push({ text: "二", tone: "neutral" });
	toasts.push({ text: "三", tone: "neutral" });
	const { evicted } = toasts.push({ text: "四", tone: "neutral" });
	assert.deepEqual(
		Array.from(evicted, ({ text }) => text),
		["二"],
	);
	assert.deepEqual(
		Array.from(toasts.items, ({ text }) => text),
		["一", "三", "四"],
	);
	// 全是错误时移除最早的一条。
	const errors = stack();
	for (const text of ["甲", "乙", "丙", "丁"]) errors.push({ text, tone: "error" });
	assert.deepEqual(
		Array.from(errors.items, ({ text }) => text),
		["乙", "丙", "丁"],
	);
});

test("Toast 相同文案与色调去重，带操作的提示各自独立", () => {
	const toasts = stack();
	const first = toasts.push({ text: "已复制回复原文。", tone: "neutral" });
	const again = toasts.push({ text: "已复制回复原文。", tone: "neutral" });
	assert.equal(again.added, false);
	assert.equal(again.item, first.item);
	assert.equal(toasts.push({ text: "已复制回复原文。", tone: "error" }).added, true);
	const undo = { label: "撤销", run() {} };
	assert.equal(toasts.push({ text: "已删除会话", tone: "neutral", action: undo }).added, true);
	assert.equal(toasts.push({ text: "已删除会话", tone: "neutral", action: undo }).added, true);
	assert.equal(toasts.items.length, 3);
	assert.equal(toasts.remove(toasts.items[0]), true);
	assert.equal(toasts.remove({}), false);
});

test("Toast 停留时间：普通提示按字数 2～6 秒，错误与带操作的 8 秒", () => {
	const window = {};
	runInNewContext(readFileSync(new URL("../workbench/ui/toast.js", import.meta.url), "utf8"), { window });
	const { duration } = window.flowerToast;
	assert.equal(duration("已复制回复原文。", "neutral", false), 2000);
	assert.equal(duration("一".repeat(35), "neutral", false), 4000);
	assert.equal(duration("一".repeat(200), "neutral", false), 6000);
	assert.equal(duration("已复制回复原文。", "error", false), 8000);
	assert.equal(duration("已删除会话", "neutral", true), 8000);
});

test("Toast 关闭时先设为 inert 再移除，没有动效时立即移除", async () => {
	const { window, document } = parseHTML('<div id="toasts"></div><textarea id="prompt"></textarea>');
	const scope = { window, document, setTimeout, clearTimeout };
	runInNewContext(readFileSync(new URL("../workbench/ui/foundation.js", import.meta.url), "utf8"), scope);
	runInNewContext(readFileSync(new URL("../workbench/ui/toast.js", import.meta.url), "utf8"), scope);
	const region = document.getElementById("toasts");
	const toast = window.flowerToast.mount(region);
	let undone = 0;
	toast("已删除会话", { action: { label: "撤销", run: () => undone++ } });
	const node = region.querySelector(".toast");
	node.querySelector(".toast-action").click();
	assert.equal(undone, 1);
	assert.equal(node.inert, true, "淡出期间不能再点");
	assert.equal(node.hasAttribute("data-leaving"), true);
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(!region.querySelector(".toast"));
});
