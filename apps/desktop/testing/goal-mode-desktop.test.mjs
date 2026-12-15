import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

test("目标模式：开关发出目标后自动续轮到标完成，tokens 预算与继续、等回复、请求批准档、计划卡转目标、侧边追问与重启", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-goal-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 每次模型请求记下系统提示、最近一条用户消息与声明的工具；回复由各段场景的 reply 决定。
	const prompts = [];
	let reply = () => ({ text: "好的。" });
	// 子代理晚这么久才回，用来构造「本轮已结束、子代理还在跑」的间隙。
	let childDelay = 0;
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system"));
			const user = textOf(messages.findLast(({ role }) => role === "user"));
			const last = messages.at(-1);
			prompts.push({ system, user, last: last.role, tools: fixture.observations.tools.at(-1) });
			if (system.includes("你是主会话派出的子代理") && childDelay) await delay(childDelay);
			if (!system.includes("当前是目标模式") && !system.includes("当前是计划模式")) return { text: "好的。" };
			return reply({ system, user, last, round: Number(user.match(/第 (\d+) 轮/)?.[1] ?? 0) });
		},
		// 每次对话请求计 5000 tokens（输入 4000、输出 1000），用来走到 tokens 预算。
		usage: ({ kind }) =>
			kind === "chat" ? { prompt_tokens: 4000, completion_tokens: 1000, total_tokens: 5000 } : undefined,
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	const goalOf = (predicate) =>
		desktop.state((state) => predicate(state.goal?.goal), 30000).then(({ goal }) => goal.goal);
	const idle = (id) => desktop.state((state) => !state.sessions.find((entry) => entry.id === id)?.busy, 30000);

	// 一、开关与计划互斥；发出的草稿首条就是目标，模型连做三轮，第 3 轮对照证据标完成。
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	await api.setWriteMode(session, "auto");
	await api.setGoalMode(session, true);
	assert.deepEqual((await api.state()).goal, { draft: {} });
	await api.setPlanMode(session, true);
	assert.equal((await api.state()).goal, undefined);
	await api.setGoalMode(session, true);
	assert.equal((await api.state()).planMode, false);
	reply = ({ last, round }) => {
		if (last.role === "tool") return { text: "这一步做完了。" };
		if (round === 1)
			return {
				toolCall: {
					name: "update_todos",
					args: {
						items: [
							{ text: "读 A 表", status: "done" },
							{ text: "读 B 表", status: "active" },
						],
					},
				},
			};
		if (round === 2) return { toolCall: { name: "write_file", args: { path: "核对.md", content: "差异：无" } } };
		return { toolCall: { name: "update_goal", args: { status: "complete", summary: "两张表已核对，结果在 核对.md。" } } };
	};
	desktop.focus(false);
	const noticesBefore = desktop.notices.length;
	await api.submit(session, "核对两张报价表", true);
	const done = await goalOf((goal) => goal?.status === "complete");
	await idle(session);
	assert.equal(done.rounds, 3);
	assert.equal(done.summary, "两张表已核对，结果在 核对.md。");
	assert.deepEqual(done.todos, [
		{ text: "读 A 表", status: "done" },
		{ text: "读 B 表", status: "active" },
	]);
	assert.equal(await readFile(join(workspace, "核对.md"), "utf8"), "差异：无");
	const goalPrompts = prompts.filter(({ system }) => system.includes("当前是目标模式"));
	assert.match(goalPrompts[0].system, /当前是目标模式，目标：\n核对两张报价表\n\n一轮接一轮推进/);
	assert.match(goalPrompts[0].user, /^核对两张报价表\n\n目标进度：第 1 轮，已用 0 tokens。$/);
	assert.ok(goalPrompts[0].tools.includes("update_todos") && goalPrompts[0].tools.includes("update_goal"));
	const second = goalPrompts.find(({ user }) => user.startsWith("继续目标"));
	assert.match(second.user, /^继续目标\n\n继续推进目标。\n目标进度：第 2 轮，已用 \d+ tokens。\n/);
	assert.match(second.user, /当前清单：\n- \[x\] 读 A 表\n- \[~\] 读 B 表/);
	const rows = await api.history(session);
	assert.deepEqual(
		rows.map(({ input, goal }) => [input, goal]),
		[
			["核对两张报价表", { round: 1 }],
			["继续目标", { round: 2, continued: true }],
			["继续目标", { round: 3, continued: true }],
		],
	);
	// 中间各轮不提醒，目标停下时提醒一次。
	const bodies = desktop.notices.slice(noticesBefore).map(({ body }) => body);
	assert.deepEqual(
		bodies.filter((body) => /任务已完成|目标/.test(body)),
		["目标已完成"],
	);
	desktop.focus(true);
	// 不点「关闭」直接打开开关：界面显示待发上限，关上后回到已完成的目标。
	await api.setGoalMode(session, true);
	assert.deepEqual((await api.state()).goal, { draft: {} });
	await api.setGoalMode(session, false);
	assert.equal((await api.state()).goal.goal.status, "complete");

	// 侧边追问拿不到目标工具；目标结束后关闭目标条。
	await api.openSideChat(session);
	const side = await api.submitSideChat(session, "侧边看看");
	await desktop.event((event) => event.requestId === side.requestId && event.type === "terminal", 30000);
	assert.equal(prompts.at(-1).tools.includes("update_todos"), false);
	await api.controlGoal(session, "end");
	assert.equal((await api.state()).goal, undefined);

	// 二、请求批准档：等审批时不续轮；tokens 预算 1 万：第 1 轮两次请求用满预算，第 2 轮收尾后为预算用完；
	// 再给 1 万，没调用工具的第 3 轮暂停等回复，开关都被锁住，用户回复后恢复，第 4 轮又到预算而收尾。
	desktop.choose(workspace);
	const other = await api.chooseWorkspace();
	await api.setWriteMode(other, "ask");
	await assert.rejects(api.setGoalMode(other, true, { rounds: 2 }), /无效的目标上限/);
	await api.setGoalMode(other, true, { tokens: 10_000 });
	reply = ({ last, user, round }) => {
		if (last.role === "tool") return { text: "写好了。" };
		if (user.includes("tokens 预算已用完，这是最后一轮")) return { text: "总结：笔记已写好，还差复核。" };
		if (round === 1) return { toolCall: { name: "write_file", args: { path: "笔记.md", content: "一" } } };
		return { text: "需要你决定用 A 还是 B。" };
	};
	await api.submit(other, "写笔记", true);
	const { approval } = await desktop.state((state) => state.approval?.session === other, 30000);
	await delay(200);
	assert.equal((await api.state()).goal.goal.rounds, 1);
	await api.decideApproval(approval.id, "once");
	const limited = await goalOf((goal) => goal?.status === "limited");
	await idle(other);
	assert.equal(limited.rounds, 2);
	assert.match(prompts.at(-1).user, /目标进度：第 2 轮，已用 10000 tokens（预算 10000）。[\s\S]*这是最后一轮/);
	await api.controlGoal(other, "resume");
	const waiting = await goalOf((goal) => goal?.status === "paused" && goal.waiting);
	await idle(other);
	assert.deepEqual(waiting.limit, { tokens: 20_000 });
	assert.equal(waiting.reason, "这一轮没有调用工具，可能在等你回复");
	await assert.rejects(api.setPlanMode(other, true), /目标进行中不能打开计划模式/);
	await assert.rejects(api.setGoalMode(other, true), /请先结束当前目标/);
	await api.submit(other, "用 A", false);
	const again = await goalOf((goal) => goal?.status === "limited" && goal.rounds === 4);
	await idle(other);
	assert.deepEqual(again.limit, { tokens: 20_000 });
	assert.match(prompts.at(-1).user, /^用 A\n\n目标进度：第 4 轮，已用 20000 tokens（预算 20000）。/);
	await api.controlGoal(other, "end");

	// 三、计划卡「批准并持续执行」：目标原文带计划全文，批准消息只附一句。
	await api.setPlanMode(other, true);
	reply = ({ system, last }) => {
		if (system.includes("当前是计划模式"))
			return { toolCall: { name: "submit_plan", args: { title: "整理笔记", plan: "1. 读笔记\n2. 改格式" } } };
		if (last.role === "tool") return { text: "好了。" };
		return { toolCall: { name: "update_goal", args: { status: "complete", summary: "笔记已按计划整理。" } } };
	};
	await api.submit(other, "整理一下笔记", false);
	await idle(other);
	const planRow = (await api.history(other)).at(-1);
	const [plan] = planRow.plans;
	await assert.rejects(api.approvePlan(other, planRow.requestId, plan.toolCallId, { goal: false }), /无效的批准选项/);
	await api.approvePlan(other, planRow.requestId, plan.toolCallId, { goal: true });
	const planned = await goalOf((goal) => goal?.status === "complete");
	await idle(other);
	assert.equal(planned.planned, true);
	assert.equal(planned.objective, "执行已批准的计划「整理笔记」：\n\n1. 读笔记\n2. 改格式");
	const approved = prompts.find(({ user }) => user.startsWith("已批准计划，开始执行"));
	assert.match(approved.user, /^已批准计划，开始执行\n\n已批准的计划全文见系统提示中的目标/);
	assert.equal(approved.user.includes("【已批准的计划】"), false);
	assert.match(approved.system, /当前是目标模式，目标：\n执行已批准的计划「整理笔记」/);
	assert.equal((await api.state()).planMode, false);

	// 四、目标轮派出后台子代理后本轮结束，等子代理结束才续轮；其间不提醒「子代理已完成」，目标停下时提醒一次。
	desktop.choose(workspace);
	const fourth = await api.chooseWorkspace();
	await api.setWriteMode(fourth, "auto");
	await api.setGoalMode(fourth, true);
	let dispatched = false;
	reply = ({ last, round }) => {
		if (round === 1 && !dispatched) {
			dispatched = true;
			return { toolCall: { name: "subagent", args: { agent: "scout", task: "后台调研", mode: "background" } } };
		}
		if (last.role === "tool") return { text: "已派出调研。" };
		return { toolCall: { name: "update_goal", args: { status: "complete", summary: "调研结果已收回。" } } };
	};
	childDelay = 1000;
	desktop.focus(false);
	const beforeChild = desktop.notices.length;
	await api.submit(fourth, "后台调研并汇总", true);
	const collected = await goalOf((goal) => goal?.status === "complete");
	await idle(fourth);
	childDelay = 0;
	assert.equal(collected.rounds, 2);
	assert.deepEqual(
		desktop.notices
			.slice(beforeChild)
			.map(({ body }) => body)
			.filter((body) => /子代理|任务|目标/.test(body)),
		["目标已完成"],
	);
	desktop.focus(true);

	// 五、目标轮派出的子代理拿不到目标工具；重启后进行中的目标转为已暂停，清单保留。
	desktop.choose(workspace);
	const third = await api.chooseWorkspace();
	await api.setGoalMode(third, true);
	let step = 0;
	reply = () => {
		step++;
		if (step === 1) return { toolCall: { name: "subagent", args: { agent: "scout", task: "看看工作区" } } };
		if (step === 2)
			return { toolCall: { name: "update_todos", args: { items: [{ text: "第一步", status: "active" }] } } };
		fixture.faults.push({ hangMs: 20_000 });
		return { text: "继续。" };
	};
	await api.submit(third, "长任务", true);
	await goalOf((goal) => goal?.todos.length === 1);
	const child = prompts.find(({ system }) => system.includes("你是主会话派出的子代理"));
	assert.ok(child.tools.length > 0);
	assert.equal(child.tools.includes("update_todos") || child.tools.includes("update_goal"), false);
	// 清单写盘后、模型下一次调用挂起时重启。
	await delay(300);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	await api.selectSession(third);
	const restored = await goalOf((goal) => goal?.status === "paused");
	assert.match(restored.reason, /应用重启后已暂停|工作进程已关闭/);
	assert.deepEqual(restored.todos, [{ text: "第一步", status: "active" }]);
});
