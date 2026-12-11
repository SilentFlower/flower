import assert from "node:assert/strict";
import test from "node:test";
import {
	approvedNote,
	createPlanTool,
	pendingPlan,
	planCalls,
	planStates,
	planToolName,
} from "../workbench/plan-tool.mjs";

const call = (id, title, plan) => ({ type: "toolCall", id, name: planToolName, arguments: { title, plan } });

test("提交计划：只在计划消息中可用，校验标题与正文，结果结束本轮", async () => {
	let planned = true;
	const tool = createPlanTool(async () => planned);
	assert.equal(tool.name, "submit_plan");
	assert.equal(tool.executionMode, "sequential");
	const result = await tool.execute("call-1", { title: "整理报价", plan: "1. 读取报价\n2. 汇总" });
	assert.equal(result.terminate, true);
	assert.deepEqual(result.content, [{ type: "text", text: "计划已提交，等待用户审阅。" }]);
	await assert.rejects(tool.execute("call-2", { title: " ", plan: "步骤" }), /计划标题不能为空，最多 60 字。/);
	await assert.rejects(tool.execute("call-3", { title: "字".repeat(61), plan: "步骤" }), /最多 60 字/);
	await assert.rejects(tool.execute("call-4", { title: "标题", plan: "" }), /计划正文不能为空，最多 20000 字符。/);
	await assert.rejects(tool.execute("call-5", { title: "标题", plan: "x".repeat(20001) }), /最多 20000 字符/);
	planned = false;
	await assert.rejects(tool.execute("call-6", { title: "标题", plan: "步骤" }), /只有计划模式下可以提交计划。/);
	const aborted = AbortSignal.abort();
	planned = true;
	await assert.rejects(tool.execute("call-7", { title: "标题", plan: "步骤" }, aborted), { name: "AbortError" });
});

test("计划调用：只取合法参数的 submit_plan，去掉首尾空白", () => {
	const messages = [
		{ role: "user", content: "先做计划" },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "我先看看。" },
				{ type: "toolCall", id: "read-1", name: "read_text_file", arguments: { path: "a.md" } },
			],
		},
		{ role: "toolResult", toolCallId: "read-1", content: [] },
		{ role: "assistant", content: [call("bad", "", "正文"), call("plan-1", " 整理报价 ", "\n步骤一\n")] },
	];
	assert.deepEqual(planCalls(messages), [{ toolCallId: "plan-1", title: "整理报价", body: "步骤一" }]);
	assert.deepEqual(planCalls([{ role: "assistant", content: "只有文字" }]), []);
});

test("计划卡状态：最新一份待批准，更早的被取代，批准消息指向的为已批准", () => {
	const first = { toolCallId: "p1", title: "第一版", body: "一" };
	const second = { toolCallId: "p2", title: "第二版", body: "二" };
	const turns = [
		{ requestId: "r1", plans: [first] },
		{ requestId: "r2", plans: [] },
		{ requestId: "r3", plans: [second] },
	];
	assert.deepEqual(
		planStates(turns),
		new Map([
			["r1", [{ ...first, state: "superseded" }]],
			["r3", [{ ...second, state: "pending" }]],
		]),
	);
	const approved = [...turns, { requestId: "r4", plans: [], approve: { requestId: "r3", toolCallId: "p2" } }];
	assert.equal(planStates(approved).get("r3")[0].state, "approved");
	// 先批准第一版、之后又出了新计划：第一版仍为已批准，新计划待批准。
	const again = [
		{ requestId: "r1", plans: [first] },
		{ requestId: "r2", plans: [], approve: { requestId: "r1", toolCallId: "p1" } },
		{ requestId: "r3", plans: [second] },
	];
	assert.deepEqual(
		[...planStates(again).values()].flat().map(({ state }) => state),
		["approved", "pending"],
	);
	assert.deepEqual(planStates([]), new Map());
});

test("批准核对：找不到、已批准、已被取代分别说明，可批准时给出计划", () => {
	const turns = [
		{ requestId: "r1", plans: [{ toolCallId: "p1", title: "第一版", body: "一" }] },
		{ requestId: "r2", plans: [{ toolCallId: "p2", title: "第二版", body: "二" }] },
	];
	assert.deepEqual(pendingPlan(turns, "r2", "p2"), { title: "第二版", body: "二" });
	assert.throws(() => pendingPlan(turns, "r2", "p9"), /找不到这份计划。/);
	assert.throws(() => pendingPlan(turns, "r9", "p2"), /找不到这份计划。/);
	assert.throws(() => pendingPlan(turns, "r1", "p1"), /这份计划已被新计划取代。/);
	const approved = [...turns, { requestId: "r3", plans: [], approve: { requestId: "r2", toolCallId: "p2" } }];
	assert.throws(() => pendingPlan(approved, "r2", "p2"), /这份计划已批准。/);
});

test("批准说明带上计划全文", () => {
	const note = approvedNote({ title: "整理报价", body: "1. 读取\n2. 汇总" });
	assert.equal(
		note,
		"按下面已批准的计划执行；与实际情况不符时先说明再调整。\n\n【已批准的计划】\n# 整理报价\n\n1. 读取\n2. 汇总\n【计划结束】",
	);
});
