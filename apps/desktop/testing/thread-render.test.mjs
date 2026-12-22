import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";

const read = (path) => readFileSync(new URL(`../workbench/${path}`, import.meta.url), "utf8");

/**
 * 在 linkedom 页面里载入会话组件，并给时间线打上排版桩：滚动区视口顶部在 100、高 200，
 * 轮次从上到下紧挨着排，高度取自 heights（可在用例中途改，模拟估计高度与实际高度不同），位置随 scrollTop 变化。
 * 计算样式里带 data-cv="auto" 的轮次算作屏幕外跳过渲染；帧回调手动推进。
 * @returns {object} 会话组件、页面、滚动区、时间线、帧推进与高度表
 */
function load() {
	const { window, document } = parseHTML("<html><body></body></html>");
	const frames = [];
	const scroll = document.createElement("div");
	const root = document.createElement("div");
	scroll.append(root);
	document.body.append(scroll);
	const state = { heights: [], visible: true };
	scroll.scrollTop = 0;
	Object.defineProperties(scroll, {
		// 只算页面里已有的轮次：渲染前滚动区是空的。
		scrollHeight: {
			get: () =>
				Math.max(
					200,
					state.heights.slice(0, root.children.length).reduce((sum, height) => sum + height, 0),
				),
		},
		clientHeight: { value: 200 },
	});
	scroll.getBoundingClientRect = () => ({ top: 100, bottom: 300, height: 200 });
	scroll.getClientRects = () => (state.visible ? [{}] : []);
	window.HTMLElement.prototype.getBoundingClientRect = function () {
		const index = [...root.children].indexOf(this);
		if (index < 0) return { top: 0, bottom: 0, height: 0 };
		const top = 100 + state.heights.slice(0, index).reduce((sum, height) => sum + height, 0) - scroll.scrollTop;
		return { top, bottom: top + state.heights[index], height: state.heights[index] };
	};
	const scope = {
		window,
		document,
		requestAnimationFrame: (callback) => frames.push(callback),
		getComputedStyle: (node) => ({ contentVisibility: node.dataset.cv ?? "visible" }),
		matchMedia: () => ({ matches: true }),
		setTimeout: () => 0,
		clearTimeout: () => {},
	};
	// 平滑滚动当作还在途中：终点不立即生效。
	scroll.scrollTo = () => {};
	runInNewContext(read("ui/foundation.js"), scope);
	runInNewContext(read("ui/agent.js"), scope);
	return {
		agentUI: window.agentUI,
		document,
		scroll,
		root,
		state,
		/** 推进一帧。@returns {void} */
		frame() {
			for (const callback of frames.splice(0)) callback();
		},
	};
}

/**
 * 计数的自定义消息视图（与群聊相同的扩展方式）。
 * @param {Document} document 页面
 * @param {Map<string, number>} counts 各轮被更新的次数
 * @param {string} [cv] 轮次的 content-visibility
 * @returns {object} 时间线动作
 */
function countingViews(document, counts, cv) {
	return {
		view(id) {
			const node = document.createElement("article");
			node.dataset.request = id;
			if (cv) node.dataset.cv = cv;
			return { node, update: () => counts.set(id, (counts.get(id) ?? 0) + 1), dispose() {} };
		},
	};
}

const records = (...ids) => ids.map((requestId) => ({ requestId }));

test("时间线：给出动过的轮次时只更新这些、新出现的与前后两次的最后一轮，缺省时全部更新", () => {
	const { agentUI, document, scroll, root, state } = load();
	const counts = new Map();
	const thread = agentUI.thread(root, scroll, countingViews(document, counts), document.createElement("button"));
	state.heights = [100, 100, 100, 100];
	const list = records("a", "b", "c", "d");
	thread.update(list);
	thread.update(list, false, new Set(["b"]));
	assert.deepEqual(Object.fromEntries(counts), { a: 1, b: 2, c: 1, d: 2 });
	// 新的一轮出现：它本身与上次的最后一轮（重新回答等按钮随之隐藏）都要更新。
	list.push({ requestId: "e" });
	state.heights.push(100);
	thread.update(list, false, new Set(["e"]));
	assert.deepEqual(Object.fromEntries(counts), { a: 1, b: 2, c: 1, d: 3, e: 1 });
	thread.update(list);
	assert.deepEqual(Object.fromEntries(counts), { a: 2, b: 3, c: 2, d: 4, e: 2 });
	// 只给动过的轮次时，顺序变化照样重排，没动过的轮次不更新。
	thread.update([list[1], list[0], list[2], list[3], list[4]], false, new Set(["c"]));
	assert.deepEqual(
		[...root.children].map((node) => node.dataset.request),
		["b", "a", "c", "d", "e"],
	);
	assert.deepEqual(Object.fromEntries(counts), { a: 2, b: 3, c: 3, d: 4, e: 3 });
});

test("时间线：切走时按最上面那一轮与轮内偏移记位置，切回后各轮高度变了仍回到同一轮的同一位置", () => {
	const { agentUI, document, scroll, root, state } = load();
	const thread = agentUI.thread(root, scroll, countingViews(document, new Map()), document.createElement("button"));
	state.heights = [100, 100, 100, 100, 100];
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	// 往上翻到第二轮中间：第二轮开头在视口顶部上方 50 像素。
	scroll.dispatchEvent(Object.assign(new document.defaultView.Event("wheel"), { deltaY: -1 }));
	scroll.scrollTop = 150;
	thread.reset("A", "B");
	state.heights = [80];
	thread.update(records("x"));
	// 回来时屏幕外的轮次按估计高度占位（这里每轮 300）：像素位置 150 会落在第一轮里。
	thread.reset("B", "A");
	state.heights = [300, 300, 300, 300, 300];
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	assert.equal(scroll.scrollTop, 350);
});

test("时间线：会话区已藏起时（选中群聊先藏起再切换）用最近一次滚动停下时记下的位置；那一轮不在了按像素位置", () => {
	const { agentUI, document, scroll, root, state } = load();
	const thread = agentUI.thread(root, scroll, countingViews(document, new Map()), document.createElement("button"));
	state.heights = [100, 100, 100, 100, 100];
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	scroll.dispatchEvent(Object.assign(new document.defaultView.Event("wheel"), { deltaY: -1 }));
	scroll.scrollTop = 150;
	scroll.dispatchEvent(new document.defaultView.Event("scrollend"));
	// display: none 后读不到位置。
	state.visible = false;
	scroll.scrollTop = 0;
	thread.reset("A", "");
	state.visible = true;
	thread.reset("", "A");
	state.heights = [300, 300, 300, 300, 300];
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	assert.equal(scroll.scrollTop, 350);

	// 再离开一次，回来时第二轮已被移除（如重新回答）：按离开时的像素位置。
	scroll.dispatchEvent(Object.assign(new document.defaultView.Event("wheel"), { deltaY: -1 }));
	thread.reset("A", "B");
	thread.update(records("x"));
	thread.reset("B", "A");
	state.heights = [300, 300, 300, 300];
	thread.update(records("r0", "r2", "r3", "r4"));
	assert.equal(scroll.scrollTop, 350);
});

test("时间线：贴底离开切回仍贴底；滚到底前把屏幕上的最后几轮按实际内容排好，两帧后恢复跳过", () => {
	const { agentUI, document, scroll, root, state, frame } = load();
	const thread = agentUI.thread(
		root,
		scroll,
		countingViews(document, new Map(), "auto"),
		document.createElement("button"),
	);
	state.heights = [120, 120, 120, 120];
	thread.update(records("r0", "r1", "r2", "r3"));
	assert.equal(scroll.scrollTop, 480);
	thread.reset("A", "B");
	state.heights = [80];
	thread.update(records("x"));
	thread.reset("B", "A");
	state.heights = [150, 150, 150, 150];
	thread.update(records("r0", "r1", "r2", "r3"));
	assert.equal(scroll.scrollTop, 600);
	// 视口高 200：最后两轮（各 150）盖满视口，暂时照常渲染；更早的轮次不动。
	const shown = () => [...root.children].map((node) => node.style.contentVisibility || "");
	assert.deepEqual(shown(), ["", "", "visible", "visible"]);
	frame();
	assert.deepEqual(shown(), ["", "", "visible", "visible"]);
	frame();
	assert.deepEqual(shown(), ["", "", "", ""]);
});

test("时间线：会话区藏起时（管理页盖住）不消耗待恢复的位置，重新显示后的那次重绘再回到原处", () => {
	const { agentUI, document, scroll, root, state } = load();
	const thread = agentUI.thread(root, scroll, countingViews(document, new Map()), document.createElement("button"));
	state.heights = [100, 100, 100, 100, 100];
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	scroll.dispatchEvent(Object.assign(new document.defaultView.Event("wheel"), { deltaY: -1 }));
	scroll.scrollTop = 150;
	thread.reset("A", "B");
	thread.update(records("x"));
	state.visible = false;
	thread.reset("B", "A");
	state.heights = [300, 300, 300, 300, 300];
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	assert.equal(scroll.scrollTop, 0);
	state.visible = true;
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	assert.equal(scroll.scrollTop, 350);
});

test("时间线：点「回到底部」即恢复跟随，平滑滚动途中回复继续变高也贴到新的底部", () => {
	const { agentUI, document, scroll, root, state } = load();
	const bottom = document.createElement("button");
	const thread = agentUI.thread(root, scroll, countingViews(document, new Map()), bottom);
	state.heights = [100, 100, 100, 100];
	const list = records("r0", "r1", "r2", "r3");
	thread.update(list);
	scroll.dispatchEvent(Object.assign(new document.defaultView.Event("wheel"), { deltaY: -1 }));
	scroll.scrollTop = 50;
	bottom.dispatchEvent(new document.defaultView.Event("click"));
	state.heights[3] = 180;
	thread.update(list, false, new Set(["r3"]));
	assert.equal(scroll.scrollTop, 480);
});

test("时间线：贴底时跳到已在底部的最后一轮不停止跟随；跳到更早的轮次才停止", () => {
	const { agentUI, document, scroll, root, state } = load();
	const thread = agentUI.thread(root, scroll, countingViews(document, new Map()), document.createElement("button"));
	state.heights = [100, 100, 100, 60];
	const list = records("r0", "r1", "r2", "r3");
	thread.update(list);
	assert.equal(scroll.scrollTop, 360);
	thread.reveal("r3");
	state.heights[3] = 120;
	thread.update(list, false, new Set(["r3"]));
	assert.equal(scroll.scrollTop, 420);
	thread.reveal("r1");
	state.heights[3] = 200;
	thread.update(list, false, new Set(["r3"]));
	assert.equal(scroll.scrollTop, 420);
});

test("时间线：会话区藏起时跳转不执行也不消耗待恢复的位置，重新显示后再跳", () => {
	const { agentUI, document, scroll, root, state } = load();
	const thread = agentUI.thread(root, scroll, countingViews(document, new Map()), document.createElement("button"));
	state.heights = [100, 100, 100, 100, 100];
	state.visible = false;
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	assert.equal(thread.reveal("r2"), false);
	state.visible = true;
	thread.update(records("r0", "r1", "r2", "r3", "r4"));
	assert.equal(thread.reveal("r2"), true);
	// 平滑滚动的桩不改位置：这里只核对跳转执行了，终点由 Windows 验收核对。
});

test("回复选区工具条：没有选区时滚动不读选区，选区变化后才重新计算", () => {
	const { agentUI, document, scroll, frame } = load();
	let reads = 0;
	document.getSelection = () => {
		reads++;
		return { isCollapsed: true, rangeCount: 0 };
	};
	const toolbar = document.createElement("div");
	agentUI.selectionActions(scroll, toolbar, {});
	scroll.dispatchEvent(new document.defaultView.Event("scroll"));
	frame();
	assert.equal(reads, 0);
	document.dispatchEvent(new document.defaultView.Event("selectionchange"));
	frame();
	assert.equal(reads, 1);
	scroll.dispatchEvent(new document.defaultView.Event("scroll"));
	frame();
	assert.equal(reads, 1);
});
