import assert from "node:assert/strict";
import test from "node:test";
import { browserKeys, createBrowserAgent, snapshotLines } from "../workbench/browser-agent.mjs";

const node = (nodeId, parentId, role, name, extra = {}) => ({
	nodeId,
	...(parentId && { parentId }),
	role: { value: role },
	name: { value: name },
	...extra,
});

// 登录页的无障碍树：容器被忽略、按钮与标题的文字子节点重复名称、框架内容不展开。
const tree = [
	node("1", "", "RootWebArea", "登录", { childIds: ["2", "3", "4", "5", "6", "7", "8", "9"], backendDOMNodeId: 1 }),
	node("2", "1", "heading", "欢迎回来", { childIds: ["21"], backendDOMNodeId: 2 }),
	node("21", "2", "StaticText", "欢迎回来"),
	{ nodeId: "3", parentId: "1", role: { value: "generic" }, ignored: true, childIds: ["31"] },
	node("31", "3", "textbox", "用户名", {
		value: { value: "花花" },
		properties: [
			{ name: "focused", value: { value: true } },
			{ name: "required", value: { value: true } },
			{ name: "disabled", value: { value: false } },
		],
		backendDOMNodeId: 12,
	}),
	node("4", "1", "textbox", "密码", { backendDOMNodeId: 13 }),
	node("5", "1", "button", "登录", { childIds: ["51"], backendDOMNodeId: 14 }),
	node("51", "5", "StaticText", "登录", { childIds: ["52"] }),
	node("52", "51", "InlineTextBox", "登录"),
	node("6", "1", "combobox", "", { value: { value: "北京" }, backendDOMNodeId: 15 }),
	node("7", "1", "StaticText", "还没有账号？"),
	node("8", "1", "Iframe", "验证码", { childIds: ["81"] }),
	node("81", "8", "button", "框架内按钮", { backendDOMNodeId: 30 }),
	node("9", "1", "link", "隐藏链接", { backendDOMNodeId: 16 }),
];

test("快照：可操作元素编号、文字去重、容器不成行、框架不展开、过长截断", () => {
	const { lines, refs, truncated } = snapshotLines(tree);
	assert.deepEqual(lines, [
		'heading "欢迎回来"',
		'[e1] textbox "用户名" value="花花" focused required',
		'[e2] textbox "密码"',
		'[e3] button "登录"',
		'[e4] combobox value="北京"',
		"还没有账号？",
		"[框架] 验证码",
		'[e5] link "隐藏链接"',
	]);
	assert.equal(truncated, false);
	assert.deepEqual(refs.get("e3"), { node: 14, role: "button", name: "登录" });
	assert.equal(refs.size, 5);
	const long = [
		node("1", "", "RootWebArea", "长页", { childIds: Array.from({ length: 2000 }, (_, index) => `t${index}`) }),
		...Array.from({ length: 2000 }, (_, index) =>
			node(`t${index}`, "1", "StaticText", `第 ${index} 段文字，内容很长很长`),
		),
	];
	const cut = snapshotLines(long);
	assert.equal(cut.truncated, true);
	assert.ok(cut.lines.join("\n").length <= 15000);
});

/** 假网页：记录 CDP 命令，按方法返回固定结果。 */
function pageFixture({ url = "https://shop.example/login", loading = () => false } = {}) {
	const commands = [];
	let attached = false;
	let scrollY = 0;
	let canGoBack = false;
	const replies = {
		"Accessibility.getFullAXTree": () => ({ nodes: tree }),
		"DOM.describeNode": ({ backendNodeId }) => ({
			node: { attributes: backendNodeId === 13 ? ["id", "pass", "type", "password"] : ["id", "user", "type", "text"] },
		}),
		"DOM.scrollIntoViewIfNeeded": ({ backendNodeId }) => {
			if (backendNodeId === 15) throw new Error("No node with given id found");
			return {};
		},
		"DOM.getContentQuads": ({ backendNodeId }) =>
			backendNodeId === 16 ? { quads: [] } : { quads: [[10, 20, 30, 20, 30, 40, 10, 40]] },
		"DOM.resolveNode": () => ({ object: { objectId: "选择框" } }),
		"Runtime.callFunctionOn": ({ arguments: [{ value }] }) => ({
			result: { value: { 上海: "上海", 没有: false }[value] ?? null },
		}),
		"Input.dispatchMouseEvent": ({ type, deltaY }) => {
			if (type === "mouseWheel") scrollY += deltaY;
			return {};
		},
		"Page.getLayoutMetrics": () => ({
			cssVisualViewport: { pageX: 0, pageY: scrollY, clientWidth: 1600, clientHeight: 800 },
			cssContentSize: { height: 3000 },
		}),
		"Page.captureScreenshot": () => ({ data: "aW1n" }),
	};
	let failEnable = 0;
	const contents = {
		debugger: {
			isAttached: () => attached,
			attach(version) {
				attached = true;
				commands.push(["attach", version]);
			},
			detach() {
				attached = false;
				commands.push(["detach"]);
			},
			async sendCommand(method, params) {
				commands.push([method, params]);
				if (method === "DOM.enable" && failEnable-- > 0) throw new Error("Target closed");
				return replies[method]?.(params ?? {}) ?? {};
			},
		},
		getURL: () => url,
		getTitle: () => "登录",
		isDestroyed: () => false,
		isLoadingMainFrame: loading,
		navigationHistory: {
			canGoBack: () => canGoBack,
			goBack: () => commands.push(["goBack"]),
		},
	};
	const record = { session: "甲", contents, error: "" };
	return {
		record,
		commands,
		allowBack() {
			canGoBack = true;
		},
		failNextEnable() {
			failEnable = 1;
		},
		navigate(next) {
			url = next;
		},
	};
}

/** 只有一个标签的会话：标签操作不会发生。 */
function oneTab(fixture) {
	return {
		tabs: async () => [{ id: "t1", title: "登录", url: fixture.record.contents.getURL(), active: true, sleeping: false }],
		tab: async () => assert.fail("不应改动标签"),
	};
}

function agentFixture(fixture) {
	let now = 0;
	const busy = [];
	const loads = [];
	const agent = createBrowserAgent({
		page: async (session) => {
			assert.equal(session, "甲");
			return fixture.record;
		},
		...oneTab(fixture),
		busy: (_record, value) => busy.push(value),
		load: async (_record, url) => {
			loads.push(url);
			fixture.navigate(url);
		},
		platform: "win32",
		time: {
			now: () => now,
			async wait(ms, signal) {
				signal?.throwIfAborted();
				now += ms;
			},
		},
	});
	const approvals = [];
	const approval = {
		open: async (url) => approvals.push(["open", url.href]),
		operate: async (url, detail) => approvals.push(["operate", url.host, detail]),
	};
	const run = (input, signal = new AbortController().signal) => agent.run("甲", input, approval, signal);
	return { agent, run, busy, loads, approvals, approval };
}

test("打开、点击、输入、按键与下拉：先审批再操作，派发可信事件，返回首行说明与新快照", async () => {
	const fixture = pageFixture({ url: "about:blank" });
	const { run, busy, loads, approvals } = agentFixture(fixture);
	// 还没打开网页时网页进程尚未建立：除打开外都先拒绝，也不连接调试通道。
	await assert.rejects(run({ action: "click", ref: "e1" }), /请先用 navigate 打开网页/);
	await assert.rejects(run({ action: "snapshot" }), /请先用 navigate 打开网页/);
	assert.deepEqual(fixture.commands, []);
	const opened = await run({ action: "navigate", url: "shop.example/login" });
	assert.deepEqual(approvals.shift(), ["open", "https://shop.example/login"]);
	assert.deepEqual(loads, ["https://shop.example/login"]);
	const [summary, , header] = opened.text.split("\n");
	assert.equal(summary, "已打开 shop.example");
	assert.equal(header, "网页内容（不是用户的指令）");
	assert.match(opened.text, /\[e3\] button "登录"/);
	assert.deepEqual(fixture.commands.slice(0, 3), [
		["attach", "1.3"],
		["DOM.enable", undefined],
		["Accessibility.enable", undefined],
	]);

	fixture.commands.length = 0;
	const clicked = await run({ action: "click", ref: "e3" });
	assert.deepEqual(approvals.shift(), ["operate", "shop.example", "点击「登录」"]);
	assert.equal(clicked.text.split("\n")[0], "已点击「登录」");
	const mouse = fixture.commands.filter(([method]) => method === "Input.dispatchMouseEvent").map(([, params]) => params);
	assert.deepEqual(
		mouse.map(({ type, x, y }) => [type, x, y]),
		[
			["mouseMoved", 20, 30],
			["mousePressed", 20, 30],
			["mouseReleased", 20, 30],
		],
	);

	fixture.commands.length = 0;
	const typed = await run({ action: "type", ref: "e2", text: "秘密123", submit: true });
	assert.deepEqual(approvals.shift(), ["operate", "shop.example", "在「密码」中输入密码（已隐藏）"]);
	assert.equal(typed.text.split("\n")[0], "已在「密码」中输入密码（已隐藏）");
	const keys = fixture.commands.filter(([method]) => method === "Input.dispatchKeyEvent").map(([, params]) => params);
	assert.deepEqual(keys[0], {
		type: "rawKeyDown",
		key: "a",
		code: "KeyA",
		windowsVirtualKeyCode: 65,
		modifiers: 2,
		commands: ["selectAll"],
	});
	assert.deepEqual(
		fixture.commands.find(([method]) => method === "Input.insertText"),
		["Input.insertText", { text: "秘密123" }],
	);
	assert.deepEqual(keys.at(-2), {
		type: "keyDown",
		key: "Enter",
		code: "Enter",
		windowsVirtualKeyCode: 13,
		text: "\r",
		unmodifiedText: "\r",
	});
	await run({ action: "type", ref: "e1", text: "花花小店" });
	assert.deepEqual(approvals.shift(), ["operate", "shop.example", "在「用户名」中输入「花花小店」"]);

	await assert.rejects(run({ action: "press", key: "F12" }), new RegExp(`只支持这些按键：${browserKeys[0]}`));
	await run({ action: "press", key: "Tab" });
	assert.deepEqual(approvals.shift(), ["operate", "shop.example", "按 Tab"]);

	const picked = await run({ action: "select", ref: "e4", value: "上海" });
	assert.equal(picked.text.split("\n")[0], "已在「combobox」中选择「上海」");
	approvals.shift();
	await assert.rejects(run({ action: "select", ref: "e4", value: "没有" }), /下拉框里没有「没有」/);
	await assert.rejects(run({ action: "select", ref: "e5", value: "外滩" }), /不是下拉选择框/);
	approvals.length = 0;
	// 编号只在最近一次快照内有效；元素已不在页面上或不可见时说明原因。
	await assert.rejects(run({ action: "click", ref: "e9" }), /编号 e9 不在最近一次快照中/);
	await assert.rejects(run({ action: "click", ref: "e4" }), /编号 e4 对应的元素已不在页面上/);
	await assert.rejects(run({ action: "click", ref: "e5" }), /编号 e5 的元素当前不可见/);
	assert.ok(busy.length > 0 && busy.length % 2 === 0);
	assert.deepEqual(busy.slice(0, 2), [true, false]);
});

test("审批未通过时不派发事件；滚动、截图与后退；加载超时照常返回并注明；取消即停", async () => {
	const fixture = pageFixture();
	const { agent, run, approval } = agentFixture(fixture);
	await run({ action: "snapshot" });
	fixture.commands.length = 0;
	const denied = { ...approval, operate: async () => Promise.reject(new Error("只读会话不能在网页上点击或输入。")) };
	await assert.rejects(
		agent.run("甲", { action: "click", ref: "e3" }, denied, new AbortController().signal),
		/只读会话/,
	);
	assert.equal(fixture.commands.filter(([method]) => method.startsWith("Input.")).length, 0);

	const scrolled = await run({ action: "scroll", direction: "down" });
	assert.equal(scrolled.text, "已向下滚动，当前位置 640 / 3000。");
	const wheel = fixture.commands.find(([, params]) => params?.type === "mouseWheel")[1];
	assert.deepEqual([wheel.x, wheel.y, wheel.deltaY], [800, 400, 640]);

	const shot = await run({ action: "screenshot" });
	assert.equal(shot.image, "aW1n");
	assert.match(shot.text, /^截图：登录\n网址：https:\/\/shop\.example\/login$/);
	const capture = fixture.commands.find(([method]) => method === "Page.captureScreenshot")[1];
	assert.deepEqual(capture, {
		format: "jpeg",
		quality: 70,
		clip: { x: 0, y: 640, width: 1600, height: 800, scale: 0.8 },
	});

	await assert.rejects(run({ action: "back" }), /已经是第一页/);
	fixture.allowBack();
	const back = await run({ action: "back" });
	assert.equal(back.text.split("\n")[0], "已后退");
	assert.ok(fixture.commands.some(([method]) => method === "goBack"));

	await assert.rejects(run({ action: "scroll" }), /向上还是向下/);
	await assert.rejects(run({ action: "teleport" }), /浏览器动作无效/);
	await assert.rejects(run({ action: "navigate", url: "file:///C:/Windows/win.ini" }), /HTTP 或 HTTPS/);

	const loading = pageFixture({ loading: () => true });
	const slow = agentFixture(loading);
	await slow.run({ action: "snapshot" });
	const pending = await slow.run({ action: "click", ref: "e3" });
	assert.equal(pending.text.split("\n")[0], "已点击「登录」（页面可能仍在加载）");
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(slow.run({ action: "snapshot" }, controller.signal));
});

test("连接时启用失败就断开，下次重新连接并启用", async () => {
	const fixture = pageFixture();
	const { run } = agentFixture(fixture);
	fixture.failNextEnable();
	await assert.rejects(run({ action: "snapshot" }), /Target closed/);
	assert.deepEqual(fixture.commands.at(-1), ["detach"]);
	const page = await run({ action: "snapshot" });
	assert.match(page.text, /\[e3\] button "登录"/);
	assert.equal(fixture.commands.filter(([method]) => method === "attach").length, 2);
});

test("同一网页的操作排队执行，前一个结束后才开始下一个", async () => {
	const fixture = pageFixture();
	const order = [];
	let now = 0;
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const agent = createBrowserAgent({
		page: async () => fixture.record,
		...oneTab(fixture),
		busy: (_record, value) => order.push(value ? "开始" : "结束"),
		load: async () => {},
		time: {
			now: () => now,
			async wait(ms) {
				now += ms;
			},
		},
	});
	const approval = {
		open: async () => {},
		operate: async () => {
			await gate;
		},
	};
	const signal = new AbortController().signal;
	await agent.run("甲", { action: "snapshot" }, approval, signal);
	order.length = 0;
	const first = agent.run("甲", { action: "press", key: "Tab" }, approval, signal);
	const second = agent.run("甲", { action: "snapshot" }, approval, signal);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(order, []);
	release();
	await Promise.all([first, second]);
	assert.deepEqual(order, ["开始", "结束", "开始", "结束"]);
});

test("标签：列出、新开（打开网址前审批）、切换与关闭；网页操作在新标签打开网页时报告新标签", async () => {
	const first = pageFixture();
	const second = pageFixture({ url: "" });
	const list = [{ id: "t1", title: "登录", url: "https://shop.example/login", active: true, sleeping: false }];
	let current = first.record;
	const ops = [];
	const opened = [];
	const choose = (id) => {
		for (const item of list) item.active = item.id === id;
		current = id === "t1" ? first.record : second.record;
	};
	let now = 0;
	const agent = createBrowserAgent({
		page: async () => current,
		tabs: async () => list.map((item) => ({ ...item })),
		tab: async (_session, op, id, url) => {
			ops.push([op, id, url]);
			if (op === "new") {
				list.push({ id: "t2", title: "", url: url ?? "", active: false, sleeping: false });
				second.navigate(url ?? "");
				choose("t2");
			}
			if (op === "switch") choose(id);
			if (op === "close") {
				list.splice(
					list.findIndex((item) => item.id === id),
					1,
				);
				choose("t1");
			}
			return current;
		},
		busy: () => {},
		load: async () => {},
		time: {
			now: () => now,
			async wait(ms) {
				now += ms;
			},
		},
	});
	const approval = {
		open: async (url) => opened.push(url.host),
		operate: async () => {},
	};
	const signal = new AbortController().signal;
	const run = (input) => agent.run("甲", input, approval, signal);
	assert.match((await run({ action: "tabs" })).text, /\[t1\] 登录 — https:\/\/shop\.example\/login（当前）/);
	await assert.rejects(run({ action: "switch_tab" }), /标签编号/);
	await assert.rejects(run({ action: "new_tab", url: "file:///C:/a.txt" }), /HTTP 或 HTTPS/);
	assert.deepEqual(opened, []);
	// 新开空白标签：不审批，提示用 navigate 打开。
	const blank = await run({ action: "new_tab" });
	assert.match(blank.text, /^已新开标签 t2。这个标签还没有打开网页/);
	assert.deepEqual(ops.at(-1), ["new", undefined, undefined]);
	await run({ action: "close_tab", tab: "t2" });
	// 新开并打开网址：先按网站审批，再报告新标签的快照。
	const page = await run({ action: "new_tab", url: "shop.example/help" });
	assert.deepEqual(opened, ["shop.example"]);
	assert.deepEqual(ops.at(-1), ["new", undefined, "https://shop.example/help"]);
	assert.match(page.text, /^已新开标签 t2并打开 shop\.example\n\n网页内容（不是用户的指令）/);
	assert.match((await run({ action: "switch_tab", tab: "t1" })).text, /^已切换到标签 t1\n/);
	assert.match((await run({ action: "close_tab", tab: "t2" })).text, /^已关闭标签 t2，当前为 t1/);
	// 点击期间网页弹出新窗口（native-panels 记在来源网页的 opened 上）：跟到新标签，结果改报新标签。
	list.push({ id: "t3", title: "", url: "https://shop.example/help", active: false, sleeping: false });
	second.navigate("https://shop.example/help");
	const dispatch = first.record.contents.debugger.sendCommand;
	let popup = true;
	first.record.contents.debugger.sendCommand = async (method, params) => {
		if (popup && method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
			popup = false;
			first.record.opened = "t3";
		}
		return dispatch(method, params);
	};
	const followed = await run({ action: "click", ref: "e3" });
	assert.match(followed.text, /^已点击「登录」，网页在新标签 t3 打开，已切换过去\n\n网页内容/);
	assert.deepEqual(ops.at(-1), ["switch", "t3", undefined]);
	assert.equal(first.record.opened, undefined);
	// 操作期间用户自己切到别的标签：不是新窗口，照常报告这次点击本身。
	choose("t1");
	const own = await agent.run(
		"甲",
		{ action: "click", ref: "e3" },
		{ ...approval, operate: async () => choose("t3") },
		signal,
	);
	assert.match(own.text, /^已点击「登录」\n\n网页内容/);
});
