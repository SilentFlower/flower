import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	createRepeats,
	errorFields,
	hideFiles,
	openRunRecord,
	watchContents,
	watchErrors,
	watchStalls,
} from "../workbench/app-events.mjs";
import { createRunLog } from "../workbench/run-log.mjs";
import { launchDesktop } from "./desktop-harness.mjs";

async function temporary(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-app-events-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

/** 等到条件成立，最多 5 秒。 */
async function until(check, what) {
	for (let wait = 0; wait < 250; wait++) {
		const value = await check();
		if (value) return value;
		await delay(20);
	}
	throw new Error(`等不到：${what}`);
}

test("报错说明里不留文件路径与文件名，扩展名、错误码与出错位置留着；网址不当成路径", () => {
	assert.equal(
		hideFiles("ENOENT: no such file or directory, open 'D:\\客户 资料\\报价.xlsx'"),
		"ENOENT: no such file or directory, open '[path]'",
	);
	assert.equal(hideFiles("读不了 \\\\wsl.localhost\\Ubuntu\\home\\a\\合同.docx，请重试"), "读不了 [path]，请重试");
	assert.equal(hideFiles("打不开 /Users/someone/某客户/a b.txt。"), "打不开 [path]。");
	assert.equal(hideFiles("系统无法打开「某客户报价.xlsx」"), "系统无法打开「*.xlsx」");
	assert.equal(hideFiles("扩展「biz」没有页面调用「sign-in」"), "扩展「biz」没有页面调用「sign-in」");
	assert.equal(
		hideFiles("请求 https://api.example.com/home/v1 失败，读/写都不行"),
		"请求 https://api.example.com/home/v1 失败，读/写都不行",
	);
	const error = Object.assign(new Error("坏了"), { code: "EBUSY" });
	error.stack =
		"Error: 坏了\n    at run (file:///D:/秘密/app.asar/workbench/main.mjs:120:7)\n    at next (node:internal/x:1:1)";
	assert.deepEqual(errorFields(error), { message: "坏了", code: "EBUSY", where: "main.mjs:120" });
	assert.deepEqual(errorFields("只有文字"), { message: "只有文字" });
});

test("同一条反复出现只写第一条，过后补一条次数；不同的各写各的；退出前把没写的次数写掉", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const lines = [];
	const repeats = createRepeats((entry) => lines.push(entry));
	const failed = (durationMs) => repeats.log({ category: "call-failed", action: "read", durationMs });
	for (const ms of [1, 2, 3]) failed(ms);
	repeats.log({ category: "call-failed", action: "save" });
	assert.deepEqual(
		lines.map(({ action }) => action),
		["read", "save"],
	);
	t.mock.timers.tick(60_000);
	assert.deepEqual(lines.slice(2), [{ category: "call-failed", action: "read", durationMs: 1, count: 2 }]);
	failed(4);
	failed(5);
	repeats.close();
	assert.deepEqual(
		lines.slice(3).map(({ count }) => count),
		[undefined, 1],
	);
	for (let index = 0; index < 500; index++) repeats.log({ category: "page-error", message: `第 ${index} 种` });
	assert.equal(lines.length, 5 + 200);
});

test("主进程没接住的报错：崩溃前马上写完，没处理的 Promise 照常写；停止后不再听", () => {
	const target = new EventEmitter();
	const [log, last] = [[], []];
	const stop = watchErrors(target, { log: (entry) => log.push(entry), last: (entry) => last.push(entry) });
	target.emit("uncaughtExceptionMonitor", new Error("崩了"), "uncaughtException");
	target.emit("unhandledRejection", new Error("没人管"));
	assert.deepEqual([last[0].category, last[0].kind, last[0].message], ["main-error", "uncaughtException", "崩了"]);
	assert.match(last[0].where, /^app-events\.test\.mjs:\d+$/);
	assert.deepEqual([log[0].kind, log[0].message], ["unhandledRejection", "没人管"]);
	stop();
	assert.deepEqual(
		[target.listenerCount("uncaughtExceptionMonitor"), target.listenerCount("unhandledRejection")],
		[0, 0],
	);
});

test("退出前那一条连同排队的一起写完，顺序不乱、不重复", async (t) => {
	const root = await temporary(t);
	const log = createRunLog({ directory: join(root, "logs") });
	log.write({ category: "a" });
	log.write({ category: "b" });
	log.last({ category: "app-exit" });
	await log.flush();
	const text = await readFile(join(root, "logs", "flower-desktop.log"), "utf8");
	assert.deepEqual(
		text
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).c),
		["a", "b", "app-exit"],
	);
});

test("上次怎么退出的：头一回、正常、没来得及写；换了版本写明从哪版来；记录坏了按没有正常退出", async (t) => {
	const path = join(await temporary(t), "local-workbench", "last-run.json");
	const first = openRunRecord(path, "1.0.0");
	assert.deepEqual(first.fields, { previous: "first" });
	first.close();
	assert.deepEqual(openRunRecord(path, "1.0.1").fields, { previous: "clean", from: "1.0.0" });
	assert.deepEqual(openRunRecord(path, "1.0.1").fields, { previous: "unclean" });
	await writeFile(path, "null");
	assert.deepEqual(openRunRecord(path, "1.0.1").fields, { previous: "first" });
});

test("主进程卡住 5 秒以上才记；睡眠醒来那一下不记", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	let time = 0;
	const lines = [];
	const stalls = watchStalls(
		(entry) => lines.push(entry),
		() => time,
	);
	/** 过了 ms 毫秒才轮到下一次计时。 */
	const pass = (ms) => {
		time += ms;
		t.mock.timers.tick(2000);
	};
	pass(2000);
	pass(4000);
	pass(9000);
	pass(2000);
	pass(2000);
	assert.deepEqual(lines, [{ category: "main-stalled", durationMs: 7000 }]);
	pass(3_600_000);
	stalls.resumed();
	pass(2000);
	pass(2000);
	assert.equal(lines.length, 1);
	stalls.stop();
});

/** 一个窗口的替身，requests 为它所在分区的网络监听。 */
function contents(app, kind) {
	const requests = {};
	const listen = (name) => (run) => {
		requests[name] = run;
	};
	const page = Object.assign(new EventEmitter(), {
		kind,
		session: {
			webRequest: {
				onSendHeaders: listen("sent"),
				onCompleted: listen("completed"),
				onErrorOccurred: listen("failed"),
			},
		},
	});
	app.emit("web-contents-created", {}, page);
	return {
		page,
		requests,
		navigate: (url) => page.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false }),
	};
}

test("弹窗空白：15 秒没内容时写明卡在哪、还在等哪些网站；等到了或关掉了补一条；网址路径不记", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const app = new EventEmitter();
	const lines = [];
	let time = 0;
	watchContents(app, {
		log: (entry) => lines.push(entry),
		describe: ({ kind }) => kind,
		leaving: () => false,
		now: () => time,
	});
	const pass = (ms) => {
		time += ms;
		t.mock.timers.tick(ms);
	};
	const login = contents(app, "popup");
	login.navigate("https://login.example.com/oauth?secret=1");
	login.page.emit("did-navigate");
	for (const id of [1, 2, 3]) login.requests.sent({ id, url: "https://cdn.example.net/a.js" });
	login.requests.sent({ id: 4, url: "http://127.0.0.1:8441/check" });
	login.requests.completed({ id: 1 });
	login.requests.failed({ id: 4, url: "http://127.0.0.1:8441/check", error: "net::ERR_CONNECTION_REFUSED" });
	login.requests.failed({ id: 5, url: "https://bad.example.net/b.js?x=1", error: "net::ERR_NAME_NOT_RESOLVED" });
	pass(15_000);
	pass(5000);
	login.page.emit("destroyed");
	const window = "popup";
	const host = "login.example.com";
	assert.deepEqual(lines.splice(0), [
		{ category: "page-request-failed", window, host: "bad.example.net", message: "net::ERR_NAME_NOT_RESOLVED" },
		{ category: "page-slow", window, host, outcome: "opened", message: "还在等 cdn.example.net×2", durationMs: 15_000 },
		{ category: "page-closed", window, host, outcome: "opened", message: "还在等 cdn.example.net×2", durationMs: 20_000 },
	]);

	// 没在等任何网站却没有内容：不是网络的事。
	const stuck = contents(app, "popup");
	stuck.navigate("https://login.example.com/");
	pass(15_000);
	assert.deepEqual(lines.splice(0), [
		{ category: "page-slow", window, host, outcome: "not-opened", durationMs: 15_000 },
	]);
	pass(1000);
	stuck.page.emit("dom-ready");
	stuck.page.emit("destroyed");
	assert.deepEqual(lines.splice(0), [{ category: "page-loaded", window, host, durationMs: 16_000 }]);
});

test("用户看的网页只记成没成功，不记是哪个网站；主窗口记页面自己的报错；退出时页面结束不记", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const app = new EventEmitter();
	const lines = [];
	let leaving = false;
	watchContents(app, {
		log: (entry) => lines.push(entry),
		describe: ({ kind }) => kind,
		leaving: () => leaving,
		now: () => 0,
	});
	const web = contents(app, "web");
	web.navigate("https://private.example.com/medical");
	web.page.emit("dom-ready");
	web.navigate("https://private.example.com/medical");
	web.page.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://private.example.com/medical", true);
	web.page.emit("console-message", { level: "error", message: "别人网站的报错", sourceId: "", lineNumber: 1 });
	assert.deepEqual(lines.splice(0), [
		{ category: "page-failed", window: "web", durationMs: 0, code: -105, message: "ERR_NAME_NOT_RESOLVED" },
	]);

	const main = contents(app, "main");
	main.navigate("file:///C:/app/index.html");
	main.page.emit("dom-ready");
	main.page.emit("console-message", { level: "warning", message: "提醒", sourceId: "", lineNumber: 1 });
	const sourceId = "file:///C:/%E7%A7%98%E5%AF%86/renderer.js?v=1";
	main.page.emit("console-message", { level: "error", message: "Uncaught TypeError: x", sourceId, lineNumber: 88 });
	main.page.emit("console-message", {
		level: "error",
		message: "Failed to load",
		sourceId: "file:///C:/客户照片.png",
		lineNumber: 0,
	});
	main.page.emit("render-process-gone", {}, { reason: "crashed", exitCode: 5 });
	leaving = true;
	main.page.emit("render-process-gone", {}, { reason: "killed", exitCode: 1 });
	assert.deepEqual(lines, [
		{ category: "page-loaded", window: "main", durationMs: 0 },
		{ category: "page-error", window: "main", message: "Uncaught TypeError: x", where: "renderer.js:88" },
		{ category: "page-error", window: "main", message: "Failed to load" },
		{ category: "renderer-gone", window: "main", reason: "crashed", exitCode: 5 },
	]);
});

test("走主进程：启动、硬件、就绪、操作失败、睡眠与退出都在日志里，下次启动写明上次怎么退出", {
	timeout: 60000,
}, async (t) => {
	const root = await temporary(t);
	const desktop = await launchDesktop(root, { computer: async () => [] });
	t.after(() => desktop.close());
	const path = join(root, "profile", "logs", "flower-desktop.log");
	const read = async () =>
		(await readFile(path, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const line = (category, at = 0) =>
		until(async () => (await read().catch(() => [])).filter(({ c }) => c === category)[at], category);
	await desktop.state((state) => state.ready);
	desktop.sendSync("flower:frame", "painted");

	const start = await line("app-start");
	assert.deepEqual([start.graphics, start.previous, start.from], ["on", "first", undefined]);
	assert.ok(start.system);
	const { memoryMb, displays, gpu } = await line("hardware");
	assert.ok(memoryMb > 0);
	assert.deepEqual([displays, gpu], ["1920x1080@1.5", "8086:9a49*"]);
	assert.equal((await line("first-frame")).graphics, "enabled");
	for (const category of ["window-created", "workbench-ready"])
		assert.ok((await line(category)).durationMs > 0, category);

	for (let count = 0; count < 3; count++) await assert.rejects(desktop.api.saveGraphics("关"), /无效/);
	const failed = await line("call-failed");
	assert.deepEqual([failed.action, failed.message], ["save-graphics", "无效的显卡加速设置。"]);
	assert.match(failed.where, /^main\.mjs:\d+$/);

	await desktop.restart();
	await desktop.state((state) => state.ready);
	const again = await line("app-start", 1);
	assert.equal(again.previous, "clean");
	const lines = await read();
	const exit = lines.findIndex(({ c }) => c === "app-exit");
	assert.equal(lines[exit].reason, "quit");
	assert.equal(lines[exit + 1].c, "app-start", "记完退出就不再写");
	// 三次一样的失败合并成两条，退出前补上次数。
	assert.deepEqual(
		lines.filter(({ c }) => c === "call-failed").map(({ count }) => count),
		[undefined, 2],
	);
	assert.equal(
		lines.some(({ c }) => c === "audit-flags-failed"),
		false,
	);
});
