import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

async function until(check, timeout = 10000) {
	const deadline = Date.now() + timeout;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("等待超时");
		await delay(20);
	}
}

/**
 * 启动工作台与本机模型。提问含「慢：」时挂起到 release 放行；「编辑文件」编辑工作区外的 notes.txt 以产生写入审批。
 * @returns {Promise<object>} 工作台、目录、放行函数与等待终态的辅助
 */
async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-sidebar-sessions-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const held = new Map();
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: "已改好。" };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			if (prompt.includes("编辑文件"))
				return {
					toolCall: {
						name: "edit_file",
						args: { path: join(root, "notes.txt"), edits: [{ oldText: "旧", newText: "新" }] },
					},
				};
			if (prompt.startsWith("慢：")) await new Promise((resolve) => held.set(prompt, resolve));
			return { text: `回答：${prompt}` };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		for (const resolve of held.values()) resolve();
		await desktop.close();
		await fixture.close();
		// 退出后记忆摘要可能还差最后一次落盘，目录删到一半又多出文件时重试。
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	await desktop.state((state) => state.ready);
	await desktop.api.saveModel({
		serviceId: "",
		name: "本机回环",
		baseUrl: fixture.baseUrl,
		modelId: "local-test",
		apiKey: "",
	});
	desktop.choose(workspace);
	const first = await desktop.api.chooseWorkspace();
	const store = join(root, "profile", "local-workbench");
	return {
		root,
		workspace,
		desktop,
		first,
		store,
		release: (prompt) => held.get(prompt)?.(),
		held: (prompt) => held.has(prompt),
		async finish(run) {
			const event = await desktop.event((item) => item.type === "terminal" && item.requestId === run.requestId);
			assert.equal(event.status, "succeeded", event.failure?.message);
			// 终态后 Main 记下最近活动并保存，等它反映到状态中。
			await desktop.state((state) => !state.sessions.find(({ id }) => id === event.sessionId)?.busy);
		},
	};
}

const sessionOf = (state, id) => state.sessions.find((entry) => entry.id === id);

test("会话时间：登记与每轮请求更新最近活动，升级前的会话按请求时间回填", { timeout: 60000 }, async (t) => {
	const { desktop, first, store, finish } = await setup(t);
	const { api } = desktop;
	const before = Date.now();
	await finish(await api.submit(first, "第一个会话"));
	let state = await api.state();
	const a = sessionOf(state, first);
	assert(a.createdAt >= before && a.activeAt >= a.createdAt, JSON.stringify(a));

	await api.newSession(first);
	const second = (await api.state()).selected;
	await finish(await api.submit(second, "第二个会话"));
	state = await api.state();
	assert(sessionOf(state, second).activeAt > sessionOf(state, first).activeAt);

	// 在较早的会话里再发一条，它的最近活动晚于另一个会话，创建时间不变。
	await api.selectSession(first);
	await finish(await api.submit(first, "回到第一个会话"));
	state = await api.state();
	assert(sessionOf(state, first).activeAt > sessionOf(state, second).activeAt);
	assert.equal(sessionOf(state, first).createdAt, a.createdAt);
	assert(sessionOf(state, second).createdAt > sessionOf(state, first).createdAt);

	// 模拟升级前的会话：删去侧栏中的时间并改写记录文件的请求时间，重启后按请求时间回填。
	const workbenchPath = join(store, "workbench.json");
	await until(async () => JSON.parse(await readFile(workbenchPath, "utf8")).sessions.every((entry) => entry.activeAt));
	await desktop.close();
	const saved = JSON.parse(await readFile(workbenchPath, "utf8"));
	const legacy = saved.sessions.find(({ id }) => id === first);
	delete legacy.createdAt;
	delete legacy.activeAt;
	await writeFile(workbenchPath, JSON.stringify(saved));
	const recordPath = join(store, "sessions", `${first}.json`);
	const record = JSON.parse(await readFile(recordPath, "utf8"));
	const day = Date.UTC(2026, 0, 5);
	record.requests.forEach((request, index) => {
		request.startedAt = day + index * 60000;
		request.endedAt = day + index * 60000 + 1000;
	});
	await writeFile(recordPath, JSON.stringify(record));
	desktop.updates.length = 0;
	await desktop.launch();
	state = await desktop.state((current) => sessionOf(current, first)?.createdAt === day);
	assert.equal(sessionOf(state, first).activeAt, day + 60000 + 1000);
	await until(async () => {
		const entry = JSON.parse(await readFile(workbenchPath, "utf8")).sessions.find(({ id }) => id === first);
		return entry.createdAt === day;
	});
});

test("归档：忙时拒绝，归档后不在中断提示与后台任务中，搜索可见，发消息自动取消归档", { timeout: 60000 }, async (t) => {
	const { desktop, first, store, finish, release, held } = await setup(t);
	const { api } = desktop;
	await finish(await api.submit(first, "第一个会话"));
	await api.newSession(first);
	const second = (await api.state()).selected;
	const slow = await api.submit(second, "慢：长任务");
	await until(() => held("慢：长任务"));
	await assert.rejects(api.manageSidebar("session", second, "archive", true), /正在运行或排队/);
	await assert.rejects(
		api.manageSidebar("workspace", sessionOf(await api.state(), second).workspaceId, "archive", true),
		/无效/,
	);

	// 运行中重启：第二个会话列入中断提示。
	await desktop.event((event) => event.requestId === slow.requestId && event.type === "started");
	await desktop.restart();
	release("慢：长任务");
	let state = await desktop.state((current) => current.interrupted.length);
	assert.deepEqual(
		state.interrupted.map(({ id }) => id),
		[second],
	);
	assert.equal(state.selected, second);
	assert((await api.backgroundTasks()).some((row) => row.session === second));

	// 归档当前会话：改选同工作区未归档的会话，中断提示与后台任务不再列出，搜索仍能命中。
	await api.manageSidebar("session", second, "archive", true);
	state = await api.state();
	assert.equal(sessionOf(state, second).archived, true);
	assert.equal(state.selected, first);
	assert.deepEqual(state.interrupted, []);
	assert(!(await api.backgroundTasks()).some((row) => row.session === second));
	assert.deepEqual(
		(await api.searchSessions("长任务")).map(({ id }) => id),
		[second],
	);
	const saved = JSON.parse(await readFile(join(store, "workbench.json"), "utf8"));
	assert.equal(saved.sessions.find(({ id }) => id === second).archived, true);

	// 取消归档后中断提示恢复；再次归档后在会话中发消息，请求被接受即回到列表。
	await api.manageSidebar("session", second, "archive", false);
	state = await api.state();
	assert.equal(sessionOf(state, second).archived, false);
	assert.deepEqual(
		state.interrupted.map(({ id }) => id),
		[second],
	);
	await api.manageSidebar("session", second, "archive", true);
	await api.selectSession(second);
	await finish(await api.submit(second, "回到列表"));
	assert.equal(sessionOf(await api.state(), second).archived, false);

	// 移除工作区时成员数包含已归档会话，移除后记录文件一并删除。
	await api.manageSidebar("session", second, "archive", true);
	const { workspaceId } = sessionOf(await api.state(), first);
	await assert.rejects(api.manageSidebar("workspace", workspaceId, "delete", 1), /会话数已变化/);
	await api.manageSidebar("workspace", workspaceId, "delete", 2);
	assert.deepEqual((await api.state()).sessions, []);
	for (const id of [first, second])
		await assert.rejects(stat(join(store, "sessions", `${id}.json`)), { code: "ENOENT" });
});

test("免打扰：完成不发通知不闪烁但标未读，等待批准仍提醒，取消后恢复", { timeout: 60000 }, async (t) => {
	const { desktop, first, workspace, finish } = await setup(t);
	const { api } = desktop;
	await finish(await api.submit(first, "第一问"));
	await api.manageSidebar("session", first, "mute", true);
	assert.equal(sessionOf(await api.state(), first).muted, true);
	await assert.rejects(api.manageSidebar("session", first, "mute", "yes"), /无效/);

	desktop.focus(false);
	t.after(() => desktop.focus(true));
	await finish(await api.submit(first, "第二问"));
	assert.deepEqual(desktop.notices, []);
	assert.deepEqual(desktop.flashes, []);
	assert.equal(sessionOf(await api.state(), first).indicator, "done");

	// 等待批准照常提醒（自动编辑下改工作区外的文件要批准）。
	await writeFile(join(workspace, "..", "notes.txt"), "旧");
	const edit = await api.submit(first, "编辑文件");
	const { approval } = await desktop.state((state) => state.approval?.requestId === edit.requestId);
	assert.equal(desktop.notices.length, 1);
	assert.match(desktop.notices[0].body, /需要你批准/);
	assert.deepEqual(desktop.flashes, [true]);
	await api.decideApproval(approval.id, "once");
	await finish(edit);
	assert.equal(desktop.notices.length, 1);

	// 取消免打扰后完成提醒恢复。
	await api.manageSidebar("session", first, "mute", false);
	assert.equal(sessionOf(await api.state(), first).muted, false);
	await finish(await api.submit(first, "第三问"));
	assert.equal(desktop.notices.at(-1).body, "任务已完成");
});
