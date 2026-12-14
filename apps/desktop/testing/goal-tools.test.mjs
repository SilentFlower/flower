import assert from "node:assert/strict";
import test from "node:test";
import { checkedFinish, checkedTodos, createGoalTools, goalPrompt } from "../workbench/goal-tools.mjs";

test("目标工具：参数校验、交给 Main 的字段，标完成或卡住后本轮结束", async () => {
	assert.throws(() => checkedTodos({ items: [] }), /清单要有 1 到 30 项/);
	assert.throws(() => checkedTodos({ items: [{ text: " ", status: "done" }] }), /清单每项不能为空/);
	assert.throws(() => checkedTodos({ items: [{ text: "读表", status: "skip" }] }), /状态只能是/);
	assert.throws(() => checkedFinish({ status: "done", summary: "x" }), /只能标为 complete 或 blocked/);
	assert.throws(() => checkedFinish({ status: "complete", summary: "" }), /依据不能为空/);
	const calls = [];
	const [todos, finish] = createGoalTools(async (op, fields) => calls.push({ op, fields }));
	assert.deepEqual([todos.name, finish.name], ["update_todos", "update_goal"]);
	const listed = await todos.execute("t1", {
		items: [
			{ text: " 读表 ", status: "done" },
			{ text: "核对", status: "active" },
		],
	});
	assert.equal(listed.content[0].text, "清单已更新（1/2 已完成）。");
	assert.equal(listed.terminate, undefined);
	const ended = await finish.execute("t2", { status: "blocked", summary: " 缺少报价单 " });
	assert.equal(ended.terminate, true);
	assert.equal(ended.content[0].text, "目标已标记卡住，等待用户处理。");
	assert.deepEqual(calls, [
		{
			op: "todos",
			fields: {
				items: [
					{ text: "读表", status: "done" },
					{ text: "核对", status: "active" },
				],
			},
		},
		{ op: "finish", fields: { status: "blocked", summary: "缺少报价单" } },
	]);
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(todos.execute("t3", { items: [{ text: "x", status: "done" }] }, aborted.signal));
	assert.equal(calls.length, 2);
	// 目标说明以目标原文开头，规则写明清单、证据与两种结束标记；整段不超过 300 字加目标原文。
	const prompt = goalPrompt("把报价表核对完");
	assert.match(prompt, /^当前是目标模式，目标：\n把报价表核对完\n\n/);
	assert.match(prompt, /update_todos/);
	assert.match(prompt, /update_goal 标 complete/);
	assert.ok([...prompt].length - "把报价表核对完".length < 300);
});
