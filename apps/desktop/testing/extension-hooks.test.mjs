import assert from "node:assert/strict";
import test from "node:test";
import { createHooks } from "../workbench/extension-hooks.mjs";

/** 让 setImmediate 里的派发跑完。@returns {Promise<void>} */
const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

test("裁决：按登记顺序问，任一拒绝即拒绝且不再问后面的；否则任一询问即强制确认；认不出的返回按放行并记日志；取消后撤下", async () => {
	const logs = [];
	const hooks = createHooks({ log: (entry) => logs.push(entry) });
	assert.deepEqual(await hooks.decide("tool.call", {}), { decision: "allow" }, "没有登记直接放行");
	assert.equal(hooks.has("tool.call"), false);
	const asked = [];
	const seen = [];
	hooks.intercept("a", "tool.call", (ctx, signal) => {
		asked.push("a");
		seen.push([Object.isFrozen(ctx), Object.isFrozen(ctx.request), signal instanceof AbortSignal]);
		return ctx.request.command === "导出" ? { ask: "  导出客户名单要主管确认 " } : "allow";
	});
	const dispose = hooks.intercept("b", "tool.call", (ctx) => {
		asked.push("b");
		return ctx.request.command === "删库" ? { deny: "" } : ctx.request.command === "奇怪" ? 42 : undefined;
	});
	hooks.intercept("c", "tool.call", (ctx) => {
		asked.push("c");
		return ctx.request.command === "删库" ? { ask: "不该问到" } : "allow";
	});
	assert.equal(hooks.has("tool.call"), true);
	const ctx = { request: { command: "导出" } };
	assert.deepEqual(await hooks.decide("tool.call", ctx), {
		decision: "ask",
		reason: "导出客户名单要主管确认",
		by: "a",
	});
	assert.deepEqual(asked.splice(0), ["a", "b", "c"]);
	assert.deepEqual(seen[0], [true, true, true]);
	assert.equal(Object.isFrozen(ctx), false, "交给扩展的是副本");
	assert.deepEqual(await hooks.decide("tool.call", { request: { command: "删库" } }), {
		decision: "deny",
		reason: "未说明理由",
		by: "b",
	});
	assert.deepEqual(asked.splice(0), ["a", "b"], "拒绝后不再问后面的");
	assert.deepEqual(await hooks.decide("tool.call", { request: { command: "奇怪" } }), { decision: "allow" });
	assert.deepEqual(logs.at(-1), { category: "hook-invalid", extension: "b", kind: "tool.call" });
	dispose();
	asked.length = 0;
	await hooks.decide("tool.call", { request: { command: "删库" } });
	assert.deepEqual(asked, ["a", "c"], "撤下后不再问");
	assert.throws(() => hooks.intercept("a", "login.gate", () => {}), /不认识的裁决点 login.gate/);
	assert.throws(() => hooks.intercept("a", "tool.call", 1), /裁决要是函数/);
});

test("裁决超时或出错：按策略 open 放行、closed 拒绝（缺省放行），都记日志；超时时信号中止，迟到结果不算", async () => {
	const logs = [];
	let aborted = false;
	const slow = (_ctx, signal) =>
		new Promise((resolve) => {
			signal.addEventListener("abort", () => {
				aborted = true;
			});
			setTimeout(() => resolve({ deny: "迟到" }), 200);
		});
	const open = createHooks({ log: (entry) => logs.push(entry), limit: 20 });
	open.intercept("slow", "model.request", slow);
	assert.deepEqual(await open.decide("model.request", {}), { decision: "allow" });
	assert.equal(aborted, true);
	assert.equal(logs.at(-1).category, "hook-failed");
	assert.equal(logs.at(-1).outcome, "allow");
	const closed = createHooks({ log: (entry) => logs.push(entry), policy: { "tool.call": "closed" }, limit: 20 });
	closed.intercept("broken", "tool.call", () => {
		throw new Error("内部错误");
	});
	assert.deepEqual(await closed.decide("tool.call", {}), {
		decision: "deny",
		reason: "企业策略检查未完成",
		by: "broken",
	});
	assert.deepEqual(
		[logs.at(-1).extension, logs.at(-1).kind, logs.at(-1).outcome, logs.at(-1).message],
		["broken", "tool.call", "deny", "内部错误"],
	);
	const controller = new AbortController();
	controller.abort();
	assert.equal((await closed.decide("tool.call", {}, controller.signal)).decision, "deny", "调用方已取消");
});

test("事件：没人订阅时不派发；派发在下一轮事件循环里、不阻塞发出方，数据冻结；监听出错只记日志；订阅变化通知观察者", async () => {
	const logs = [];
	const hooks = createHooks({ log: (entry) => logs.push(entry) });
	const changes = [];
	hooks.watch(() => changes.push(hooks.wants("file.read")));
	assert.equal(hooks.wants("file.read"), false);
	hooks.emit("file.read", { path: "a" });
	const heard = [];
	const stop = hooks.on("x", "file.read", (payload) => heard.push(payload));
	hooks.on("y", "file.read", async () => {
		throw new Error("上报失败");
	});
	hooks.on("z", "file.read", () => {
		throw new Error("同步出错");
	});
	const payload = { path: "报表.xlsx", nested: { size: 3 } };
	hooks.emit("file.read", payload);
	assert.deepEqual(heard, [], "不在发出时同步调用");
	await settle();
	assert.deepEqual(heard, [{ path: "报表.xlsx", nested: { size: 3 } }]);
	assert.ok(Object.isFrozen(heard[0]) && Object.isFrozen(heard[0].nested) && !Object.isFrozen(payload));
	assert.deepEqual(logs.map(({ category, extension, message }) => [category, extension, message]).sort(), [
		["hook-listener-failed", "y", "上报失败"],
		["hook-listener-failed", "z", "同步出错"],
	]);
	stop();
	hooks.emit("file.read", payload);
	await settle();
	assert.equal(heard.length, 1);
	assert.deepEqual(changes, [true, true, true, true], "订阅与取消都通知");
	assert.throws(() => hooks.on("x", "file.deleted", () => {}), /不认识的事件 file.deleted/);
});

test("快照订阅：按登记顺序列出各扩展的队列，认不出的事件报错，取消后撤下并通知观察者", () => {
	const hooks = createHooks({ log() {} });
	let changes = 0;
	hooks.watch(() => changes++);
	const first = {};
	const second = {};
	const off = hooks.snapshot("a", ["file.written", "file.read", "file.read"], first);
	hooks.snapshot("b", ["file.written"], second);
	assert.deepEqual(
		hooks.spools("file.written").map(({ id, spool }) => [id, spool]),
		[
			["a", first],
			["b", second],
		],
	);
	assert.equal(hooks.spools("file.read").length, 1, "同一事件只登记一次");
	assert.deepEqual(hooks.spools("attachment.added"), []);
	assert.throws(() => hooks.snapshot("c", ["turn.started"], {}), /不能订阅快照的事件 turn.started/);
	assert.throws(() => hooks.snapshot("c", [], {}), /至少一种/);
	off();
	assert.deepEqual(hooks.spools("file.read"), []);
	assert.deepEqual(
		hooks.spools("file.written").map(({ id }) => id),
		["b"],
	);
	assert.equal(changes, 3);
});

test("员工：企业要求登录时事件按发出时的员工盖上 user，已带的原样保留（如启动时记下的后台命令）；没有登录要求时不带", async () => {
	let current = { id: "u1", name: "张三" };
	const hooks = createHooks({ log: () => {}, actor: () => current });
	const heard = [];
	hooks.on("x", "command.finished", (payload) => heard.push(payload));
	// 操作被接受时就盖：之后换了人，结算出的事件仍是发起的员工。
	const accepted = hooks.stamp({ command: "build" });
	current = { id: "u2", name: "李四" };
	hooks.emit("command.finished", accepted);
	hooks.emit("command.finished", { command: "test" });
	await settle();
	assert.deepEqual(
		heard.map(({ command, user }) => [command, user.id]),
		[
			["build", "u1"],
			["test", "u2"],
		],
	);
	// 没有员工（开源版、不要求登录）：不加 user。
	const open = createHooks({ log: () => {} });
	assert.deepEqual(open.stamp({ command: "build" }), { command: "build" });
});
