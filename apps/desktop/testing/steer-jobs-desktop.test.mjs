import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");

/**
 * 真实 Main、preload 与 worker，模型在回环上按最后一条消息决定下一步。
 * @param {object} t 测试上下文
 * @param {(messages: object[]) => object} reply 模型回复
 * @returns {Promise<object>} 桌面、接口、会话、收到的模型请求与可追加的故障
 */
async function setup(t, reply) {
	const root = await mkdtemp(join(tmpdir(), "flower-steer-jobs-"));
	const workspace = join(root, "workspace");
	await mkdir(workspace);
	await writeFile(join(workspace, "loop.mjs"), 'let n = 0; setInterval(() => console.log("第" + ++n + "下"), 200);\n');
	const requests = [];
	const fixture = await startMockModel({
		attachmentReply(messages) {
			requests.push(messages);
			return reply(messages);
		},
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
		modelId: "local-test",
		apiKey: "",
		capability: { mode: "none", contextWindow: "32768", levels: [] },
	});
	desktop.choose(workspace);
	const id = await api.chooseWorkspace();
	return { desktop, api, id, requests, faults: fixture.faults };
}

const command = (args) => ({ toolCall: { name: "run_command", args } });
const quiet = "node loop.mjs";

test("前台命令运行中连插两条：立刻显示插话中，命令转到后台继续跑，下一次模型请求同时带上两条", {
	timeout: 40_000,
}, async (t) => {
	const { desktop, api, id, requests } = await setup(t, (messages) => {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: "没有插话" };
		return textOf(last).includes("开始")
			? { ...command({ command: quiet, timeout: 60 }), reasoning: ["先跑起来"] }
			: { text: "看到插话了", reasoning: ["按插话改"] };
	});
	await api.setWriteMode(id, "full");
	const first = await api.submit(id, "开始");
	const tool = await desktop.event((event) => event.type === "tool_started");
	assert.equal(tool.toolName, "run_command");
	await delay(400);
	// 先排到下一轮，再同时点「插话」：几条一起排入时要一起送达。
	const one = await api.submit(id, "两个窗口一起来", false, undefined, { later: true });
	const two = await api.submit(id, "都开到五孔", false, undefined, { later: true });
	await Promise.all([api.steerQueueItem(id, one.queued), api.steerQueueItem(id, two.queued)]);
	const began = Date.now();
	const terminal = await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal");
	assert.equal(terminal.status, "succeeded");
	assert.ok(Date.now() - began < 5000, "没有等命令跑满 60 秒");
	const next = requests[1];
	const at = next.findLastIndex(({ role }) => role === "tool");
	assert.match(textOf(next[at]), /^用户插话，命令已转到后台继续运行，没有中断/);
	assert.deepEqual(next.slice(at + 1).map(textOf), ["两个窗口一起来", "都开到五孔"]);
	const state = await desktop.state((current) => current.jobs?.length === 1 && !current.queue.items.length);
	assert.equal(state.jobs[0].input, quiet);
	assert.equal(state.jobs[0].status, "running");
	const [row] = await api.history(id);
	assert.deepEqual(
		row.steers.map(({ input }) => input),
		["两个窗口一起来", "都开到五孔"],
	);
	// 界面按这两样把步骤与思考分到插话前后。
	assert.ok(row.steers.every(({ at }) => at >= row.steps[0].endedAt));
	assert.deepEqual(row.thoughts, [
		{ after: 0, text: "先跑起来" },
		{ after: 1, text: "按插话改", steers: 2 },
	]);
	const live = desktop.updates.filter(({ event }) => event?.type === "steered");
	assert.ok(live.length === 2 && live.every(({ event }) => event.at >= row.steps[0].endedAt), "实时事件也带送达时刻");
	// 用户从会话里停掉：不会再自动开一轮。
	await api.stopShellJob(id, state.jobs[0].id);
	await desktop.state((current) => !current.jobs.length);
	await delay(500);
	assert.equal((await api.history(id)).length, 1);
});

test("停止并发送：当前这一轮停下，那一条马上成为新的一轮，其余仍按顺序排队", { timeout: 40_000 }, async (t) => {
	const { desktop, api, id } = await setup(t, (messages) =>
		messages.at(-1).role !== "tool" && textOf(messages.at(-1)).includes("开始")
			? command({ command: quiet, timeout: 60 })
			: { text: "好的" },
	);
	await api.setWriteMode(id, "full");
	const first = await api.submit(id, "开始");
	await desktop.event((event) => event.type === "tool_started");
	await api.submit(id, "排在前面的", false, undefined, { later: true });
	const urgent = await api.submit(id, "先做这个", false, undefined, { later: true });
	await api.sendQueueItemNow(id, urgent.queued);
	const terminal = await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal");
	assert.equal(terminal.status, "cancelled");
	const state = await desktop.state((current) => !current.queue.items.length && !current.sessions[0].busy);
	assert.equal(state.queue.paused, false);
	assert.deepEqual(
		(await api.history(id)).map(({ input, status }) => [input, status]),
		[
			["开始", "cancelled"],
			["先做这个", "succeeded"],
			["排在前面的", "succeeded"],
		],
	);
	assert.deepEqual(state.jobs, [], "随这一轮停下的前台命令不留在后台");
});

test("后台命令在这一轮结束后才跑完：自动开一轮接着做并带上结果；用户停止过的不接着做", {
	timeout: 40_000,
}, async (t) => {
	const { desktop, api, id, requests } = await setup(t, (messages) => {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: "放到后台了" };
		if (textOf(last).includes("开始")) return command({ command: "sleep 4; echo 点完了", background: true });
		return { text: "接着做完了" };
	});
	await api.setWriteMode(id, "full");
	const first = await api.submit(id, "开始");
	await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal");
	assert.equal((await desktop.state((current) => current.jobs.length === 1)).jobs[0].status, "running");
	const followed = await desktop.event((event) => event.type === "terminal" && event.requestId !== first.requestId);
	assert.equal(followed.status, "succeeded");
	const [, row] = await api.history(id);
	assert.equal(row.follow, true);
	assert.equal(row.text, "接着做完了");
	assert.match(
		textOf(requests.at(-1).at(-1)),
		/系统在后台命令结束后自动发出的，不是用户说的话[\s\S]*退出码 0[\s\S]*点完了/,
	);

	// 用户停下一轮后，它留下的后台命令跑完也不再接着做。
	const second = await api.submit(id, "再开始");
	await desktop.event((event) => event.requestId === second.requestId && event.type === "tool_started");
	await desktop.state((current) => current.jobs.length === 1);
	const running = (await api.history(id)).at(-1);
	await api.cancel(id, second.requestId, running.runId).catch(() => {});
	await desktop.event((event) => event.requestId === second.requestId && event.type === "terminal");
	await desktop.state((current) => !current.jobs.length);
	await delay(600);
	assert.equal((await api.history(id)).length, 3);
});

test("计划模式打开时后台命令跑完不自动开一轮，结果随用户的下一条消息交给模型", { timeout: 40_000 }, async (t) => {
	const { desktop, api, id, requests } = await setup(t, (messages) => {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: "放到后台了" };
		if (textOf(last).includes("开始")) return command({ command: "sleep 4; echo 点完了", background: true });
		return { text: "知道了" };
	});
	await api.setWriteMode(id, "full");
	const first = await api.submit(id, "开始");
	await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal");
	await desktop.state((current) => current.jobs.length === 1);
	await api.setPlanMode(id, true);
	await desktop.state((current) => !current.jobs.length);
	await delay(600);
	assert.equal((await api.history(id)).length, 1);

	await api.setPlanMode(id, false);
	const next = await api.submit(id, "怎么样了");
	await desktop.event((event) => event.requestId === next.requestId && event.type === "terminal");
	const sent = requests.at(-1).map(textOf).join("\n");
	assert.match(sent, /这些后台命令已经结束[\s\S]*退出码 0[\s\S]*点完了/);
	const rows = await api.history(id);
	assert.deepEqual(
		rows.map(({ input, follow }) => [input, follow]),
		[
			["开始", undefined],
			["怎么样了", undefined],
		],
	);
});

/** 「开始」放一条约 4 秒的命令到后台，其余照 other 回。@param {(last: object) => object} other 其他情况的回复 @returns {(messages: object[]) => object} 模型回复 */
const background = (other) => (messages) => {
	const last = messages.at(-1);
	return last.role !== "tool" && textOf(last).includes("开始")
		? command({ command: "sleep 4; echo 点完了", background: true })
		: other(last);
};
const ended = (desktop, requestId) =>
	desktop.event((event) => event.requestId === requestId && event.type === "terminal");
const results = /这些后台命令已经结束[\s\S]*退出码 0[\s\S]*点完了/;

test("接着做的那一轮失败：不反复自动重来，重试与重新回答都仍带上命令结果", { timeout: 40_000 }, async (t) => {
	const { desktop, api, id, requests, faults } = await setup(
		t,
		background((last) => ({ text: last.role === "tool" ? "放到后台了" : "接着做完了" })),
	);
	await api.setWriteMode(id, "full");
	const first = await api.submit(id, "开始");
	await ended(desktop, first.requestId);
	faults.push({ status: 401 });
	const failed = await desktop.event((event) => event.type === "terminal" && event.requestId !== first.requestId);
	assert.equal(failed.status, "failed");
	await delay(600);
	assert.equal((await api.history(id)).length, 2, "失败后不再自动开一轮");
	const { record: retried } = await api.retryRequest(id, failed.requestId);
	assert.equal((await ended(desktop, retried.requestId)).status, "succeeded");
	assert.match(textOf(requests.at(-1).at(-1)), results);
	const again = await api.regenerateTurn(id, retried.requestId);
	const redone = again?.record?.requestId ?? (await api.history(id)).at(-1).requestId;
	assert.equal((await ended(desktop, redone)).status, "succeeded");
	assert.notEqual(redone, retried.requestId);
	assert.match(textOf(requests.at(-1).at(-1)), results);
});

test("压缩上下文期间后台命令跑完：压缩结束后接着做", { timeout: 40_000 }, async (t) => {
	let summary;
	const reply = background(() => ({ text: "放到后台了" }));
	const { desktop, api, id } = await setup(t, async (messages) => {
		// 摘要请求里也带着「开始」，压缩开始后一律只回文字。
		if (!summary) return reply(messages);
		await summary;
		return { text: "用户让我在后台跑一条命令，命令已经启动。" };
	});
	await api.setWriteMode(id, "full");
	const first = await api.submit(id, "开始");
	await ended(desktop, first.requestId);
	let release;
	summary = new Promise((resolve) => (release = resolve));
	const compacting = api.compactContext(id);
	await desktop.state((current) => current.compacting && !current.jobs.length);
	await delay(300);
	assert.equal((await api.history(id)).length, 1);
	release();
	assert.equal(await compacting, true);
	await desktop.event((event) => event.type === "terminal" && event.requestId !== first.requestId);
	assert.equal((await api.history(id)).at(-1).follow, true);
});

test("从右栏取消这一轮：留下的后台命令跑完也不自动接着做", { timeout: 40_000 }, async (t) => {
	const { desktop, api, id, requests } = await setup(
		t,
		background((last) => (last.role === "tool" ? new Promise(() => {}) : { text: "知道了" })),
	);
	await api.setWriteMode(id, "full");
	const first = await api.submit(id, "开始");
	await desktop.event((event) => event.requestId === first.requestId && event.type === "tool_result");
	await api.cancelBackgroundTask(id, first.requestId);
	assert.equal((await ended(desktop, first.requestId)).status, "cancelled");
	await desktop.state((current) => !current.jobs.length);
	await delay(600);
	assert.equal((await api.history(id)).length, 1);
	const next = await api.submit(id, "怎么样了");
	await ended(desktop, next.requestId);
	assert.match(requests.at(-1).map(textOf).join("\n"), results);
});
