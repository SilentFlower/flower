import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
	computerKeys,
	computerRisk,
	computerRisks,
	createComputerAgent,
	createComputerDriver,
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
						elements: state.screens[args.id](),
						texts: ["合计 12.50"],
						truncated: false,
						degraded: "",
						image: args.image ? "PNG" : undefined,
						imageError: args.image ? "" : "capture timed out",
					};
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
