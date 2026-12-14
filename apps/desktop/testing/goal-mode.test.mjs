import assert from "node:assert/strict";
import test from "node:test";
import { createGoalDriver, goalLimit, goalNote, restoredGoal } from "../workbench/goal-mode.mjs";

/** 用内存会话与假提交搭起驱动；提交时按 Main 的做法取标记并登记。 */
function setup({ idle = () => true, submitError } = {}) {
	const owner = { id: "s1", planMode: true };
	const sessions = [owner];
	const submitted = [];
	const notices = [];
	let clock = 1000;
	let requests = 0;
	const driver = createGoalDriver({
		find: (id) => sessions.find((entry) => entry.id === id),
		list: () => sessions,
		persist: async () => {},
		async submit(_id, item) {
			if (submitError) throw new Error(submitError);
			return send(item.input, item.continued);
		},
		idle: (id) => idle(id),
		notify: (id, status, text) => notices.push({ id, status, text }),
		announce: () => {},
		now: () => clock,
	});
	/** 按 Main 的 submitRequest 提交一条消息：取标记、提交、登记。 */
	function send(input, continued = false) {
		const marker = driver.marker(owner, continued);
		const requestId = `r${++requests}`;
		marker?.commit?.(requestId);
		submitted.push({ input, requestId, marker });
		return { requestId };
	}
	/** 跑完一轮：开始、若干次工具调用、终态，返回驱动给出的提醒方式。 */
	function finish(requestId, { tools = 1, status = "succeeded", failure, ms = 60_000 } = {}) {
		driver.event({ type: "started", requestId, at: clock });
		for (let index = 0; index < tools; index++) driver.event({ type: "tool_started", requestId });
		clock += ms;
		return driver.event({ type: "terminal", requestId, status, ...(failure && { failure: { message: failure } }) });
	}
	return { owner, driver, submitted, notices, send, finish };
}

test("上限与读取：校验范围，不合法的目标按没有处理，进行中的目标重启后为已暂停", () => {
	assert.deepEqual(goalLimit({ rounds: 20 }), { rounds: 20 });
	assert.deepEqual(goalLimit({ rounds: 5, tokens: 200_000 }), { rounds: 5, tokens: 200_000 });
	for (const bad of [
		{ rounds: 0 },
		{ rounds: 201 },
		{ rounds: 2.5 },
		{ rounds: 3, tokens: 9999 },
		{ rounds: 3, x: 1 },
		null,
	])
		assert.throws(() => goalLimit(bad), /无效的目标上限/);
	assert.equal(restoredGoal({ objective: "x" }), undefined);
	const stored = {
		id: "g1",
		objective: "整理报价",
		status: "active",
		limit: { rounds: 20 },
		base: { rounds: 20 },
		rounds: 3,
		todos: [
			{ text: "读表", status: "done" },
			{ text: "坏项", status: "skip" },
		],
		requests: { r1: 100, r2: -5 },
		activeMs: 5000,
		createdAt: 1,
	};
	const restored = restoredGoal(stored);
	assert.equal(restored.status, "paused");
	assert.equal(restored.reason, "应用重启后已暂停");
	assert.deepEqual(restored.todos, [{ text: "读表", status: "done" }]);
	assert.deepEqual(restored.requests, { r1: 100, r2: 0 });
	assert.equal(restoredGoal({ ...stored, status: "complete", summary: "已完成" }).status, "complete");
});

test("开关与开始：与计划开关互斥，发出的第一条为第 1 轮并带进度说明", () => {
	const { owner, driver, send } = setup();
	driver.draft(owner, true);
	assert.deepEqual(owner.goalDraft, { rounds: 20 });
	assert.equal(owner.planMode, undefined);
	driver.draft(owner, true, { rounds: 3, tokens: 50_000 });
	driver.start(owner, "把报价表核对完");
	assert.equal(owner.goalDraft, undefined);
	assert.deepEqual(owner.goal.limit, { rounds: 3, tokens: 50_000 });
	assert.throws(() => driver.draft(owner, true), /请先结束当前目标/);
	assert.throws(() => driver.start(owner, "另一个"), /请先结束当前目标/);
	const marker = driver.marker(owner);
	assert.deepEqual(marker.frame, { objective: "把报价表核对完", round: 1, limit: 3 });
	assert.equal(marker.note, "目标进度：第 1/3 轮，已用 0 tokens（上限 50000）。");
	send("把报价表核对完");
	assert.equal(owner.goal.rounds, 1);
	assert.deepEqual(owner.goal.requests, { r1: 0 });
});

test("续轮：一轮调用过工具且会话空闲时提交「继续目标」，中间各轮不提醒；会话忙时不续", async () => {
	let free = false;
	const { owner, driver, submitted, finish, send } = setup({ idle: () => free });
	driver.start(owner, "目标");
	send("目标");
	assert.deepEqual(finish("r1"), { quiet: true });
	await driver.settle("s1");
	assert.equal(submitted.length, 1);
	free = true;
	await driver.settle("s1");
	assert.equal(submitted.length, 2);
	assert.equal(submitted[1].input, "继续目标");
	assert.deepEqual(submitted[1].marker.frame, { objective: "目标", round: 2, limit: 20, continued: true });
	assert.match(submitted[1].marker.note, /^继续推进目标。\n目标进度：第 2\/20 轮/);
	assert.equal(owner.goal.activeMs, 60_000);
});

test("上限：轮数用完时最后一轮带收尾说明，结束为已到上限；继续各加一份原值", async () => {
	const { owner, driver, submitted, finish, send } = setup();
	driver.start(owner, "目标", { limit: { rounds: 2, tokens: 20_000 } });
	send("目标");
	finish("r1");
	await driver.settle("s1");
	const last = submitted[1].marker;
	assert.equal(last.frame.wrapUp, true);
	assert.match(last.note, /这是最后一轮：不要开始新的工作/);
	assert.deepEqual(finish("r2"), { status: "succeeded", text: "目标已到上限" });
	assert.equal(owner.goal.status, "limited");
	await driver.settle("s1");
	assert.equal(submitted.length, 2);
	driver.control(owner, "resume");
	assert.deepEqual(owner.goal.limit, { rounds: 4, tokens: 40_000 });
	await driver.settle("s1");
	assert.equal(submitted[2].marker.frame.round, 3);
	assert.equal(submitted[2].marker.frame.wrapUp, undefined);
});

test("tokens 上限：累计超过后下一轮只收尾", async () => {
	const { owner, driver, submitted, finish, send } = setup();
	driver.start(owner, "目标", { limit: { rounds: 20, tokens: 10_000 } });
	send("目标");
	driver.usage("s1", "r1", { input: 6000, cacheRead: 3000, cacheWrite: 500, output: 1000, reasoning: 99 });
	assert.equal(owner.goal.requests.r1, 10_500);
	finish("r1");
	await driver.settle("s1");
	assert.equal(submitted[1].marker.frame.wrapUp, true);
	assert.match(submitted[1].marker.note, /已用 10500 tokens（上限 10000）/);
});

test("暂停：没有调用工具时等回复，用户回复即恢复；停止、失败与用户暂停各自的去向", async () => {
	const { owner, driver, submitted, finish, send } = setup();
	driver.start(owner, "目标");
	send("目标");
	assert.deepEqual(finish("r1", { tools: 0 }), { status: "succeeded", text: "目标已暂停：等你回复" });
	assert.equal(owner.goal.waiting, true);
	await driver.settle("s1");
	assert.equal(submitted.length, 1);
	send("用 A 方案");
	assert.equal(owner.goal.status, "active");
	assert.equal(submitted[1].marker.frame.round, 2);
	assert.equal(finish("r2", { status: "cancelled" }), undefined);
	assert.equal(owner.goal.reason, "你停止了这一轮");
	// 用户停止后的暂停要点「继续」，发消息只照常回答、不计轮。
	send("先看看");
	assert.equal(owner.goal.status, "paused");
	assert.deepEqual(submitted[2].marker, { frame: { objective: "目标" } });
	driver.control(owner, "resume");
	await driver.settle("s1");
	assert.deepEqual(finish("r4", { status: "failed", failure: "服务暂时不可用。请稍后重试。" }), {
		status: "failed",
		text: "目标已暂停：这一轮失败：服务暂时不可用。",
	});
	driver.control(owner, "resume");
	await driver.settle("s1");
	driver.control(owner, "pause");
	assert.equal(owner.goal.reason, "你暂停了目标");
	// 暂停时当前轮照常做完，按普通消息提醒，之后不续。
	assert.equal(finish("r5"), undefined);
	await driver.settle("s1");
	assert.equal(submitted.length, 5);
	assert.throws(() => driver.control(owner, "pause"), /目标不在进行中/);
});

test("结束标记：标完成或卡住后不再续轮并按目标提醒；清单整份替换", async () => {
	const { owner, driver, submitted, finish, send } = setup();
	driver.start(owner, "目标");
	send("目标");
	driver.tool(owner, "r1", "todos", {
		items: [
			{ text: "读表", status: "done" },
			{ text: "核对", status: "active" },
		],
	});
	assert.equal(owner.goal.todos.length, 2);
	assert.throws(() => driver.tool(owner, "r1", "todos", { items: [] }), /清单要有 1 到 30 项/);
	assert.match(
		goalNote(owner.goal, { round: 2, tokens: 0, wrapUp: false, continued: true }),
		/- \[x\] 读表\n- \[~\] 核对/,
	);
	driver.tool(owner, "r1", "finish", { status: "complete", summary: "两张表已核对，差异见报告。" });
	assert.deepEqual(finish("r1"), { status: "succeeded", text: "目标已完成" });
	await driver.settle("s1");
	assert.equal(submitted.length, 1);
	// 已完成的目标不挡开关：打开后界面显示待发上限，关上后回到已完成的目标。
	driver.draft(owner, true);
	assert.deepEqual(driver.view(owner), { draft: { rounds: 20 } });
	driver.draft(owner, false);
	assert.equal(driver.view(owner).goal.status, "complete");
	assert.throws(
		() => driver.tool(owner, "r1", "todos", { items: [{ text: "x", status: "done" }] }),
		/当前没有进行中的目标/,
	);
	driver.control(owner, "end");
	driver.start(owner, "新目标");
	send("新目标");
	driver.tool(owner, "r2", "finish", { status: "blocked", summary: "缺少 B 公司的报价单。请上传后继续。" });
	assert.deepEqual(finish("r2"), { status: "failed", text: "目标卡住：缺少 B 公司的报价单。" });
});

test("结束与替换：结束后迟到的终态按普通消息处理；续轮提交失败时暂停并提醒；工作进程退出时暂停", async () => {
	const failing = setup({ submitError: "工作进程已关闭" });
	failing.driver.start(failing.owner, "目标");
	await failing.driver.settle("s1");
	assert.equal(failing.owner.goal.status, "paused");
	assert.deepEqual(failing.notices, [{ id: "s1", status: "failed", text: "目标已暂停：续轮未能发出：工作进程已关闭" }]);

	const { owner, driver, notices, finish, send } = setup();
	driver.start(owner, "目标");
	send("目标");
	driver.control(owner, "end");
	assert.equal(owner.goal, undefined);
	assert.equal(finish("r1"), undefined);
	driver.start(owner, "目标二");
	send("目标二");
	driver.pauseAll("工作进程已关闭");
	assert.equal(owner.goal.reason, "工作进程已关闭");
	assert.deepEqual(notices.at(-1), { id: "s1", status: "failed", text: "目标已暂停：工作进程已关闭" });
	// 进行中的轮次已作废，之后不会再改目标。
	assert.equal(finish("r2"), undefined);
	assert.equal(owner.goal.status, "paused");
	assert.throws(() => driver.control(owner, "limit", { rounds: 0 }), /无效的目标上限/);
	driver.control(owner, "limit", { rounds: 9 });
	assert.deepEqual(owner.goal.base, { rounds: 9 });
	assert.equal(driver.view(owner).goal.rounds, 1);
	assert.deepEqual(driver.view({ goalDraft: { rounds: 4 } }), { draft: { rounds: 4 } });
});

test("回执晚于运行事件：先到的开始、工具调用与终态在登记时并入", () => {
	const { owner, driver } = setup();
	driver.start(owner, "目标");
	const first = driver.marker(owner);
	driver.event({ type: "started", sessionId: "s1", requestId: "x1", at: 0 });
	driver.event({ type: "tool_started", sessionId: "s1", requestId: "x1" });
	first.commit("x1");
	assert.deepEqual(driver.event({ type: "terminal", sessionId: "s1", requestId: "x1", status: "succeeded" }), {
		quiet: true,
	});
	assert.equal(owner.goal.activeMs, 1000);
	assert.equal(owner.goal.status, "active");
	// 终态也早于回执：登记时当场判定。
	const second = driver.marker(owner);
	driver.event({ type: "started", sessionId: "s1", requestId: "x2", at: 500 });
	const early = driver.event({
		type: "terminal",
		sessionId: "s1",
		requestId: "x2",
		status: "failed",
		failure: { message: "请先配置模型。" },
	});
	assert.equal(early, undefined);
	second.commit("x2");
	assert.equal(owner.goal.status, "paused");
	assert.equal(owner.goal.reason, "这一轮失败：请先配置模型。");
	assert.equal(owner.goal.rounds, 2);
	// 没有目标的会话的事件不暂存。
	assert.equal(driver.event({ type: "started", sessionId: "s2", requestId: "y1" }), undefined);
});
