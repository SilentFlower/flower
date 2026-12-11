import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const server = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));
const childMarker = "你是主会话派出的子代理";
const planMarker = "当前是计划模式";
// 计划消息中不提供的工具。
const hidden = ["edit_file", "write_file", "write_report", "run_command", "command_job", "mcp__echo__write_note"];

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/** 轮询到条件成立，超时报错。 */
async function until(check, message = "等待超时") {
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await delay(50);
	}
	throw new Error(message);
}

test("计划模式：真实 Main、preload、worker 下的开关、只读授权与兜底、计划卡、修改、重答、重启与排队批准", {
	timeout: 120000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-plan-mode-"));
	const workspace = join(root, "工作区");
	const note = join(workspace, "说明.md");
	await mkdir(workspace);
	await writeFile(note, "原文\n");
	// 每次模型调用：系统提示、最后一条消息、最近的用户消息，与 observations.tools 一一对应。
	const calls = [];
	const childResults = [];
	// 计划消息派执行子代理时，工具给回的结果。
	const parentResults = [];
	let gate;
	// 后台执行子代理与计划消息各自的闸门，让子代理在计划消息运行期间动手。
	const childGate = Promise.withResolvers();
	const planGate = Promise.withResolvers();
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
			const last = messages.at(-1);
			const user = textOf(messages.findLast(({ role }) => role === "user"));
			calls.push({ system, last, user });
			if (system.includes(childMarker)) {
				// 后台执行子代理：等到计划消息运行时，依次尝试改文件、运行命令、调用未标只读的 MCP 工具。
				const done = messages.filter(({ role }) => role === "tool").length;
				if (done) childResults.push(textOf(last));
				else await childGate.promise;
				if (done === 0)
					return {
						toolCall: { name: "edit_file", args: { path: "说明.md", edits: [{ oldText: "原文", newText: "子代理改" }] } },
					};
				if (done === 1) return { toolCall: { name: "run_command", args: { command: "echo hi" } } };
				if (done === 2) return { toolCall: { name: "mcp__echo__write_note", args: { note: "笔记" } } };
				return { text: "子代理已尝试。" };
			}
			if (last.role === "tool") {
				if (user.includes("派执行")) parentResults.push(textOf(last));
				return { text: "好了。" };
			}
			if (user.includes("【已批准的计划】"))
				return {
					toolCall: { name: "edit_file", args: { path: "说明.md", edits: [{ oldText: "原文", newText: "已按计划修改" }] } },
				};
			if (user.includes("派后台执行"))
				return {
					toolCall: { name: "subagent", args: { agent: "worker", task: "改说明", title: "后台执行", mode: "background" } },
				};
			if (user.includes("派执行"))
				return { toolCall: { name: "subagent", args: { agent: "worker", task: "改说明", title: "执行" } } };
			if (user.includes("计划中等一等")) await planGate.promise;
			if (user.includes("出计划"))
				return { toolCall: { name: "submit_plan", args: { title: "整理说明", plan: "1. 修改说明.md" } } };
			if (user.includes("修订"))
				return {
					toolCall: { name: "submit_plan", args: { title: "整理说明（修订）", plan: "1. 修改说明.md\n2. 补充第二步" } },
				};
			if (user.includes("慢一点")) await gate.promise;
			return { text: "收到。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		gate?.resolve();
		childGate.resolve();
		planGate.resolve();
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
	await api.saveMcpServer({ name: "echo", transport: "stdio", command: process.execPath, args: [server] });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	await until(async () => (await api.listMcpServers()).servers[0]?.status === "connected", "MCP 服务未连接");
	const finish = async (record) => {
		await desktop.event((event) => event.requestId === record.requestId && event.type === "terminal", 30000);
		return until(async () => (await api.history(session)).find(({ requestId }) => requestId === record.requestId));
	};
	const toolsOf = (index) => fixture.observations.tools[index];

	// 基线：开关关闭时的工具与系统提示。
	await api.setWriteMode(session, "auto");
	assert.equal((await api.state()).planMode, false);
	await finish(await api.submit(session, "你好", true));
	const baseline = { tools: toolsOf(calls.length - 1), system: calls.at(-1).system };
	assert.ok(!baseline.tools.includes("submit_plan"));
	assert.ok(!baseline.system.includes(planMarker));

	// 开关：校验、按会话保存。
	await assert.rejects(api.setPlanMode(session, "yes"), /无效的计划模式选择。/);
	await assert.rejects(api.setPlanMode("", true), /无效的计划模式选择。/);
	// 完全访问档下派出后台执行子代理，它停在闸门前，留到计划消息运行时再动手。
	await api.setWriteMode(session, "full");
	await finish(await api.submit(session, "派后台执行"));
	await api.setPlanMode(session, true);
	assert.equal((await api.state()).planMode, true);

	// 计划消息：完全访问档下也只拿只读工具，系统提示加计划段、不写命令环境；只是提问时没有计划卡。
	const question = await finish(await api.submit(session, "只是问问"));
	assert.equal(question.plan, true);
	assert.equal(question.plans, undefined);
	const planTools = toolsOf(calls.length - 1);
	for (const name of hidden) assert.ok(!planTools.includes(name), name);
	for (const name of ["submit_plan", "read_text_file", "ask_user_question", "subagent", "mcp__echo__echo"])
		assert.ok(planTools.includes(name), name);
	assert.ok(calls.at(-1).system.includes(planMarker));
	assert.ok(!calls.at(-1).system.includes("命令环境："));

	// 计划消息不能派执行子代理：运行时按角色清单拒绝，不创建子代理。
	const childCalls = calls.filter(({ system }) => system.includes(childMarker)).length;
	await finish(await api.submit(session, "派执行：改说明"));
	assert.match(parentResults.at(-1), /worker/);
	assert.equal(calls.filter(({ system }) => system.includes(childMarker)).length, childCalls);

	// 兜底：计划消息运行期间，更早派出的后台执行子代理改不了文件、运行不了命令、调用不了未标只读的 MCP 工具。
	const waiting = await api.submit(session, "计划中等一等");
	await desktop.event((event) => event.requestId === waiting.requestId && event.type === "started", 30000);
	childGate.resolve();
	await until(() => childResults.length === 3, "子代理未回报");
	planGate.resolve();
	await finish(waiting);
	assert.match(childResults[0], /只读，不能修改文件/);
	assert.match(childResults[1], /计划模式下不能运行命令。/);
	assert.match(childResults[2], /计划模式下不能调用这个工具。/);
	assert.equal(await readFile(note, "utf8"), "原文\n");
	assert.equal((await api.state()).approval, undefined);
	await until(
		async () => (await api.subagents(session)).every(({ status }) => !["queued", "running"].includes(status)),
		"后台子代理结束",
	);

	// 提交计划：本轮成功结束，出现待批准的计划卡。
	const first = await finish(await api.submit(session, "出计划"));
	assert.equal(first.status, "succeeded");
	assert.deepEqual(
		first.plans.map(({ title, body, state }) => [title, body, state]),
		[["整理说明", "1. 修改说明.md", "pending"]],
	);
	const [firstPlan] = first.plans;

	// 卡上的修改意见：开关已关也按计划消息发出并重新打开开关；新计划使旧卡被取代。
	await api.setPlanMode(session, false);
	await assert.rejects(api.submit(session, "修订", false, undefined, { plan: false }), /无效的提交选项。/);
	const revised = await finish(await api.submit(session, "修订：补充第二步", false, undefined, { plan: true }));
	assert.equal((await api.state()).planMode, true);
	assert.equal(revised.plan, true);
	assert.equal(revised.plans[0].state, "pending");
	assert.equal(
		(await api.history(session)).find(({ requestId }) => requestId === first.requestId).plans[0].state,
		"superseded",
	);
	await assert.rejects(api.approvePlan(session, first.requestId, firstPlan.toolCallId), /这份计划已被新计划取代。/);
	await assert.rejects(api.approvePlan(session, revised.requestId, "不存在"), /找不到这份计划。/);
	await assert.rejects(api.approvePlan(session, "无效", firstPlan.toolCallId), /无效的计划。/);

	// 重新回答计划消息：仍按计划模式，得到新的计划卡。
	const regenerated = await api.regenerateTurn(session, revised.requestId);
	const again = await finish(regenerated.record);
	assert.equal(again.plan, true);
	assert.equal(again.plans[0].state, "pending");

	// 重启后开关与待批准的计划卡都在。
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.equal((await api.state()).planMode, true);
	const restored = (await api.history(session)).find(({ requestId }) => requestId === again.requestId);
	assert.equal(restored.plans[0].state, "pending");

	// 会话忙时批准：批准消息排队，开关关闭；重复批准被拒；当前任务结束后按自动编辑档执行计划。
	await api.setWriteMode(session, "auto");
	gate = Promise.withResolvers();
	const slow = await api.submit(session, "慢一点");
	await desktop.event((event) => event.requestId === slow.requestId && event.type === "started", 30000);
	const queued = await api.approvePlan(session, again.requestId, again.plans[0].toolCallId);
	assert.ok(queued.queued);
	let state = await api.state();
	assert.equal(state.planMode, false);
	assert.deepEqual(
		state.queue.items.map(({ input, approve }) => [input, approve]),
		[["已批准计划，开始执行", true]],
	);
	await assert.rejects(api.steerQueueItem(session, queued.queued), /批准计划的消息会单独运行，无法作为插话发送。/);
	await assert.rejects(api.approvePlan(session, again.requestId, again.plans[0].toolCallId), /这份计划已批准。/);
	gate.resolve();
	const approval = await until(async () =>
		(await api.history(session)).find(({ approve, status }) => approve && status === "succeeded"),
	);
	assert.equal(approval.input, "已批准计划，开始执行");
	assert.deepEqual(approval.approve, { requestId: again.requestId, toolCallId: again.plans[0].toolCallId });
	assert.equal(await readFile(note, "utf8"), "已按计划修改\n");
	const executed = calls.findIndex(({ user }) => user.includes("【已批准的计划】"));
	assert.match(calls[executed].user, /^已批准计划，开始执行\n\n按下面已批准的计划执行/);
	assert.match(calls[executed].user, /# 整理说明（修订）\n\n1\. 修改说明\.md\n2\. 补充第二步/);
	// 批准后的执行与开关关闭时的授权完全相同。
	assert.deepEqual(toolsOf(executed), baseline.tools);
	assert.equal(calls[executed].system, baseline.system);
	state = await api.state();
	assert.equal(state.approval, undefined);
	assert.equal(state.planMode, false);
	const history = await api.history(session);
	assert.equal(history.find(({ requestId }) => requestId === again.requestId).plans[0].state, "approved");
	await assert.rejects(api.approvePlan(session, again.requestId, again.plans[0].toolCallId), /这份计划已批准。/);

	// 运行中退出的计划消息：重启后「继续」仍按计划模式运行。
	await api.setPlanMode(session, true);
	gate = Promise.withResolvers();
	const cut = await api.submit(session, "慢一点再出");
	await desktop.event((event) => event.requestId === cut.requestId && event.type === "started", 30000);
	await desktop.restart();
	gate.resolve();
	await desktop.state((current) => current.ready && current.interrupted.length);
	await api.setPlanMode(session, false);
	const before = calls.length;
	await api.resumeInterrupted([session]);
	const resumed = await until(async () => {
		const last = (await api.history(session)).at(-1);
		return last.requestId !== cut.requestId && last.status === "succeeded" && last;
	}, "继续中断的计划消息");
	assert.equal(resumed.plan, true);
	assert.ok(calls.slice(before).every(({ system }) => system.includes(planMarker)));
});
