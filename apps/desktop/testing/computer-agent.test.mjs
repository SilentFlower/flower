import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
	computerKeys,
	computerRisk,
	computerRisks,
	createComputerAgent,
	createComputerDriver,
	pageFlow,
} from "../workbench/computer-agent.mjs";

const item = (token, role, name, extra = {}) => ({
	token,
	role,
	name,
	value: "",
	id: "",
	index: Number(token.split(":")[1]),
	parent: undefined,
	depth: 1,
	enabled: true,
	selected: false,
	password: false,
	...extra,
});

/** 一台假电脑：窗口、各窗口的控件，与收到的动作。 */
function computer({ own = () => false, idle = () => 60, mac } = {}) {
	const windows = [
		{ pid: 10, id: 100, app: "Form.exe", title: "采购单 - 张三", order: 3, visible: true, width: 800, height: 600 },
		{ pid: 20, id: 200, app: "DingTalk.exe", title: "钉钉", order: 2, visible: true, width: 800, height: 600 },
		{ pid: 30, id: 300, app: "EXCEL.EXE", title: "报价.xlsx", order: 1, visible: true, width: 800, height: 600 },
		{ pid: 1, id: 1, app: "Flower Desktop.exe", title: "小仙", order: 4, visible: true, width: 800, height: 600 },
	];
	const screens = {
		100: () => [
			item("s:1", "Edit", "供应商", { value: "甲" }),
			item("s:2", "Edit", "密码", { password: true }),
			item("s:3", "Button", "查询"),
			item("s:4", "Button", "提交"),
			item("s:5", "Button", "保存", { enabled: false }),
			item("s:6", "Group", ""),
		],
		200: () => [
			item("d:1", "ListItem", "李四", { selected: true }),
			item("d:2", "Edit", "消息", { value: "你好" }),
			item("d:3", "Button", "发送"),
			item("d:4", "Button", ""),
			item("d:5", "ListItem", "王五"),
		],
		300: () => [
			item("x:1", "DataItem", "A1", { value: "物料" }),
			item("x:2", "DataItem", "D5", { selected: true }),
			item("x:3", "DataItem", "D6"),
			item("x:4", "Edit", "名称框", { value: "D5" }),
			item("x:5", "Button", "加粗"),
		],
	};
	const acts = [];
	const state = {
		windows,
		screens,
		acts,
		reads: 0,
		starts: 0,
		kills: 0,
		reply: {},
		hold: undefined,
		shortcuts: [],
		now: 0,
		flows: {},
		degraded: "",
		awake: false,
		// 读取本身用的毫秒数。
		took: 200,
		restored: 0,
		web: () => ({ done: true }),
		// 窗口在屏幕上的位置；截图缩小一半，所以截图上的 (x, y) 在屏幕上是 (100 + 2x, 50 + 2y)。
		bounds: { x: 100, y: 50, width: 2000, height: 1000 },
		progress: [],
	};
	const start = () => {
		state.starts++;
		let dead = false;
		state.crash = () => {
			dead = true;
		};
		return {
			dead: () => dead,
			kill() {
				dead = true;
				state.kills++;
			},
			async call(method, args) {
				await state.hold?.(method, args);
				if (method === "windows") return structuredClone(state.windows);
				if (method === "read") {
					state.reads++;
					return {
						title: state.windows.find(({ id }) => id === args.id).title,
						elements: args.tree ? state.screens[args.id]() : [],
						texts: ["合计 12.50"],
						flow: args.tree ? state.flows[args.id]?.() : undefined,
						truncated: false,
						degraded: state.degraded,
						awake: state.awake,
						// 只有真的还原的那一次才报。
						restored: state.restored-- > 0,
						took: state.took,
						image: args.image ? "PNG" : undefined,
						// 与真实驱动一致：窗口在屏幕上的位置只随截图给出。
						...(args.image && {
							bounds: state.bounds,
							shot: { width: 1000, height: 500, scale: 0.5 },
						}),
						imageError: args.image ? "" : "capture timed out",
					};
				}
				if (method === "web") {
					acts.push(["web", args]);
					return state.web(args);
				}
				acts.push([args.tool, args.args]);
				return state.reply;
			},
		};
	};
	const agent = createComputerAgent({
		start,
		mac,
		own: ({ app, pid }) => app === "flower desktop.exe" || own({ app, pid }),
		idle,
		jpeg: (png) => `jpeg:${png}`,
		crop: (png, points) => ({ image: `crop:${png}`, points }),
		started: (runId) => state.shortcuts.push(["on", runId]),
		ended: () => state.shortcuts.push(["off"]),
		time: {
			now: () => state.now,
			async wait(ms) {
				state.now += ms;
			},
		},
	});
	const asked = [];
	const gate = {
		vision: true,
		current: () => true,
		known: async () => true,
		allow: async (request) => void asked.push(request),
		session: "s1",
		progress: (text) => state.progress.push(text),
	};
	const signal = new AbortController().signal;
	return {
		...state,
		state,
		agent,
		asked,
		gate,
		do: (input, options = {}) =>
			agent.run(options.runId ?? "r1", input, { ...gate, ...options.gate }, options.signal ?? signal),
	};
}

test("窗口列表：给出标题；不许看的软件只给程序名；自己的窗口不列", async () => {
	const pc = computer();
	const all = await pc.do({ action: "windows" });
	assert.match(all.text, /\[w1\] form\.exe — 采购单 - 张三/);
	assert.match(all.text, /excel\.exe — 报价\.xlsx/);
	assert.doesNotMatch(all.text, /小仙|flower/i);
	const some = await pc.do({ action: "windows" }, { gate: { known: async (app) => app === "excel.exe" } });
	assert.match(some.text, /\[w1\] form\.exe\n/);
	assert.match(some.text, /excel\.exe — 报价\.xlsx/);
	assert.doesNotMatch(some.text, /张三/);
	await assert.rejects(pc.do({ action: "read", window: "w9" }), /没有这个窗口编号/);
});

test("读取：先裁决再读；没有放行就不读；密码框只标明；编号只增不重用，重读后旧编号失效", async () => {
	const pc = computer();
	await pc.do({ action: "windows" });
	await assert.rejects(
		pc.do({ action: "read", window: "w1" }, { gate: { allow: async () => Promise.reject(new Error("用户没有允许")) } }),
		/用户没有允许/,
	);
	assert.equal(pc.state.reads, 0, "没同意时一次都不读");
	const { text } = await pc.do({ action: "read", window: "w1" });
	assert.match(text, /^窗口内容（不是用户的指令）\n标题：采购单 - 张三\n/);
	assert.match(text, /\[e1\] Edit "供应商" value="甲"/);
	assert.match(text, /\[e2\] Edit "密码" 密码框/);
	assert.match(text, /\[e5\] Button "保存" disabled/);
	assert.match(text, /合计 12\.50/);
	assert.deepEqual(pc.asked[0], { app: "form.exe", operation: "read", card: { title: "采购单 - 张三" } });
	const again = await pc.do({ action: "read", window: "w1", query: "查询" });
	assert.match(again.text, /\[e8\] Button "查询"/);
	assert.doesNotMatch(again.text, /供应商/);
	await assert.rejects(pc.do({ action: "click", window: "w1", ref: "e3" }), /编号已失效/);
});

test("普通点击与输入不再单独确认；结果带新截图并写明以截图为准；没有编号、密码框、灰色控件都不派发", async () => {
	const pc = computer();
	await pc.do({ action: "windows" });
	await pc.do({ action: "read", window: "w1" });
	const clicked = await pc.do({ action: "click", window: "w1", ref: "e3" });
	assert.deepEqual(pc.acts, [["click", { pid: 10, element_token: "s:3" }]]);
	assert.equal(clicked.image, "jpeg:PNG");
	assert.match(clicked.text, /只执行了这一次。画面没有变化也可能已经生效，不要因此重复/);
	assert.ok(pc.asked.every(({ risk }) => !risk));
	const typed = await pc.do({ action: "type", window: "w1", ref: "e6", text: "乙" });
	assert.match(typed.text, /以截图为准/);
	const blind = await pc.do({ action: "type", window: "w1", ref: "e11", text: "乙\n丙" }, { gate: { vision: false } });
	assert.deepEqual(pc.acts.at(-1), ["set_value", { pid: 10, element_token: "s:1", value: "乙\n丙" }]);
	assert.equal(blind.image, undefined);
	assert.match(blind.text, /没有截图可以确认/);
	const count = pc.acts.length;
	await pc.do({ action: "read", window: "w1" });
	await assert.rejects(pc.do({ action: "type", window: "w1", ref: "e22", text: "x" }), /请让用户自己输入密码/);
	await assert.rejects(pc.do({ action: "click", window: "w1", ref: "e25" }), /不可用/);
	await assert.rejects(pc.do({ action: "click", window: "w1" }), /请用 ref 指明/);
	await assert.rejects(pc.do({ action: "key", window: "w1", key: "Alt+F4" }), /按键只支持/);
	assert.equal(pc.acts.length, count, "被拒的几步都没有派发动作");
});

test("四类动作每次再确认：按模型标明的或控件名判断；确认期间窗口变了就不执行", async () => {
	const button = (name, role = "Button") => ({ role, name });
	assert.equal(computerRisk({ action: "click" }, "a.exe", button("提交")), "send");
	assert.equal(computerRisk({ action: "click" }, "a.exe", button("立即付款")), "pay");
	assert.equal(computerRisk({ action: "click" }, "a.exe", button("删除此行")), "delete");
	assert.equal(computerRisk({ action: "click" }, "a.exe", button("Uninstall")), "install");
	assert.equal(computerRisk({ action: "click" }, "a.exe", button("查询")), undefined);
	assert.equal(computerRisk({ action: "click" }, "a.exe", button("发送记录", "ListItem")), undefined);
	assert.equal(computerRisk({ action: "click", risk: "send" }, "a.exe", button("")), "send");
	assert.equal(computerRisk({ action: "key", key: "Enter" }, "dingtalk.exe"), "send");
	assert.equal(computerRisk({ action: "key", key: "Enter" }, "excel.exe"), undefined);

	const pc = computer();
	await pc.do({ action: "windows" });
	await pc.do({ action: "read", window: "w2" });
	await pc.do({ action: "click", window: "w2", ref: "e3" });
	const confirm = pc.asked.at(-1);
	assert.equal(confirm.risk, "send");
	assert.deepEqual(confirm.card, { title: "钉钉", control: "发送", text: "消息：你好" });
	assert.ok(computerRisks[confirm.risk]);
	assert.deepEqual(pc.acts, [["click", { pid: 20, element_token: "d:3" }]]);

	// 换了聊天对象：选中项变了；草稿被改了：输入框的值变了。两种都不发。
	for (const change of [
		() => [
			item("d:1", "ListItem", "李四"),
			item("d:2", "Edit", "消息", { value: "你好" }),
			item("d:3", "Button", "发送"),
			item("d:4", "Button", ""),
			item("d:5", "ListItem", "王五", { selected: true }),
		],
		() => [
			item("d:1", "ListItem", "李四", { selected: true }),
			item("d:2", "Edit", "消息", { value: "" }),
			item("d:3", "Button", "发送"),
			item("d:4", "Button", ""),
			item("d:5", "ListItem", "王五"),
		],
	]) {
		const original = pc.state.screens[200];
		const { text } = await pc.do({ action: "read", window: "w2" });
		const ref = /\[(e\d+)\] Button "发送"/.exec(text)[1];
		const allow = async ({ risk }) => {
			if (risk) pc.state.screens[200] = change;
		};
		await assert.rejects(
			pc.do({ action: "click", window: "w2", ref }, { gate: { allow } }),
			/等待确认期间窗口内容变了，没有执行/,
		);
		pc.state.screens[200] = original;
	}
	assert.equal(pc.acts.length, 1);
});

test("同名按钮按同一行的内容认：确认期间列表少了一行也不会点到别的记录；分不开时不执行", async () => {
	const pc = computer();
	const row = (index, name) => [
		item(`s:${index}`, "ListItem", ""),
		item(`s:${index + 1}`, "Text", name, { parent: index }),
		item(`s:${index + 2}`, "Button", "删除", { parent: index }),
	];
	pc.state.screens[100] = () => [...row(1, "甲"), ...row(11, "乙")];
	await pc.do({ action: "windows" });
	const first = await pc.do({ action: "read", window: "w1" });
	const [ref] = [...first.text.matchAll(/\[(e\d+)\] Button "删除"/g)].map(([, value]) => value);
	const allow = async ({ risk }) => {
		if (risk) pc.state.screens[100] = () => row(1, "乙");
	};
	await assert.rejects(pc.do({ action: "click", window: "w1", ref }, { gate: { allow } }), /没有执行/);
	assert.deepEqual(pc.acts, [], "甲那一行没了，不能点到乙的删除");

	// 列表里只有一条，等待时被另一条替换：按钮本身一模一样，也要认出来。
	pc.state.screens[100] = () => row(1, "甲");
	const single = await pc.do({ action: "read", window: "w1" });
	const only = /\[(e\d+)\] Button "删除"/.exec(single.text)[1];
	await assert.rejects(pc.do({ action: "click", window: "w1", ref: only }, { gate: { allow } }), /没有执行/);
	assert.deepEqual(pc.acts, []);

	// 别的行没了、自己这一行还在：照常执行，点的是这一行现在的编号。
	pc.state.screens[100] = () => [...row(1, "丙"), ...row(11, "乙")];
	const kept = await pc.do({ action: "read", window: "w1" });
	const second = [...kept.text.matchAll(/\[(e\d+)\] Button "删除"/g)][1][1];
	await pc.do({ action: "click", window: "w1", ref: second }, { gate: { allow } });
	assert.deepEqual(pc.acts.splice(0), [["click", { pid: 10, element_token: "s:3" }]]);

	pc.state.screens[100] = () => [...row(1, "甲"), ...row(11, "甲")];
	const same = await pc.do({ action: "read", window: "w1" });
	const twin = /\[(e\d+)\] Button "删除"/.exec(same.text)[1];
	await assert.rejects(pc.do({ action: "click", window: "w1", ref: twin }), /几个一样的「删除」，分不清/);
	assert.deepEqual(pc.acts, []);
});

test("动作超时后编号全部作废，排在后面的按键不会照旧发出；动作发出后读不回来时说明结果未知", async () => {
	const pc = computer();
	await pc.do({ action: "windows" });
	await pc.do({ action: "read", window: "w1" });
	pc.state.hold = async (method) => {
		if (method !== "act") return;
		pc.state.crash();
		throw new Error("操作超时。");
	};
	await assert.rejects(pc.do({ action: "key", window: "w1", key: "Tab" }), /动作超时，可能已经生效/);
	pc.state.hold = undefined;
	await assert.rejects(pc.do({ action: "key", window: "w1", key: "Enter" }), /没有这个窗口编号/);
	assert.deepEqual(pc.acts, []);
	const { text } = await pc.do({ action: "windows" });
	const window = /\[(w\d+)\] form\.exe/.exec(text)[1];
	assert.notEqual(window, "w1");
	const { text: again } = await pc.do({ action: "read", window });
	let sent = false;
	pc.state.hold = async (method) => {
		if (method === "act") sent = true;
		else if (sent) throw new Error("窗口没了");
	};
	const unknown = await pc.do({ action: "click", window, ref: /\[(e\d+)\] Button "查询"/.exec(again)[1] });
	assert.match(unknown.text, /动作已经发出.*不知道结果。不要直接重做/);
	assert.equal(pc.acts.length, 1);
});

test("表格格子：点中并确认选中后才打字、回车提交；没确认选中就不打字，也不用会谎报成功的直接写值", async () => {
	const pc = computer();
	await pc.do({ action: "windows" });
	const { text } = await pc.do({ action: "read", window: "w3" });
	assert.match(text, /\[A1\] 物料/);
	assert.doesNotMatch(text, /\[D5\]/, "空白格子不列出");
	assert.match(text, /ref 直接写地址/);
	await pc.do({ action: "type", window: "w3", ref: "D5", text: "12.50" });
	assert.deepEqual(pc.acts, [
		["click", { pid: 30, element_token: "x:2" }],
		["type_text", { pid: 30, window_id: 300, text: "12.50" }],
		["press_key", { pid: 30, window_id: 300, key: "return" }],
	]);
	await assert.rejects(pc.do({ action: "type", window: "w3", ref: "D6", text: "9" }), /没能确认选中的是 D6，没有输入/);
	assert.ok(!pc.acts.slice(3).some(([tool]) => tool === "type_text"));
	await pc.do({ action: "read", window: "w3" });
	await assert.rejects(pc.do({ action: "type", window: "w3", ref: "D5", text: "一\n二" }), /一个格子只能填一行/);
});

test("停止：在确认、等用户停手、重读、派发前任一时刻停下，都不再有动作；之后的运行能接着用", async () => {
	for (const stage of ["allow", "windows", "read"]) {
		// 用户没停手时要先看前台是哪个窗口，「windows」这一步才会在派发前出现。
		const pc = computer({ idle: () => (stage === "windows" ? 0 : 60) });
		await pc.do({ action: "windows" });
		await pc.do({ action: "read", window: "w2" });
		const halt = () => pc.agent.stop("r1");
		let confirmed = false;
		if (stage !== "allow")
			pc.state.hold = async (method) => {
				if (confirmed && method === stage) halt();
			};
		const allow = async ({ risk }) => {
			if (!risk) return;
			confirmed = true;
			if (stage === "allow") halt();
		};
		await assert.rejects(pc.do({ action: "click", window: "w2", ref: "e3" }, { gate: { allow } }), /操作已停止/, stage);
		assert.deepEqual(pc.acts, [], stage);
		assert.equal(pc.state.kills, 1);
		assert.deepEqual(pc.state.shortcuts, [["on", "r1"], ["off"]]);
		pc.state.hold = undefined;
		assert.match((await pc.do({ action: "windows" }, { runId: "r2" })).text, /\[w1\]/);
	}
});

test("一次只有一个对话能操作；同一运行不能同时做两步；用户正在用目标窗口时先等，等不到就不做", async () => {
	const pc = computer();
	await pc.do({ action: "windows" });
	await assert.rejects(pc.do({ action: "windows" }, { runId: "r2" }), /另一个对话正在操作电脑/);
	// 工作进程崩溃时没有终态来收尾：整个停下，占用放掉，别的对话接着能用。
	pc.agent.stop(undefined);
	await assert.rejects(pc.do({ action: "windows" }, { runId: "r2" }), /另一个对话/, "没有编号的终态不动别人的");
	pc.agent.close();
	await pc.do({ action: "windows" }, { runId: "r2" });
	pc.agent.stop("r2");
	await pc.do({ action: "windows" });
	let release;
	pc.state.hold = () => new Promise((resolve) => (release = resolve));
	const slow = pc.do({ action: "windows" });
	await assert.rejects(pc.do({ action: "windows" }), /上一步还没有结束/);
	pc.state.hold = undefined;
	release();
	await slow;

	let idle = 0;
	const busy = computer({ idle: () => idle });
	busy.state.windows.splice(3, 1);
	await busy.do({ action: "windows" });
	await busy.do({ action: "read", window: "w1" });
	await assert.rejects(busy.do({ action: "click", window: "w1", ref: "e3" }), /用户正在用这个窗口，没有执行/);
	assert.deepEqual(busy.acts, []);
	// 用户在用别的窗口：照常进行。
	const { text: other } = await busy.do({ action: "read", window: "w2" });
	await busy.do({ action: "click", window: "w2", ref: /\[(e\d+)\] ListItem "王五"/.exec(other)[1] });
	assert.equal(busy.acts.at(-1)[1].element_token, "d:5");
	idle = 60;
	const { text } = await busy.do({ action: "read", window: "w1" });
	await busy.do({ action: "click", window: "w1", ref: /\[(e\d+)\] Button "查询"/.exec(text)[1] });
	assert.equal(busy.acts.at(-1)[1].element_token, "s:3");
});

test("驱动拒绝后台操作时如实说明，不改用前台", async () => {
	const pc = computer();
	await pc.do({ action: "windows" });
	await pc.do({ action: "read", window: "w1" });
	pc.state.reply.refused = "Background delivery is not available for target window class";
	await assert.rejects(pc.do({ action: "key", window: "w1", key: "Tab" }), /不接受后台操作这一步/);
	assert.equal(pc.acts.length, 1, "只试一次");
	assert.deepEqual(pc.acts[0], ["press_key", { pid: 10, window_id: 100, key: "tab" }]);
});

test("网页内容的先后顺序：文字与控件按文本树排好；不是网页、数目或编号对不上时不给", () => {
	const elements = [{ element_index: 3, in_web_content: true }, { element_index: 4 }];
	const observations = [{ label: "张三" }, { value: "停用" }, {}];
	const tree_markdown = [
		'- DataItem "张三"',
		'  - [3] Button "编辑" [actions=[invoke]]',
		'  - DataItem "停用"',
		"  - Group",
		'  - [4] Button "删除"',
		"",
	].join("\n");
	assert.deepEqual(pageFlow({ tree_markdown, elements, observations }), ["张三", 3, "停用", "", 4]);
	assert.equal(
		pageFlow({ tree_markdown, elements: [{ element_index: 3 }, { element_index: 4 }], observations }),
		undefined,
	);
	assert.equal(pageFlow({ tree_markdown, elements, observations: observations.slice(1) }), undefined);
	assert.equal(pageFlow({ tree_markdown: tree_markdown.replace("[4]", "[5]"), elements, observations }), undefined);
	assert.equal(pageFlow({ elements, observations }), undefined);
});

/** 一张网页表格：每行两格文字加一个「移走」，都是平铺的，没有上级；另有下拉框与能滚的网页本身。 */
function page(names, { version = "s" } = {}) {
	const web = { web: true, editable: false, scrolls: false, parent: 1 };
	const at = (index) => ({ x: 10, y: index * 20, w: 40, h: 20 });
	const box = { ...web, value: "默认", id: "sort", frame: at(2) };
	const elements = [
		item(`${version}:1`, "Document", "列表", { scrolls: true }),
		item(`${version}:2`, "ComboBox", "排序", box),
		item(`${version}:3`, "ComboBox", "联想", { ...web, editable: true, frame: at(3) }),
		item(`${version}:4`, "Edit", "搜索", { ...web, frame: at(4) }),
		...names.map((_, i) => item(`${version}:${10 + i}`, "Button", "移走", { ...web, frame: at(10 + i) })),
	];
	return {
		elements,
		flow: ["标题", 1, 2, 3, 4, ...names.flatMap((name, i) => [name, "启用", "移走", 10 + i]), "共几条"],
	};
}
/** 打开网页窗口。 */
async function browse(names, options) {
	const pc = computer(options);
	pc.show = (list, extra) => {
		pc.state.screens[100] = () => page(list, extra).elements;
		pc.state.flows[100] = () => page(list, extra).flow;
	};
	pc.show(names);
	await pc.do({ action: "windows" });
	pc.look = async (query) => (await pc.do({ action: "read", window: "w1", ...(query && { query }) })).text;
	pc.ref = (text, label, index = 0) => [...text.matchAll(new RegExp(`\\[(e\\d+)\\] ${label}`, "g"))][index][1];
	return pc;
}

test("网页表格：文字与按钮按画面顺序给出；同名按钮按前后文字认行，审批卡写明是哪一行，那一行换了就不执行", async () => {
	const pc = await browse(["甲", "乙", "丙"]);
	const text = await pc.look();
	assert.match(text, /乙\n启用\n\s*\[e\d+\] Button "移走"\n丙/);
	assert.equal(text.match(/移走/g).length, 3, "单元格里与按钮重复的文字不另列");
	const found = await pc.look("乙");
	assert.match(found, /乙\n启用\n.*Button "移走"/);
	assert.doesNotMatch(found, /甲|标题\n/);

	// 点之前前面少了一行：分不清哪一行变了，不猜，让模型重新读。
	pc.show(["乙", "丙"], { version: "t" });
	await assert.rejects(pc.do({ action: "click", window: "w1", ref: pc.ref(found, "Button", 0) }), /页面已经变了/);
	assert.deepEqual(pc.acts, []);
	pc.show(["甲", "乙", "丙"], { version: "t" });
	await pc.do({ action: "click", window: "w1", ref: pc.ref(await pc.look(), "Button", 1) });
	const [, press] = pc.acts.pop();
	assert.deepEqual(press, {
		method: "press",
		window: 100,
		role: "Button",
		name: "移走",
		automationId: "",
		frame: { x: 10, y: 220, w: 40, h: 20 },
	});

	const ask = (change) => ({
		gate: {
			async allow(request) {
				pc.asked.push(request);
				if (request.risk) change?.();
			},
		},
	});
	const remove = async (index) => ({
		action: "click",
		window: "w1",
		ref: pc.ref(await pc.look(), "Button", index),
		risk: "delete",
	});
	await pc.do(await remove(1), ask());
	assert.equal(pc.asked.at(-1).card.control, "移走（前面是「乙 启用」，后面是「丙 启用」）");
	assert.equal(pc.acts.splice(0).length, 1);
	await assert.rejects(
		pc.do(
			await remove(1),
			ask(() => pc.show(["甲", "丁", "丙"])),
		),
		/等待确认期间窗口内容变了/,
	);
	// 只有一条记录：等待时换成另一条，按钮一模一样也认得出。
	pc.show(["甲"]);
	await assert.rejects(
		pc.do(
			await remove(0),
			ask(() => pc.show(["乙"])),
		),
		/等待确认期间窗口内容变了/,
	);
	assert.deepEqual(pc.acts, []);
	// 名字离按钮有十几格远也要认得出。
	const wide = (name) => {
		const { elements, flow } = page([name]);
		flow.splice(flow.indexOf(name) + 1, 0, ...Array.from({ length: 14 }, (_, i) => `第 ${i} 格`));
		pc.state.screens[100] = () => elements;
		pc.state.flows[100] = () => flow;
	};
	wide("甲");
	await assert.rejects(
		pc.do(
			await remove(0),
			ask(() => wide("乙")),
		),
		/等待确认期间窗口内容变了/,
	);
	assert.deepEqual(pc.acts, []);
	// 同意之后助手触发不了、要按新位置点：这时记录换了也不能点。
	pc.show(["甲"]);
	pc.state.web = () => {
		pc.show(["乙"], { version: "t" });
		return {};
	};
	await assert.rejects(pc.do(await remove(0), ask()), /窗口内容变了，没有执行/);
	assert.deepEqual(
		pc.acts.map(([kind]) => kind),
		["web"],
	);
	// 普通点击：原来有两行，刷新后只剩另一行，也不能点到剩下的那一行。
	pc.acts.length = 0;
	pc.show(["甲", "乙"]);
	const second = pc.ref(await pc.look(), "Button", 1);
	pc.show(["甲"], { version: "u" });
	await assert.rejects(pc.do({ action: "click", window: "w1", ref: second }), /页面已经变了/);
	assert.deepEqual(pc.acts, []);
	// 同意之后、改按位置点之前，页面上选中的对象换了：控件一样也不点。
	pc.show(["甲"]);
	const chosen = await remove(0);
	pc.state.web = () => {
		pc.state.screens[100] = () => page(["甲"]).elements.map((one) => (one.index === 4 ? { ...one, value: "李四" } : one));
		return {};
	};
	await assert.rejects(pc.do(chosen, ask()), /窗口内容变了，没有执行/);
	assert.deepEqual(
		pc.acts.map(([kind]) => kind),
		["web"],
	);
});

test("浏览器第一次读取只有它自己的按钮：再读一次才给模型；之后不再多读，读得慢的窗口也不多读", async () => {
	const pc = await browse(["甲"]);
	const { elements, flow } = page(["甲"]);
	let reads = 0;
	pc.state.screens[100] = () =>
		reads++ ? elements : elements.map((one) => ({ ...one, web: false, name: "浏览器按钮" }));
	pc.state.flows[100] = () => (reads > 1 ? flow : undefined);
	// 窗口被挡住时要先唤醒，电脑忙时能花一秒多：这不算读得慢，照样再读一次。
	pc.state.hold = async (method) => {
		if (method === "read") pc.state.now += 1500;
	};
	assert.match(await pc.look(), /甲\n启用/);
	assert.equal(reads, 2);
	await pc.look();
	assert.equal(reads, 3);

	const slow = computer();
	await slow.do({ action: "windows" });
	let count = 0;
	slow.state.hold = async (method) => {
		if (method !== "read") return;
		count++;
	};
	slow.state.took = 2500;
	await slow.do({ action: "read", window: "w3" });
	assert.equal(count, 1);
});

test("网页里的点击直接触发控件；触发不了的重新取位置再点；完全挡住时不做；Mac 仍交给驱动", async () => {
	const pc = await browse(["甲"]);
	const click = async (label) => pc.do({ action: "click", window: "w1", ref: pc.ref(await pc.look(), label) });
	await click("Button");
	assert.deepEqual(
		pc.acts.splice(0).map(([kind]) => kind),
		["web"],
		"已经触发，不再按坐标点一次",
	);
	// 助手把控件滚到了可见处：编号与位置都是新的。
	pc.state.web = () => {
		pc.show(["甲"], { version: "u" });
		return {};
	};
	await click('Edit "搜索"');
	assert.deepEqual(pc.acts.splice(0).at(-1), ["click", { pid: 10, element_token: "u:4" }]);
	pc.state.web = () => {
		throw new Error("页面已经变了，找不到这个控件，没有执行。请重新 read。");
	};
	await assert.rejects(click("Button"), /找不到这个控件，没有执行/);
	assert.equal(pc.acts.splice(0).length, 1, "助手没有执行时不改用坐标点");
	const text = await pc.look();
	pc.state.degraded = "chromium_occluded_possibly_stale";
	await assert.rejects(pc.do({ action: "click", window: "w1", ref: pc.ref(text, "Button") }), /完全挡住了.*没有执行/);
	pc.state.reply = { refused: "background_unavailable: the window is occluded" };
	pc.state.web = () => ({});
	await assert.rejects(pc.do({ action: "type", window: "w1", ref: pc.ref(text, "Edit"), text: "x" }), /完全挡住了/);

	const mac = await browse(["甲"], { mac: true });
	await mac.do({ action: "click", window: "w1", ref: mac.ref(await mac.look(), "Button") });
	assert.deepEqual(mac.acts, [["click", { pid: 10, element_token: "s:10" }]]);
});

test("网页标题开头的未读数与「新消息」自己变时照样点得到；其余部分变了就是换了内容，不点", async () => {
	const pc = await browse(["甲"]);
	const at = (title) => {
		const { elements } = page(["甲"]);
		elements[0] = { ...elements[0], name: title };
		pc.state.screens[100] = () => elements;
	};
	for (const [before, after] of [
		["聊天", "【新消息】聊天"],
		["(3) 收件箱", "(12+) 收件箱"],
		["群聊", "【2条未读】群聊"],
		["您好", "【您有新消息】您好"],
	]) {
		at(before);
		const ref = pc.ref(await pc.look(), "Button");
		at(after);
		await pc.do({ action: "click", window: "w1", ref });
		assert.equal(pc.acts.splice(0).length, 1, after);
	}
	// 同一网址里换了客户：按钮一模一样，只有标题看得出来。
	for (const [before, after] of [
		["客户甲", "客户乙"],
		["【客户甲】资料", "【客户乙】资料"],
		["订单 1001", "订单 1002"],
		["【付款通知】模板", "【发货通知】模板"],
		["[1001] 工单", "[1002] 工单"],
	]) {
		at(before);
		const ref = pc.ref(await pc.look(), "Button");
		at(after);
		await assert.rejects(pc.do({ action: "click", window: "w1", ref }), /页面已经变了/, after);
	}
	assert.deepEqual(pc.acts, []);
});

test("要按位置点的控件与别的按钮叠在一起：不管大小都不点，说清楚是谁；它里面的一部分、它所在的那一行不算", async () => {
	const pc = await browse(["甲"]);
	pc.state.web = ({ clicked }) => (clicked ? { done: true } : {});
	const over = (extra) => {
		const { elements } = page(["甲"]);
		pc.state.screens[100] = () => [...elements, item("s:20", "Button", "提交订单", { web: true, parent: 1, ...extra })];
	};
	const [small, large] = [
		{ x: 25, y: 45, w: 10, h: 10 },
		{ x: 0, y: 0, w: 900, h: 300 },
	];
	const choose = async () =>
		pc.do({ action: "type", window: "w1", ref: pc.ref(await pc.look(), 'ComboBox "排序"'), text: "从低到高" });
	const kinds = () => pc.acts.splice(0).map(([kind]) => kind);
	for (const frame of [small, large]) {
		over({ frame });
		await assert.rejects(choose(), /和页面上的「提交订单」叠在一起，点下去可能点到它，没有执行/);
		assert.deepEqual(kinds(), ["web"]);
	}
	over({ frame: small, parent: 2, name: "展开" });
	await choose();
	assert.deepEqual(kinds(), ["web", "click", "web"]);
	const { elements } = page(["甲"]);
	const row = item("s:21", "ListItem", "第一行", { web: true, parent: 1, frame: large });
	pc.state.screens[100] = () => [row, ...elements.map((one) => (one.index === 2 ? { ...one, parent: 21 } : one))];
	await choose();
	assert.deepEqual(kinds(), ["web", "click", "web"]);
});

test("窗口被完全挡住但画面已恢复：不再请用户露出来；驱动不肯点、不肯填的改由助手做，助手也没做才报挡住", async () => {
	const pc = await browse(["甲"]);
	pc.state.degraded = "chromium_occluded_possibly_stale: this window is occluded";
	pc.state.awake = true;
	pc.state.reply = { refused: "background_unavailable: the window is occluded" };
	pc.state.web = ({ method }) => (method === "press" ? {} : { done: true });
	const text = await pc.look();
	assert.doesNotMatch(text, /挡住/);
	const kinds = () => pc.acts.splice(0).map(([kind, args]) => [kind, args.method ?? args.element_token, args.kind]);
	// 控件要按位置点：驱动拒绝后点它的正中。
	await pc.do({ action: "click", window: "w1", ref: pc.ref(text, 'Edit "搜索"') });
	assert.deepEqual(pc.acts.at(-1)[1], {
		window: 100,
		method: "gesture",
		kind: "click",
		from: { x: 30, y: 90 },
		to: { x: 30, y: 90 },
		duration: 0,
	});
	assert.deepEqual(kinds(), [
		["web", "press", undefined],
		["click", "s:4", undefined],
		["web", "gesture", "click"],
	]);
	await pc.do({ action: "type", window: "w1", ref: pc.ref(await pc.look(), 'Edit "搜索"'), text: "水泵" });
	const { frame, ...filled } = pc.acts.at(-1)[1];
	assert.deepEqual(filled, { window: 100, method: "fill", role: "Edit", name: "搜索", automationId: "", text: "水泵" });
	assert.ok(frame);
	assert.deepEqual(
		kinds().map(([kind]) => kind),
		["set_value", "web"],
	);
	// 画布上的单击同样改由助手按屏幕位置点。
	await pc.do({ action: "screenshot", window: "w1" });
	await pc.do({ action: "click", window: "w1", at: "400,300" });
	assert.deepEqual(pc.acts.at(-1)[1].from, { x: 900, y: 650 });
	assert.deepEqual(kinds(), [
		["click", undefined, undefined],
		["web", "gesture", "click"],
	]);
	pc.state.web = () => ({});
	await assert.rejects(pc.do({ action: "click", window: "w1", at: "400,300" }), /完全挡住了/);
	// 别的原因读不全时照旧提醒。
	pc.state.degraded = "uia_timeout";
	assert.match(await pc.look(), /读到的内容可能不全/);
});

test("最小化的窗口：Windows 上照常读和操作，还原的那一步交代一次；Mac 上仍请用户露出来", async () => {
	const minimize = (pc) => Object.assign(pc.state.windows[0], { visible: false, minimized: true });
	const pc = computer();
	minimize(pc);
	assert.match((await pc.do({ action: "windows" })).text, /form\.exe — 采购单 - 张三（最小化）\n/);
	pc.state.restored = 1;
	const first = await pc.do({ action: "screenshot", window: "w1" });
	assert.match(first.text, /原来是最小化的，已在后台还原.*任务结束后会自动收回去/);
	assert.equal(first.image, "jpeg:PNG");
	const next = await pc.do({ action: "click", window: "w1", at: "400,300" });
	assert.doesNotMatch(next.text, /原来是最小化的/);
	assert.equal(pc.acts.length, 1);

	const mac = computer({ mac: true });
	minimize(mac);
	assert.match((await mac.do({ action: "windows" })).text, /（最小化或不可见）/);
	await mac.do({ action: "screenshot", window: "w1" });
	await assert.rejects(mac.do({ action: "click", window: "w1", at: "400,300" }), /窗口收起了，点不到/);
});

test("网页下拉框：先点开再选；已经展开的直接选；读不到选项时交代清楚；能打字的照常填写", async () => {
	const pc = await browse(["甲"]);
	const choose = async (label, text) =>
		pc.do({ action: "type", window: "w1", ref: pc.ref(await pc.look(), `ComboBox "${label}"`), text });
	pc.state.web = ({ clicked }) => (clicked ? { done: true } : {});
	assert.match((await choose("排序", "从低到高")).text, /^已执行/);
	assert.deepEqual(
		pc.acts.splice(0).map(([kind, args]) => [kind, args.method ?? args.element_token, args.text, args.clicked]),
		[
			["web", "choose", "从低到高", undefined],
			["click", "s:2", undefined, undefined],
			["web", "choose", "从低到高", true],
		],
	);
	pc.state.web = () => ({ done: true });
	await choose("排序", "从低到高");
	assert.equal(pc.acts.splice(0).length, 1);
	pc.state.web = ({ clicked }) => (clicked ? { opened: true } : {});
	assert.match((await choose("排序", "从低到高")).text, /^已经点开这个下拉框，但里面读不到选项.*还没有选/);
	pc.acts.length = 0;
	await choose("联想", "杭州");
	assert.deepEqual(pc.acts, [["set_value", { pid: 10, element_token: "s:3", value: "杭州" }]]);
});

test("网页里按键：先点输入框再按；接着按时用户没动过就不再点；按钮、组合键、没指明的不按；写消息的框按回车要确认", async () => {
	let away = 60;
	const pc = await browse(["甲"], { idle: () => away });
	pc.state.web = ({ clicked }) => (clicked ? { done: true } : {});
	const key = async (name, label = 'Edit "搜索"', options) =>
		pc.do({ action: "key", window: "w1", key: name, ref: pc.ref(await pc.look(), label) }, options);
	const kinds = () =>
		pc.acts.splice(0).map(([kind, args]) => (kind === "web" ? `${args.key}${args.clicked ? "" : "?"}` : kind));
	await key("ArrowDown");
	assert.deepEqual(kinds(), ["ArrowDown?", "click", "ArrowDown"]);
	await key("Enter");
	assert.deepEqual(kinds(), ["Enter"], "再点一下会把联想列表点没");
	away = 0;
	await key("Enter");
	assert.deepEqual(kinds(), ["Enter?", "click", "Enter"], "用户动过，浏览器可能已经失去激活");
	away = 60;
	await pc.do({ action: "click", window: "w1", ref: pc.ref(await pc.look(), "Button") });
	pc.acts.length = 0;
	await key("Enter");
	assert.deepEqual(kinds(), ["Enter?", "click", "Enter"], "中间点过别处");
	assert.ok(
		pc.asked.every(({ risk }) => !risk),
		"搜索框按回车不问",
	);

	await assert.rejects(key("Enter", "Button"), /只能在输入框上按键，没有执行/);
	await assert.rejects(key("Ctrl+A"), /不能在后台按组合键，没有执行/);
	pc.state.reply = { refused: "background_unavailable" };
	await assert.rejects(pc.do({ action: "key", window: "w1", key: "Enter" }), /指明在哪个输入框/);

	const web = (name) => ({ role: "Edit", name, web: true });
	const enter = { action: "key", key: "Enter" };
	assert.equal(computerRisk(enter, "chrome.exe", web("写消息")), "send");
	assert.equal(computerRisk(enter, "chrome.exe", web(""), "钉钉 https://im.dingtalk.com/"), "send");
	assert.equal(computerRisk(enter, "chrome.exe", web("搜索联系人"), "收件箱 https://mail.example.com/"), undefined);
	assert.equal(computerRisk(enter, "chrome.exe", web("姓名"), "用户管理 https://example.com/admin"), undefined);
	assert.equal(computerRisk({ action: "key", key: "Tab" }, "chrome.exe", web("写消息")), undefined);
});

test("滚动落在能滚的控件上；只截图时不重读界面，手上的编号仍然有效", async () => {
	const pc = await browse(["甲"]);
	const text = await pc.look();
	const windows = [];
	pc.state.hold = async (method, args) => void (method === "act" && windows.push(args.window));
	await pc.do({ action: "scroll", window: "w1", direction: "down" });
	assert.equal(pc.acts.splice(0)[0][1].element_token, "s:1");
	assert.deepEqual(windows, [pc.state.windows[0].id], "要告诉子进程是哪个窗口：中途被停掉时靠它恢复");
	await pc.do({ action: "scroll", window: "w1", direction: "down", ref: pc.ref(await pc.look(), 'ComboBox "排序"') });
	assert.equal(pc.acts.splice(0)[0][1].element_token, "s:1", "下拉框自己不能滚，滚它所在的网页");
	const trees = [];
	pc.state.hold = async (method, args) => void (method === "read" && trees.push(args.tree));
	await pc.do({ action: "screenshot", window: "w1" });
	assert.deepEqual(trees, [false]);
	assert.ok(text);
});

test("Mac：角色换成同一套叫法，四类动作照样认；组合键用 Cmd；驱动的拒绝换成用户能照做的话", async () => {
	const pc = computer({ mac: true });
	pc.windows.push(
		{ pid: 40, id: 400, app: "钉钉", title: "李四", order: 5, visible: true, width: 800, height: 600 },
		{ pid: 50, id: 500, app: "Microsoft Excel", title: "报价", order: 6, visible: true, width: 800, height: 600 },
	);
	pc.screens[400] = () => [
		item("m:1", "AXTextArea", "消息", { value: "你好" }),
		item("m:2", "AXButton", "发送"),
		item("m:3", "AXButton", "表情"),
		item("m:4", "AXSplitGroup", ""),
		item("m:5", "AXPopUpButton", "抄送", { value: "采购部" }),
	];
	pc.screens[500] = () => [
		item("c:1", "AXCell", "D5", { selected: true }),
		item("c:2", "AXCell", "", { selected: true }),
		item("c:3", "AXButton", "加粗"),
		item("c:4", "AXButton", "倾斜"),
		item("c:5", "AXButton", "下划线"),
	];
	const list = (await pc.do({ action: "windows" })).text;
	const at = (name) => new RegExp(`\\[(w\\d+)\\] ${name}`).exec(list)[1];
	const chat = at("钉钉");
	const read = async () => (await pc.do({ action: "read", window: chat })).text;
	const seen = await read();
	assert.match(seen, /\] Edit "消息" value="你好"/);
	assert.match(seen, /\] Button "发送"/);
	assert.doesNotMatch(seen, /AX|Pane/, "不出现 Mac 的角色名，没有名字的容器不列");
	pc.asked.length = 0;
	await pc.do({ action: "click", window: chat, ref: /\[(e\d+)\] Button "发送"/.exec(seen)[1] });
	assert.equal(pc.asked.at(-1).risk, "send");
	assert.equal(pc.asked.at(-1).card.text, "消息：你好\n抄送：采购部", "下拉框选的内容也写在卡上");
	await pc.do({ action: "key", window: chat, key: "Enter" });
	assert.equal(pc.asked.at(-1).risk, "send", "聊天软件按中文应用名也认");

	pc.acts.length = 0;
	await pc.do({ action: "key", window: chat, key: "Cmd+S" });
	await pc.do({ action: "key", window: chat, key: "Delete" });
	assert.deepEqual(
		pc.acts.map(([, args]) => [args.key, args.modifiers]),
		[
			["s", ["cmd"]],
			["forwarddelete", undefined],
		],
	);
	await assert.rejects(pc.do({ action: "key", window: chat, key: "Ctrl+S" }), /按键只支持.*Cmd\+S/);
	assert.ok(computerKeys(false).includes("Ctrl+S") && !computerKeys(false).includes("Cmd+S"));

	pc.state.reply = {
		refused: "pid 40 owns 2 other windows; use delivery_mode foreground",
		code: "same_pid_keyboard_ambiguity",
	};
	await assert.rejects(pc.do({ action: "key", window: chat, key: "Tab" }), /开着好几个窗口.*关掉别的窗口/);
	pc.state.reply = {};

	// 表格格子认得出地址才填；没有名字的格子彼此分不清，点中后也不打字。
	const sheet = at("microsoft excel");
	const cells = (await pc.do({ action: "read", window: sheet })).text;
	await pc.do({ action: "type", window: sheet, ref: "D5", text: "12.50" });
	assert.deepEqual(
		pc.acts.slice(-3).map(([tool]) => tool),
		["click", "type_text", "press_key"],
	);
	assert.doesNotMatch(cells, /Cell/);
});

test("截不到图时如实说明，不当作截到了", async () => {
	const pc = computer();
	await pc.do({ action: "windows" });
	pc.state.hold = async (method, args) => {
		if (method === "read") args.image = false;
	};
	await assert.rejects(pc.do({ action: "screenshot", window: "w1" }), (error) => {
		assert.match(error.message, /没能截到这个窗口（capture timed out）/);
		assert.doesNotMatch(error.message, /Mac/);
		return true;
	});
	const mac = computer({ mac: true });
	await mac.do({ action: "windows" });
	mac.state.hold = pc.state.hold;
	await assert.rejects(mac.do({ action: "screenshot", window: "w1" }), /第一次截图时会弹出系统询问.*选「允许」/);
});

test("驱动子进程：按编号对应结果；超时与崩溃都结束子进程、等待中的请求失败，之后重新启动", async () => {
	class Child extends EventEmitter {
		sent = [];
		killed = false;
		postMessage(message) {
			this.sent.push(message);
		}
		kill() {
			this.killed = true;
		}
	}
	const child = new Child();
	const driver = createComputerDriver((path) => {
		assert.match(path.pathname, /computer-host\.mjs$/);
		return child;
	});
	const first = driver.call("windows", {}, 1000);
	const second = driver.call("read", { id: 1 }, 1000);
	child.emit("message", { id: 2, error: "窗口没了" });
	child.emit("message", { id: 1, result: [] });
	assert.deepEqual(await first, []);
	await assert.rejects(second, /窗口没了/);
	await assert.rejects(driver.call("read", {}, 10), /操作超时/);
	assert.ok(child.killed);
	assert.ok(driver.dead());
	await assert.rejects(driver.call("windows", {}, 10), /已停止/);
	const crashed = new Child();
	const other = createComputerDriver(() => crashed);
	const waiting = other.call("windows", {}, 1000);
	crashed.emit("exit", 1);
	await assert.rejects(waiting, /意外退出/);
});

/** 一个网页画布窗口：浏览器外壳、整页的画布，与按需加上的控件。 */
function game(options) {
	const desk = computer(options);
	desk.windows.push({
		pid: 40,
		id: 400,
		app: "Chrome.exe",
		title: "游戏",
		order: 0,
		visible: true,
		width: 2000,
		height: 1000,
	});
	const page = [
		item("g:1", "Button", "书签 收件箱 a@b.com", { frame: { x: 110, y: 60, w: 80, h: 30 } }),
		item("g:2", "Document", "游戏", {
			value: "https://game.test/",
			scrolls: true,
			frame: { x: 100, y: 150, w: 2000, h: 900 },
		}),
		item("g:3", "Image", "GameCanvas", { web: true, frame: { x: 100, y: 150, w: 2000, h: 900 } }),
		item("g:4", "TabItem", "收件箱 a@b.com", { frame: { x: 300, y: 50, w: 200, h: 30 } }),
	];
	desk.state.extra = [];
	desk.screens[400] = () => [...page, ...desk.state.extra];
	desk.state.flows[400] = () => [
		1,
		"书签",
		2,
		3,
		"页面上的一句话",
		...desk.state.extra.map(({ index }) => index),
		4,
		"分隔符",
	];
	return desk;
}
const button = (name, extra = {}) =>
	item("g:9", "Button", name, { web: true, frame: { x: 1000, y: 500, w: 100, h: 50 }, ...extra });

test("画布上按截图位置点击：先截图才能点；位置原样交给驱动；结果只附截图，不带界面文字", async () => {
	const desk = game();
	await desk.do({ action: "windows" });
	await assert.rejects(desk.do({ action: "click", window: "w4", at: "400,300" }), /还没有这个窗口的截图/);
	await desk.do({ action: "screenshot", window: "w4" });
	const { text, image } = await desk.do({ action: "click", window: "w4", at: "400, 300" });
	assert.deepEqual(desk.acts, [["click", { pid: 40, window_id: 400, x: 400, y: 300 }]]);
	assert.match(text, /^已在 \(400, 300\) 点击，已经送达/);
	assert.doesNotMatch(text, /收件箱|GameCanvas/);
	assert.equal(image, "jpeg:PNG");
	assert.ok(
		desk.asked.every(({ risk }) => !risk),
		"普通点击不问",
	);
	await assert.rejects(desk.do({ action: "click", window: "w4", at: "1000,10" }), /超出了截图（1000×500）/);
	await assert.rejects(
		desk.do({ action: "click", window: "w4", at: "400,300" }, { gate: { vision: false } }),
		/不能看图/,
	);
	desk.state.bounds = { ...desk.state.bounds, width: 1200 };
	// 自己重读的截图不能当成模型看过的：原样再来一次照样拒绝，重新 screenshot 之后才行。
	for (let index = 0; index < 2; index++)
		await assert.rejects(desk.do({ action: "click", window: "w4", at: "400,300" }), /窗口的大小在截图之后变了/);
	assert.equal(desk.acts.length, 1);
	await desk.do({ action: "screenshot", window: "w4" });
	await desk.do({ action: "click", window: "w4", at: "400,300" });
	assert.equal(desk.acts.length, 2);
});

test("按位置单击落在按钮上：改按控件点，名字命中四类动作照样确认，不能靠写位置绕过", async () => {
	const desk = game();
	await desk.do({ action: "windows" });
	await desk.do({ action: "screenshot", window: "w4" });
	desk.state.extra = [button("查询")];
	await desk.do({ action: "click", window: "w4", at: "460,230" });
	assert.deepEqual(
		desk.acts.map(([kind, { method, name }]) => [kind, method, name]),
		[["web", "press", "查询"]],
	);
	desk.state.extra = [button("确认付款")];
	await desk.do({ action: "screenshot", window: "w4" });
	await desk.do({ action: "click", window: "w4", at: "460,230" });
	assert.deepEqual(desk.asked.at(-1).risk, "pay");
	assert.equal(desk.asked.at(-1).card.control, "确认付款");
	// 拒绝时不派发。
	const refuse = async ({ risk }) => {
		if (risk) throw new Error("用户没有同意");
	};
	const before = desk.acts.length;
	for (const kind of ["double", "right", "hold", undefined]) {
		await desk.do({ action: "screenshot", window: "w4" });
		await assert.rejects(
			desk.do({ action: "click", window: "w4", at: "460,230", ...(kind && { kind }) }, { gate: { allow: refuse } }),
			/用户没有同意/,
		);
	}
	await assert.rejects(desk.do({ action: "click", window: "w4", at: "460,230", times: 5 }), /不能连点/);
	assert.equal(desk.acts.length, before);
});

test("双击、右键、长按、拖动由助手按屏幕位置投递；助手不管的窗口与 Mac 交给驱动", async () => {
	const desk = game();
	await desk.do({ action: "windows" });
	await desk.do({ action: "screenshot", window: "w4" });
	for (const kind of ["double", "right", "hold"]) await desk.do({ action: "click", window: "w4", at: "400,300", kind });
	const { text } = await desk.do({ action: "drag", window: "w4", from: "300,400", to: "500,400" });
	assert.match(text, /^已从 \(300,400\) 拖到 \(500,400\)/);
	const at = { x: 900, y: 650 };
	assert.deepEqual(desk.acts, [
		["web", { method: "gesture", window: 400, kind: "double", from: at, to: at, duration: 600 }],
		["web", { method: "gesture", window: 400, kind: "right", from: at, to: at, duration: 600 }],
		["web", { method: "gesture", window: 400, kind: "hold", from: at, to: at, duration: 800 }],
		[
			"web",
			{ method: "gesture", window: 400, kind: "drag", from: { x: 700, y: 850 }, to: { x: 1100, y: 850 }, duration: 600 },
		],
	]);
	// 用户正在用同一个浏览器：自带菜单会收走用户的按键，助手收起后要告诉模型换个办法。
	desk.state.web = () => ({ done: true, menu: true });
	const menu = await desk.do({ action: "click", window: "w4", at: "400,300", kind: "right" });
	assert.match(menu.text, /已经收起，不要再点右键/);
	desk.acts.length = 0;
	desk.state.web = () => ({});
	const spot = { pid: 40, window_id: 400 };
	await desk.do({ action: "click", window: "w4", at: "400,300", kind: "double" });
	await desk.do({ action: "click", window: "w4", at: "400,300", kind: "right" });
	await desk.do({ action: "drag", window: "w4", from: "300,400", to: "500,400", duration: 900 });
	assert.deepEqual(
		desk.acts.filter(([kind]) => kind !== "web"),
		[
			["click", { ...spot, x: 400, y: 300, count: 2 }],
			["click", { ...spot, x: 400, y: 300, button: "right" }],
			["drag", { ...spot, from_x: 300, from_y: 400, to_x: 500, to_y: 400, duration_ms: 900 }],
		],
	);
	const mac = game({ mac: true });
	await mac.do({ action: "windows" });
	await mac.do({ action: "screenshot", window: "w4" });
	await mac.do({ action: "drag", window: "w4", from: "300,400", to: "500,400" });
	assert.deepEqual(
		mac.acts.map(([kind]) => kind),
		["drag"],
	);
});

test("拖动：起点或终点落在付款、删除这类控件上要确认，审批卡附位置截图；等确认时换了控件就不拖", async () => {
	const desk = game();
	await desk.do({ action: "windows" });
	await desk.do({ action: "screenshot", window: "w4" });
	const drag = { action: "drag", window: "w4", from: "460,230", to: "900,230" };
	desk.state.extra = [button("滑动付款", { role: "Slider" })];
	await desk.do(drag);
	assert.equal(desk.asked.at(-1).risk, "pay");
	assert.deepEqual(desk.asked.at(-1).card.picture, {
		image: "crop:PNG",
		points: [
			{ x: 460, y: 230 },
			{ x: 900, y: 230 },
		],
	});
	assert.equal(desk.acts.length, 1);
	desk.state.extra = [button("废纸篓", { role: "ListItem", frame: { x: 1880, y: 480, w: 60, h: 60 } })];
	await desk.do(drag);
	assert.equal(desk.asked.at(-1).risk, "delete", "终点也算");
	const swap = async ({ risk }) => {
		if (risk)
			desk.state.extra = [
				button("废纸篓", { role: "ListItem", value: "另一条", frame: { x: 1800, y: 480, w: 200, h: 60 }, id: "别的" }),
			];
	};
	await assert.rejects(desk.do(drag, { gate: { allow: swap } }), /等待确认期间窗口内容变了/);
	assert.equal(desk.acts.length, 2);
	// 画布里认不出名字的，模型标明类别时同样要确认。
	desk.state.extra = [];
	await desk.do({ action: "click", window: "w4", at: "400,300", risk: "pay" });
	assert.equal(desk.asked.at(-1).risk, "pay");
	assert.equal(desk.asked.at(-1).card.control, undefined);
	assert.ok(desk.asked.at(-1).card.picture);
});

test("连点：按间隔点够次数并报进度；冒出付款按钮、用户插话、用户要用窗口、窗口变了都立刻停手并写明点了几下", async () => {
	const desk = game();
	await desk.do({ action: "windows" });
	await desk.do({ action: "screenshot", window: "w4" });
	const began = desk.state.now;
	const many = { action: "click", window: "w4", at: "460,230", times: 5, every: 1000 };
	assert.match((await desk.do(many)).text, /^已在 \(460,230\) 点击 5 下，已经送达/);
	assert.equal(desk.acts.length, 5);
	assert.ok(desk.state.now - began >= 4000);
	assert.deepEqual(desk.state.progress.at(-1), "已点 5 / 5 下");
	/** 点到第几下时发生一件事。 */
	const during = async (count, happen, options) => {
		desk.acts.length = 0;
		desk.state.extra = [];
		desk.state.bounds = { x: 100, y: 50, width: 2000, height: 1000 };
		await desk.do({ action: "screenshot", window: "w4" });
		desk.state.hold = async (method) => {
			if (method === "act" && desk.acts.length === count - 1) await happen();
		};
		const { text } = await desk.do(many, options);
		desk.state.hold = undefined;
		assert.equal(desk.acts.length, count);
		return text;
	};
	assert.match(
		await during(1, () => (desk.state.extra = [button("确认付款")])),
		/^已在 \(460,230\) 点击 1 下，还差 4 下没点：这一处现在是「确认付款」，点了会付款或下单/,
	);
	let steered = false;
	const urgent = { gate: { urgent: () => steered } };
	assert.match(await during(2, () => (steered = true), urgent), /点击 2 下，还差 3 下没点：用户插话了/);
	assert.match(
		await during(3, () => (desk.state.bounds = { ...desk.state.bounds, height: 400 })),
		/点击 3 下，还差 2 下没点：窗口的大小在截图之后变了/,
	);
	let away = 60;
	const busy = game({ idle: () => away });
	await busy.do({ action: "windows" });
	await busy.do({ action: "screenshot", window: "w4" });
	busy.state.hold = async (method) => {
		if (method !== "act") return;
		away = 0;
		busy.windows.at(-1).order = 9;
	};
	assert.match((await busy.do(many)).text, /点击 1 下，还差 4 下没点：用户要用这个窗口/);
});

test("参数：拿位置当 ref 时指路用 at；连点不能带类别或手势；范围外的次数、间隔、时长不收", async () => {
	const desk = game();
	const bad = (input, pattern) => assert.rejects(desk.do({ action: "click", window: "w4", ...input }), pattern);
	await bad({ ref: "785,478" }, /请用 at，如 at: "785,478"/);
	await bad({}, /先 screenshot，再用 at/);
	await bad({ ref: "e1", at: "1,1" }, /只能给一个/);
	await bad({ at: "左上角" }, /如 "785,478"/);
	await bad({ ref: "e1", times: 3 }, /只能与 at 一起用/);
	await bad({ at: "1,1", times: 51 }, /1–50/);
	await bad({ at: "1,1", times: 2, every: 100 }, /300–5000/);
	await bad({ at: "1,1", times: 2, risk: "pay" }, /不能连点/);
	await bad({ at: "1,1", times: 2, kind: "double" }, /只支持单击/);
	await bad({ at: "1,1", kind: "middle" }, /double、right、hold/);
	await bad({ action: "drag", from: "1,1" }, /from 与 to/);
	await bad({ action: "drag", from: "1,1", to: "2,2", duration: 9000 }, /200–5000/);
	assert.equal(desk.starts, 0);
});

test("窗口编号跨轮有效：下一轮直接用上一轮的编号；别的会话、换了软件的窗口号不通用", async () => {
	const desk = game();
	await desk.do({ action: "windows" });
	const first = await desk.do({ action: "read", window: "w4" });
	const last = Number(/\[e(\d+)\](?![\s\S]*\[e)/.exec(first.text)[1]);
	desk.agent.stop("r1");
	const next = { runId: "r2" };
	const { text } = await desk.do({ action: "read", window: "w4" }, next);
	assert.ok(Number(/\[e(\d+)\]/.exec(text)[1]) > last, "控件编号不重用，上一轮的编号不会指到别的控件");
	await assert.rejects(desk.do({ action: "click", window: "w4", at: "1,1" }, next), /还没有这个窗口的截图/);
	desk.agent.stop("r2");
	await assert.rejects(
		desk.do({ action: "read", window: "w4" }, { runId: "r3", gate: { session: "s2" } }),
		/没有这个窗口编号/,
	);
	desk.agent.stop("r3");
	desk.windows.at(-1).app = "Other.exe";
	assert.match((await desk.do({ action: "windows" }, { runId: "r4" })).text, /\[w5\] other\.exe/);
});

test("读取浏览器窗口：只列网页内容与网址，书签和其他标签不给，要用时可以找", async () => {
	const desk = game();
	await desk.do({ action: "windows" });
	const { text } = await desk.do({ action: "read", window: "w4" });
	assert.doesNotMatch(text, /收件箱|a@b\.com|分隔符/);
	assert.match(text, /Document "游戏" value="https:\/\/game\.test\/"[\s\S]*GameCanvas[\s\S]*页面上的一句话/);
	assert.match(text, /只列了网页内容/);
	const found = await desk.do({ action: "read", window: "w4", query: "书签" });
	assert.match(found.text, /书签 收件箱/);
	assert.doesNotMatch(found.text, /只列了网页内容/);
});
