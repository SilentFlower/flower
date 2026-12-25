import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import assert from "./dom-assert.mjs";

const read = (path) => readFileSync(new URL(`../workbench/${path}`, import.meta.url), "utf8");

/**
 * 在 linkedom 页面里载入公共部件与会话组件，计时器与时钟可手动推进。
 * @returns {object} 会话组件、页面、推进时钟与正在运行的计时器
 */
function load() {
	const { window, document } = parseHTML("<html><body></body></html>");
	// linkedom 不排版：在页面里且没有藏起的祖先即视为显示中。
	window.HTMLElement.prototype.getClientRects = function () {
		return this.isConnected && !this.closest("[hidden]") ? [{}] : [];
	};
	const intervals = new Map();
	let now = 100_000;
	let next = 1;
	const scope = {
		window,
		document,
		Date: { now: () => now },
		setInterval: (callback) => {
			intervals.set(next, callback);
			return next++;
		},
		clearInterval: (id) => intervals.delete(id),
	};
	runInNewContext(read("ui/foundation.js"), scope);
	runInNewContext(read("ui/agent.js"), scope);
	return {
		agentUI: window.agentUI,
		document,
		intervals,
		/** 推进时间并触发一次每秒计时。@param {number} ms 毫秒 */
		tick(ms) {
			now += ms;
			for (const callback of [...intervals.values()]) callback();
		},
		now: () => now,
	};
}

/** 7 个工具交替的已完成步骤，相邻不同类不会合并成一组。 */
const finished = Array.from({ length: 7 }, (_, index) => ({
	toolCallId: `call-${index}`,
	toolName: index % 2 ? "run_command" : "read_text_file",
	target: `第${index}个`,
	startedAt: 1,
	endedAt: 2,
}));

test("步骤列表：运行中标题后每秒刷新已用时间、只列最近 5 行；结束后停掉计时并列出全部", () => {
	const { agentUI, document, intervals, tick, now } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	const running = [
		...finished,
		{ toolCallId: "call-7", toolName: "read_text_file", target: "a/notes.txt", startedAt: 3 },
	];
	const record = { status: "running", startedAt: now() - 3000, steps: running };
	steps.update(running, record);
	const summary = steps.node.querySelector("summary");
	assert.equal(summary.querySelector(".step-title").textContent, "正在读取 notes.txt");
	assert.equal(summary.querySelector(".step-clock").textContent, "· 3 秒");
	const rows = () => [...steps.node.querySelectorAll("ol > li")].map((line) => line.textContent);
	assert.equal(rows().length, 6);
	assert.equal(rows()[0], "前面还有 3 项，结束后可查看全部");
	assert.match(rows().at(-1), /^正在读取 notes\.txt/);
	assert.equal(intervals.size, 1);
	tick(62_000);
	assert.equal(summary.querySelector(".step-clock").textContent, "· 1 分 5 秒");
	// 同样内容再次更新不另起计时器。
	steps.update(running, record);
	assert.equal(intervals.size, 1);

	const done = finished.concat({ ...running.at(-1), endedAt: 4 });
	steps.update(done, { ...record, status: "succeeded", endedAt: record.startedAt + 9000, steps: done });
	assert.equal(intervals.size, 0);
	assert.equal(summary.querySelector(".step-clock").textContent, "");
	assert.match(summary.textContent, /^已处理 9 秒 · /);
	// 结束后列出全部；最后一步读完后与前一个已读取的步骤合为一组。
	assert.equal(rows().length, 7);
});

test("步骤列表：多个运行中的列表共用一个计时器；藏起即注销（藏起期间结束也不空转），重新显示并更新后接着走", () => {
	const { agentUI, document, intervals, tick, now } = load();
	const pane = document.createElement("section");
	document.body.append(pane);
	const main = agentUI.toolSteps();
	const member = agentUI.toolSteps();
	document.body.append(main.node);
	pane.append(member.node);
	const record = { status: "running", startedAt: now(), steps: [], thoughts: [{ after: 0, text: "先想想" }] };
	main.update([], record);
	member.update([], record);
	assert.equal(intervals.size, 1);
	pane.hidden = true;
	tick(3000);
	assert.equal(main.node.querySelector(".step-clock").textContent, "· 3 秒");
	assert.equal(member.node.querySelector(".step-clock").textContent, "· 1 秒");
	// 重新显示：下一次更新时登记，接着走。
	pane.hidden = false;
	member.update([], record);
	assert.equal(member.node.querySelector(".step-clock").textContent, "· 3 秒");
	tick(1000);
	assert.equal(member.node.querySelector(".step-clock").textContent, "· 4 秒");
	main.update([], { ...record, status: "succeeded", endedAt: now() });
	assert.equal(intervals.size, 1);
	// 藏起期间结束（收不到终态）：藏起后的下一秒即注销，计时器停掉，不空转。
	pane.hidden = true;
	tick(1000);
	assert.equal(intervals.size, 0);
});

test("步骤列表：视图移出页面后计时停掉，重新挂上并更新时接着走", () => {
	const { agentUI, document, intervals, tick, now } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	const record = { status: "running", startedAt: now(), steps: [] };
	steps.update([], { ...record, thoughts: [{ after: 0, text: "先想想" }] });
	steps.node.remove();
	tick(1000);
	assert.equal(intervals.size, 0);
	document.body.append(steps.node);
	steps.update([], { ...record, thoughts: [{ after: 0, text: "先想想" }] });
	assert.equal(intervals.size, 1);
	assert.equal(steps.node.querySelector(".step-clock").textContent, "· 1 秒");
});

test("思考段：本次运行记下时长的写「思考 N 秒」，没有时长（重启或旧会话）只写「思考」", () => {
	const { agentUI, document } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	steps.update([], {
		status: "succeeded",
		startedAt: 1,
		endedAt: 9000,
		thoughts: [
			{ after: 0, text: "先读取说明文件。", ms: 2400 },
			{ after: 0, text: "再核对行动项。" },
		],
	});
	const labels = [...steps.node.querySelectorAll(".step-label")].map((node) => node.textContent);
	assert.deepEqual(labels, ["思考 2 秒", "思考"]);
	assert.match(steps.node.querySelector("summary").textContent, /思考 2 段$/);
});

test("运行中的思考：滚动显示去掉空行的原文，标签每秒走动，展开是原样；结束后藏起并停掉计时", () => {
	const { agentUI, document, intervals, tick, now } = load();
	const thought = agentUI.thinking();
	document.body.append(thought.node);
	const detail = "First, read the file.\n\nThen compare";
	thought.update("First, read the file.", detail, now() - 2000);
	assert.equal(thought.node.querySelector(".reasoning-label").textContent, "思考中 2 秒");
	assert.equal(thought.node.querySelector(".reasoning-line").textContent, "First, read the file.\nThen compare");
	assert.equal(thought.node.querySelector(".reasoning-text").textContent, detail);
	tick(3000);
	assert.equal(thought.node.querySelector(".reasoning-label").textContent, "思考中 5 秒");
	thought.update("");
	assert.equal(thought.node.hasAttribute("hidden"), true);
	assert.equal(intervals.size, 0);
});
