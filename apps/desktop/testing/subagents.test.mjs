import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const childMarker = "你是主会话派出的子代理";
const delivery = "此前派出的子代理已有结果";

/** 读取消息正文；兼容字符串与分段内容。 */
function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/** 系统提示，用于区分主会话、侧边追问与子代理请求。 */
function systemOf(messages) {
	return textOf(messages.find(({ role }) => role === "system" || role === "developer"));
}

function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function until(check, timeout = 15000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const result = await check();
		if (result) return result;
		if (Date.now() > deadline) throw new Error("等待条件超时");
		await delay(30);
	}
}

/**
 * 启动工作台、配置回环模型并选好工作区。
 * @param {object} [capability] 回环模型的能力声明（如推理档位）
 * @returns 工作台、模型夹具、首个会话、工作区目录与每次模型请求的系统提示和工具清单
 */
async function setup(t, prefix, reply, capability) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const workspace = join(root, "合成工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "notes.txt"), "行动项：核对库存清单。");
	const calls = [];
	const fixture = await startMockModel({
		attachmentReply(messages) {
			// 工具清单由夹具在调用本函数前同步记录，两边按下标对应。
			const call = { system: systemOf(messages), last: messages.at(-1), messages };
			calls.push(call);
			return reply(call);
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	await desktop.state((state) => state.ready);
	await desktop.api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
		...(capability && { capability }),
	});
	desktop.choose(workspace);
	const session = await desktop.api.chooseWorkspace();
	const sessions = join(root, "profile", "local-workbench", "sessions");
	const tools = (index) => fixture.observations.tools[index];
	return { root, workspace, sessions, desktop, fixture, calls, tools, session };
}

test("推理档位：主代理按任务给子代理选档，子代理请求按模型支持的档位就近发出，父请求不受影响；子代理行带上档位", {
	timeout: 40000,
}, async (t) => {
	const { desktop, calls, fixture, session } = await setup(
		t,
		"flower-subagent-thinking-",
		({ system, last }) => {
			if (system.includes(childMarker)) return { text: "完成" };
			if (last.role === "tool") return { text: "汇总" };
			return {
				toolCall: {
					name: "subagent",
					args: {
						tasks: [
							{ agent: "scout", task: "高档任务", title: "高档", thinking: "high" },
							{ agent: "scout", task: "中档任务", title: "中档", thinking: "medium" },
							{ agent: "scout", task: "低档任务", title: "低档", thinking: "low" },
							{ agent: "scout", task: "默认任务", title: "默认" },
						],
					},
				},
			};
		},
		// 只支持关闭与高两档：中档就近取高，低档与关闭、高一样近时取低（关闭，这类模型以 none 关闭思考）。
		{ mode: "standard", levels: ["off", "high"] },
	);
	const { api } = desktop;
	const { requestId } = await api.submit(session, "按难易派四个子代理");
	assert.equal(
		(await desktop.event((event) => event.requestId === requestId && event.type === "terminal")).status,
		"succeeded",
	);
	// 夹具先记请求字段再调回复函数，两边按下标对应。
	const reasoningOf = (task) =>
		fixture.observations.requestFields[
			calls.findIndex(
				({ system, messages }) =>
					system.includes(childMarker) && textOf(messages.find(({ role }) => role === "user")).includes(task),
			)
		].reasoning;
	assert.deepEqual(["高档任务", "中档任务", "低档任务", "默认任务"].map(reasoningOf), ["high", "high", "none", "none"]);
	const parentIndex = calls.findIndex(({ system }) => !system.includes(childMarker));
	assert.equal(fixture.observations.requestFields[parentIndex].reasoning, "none");
	assert.deepEqual(
		(await api.subagents(session)).map(({ title, thinking }) => [title, thinking]),
		[
			["高档", "high"],
			["中档", "medium"],
			["低档", "low"],
			["默认", undefined],
		],
	);
});

test("前台子代理沿父会话授权、按角色收窄工具，结果回到父回复；侧边追问不能派发，不能另选模型", {
	timeout: 40000,
}, async (t) => {
	const { desktop, calls, tools, session } = await setup(t, "flower-subagent-front-", ({ system, last, messages }) => {
		if (system.includes(childMarker)) {
			if (last.role !== "tool")
				return { reasoning: ["先读取 notes.txt。"], toolCall: { name: "read_text_file", args: { path: "notes.txt" } } };
			const role = system.includes("你的角色是调研") ? "调研" : "核对";
			return { text: `${role}：${textOf(last).includes("核对库存清单") ? "行动项为核对库存清单" : "未读到"}` };
		}
		if (system.includes("当前是侧边追问")) return { text: "侧边回答" };
		if (last.role === "tool") return { text: `汇总：${textOf(last)}` };
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		if (input.includes("指定模型"))
			return { toolCall: { name: "subagent", args: { agent: "scout", task: "读取 notes.txt", model: "other-model" } } };
		return {
			toolCall: {
				name: "subagent",
				args: {
					tasks: [
						{ agent: "scout", task: "读取 notes.txt 的行动项", title: "读行动项" },
						{ agent: "reviewer", task: "核对 notes.txt 的行动项", title: "核对行动项" },
					],
				},
			},
		};
	});
	const { api } = desktop;
	const { requestId } = await api.submit(session, "请派两个子代理读取并核对行动项");
	const childTerminal = await desktop.event((event) => event.parent?.sessionId === session && event.type === "terminal");
	assert.equal(childTerminal.status, "succeeded");
	assert.equal(
		(await desktop.event((event) => event.requestId === requestId && event.type === "terminal")).status,
		"succeeded",
	);
	const [row] = await api.history(session);
	assert.match(row.text, /调研：行动项为核对库存清单/);
	assert.match(row.text, /核对：行动项为核对库存清单/);
	assert.equal(row.steps.find(({ toolName }) => toolName === "subagent").target, "派出 2 个子代理");
	// 子会话不在侧栏，推理预览仍带父会话归属送到界面，供卡片与右栏显示。
	const thoughts = desktop.updates.filter(({ kind }) => kind === "reasoning");
	assert(
		thoughts.some(
			({ text, detail, parent }) =>
				text === "先读取 notes.txt。" && detail === "先读取 notes.txt。" && parent?.sessionId === session,
		),
	);
	assert(thoughts.every(({ parent }) => parent?.childId !== session));

	const children = await api.subagents(session);
	assert.deepEqual(
		children.map(({ role, title, mode, status, requestId: parent }) => [role, title, mode, status, parent]),
		[
			["scout", "读行动项", "foreground", "succeeded", requestId],
			["reviewer", "核对行动项", "foreground", "succeeded", requestId],
		],
	);
	assert.match(children[0].result, /^调研：/);
	const childRows = await api.subagentHistory(session, children[0].childId);
	assert.equal(childRows[0].status, "succeeded");
	assert.match(childRows[0].input, /读取 notes\.txt 的行动项/);
	assert.equal(childRows[0].steps[0].target, "notes.txt");
	// 思考原文随会话保存，历史行按其前的工具调用次数给出位置，结束后仍可回看。
	assert.deepEqual(childRows[0].thoughts, [{ after: 0, text: "先读取 notes.txt。" }]);
	assert.equal(row.thoughts, undefined);
	const state = await api.state();
	assert.ok(state.sessions.every(({ id }) => !children.some(({ childId }) => childId === id)));

	// 主会话带子代理、提问、编辑与命令工具；调研、核对子代理只读（可查看命令输出）、无提问，也不能再派子代理。
	const parentIndex = calls.findIndex(({ system }) => !system.includes(childMarker));
	for (const name of ["subagent", "ask_user_question", "edit_file", "write_file", "run_command", "command_job"])
		assert.ok(tools(parentIndex).includes(name), name);
	const childIndexes = calls.flatMap(({ system }, index) => (system.includes(childMarker) ? [index] : []));
	assert.equal(childIndexes.length, 4);
	for (const index of childIndexes) {
		for (const name of ["read_text_file", "search_files", "find_files", "list_workspace", "command_job"])
			assert.ok(tools(index).includes(name), name);
		for (const name of ["write_report", "edit_file", "write_file", "run_command", "ask_user_question", "subagent"])
			assert.ok(!tools(index).includes(name), name);
	}
	assert.ok(calls.some(({ system }) => system.includes("你的角色是调研")));
	assert.ok(calls.some(({ system }) => system.includes("你的角色是核对")));

	const named = await api.submit(session, "指定模型再派一个");
	await desktop.event((event) => event.requestId === named.requestId && event.type === "terminal");
	assert.match((await api.history(session)).at(-1).text, /不允许为子代理指定模型/);
	assert.equal((await api.subagents(session)).length, 2);

	await api.openSideChat(session);
	const side = await api.submitSideChat(session, "追问一下");
	await desktop.event((event) => event.requestId === side.requestId && event.type === "terminal");
	const sideIndex = calls.findIndex(({ system }) => system.includes("当前是侧边追问"));
	// 侧边追问只读取和搜索，没有子代理、编辑与命令工具。
	for (const name of ["subagent", "edit_file", "write_file", "run_command", "command_job"])
		assert.ok(!tools(sideIndex).includes(name), name);
	assert.ok(tools(sideIndex).includes("search_files"));
});

test("后台执行子代理按父会话方式审批命令并计入派发轮，空闲时提醒，下次请求带入结果", { timeout: 40000 }, async (t) => {
	const finish = deferred();
	const { desktop, calls, session, workspace, tools } = await setup(
		t,
		"flower-subagent-back-",
		async ({ system, last, messages }) => {
			if (system.includes(childMarker)) {
				// 先跑一条命令（自动编辑下要批准，审核缺省不放行），再写报告（工作区内直接放行）。
				const results = messages.filter(({ role }) => role === "tool").length;
				if (results === 0) return { toolCall: { name: "run_command", args: { command: "node --version" } } };
				if (results === 1)
					return { toolCall: { name: "write_report", args: { markdown: "# 子代理报告\n\n依据 notes.txt" } } };
				await finish.promise;
				return { text: "报告已生成。" };
			}
			if (last.role === "tool") return { text: "已派出后台子代理。" };
			const users = messages.filter(({ role }) => role === "user").map(textOf);
			if (users.at(-1).includes("普通追问")) return { text: "普通回答" };
			if (users.some((text) => text.includes(delivery))) return { text: "已收到子代理结果。" };
			return {
				toolCall: {
					name: "subagent",
					args: { agent: "worker", task: "生成核对报告", title: "写报告", mode: "background" },
				},
			};
		},
	);
	const { api } = desktop;
	const dispatch = await api.submit(session, "请在后台生成核对报告");
	assert.equal(
		(await desktop.event((event) => event.requestId === dispatch.requestId && event.type === "terminal")).status,
		"succeeded",
	);
	const { approval } = await desktop.state((state) => state.approval?.subagent);
	const [child] = await api.subagents(session);
	assert.equal(approval.session, session);
	assert.deepEqual(approval.subagent, { childId: child.childId, role: "worker" });
	assert.equal((await api.state()).sessions.find(({ id }) => id === session).indicator, "approval");
	assert.equal(await api.decideApproval(approval.id, "once"), true);
	await until(() => calls.some(({ system, last }) => system.includes(childMarker) && last.role === "tool"));
	// 执行子代理拿到编辑与命令工具，按父会话的权限审批。
	const workerIndex = calls.findIndex(({ system }) => system.includes("你的角色是执行"));
	for (const name of ["edit_file", "write_file", "run_command", "write_report"])
		assert.ok(tools(workerIndex).includes(name), name);

	// 子代理运行期间：父会话照常收发消息，修订被拒、权限照常可改，后台任务列出该子代理。
	const plain = await api.submit(session, "普通追问");
	assert.equal(
		(await desktop.event((event) => event.requestId === plain.requestId && event.type === "terminal")).status,
		"succeeded",
	);
	await assert.rejects(api.sessionRevisionPreview(session, dispatch.requestId, "fork"), /子代理/);
	await api.setWriteMode(session, "auto");
	assert.equal((await api.turnChanges(session, dispatch.requestId)).canUndo, false);
	const { workspaceId } = (await api.state()).sessions.find(({ id }) => id === session);
	await assert.rejects(api.manageSidebar("workspace", workspaceId, "delete", 1), /子代理/);
	assert.ok((await api.state()).sessions.some(({ id }) => id === session));
	const running = (await api.backgroundTasks()).find(({ id }) => id === child.childId);
	assert.deepEqual(
		[running.kind, running.role, running.session, running.status],
		["subagent", "worker", session, "running"],
	);
	assert.equal((await api.state()).sessions.find(({ id }) => id === session).indicator, "running");

	const other = await api.newSession(session);
	await desktop.state((state) => state.selected === other);
	finish.resolve();
	await desktop.event((event) => event.sessionId === child.childId && event.type === "terminal");
	await desktop.state((state) => state.sessions.find(({ id }) => id === session).indicator === "done");
	// 父会话的子代理记录在子会话终态之后才写入，等它反映终态再核对。
	await until(async () => (await api.subagents(session))[0]?.status === "succeeded");
	const done = (await api.subagents(session))[0];
	assert.deepEqual([done.status, done.delivered, done.result], ["succeeded", false, "报告已生成。"]);
	assert.equal((await api.backgroundTasks()).find(({ id }) => id === child.childId).status, "succeeded");

	await api.selectSession(session);
	const changes = await api.turnChanges(session, dispatch.requestId);
	assert.equal(changes.files.length, 1);
	assert.equal(changes.files[0].status, "ready");
	assert.equal(await readFile(join(workspace, changes.files[0].path), "utf8"), "# 子代理报告\n\n依据 notes.txt");
	assert.equal((await api.history(session))[0].hasTurnChanges, true);

	const next = await api.submit(session, "继续处理");
	await desktop.event((event) => event.requestId === next.requestId && event.type === "terminal");
	const rows = await api.history(session);
	assert.equal(rows.at(-1).text, "已收到子代理结果。");
	assert.deepEqual(rows.at(-1).subagentResults, [child.childId]);
	assert.ok(rows.slice(0, -1).every((row) => row.subagentResults === undefined));
	assert.equal((await api.subagents(session))[0].delivered, true);

	// 派生会话不继承子代理记录，也不能控制原会话的子代理。
	const proposal = await api.sessionRevisionPreview(session, next.requestId, "fork");
	const { id: fork } = await api.applySessionRevision(session, next.requestId, "fork", proposal.revision, "", []);
	await api.selectSession(fork);
	assert.deepEqual(await api.subagents(fork), []);
	const forkRows = await api.history(fork);
	assert.equal(forkRows.length, 3);
	assert.ok(forkRows.every((row) => row.subagentResults === undefined));
	assert.ok(forkRows[0].steps.some(({ toolName }) => toolName === "subagent"));
	await assert.rejects(
		api.controlSubagent(fork, { action: "resume", childId: child.childId, message: "继续" }),
		/没有子代理/,
	);
});

test("子代理插话、停止、续跑与重启中断；删除父会话时停止并清理子会话", { timeout: 60000 }, async (t) => {
	const gates = new Map();
	const gate = (name) => {
		if (!gates.has(name)) gates.set(name, deferred());
		return gates.get(name);
	};
	const { desktop, session, sessions } = await setup(
		t,
		"flower-subagent-control-",
		async ({ system, last, messages }) => {
			const input = textOf(messages.findLast(({ role }) => role === "user"));
			if (system.includes(childMarker)) {
				if (input.includes("继续完成")) return { text: "续跑完成" };
				if (input.includes("补充要求")) return { text: "已按补充要求完成" };
				const name = input.match(/长任务[A-Z]/)?.[0];
				await gate(name).promise;
				return { text: "初步结果" };
			}
			if (last.role === "tool") return { text: "已派出。" };
			const name = input.match(/长任务[A-Z]/)?.[0];
			return { toolCall: { name: "subagent", args: { agent: "scout", task: name, title: name, mode: "background" } } };
		},
	);
	let { api } = desktop;
	const dispatch = async (name) => {
		const { requestId } = await api.submit(session, `派出${name}`);
		await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
		const child = (await api.subagents(session)).find(({ title }) => title === name);
		await desktop.event((event) => event.sessionId === child.childId && event.type === "started");
		return child.childId;
	};
	const childTerminal = (childId, after = 0) =>
		until(
			() =>
				desktop.updates
					.slice(after)
					.find(({ kind, event }) => kind === "event" && event.sessionId === childId && event.type === "terminal")?.event,
		);
	const record = async (childId) => (await api.subagents(session)).find((row) => row.childId === childId);

	const a = await dispatch("长任务A");
	await api.controlSubagent(session, {
		action: "steer",
		childId: a,
		steerId: randomUUID(),
		message: "补充要求：注明来源",
	});
	gate("长任务A").resolve();
	assert.equal((await childTerminal(a)).status, "succeeded");
	const [steered] = await api.subagentHistory(session, a);
	assert.equal(steered.steers.length, 1);
	assert.match(steered.text, /已按补充要求完成/);
	await assert.rejects(
		api.controlSubagent(session, { action: "steer", childId: a, steerId: randomUUID(), message: "" }),
		/不超过 16000 字/,
	);

	const b = await dispatch("长任务B");
	const [stopped] = await api.controlSubagent(session, { action: "stop", childId: b });
	assert.equal(stopped.childId, b);
	assert.equal((await record(b)).status, "cancelled");
	assert.equal((await api.state()).sessions.find(({ id }) => id === session).indicator, undefined);
	const mark = desktop.updates.length;
	await api.controlSubagent(session, { action: "resume", childId: b, message: "继续完成" });
	assert.equal((await childTerminal(b, mark)).status, "succeeded");
	// 运行时在子会话终态事件之后才提交父会话的子代理记录（不另发事件），等记录写入后再核对结果。
	await until(async () => (await record(b))?.status === "succeeded");
	assert.equal((await record(b)).result, "续跑完成");

	const c = await dispatch("长任务C");
	await desktop.restart();
	await desktop.state((state) => state.ready);
	({ api } = desktop);
	await api.selectSession(session);
	assert.equal((await record(c)).status, "interrupted");
	assert.ok(!(await api.backgroundTasks()).some(({ id, status }) => id === c && status === "running"));
	await api.controlSubagent(session, { action: "resume", childId: c, message: "继续完成" });
	assert.equal((await childTerminal(c)).status, "succeeded");

	const d = await dispatch("长任务D");
	await api.manageSidebar("session", session, "delete");
	assert.equal(
		(await api.state()).sessions.some(({ id }) => id === session),
		false,
	);
	for (const id of [session, a, b, c, d]) await assert.rejects(stat(join(sessions, `${id}.json`)), { code: "ENOENT" });
});

test("删除父会话时停止等待内未结束的子代理，在其终态写盘后再清理一次记录", { timeout: 30000 }, async (t) => {
	const { desktop, session, sessions } = await setup(t, "flower-subagent-retire-", () => ({ text: "已回复。" }));
	const { api } = desktop;
	const { requestId } = await api.submit(session, "先回复一次");
	await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
	// 构造一个停止等待返回后仍在运行的子代理：父快照记有它，Main 收到过它的开始事件。
	const child = randomUUID();
	const parentFile = join(sessions, `${session}.json`);
	const childFile = join(sessions, `${child}.json`);
	const link = { sessionId: session, runId: randomUUID(), toolCallId: "call-late", childId: child, role: "scout" };
	const snapshot = JSON.parse(await readFile(parentFile, "utf8"));
	await writeFile(parentFile, JSON.stringify({ ...snapshot, subagents: [{ link, task: "迟到", mode: "background" }] }));
	const event = (type, extra = {}) =>
		desktop.injectWorkerMessage({
			protocol: 1,
			kind: "event",
			event: { type, sessionId: child, requestId: link.runId, runId: link.runId, at: Date.now(), parent: link, ...extra },
		});
	event("started");
	await desktop.state((state) => state.sessions.find(({ id }) => id === session)?.indicator === "running");
	await api.manageSidebar("session", session, "delete");
	assert.equal(
		(await api.state()).sessions.some(({ id }) => id === session),
		false,
	);
	await assert.rejects(stat(parentFile), { code: "ENOENT" });
	// 子代理随后进入终态：收尾提交重新写出父、子记录，Main 在终态后再清理一次。
	await writeFile(parentFile, JSON.stringify(snapshot));
	await writeFile(childFile, JSON.stringify({ parent: link }));
	event("terminal", { status: "cancelled" });
	await until(async () => {
		const left = await Promise.all(
			[parentFile, childFile].map((file) =>
				stat(file).then(
					() => true,
					() => false,
				),
			),
		);
		return !left.some(Boolean);
	});
});

test("自动化计划提供子代理工具，但不能以后台方式派发", { timeout: 30000 }, async (t) => {
	const { desktop, calls, tools } = await setup(t, "flower-subagent-automation-", ({ system, last }) => {
		if (system.includes(childMarker)) return { text: "子任务完成" };
		if (last.role === "tool") return { text: `回执：${textOf(last)}` };
		return { toolCall: { name: "subagent", args: { agent: "scout", task: "检查工作区", mode: "background" } } };
	});
	const { api } = desktop;
	const workspaceId = (await api.state()).draft.workspaceId;
	const planId = await api.saveAutomation(undefined, {
		title: "后台派发",
		workspaceId,
		prompt: "检查工作区",
		frequency: "daily",
		time: "12:01",
		weekday: 0,
		writeMode: "read",
	});
	const run = await api.runAutomation(planId);
	assert.equal(
		(await desktop.event((event) => event.type === "terminal" && event.sessionId === run)).status,
		"succeeded",
	);
	assert.ok(tools(0).includes("subagent"));
	assert.ok(!calls.some(({ system }) => system.includes(childMarker)));
	assert.deepEqual(await api.subagents(run), []);
	assert.match((await api.history(run))[0].text, /^回执：/);
});
