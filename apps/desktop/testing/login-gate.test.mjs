import assert from "node:assert/strict";
import test from "node:test";
import { createLoginGate, identityOf, openGate } from "../workbench/login-gate.mjs";

const minute = 60_000;
const user = { id: "u1", name: "张三" };

/**
 * 关卡与它的变化记录。
 * @param {object} [options] createLoginGate 的其余选项 @returns {{gate: object, views: object[], logs: object[]}} 关卡与记录
 */
function setup(options = {}) {
	const views = [];
	const logs = [];
	const gate = createLoginGate({ log: (entry) => logs.push(entry), onChange: (view) => views.push(view), ...options });
	return { gate, views, logs };
}

/** 让已排队的微任务与立即到期的计时跑完。@returns {Promise<void>} */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("身份校验：user.id、user.name 必填，头像只认 https 与 data:image，到期时间要在将来；返回冻结的副本、丢掉别的字段", () => {
	const identity = identityOf({ user: { ...user, extra: 1 }, token: "t", expiresAt: Date.now() + minute, other: 2 });
	assert.deepEqual(Object.keys(identity), ["user", "token", "expiresAt"]);
	assert.deepEqual(identity.user, user);
	assert.ok(Object.isFrozen(identity) && Object.isFrozen(identity.user));
	for (const [value, message] of [
		[undefined, /要有 user/],
		[{ user: { name: "x" } }, /user.id/],
		[{ user: { id: "a", name: " " } }, /user.name/],
		[{ user: { id: "a", name: "x".repeat(101) } }, /user.name/],
		[{ user: { ...user, avatar: "http://a/b.png" } }, /avatar/],
		[{ user, token: 1 }, /token/],
		[{ user, expiresAt: Date.now() - 1 }, /expiresAt/],
		[{ user, expiresAt: Number.NaN }, /expiresAt/],
	])
		assert.throws(() => identityOf(value), message);
	assert.equal(
		identityOf({ user: { ...user, avatar: "data:image/png;base64,AA" } }).user.avatar.slice(0, 10),
		"data:image",
	);
	assert.deepEqual([openGate.isOpen(), openGate.view(), openGate.current()], [true, { state: "open" }, undefined]);
});

test("登录关卡：静默登录拿到身份即开放，拿不到、出错或超时都回到关卡；交互登录完成只在未开放时生效，迟到的静默结果作废", async () => {
	{
		const { gate, views } = setup();
		assert.deepEqual(gate.view(), { state: "checking" });
		const seen = [];
		gate.provide({
			async signIn(options) {
				seen.push(options.silent, options.signal instanceof AbortSignal);
				return { user };
			},
		});
		await Promise.all([gate.start(), gate.start()]);
		assert.deepEqual(seen, [true, true], "同时调两次只登录一次");
		assert.deepEqual(views, [{ state: "open", user }]);
		assert.equal(gate.current().user.name, "张三");
		assert.equal(gate.complete({ user: { id: "u2", name: "李四" } }), false, "已开放时不换人");
		assert.equal(gate.current().user.id, "u1");
	}
	for (const signIn of [
		async () => undefined,
		async () => Promise.reject(new Error("网络断开")),
		() => ({ user: {} }),
	]) {
		const { gate, views, logs } = setup();
		gate.provide({ signIn });
		await gate.start();
		assert.deepEqual(views, [{ state: "locked" }]);
		assert.equal(gate.current(), undefined);
		const [{ category, ...entry }] = logs;
		if (category === "login") assert.deepEqual(entry, { outcome: "locked", reason: "silent" });
		else assert.equal(category, "login-silent-failed");
	}
	{
		const { gate, views } = setup({ limit: 20 });
		let aborted;
		gate.provide({
			signIn: ({ signal }) =>
				new Promise(() => {
					signal.addEventListener("abort", () => {
						aborted = true;
					});
				}),
		});
		// 限时的计时器不挡进程退出（unref），这里另挂一个让测试等到它。
		const hold = setTimeout(() => {}, 1000);
		await gate.start();
		clearTimeout(hold);
		assert.deepEqual([views, aborted], [[{ state: "locked" }], true], "超时按失败，信号中止");
	}
	{
		const { gate, logs } = setup();
		await gate.start();
		assert.deepEqual([gate.view(), logs[0].category], [{ state: "locked" }, "login-unavailable"], "扩展没登记登录方式");
	}
	{
		const { gate, views } = setup();
		let finish;
		gate.provide({ signIn: () => new Promise((resolve) => (finish = resolve)) });
		const started = gate.start();
		assert.equal(gate.complete({ user: { id: "u2", name: "李四" } }), true, "静默登录期间交互登录先完成");
		// signIn 在下一个微任务里才被调用。
		await settle();
		finish({ user });
		await started;
		assert.deepEqual(views, [{ state: "open", user: { id: "u2", name: "李四" } }], "迟到的静默结果作废");
	}
	{
		const { gate } = setup();
		assert.throws(() => gate.provide({}), /signIn/);
		assert.throws(() => gate.provide({ signIn() {}, refresh: 1 }), /refresh/);
		const dispose = gate.provide({ signIn() {} });
		assert.throws(() => gate.provide({ signIn() {} }), /已经登记/);
		dispose();
		gate.provide({ signIn() {} });
		assert.throws(() => gate.complete({ user: { id: "", name: "x" } }), /user.id/);
		assert.equal(gate.isOpen(), false);
	}
});

test("登录关卡：到期前 5 分钟刷新换身份；刷新失败 1 分钟后重试一次，仍失败等到期回到关卡；退出登录先锁住再请扩展清理；身份变化通知监听", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const { gate, views, logs } = setup();
	const refreshed = [];
	const signedOut = [];
	let next = "ok";
	gate.provide({
		signIn: async () => ({ user, token: "t0", expiresAt: Date.now() + 30 * minute }),
		async refresh(identity, signal) {
			refreshed.push([identity.token, signal instanceof AbortSignal, Date.now()]);
			if (next === "fail") throw new Error("刷新服务不可用");
			return { user, token: `t${refreshed.length}`, expiresAt: Date.now() + 30 * minute };
		},
		signOut: async (identity) => signedOut.push(identity.token),
	});
	const heard = [];
	const unsubscribe = gate.subscribe((identity) => heard.push(identity?.token));
	await gate.start();
	assert.equal(gate.current().token, "t0");

	t.mock.timers.tick(25 * minute - 1);
	await settle();
	assert.equal(refreshed.length, 0, "还没到刷新时间");
	t.mock.timers.tick(1);
	await settle();
	assert.deepEqual(refreshed, [["t0", true, 1_000_000 + 25 * minute]]);
	assert.equal(gate.current().token, "t1");

	next = "fail";
	t.mock.timers.tick(25 * minute);
	await settle();
	assert.equal(refreshed.length, 2);
	assert.equal(gate.isOpen(), true, "刷新失败先不锁");
	t.mock.timers.tick(minute);
	await settle();
	assert.equal(refreshed.length, 3, "1 分钟后重试一次");
	t.mock.timers.tick(3 * minute);
	await settle();
	assert.equal(refreshed.length, 3, "不再重试");
	assert.equal(gate.isOpen(), true);
	t.mock.timers.tick(minute);
	await settle();
	assert.deepEqual(gate.view(), { state: "locked" }, "到期回到关卡");
	assert.ok(logs.some(({ category }) => category === "login-expired"));
	assert.deepEqual(heard, ["t0", "t1", undefined]);

	assert.equal(gate.complete({ user, token: "t9" }), true);
	const out = gate.signOut();
	assert.deepEqual(gate.view(), { state: "locked" }, "退出登录先锁住");
	await out;
	assert.deepEqual(signedOut, ["t9"]);
	unsubscribe();
	gate.complete({ user, token: "t10" });
	assert.deepEqual(heard, ["t0", "t1", undefined, "t9", undefined], "取消后不再通知");
	assert.deepEqual(
		views.map(({ state }) => state),
		["open", "open", "locked", "open", "locked", "open"],
	);
	gate.close();
});

test("登录关卡：电脑睡过到期时刻醒来，刷新与到期同时到点，先等这一次刷新；续上了不锁，没续上才锁", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 3_000_000 });
	for (const renewed of [true, false]) {
		const { gate, views } = setup();
		const waiting = [];
		gate.provide({
			signIn: async () => ({ user, token: "old", expiresAt: Date.now() + 30 * minute }),
			refresh: () => {
				waiting.push(Promise.withResolvers());
				return waiting.at(-1).promise;
			},
		});
		await gate.start();
		// 睡了 8 小时：两个计时在同一刻触发。
		t.mock.timers.tick(8 * 60 * minute);
		await settle();
		assert.equal(waiting.length, 1, "共用一次刷新");
		assert.equal(gate.isOpen(), true, "等结果时不锁");
		if (renewed) waiting[0].resolve({ user, token: "new", expiresAt: Date.now() + 30 * minute });
		else waiting[0].reject(new Error("连不上"));
		await settle();
		assert.equal(gate.isOpen(), renewed);
		assert.equal(gate.current()?.token, renewed ? "new" : undefined);
		assert.deepEqual(
			views.map(({ state }) => state),
			renewed ? ["open", "open"] : ["open", "locked"],
		);
		gate.close();
	}
});

test("登录关卡：刷新时扩展返回 undefined 表示登录已经没有了，马上回到关卡；退出后迟到的结果作废", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 4_000_000 });
	const { gate, logs } = setup();
	let answer = Promise.withResolvers();
	gate.provide({
		signIn: async () => ({ user, token: "a", expiresAt: Date.now() + 30 * minute }),
		refresh: () => answer.promise,
	});
	await gate.start();
	t.mock.timers.tick(25 * minute);
	answer.resolve(undefined);
	await settle();
	assert.equal(gate.isOpen(), false, "不等到期");
	assert.ok(logs.some((entry) => entry.outcome === "locked" && entry.reason === "refresh"));

	// 刷新途中退出、另一位员工登录：上一位的刷新晚到也不影响，新员工的刷新另算一次。
	answer = Promise.withResolvers();
	gate.complete({ user, token: "b", expiresAt: Date.now() + 30 * minute });
	t.mock.timers.tick(25 * minute);
	await settle();
	await gate.signOut();
	const late = answer;
	answer = Promise.withResolvers();
	const other = { id: "other", name: "另一位" };
	gate.complete({ user: other, token: "c", expiresAt: Date.now() + 2 * minute });
	late.resolve({ user, token: "late", expiresAt: Date.now() + 30 * minute });
	await settle();
	assert.equal(gate.current().token, "c");
	t.mock.timers.tick(minute);
	answer.resolve({ user: other, token: "d", expiresAt: Date.now() + 30 * minute });
	await settle();
	assert.equal(gate.current().token, "d");
	gate.close();
});

test("登录关卡：新身份也快到期时两次刷新至少隔 1 分钟；超过计时上限的到期时间分段等", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5_000_000 });
	const { gate } = setup();
	let count = 0;
	gate.provide({
		signIn: async () => ({ user, expiresAt: Date.now() + 2 * minute }),
		async refresh() {
			count++;
			return { user, expiresAt: Date.now() + 2 * minute };
		},
	});
	await gate.start();
	await settle();
	assert.equal(count, 0, "到期不足 5 分钟也不立即刷新");
	t.mock.timers.tick(minute);
	await settle();
	assert.equal(count, 1);
	t.mock.timers.tick(minute - 1);
	await settle();
	assert.equal(count, 1);
	gate.close();

	const far = setup();
	far.gate.provide({ signIn: async () => ({ user, expiresAt: Date.now() + 40 * 24 * 60 * minute }) });
	await far.gate.start();
	t.mock.timers.tick(2 ** 31);
	await settle();
	assert.equal(far.gate.isOpen(), true, "过了 setTimeout 上限也不提前到期");
	far.gate.close();
});
