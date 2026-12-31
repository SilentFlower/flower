import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const command = (args) => ({ name: "run_command", args });

/**
 * 真实 Main、preload 与 worker，模型在回环上按最后一条消息决定下一步，可以边说边调用工具。
 * @param {object} t 测试上下文 @param {(messages: object[], tools: object[]) => object} reply 模型回复 @param {object} [options] 模拟模型的其他选项
 * @returns {Promise<object>} 桌面、接口、会话、工作区、收到的模型请求与模拟模型
 */
async function setup(t, reply, options = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-live-progress-"));
	const workspace = join(root, "workspace");
	await mkdir(workspace);
	const requests = [];
	const fixture = await startMockModel({
		attachmentReply(messages, tools) {
			requests.push({ messages, tools });
			return reply(messages, tools);
		},
		...options,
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
	return { root, desktop, api, id, workspace, requests, fixture };
}

test("边做边说：进展与步骤记下先后，命令带说明；复制只给最后的答复，重启后顺序相同，导出内容不少", {
	timeout: 60_000,
}, async (t) => {
	const { root, desktop, api, id, requests } = await setup(t, (messages) => {
		const done = messages
			.slice(messages.findLastIndex(({ role }) => role === "user"))
			.filter(({ role }) => role === "tool");
		if (!done.length)
			return {
				text: "先看 Node 版本。",
				toolCall: command({ command: "node --version\nnode -p 1", description: "查看 Node 版本" }),
			};
		// 漏写说明、写太长都不该让这一步失败。
		if (done.length === 1) return { text: "版本没问题，接着算。", toolCall: command({ command: "node -p 1+1" }) };
		if (done.length === 2) return { toolCall: command({ command: "node -p 2+2", description: "长".repeat(200) }) };
		return { text: "结论：都正常。" };
	});
	await api.setWriteMode(id, "full");
	const sent = await api.submit(id, "检查一下");
	const terminal = await desktop.event((event) => event.requestId === sent.requestId && event.type === "terminal");
	assert.equal(terminal.status, "succeeded");

	const [row] = await api.history(id);
	assert.equal(row.text, "先看 Node 版本。\n\n版本没问题，接着算。\n\n结论：都正常。");
	const before = ["先看 Node 版本。", "先看 Node 版本。\n\n版本没问题，接着算。"];
	assert.deepEqual(
		row.steps.map(({ textOffset, label, isError }) => [row.text.slice(0, textOffset), label, isError]),
		[
			[before[0], "查看 Node 版本", false],
			[before[1], undefined, false],
			[before[1], "长".repeat(60), false],
		],
	);
	assert.equal(row.steps[0].target, "node --version\nnode -p 1", "命令原文保留换行");
	// 实时事件与存盘一致，界面不用等结束就能排好。
	const live = desktop.updates.map(({ event }) => event).filter((event) => event?.requestId === sent.requestId);
	assert.equal(live.map((event) => (event.type === "text_delta" ? event.delta : "")).join(""), row.text);
	assert.deepEqual(
		live.filter(({ type }) => type === "tool_started").map(({ textOffset }) => textOffset),
		row.steps.map(({ textOffset }) => textOffset),
	);
	// 说明是必填参数，提示词要求边做边说，并把文稿放进专门的代码块。
	const tool = requests[0].tools.find((item) => item.function.name === "run_command").function;
	assert.ok(tool.parameters.required.includes("description"));
	const system = textOf(requests[0].messages.find(({ role }) => role === "system"));
	assert.match(system, /先用一句话说明打算怎么做/);
	assert.match(system, /语言名为 邮件 或 文稿 的代码块/);

	await api.copyReply(id, sent.requestId);
	assert.equal(desktop.clipboardWrites.at(-1).text, "结论：都正常。");
	assert.deepEqual(
		(await api.searchSessions("接着算")).map(({ snippets }) => snippets[0].field),
		["text"],
	);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	const [again] = await api.history(id);
	assert.deepEqual([again.text, again.steps], [row.text, row.steps]);
	const saved = JSON.parse(await readFile(join(root, "profile", "local-workbench", "sessions", `${id}.json`), "utf8"));
	assert.equal(saved.requests[0].steps[0].textOffset, before[0].length);
});

test("运行中直接插话：命令正在跑、带附件也马上送达；插话里的网址算用户给的，审核按后说的判断，搜得到", {
	timeout: 60_000,
}, async (t) => {
	const { desktop, api, id, workspace, requests, fixture } = await setup(
		t,
		(messages) => {
			const last = messages.at(-1);
			if (last.role === "user" && textOf(last).includes("开始"))
				return { text: "先跑起来。", toolCall: command({ command: "node loop.mjs", timeout: 60, description: "跑循环" }) };
			if (last.role === "user")
				return { text: "收到，只看看。", toolCall: command({ command: "node -p 7", description: "看一眼" }) };
			return { text: "按你说的做完了。" };
		},
		{ reviewReply: () => ({ text: JSON.stringify({ allow: true, reason: "只读" }) }) },
	);
	await writeFile(join(workspace, "loop.mjs"), 'setInterval(() => console.log("在跑"), 200);\n');
	await writeFile(join(workspace, "说明.txt"), "附件里的话");
	const first = await api.submit(id, "开始清理");
	await desktop.event((event) => event.requestId === first.requestId && event.type === "tool_started");
	desktop.choose(join(workspace, "说明.txt"));
	await api.chooseFile(id);
	assert.equal((await api.state()).sessions[0].attachments.length, 1);
	const steer = await api.submit(id, "先别删，参考 https://docs.example.com/a");
	assert.ok(steer.queued);
	const terminal = await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal");
	assert.equal(terminal.status, "succeeded");
	const rows = await api.history(id);
	assert.equal(rows.length, 1, "没有另起一轮");
	const [row] = rows;
	assert.deepEqual(
		row.steers.map(({ steerId, input, textOffset }) => [steerId, input, row.text.slice(0, textOffset)]),
		[[steer.queued, "先别删，参考 https://docs.example.com/a", "先跑起来。"]],
	);
	assert.deepEqual(
		row.steers[0].attachments.map(({ name }) => name),
		["说明.txt"],
	);
	assert.match(textOf(requests[1].messages.at(-1)), /先别删/);
	// 插话之后的命令交审核时，依据里带着插话。
	const reviews = fixture.observations.reviews.map(({ body }) => body);
	assert.match(reviews.at(-1), /开始清理\n【过程中补充 1】先别删/);
	await api.copyReply(id, first.requestId);
	assert.equal(desktop.clipboardWrites.at(-1).text, "按你说的做完了。");
	assert.deepEqual(
		(await api.searchSessions("先别删")).map(({ snippets }) => snippets[0].field),
		["input"],
	);
	for (const job of (await api.state()).jobs ?? []) await api.stopShellJob(id, job.id);
});

test("运行刚好结束时发出的插话：自动作为下一轮发出，不丢、不重复、不暂停", { timeout: 60_000 }, async (t) => {
	const hold = Promise.withResolvers();
	const { desktop, api, id, workspace } = await setup(t, async (messages) => {
		const said = textOf(messages.at(-1));
		if (said.includes("第一件")) await hold.promise;
		return { text: `做完：${said.slice(0, 6)}` };
	});
	const first = await api.submit(id, "第一件");
	await desktop.event((event) => event.requestId === first.requestId && event.type === "started");
	// 插话这一帧扣住，等运行结束以后才到工作进程。
	const late = desktop.holdNextWorkerCall(({ type }) => type === "steer");
	await writeFile(join(workspace, "说明.txt"), "附件里的话");
	desktop.choose(join(workspace, "说明.txt"));
	await api.chooseFile(id);
	const steer = await api.submit(id, "第二件");
	assert.ok(steer.queued);
	await late.held;
	// 等待送达时气泡已在对话里，附件也要打得开；送达或发出后归那一轮。
	const [waiting] = (await api.state()).queue.items;
	assert.deepEqual([waiting.id, waiting.steering], [steer.queued, true]);
	const [file] = waiting.attachments;
	assert.match((await api.previewAttachment(id, steer.queued, file.id)).text, /附件里的话/);
	await assert.rejects(api.previewAttachment(id, first.requestId, file.id), /不属于/);
	hold.resolve();
	await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal");
	late.release();
	const state = await desktop.state((current) => !current.queue.items.length && !current.sessions[0].busy);
	assert.equal(state.queue.paused, false);
	const settled = async () =>
		(await api.history(id)).map(({ input, status, steers }) => [input, status, steers?.length ?? 0]);
	assert.deepEqual(await settled(), [
		["第一件", "succeeded", 0],
		["第二件", "succeeded", 0],
	]);
});
