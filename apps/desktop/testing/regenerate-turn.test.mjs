import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const skillSample = fileURLToPath(new URL("./fixtures/weekly-report.SKILL.md", import.meta.url));

test("重新回答在原会话替换最后一轮，带原附件与技能，按选择保留或撤销文件改动", { timeout: 60000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-regenerate-"));
	const workspace = join(root, "工作区");
	const attachment = join(root, "来源资料.txt");
	const ledger = (session, requestId) =>
		join(root, "profile", "local-workbench", "sessions", "turn-changes", session, requestId);
	await mkdir(workspace);
	await writeFile(attachment, "历史附件原文");
	const received = [];
	let answers = 0;
	let release = () => {};
	let releaseOther = () => {};
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			const current = messages.findLast(({ role }) => role === "user")?.content;
			const input = typeof current === "string" ? current : current[0].text;
			received.push({ input, messages });
			if (input === "第二个提问" && messages.at(-1).role !== "tool") return { markdown: "# 报告\n\n来自第二轮。" };
			if (input === "长任务") await new Promise((resolve) => (release = resolve));
			if (input === "旁边会话的任务") await new Promise((resolve) => (releaseOther = resolve));
			answers += 1;
			return { text: `第 ${answers} 次回答：${input}` };
		},
	});
	const desktop = await launchDesktop(root);
	const { api } = desktop;
	t.after(async () => {
		release();
		releaseOther();
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	async function finish(run) {
		const event = await desktop.event((item) => item.type === "terminal" && item.requestId === run.requestId);
		assert.equal(event.status, "succeeded", event.failure?.message);
	}
	await desktop.state((s) => s.ready);
	await api.saveModel({ serviceId: "", name: "本机回环", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const first = await api.submit(session, "第一个提问");
	await finish(first);
	desktop.choose(skillSample);
	desktop.confirm(0);
	const skill = await api.installLocalExtension(session);
	assert.equal(skill.kind, "skill");
	desktop.choose(attachment);
	await api.chooseFile(session);
	const second = await api.submit(session, "第二个提问", false, skill.id);
	await finish(second);
	const before = await api.history(session);
	assert.equal(before.length, 2);
	assert.equal(before[1].skill, skill.id);
	const [original] = before[1].artifacts;
	await stat(ledger(session, second.requestId));

	await assert.rejects(api.regenerateTurn(session, first.requestId), /最后一轮成功/);

	// 取消：会话与文件都不变，也不调用模型。
	desktop.confirm(0);
	const calls = received.length;
	assert.equal(await api.regenerateTurn(session, second.requestId), undefined);
	assert.equal(received.length, calls);
	assert.deepEqual(desktop.prompts.at(-1).buttons, ["取消", "保留改动并重新回答", "撤销改动再重新回答"]);
	assert(desktop.prompts.at(-1).detail.includes(original));
	assert.deepEqual(
		(await api.history(session)).map(({ requestId }) => requestId),
		[first.requestId, second.requestId],
	);

	// 保留：同一会话仍是两轮，第二轮换成新请求，原文、附件与技能不变，旧回答不进入上下文。
	desktop.confirm(1);
	const kept = await api.regenerateTurn(session, second.requestId);
	assert.equal(kept.removed, second.requestId);
	assert.equal(kept.undone, 0);
	await finish(kept.record);
	const afterKeep = await api.history(session);
	assert.deepEqual(
		afterKeep.map(({ requestId }) => requestId),
		[first.requestId, kept.record.requestId],
	);
	assert.equal(afterKeep[1].input, "第二个提问");
	assert.deepEqual(afterKeep[1].attachments, before[1].attachments);
	assert.equal(afterKeep[1].skill, skill.id);
	assert.match(afterKeep[1].text, /第 3 次回答：第二个提问/);
	await stat(join(workspace, original));
	await assert.rejects(stat(ledger(session, second.requestId)), { code: "ENOENT" });
	const context = JSON.stringify(received.at(-1).messages);
	assert(context.includes("本轮所选工作流技能资料"));
	assert(context.includes(before[1].attachments[0].id.slice(6)));
	assert(context.includes("第 1 次回答：第一个提问"));
	assert(!context.includes("第 2 次回答"));
	assert.equal((await api.state()).sessions.length, 1);

	// 撤销：新一轮写出的报告移走后再重答，先前保留的报告不受影响。
	const [regenerated] = afterKeep[1].artifacts;
	desktop.confirm(2);
	const undone = await api.regenerateTurn(session, kept.record.requestId);
	assert.equal(undone.undone, 1);
	await finish(undone.record);
	await assert.rejects(stat(join(workspace, regenerated)), { code: "ENOENT" });
	await stat(join(workspace, original));

	// 同一工作区另一会话在运行：弹窗不提供撤销。
	await api.newSession(session);
	const other = await api.submit((await api.state()).selected, "旁边会话的任务");
	while (!received.some(({ input }) => input === "旁边会话的任务"))
		await new Promise((resolve) => setTimeout(resolve, 10));
	await api.selectSession(session);
	desktop.confirm(0);
	assert.equal(await api.regenerateTurn(session, undone.record.requestId), undefined);
	assert.deepEqual(desktop.prompts.at(-1).buttons, ["取消", "保留改动并重新回答"]);
	assert.match(desktop.prompts.at(-1).detail, /有任务在运行/);
	releaseOther();
	await finish(other);
	await api.selectSession(session);

	// 运行中，或本机队列里还有消息时不可用。
	const running = await api.submit(session, "长任务");
	while (!received.some(({ input }) => input === "长任务")) await new Promise((resolve) => setTimeout(resolve, 10));
	await assert.rejects(api.regenerateTurn(session, undone.record.requestId), /最后一轮成功/);
	const { queued } = await api.submit(session, "排队消息", false, undefined, { later: true });
	await api.holdQueueItem(session, queued);
	release();
	await finish(running);
	await assert.rejects(api.regenerateTurn(session, running.requestId), /运行和排队/);
	await api.removeQueueItem(session, queued);

	// 技能停用时在移除前拒绝，会话保持原样。
	const withSkill = await api.submit(session, "带技能的提问", false, skill.id);
	await finish(withSkill);
	await api.enableSkill(session, skill.ref, false);
	const unchanged = await api.history(session);
	await assert.rejects(api.regenerateTurn(session, withSkill.requestId), /技能已停用或卸载/);
	assert.deepEqual(await api.history(session), unchanged);

	await desktop.restart();
	await desktop.state((s) => s.ready);
	const restored = await api.history(session);
	assert.deepEqual(
		restored.map(({ requestId }) => requestId),
		unchanged.map(({ requestId }) => requestId),
	);
	assert.equal(restored[1].requestId, undone.record.requestId);
});

test("移除被拒时不撤销文件；移除后重发失败时原问题与附件并入草稿，不覆盖未发送的附件", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-regenerate-fallback-"));
	const workspace = join(root, "工作区");
	const first = join(root, "原附件.txt");
	const pending = join(root, "草稿附件.txt");
	const sessions = join(root, "profile", "local-workbench", "sessions");
	await mkdir(workspace);
	await writeFile(first, "原附件内容");
	await writeFile(pending, "草稿附件内容");
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const current = messages.findLast(({ role }) => role === "user")?.content;
			const input = typeof current === "string" ? current : current[0].text;
			if (input === "写报告" && messages.at(-1).role !== "tool") return { markdown: "# 报告\n\n旧会话的产物。" };
			return { text: `已回复 ${input}` };
		},
	});
	const desktop = await launchDesktop(root);
	const { api } = desktop;
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	async function finish(run) {
		const event = await desktop.event((item) => item.type === "terminal" && item.requestId === run.requestId);
		assert.equal(event.status, "succeeded", event.failure?.message);
	}
	await desktop.state((s) => s.ready);
	await api.saveModel({ serviceId: "", name: "本机回环", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	await finish(await api.submit(session, "第一问"));
	const report = await api.submit(session, "写报告");
	await finish(report);
	const [artifact] = (await api.history(session)).at(-1).artifacts;

	// 早期记录缺少本轮位置时运行时拒绝移除：即使选了撤销，文件与会话都保持原样。
	const path = join(sessions, `${session}.json`);
	const stored = JSON.parse(await readFile(path, "utf8"));
	const last = stored.requests.at(-1);
	delete stored.messages[last.userMessageIndex].flowerRequestId;
	delete last.userMessageIndex;
	await desktop.close();
	await writeFile(path, JSON.stringify(stored));
	await desktop.restart();
	await desktop.state((s) => s.ready);
	desktop.confirm(2);
	await assert.rejects(api.regenerateTurn(session, report.requestId), /上下文位置无法核对/);
	await stat(join(workspace, artifact));
	assert.deepEqual((await api.history(session)).map(({ requestId }) => requestId).at(-1), report.requestId);

	// 移除成功后重发失败：原附件并入草稿中已有的附件，返回原问题供放回输入框。
	desktop.choose(first);
	await api.chooseFile(session);
	const third = await api.submit(session, "第三问");
	await finish(third);
	desktop.choose(pending);
	await api.chooseFile(session);
	const draftBefore = (await api.state()).sessions.find(({ id }) => id === session).attachments;
	assert.deepEqual(
		draftBefore.map(({ name }) => name),
		["草稿附件.txt"],
	);
	desktop.failNextWorkerCall((frame) => (frame.type === "submit" ? "工作进程已退出" : undefined));
	const failed = await api.regenerateTurn(session, third.requestId);
	assert.equal(failed.removed, third.requestId);
	assert.equal(failed.draft, "第三问");
	assert.equal(failed.restored, true);
	assert.equal(failed.record, undefined);
	assert(!(await api.history(session)).some(({ requestId }) => requestId === third.requestId));
	const draftAfter = (await api.state()).sessions.find(({ id }) => id === session).attachments;
	assert.deepEqual(
		draftAfter.map(({ name }) => name),
		["草稿附件.txt", "原附件.txt"],
	);
});

test("重试：没做过操作的最后一轮在原处重来；做过操作的、后面又有新一轮的另起一轮，原记录留着", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-retry-"));
	const workspace = join(root, "工作区");
	const attachment = join(root, "资料.txt");
	await mkdir(workspace);
	await writeFile(attachment, "附件内容");
	let hold = new Promise(() => {});
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			const current = messages.findLast(({ role }) => role === "user")?.content;
			const input = typeof current === "string" ? current : current[0].text;
			if (input === "写报告" && messages.at(-1).role !== "tool") return { markdown: "# 报告\n\n写到一半。" };
			await hold;
			return { text: `已回复 ${input}` };
		},
	});
	const desktop = await launchDesktop(root);
	const { api } = desktop;
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const finish = async (run, status) => {
		const event = await desktop.event((item) => item.type === "terminal" && item.requestId === run.requestId);
		assert.equal(event.status, status, event.failure?.message);
	};
	const cancel = async (run) => {
		const { runId } = await desktop.event((item) => item.type === "started" && item.requestId === run.requestId);
		await api.cancel(session, run.requestId, runId);
		await finish(run, "cancelled");
	};
	const rows = async () =>
		(await api.history(session)).map(({ requestId, input, status }) => [requestId, input, status]);
	await desktop.state((s) => s.ready);
	await api.saveModel({ serviceId: "", name: "本机回环", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();

	desktop.choose(attachment);
	await api.chooseFile(session);
	const stuck = await api.submit(session, "你是什么模型？");
	await cancel(stuck);
	hold = undefined;
	const again = await api.retryRequest(session, stuck.requestId);
	assert.equal(again.removed, stuck.requestId);
	assert.deepEqual(
		again.record.attachments.map(({ name }) => name),
		["资料.txt"],
	);
	await finish(again.record, "succeeded");
	assert.deepEqual(await rows(), [[again.record.requestId, "你是什么模型？", "succeeded"]]);

	// 后面又有新一轮的：去掉它会改动中间的历史，另起一轮。
	hold = new Promise(() => {});
	const older = await api.submit(session, "旧问题");
	await cancel(older);
	hold = undefined;
	await finish(await api.submit(session, "新问题"), "succeeded");
	const appended = await api.retryRequest(session, older.requestId);
	assert.equal(appended.removed, undefined);
	await finish(appended.record, "succeeded");
	assert.deepEqual(
		(await rows()).map(([, input, status]) => `${input}:${status}`),
		["你是什么模型？:succeeded", "旧问题:cancelled", "新问题:succeeded", "旧问题:succeeded"],
	);

	// 写过文件的：原记录与产物都要留着。
	hold = new Promise(() => {});
	const wrote = await api.submit(session, "写报告");
	await desktop.event((item) => item.type === "tool_result" && item.requestId === wrote.requestId);
	await cancel(wrote);
	hold = undefined;
	const second = await api.retryRequest(session, wrote.requestId);
	assert.equal(second.removed, undefined);
	await finish(second.record, "succeeded");
	const kept = (await api.history(session)).find(({ requestId }) => requestId === wrote.requestId);
	assert.equal(kept.artifacts.length, 1);

	// 没能重新发出：原问题与附件回到草稿，并说明原因。
	hold = new Promise(() => {});
	const lost = await api.submit(session, "再问一次");
	await cancel(lost);
	desktop.failNextWorkerCall((frame) => (frame.type === "submit" ? "工作进程已退出" : undefined));
	const failed = await api.retryRequest(session, lost.requestId);
	assert.deepEqual(
		[failed.removed, failed.draft, failed.restored, failed.record],
		[lost.requestId, "再问一次", true, undefined],
	);
	assert.match(failed.reason, /工作进程已退出/);
});
