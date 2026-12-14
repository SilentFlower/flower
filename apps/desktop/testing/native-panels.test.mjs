import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { browserPageLimit, createNativePanelHost } from "../workbench/native-panels.mjs";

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

function browserFixture() {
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
	// 只有一个标签页：新窗口的网页地址改在当前网页打开，其他地址拒绝。
	assert.deepEqual(view.webContents.popup({ url: "file:///C:/Windows/win.ini" }), { action: "deny" });
	assert.deepEqual(view.webContents.popup({ url: "http://127.0.0.1:9001/three" }), { action: "deny" });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(view.webContents.getURL(), "http://127.0.0.1:9001/three");
	host.browserAction("", "back");
	assert.equal(events.at(-1).canGoBack, true);
	host.browserAction("", "back");
	assert.match(events.at(-1).url, /one$/);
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
	await assert.rejects(host.browserNavigate("", "https://example.test"), /工作区已切换/);
	await host.browserNavigate(current, "https://example.test");
	// 关窗不清空登录，新网页沿用同一个持久分区。
	assert.equal(session.cleared, undefined);
	assert.equal(mock.sessions.length, 1);
	assert.equal(mock.views[0].options.webPreferences.session, session);
	host.close();
});

test("每个会话一个网页：切换会话只切换显示，后台网页保持尺寸；超出上限关闭最久没用的；删除会话与清除数据", async () => {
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
	await host.agentLoad(page, "http://127.0.0.1:9001/c");
	assert.equal(first.webContents.getURL(), "http://127.0.0.1:9001/c");
	host.agentBusy(page, false);
	host.agentBusy(page, true);
	assert.equal(events.filter((event) => event.type === "reveal").length, 1);
	// 甲有进行中的操作、乙正在显示，都不关：新建第 5 个网页时关闭其余最久没用的丙。
	await host.agentPage("丙");
	await host.agentPage("丁");
	assert.equal(mock.views.length, browserPageLimit);
	const [, second, third] = mock.views;
	await host.agentPage("戊");
	assert.equal(third.webContents.closed, true);
	assert.equal(second.webContents.closed, undefined);
	assert.equal(first.webContents.closed, undefined);
	assert.match(events.find((event) => event.session === "丙" && event.error)?.error, /最多保留 4 个网页/);
	host.agentBusy(page, false);
	host.closeSession("甲");
	assert.equal(first.webContents.closed, true);
	await host.clearBrowserData();
	assert.equal(mock.sessions[0].cleared, true);
	assert.equal(mock.views.length, 0);
	// 清除后界面上各会话的网页回到空白，不再显示旧地址。
	assert.deepEqual(
		events.slice(-3).map(({ session, url, error }) => [session, url, error]),
		[
			["乙", "", ""],
			["丁", "", ""],
			["戊", "", ""],
		],
	);
	assert.equal(mock.sessions.length, 1);
	assert.throws(() => host.agentPage(""), /只有会话/);
	host.close();
});
