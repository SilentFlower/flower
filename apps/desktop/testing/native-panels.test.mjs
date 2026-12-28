import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";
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
	const released = [];
	const host = createNativePanelHost({
		current: (id) => id === owner,
		associate: async () => workspace,
		send: (message) => outbound.push(message),
		released: (space) => released.push(space),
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
	assert.deepEqual([host.terminalIn("D:\\甲"), released], [true, []]);
	owner = "会话乙";
	host.close();
	assert.equal(pty.killed, true);
	assert.deepEqual([host.terminalIn("D:\\甲"), released], [false, [workspace]]);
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

/**
 * 假 Electron：分区、网页视图与 CDP。
 * @param {object} [options] hold 让加载等待；enable 让 CDP 命令按需失败；
 *   attachment 按网址给出下载（返回 DownloadItem 替身）或 "empty"（没有返回网页），加载随之以 ERR_FAILED 拒绝
 */
function browserFixture({ hold, enable, attachment } = {}) {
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
				// 假 CDP：记录命令；注入脚本返回递增编号，开启 Page 可按需失败。
				const commands = [];
				let scripts = 0;
				const debug = Object.assign(new EventEmitter(), {
					commands,
					attached: false,
					isAttached: () => debug.attached,
					attach(version) {
						debug.attached = true;
						commands.push(["attach", version]);
					},
					detach() {
						debug.attached = false;
						commands.push(["detach"]);
					},
					async sendCommand(method, params) {
						commands.push([method, params]);
						const failure = enable?.(method);
						if (failure) throw failure;
						return method === "Page.addScriptToEvaluateOnNewDocument" ? { identifier: `s${++scripts}` } : {};
					},
				});
				this.webContents = Object.assign(contents, {
					debugger: debug,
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
						contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false });
						// 网址转成下载或没有返回网页（如 204）：网页不变，Electron 以 ERR_FAILED 拒绝且不发 did-fail-load。
						const item = attachment?.(url);
						if (item) {
							if (item !== "empty")
								options.webPreferences.session.emit("will-download", { preventDefault() {} }, item, contents);
							throw Object.assign(new Error("ERR_FAILED (-2)"), { errno: -2 });
						}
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

test("读网页用的分区就是右栏浏览器的持久分区：同时第一次取用共用一次创建，代理套好才交出；清除浏览数据先停下读网页的隐藏窗口，期间取用的等清除完成", async () => {
	const mock = browserFixture();
	// 套代理与清空存储都等放行，观察取用方是否在等。
	const order = [];
	const proxied = Promise.withResolvers();
	const cleared = Promise.withResolvers();
	const create = mock.electron.session.fromPartition;
	mock.electron.session.fromPartition = (...args) => {
		const network = create(...args);
		const { setProxy, clearStorageData } = network;
		network.setProxy = async (config) => {
			await proxied.promise;
			return setProxy(config);
		};
		network.clearStorageData = async () => {
			network.clearing = true;
			order.push("清空存储");
			await cleared.promise;
			return clearStorageData();
		};
		return network;
	};
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: () => true,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: () => {},
		proxy: () => ({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:7890" }),
		electron: async () => mock.electron,
		store: { read: async () => undefined, writeSync: () => {} },
		beforeClear: () => order.push("停下读网页"),
	});
	const handed = [];
	const first = host.browserSession().then((network) => handed.push(network));
	const second = host.browserSession().then((network) => handed.push(network));
	await until(() => mock.sessions.length === 1);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(handed, []);
	proxied.resolve();
	await Promise.all([first, second]);
	assert.equal(mock.sessions.length, 1);
	assert.equal(handed[0], handed[1]);
	assert.equal(handed[0].partition, "persist:flower-browser");
	assert.deepEqual(handed[0].proxies, [{ mode: "fixed_servers", proxyRules: "http://127.0.0.1:7890" }]);
	// 清除浏览数据期间取用的等清除完成，不会带着旧登录读网页。
	const clearing = host.clearBrowserData();
	await until(() => handed[0].clearing);
	let during;
	const waiting = host.browserSession().then((network) => {
		during = network;
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(during, undefined);
	cleared.resolve();
	await Promise.all([clearing, waiting]);
	assert.equal(during, handed[0]);
	assert.equal(handed[0].cleared, true);
	// 读网页的隐藏窗口同用这个分区，清空之前先停下。
	assert.deepEqual(order, ["停下读网页", "清空存储"]);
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

/**
 * 在假网页里运行注入的脚本：alert 是原生函数（绑定函数的源码显示为 native code），替换函数的回报记到 reports。
 * @param {object} [extra] 覆盖的全局，如所在网站、子框架的 top 或网页自己改写的 alert
 */
function pageScript(extra = {}) {
	const reports = [];
	const page = { location: { origin: "https://a.example" }, alert: ((message) => reports.push(message)).bind(null) };
	page.window = page;
	page.top = page;
	Object.assign(page, extra);
	vm.createContext(page);
	return { page, reports, run: (code) => vm.runInContext(code, page) };
}

/** 弹窗测试的宿主：浏览器显示在「甲」会话，Agent 拿到当前标签的网页。 */
async function dialogHost(enable) {
	const mock = browserFixture({ enable });
	const events = [];
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: () => true,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: (event) => events.push(event),
		electron: async () => mock.electron,
	});
	host.browserBounds("甲", { x: 400, y: 80, width: 260, height: 500 });
	return { host, events };
}

const injected = (debug) => debug.commands.filter(([method]) => method === "Page.addScriptToEvaluateOnNewDocument");
const report = (debug, message, type = "alert") =>
	debug.emit("message", {}, "Page.javascriptDialogOpening", { type, message, url: "https://a.example/list" });

test("网页弹窗：第一次打开网址时连接并注入替换脚本，对话框按下次答复作答、用一次后恢复取消，记到标签上推给界面；Agent 命令共用这条连接", async () => {
	let failing;
	const { host, events } = await dialogHost((method) => failing?.(method));
	// 空白标签没有网页进程，不连接。
	await host.browserTab("甲", "new");
	const blank = await host.agentPage("甲");
	assert.deepEqual(blank.contents.debugger.commands, []);
	await assert.rejects(host.browserDialog("甲", true), /暂时无法设定/);

	await host.browserNavigate("甲", "https://a.example/list");
	const record = await host.agentPage("甲");
	assert.equal(record, blank);
	const debug = record.contents.debugger;
	assert.deepEqual(
		debug.commands.map(([method]) => method),
		["attach", "Page.enable", "Page.addScriptToEvaluateOnNewDocument"],
	);
	assert.equal(debug.commands[2][1].runImmediately, true);
	const tab = pageScript();
	tab.run(debug.commands[2][1].source);
	// 默认：确认框取消、输入框返回 null、提示不阻塞，全部带标记回报。
	assert.equal(tab.run("confirm('确认删除？')"), false);
	assert.equal(tab.run("prompt('改名为', '旧名')"), null);
	assert.equal(tab.run("alert('已保存')"), undefined);
	for (const message of tab.reports.splice(0)) report(debug, message);
	assert.deepEqual(
		record.dialogs.map(({ type, message, accept }) => [type, message, accept]),
		[
			["confirm", "确认删除？", false],
			["prompt", "改名为", false],
			["alert", "已保存", false],
		],
	);
	// 连续弹框合并成一次推送。
	const pushed = events.length;
	await delay(60);
	assert.equal(events.length, pushed + 1);
	assert.equal(events.at(-1).dialog.message, "已保存");
	assert.equal(events.at(-1).preset, null);

	// 设定下次确定：先注册新脚本再删旧的，成功后才记为当前答复；用掉一次后恢复取消，宿主随即重新注入默认答复。
	await assert.rejects(host.browserDialog("甲", "yes"), /对话框答复无效/);
	await assert.rejects(host.browserDialog("甲", true, "长".repeat(1001)), /不超过 1000 字/);
	debug.commands.length = 0;
	await host.browserDialog("甲", true);
	assert.deepEqual(events.at(-1).preset, { id: record.preset.id, origin: "https://a.example", accept: true });
	assert.deepEqual(
		debug.commands.map(([method, params]) => [method, params.identifier]),
		[
			["Page.addScriptToEvaluateOnNewDocument", undefined],
			["Page.removeScriptToEvaluateOnNewDocument", "s1"],
		],
	);
	tab.run(debug.commands[0][1].source);
	assert.equal(tab.run("confirm('再确认')"), true);
	assert.equal(tab.run("confirm('第三次')"), false);
	debug.commands.length = 0;
	for (const message of tab.reports.splice(0)) report(debug, message);
	await until(() => record.preset === null);
	await delay(60);
	assert.equal(events.at(-1).dialog.message, "第三次");
	assert.equal(events.at(-1).preset, null);
	assert.deepEqual(
		record.dialogs.slice(-2).map(({ message, accept }) => [message, accept]),
		[
			["再确认", true],
			["第三次", false],
		],
	);
	assert.match(debug.commands[0][1].source, /const next = null;/);

	// 输入框：带文字时填文字，不带时用网页给的默认值。
	await host.agentDialog(record, true, "新名字", "https://a.example");
	tab.run(injected(debug).at(-1)[1].source);
	assert.equal(tab.run("prompt('改名为', '旧名')"), "新名字");
	await host.agentDialog(record, true, undefined, "https://a.example");
	tab.run(injected(debug).at(-1)[1].source);
	assert.equal(tab.run("prompt('改名为', '旧名')"), "旧名");
	for (const message of tab.reports.splice(0)) report(debug, message);
	assert.deepEqual(record.dialogs.at(-2), {
		at: record.dialogs.at(-2).at,
		type: "prompt",
		message: "改名为",
		accept: true,
		text: "新名字",
	});
	assert.equal(record.dialogs.at(-1).text, "旧名");
	// 等用掉答复后的重新注入完成。
	await delay(60);
	assert.equal(record.preset, null);

	// 没有替换的框架里的原生对话框记为已自动取消；格式不对的回报与其它类型忽略。
	const count = record.dialogs.length;
	report(debug, "框架里的确认", "confirm");
	report(debug, "⁣flower-dialog⁣{坏的");
	report(debug, "离开此页？", "beforeunload");
	assert.equal(record.dialogs.length, count + 1);
	assert.deepEqual(record.dialogs.at(-1), {
		at: record.dialogs.at(-1).at,
		type: "confirm",
		message: "框架里的确认",
		accept: false,
		auto: true,
	});
	// 跨源子框架与已自行改写 alert 的网页不替换。
	const source = injected(debug).at(-1)[1].source;
	const cross = pageScript({
		top: {
			get location() {
				throw new Error("跨源");
			},
		},
	});
	cross.run(source);
	assert.equal(cross.page.confirm, undefined);
	const own = () => {};
	const custom = pageScript({ alert: own });
	custom.run(source);
	assert.equal(custom.page.alert, own);

	// Agent 的命令走同一条连接：DOM、Accessibility 第一次用到时开启，开启失败下次重试；再次打开网址不重连。
	debug.commands.length = 0;
	await record.cdp.send("Accessibility.getFullAXTree");
	await record.cdp.send("Accessibility.getFullAXTree");
	failing = (method) => method === "DOM.enable" && new Error("Target closed");
	await assert.rejects(record.cdp.send("DOM.describeNode", { backendNodeId: 1 }), /Target closed/);
	failing = undefined;
	await record.cdp.send("DOM.describeNode", { backendNodeId: 1 });
	await host.browserNavigate("甲", "https://a.example/next");
	assert.deepEqual(
		debug.commands.map(([method]) => method),
		[
			"Accessibility.enable",
			"Accessibility.getFullAXTree",
			"Accessibility.getFullAXTree",
			"DOM.enable",
			"DOM.enable",
			"DOM.describeNode",
		],
	);

	// 连接断开后下次打开网址重连，注入当时的下次答复。
	await host.browserDialog("甲", true);
	debug.attached = false;
	debug.emit("detach", {}, "target closed");
	assert.equal(record.cdp, undefined);
	await assert.rejects(host.browserDialog("甲", false), /请刷新后重试/);
	debug.commands.length = 0;
	await host.browserNavigate("甲", "https://a.example/");
	assert.deepEqual(
		debug.commands.map(([method]) => method),
		["attach", "Page.enable", "Page.addScriptToEvaluateOnNewDocument"],
	);
	assert.match(debug.commands[2][1].source, /"accept":true/);

	// 连接没建好（开启 Page 失败）：断开，网页照常浏览，Agent 得不到连接。
	failing = (method) => method === "Page.enable" && new Error("Target closed");
	await host.browserTab("甲", "new");
	await host.browserNavigate("甲", "https://c.example/");
	const broken = await host.agentPage("甲");
	await until(() => broken.cdp === undefined);
	assert.deepEqual(broken.contents.debugger.commands.at(-1), ["detach"]);
	assert.equal(broken.contents.getURL(), "https://c.example/");
});

test("网页弹窗的下次答复：只在设定时的网站生效、跳到别的网站即清掉；同源框架共用、只用一次；晚到的回报不清掉新答复；设定失败不改答复，重置失败断开连接", async () => {
	let failing;
	const { host } = await dialogHost((method) => failing?.(method));
	await host.browserNavigate("甲", "https://a.example/list");
	const record = await host.agentPage("甲");
	const debug = record.contents.debugger;
	await host.browserDialog("甲", true, "甲站的文字");
	let source = injected(debug).at(-1)[1].source;

	// 预设跟着脚本进了别的网站的新文档：脚本核对网站，不写入也不作答，网页脚本读不到它。
	const other = pageScript({ location: { origin: "https://b.example" } });
	other.run(source);
	assert.equal(other.page[Symbol.for("flower.dialog")].preset, null);
	assert.doesNotMatch(JSON.stringify([...Object.values(other.page[Symbol.for("flower.dialog")])]), /甲站的文字/);
	assert.equal(other.run("prompt('请输入')"), null);
	assert.equal(other.run("confirm('确认？')"), false);
	// Agent 在 a.example 获批后网页跳到 b.example：不设定。
	await host.browserNavigate("甲", "https://b.example/");
	await assert.rejects(host.agentDialog(record, true, undefined, "https://a.example"), /网页已跳到别的网站/);
	await host.browserNavigate("甲", "https://a.example/list");
	await host.browserDialog("甲", true, "甲站的文字");

	// 同源子框架与顶层共用答复：一次答复只确定一次。
	source = injected(debug).at(-1)[1].source;
	const top = pageScript();
	const frame = pageScript({ top: top.page });
	top.run(source);
	frame.run(source);
	assert.equal(frame.run("confirm('子框架确认')"), true);
	assert.equal(top.run("confirm('顶层确认')"), false);
	// 同一文档里后来加载的子框架再次运行旧脚本，也不会把用掉的答复放回来。
	const late = pageScript({ top: top.page });
	late.run(source);
	assert.equal(late.run("confirm('后来的子框架')"), false);

	// 晚到的回报：网页用掉答复 A 时宿主已设了答复 B，A 的回报不清掉 B——无论 B 已注册完还是正在注册。
	const used = frame.reports[0];
	await host.browserDialog("甲", true);
	const second = record.preset;
	report(debug, used);
	await delay(10);
	assert.equal(record.preset, second);
	// 答复 A 已生效并被网页用掉，宿主正在注册 B 时 A 的回报到达：排在 B 之后处理，编号对不上，不清掉 B。
	await host.browserDialog("甲", true);
	const racing = pageScript();
	racing.run(injected(debug).at(-1)[1].source);
	racing.run("confirm('用掉 A')");
	const pending = host.browserDialog("甲", true, "正在注册");
	report(debug, racing.reports[0]);
	await pending;
	await delay(10);
	assert.equal(record.preset.text, "正在注册");
	assert.match(injected(debug).at(-1)[1].source, /正在注册/);
	// 编号相同的回报才清掉。
	const next = pageScript();
	next.run(injected(debug).at(-1)[1].source);
	next.run("confirm('用掉 B')");
	report(debug, next.reports[0]);
	await until(() => record.preset === null);

	// 设定失败：宿主的答复不变，之后重连也不会生效。
	failing = (method) => method === "Page.addScriptToEvaluateOnNewDocument" && new Error("Target closed");
	await assert.rejects(host.browserDialog("甲", true), /Target closed/);
	assert.equal(record.preset, null);
	failing = undefined;

	// 用掉后重置失败：断开连接，旧脚本随之失效，重连后注入默认答复。
	await host.browserDialog("甲", true);
	const third = pageScript();
	third.run(injected(debug).at(-1)[1].source);
	third.run("confirm('用掉 C')");
	failing = (method) => method === "Page.addScriptToEvaluateOnNewDocument" && new Error("Target closed");
	report(debug, third.reports[0]);
	await until(() => record.cdp === undefined);
	assert.equal(record.preset, null);
	assert.deepEqual(debug.commands.at(-1), ["detach"]);
	failing = undefined;
	await host.browserNavigate("甲", "https://a.example/again");
	assert.match(injected(debug).at(-1)[1].source, /const next = null;/);

	// 跳到别的网站时宿主清掉答复并重新注入默认答复。
	await host.browserDialog("甲", true);
	assert.notEqual(record.preset, null);
	await host.browserNavigate("甲", "https://b.example/");
	await until(() => record.preset === null);
	await delay(10);
	assert.match(injected(debug).at(-1)[1].source, /const next = null;/);
	// 同一网站内跳转保留答复。
	await host.browserDialog("甲", true);
	await host.browserNavigate("甲", "https://b.example/next");
	assert.notEqual(record.preset, null);
});

test("旧连接没建好时不断开已经接上的新连接", async () => {
	const { host } = await dialogHost();
	await host.browserNavigate("甲", "https://a.example/");
	const record = await host.agentPage("甲");
	const debug = record.contents.debugger;
	// 让第一条连接的 Page.enable 挂起，期间连接断开、刷新后接上新连接，旧命令随后失败。
	const send = debug.sendCommand;
	let fail;
	debug.sendCommand = (method, params) => {
		if (method === "Page.enable" && !fail)
			return new Promise((_resolve, reject) => {
				fail = () => reject(new Error("Target closed"));
			});
		return send(method, params);
	};
	debug.attached = false;
	debug.emit("detach", {}, "target closed");
	await host.browserNavigate("甲", "https://a.example/reload");
	const first = record.cdp;
	assert.ok(first);
	debug.sendCommand = send;
	debug.attached = false;
	debug.emit("detach", {}, "target closed");
	await host.browserNavigate("甲", "https://a.example/again");
	const second = record.cdp;
	assert.ok(second && second !== first);
	fail();
	await delay(10);
	assert.equal(record.cdp, second);
	assert.equal(debug.attached, true);
	await second.send("Accessibility.getFullAXTree");
});

/**
 * 假下载：记录暂停、继续与取消；取消立即结束，finish 模拟下完或失败。
 * @param {string} name 网页给出的文件名
 * @returns {object} DownloadItem 替身
 */
function downloadItem(name) {
	const item = Object.assign(new EventEmitter(), {
		calls: [],
		received: 0,
		getFilename: () => name,
		getURL: () => "https://a.example/file",
		getTotalBytes: () => 1000,
		getReceivedBytes: () => item.received,
		setSavePath(path) {
			item.savePath = path;
		},
		pause: () => item.calls.push("pause"),
		resume: () => item.calls.push("resume"),
		cancel() {
			item.calls.push("cancel");
			item.emit("done", {}, "cancelled");
		},
		finish(state = "completed") {
			item.received = 1000;
			item.emit("done", {}, state);
		},
	});
	return item;
}

/** 让分区发出 will-download，返回是否被拒（preventDefault）。 */
function download(network, contents, item) {
	let prevented = false;
	network.emit("will-download", { preventDefault: () => (prevented = true) }, item, contents);
	return prevented;
}

test("网页下载：存到会话的下载文件夹，重名加编号、文件名去掉非法字符；Agent 占用的标签上的下载先暂停、按写入审批，计划消息直接取消，运行结束后归用户；下载条可取消与打开所在文件夹；下载中的标签不休眠，退出时取消", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-download-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const workspace = join(root, "工作区");
	const folder = join(workspace, "下载");
	await mkdir(workspace);
	const mock = browserFixture();
	const revealed = [];
	mock.electron.shell = { showItemInFolder: (path) => revealed.push(path) };
	const events = [];
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: () => true,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: (event) => events.push(event),
		electron: async () => mock.electron,
		downloadFolder: (session) =>
			({
				甲: { directory: folder, label: "下载" },
				// 工作区已不在：只建「下载」这一层，建不出来时下载失败。
				乙: { directory: join(root, "已删除的工作区", "下载"), label: "下载" },
			})[session],
	});
	host.browserBounds("甲", { x: 400, y: 80, width: 260, height: 500 });
	await host.browserNavigate("甲", "https://a.example/list");
	const [view] = mock.views;
	const [network] = mock.sessions;
	const pushed = () => events.findLast(({ type }) => type === "download");

	// 用户的下载：当场建出「下载」并定好位置，不暂停；进度合并推送。
	const first = downloadItem("报价单.pdf");
	assert.equal(download(network, view.webContents, first), false);
	assert.equal(first.savePath, join(folder, "报价单.pdf"));
	assert.deepEqual(first.calls, []);
	const started = pushed();
	assert.deepEqual(
		[started.session, started.name, started.state, started.total, started.waiting],
		["甲", "报价单.pdf", "progressing", 1000, undefined],
	);
	first.received = 400;
	first.emit("updated", {}, "progressing");
	first.emit("updated", {}, "progressing");
	await delay(300);
	assert.equal(events.filter(({ type, received }) => type === "download" && received === 400).length, 1);
	// 进行中的同名下载占着位置，下完的文件已存在：都加编号。
	const second = downloadItem("报价单.pdf");
	download(network, view.webContents, second);
	assert.equal(second.savePath, join(folder, "报价单 (2).pdf"));
	await writeFile(first.savePath, "x");
	first.finish();
	assert.equal(pushed().state, "completed");
	const third = downloadItem("报价单.pdf");
	download(network, view.webContents, third);
	assert.equal(third.savePath, join(folder, "报价单 (3).pdf"));
	const odd = downloadItem("..\\..\\秘密:名单?.txt. ");
	download(network, view.webContents, odd);
	assert.equal(odd.savePath, join(folder, ".._.._秘密_名单_.txt"));
	const device = downloadItem("CON.txt");
	download(network, view.webContents, device);
	assert.equal(device.savePath, join(folder, "_CON.txt"));

	// 下载条：取消进行中的、打开下完的所在文件夹；进行中的不能打开，别的会话取不到。
	const idOf = (item) =>
		events.findLast(({ type, name }) => type === "download" && name === item.savePath.split(/[\\/]/).pop()).id;
	await host.browserDownload("甲", idOf(second), "cancel");
	assert.deepEqual(second.calls, ["cancel"]);
	assert.equal(pushed().state, "cancelled");
	await host.browserDownload("甲", idOf(first), "reveal");
	assert.deepEqual(revealed, [first.savePath]);
	await assert.rejects(host.browserDownload("甲", idOf(third), "reveal"), /下载操作无效/);
	await assert.rejects(host.browserDownload("乙", idOf(first), "cancel"), /已不在列表/);

	// Agent 占用的标签：下载先暂停（不接收数据）等写入审批，批准后继续，拒绝或只读时取消并记下原因。
	const asked = [];
	const answers = [];
	let running = true;
	const owner = {
		active: () => running,
		planned: false,
		readOnly: () => false,
		authorize: (path, signal) =>
			new Promise((resolve) => {
				asked.push(path);
				answers.push(resolve);
				signal.addEventListener("abort", () => resolve({ decision: "deny" }));
			}),
	};
	const page = await host.agentPage("甲", owner);
	const allowed = downloadItem("报表.xlsx");
	download(network, view.webContents, allowed);
	assert.deepEqual(allowed.calls, ["pause"]);
	assert.equal(pushed().waiting, true);
	assert.deepEqual(asked, [join(folder, "报表.xlsx")]);
	answers.shift()({ decision: "allow" });
	await page.downloads.at(-1).decided;
	await delay(0);
	assert.deepEqual(allowed.calls, ["pause", "resume"]);
	assert.equal(pushed().waiting, false);
	for (const [decision, reason] of [
		["deny", "denied"],
		["read", "read"],
	]) {
		const item = downloadItem(`${decision}.zip`);
		download(network, view.webContents, item);
		answers.shift()({ decision });
		await page.downloads.at(-1).done;
		assert.deepEqual(item.calls, ["pause", "cancel"]);
		assert.deepEqual([page.downloads.at(-1).state, page.downloads.at(-1).reason], ["cancelled", reason]);
	}
	// 等审批期间用户在下载条上取消：审批随之撤回，只取消一次，不记成未经批准。
	const waiting = downloadItem("等待.zip");
	download(network, view.webContents, waiting);
	await host.browserDownload("甲", pushed().id, "cancel");
	await delay(0);
	assert.deepEqual(waiting.calls, ["pause", "cancel"]);
	assert.deepEqual([page.downloads.at(-1).state, page.downloads.at(-1).reason], ["cancelled", undefined]);
	answers.length = 0;

	// 占用的标签打开的新标签同样归这次运行。
	view.webContents.popup({ url: "https://a.example/popup" });
	await until(() => mock.views[1]?.webContents.getURL());
	const popup = mock.views[1];
	const inherited = downloadItem("新标签.pdf");
	download(network, popup.webContents, inherited);
	assert.deepEqual(inherited.calls, ["pause"]);
	answers.shift()({ decision: "allow" });
	// 计划消息：新标签上的下载直接取消，不审批。
	let planning = true;
	const plan = await host.agentPage("甲", {
		active: () => planning,
		planned: true,
		readOnly: () => false,
		authorize: () => assert.fail("计划消息不审批"),
	});
	assert.equal(plan.view, popup);
	assert.equal(download(network, popup.webContents, downloadItem("计划.pdf")), true);
	assert.deepEqual([plan.downloads.at(-1).state, plan.downloads.at(-1).reason], ["cancelled", "planned"]);
	// 运行停止后：只有这次运行占用的标签归用户，之后的下载不审批。
	planning = false;
	const later = downloadItem("之后.pdf");
	download(network, popup.webContents, later);
	assert.deepEqual(later.calls, []);
	const still = downloadItem("仍占用.pdf");
	download(network, view.webContents, still);
	assert.deepEqual(still.calls, ["pause"]);
	answers.shift()({ decision: "allow" });
	running = false;
	const released = downloadItem("释放后.pdf");
	download(network, view.webContents, released);
	assert.deepEqual(released.calls, []);

	// 不是标签发起的、没有下载位置的会话、建不出下载文件夹的，都不保存。
	assert.equal(download(network, {}, downloadItem("隐藏窗口.pdf")), true);
	await host.browserNavigate("乙", "https://b.example/");
	const other = mock.views.at(-1);
	assert.equal(download(network, other.webContents, downloadItem("乙.pdf")), true);
	assert.deepEqual([pushed().session, pushed().state, pushed().reason], ["乙", "interrupted", "folder"]);
	await host.browserNavigate("丙", "https://c.example/");
	assert.equal(download(network, mock.views.at(-1).webContents, downloadItem("丙.pdf")), true);

	// Agent 操作期间截住的文件选择框记在网页上。
	view.webContents.debugger.emit("message", {}, "Page.fileChooserOpened", { backendNodeId: 7, mode: "selectSingle" });
	assert.deepEqual(page.chooser, { backendNodeId: 7, mode: "selectSingle" });

	// 活网页满 8 个时：甲的 t1 有进行中的下载、t2 正在显示，都不休眠，改为休眠乙。
	for (const name of ["丁", "戊", "己", "庚"]) await host.browserNavigate(name, `https://${name}.example/`);
	assert.equal(mock.views.length, browserLiveLimit);
	await host.browserNavigate("辛", "https://xin.example/");
	assert.equal(view.webContents.closed, undefined);
	assert.equal(popup.webContents.closed, undefined);
	assert.equal(other.webContents.closed, true);

	// 退出：取消进行中的下载。
	host.close();
	assert.ok(third.calls.includes("cancel"));
	assert.ok(released.calls.includes("cancel"));
	assert.equal(allowed.calls.at(-1), "cancel");
});

test("打开的网址转成下载：不报加载失败，空白标签不记附件地址（休眠、重启后不再下载）；没有返回网页也没有下载时如实报错；只读会话不建下载文件夹", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-attachment-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const folder = join(root, "下载");
	const items = [];
	const mock = browserFixture({
		attachment(url) {
			if (url.endsWith("/empty")) return "empty";
			if (!url.endsWith(".pdf")) return undefined;
			items.push(downloadItem(decodeURIComponent(url.split("/").at(-1))));
			return items.at(-1);
		},
	});
	const events = [];
	const saved = [];
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: () => true,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: (event) => events.push(event),
		electron: async () => mock.electron,
		store: { read: async () => undefined, writeSync: (value) => saved.push(value) },
		downloadFolder: () => ({ directory: folder, label: "下载" }),
	});
	host.browserBounds("甲", { x: 400, y: 80, width: 260, height: 500 });
	const last = () => events.findLast((event) => event.session === "甲" && event.type === "state");

	// 只读会话：Agent 在空白标签打开附件网址，直接取消，不建下载文件夹，也不报加载失败。
	const readOnly = { active: () => true, planned: false, readOnly: () => true, authorize: () => assert.fail("不审批") };
	const page = await host.agentPage("甲", readOnly);
	await host.agentLoad(page, "https://a.example/只读.pdf");
	assert.deepEqual([page.downloads.at(-1).state, page.downloads.at(-1).reason], ["cancelled", "read"]);
	assert.equal(existsSync(folder), false);
	assert.deepEqual([last().url, last().error], ["", ""]);
	// 写入被拒（如工作区的拒绝规则）：为它新建的「下载」文件夹是空的，删掉。
	const denied = {
		active: () => true,
		planned: false,
		readOnly: () => false,
		authorize: async () => ({ decision: "deny", reason: "企业策略拒绝：不许下载" }),
	};
	await host.agentLoad(await host.agentPage("甲", denied), "https://a.example/拒绝.pdf");
	await page.downloads.at(-1).done;
	assert.equal(page.downloads.at(-1).reason, "denied");
	assert.equal(page.downloads.at(-1).denial, "企业策略拒绝：不许下载", "企业理由记在下载上");
	await until(() => !existsSync(folder));
	readOnly.active = denied.active = () => false;
	// 运行停止后用户在空白标签打开附件：存好，地址栏与标签都不记附件地址。
	await host.browserNavigate("甲", "https://a.example/报价单.pdf");
	assert.equal(items.at(-1).savePath, join(folder, "报价单.pdf"));
	assert.deepEqual([last().url, last().error, last().tabs[0].url], ["", "", ""]);
	// 已有网页时打开附件：网页不变，地址仍是原网页。
	await host.browserNavigate("甲", "https://a.example/list");
	await host.browserNavigate("甲", "https://a.example/合同.pdf");
	assert.deepEqual([last().url, last().error], ["https://a.example/list", ""]);
	// 没有返回网页也没有下载（如 204）：稍等确认后如实报错；等待期间又打开了别的网址时不记到新网页上。
	await host.browserNavigate("甲", "https://a.example/empty");
	assert.equal(last().error, "网页未能加载，请检查网址和连接。");
	const stale = host.browserNavigate("甲", "https://a.example/empty");
	await delay(100);
	await host.browserNavigate("甲", "https://a.example/list");
	await stale;
	assert.deepEqual([last().url, last().error], ["https://a.example/list", ""]);
	// 网页的新窗口打开附件：新标签保持空白，保存的标签记录里没有附件地址。
	mock.views[0].webContents.popup({ url: "https://a.example/新窗口.pdf" });
	await until(() => items.length === 4);
	await delay(10);
	assert.equal(last().tabs[1].url, "");
	host.close();
	assert.doesNotMatch(JSON.stringify(saved.at(-1)), /\.pdf/);
	assert.equal(saved.at(-1).sessions.甲.tabs.length, 1);
});

test("Agent 关闭当前标签后切到的相邻标签同样归这次运行", async () => {
	const mock = browserFixture();
	const host = createNativePanelHost({
		window: () => mock.parent,
		current: () => true,
		associate: async () => assert.fail("网页无需读取工作区"),
		send: () => {},
		electron: async () => mock.electron,
	});
	host.browserBounds("甲", { x: 400, y: 80, width: 260, height: 500 });
	await host.browserNavigate("甲", "https://a.example/one");
	await host.browserTab("甲", "new");
	const owner = { active: () => true, planned: true, readOnly: () => false, authorize: () => assert.fail("不审批") };
	const next = await host.agentTab("甲", "close", "t2", undefined, owner);
	assert.equal(next.tab.owner, owner);
	// 已停止的运行迟到时不登记，不盖掉进行中的运行。
	const stale = { ...owner, active: () => false };
	assert.equal((await host.agentPage("甲", stale)).tab.owner, owner);
	await host.agentTab("甲", "new", undefined, undefined, stale);
	assert.equal((await host.agentTabs("甲")).length, 2);
	assert.equal(next.tab.owner, owner);
	host.close();
});
