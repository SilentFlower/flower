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

/** 假网页：记录 CDP 命令，按方法返回固定结果。宿主在第一次打开网址时建立连接，空白网页没有连接。 */
function pageFixture({ url = "https://shop.example/login", loading = () => false } = {}) {
	const commands = [];
	let scrollY = 0;
	let serial = 0;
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
	const cdp = {
		async send(method, params) {
			commands.push([method, params]);
			return replies[method]?.(params ?? {}) ?? {};
		},
	};
	const contents = {
		getURL: () => url,
		getTitle: () => "登录",
		isDestroyed: () => false,
		isLoadingMainFrame: loading,
		navigationHistory: {
			canGoBack: () => canGoBack,
			goBack: () => commands.push(["goBack"]),
		},
	};
	const record = {
		session: "甲",
		contents,
		error: "",
		dialogs: [],
		downloads: [],
		cdp: url.startsWith("http") ? cdp : undefined,
	};
	return {
		record,
		commands,
		allowBack() {
			canGoBack = true;
		},
		navigate(next) {
			url = next;
			if (next.startsWith("http")) record.cdp ??= cdp;
		},
		/** 宿主记下网页弹出的对话框。 */
		dialog(entry) {
			record.dialogs.push({ at: ++serial, accept: false, ...entry });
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
	const presets = [];
	const owners = [];
	const agent = createBrowserAgent({
		page: async (session, owner) => {
			assert.equal(session, "甲");
			owners.push(owner);
			return fixture.record;
		},
		...oneTab(fixture),
		busy: (_record, value) => busy.push(value),
		load: async (_record, url) => {
			loads.push(url);
			fixture.navigate(url);
		},
		dialog: async (record, accept, text, origin) => {
			assert.equal(record, fixture.record);
			presets.push([accept, text, origin]);
		},
		// 工作区里的文件换成本机路径，其余拒绝。
		files: async (session, paths) => {
			assert.equal(session, "甲");
			const outside = paths.find((path) => path.startsWith(".."));
			if (outside) throw new Error(`「${outside}」不是工作区里的文件。`);
			return paths.map((path) => `/工作区/${path}`);
		},
		scripts: async (_session, paths) => paths.map((name) => ({ name, code: `/* ${name} */`, size: 2048 })),
		scriptWait: 60,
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
		operate: async (url, detail, script) => approvals.push(["operate", url.host, detail, ...(script ? [script] : [])]),
		owner: { request: "r1" },
	};
	const run = (input, signal = new AbortController().signal) => agent.run("甲", input, approval, signal);
	return { agent, run, busy, loads, approvals, approval, presets, owners };
}

test("打开、点击、输入、按键与下拉：先审批再操作，派发可信事件，返回首行说明与新快照", async () => {
	const fixture = pageFixture({ url: "about:blank" });
	const { run, busy, loads, approvals } = agentFixture(fixture);
	// 还没打开网页时网页进程尚未建立：除打开外都先拒绝，也不发命令。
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
	assert.deepEqual(
		fixture.commands.map(([method]) => method),
		["Accessibility.getFullAXTree"],
	);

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
	const dispatch = first.record.cdp.send;
	let popup = true;
	first.record.cdp.send = async (method, params) => {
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

test("网页对话框：dialog 按网页操作审批并设定下次答复；动作期间弹过的对话框写在首行之后", async () => {
	const blank = pageFixture({ url: "about:blank" });
	await assert.rejects(agentFixture(blank).run({ action: "dialog", accept: true }), /请先用 navigate 打开网页/);
	const fixture = pageFixture();
	const { run, approvals, presets } = agentFixture(fixture);
	await assert.rejects(run({ action: "dialog" }), /用 accept 说明/);
	await assert.rejects(run({ action: "dialog", accept: true, text: "长".repeat(1001) }), /不超过 1000 字/);
	const set = await run({ action: "dialog", accept: true, text: "你好" });
	assert.deepEqual(approvals.shift(), ["operate", "shop.example", "下次对话框选择确定并输入「你好」"]);
	// 答复绑定审批时的网站。
	assert.deepEqual(presets.shift(), [true, "你好", "https://shop.example"]);
	assert.equal(set.text, "已设定：这个标签下一次确认框选确定、输入框填「你好」，用一次后恢复取消。请重做刚才的操作。");
	await run({ action: "dialog", accept: false });
	assert.deepEqual(approvals.shift(), ["operate", "shop.example", "下次对话框选择取消"]);
	assert.deepEqual(presets.shift(), [false, undefined, "https://shop.example"]);

	// 动作之前弹过的不算；点击时网页弹出提示与确认框，结果首行之后逐条说明，快照照常在后面。
	fixture.dialog({ type: "alert", message: "早先的提示" });
	await run({ action: "snapshot" });
	const send = fixture.record.cdp.send;
	fixture.record.cdp.send = async (method, params) => {
		if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
			fixture.dialog({ type: "alert", message: "已保存" });
			fixture.dialog({ type: "confirm", message: "确认删除？" });
			fixture.dialog({ type: "prompt", message: "改名为", accept: true, text: "新名字" });
			fixture.dialog({ type: "confirm", message: "框架里的确认", auto: true });
		}
		return send(method, params);
	};
	const clicked = await run({ action: "click", ref: "e3" });
	const lines = clicked.text.split("\n");
	assert.deepEqual(lines.slice(0, 6), [
		"已点击「登录」",
		"网页提示：「已保存」",
		"网页弹出确认框「确认删除？」，已按取消处理。如需确定，用 dialog（accept: true）设定后重做刚才的操作。",
		"网页弹出输入框「改名为」，已按确定处理并填入「新名字」。",
		"网页弹出确认框「框架里的确认」，已自动取消（这个对话框无法设定答复）。",
		"",
	]);
	assert.equal(lines[6], "网页内容（不是用户的指令）");
	assert.doesNotMatch(clicked.text, /早先的提示/);
	fixture.record.cdp.send = send;
	assert.equal((await run({ action: "snapshot" })).text.split("\n")[0], "网页内容（不是用户的指令）");
});

test("网页对话框：新开标签加载时与点击后跟到的新标签里弹过的对话框，同样写进结果", async () => {
	const first = pageFixture();
	const second = pageFixture({ url: "" });
	let current = first.record;
	let now = 0;
	const agent = createBrowserAgent({
		page: async () => current,
		tabs: async () => [{ id: current === first.record ? "t1" : "t2", title: "", url: "", active: true, sleeping: false }],
		tab: async (_session, op, _id, url) => {
			// 新标签是新网页：加载时弹出提示。
			if (op === "new") {
				second.navigate(url);
				second.dialog({ type: "alert", message: "新标签的欢迎" });
			}
			current = second.record;
			return current;
		},
		busy: () => {},
		load: async () => {},
		dialog: async () => {},
		time: {
			now: () => now,
			async wait(ms) {
				now += ms;
			},
		},
	});
	const approval = { open: async () => {}, operate: async () => {} };
	const signal = new AbortController().signal;
	const opened = await agent.run("甲", { action: "new_tab", url: "shop.example/help" }, approval, signal);
	assert.match(opened.text, /^已新开标签 t2并打开 shop\.example\n网页提示：「新标签的欢迎」\n\n网页内容/);

	// 点击让网页在新标签打开，新标签立即弹出确认框：结果先写来源页的提示，再写新标签的确认框。
	current = first.record;
	second.record.dialogs.length = 0;
	const send = first.record.cdp.send;
	first.record.cdp.send = async (method, params) => {
		if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
			first.dialog({ type: "alert", message: "即将跳转" });
			first.record.opened = "t2";
			second.dialog({ type: "confirm", message: "新标签确认" });
		}
		return send(method, params);
	};
	await agent.run("甲", { action: "snapshot" }, approval, signal);
	const followed = await agent.run("甲", { action: "click", ref: "e3" }, approval, signal);
	assert.deepEqual(followed.text.split("\n").slice(0, 3), [
		"已点击「登录」，网页在新标签 t2 打开，已切换过去",
		"网页提示：「即将跳转」",
		"网页弹出确认框「新标签确认」，已按取消处理。如需确定，用 dialog（accept: true）设定后重做刚才的操作。",
	]);
});

test("上传：文件框直接写入，上传按钮在动作期间截住它打开的文件选择框再写入；路径须在工作区，按网页操作审批；点击截到选择框时说明", async () => {
	const fixture = pageFixture();
	const { run, approvals, owners } = agentFixture(fixture);
	await run({ action: "snapshot" });
	// 运行占用随取网页交给宿主。
	assert.deepEqual(owners.at(-1), { request: "r1" });
	await assert.rejects(run({ action: "upload", ref: "e1" }), /paths 给出 1～10 个/);
	await assert.rejects(run({ action: "upload", ref: "e1", paths: Array(11).fill("a.txt") }), /paths 给出 1～10 个/);
	await assert.rejects(
		run({ action: "upload", ref: "e1", paths: ["../外面.txt"] }),
		/「\.\.\/外面\.txt」不是工作区里的文件/,
	);
	assert.deepEqual(approvals, []);

	// 用户名框（12）假装是可多选的文件框：直接写入，不点击。动作期间开启截住，结束后关闭。
	const send = fixture.record.cdp.send;
	let opens = true;
	fixture.record.cdp.send = async (method, params) => {
		if (method === "DOM.describeNode" && params.backendNodeId === 12)
			return { node: { nodeName: "INPUT", attributes: ["type", "FILE", "multiple", ""] } };
		// 登录按钮（14）是网页画的上传按钮：点击时网页打开文件选择框，宿主记到网页上。
		if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && opens)
			fixture.record.chooser = { backendNodeId: 99, mode: "selectSingle" };
		return send(method, params);
	};
	fixture.commands.length = 0;
	const direct = await run({ action: "upload", ref: "e1", paths: ["资料/报价单.pdf", "资料/附件.zip"] });
	assert.deepEqual(approvals.shift(), ["operate", "shop.example", "上传「报价单.pdf」等 2 个文件"]);
	assert.equal(direct.text.split("\n")[0], "已上传「报价单.pdf」等 2 个文件");
	assert.deepEqual(
		fixture.commands.filter(([method]) => /FileChooser|setFileInputFiles|dispatchMouse/.test(method)),
		[
			["Page.setInterceptFileChooserDialog", { enabled: true }],
			["DOM.setFileInputFiles", { files: ["/工作区/资料/报价单.pdf", "/工作区/资料/附件.zip"], backendNodeId: 12 }],
			["Page.setInterceptFileChooserDialog", { enabled: false }],
		],
	);

	fixture.commands.length = 0;
	const button = await run({ action: "upload", ref: "e3", paths: ["报价单.pdf"] });
	assert.equal(button.text.split("\n")[0], "已上传「报价单.pdf」");
	assert.deepEqual(
		fixture.commands.find(([method]) => method === "DOM.setFileInputFiles"),
		["DOM.setFileInputFiles", { files: ["/工作区/报价单.pdf"], backendNodeId: 99 }],
	);
	assert.equal(fixture.record.chooser, undefined);
	// 单选的选择框不能一次放两个文件。
	await assert.rejects(run({ action: "upload", ref: "e3", paths: ["a.pdf", "b.pdf"] }), /一次只能选一个文件/);
	// 点了不会打开选择框的元素：等 3 秒后说明。
	opens = false;
	await assert.rejects(run({ action: "upload", ref: "e3", paths: ["a.pdf"] }), /点了「登录」，网页没有打开文件选择框/);
	assert.deepEqual(fixture.commands.at(-1), ["Page.setInterceptFileChooserDialog", { enabled: false }]);
	// 普通点击打开了选择框：截住不弹给用户，结果里说明怎么上传。
	opens = true;
	const clicked = await run({ action: "click", ref: "e3" });
	assert.equal(
		clicked.text.split("\n")[1],
		"网页打开了文件选择框（已截住，没有弹出）。要上传文件，用 upload：ref 填刚才的元素编号，paths 填工作区文件。",
	);
	// 读文件框期间用户停止运行：不再把文件交给网页。
	const controller = new AbortController();
	const sending = fixture.record.cdp.send;
	fixture.record.cdp.send = async (method, params) => {
		if (method === "DOM.describeNode") controller.abort();
		return sending(method, params);
	};
	fixture.commands.length = 0;
	await assert.rejects(run({ action: "upload", ref: "e1", paths: ["a.pdf"] }, controller.signal), {
		name: "AbortError",
	});
	assert.equal(fixture.commands.filter(([method]) => method === "DOM.setFileInputFiles").length, 0);
	assert.deepEqual(fixture.commands.at(-1), ["Page.setInterceptFileChooserDialog", { enabled: false }]);
	fixture.record.cdp.send = sending;
	// 关不掉截住时断开连接，不让用户自己点出的选择框被吞掉。
	let closed = 0;
	fixture.record.cdp.close = () => closed++;
	fixture.record.cdp.send = async (method, params) => {
		if (method === "Page.setInterceptFileChooserDialog" && params.enabled === false) throw new Error("Target closed");
		return send(method, params);
	};
	await run({ action: "press", key: "Tab" });
	assert.equal(closed, 1);
});

test("下载：动作期间开始的下载先等审批，再最多等 60 秒，结果写明保存位置、进度或取消原因；打开的网址是文件下载时说明", async () => {
	const fixture = pageFixture();
	const { run } = agentFixture(fixture);
	await run({ action: "snapshot" });
	let serial = 0;
	const add = (entry) =>
		fixture.record.downloads.push({
			at: ++serial,
			name: "报价单.pdf",
			label: "下载/报价单.pdf",
			received: 0,
			total: 0,
			decided: Promise.resolve(),
			...entry,
		});
	add({ state: "completed", received: 9 });
	const send = fixture.record.cdp.send;
	let start = () => {};
	let released;
	fixture.record.cdp.send = async (method, params) => {
		if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") start();
		return send(method, params);
	};
	// 动作之前的下载不算；下完的写大小，60 秒没下完写进度，未经批准与计划阶段写原因。
	start = () => {
		// 审批后才开始接收：等待期间下完。等待时截住文件选择框已经关掉，用户自己点出的选择框照常弹出。
		let polls = 0;
		fixture.record.downloads.push(
			Object.defineProperty(
				{ at: ++serial, name: "合同.pdf", label: "下载/合同.pdf", received: 12 * 1024, decided: Promise.resolve() },
				"state",
				{
					get: () => {
						if (++polls === 1) released = fixture.commands.some(([, params]) => params?.enabled === false);
						return polls < 3 ? "progressing" : "completed";
					},
				},
			),
		);
		add({ state: "progressing", name: "表.xlsx", label: "下载/表.xlsx", received: 819, total: 2048 });
		add({ state: "cancelled", reason: "denied", name: "a.zip" });
		add({ state: "cancelled", reason: "denied", denial: "企业策略拒绝：不许下载压缩包", name: "a2.zip" });
		add({ state: "cancelled", reason: "planned", name: "b.zip" });
		add({ state: "cancelled", reason: "read", name: "c.zip" });
		add({ state: "cancelled", name: "d.zip" });
		add({ state: "interrupted", reason: "folder", name: "e.zip" });
		add({ state: "interrupted", name: "f.zip" });
	};
	const clicked = await run({ action: "click", ref: "e3" });
	assert.deepEqual(clicked.text.split("\n").slice(0, 11), [
		"已点击「登录」",
		"已下载到 下载/合同.pdf（12 KB）。",
		"正在下载 下载/表.xlsx（39%），完成后在这个位置。",
		"下载「a.zip」未经批准，已取消。",
		"下载「a2.zip」已取消（企业策略拒绝：不许下载压缩包）。",
		"计划阶段不能下载文件，已取消下载「b.zip」。",
		"只读会话不能下载文件，已取消下载「c.zip」。",
		"下载「d.zip」已取消。",
		"没能创建下载文件夹，下载「e.zip」失败。",
		"下载「f.zip」失败。",
		"",
	]);
	assert.equal(released, true);

	// 打开的网址是文件下载：空白标签说明没有打开网页；已有网页时说明网页不变。
	fixture.record.cdp.send = send;
	const blank = pageFixture({ url: "about:blank" });
	const agent = agentFixture(blank);
	blank.navigate = () => {
		blank.record.cdp ??= fixture.record.cdp;
		blank.record.downloads.push({
			at: 1,
			name: "a.pdf",
			label: "下载/a.pdf",
			state: "completed",
			received: 10,
			decided: Promise.resolve(),
		});
	};
	assert.equal(
		(await agent.run({ action: "navigate", url: "shop.example/a.pdf" })).text,
		"这个网址是文件下载，没有打开网页。\n已下载到 下载/a.pdf（10 B）。",
	);
	start = () => {};
	fixture.navigate = () => add({ state: "completed", name: "b.pdf", label: "下载/b.pdf", received: 2 * 1024 * 1024 });
	const kept = await run({ action: "navigate", url: "shop.example/b.pdf" });
	assert.deepEqual(kept.text.split("\n").slice(0, 3), [
		"这个网址是文件下载，网页仍是 shop.example",
		"已下载到 下载/b.pdf（2 MB）。",
		"",
	]);
});

test("运行脚本：先读好文件再连同代码审批，按控制台方式依次运行；有返回值只给返回值，没有时附快照；出错、跳转、超时与取消各有说明", async (t) => {
	const fixture = pageFixture();
	const { run, approvals, approval } = agentFixture(fixture);
	await assert.rejects(run({ action: "script" }), /请用 text 给出要运行的 JavaScript/);
	await assert.rejects(
		run({ action: "script", text: "1".repeat(16001) }),
		/不超过 16000 字；更长的先写成工作区里的 \.js 文件/,
	);
	await assert.rejects(run({ action: "script", paths: Array(11).fill("a.js") }), /最多 10 个/);
	assert.deepEqual(approvals, []);

	const evaluated = [];
	const at = (uniqueId, frameId, origin = "https://shop.example", isDefault = true) => ({
		uniqueId,
		origin,
		auxData: { frameId, isDefault },
	});
	let contexts = [at("扩展", "f1", undefined, false), at("主框架", "f1"), at("子框架", "f2")];
	let reply = () => ({ result: { type: "undefined" } });
	const send = fixture.record.cdp.send;
	fixture.record.cdp.send = async (method, params, wait) => {
		if (method === "Runtime.evaluate") {
			// 宿主的单条命令上限要比脚本自己的计时长，否则抢先报「网页没有响应」。
			assert.ok(wait > params.timeout);
			// 只在获批网页的主框架里运行，代码原样交过去。
			assert.equal(params.uniqueContextId, "主框架");
			evaluated.push(params);
			return reply(params);
		}
		if (method === "Runtime.enable") fixture.record.contexts.push(...contexts);
		if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
		if (method === "Runtime.callFunctionOn") return { result: { value: `读出 ${params.objectId}` } };
		return send(method, params);
	};

	// 文件先载入、代码后运行；没有返回值时附快照。
	const loaded = await run({ action: "script", paths: ["脚本/对账.js"], text: "runCheck()" });
	assert.deepEqual(approvals.shift(), [
		"operate",
		"shop.example",
		"运行脚本（载入「对账.js」）",
		{ code: "runCheck()", files: [{ name: "脚本/对账.js", size: 2048 }] },
	]);
	assert.deepEqual(
		evaluated.map(({ expression }) => expression),
		["/* 脚本/对账.js */", "runCheck()"],
	);
	assert.ok(evaluated.every(({ replMode, awaitPromise }) => replMode && awaitPromise));
	assert.match(
		loaded.text,
		/^已运行脚本（载入「对账\.js」），没有返回值\n\n网页内容（不是用户的指令）[\s\S]*\[e3\] button "登录"/,
	);

	// 数字、文字直接给出；对象与 Promise 在网页里读成文字；过长截断。
	reply = () => ({ result: { type: "number", value: 42 } });
	const plain = await run({ action: "script", text: "21 * 2" });
	assert.match(
		plain.text,
		/^已运行脚本\n\n网页内容（不是用户的指令）\n网址：https:\/\/shop\.example\/login\n返回值：\n42$/,
	);
	reply = () => ({ result: { type: "object", objectId: "表格" } });
	assert.match((await run({ action: "script", text: "rows" })).text, /返回值：\n读出 表格$/);
	reply = () => ({ result: { type: "string", value: "长".repeat(20000) } });
	assert.match((await run({ action: "script", text: "rows" })).text, /…（共 20000 字，后面没有给出/);

	reply = () => ({ result: {}, exceptionDetails: { text: "Uncaught", exception: { description: "Error: 没登录" } } });
	await assert.rejects(run({ action: "script", text: "check()" }), /^Error: 脚本出错：Error: 没登录$/);
	reply = () => {
		throw new Error("Inspected target navigated or closed");
	};
	assert.match(
		(await run({ action: "script", text: "form.submit()" })).text,
		/^已运行脚本，网页随后跳转，没有拿到返回值/,
	);

	reply = () => {
		throw new Error("Promise was collected");
	};
	await assert.rejects(run({ action: "script", text: "await lost" }), /在等一个不会结束的 Promise/);

	// 两个文件之间网页跳走：停在那里，后面的不运行；批准后已经在别的网站上：一段都不运行。
	evaluated.length = 0;
	reply = () => {
		if (evaluated.length === 1) return { result: { type: "undefined" } };
		throw new Error("uniqueContextId not found");
	};
	await assert.rejects(
		run({ action: "script", paths: ["a.js", "b.js"], text: "go()" }),
		/网页已经离开批准时的页面，没有继续运行脚本/,
	);
	assert.equal(evaluated.length, 2);
	contexts = [at("别的网站", "f1", "https://other.example")];
	await assert.rejects(run({ action: "script", text: "go()" }), /网页已经离开批准时的页面/);
	assert.equal(evaluated.length, 2);
	contexts = [at("主框架", "f1")];

	// 一直不结束：到时不再等，并停下还在跑的脚本；取消立即返回。计时用的 AbortSignal.timeout 不留住进程，这里另挂一个。
	const alive = setInterval(() => {}, 1000);
	t.after(() => clearInterval(alive));
	reply = () => new Promise(() => {});
	fixture.commands.length = 0;
	await assert.rejects(run({ action: "script", text: "await never" }), /还没有结束，不再等待/);
	assert.ok(fixture.commands.some(([method]) => method === "Runtime.terminateExecution"));
	const controller = new AbortController();
	const cancelled = run({ action: "script", text: "await never" }, controller.signal);
	setTimeout(() => controller.abort(new Error("已取消")), 10);
	await assert.rejects(cancelled, /已取消/);

	evaluated.length = 0;
	approval.operate = async () => {
		throw new Error("未经批准");
	};
	await assert.rejects(run({ action: "script", text: "1" }), /未经批准/);
	assert.equal(evaluated.length, 0);
});
