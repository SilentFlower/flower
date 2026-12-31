import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createSessionQueue, storedQueue } from "../workbench/session-queue.mjs";

/** 用内存记录与可控的运行状态驱动队列，按提交顺序记录发送内容。 */
function harness({ gather } = {}) {
	const id = randomUUID();
	const record = { id };
	const sent = [];
	// 交给运行时的完整消息，核对计划与批准标记。
	const submitted = [];
	const steered = [];
	const notices = [];
	// 让命令交回的运行编号、已取消的运行，以及界面刷新次数。
	const urged = [];
	const cancelled = [];
	let tail = Promise.resolve();
	const state = { busy: false, run: undefined, failSubmit: undefined, persisted: 0, open: true, changes: 0 };
	const queue = createSessionQueue({
		find: (key) => (key === id ? record : undefined),
		list: () => [record],
		persist: async () => {
			if (state.failPersist) throw new Error(state.failPersist);
			state.persisted++;
		},
		submit: async (_key, item) => {
			// closeOnSubmit：提交途中关卡关上（退出登录、身份到期），提交因此失败。
			if (state.closeOnSubmit) state.open = false;
			if (state.failSubmit) throw new Error(state.failSubmit);
			sent.push(item.input);
			submitted.push(item);
			state.busy = true;
			return { requestId: randomUUID(), input: item.input };
		},
		steer: async (_key, runId, item) => {
			await state.reading?.(item);
			steered.push([runId, item.input]);
		},
		urge: (runId) => urged.push([runId, steered.length]),
		cancel: async (_key, runId) => {
			if (state.failCancel) throw new Error(state.failCancel);
			cancelled.push(runId);
		},
		changed: () => state.changes++,
		...(gather !== undefined && { gather }),
		running: () => state.run,
		busy: () => state.busy,
		notify: (_key, text) => notices.push(text),
		open: () => state.open,
		serialize(action) {
			const next = tail.then(action);
			tail = next.catch(() => {});
			return next;
		},
	});
	return {
		id,
		record,
		queue,
		sent,
		submitted,
		steered,
		urged,
		cancelled,
		notices,
		state,
		settle: () => tail,
		inputs: () => storedQueue(record).map(({ input }) => input),
		/** 当前运行结束，Main 已移除活动请求后交给队列。 */
		async finish(runId = state.run?.runId) {
			state.busy = false;
			state.run = undefined;
			queue.receive({ type: "terminal", sessionId: id, runId, status: "succeeded" });
			await tail;
			await tail;
		},
	};
}

test("登录关卡未开放时队首不派发、不暂停也不写盘；开放后宿主 schedule 照常发出", async () => {
	const h = harness();
	await h.queue.accept(h.record, "第一问");
	await h.queue.accept(h.record, "第二问");
	h.state.open = false;
	const persisted = h.state.persisted;
	await h.finish("run-1");
	assert.deepEqual(h.sent, ["第一问"]);
	assert.deepEqual(
		[h.inputs(), h.record.queuePaused, h.state.persisted, h.notices],
		[["第二问"], undefined, persisted, []],
	);
	h.state.open = true;
	h.queue.schedule(h.id);
	await h.settle();
	assert.deepEqual([h.sent, h.inputs()], [["第一问", "第二问"], []]);

	// 派发时还开着、提交途中关上了（提交因此失败）：同样只是暂缓，不暂停。
	await h.finish("run-2");
	h.state.busy = true;
	await h.queue.accept(h.record, "第三问");
	h.state.failSubmit = "请先登录";
	h.state.closeOnSubmit = true;
	h.state.busy = false;
	h.queue.schedule(h.id);
	await h.settle();
	assert.equal(h.state.open, false, "派发时开着，提交途中关上");
	assert.deepEqual([h.inputs(), h.record.queuePaused, h.notices], [["第三问"], undefined, []]);
});

test("空闲时直接提交，忙时排队，当前任务结束后按顺序逐条发送", async () => {
	const h = harness();
	const direct = await h.queue.accept(h.record, "第一问");
	assert.equal(direct.input, "第一问");
	assert.deepEqual(h.sent, ["第一问"]);
	assert.ok((await h.queue.accept(h.record, "第二问")).queued);
	await h.queue.accept(h.record, "第三问", [{ id: "file:a.md", name: "a.md" }]);
	assert.deepEqual(h.inputs(), ["第二问", "第三问"]);
	assert.deepEqual(h.queue.view(h.id).items[1].attachments, [{ id: "file:a.md", name: "a.md" }]);
	await h.finish("run-1");
	assert.deepEqual(h.sent, ["第一问", "第二问"]);
	assert.deepEqual(h.inputs(), ["第三问"]);
	await h.finish("run-2");
	assert.deepEqual(h.sent, ["第一问", "第二问", "第三问"]);
	assert.equal(h.record.queue, undefined);
	await assert.rejects(h.queue.accept(h.record, "  "), /有效任务说明/);
});

test("停止后暂停，点继续或再次发送时恢复，新消息排在队尾", async () => {
	const h = harness();
	h.state.busy = true;
	await h.queue.accept(h.record, "甲");
	await h.queue.accept(h.record, "乙");
	h.queue.pause(h.id);
	await h.finish("run-1");
	assert.deepEqual(h.sent, []);
	assert.equal(h.queue.view(h.id).paused, true);
	await h.queue.resume(h.id);
	await h.settle();
	assert.deepEqual(h.sent, ["甲"]);
	h.queue.pause(h.id);
	await h.finish("run-2");
	assert.deepEqual(h.sent, ["甲"]);
	// 暂停且空闲时再次发送：恢复队列，先发送更早的队首。
	await h.queue.accept(h.record, "丙");
	await h.settle();
	assert.deepEqual(h.sent, ["甲", "乙"]);
	assert.deepEqual(h.inputs(), ["丙"]);
	assert.equal(h.queue.view(h.id).paused, false);
});

test("队首发送失败时保留并暂停，提示原因", async () => {
	const h = harness();
	h.state.busy = true;
	await h.queue.accept(h.record, "甲");
	h.state.failSubmit = "请先配置模型。";
	await h.finish("run-1");
	assert.deepEqual(h.inputs(), ["甲"]);
	assert.equal(h.queue.view(h.id).paused, true);
	assert.deepEqual(h.notices, ["排队消息未能发送：请先配置模型。"]);
});

test("行内编辑保持位置，只保留指定附件；重排要求同一组消息；上限 20 条", async () => {
	const h = harness();
	h.state.busy = true;
	const refs = [
		{ id: "asset:1", name: "一.png" },
		{ id: "file:b.md", name: "b.md" },
	];
	await h.queue.accept(h.record, "甲", refs);
	await h.queue.accept(h.record, "乙");
	const [first, second] = h.queue.view(h.id).items;
	const removed = await h.queue.edit(h.id, first.id, "甲（改）", ["file:b.md"]);
	assert.deepEqual(removed, [refs[0]]);
	assert.deepEqual(h.inputs(), ["甲（改）", "乙"]);
	assert.deepEqual(h.queue.view(h.id).items[0].attachments, [refs[1]]);
	await assert.rejects(h.queue.edit(h.id, randomUUID(), "丙", []), /已发送或已删除/);
	await assert.rejects(h.queue.reorder(h.id, [first.id]), /队列已变化/);
	await assert.rejects(h.queue.reorder(h.id, [first.id, first.id]), /队列已变化/);
	await h.queue.reorder(h.id, [second.id, first.id]);
	assert.deepEqual(h.inputs(), ["乙", "甲（改）"]);
	assert.equal((await h.queue.take(h.id, second.id)).input, "乙");
	assert.deepEqual(h.inputs(), ["甲（改）"]);
	for (let index = 1; index < 20; index++) await h.queue.accept(h.record, `第 ${index} 条`);
	await assert.rejects(h.queue.accept(h.record, "第 21 条"), /最多 20 条/);
});

test("插话送达后移出队列并附上原文；运行在送达前结束时排到队首，马上作为下一轮发出", async () => {
	const h = harness();
	h.state.busy = true;
	await h.queue.accept(h.record, "甲");
	await h.queue.accept(h.record, "乙");
	const [first, second] = h.queue.view(h.id).items;
	await assert.rejects(h.queue.steer(h.id, first.id), /没有运行中的任务/);
	h.state.run = { runId: "run-1" };
	assert.equal(h.queue.view(h.id).steerable, true);
	await h.queue.steer(h.id, second.id);
	assert.deepEqual(h.steered, [["run-1", "乙"]]);
	assert.equal(h.queue.view(h.id).items[1].steering, true);
	await assert.rejects(h.queue.edit(h.id, second.id, "改", []), /正在插话/);
	assert.deepEqual(h.queue.receive({ type: "steered", sessionId: h.id, steerId: second.id }), {
		input: "乙",
		attachments: [],
	});
	await h.settle();
	assert.deepEqual(h.inputs(), ["甲"]);

	await h.queue.accept(h.record, "丙");
	const [, last] = h.queue.view(h.id).items;
	await h.queue.steer(h.id, last.id);
	await h.finish("run-1");
	assert.deepEqual([h.sent, h.inputs()], [["丙"], ["甲"]], "没送达的先发，只发一次");
	assert.deepEqual([h.queue.view(h.id).paused, h.notices], [false, []]);
	await h.finish("run-2");
	assert.deepEqual([h.sent, h.inputs()], [["丙", "甲"], []]);
});

test("直接插话：运行中发的先落盘再插进这一轮，不管前面排着几条；没有运行中的请求时照常排队", async () => {
	const h = harness();
	h.state.busy = true;
	await h.queue.accept(h.record, "压缩中发的", [], undefined, { steer: true });
	assert.deepEqual(h.steered, [], "压缩、还没开始时没有可插的运行");
	h.state.run = { runId: "run-1" };
	await h.queue.accept(h.record, "排到下一轮的");
	assert.deepEqual(h.steered, [], "没要求插话的不插");
	const before = h.state.persisted;
	const { queued } = await h.queue.accept(h.record, "先别删", [], undefined, { steer: true });
	assert.equal(h.state.persisted, before + 1, "已经落盘");
	await delay();
	assert.deepEqual(h.steered, [["run-1", "先别删"]]);
	assert.deepEqual(
		h.queue.view(h.id).items.map(({ input, steering }) => [input, steering]),
		[
			["压缩中发的", false],
			["排到下一轮的", false],
			["先别删", true],
		],
	);
	assert.equal(h.queue.receive({ type: "steered", sessionId: h.id, steerId: queued }).input, "先别删");
	await h.settle();
	await h.finish("run-1");
	await h.finish("run-2");
	assert.deepEqual(h.sent, ["压缩中发的", "排到下一轮的"], "送达的不再发");
});

test("直接插话：没排进去（运行刚好结束）时不报错，留在队列里按顺序发；终态先到的只发一次", async () => {
	const h = harness();
	h.state.busy = true;
	h.state.run = { runId: "run-1" };
	const reading = Promise.withResolvers();
	h.state.reading = () => reading.promise;
	await h.queue.accept(h.record, "补一句", [], undefined, { steer: true });
	await h.finish("run-1");
	assert.deepEqual(h.sent, ["补一句"]);
	reading.reject(new Error("当前运行已结束，无法插话"));
	await delay();
	await h.settle();
	assert.deepEqual([h.sent, h.inputs(), h.notices], [["补一句"], [], []]);

	const late = harness();
	late.state.busy = true;
	late.state.run = { runId: "run-1" };
	late.state.reading = async () => {
		throw new Error("当前运行已结束，无法插话");
	};
	await late.queue.accept(late.record, "再补一句", [], undefined, { steer: true });
	await delay();
	assert.equal(late.queue.view(late.id).items[0].steering, false);
	await late.finish("run-1");
	assert.deepEqual([late.sent, late.notices], [["再补一句"], []]);
});

test("直接插话：用户点停止时没送达的留在队里并暂停；受理途中（存附件时）点的停止同样算数", async () => {
	const h = harness();
	h.state.busy = true;
	h.state.run = { runId: "run-1" };
	await h.queue.accept(h.record, "补一句", [], undefined, { steer: true });
	h.queue.pause(h.id);
	await h.finish("run-1");
	assert.deepEqual([h.sent, h.inputs(), h.queue.view(h.id).paused], [[], ["补一句"], true]);

	// 开始受理时取一次停止次数，附件还在存，用户点了停止，这一轮也结束了。
	const later = harness();
	later.state.busy = true;
	later.state.run = { runId: "run-1" };
	const stops = later.queue.stops(later.id);
	later.queue.pause(later.id);
	await later.finish("run-1");
	await later.queue.accept(later.record, "带附件的", [{ id: "file:a.md", name: "a.md" }], undefined, {
		steer: true,
		stops,
	});
	await later.settle();
	assert.deepEqual([later.sent, later.steered, later.queue.view(later.id).paused], [[], [], true]);
	// 停止之后才发的不受影响，队列随之恢复。
	await later.queue.accept(later.record, "继续吧", [], undefined, { steer: true, stops: later.queue.stops(later.id) });
	await later.settle();
	assert.deepEqual(later.sent, ["带附件的"]);
});

test("直接插话：落盘失败时不插话，报错交给界面把文字放回输入框", async () => {
	const h = harness();
	h.state.busy = true;
	h.state.run = { runId: "run-1" };
	h.state.failPersist = "磁盘已满";
	await assert.rejects(h.queue.accept(h.record, "补一句", [], undefined, { steer: true }), /磁盘已满/);
	assert.deepEqual([h.steered, h.inputs()], [[], []]);
});

test("计划与批准标记随排队保存和派发；两种消息都不能插话，批准消息不能编辑", async () => {
	const h = harness();
	const approve = { requestId: randomUUID(), toolCallId: "call-plan" };
	await h.queue.accept(h.record, "直接发出的计划", [], undefined, { plan: true });
	assert.deepEqual(h.submitted.at(-1), { input: "直接发出的计划", attachments: [], skill: undefined, plan: true });
	await h.queue.accept(h.record, "排队的计划", [], undefined, { plan: true });
	await h.queue.accept(h.record, "已批准计划，开始执行", [], undefined, { approve });
	await h.queue.accept(h.record, "普通消息");
	const [plan, approval, plain] = h.queue.view(h.id).items;
	assert.equal(plan.plan, true);
	assert.equal(approval.approve, true);
	assert.equal(plain.plan ?? plain.approve, undefined);
	assert.deepEqual(h.record.queue[1].approve, approve);
	h.state.run = { runId: "run-1" };
	await assert.rejects(h.queue.steer(h.id, plan.id), /计划模式的消息会单独运行，无法作为插话发送。/);
	await assert.rejects(h.queue.steer(h.id, approval.id), /批准计划的消息会单独运行，无法作为插话发送。/);
	await assert.rejects(h.queue.edit(h.id, approval.id, "改", []), /批准计划的消息不能编辑。/);
	await h.queue.edit(h.id, plan.id, "改过的计划", []);
	assert.equal(h.record.queue[0].plan, true);
	await h.finish("run-1");
	assert.deepEqual(h.submitted.at(-1), {
		id: plan.id,
		input: "改过的计划",
		plan: true,
		createdAt: h.submitted.at(-1).createdAt,
	});
	await h.finish();
	assert.deepEqual(h.submitted.at(-1).approve, approve);
	// 标记不合法的排队项整项丢弃。
	const stored = {
		queue: [
			{ id: "a", input: "坏标记", plan: "yes" },
			{ id: "b", input: "坏批准", approve: {} },
		],
	};
	assert.deepEqual(storedQueue(stored), []);
});

test("工作进程退出时暂停所有队列", async () => {
	const h = harness();
	h.state.busy = true;
	await h.queue.accept(h.record, "甲");
	h.queue.pauseAll();
	assert.equal(h.record.queuePaused, true);
});

test("编辑中的队首在任务结束时暂缓发送，保存或放弃编辑后补发", async () => {
	const h = harness();
	h.state.busy = true;
	await h.queue.accept(h.record, "甲");
	await h.queue.accept(h.record, "乙");
	const [first, second] = h.queue.view(h.id).items;
	h.queue.hold(h.id, first.id);
	await h.finish("run-1");
	assert.deepEqual(h.sent, []);
	await h.queue.edit(h.id, first.id, "甲（改）", []);
	await h.settle();
	assert.deepEqual(h.sent, ["甲（改）"]);
	// 编辑非队首时不影响队首发送；放弃编辑后照常继续。
	h.queue.hold(h.id, second.id);
	h.queue.hold(h.id);
	await h.finish("run-2");
	assert.deepEqual(h.sent, ["甲（改）", "乙"]);
	assert.throws(() => h.queue.hold(h.id, randomUUID()), /已发送或已删除/);
	// 切换会话时放弃暂缓。
	h.state.busy = true;
	await h.queue.accept(h.record, "丙");
	h.queue.hold(h.id, h.queue.view(h.id).items[0].id);
	h.state.busy = false;
	h.queue.release(h.id);
	await h.settle();
	assert.deepEqual(h.sent, ["甲（改）", "乙", "丙"]);
});

test("换人登录清掉上一位的排队消息：之后新员工发的消息直接发出，不会先发上一位留下的", async () => {
	const h = harness();
	h.state.busy = true;
	await h.queue.accept(h.record, "上一位的甲");
	await h.queue.accept(h.record, "上一位的乙");
	h.queue.pause(h.id);
	const persisted = h.state.persisted;
	h.record.queue[1].attachments = [{ id: "asset:paste-1" }];
	const dropped = await h.queue.discardAll();
	assert.deepEqual(h.inputs(), []);
	assert.deepEqual(
		dropped.map(({ record, attachments }) => [record.id, attachments.map(({ id }) => id)]),
		[[h.id, ["asset:paste-1"]]],
		"交回清掉的附件引用，供回收副本",
	);
	assert.equal(h.queue.view(h.id).paused, false);
	assert.ok(h.state.persisted > persisted, "清掉后写盘");
	await h.finish("run-1");
	await h.queue.accept(h.record, "新员工的问题");
	await h.settle();
	assert.deepEqual(h.sent, ["新员工的问题"]);
});

/** 有一条运行中的请求与两条排队消息。@param {object} [options] 传给 harness @returns {Promise<object>} 队列与两条消息 */
async function steering(options) {
	const h = harness(options);
	await h.queue.accept(h.record, "第一问");
	await h.queue.accept(h.record, "甲");
	await h.queue.accept(h.record, "乙");
	h.state.run = { runId: "run-1" };
	const [first, second] = storedQueue(h.record);
	return { h, first, second };
}

test("插话：点下去立即刷新界面，排入执行体后才让命令交回；连发的等慢的那条一起送", async () => {
	const { h, first, second } = await steering();
	let release;
	h.state.reading = (item) => item.id === second.id && new Promise((resolve) => (release = resolve));
	const slow = h.queue.steer(h.id, second.id);
	assert.equal(h.state.changes, 1, "还没排入就先显示插话中");
	assert.equal(h.queue.view(h.id).items[1].steering, true);
	assert.equal(h.queue.urgent("run-1"), false, "附件还在读取时不让命令交回");
	const quick = h.queue.steer(h.id, first.id);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(h.queue.urgent("run-1"), true);
	assert.deepEqual(h.urged, [], "另一条还没排入，先等它");
	release();
	await Promise.all([slow, quick]);
	assert.ok(h.urged.length >= 1);
	for (const [runId, count] of h.urged) assert.deepEqual([runId, count], ["run-1", 2]);
});

test("插话：另一条迟迟排不进去时不一直等；排入失败恢复原样且不让命令交回", async () => {
	const { h, first, second } = await steering({ gather: 20 });
	h.state.reading = (item) => item.id === second.id && new Promise(() => {});
	void h.queue.steer(h.id, second.id);
	await h.queue.steer(h.id, first.id);
	assert.deepEqual(h.urged, [["run-1", 1]]);
	const failed = await steering();
	failed.h.state.reading = () => Promise.reject(new Error("附件读不出"));
	await assert.rejects(failed.h.queue.steer(failed.h.id, failed.first.id), /附件读不出/);
	assert.equal(failed.h.queue.view(failed.h.id).items[0].steering, false);
	assert.equal(failed.h.state.changes, 2);
	assert.deepEqual(failed.h.urged, []);
});

test("停止并发送：取消当前运行后直接发这一条，不暂停；别的未送达插话留在后面", async () => {
	const { h, first, second } = await steering();
	await h.queue.steer(h.id, first.id);
	await h.queue.sendNow(h.id, second.id);
	assert.deepEqual(h.cancelled, ["run-1"]);
	assert.equal(h.queue.view(h.id).items[1].sending, true);
	await h.finish("run-1");
	assert.deepEqual(h.sent, ["第一问", "乙"]);
	assert.deepEqual(h.inputs(), ["甲"]);
	assert.equal(h.record.queuePaused, undefined);
	assert.equal(h.queue.view(h.id).items[0].steering, false);
	assert.deepEqual(h.notices, []);
	// 意图只用一次：下一轮结束按正常顺序派发。
	await h.finish("run-2");
	assert.deepEqual(h.sent, ["第一问", "乙", "甲"]);
});

test("停止并发送：取消生效前恰好送达的也会重新发出，不会错发别的", async () => {
	const { h, first } = await steering();
	await h.queue.steer(h.id, first.id);
	await h.queue.sendNow(h.id, first.id);
	h.queue.receive({ type: "steered", sessionId: h.id, steerId: first.id });
	await h.settle();
	assert.deepEqual(h.inputs(), ["乙"]);
	await h.finish("run-1");
	assert.deepEqual(h.sent, ["第一问", "甲"]);
	assert.deepEqual(h.inputs(), ["乙"]);
});

test("停止并发送：保存失败时留在队首并暂停、说明原因，已送达的那条也不丢", async () => {
	const { h, first } = await steering();
	await h.queue.steer(h.id, first.id);
	await h.queue.sendNow(h.id, first.id);
	h.queue.receive({ type: "steered", sessionId: h.id, steerId: first.id });
	await h.settle();
	h.state.failPersist = "磁盘已满";
	await h.finish("run-1");
	assert.deepEqual(h.sent, ["第一问"]);
	assert.deepEqual(h.inputs(), ["甲", "乙"]);
	assert.equal(h.queue.view(h.id).paused, true);
	assert.match(h.notices.join(), /没能马上发送.*磁盘已满/);
	h.state.failPersist = undefined;
	await h.queue.resume(h.id);
	await h.settle();
	assert.deepEqual(h.sent, ["第一问", "甲"]);
});

test("消息已经发出或插话已经送达，移出队列时写盘失败：不会再发一遍", async () => {
	const { h, first } = await steering();
	h.state.failPersist = "磁盘已满";
	await h.finish("run-1");
	assert.deepEqual(h.sent, ["第一问", "甲"]);
	assert.deepEqual(h.inputs(), ["乙"]);
	h.state.run = { runId: "run-2" };
	const [second] = storedQueue(h.record);
	assert.notEqual(second.id, first.id);
	await h.queue.steer(h.id, second.id);
	h.queue.receive({ type: "steered", sessionId: h.id, steerId: second.id });
	await h.settle();
	await h.finish("run-2");
	assert.deepEqual(h.sent, ["第一问", "甲"]);
	assert.deepEqual(h.inputs(), []);
});

test("停止并发送：取消失败撤回；随后用户按普通停止时照旧暂停", async () => {
	const { h, first } = await steering();
	h.state.failCancel = "工作进程已关闭";
	await assert.rejects(h.queue.sendNow(h.id, first.id), /工作进程已关闭/);
	assert.equal(h.queue.view(h.id).items[0].sending, undefined);
	h.state.failCancel = undefined;
	await h.queue.sendNow(h.id, first.id);
	h.queue.pause(h.id);
	await h.finish("run-1");
	assert.deepEqual(h.sent, ["第一问"]);
	assert.equal(h.record.queuePaused, true);
	await assert.rejects(h.queue.sendNow(h.id, first.id), /没有运行中的任务/);
	await assert.rejects(h.queue.sendNow(h.id, randomUUID()), /已发送或已删除/);
});
