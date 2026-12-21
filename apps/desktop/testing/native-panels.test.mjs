import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { browserLiveLimit, browserTabLimit, createNativePanelHost } from "../workbench/native-panels.mjs";

function ptyFixture() {
	const events = new EventEmitter();
	const input = [];
	const dimensions = [];
	let killed = false;
	function observe(name, callback) {
		events.on(name, callback);
		return { dispose: () => events.off(name, callback) };
	}
	return {
		events,
		input,
		dimensions,
		onData: (callback) => observe("output", callback),
		onExit: (callback) => observe("exit", callback),
		write: (data) => input.push(data),
		resize: (cols, rows) => dimensions.push({ cols, rows }),
		kill: () => {
			killed = true;
		},
		get killed() {
			return killed;
		},
	};
}

test("终端绑定当前工作区、转发多轮输入和 Ctrl+C，换会话时撤销进程", async () => {
	let owner = "会话甲";
	const outbound = [];
	const pty = ptyFixture();
	const workspace = { id: "目录甲", root: "D:\\甲" };
	const host = createNativePanelHost({
		current: (id) => id === owner,
		associate: async () => workspace,
		send: (message) => outbound.push(message),
		spawnTerminal: async (provided, dimensions) => {
			assert.equal(provided, workspace);
			assert.deepEqual(dimensions, { cols: 80, rows: 24 });
			return pty;
		},
	});
	const { id } = await host.terminalOpen(owner, 80, 24);
	await host.terminalInput(owner, id, "pwd\r");
	await host.terminalInput(owner, id, "再次输入\r");
	await host.terminalInput(owner, id, "\x03");
	await host.terminalResize(owner, id, 92, 32);
	assert.deepEqual(pty.input, ["pwd\r", "再次输入\r", "\x03"]);
	assert.deepEqual(pty.dimensions, [{ cols: 92, rows: 32 }]);
	await assert.rejects(host.terminalInput("会话乙", id, "pwd\r"), /工作区已切换/);
	await assert.rejects(host.terminalInput(owner, "错误进程", "pwd\r"), /终端已关闭/);
	await assert.rejects(host.terminalResize(owner, id, 1000, 1000), /尺寸无效/);
	pty.events.emit("output", "第一段");
	pty.events.emit("output", "第二段");
	await delay(50);
	assert.deepEqual(outbound, [
		{ kind: "native-panel", panel: "terminal", type: "output", session: owner, id, data: "第一段第二段" },
	]);
	owner = "会话乙";
	host.close();
	assert.equal(pty.killed, true);
	await assert.rejects(host.terminalInput(owner, id, "echo 旧进程\r"), /终端已关闭/);
	pty.events.emit("output", "过期事件");
	await delay(35);
	assert.equal(outbound.length, 1);
});

test("打开进行中的终端可取消，迟到的原生进程立即回收", async () => {
	const pty = ptyFixture();
	const started = Promise.withResolvers();
	const available = Promise.withResolvers();
	const host = createNativePanelHost({
		current: (id) => id === "当前",
		associate: async () => ({ id: "工作区" }),
		send() {},
		spawnTerminal: () => {
			started.resolve();
			return available.promise;
		},
	});
	const opening = host.terminalOpen("当前", 80, 24);
	await started.promise;
	await host.terminalClose("当前", undefined);
	available.resolve(pty);
	await assert.rejects(opening, /工作区已切换/);
	assert.equal(pty.killed, true);
});

/** 等到条件成立，最多轮询 200 次。@param {() => unknown} check 条件 */
async function until(check) {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.fail("等待超时");
}

function browserFixture({ hold } = {}) {
	const views = [];
	const sessions = [];
	const parent = {
		contentView: {
			addChildView: (view) => views.push(view),
			removeChildView: (view) => views.splice(views.indexOf(view), 1),
		},
		webContents: { getZoomFactor: () => 1.25 },
		getContentSize: () => [800, 600],
		isDestroyed: () => false,
		isFocused: () => false,
	};
	const electron = {
		session: {
			fromPartition(partition, options) {
				const network = Object.assign(new EventEmitter(), {
					partition,
					options,
					setPermissionCheckHandler: (callback) => {
						network.check = callback;
					},
					setPermissionRequestHandler: (callback) => {
						network.request = callback;
					},
					setDisplayMediaRequestHandler: (callback) => {
						network.media = callback;
					},
					webRequest: {
						onBeforeRequest: (callback) => {
							network.urlCheck = callback;
						},
					},
					proxies: [],
					setProxy: async (config) => {
						network.proxies.push(config);
					},
					closeAllConnections: async () => {},
					clearAuthCache: async () => {},
					clearCache: async () => {},
					clearStorageData: async () => {
						network.cleared = true;
					},
				});
				sessions.push(network);
				return network;
			},
		},
		WebContentsView: class extends EventEmitter {
			constructor(options) {
				super();
				this.options = options;
				const history = [];
				let index = -1;
				const contents = new EventEmitter();
				const current = () => history[index] ?? "";
				const navigated = () => contents.emit("did-navigate", {}, current(), 200);
				this.webContents = Object.assign(contents, {
					isDestroyed: () => Boolean(contents.closed),
					close: () => {
						contents.closed = true;
						contents.emit("destroyed");
					},
					setWindowOpenHandler: (handler) => {
						contents.popup = handler;
					},
					navigationHistory: {
						canGoBack: () => index > 0,
						canGoForward: () => index < history.length - 1,
						goBack: () => {
							index--;
							navigated();
						},
						goForward: () => {
							index++;
							navigated();
						},
					},
					getURL: current,
					isLoadingMainFrame: () => false,
					loadURL: async (url) => {
						await hold?.();
						history.splice(++index, Infinity, url);
						navigated();
					},
					reload: navigated,
				});
			}
			setBounds(rectangle) {
				this.bounds = rectangle;
			}
			setVisible(visible) {
				this.visible = visible;
			}
		},
	};
	return { electron, parent, sessions, views };
}

test("浏览器从未选择工作区的首页可运行，前后导航与权限均关联原生视图，登录分区持久共用", async () => {
	const mock = browserFixture();
	const events = [];
	let current = "";
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: (id) => current === id,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: (event) => events.push(event),
		proxy: () => ({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:7890" }),
		electron: async () => mock.electron,
	});
	await host.setProxy({ mode: "direct" });
	host.browserBounds("", { x: 400, y: 80, width: 260, height: 500 });
	await host.browserNavigate("", "http://127.0.0.1:9001/one");
	await host.browserNavigate("", "http://127.0.0.1:9001/two");
	assert.equal(mock.views.length, 1);
	// 分区首次创建时套用当前代理设置，此前的变更没有分区可套用；之后的变更同步到分区。
	assert.deepEqual(mock.sessions[0].proxies, [{ mode: "fixed_servers", proxyRules: "http://127.0.0.1:7890" }]);
	await host.setProxy({ mode: "direct" });
	assert.deepEqual(mock.sessions[0].proxies.at(-1), { mode: "direct" });
	const [view] = mock.views;
	assert.deepEqual(view.bounds, { x: 500, y: 100, width: 300, height: 500 });
	assert.equal(view.visible, true);
	assert.equal(view.options.webPreferences.sandbox, true);
	assert.equal(view.options.webPreferences.contextIsolation, true);
	assert.equal(view.options.webPreferences.nodeIntegration, false);
	assert.equal(view.options.webPreferences.preload, undefined);
	assert.equal(view.options.webPreferences.backgroundThrottling, false);
	assert.equal(mock.sessions[0].partition, "persist:flower-browser");
	// 新窗口：网页地址在右边新开标签并切过去，其他地址拒绝。
	assert.deepEqual(view.webContents.popup({ url: "file:///C:/Windows/win.ini" }), { action: "deny" });
	assert.deepEqual(view.webContents.popup({ url: "http://127.0.0.1:9001/three" }), { action: "deny" });
	await until(() => mock.views.length === 2 && mock.views[1].webContents.getURL());
	assert.equal(mock.views[1].webContents.getURL(), "http://127.0.0.1:9001/three");
	assert.equal(mock.views[1].visible, true);
	assert.equal(view.visible, false);
	assert.equal(view.webContents.getURL(), "http://127.0.0.1:9001/two");
	assert.deepEqual(
		events.at(-1).tabs.map(({ id, active }) => [id, active]),
		[
			["t1", false],
			["t2", true],
		],
	);
	await host.browserTab("", "close", "t2");
	assert.equal(view.visible, true);
	host.browserAction("", "back");
	assert.match(events.at(-1).url, /one$/);
	assert.equal(events.at(-1).canGoBack, false);
	assert.equal(events.at(-1).canGoForward, true);
	host.browserAction("", "forward");
	host.browserAction("", "reload");
	assert.match(events.at(-1).url, /two$/);
	await assert.rejects(host.browserNavigate("", "file:///C:/Windows/win.ini"), /HTTP 或 HTTPS/);
	await assert.rejects(host.browserNavigate("", "http://用戶:秘密@localhost/"), /HTTP 或 HTTPS/);
	let blocked = 0;
	view.webContents.emit("will-redirect", {
		url: "file:///C:/Windows/win.ini",
		isMainFrame: true,
		preventDefault() {
			blocked++;
		},
	});
	const [session] = mock.sessions;
	assert.equal(session.check(), false);
	session.request(undefined, "clipboard-read", (approved) => assert.equal(approved, false));
	session.media({}, (streams) => assert.deepEqual(streams, {}));
	session.emit("will-download", { preventDefault: () => blocked++ });
	session.urlCheck({ url: "file:///C:/test.txt", resourceType: "image" }, ({ cancel }) => assert.equal(cancel, true));
	session.urlCheck({ url: "data:image/png,x", resourceType: "image" }, ({ cancel }) => assert.equal(cancel, false));
	assert.equal(blocked, 2);
	host.browserBounds("", null);
	assert.equal(view.visible, false);
	current = "会话乙";
	host.close();
	assert.equal(view.webContents.closed, true);
	assert.equal(mock.views.length, 0);
	await assert.rejects(host.browserNavigate("", "https://example.test"), /工作区已切换/);
	await host.browserNavigate(current, "https://example.test");
	// 关窗不清空登录，新网页沿用同一个持久分区。
	assert.equal(session.cleared, undefined);
	assert.equal(mock.sessions.length, 1);
	assert.equal(mock.views[0].options.webPreferences.session, session);
	host.close();
});

test("按会话分标签：切换会话只切换显示，后台网页保持尺寸；活网页超限时最久没用的后台标签休眠、切回时重新加载；删除会话与清除数据", async () => {
	const mock = browserFixture();
	const events = [];
	let current = "甲";
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: (id) => current === id,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: (event) => events.push(event),
		electron: async () => mock.electron,
	});
	host.browserBounds("甲", { x: 400, y: 80, width: 260, height: 500 });
	await host.browserNavigate("甲", "http://127.0.0.1:9001/a");
	const [first] = mock.views;
	assert.equal(first.visible, true);
	// 切到乙：甲的网页留在后台，按显示过的尺寸排版，不关闭。
	host.switchSession();
	current = "乙";
	assert.equal(first.visible, false);
	assert.deepEqual(first.bounds, { x: 0, y: 0, width: 300, height: 500 });
	assert.equal(first.webContents.closed, undefined);
	await assert.rejects(host.browserNavigate("甲", "http://127.0.0.1:9001/b"), /工作区已切换/);
	host.browserBounds("乙", { x: 400, y: 80, width: 260, height: 500 });
	await host.browserNavigate("乙", "http://127.0.0.1:9001/b");
	assert.equal(mock.views.length, 2);
	assert.equal(mock.views[1].visible, true);
	assert.equal(first.visible, false);
	// 切回甲：显示甲原来的网页，乙的网页留在后台。
	host.switchSession();
	current = "甲";
	host.browserBounds("甲", { x: 400, y: 80, width: 260, height: 500 });
	assert.equal(first.visible, true);
	assert.equal(mock.views[1].visible, false);
	assert.equal(first.webContents.getURL(), "http://127.0.0.1:9001/a");
	host.switchSession();
	current = "乙";
	host.browserBounds("乙", { x: 400, y: 80, width: 260, height: 500 });
	// Agent 可以取用后台会话的网页；第一次操作时请界面切到浏览器，状态带 agent。
	const page = await host.agentPage("甲");
	assert.equal(page.view, first);
	host.agentBusy(page, true);
	assert.deepEqual(events.at(-2), { kind: "native-panel", panel: "browser", type: "reveal", session: "甲" });
	assert.equal(events.at(-1).agent, true);
	assert.equal(events.at(-1).session, "甲");
	assert.equal(events.at(-1).tabs[0].agent, true);
	await host.agentLoad(page, "http://127.0.0.1:9001/c");
	assert.equal(first.webContents.getURL(), "http://127.0.0.1:9001/c");
	host.agentBusy(page, false);
	host.agentBusy(page, true);
	assert.equal(events.filter((event) => event.type === "reveal").length, 1);
	// 甲有进行中的操作、乙正在显示，都不休眠：活网页满 8 个后再开一个，休眠其余最久没用的丙。
	const names = ["丙", "丁", "戊", "己", "庚", "辛"];
	for (const [index, name] of names.entries())
		await host.agentLoad(await host.agentPage(name), `http://127.0.0.1:9001/p${index}`);
	assert.equal(mock.views.length, browserLiveLimit);
	const third = mock.views[2];
	await host.agentPage("壬");
	assert.equal(third.webContents.closed, true);
	assert.equal(first.webContents.closed, undefined);
	assert.equal(mock.views[0], first);
	const slept = events.findLast((event) => event.session === "丙");
	assert.deepEqual(slept.tabs, [
		{
			id: "t1",
			title: "",
			url: "http://127.0.0.1:9001/p0",
			active: true,
			sleeping: true,
			loading: false,
			agent: false,
		},
	]);
	assert.equal(slept.url, "http://127.0.0.1:9001/p0");
	assert.equal(slept.error, "");
	// 唤醒休眠的标签：新建网页并按保存的地址加载，同时休眠下一个最久没用的丁。
	const woken = await host.agentPage("丙");
	assert.equal(woken.contents.getURL(), "http://127.0.0.1:9001/p0");
	assert.equal(mock.views.length, browserLiveLimit);
	assert.equal(events.findLast((event) => event.session === "丁").tabs[0].sleeping, true);
	host.agentBusy(page, false);
	host.closeSession("甲");
	assert.equal(first.webContents.closed, true);
	await host.clearBrowserData();
	assert.equal(mock.sessions[0].cleared, true);
	assert.equal(mock.views.length, 0);
	// 清除后界面上各会话的浏览器回到空白，不再显示旧地址与标签。
	const after = new Map(events.slice(-names.length - 2).map((event) => [event.session, event]));
	for (const name of ["乙", "丙", "壬"]) {
		assert.equal(after.get(name).url, "");
		assert.deepEqual(after.get(name).tabs, []);
	}
	assert.equal(mock.sessions.length, 1);
	assert.throws(() => host.agentPage(""), /只有会话/);
	host.close();
});

test("标签条：新开、切换、关闭与每会话 5 个上限；满了时网页的新窗口在当前标签打开；标签记录按需读出、剪枝、串行保存，退出同步保存", async () => {
	const mock = browserFixture();
	const events = [];
	const writes = [];
	let file = {
		version: 1,
		sessions: {
			甲: {
				active: "t4",
				tabs: [
					{ id: "t2", url: "http://127.0.0.1:9001/two", title: "二" },
					{ id: "t4", url: "http://127.0.0.1:9001/four", title: "四" },
					{ id: "t9", url: "file:///C:/Windows/win.ini", title: "坏" },
				],
			},
			已删: { active: "t1", tabs: [{ id: "t1", url: "http://127.0.0.1:9001/x", title: "x" }] },
		},
	};
	let reads = 0;
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: (id) => id === "甲",
		associate: async () => assert.fail("网页无需读取工作区"),
		send: (event) => events.push(event),
		electron: async () => mock.electron,
		known: (id) => id !== "已删",
		store: {
			read: async () => {
				reads++;
				return file;
			},
			writeSync: (value) => {
				writes.push(structuredClone(value));
				file = value;
			},
		},
	});
	// 显示甲的浏览器时才读记录：去掉非网页地址与已删除的会话，只加载当前标签，其余休眠。
	assert.equal(reads, 0);
	host.browserBounds("甲", { x: 400, y: 80, width: 260, height: 500 });
	await until(() => mock.views.length === 1 && mock.views[0].webContents.getURL());
	assert.equal(reads, 1);
	assert.equal(mock.views[0].webContents.getURL(), "http://127.0.0.1:9001/four");
	assert.equal(mock.views[0].visible, true);
	const restored = events.find((event) => event.session === "甲");
	assert.deepEqual(
		restored.tabs.map(({ id, title, active, sleeping }) => [id, title, active, sleeping]),
		[
			["t2", "二", false, true],
			["t4", "四", true, true],
		],
	);
	assert.equal(
		events.some((event) => event.session === "已删"),
		false,
	);
	// 切到休眠的 t2：按保存的地址加载并显示，t4 留在后台。
	await host.browserTab("甲", "switch", "t2");
	await until(() => mock.views.length === 2 && mock.views[1].webContents.getURL());
	assert.equal(mock.views[1].webContents.getURL(), "http://127.0.0.1:9001/two");
	assert.equal(mock.views[1].visible, true);
	assert.equal(mock.views[0].visible, false);
	// 新开的标签放在当前标签右边，编号接着已有的最大编号，空白标签不建网页。
	await host.browserTab("甲", "new");
	assert.deepEqual(
		events.at(-1).tabs.map(({ id, active }) => [id, active]),
		[
			["t2", false],
			["t5", true],
			["t4", false],
		],
	);
	assert.equal(events.at(-1).url, "");
	assert.equal(mock.views.length, 2);
	await host.browserNavigate("甲", "http://127.0.0.1:9001/five");
	const five = mock.views[2];
	assert.equal(five.webContents.getURL(), "http://127.0.0.1:9001/five");
	// 网页的新窗口：标签未满时在右边新开并切过去。
	five.webContents.popup({ url: "http://127.0.0.1:9001/six" });
	await until(() => mock.views.length === 4 && mock.views[3].webContents.getURL());
	assert.deepEqual(
		events.at(-1).tabs.map(({ id }) => id),
		["t2", "t5", "t6", "t4"],
	);
	await host.browserTab("甲", "new");
	assert.equal(events.at(-1).tabs.length, browserTabLimit);
	await assert.rejects(host.browserTab("甲", "new"), /最多 5 个标签/);
	await assert.rejects(host.browserTab("甲", "switch", "t99"), /没有标签 t99/);
	// 标签满了：新窗口在原标签打开，不再新开。
	five.webContents.popup({ url: "http://127.0.0.1:9001/seven" });
	await until(() => five.webContents.getURL().endsWith("seven"));
	assert.equal(events.at(-1).tabs.length, browserTabLimit);
	// 关闭当前的空白标签 t7：切到它右边的 t4（网页仍在内存中），没有右边时取左边。
	await host.browserTab("甲", "close", "t7");
	assert.equal(events.at(-1).tab, "t4");
	assert.equal(mock.views[0].visible, true);
	// 退出：网页全部关闭，同步保存最后一次：只存打开过地址的标签，已删除的会话不再出现。
	host.close();
	assert.equal(mock.views.length, 0);
	assert.deepEqual(writes.at(-1), {
		version: 1,
		sessions: {
			甲: {
				active: "t4",
				tabs: [
					{ id: "t2", url: "http://127.0.0.1:9001/two", title: "二" },
					{ id: "t5", url: "http://127.0.0.1:9001/seven", title: "" },
					{ id: "t6", url: "http://127.0.0.1:9001/six", title: "" },
					{ id: "t4", url: "http://127.0.0.1:9001/four", title: "四" },
				],
			},
		},
	});
	// 清除浏览数据：标签记录一并清空。
	await host.clearBrowserData();
	assert.deepEqual(writes.at(-1), { version: 1, sessions: {} });
});

test("标签记录读不出时从空开始，不影响使用", async () => {
	const mock = browserFixture();
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: () => true,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: () => {},
		electron: async () => mock.electron,
		store: {
			read: async () => {
				throw new Error("坏文件");
			},
			writeSync: () => {},
		},
	});
	await host.browserNavigate("甲", "http://127.0.0.1:9001/a");
	assert.equal(mock.views.length, 1);
	host.close();
});

test("切到休眠标签时界面显示与 Agent 切换共用同一次加载，Agent 拿到加载好的网页；清除时标签记录写不进如实报错", async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const mock = browserFixture({ hold: () => gate });
	const events = [];
	let failing = false;
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: (id) => id === "甲",
		associate: async () => assert.fail("网页无需读取工作区"),
		send: (event) => events.push(event),
		electron: async () => mock.electron,
		store: {
			read: async () => ({
				version: 1,
				sessions: {
					甲: {
						active: "t1",
						tabs: [
							{ id: "t1", url: "http://127.0.0.1:9001/one", title: "一" },
							{ id: "t2", url: "http://127.0.0.1:9001/two", title: "二" },
						],
					},
				},
			}),
			writeSync: () => {
				if (failing) throw new Error("磁盘已满");
			},
		},
	});
	host.browserBounds("甲", { x: 400, y: 80, width: 260, height: 500 });
	await until(() => mock.views.length === 1);
	// 右栏正显示甲：切换触发界面唤醒，Agent 同时唤醒同一个标签，只建一个网页、等同一次加载。
	const switching = host.agentTab("甲", "switch", "t2");
	await until(() => mock.views.length === 2);
	release();
	const record = await switching;
	assert.equal(record.contents.getURL(), "http://127.0.0.1:9001/two");
	assert.equal(mock.views.length, 2);
	assert.deepEqual(
		events.at(-1).tabs.map(({ id, active }) => [id, active]),
		[
			["t1", false],
			["t2", true],
		],
	);
	// Agent 改动标签时请界面跟过去。
	assert.ok(events.some((event) => event.type === "reveal" && event.session === "甲"));
	// 清除浏览数据：登录与缓存照常清掉，标签记录写不进时如实报错。
	failing = true;
	await assert.rejects(host.clearBrowserData(), /浏览数据已清除，但标签记录没能删除：磁盘已满/);
	assert.equal(mock.sessions[0].cleared, true);
	assert.equal(mock.views.length, 0);
	host.close();
});

test("重启后还没用浏览器就删除会话：先读出记录并剔除该会话，再保存，文件里不留它的网址", async () => {
	const mock = browserFixture();
	const deleted = new Set();
	const writes = [];
	let reads = 0;
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: () => false,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: () => {},
		electron: async () => mock.electron,
		known: (id) => !deleted.has(id),
		store: {
			read: async () => {
				reads++;
				return {
					version: 1,
					sessions: {
						甲: { active: "t1", tabs: [{ id: "t1", url: "http://127.0.0.1:9001/a", title: "甲" }] },
						乙: { active: "t1", tabs: [{ id: "t1", url: "http://127.0.0.1:9001/secret", title: "乙" }] },
					},
				};
			},
			writeSync: (value) => writes.push(structuredClone(value)),
		},
	});
	deleted.add("乙");
	await host.closeSession("乙");
	assert.equal(reads, 1);
	host.close();
	assert.deepEqual(writes.at(-1), {
		version: 1,
		sessions: { 甲: { active: "t1", tabs: [{ id: "t1", url: "http://127.0.0.1:9001/a", title: "甲" }] } },
	});
	assert.equal(mock.views.length, 0);
});
