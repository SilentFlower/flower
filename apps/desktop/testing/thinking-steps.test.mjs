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
		window,
		agentUI: window.agentUI,
		document,
		intervals,
		/** 再载入一个界面脚本。@param {string} path 相对 workbench 的路径 */
		run: (path) => runInNewContext(read(path), scope),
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

test("步骤列表：运行中标题后每秒刷新已用时间、最多 5 行；结束后停掉计时并列出全部", () => {
	const { agentUI, document, intervals, tick, now } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	const running = [
		...finished,
		{ toolCallId: "call-7", toolName: "read_text_file", target: "a/notes.txt", startedAt: now() - 3000 },
	];
	const record = { status: "running", startedAt: now() - 9000, steps: running };
	steps.update(running, record);
	const summary = steps.node.querySelector("summary");
	assert.equal(summary.querySelector(".step-title").textContent, "正在读取 notes.txt");
	assert.equal(summary.querySelector(".step-clock").textContent, "· 3 秒", "写这一步的用时，不是整轮的");
	assert.equal(summary.querySelector(".step-total").textContent, "共 8 步 · 9 秒");
	assert.equal(summary.querySelector(".step-spinner").hasAttribute("hidden"), false);
	const rows = () => [...steps.node.querySelectorAll("ol > li")].map((line) => line.textContent);
	assert.equal(rows().length, 5);
	assert.equal(rows()[0], "前面还有 4 项，结束后可查看全部");
	assert.match(rows().at(-1), /^正在读取 notes\.txt/);
	assert.equal(intervals.size, 1);
	tick(62_000);
	assert.equal(summary.querySelector(".step-clock").textContent, "· 1 分 5 秒");
	assert.equal(summary.querySelector(".step-total").textContent, "共 8 步 · 1 分 11 秒");
	// 同样内容再次更新不另起计时器。
	steps.update(running, record);
	assert.equal(intervals.size, 1);

	const done = finished.concat({ ...running.at(-1), endedAt: 4 });
	steps.update(done, { ...record, status: "succeeded", endedAt: record.startedAt + 9000, steps: done });
	assert.equal(intervals.size, 0);
	assert.equal(summary.querySelector(".step-clock").textContent, "");
	assert.equal(summary.querySelector(".step-spinner").hasAttribute("hidden"), true);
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

test("运行中的思考：并在步骤框最后一行，只写最新一句；原文变化只改文字不重画，展开看原样", () => {
	const { window, agentUI, document } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	const record = { status: "running", steps: [], reasoning: "先读说明。", thinking: "先读说明。" };
	steps.update([], record, "正在思考");
	assert.equal(steps.node.hidden, false, "还没有步骤时也显示");
	assert.equal(steps.node.querySelector(".step-title").textContent, "正在思考");
	const row = steps.node.querySelector('[data-part="thinking"]');
	assert.equal(row.querySelector(".step-label").textContent, "思考中");
	assert.equal(row.querySelector(".step-what").textContent, "先读说明。");
	row.querySelector("details").open = true;
	row.querySelector("details").dispatchEvent(new window.Event("toggle"));
	const detail = "先读说明。\n\n再核对行动项";
	const label = row.querySelector(".step-label");
	steps.update([], { ...record, reasoning: "再核对行动项", thinking: detail }, "正在思考");
	assert.equal(row.querySelector(".step-label"), label, "同一段思考不重建节点，展开着读也不会被打断");
	assert.equal(row.querySelector(".step-what").textContent, "再核对行动项");
	assert.equal(row.querySelector(".step-thought-text").textContent, detail);
	// 想完：由「思考 N 秒」那一行接替，展开的仍展开。
	steps.update([], { status: "running", steps: [], thoughts: [{ after: 0, text: detail, ms: 2000 }] });
	assert.equal(steps.node.querySelector('[data-part="thinking"]'), null);
	assert.equal(steps.node.querySelector(".step-label").textContent, "思考 2 秒");
	assert.equal(steps.node.querySelector('li[data-state="thought"] details').open, true);
});

test("运行中的思考：占步骤框的一行，满了以后总行数不变；结束或停止时去掉", () => {
	const { agentUI, document, now } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	const all = Array.from({ length: 7 }, (_, index) => ({
		toolCallId: `s${index}`,
		toolName: index % 2 ? "run_command" : "read_file",
		target: `t${index}`,
		startedAt: now() - 8000,
		endedAt: now() - 7000,
	}));
	const rows = () => steps.node.querySelector("ol").children.length;
	const thinking = { reasoning: "接着看", thinking: "接着看" };
	let done;
	let record;
	// 刚好 5 行时开始思考（第一次出现「前面还有几项」）与早已超过时都一样高。
	for (const count of [5, 7]) {
		done = all.slice(0, count);
		record = { status: "running", startedAt: now() - 9000, steps: done };
		steps.update(done, record);
		assert.equal(rows(), 5);
		steps.update(done, { ...record, ...thinking }, "正在思考");
		assert.equal(rows(), 5);
	}
	assert.equal(steps.node.querySelector(".step-more").textContent, "前面还有 4 项，结束后可查看全部");
	assert.equal(steps.node.querySelector("ol").lastElementChild.dataset.state, "thinking");
	steps.update(done, { ...record, awaitingAnswer: true, reasoning: "接着看" });
	assert.equal(steps.node.querySelector('[data-state="thinking"]'), null, "等用户回答时不算在思考");
	steps.update(done, { ...record, status: "cancelled", reasoning: "接着看" });
	assert.equal(steps.node.querySelector('[data-state="thinking"]'), null);
});

test("运行状态：两步之间写在等模型并计时，慢了说明；正文输出中写正在回复；思考与停止各有说法", () => {
	const { agentUI, document, tick, now } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	const text = () => {
		const [title, clock] = [".step-title", ".step-clock"].map((name) => steps.node.querySelector(name).textContent);
		return [title, clock].filter(Boolean).join(" ");
	};
	const done = [0, 1].map((index) => ({
		toolCallId: `s${index}`,
		toolName: "run_command",
		target: "npm test",
		startedAt: now() - 8000 + index * 1000,
		endedAt: now() - 7000 + index * 1000,
	}));
	const record = { status: "running", startedAt: now() - 10_000, steps: done };
	steps.update(done, record);
	assert.equal(text(), "等模型回复 · 6 秒");
	assert.equal(steps.node.querySelector(".step-total").textContent, "共 2 步 · 10 秒");
	// 没有新事件也会随时间换说法。
	tick(30_000);
	assert.equal(text(), "等模型回复，这次响应较慢 · 36 秒");
	steps.update(done, { ...record, textAt: now() });
	assert.equal(text(), "正在回复");
	tick(3000);
	assert.equal(text(), "等模型回复 · 3 秒");
	steps.update(done, { ...record, thinkingSince: now() - 4000 }, "正在思考");
	assert.equal(text(), "正在思考 · 4 秒");
	steps.update(done, { ...record, status: "cancelling" });
	assert.equal(text(), "正在停止");
});

test("首包前的状态：没收到推理原文时写「等模型回复」，关闭思考也不会写成在思考；等久了写出时长；收到原文才写「正在思考」", () => {
	const { window, agentUI, document, run, now, tick } = load();
	run("ui/usage-format.js");
	window.flowerMarkdown = { view: () => ({ update() {}, flush() {}, dispose() {} }) };
	window.flowerAttachments = { view: () => Object.assign(() => {}, { dispose() {} }) };
	window.flowerBrand = { avatar: "", name: "Flower" };
	const scroll = document.createElement("div");
	const root = document.createElement("div");
	scroll.append(root);
	document.body.append(scroll);
	const thread = agentUI.thread(root, scroll, {}, document.createElement("button"));
	const record = { requestId: "a", status: "running", input: "你好", steps: [] };
	thread.update([record]);
	const status = root.querySelector(".status");
	assert.equal(status.textContent, "等模型回复");
	assert.equal(status.hasAttribute("data-thinking"), true, "等待时仍有扫光");
	const started = { ...record, startedAt: now() - 3000 };
	thread.update([started]);
	assert.equal(status.dataset.waited, undefined, "平时一两秒就有，不写时长");
	tick(9000);
	assert.deepEqual([status.textContent, status.dataset.waited], ["等模型回复", "12 秒"]);
	tick(28_000);
	assert.deepEqual([status.textContent, status.dataset.waited], ["等模型回复，这次响应较慢", "40 秒"]);
	thread.update([{ ...started, retry: { attempt: 1, reason: "timeout", until: now() + 2000 } }]);
	assert.equal(status.dataset.waited, undefined, "重试倒计时自己写着时间");
	thread.update([{ ...started, status: "cancelled" }]);
	assert.deepEqual([status.textContent, status.dataset.waited], ["已取消", undefined]);
	thread.update([{ ...record, reasoning: "先看问题。", thinking: "先看问题。" }]);
	assert.equal(status.textContent, "正在思考");
	thread.update([{ ...record, text: "你好" }]);
	assert.equal(status.textContent, "运行中");
});

test("插话之后的步骤与思考列在那条插话下面，前一段收成一行；之后没有内容时标出来，拿不到送达时刻时步骤不分", () => {
	const { window, agentUI, document, tick, now } = load();
	window.flowerMarkdown = { view: () => ({ update() {}, flush() {}, dispose() {} }) };
	window.flowerAttachments = { view: () => Object.assign(() => {}, { dispose() {} }) };
	window.flowerBrand = { avatar: "", name: "Flower" };
	const scroll = document.createElement("div");
	const root = document.createElement("div");
	scroll.append(root);
	document.body.append(scroll);
	const thread = agentUI.thread(root, scroll, {}, document.createElement("button"));
	const began = now();
	const read = (name, from, to) => ({
		toolCallId: name,
		toolName: "read_text_file",
		target: name,
		startedAt: began + from,
		...(to && { endedAt: began + to }),
	});
	const lists = () => [...root.querySelectorAll(".step-list")];
	const row = () => root.querySelector('[data-part="message-steer"]');
	const live = () => root.querySelector(".reply-live");
	const steer = { input: "只看差异大的", at: began + 4000, textOffset: 3 };
	const record = {
		requestId: "a",
		status: "running",
		input: "核对",
		text: "读完了",
		startedAt: began,
		thoughts: [{ after: 0, text: "先读报价" }],
		steps: [read("甲.xlsx", 1000, 2000)],
	};
	thread.update([record]);
	assert.equal(lists().length, 1);
	assert.equal(live().hidden, false);

	// 刚送达：前一段按送达时刻收尾并收起，后面还没有步骤，由末尾那一行说明在等。
	tick(6000);
	thread.update([{ ...record, steers: [steer] }]);
	assert.equal(lists().length, 2);
	assert.equal(lists()[0].open, false);
	assert.equal(lists()[0].querySelector(".step-title").textContent, "已处理 4 秒 · 读取 1 个文件、思考 1 段");
	assert.equal(lists()[1].hidden, true);
	assert.equal(live().hidden, false);
	assert.equal(live().textContent, "等模型回复 · 2 秒", "从插话送达起算");
	assert.equal(row().dataset.status, undefined);

	// 之后的步骤与思考只进第二段；框里写着在做什么，末尾不重复。
	const next = {
		...record,
		steers: [steer],
		thoughts: [...record.thoughts, { after: 1, text: "只留 5% 以上", steers: 1 }],
		steps: [...record.steps, read("乙.xlsx", 4000)],
	};
	thread.update([next]);
	assert.match(lists()[0].textContent, /甲\.xlsx/);
	assert.doesNotMatch(lists()[0].textContent, /乙\.xlsx|只留/);
	assert.equal(lists()[1].hidden, false);
	assert.deepEqual(
		[...lists()[1].querySelectorAll(":scope > ol > li")].map(({ dataset }) => dataset.state),
		["thought", "running"],
		"思考排在它之后的步骤前面",
	);
	assert.ok(row().nextElementSibling === lists()[1], "步骤框紧跟在插话后面");
	assert.equal(live().hidden, true);

	// 结束：各段写自己的用时。
	const ended = { ...next, status: "succeeded", endedAt: began + 9000, text: "读完了好的" };
	thread.update([{ ...ended, steps: [record.steps[0], read("乙.xlsx", 4000, 8000)] }]);
	assert.equal(lists()[1].querySelector(".step-title").textContent, "已处理 5 秒 · 读取 1 个文件、思考 1 段");
	assert.equal(row().dataset.status, undefined);

	// 刚插话就取消：后面什么都没有。
	thread.update([{ ...record, status: "cancelled", endedAt: began + 5000, steers: [steer] }]);
	assert.equal(row().dataset.status, "last");
	// 连着两条：中间没有内容，各自标出挨着的那一边。
	thread.update([{ ...next, steers: [steer, { ...steer, input: "金额用万元" }], thoughts: record.thoughts }]);
	assert.deepEqual(
		[...root.querySelectorAll('[data-part="message-steer"]')].map(({ dataset }) => dataset.status),
		["below", "above"],
	);
	assert.equal(lists()[1].hidden, true);
	assert.match(lists()[2].textContent, /乙\.xlsx/, "步骤归最后一条");
	// 没有送达时刻：步骤都留在第一段。
	thread.update([{ ...ended, steers: [{ ...steer, at: undefined }], thoughts: [] }]);
	assert.match(lists()[0].textContent, /甲\.xlsx[\s\S]*乙\.xlsx/);
	assert.equal(lists()[1].hidden, true);
	assert.equal(row().dataset.status, undefined, "后面还有正文");
});

/** 载入会话组件并建一条时间线，正文视图直接写原文。@returns {object} 页面、时间线更新与取节点的方法 */
function timelineOf(actions = {}) {
	const page = load();
	const { window, document, agentUI } = page;
	window.flowerMarkdown = {
		view: (root) => ({
			update(source) {
				if (root.textContent !== source) root.textContent = source;
			},
			flush() {},
			dispose() {},
		}),
	};
	window.flowerAttachments = { view: () => Object.assign(() => {}, { dispose() {} }) };
	window.flowerBrand = { avatar: "", name: "Flower" };
	const scroll = document.createElement("div");
	const root = document.createElement("div");
	scroll.append(root);
	document.body.append(scroll);
	const thread = agentUI.thread(root, scroll, actions, document.createElement("button"));
	const command = (id, from, to, textOffset, label) => ({
		toolCallId: id,
		toolName: "run_command",
		target: `cat ${id}\n| head`,
		...(label && { label }),
		startedAt: page.now() + from,
		...(to && { endedAt: page.now() + to }),
		...(textOffset !== undefined && { textOffset }),
	});
	return {
		...page,
		root,
		thread,
		command,
		show: (...records) => thread.update(records),
		/** 过程里看得见的各节，按显示顺序：进展写原文，步骤写标题。@param {Element} box 过程 @returns {string[]} 各节 */
		pieces: (box) =>
			[...box.querySelector(".step-process-body").children].map((node) =>
				node.dataset.part === "message-progress" ? node.textContent : `[${node.querySelector(".step-title").textContent}]`,
			),
		box: (index = 0) => root.querySelectorAll(".step-process")[index],
		body: (index = 0) => root.querySelectorAll('[data-part="message-body"]')[index].textContent,
		live: () => root.querySelector(".reply-live"),
	};
}

test("进展：运行中与步骤按先后平铺，末尾写正在做什么与整轮合计；完成后收成一行，只留答复", () => {
	const { show, pieces, box, body, live, root, command, now, tick } = timelineOf();
	const first = "我先看报错。";
	const second = "\n\n配置没问题，接着查网络。";
	const began = now();
	const base = { requestId: "a", status: "running", input: "看看", startedAt: began, thoughts: [] };
	const steps = [command("a", 0, 1000, first.length), command("b", 1000, 2000, first.length, "核对配置")];

	// 还没动手：先显示在正文里。
	show({ ...base, text: first, steps: [] });
	assert.equal(body(), first);
	assert.equal(box().hasAttribute("hidden"), true);
	// 开始用工具：就地变成进展。
	show({ ...base, text: first, steps });
	assert.deepEqual(pieces(box()), [first, "[运行 2 条命令]"]);
	assert.equal(body(), "");
	assert.equal(root.querySelector('[data-part="step-list"]').hidden, true, "原来的步骤框让位");
	const text = first + second;
	const running = [...steps, command("c", 5000, undefined, text.length, "抓包看网关")];
	tick(8000);
	show({ ...base, text, steps: running });
	assert.deepEqual(pieces(box()), [first, "[运行 2 条命令]", second.trim(), "[运行 1 条命令]"]);
	assert.deepEqual(
		[...box().querySelectorAll(".step-brief")].map(({ open }) => Boolean(open)),
		[false, false],
		"夹在中间的步骤先收起",
	);
	assert.equal(box().querySelector("summary").hasAttribute("hidden"), true, "平铺时没有总标题");
	assert.equal(box().dataset.part, undefined, "平铺时皮肤不加框");
	assert.equal(live().querySelector(".reply-live-text").textContent, "正在抓包看网关");
	assert.equal(live().querySelector(".reply-live-clock").textContent, " · 3 秒");
	assert.equal(live().querySelector(".reply-live-total").textContent, "共 3 步 · 8 秒");

	// 完成：收成一行，下面只留答复。
	const done = running.map((step) => ({ ...step, endedAt: step.endedAt ?? began + 9000 }));
	show({ ...base, status: "succeeded", endedAt: began + 10_000, text: `${text}\n\n是机房拦的。`, steps: done });
	assert.equal(box().open, false);
	assert.equal(box().dataset.part, "step-list");
	assert.equal(box().querySelector("summary").textContent, "已处理 10 秒 · 2 条进展、3 步");
	assert.equal(body(), "是机房拦的。");
	assert.equal(live().hidden, true);
	// 用户展开后再更新不会被收回去。
	box().open = true;
	show({ ...base, status: "succeeded", endedAt: began + 10_000, text: `${text}\n\n是机房拦的。`, steps: done });
	assert.equal(box().open, true);
});

test("进展：取消与失败的保持展开；没说过话的、没记下位置的旧记录照旧是一个步骤框加正文", () => {
	const { show, pieces, box, body, root, command, now } = timelineOf();
	const said = "先看一下。";
	const base = { requestId: "a", input: "看看", startedAt: now(), endedAt: now() + 3000, thoughts: [] };
	show({ ...base, status: "cancelled", text: said, steps: [command("a", 0, 1000, said.length)] });
	assert.equal(box().open, true);
	assert.deepEqual(pieces(box()), [said, "[运行 1 条命令]"]);
	assert.equal(box().querySelector("summary").textContent, "已取消，耗时 3 秒 · 1 条进展、1 步");

	const list = (id) =>
		root.querySelector(`[data-request="${id}"] [data-part="step-list"]`) ??
		root.lastElementChild.querySelector('[data-part="step-list"]');
	for (const steps of [[command("b", 0, 1000, 0)], [command("b", 0, 1000)]]) {
		show({ ...base, requestId: "b", status: "succeeded", text: "先看一下。看完了。", steps });
		assert.equal(box().hasAttribute("hidden"), true);
		assert.equal(list("b").querySelector(".step-title").textContent, "已处理 3 秒 · 运行 1 条命令");
		assert.equal(body(), "先看一下。看完了。");
	}
});

test("进展：插话前后各自切分，答复从最后一次工具调用之后算起；插话前的那段运行中不收", () => {
	const { show, pieces, box, body, root, command, now, live } = timelineOf();
	const began = now();
	const one = "查配置。";
	const two = "\n\n看到新截图了，继续查。";
	const steers = [{ steerId: "s", input: "完全请求不了", at: began + 3000, textOffset: one.length }];
	const steps = [command("a", 0, 2000, one.length), command("b", 4000, undefined, (one + two).length)];
	const running = { requestId: "a", status: "running", input: "看看", startedAt: began, thoughts: [], steers, steps };
	show({ ...running, text: one + two });
	assert.deepEqual(pieces(box(0)), [one, "[运行 1 条命令]"]);
	assert.equal(box(0).querySelector("summary").hasAttribute("hidden"), true);
	assert.deepEqual(pieces(box(1)), [two.trim(), "[运行 1 条命令]"]);
	assert.match(live().textContent, /共 2 步/);
	const done = [steps[0], { ...steps[1], endedAt: began + 6000 }];
	show({ ...running, status: "succeeded", endedAt: began + 7000, steps: done, text: `${one}${two}\n\n结论。` });
	assert.deepEqual(
		[0, 1].map((index) => box(index).querySelector("summary").textContent),
		["已处理 3 秒 · 1 条进展、1 步", "已处理 4 秒 · 1 条进展、1 步"],
	);
	assert.deepEqual([body(0), body(1)], ["", "结论。"]);
	assert.equal(root.querySelectorAll('[data-part="message-steer"]').length, 1);
});

test("命令步骤：标题写模型给的说明，点开是命令原文；带说明的不合并，没有说明的写命令本身", () => {
	const { agentUI, document, now } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	const step = (id, extra) => ({
		toolCallId: id,
		toolName: "run_command",
		startedAt: now(),
		endedAt: now() + 1,
		...extra,
	});
	const list = [
		step("a", { target: "git log -3\n  --stat", label: "查看最近三次提交" }),
		step("b", { target: "git status", label: "看有没有没提交的" }),
		step("c", { target: "npm test" }),
		step("d", { target: "npm run\nlint" }),
	];
	steps.update(list.slice(0, 3), { status: "succeeded", steps: list, startedAt: now(), endedAt: now() + 5 });
	const lines = () => [...steps.node.querySelectorAll(":scope > ol > li")];
	assert.deepEqual(
		lines().map((line) => line.querySelector(".step-what").textContent),
		["查看最近三次提交", "看有没有没提交的", "已运行 npm test"],
	);
	assert.equal(lines()[0].querySelector(".step-command").textContent, "git log -3\n  --stat");
	assert.equal(lines()[2].querySelector(".step-command"), null, "一行放得下的不用点开");
	steps.update([list[3]], { status: "succeeded", steps: [list[3]], startedAt: now(), endedAt: now() + 5 });
	assert.equal(lines()[0].querySelector(".step-what").textContent, "已运行 npm run lint");
	assert.equal(lines()[0].querySelector(".step-command").textContent, "npm run\nlint");
	assert.equal(agentUI.stepProgress({ ...list[0], endedAt: undefined }), "正在查看最近三次提交");
	assert.equal(agentUI.stepProgress({ ...list[0], endedAt: undefined, label: "正在抓包" }), "正在抓包");
});

test("还没送达的插话：排在回复末尾，可停止并发送；送达后由正式的那一条接替，不重复", () => {
	const calls = [];
	const { show, root, now } = timelineOf({ steerNow: (id) => calls.push(id) });
	const base = {
		requestId: "a",
		status: "running",
		input: "看看",
		text: "在查。",
		startedAt: now(),
		steps: [],
		thoughts: [],
	};
	const item = (id, input, extra) => ({ id, input, attachments: [], steering: true, ...extra });
	const rows = () => [...root.querySelectorAll('[data-part="message-steer"]')];
	const words = () =>
		rows().map(
			(row) => `${row.querySelector(".steer-label").textContent}：${row.querySelector(".steer-text").textContent}`,
		);
	show({ ...base, waitingSteers: [item("s1", "先别删"), item("s2", "只看看")] });
	assert.deepEqual(words(), ["插话 · 等这一步结束：先别删", "插话 · 等这一步结束：只看看"]);
	assert.deepEqual(
		rows().map(({ dataset }) => dataset.status),
		["below", "above last"],
	);
	assert.ok(rows()[0].previousElementSibling === root.querySelector(".reply-live"), "在运行状态那一行下面");
	rows()[1].querySelector(".steer-now").click();
	assert.deepEqual(calls, ["s2"]);
	show({ ...base, waitingSteers: [item("s2", "只看看", { sending: true })] });
	assert.deepEqual(words(), ["正在停止，马上发送…：只看看"]);
	assert.equal(rows()[0].querySelector(".steer-now").hasAttribute("hidden"), true);
	// 送达事件先到、排队还没移走。
	const steers = [{ steerId: "s2", input: "只看看", at: now(), textOffset: 3 }];
	show({ ...base, steers, waitingSteers: [item("s2", "只看看")] });
	assert.deepEqual(words(), ["插话：只看看"]);
	show({ ...base, steers });
	assert.equal(rows().length, 1);
});

test("子代理与伙伴往来的卡片按派出它的时候归段：插话之前派出的留在上面并照常更新，之后的在插话下面", () => {
	const { window, agentUI, document, run, now } = load();
	window.flowerMarkdown = { view: () => ({ update() {}, flush() {}, dispose() {} }) };
	window.flowerAttachments = { view: () => Object.assign(() => {}, { dispose() {} }) };
	window.flowerBrand = { avatar: "", name: "Flower" };
	run("ui/subagents.js");
	run("ui/partner-delegation.js");
	const began = now();
	const child = (name, status) => ({
		childId: name,
		toolCallId: `派${name}`,
		role: "research",
		name,
		task: name,
		status,
	});
	let rows = [child("甲", "running")];
	const scroll = document.createElement("div");
	const root = document.createElement("div");
	scroll.append(root);
	document.body.append(scroll);
	const actions = {
		subagents: { rows: () => rows, progress: () => "", startedAt: () => began, open() {}, control() {} },
		delegations: { partners: () => [], open() {}, stop() {} },
	};
	const thread = agentUI.thread(root, scroll, actions, document.createElement("button"));
	const call = (toolCallId, toolName, from, target) => ({
		toolCallId,
		toolName,
		target,
		startedAt: began + from,
		endedAt: began + from + 100,
	});
	const record = {
		requestId: "a",
		status: "running",
		input: "核对",
		text: "",
		startedAt: began,
		steps: [call("派甲", "subagent", 1000)],
		subagentResults: ["甲"],
	};
	thread.update([record]);
	const cards = (name) => [...root.querySelectorAll(name)].map((node) => (node.hidden ? "" : node.textContent));
	assert.match(cards(".subagent-card")[0], /甲/);

	rows = [child("甲", "succeeded"), child("乙", "running")];
	thread.update([
		{
			...record,
			steers: [{ input: "再查一下乙", at: began + 4000, textOffset: 0 }],
			steps: [...record.steps, call("派乙", "subagent", 5000), call("问", "ask_partner", 6000, "小林：看看口径")],
		},
	]);
	const [before, after] = cards(".subagent-card");
	assert.match(before, /甲/);
	assert.match(before, /已完成/, "插话之后才结束的，仍在原来那张上更新");
	assert.doesNotMatch(before, /乙/);
	assert.match(after, /乙/);
	assert.doesNotMatch(after, /甲/);
	assert.deepEqual(
		cards(".delegation-card").map((text) => text.includes("小林")),
		[false, true],
	);
	const row = root.querySelector('[data-part="message-steer"]');
	assert.equal(row.dataset.status, undefined, "下面有卡片，不算没有内容");
	assert.deepEqual(
		[...row.parentElement.children].slice(1).map(({ className }) => className),
		["steer-row", "step-list", "step-process", "subagent-card", "delegation-card", "tier3-share-piece", "reply-live"],
	);
	assert.deepEqual(
		[...root.querySelectorAll(".subagent-delivered")].map(({ hidden }) => hidden),
		[false],
		"带入结果的标签只在开头",
	);
});

test("运行状态：收起时标题下显示命令的最新一行输出，结束后去掉", () => {
	const { agentUI, document, now } = load();
	const steps = agentUI.toolSteps();
	document.body.append(steps.node);
	const step = { toolCallId: "a", toolName: "run_command", target: "node loop.mjs", startedAt: now() - 2000 };
	const record = { status: "running", startedAt: now() - 2000, steps: [step] };
	step.output = "[40] 还差 6448 次\n[45] 还差 6398 次\n";
	steps.update([step], record);
	const latest = steps.node.querySelector(".step-latest");
	assert.equal(latest.textContent, "[45] 还差 6398 次");
	assert.equal(steps.node.querySelector(".step-total").textContent, "", "只有一步时不重复写合计");
	const ended = { ...step, endedAt: now(), output: undefined };
	steps.update([ended], { ...record, steps: [ended] });
	assert.equal(latest.textContent, "");
});

test("排队行：插话后按钮换成「插话中」与「停止并发送」，正在停止时不能再操作；不能插话的直接给停止并发送", () => {
	const { agentUI, document } = load();
	const root = document.createElement("section");
	document.body.append(root);
	const calls = [];
	const update = agentUI.queueBar(root, {
		steer: (id) => calls.push(["steer", id]),
		sendNow: (id) => calls.push(["now", id]),
	});
	const item = { id: "a", input: "你点击快速开孔啊。", attachments: [] };
	const shown = (name) => !root.querySelector(name).hidden;
	update({ items: [item], paused: false, steerable: true });
	assert.deepEqual(
		[shown(".queue-steer:not(.queue-now)"), shown(".queue-now"), shown(".queue-steering")],
		[true, false, false],
	);
	update({ items: [{ ...item, steering: true }], paused: false, steerable: true });
	assert.deepEqual(
		[shown(".queue-steer:not(.queue-now)"), shown(".queue-now"), shown(".queue-steering")],
		[false, true, true],
	);
	assert.match(root.querySelector(".queue-steering").textContent, /^插话中/);
	root.querySelector(".queue-now").click();
	assert.deepEqual(calls.at(-1), ["now", "a"]);
	update({ items: [{ ...item, steering: true, sending: true }], paused: false, steerable: true });
	assert.deepEqual([shown(".queue-now"), shown(".queue-steering")], [false, true]);
	assert.match(root.querySelector(".queue-steering").textContent, /^正在停止/);
	assert.equal(root.querySelector(".queue-edit").disabled, true);
	update({ items: [{ ...item, plan: true }], paused: false, steerable: true });
	assert.deepEqual([shown(".queue-steer:not(.queue-now)"), shown(".queue-now")], [false, true]);
	update({ items: [item], paused: false, steerable: false });
	assert.equal(shown(".queue-now"), false, "没有在运行时没有可停的");
});

test("会话内的后台命令行：显示命令、用时与最新输出，可停止与查看，结束后收起并停掉计时", () => {
	const { window, document, intervals, tick, now, run } = load();
	run("ui/job-bar.js");
	const root = document.createElement("section");
	document.body.append(root);
	const calls = [];
	const bar = window.createJobBar(root, {
		stop: (id) => calls.push(["stop", id]),
		open: (id) => calls.push(["open", id]),
	});
	const job = { id: "1a2b3c4d", input: "node loop.mjs", at: now() - 5000, result: "[5]" };
	bar.update([job]);
	assert.equal(root.hidden, false);
	const row = root.querySelector(".job-row");
	assert.equal(row.querySelector(".job-name").textContent, "node loop.mjs");
	assert.equal(row.querySelector(".job-time").textContent, "5 秒");
	assert.equal(row.querySelector(".job-output").textContent, "[5]");
	bar.output("1a2b3c4d", "[5]\n[10] 还差 7198 次\n");
	bar.output("ffffffff", "别的命令");
	tick(1000);
	assert.equal(row.querySelector(".job-output").textContent, "[10] 还差 7198 次");
	assert.equal(row.querySelector(".job-time").textContent, "6 秒");
	bar.update([job]);
	assert.equal(root.querySelector(".job-row"), row, "状态更新不重建行，免得正要点的按钮被换掉");
	row.querySelector(".job-stop").click();
	row.querySelector(".job-open").click();
	assert.deepEqual(calls, [
		["stop", "1a2b3c4d"],
		["open", "1a2b3c4d"],
	]);
	bar.update([]);
	assert.equal(root.hidden, true);
	assert.equal(intervals.size, 0);
});

test("时间线：通话里说的几轮标「语音」，同一次通话只在第一轮前写时长；交给它做的事只算到开始，挂断后又做了多久不算", () => {
	const { window, agentUI, document } = load();
	window.flowerMarkdown = { view: () => ({ update() {}, flush() {}, dispose() {} }) };
	window.flowerAttachments = { view: () => Object.assign(() => {}, { dispose() {} }) };
	window.flowerBrand = { avatar: "", name: "Flower" };
	window.flowerUsage = { summary: () => "", details: () => [] };
	const root = document.createElement("div");
	const scroll = document.createElement("div");
	scroll.append(root);
	document.body.append(scroll);
	const thread = agentUI.thread(root, scroll, {}, document.createElement("button"));
	const turn = (requestId, extra) => ({
		requestId,
		input: requestId,
		text: "",
		status: "succeeded",
		steps: [],
		...extra,
	});
	const spoken = (call) => ({ call, said: "" });
	const records = [
		turn("typed", { runId: "run-0", startedAt: 0, endedAt: 500 }),
		turn("hello", { spoken: spoken("a"), startedAt: 1_000, endedAt: 5_000 }),
		turn("between", { runId: "run-1", startedAt: 6_000, endedAt: 9_000 }),
		turn("task", { spoken: spoken("a"), runId: "run-2", startedAt: 193_000, endedAt: 900_000 }),
		turn("again", { spoken: spoken("b"), startedAt: 1_000_000, endedAt: 1_005_000 }),
		// 还没开始的一轮没有时刻，不影响已有的时长。
		turn("waiting", { spoken: spoken("b"), status: "queued" }),
	];
	thread.update(records);
	const shown = (selector) =>
		[...root.children].map((node) => {
			const found = node.querySelector(selector);
			return found.hasAttribute("hidden") ? "" : found.textContent;
		});
	assert.deepEqual(shown(".call-divider"), ["", "语音通话 3 分 12 秒", "", "", "语音通话 5 秒", ""]);
	assert.deepEqual(shown(".user-message-voice"), ["", "语音", "", "语音", "语音", "语音"]);
	// 通话还在继续：后说的一句让时长变长。
	thread.update([...records.slice(0, 4), turn("later", { spoken: spoken("a"), startedAt: 200_000, endedAt: 241_000 })]);
	assert.equal(shown(".call-divider")[1], "语音通话 4 分");
	// 只派了活、没有说完的一问一答时量不出多长，不写「1 秒」。
	thread.update([records[3], { ...records[3], requestId: "task-2", runId: "run-3", startedAt: 800_000 }]);
	assert.deepEqual(shown(".call-divider"), ["语音通话", ""], "后一件等前一件做完才开始，不算通话时长");
});
