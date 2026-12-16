import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const childMarker = "你是主会话派出的子代理";
const compound = `node -e "console.log('第一段')" && node -e "console.log('第二段')"`;
const server = `import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
const server = createServer((_request, response) => response.end("pong"));
server.listen(0, "127.0.0.1", () => {
	writeFileSync(process.argv[2], String(process.pid));
	console.log("PORT=" + server.address().port);
});
`;

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function until(check, timeout = 10000) {
	const deadline = Date.now() + timeout;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("等待超时");
		await delay(50);
	}
}

/**
 * 模型按用户消息里的关键词调用一个工具，拿到工具结果后原样回复。子代理按任务调用命令。
 * @param {object[]} messages 请求消息
 * @returns {object} 模型回复
 */
function reply(messages) {
	const last = messages.at(-1);
	if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
	const system = textOf(messages.find(({ role }) => role === "system"));
	const prompt = textOf(messages.findLast(({ role }) => role === "user"));
	if (system.includes(childMarker)) return { toolCall: { name: "run_command", args: { command: "npm test" } } };
	const outsideEdit = /编辑工作区外 (\S+)/.exec(prompt);
	if (outsideEdit)
		return {
			toolCall: {
				name: "edit_file",
				args: { path: outsideEdit[1], edits: [{ oldText: "旧内容", newText: "新内容\n追加一行" }] },
			},
		};
	if (prompt.includes("编辑文件"))
		return {
			toolCall: {
				name: "edit_file",
				args: { path: "notes.txt", edits: [{ oldText: "旧内容", newText: "新内容\n追加一行" }] },
			},
		};
	if (prompt.includes("运行测试")) return { toolCall: { name: "run_command", args: { command: "npm test" } } };
	if (prompt.includes("运行复合命令")) return { toolCall: { name: "run_command", args: { command: compound } } };
	const outside = /写到工作区外 (\S+)/.exec(prompt);
	if (outside) return { toolCall: { name: "write_file", args: { path: outside[1], content: "外部内容" } } };
	if (prompt.includes("启动服务"))
		return { toolCall: { name: "run_command", args: { command: "node server.mjs server.pid", background: true } } };
	const read = /读取输出 ([\da-f]{8})/.exec(prompt);
	if (read) return { toolCall: { name: "command_job", args: { action: "read", id: read[1] } } };
	if (prompt.includes("派执行子代理"))
		return { toolCall: { name: "subagent", args: { agent: "worker", task: "跑测试", title: "跑测试" } } };
	return { text: "好的。" };
}

async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-edit-command-"));
	const workspace = join(root, "工作区");
	const other = join(root, "另一工作区");
	for (const folder of [workspace, other]) {
		await mkdir(folder);
		await writeFile(
			join(folder, "package.json"),
			JSON.stringify({ name: "fixture", private: true, scripts: { test: "node -e \"console.log('测试通过')\"" } }),
		);
		await writeFile(join(folder, "server.mjs"), server);
	}
	const fixture = await startMockModel({ attachmentReply: reply });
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
	});
	desktop.choose(workspace);
	const session = await desktop.api.chooseWorkspace();
	return { root, workspace, other, desktop, session, fixture };
}

/** 提交一条消息，出现审批卡时交给 decide 处理。返回请求、最终回复与见到的审批卡。 */
async function run(desktop, session, input, decide = () => "once") {
	const { api } = desktop;
	const { requestId } = await api.submit(session, input);
	let done = false;
	const terminal = desktop
		.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
		.then((event) => {
			done = true;
			return event;
		});
	const approvals = [];
	while (!done) {
		const { approval } = await api.state();
		if (approval?.requestId === requestId || (approval?.subagent && approval.session === session)) {
			approvals.push(approval);
			const [choice, prefix] = [].concat(decide(approval));
			await api.decideApproval(approval.id, choice, prefix);
		}
		await Promise.race([terminal, delay(30)]);
	}
	assert.equal((await terminal).status, "succeeded");
	const rows = await api.history(session);
	return { requestId, approvals, row: rows.find((row) => row.requestId === requestId) };
}

test("编辑：工作区外的编辑审批卡带改动摘要；工作区内编辑不询问，变更卡逐字节撤销，之后手动修改的文件跳过", {
	timeout: 60000,
}, async (t) => {
	const { desktop, session, workspace, root } = await setup(t);
	const { api } = desktop;
	const outside = join(root, "外部", "notes.txt");
	await mkdir(dirname(outside), { recursive: true });
	await writeFile(outside, "标题\n旧内容\n");
	const asked = await run(desktop, session, `编辑工作区外 ${outside}`);
	assert.equal(asked.approvals.length, 1);
	const [approval] = asked.approvals;
	assert.deepEqual(
		[approval.category, approval.operation, approval.added, approval.removed, approval.remember],
		["write", "edit", 2, 1, "path"],
	);
	assert.equal(approval.preview, "@@ 第 2 行 @@\n- 旧内容\n+ 新内容\n+ 追加一行");
	assert.equal(await readFile(outside, "utf8"), "标题\n新内容\n追加一行\n");

	const path = join(workspace, "notes.txt");
	const original = Buffer.from("﻿标题\r\n旧内容\r\n结尾\r\n");
	await writeFile(path, original);
	const first = await run(desktop, session, "编辑文件");
	assert.equal(first.approvals.length, 0);
	assert.equal(await readFile(path, "utf8"), "﻿标题\r\n新内容\r\n追加一行\r\n结尾\r\n");
	assert.equal(first.row.hasTurnChanges, true);
	assert.deepEqual(
		first.row.steps.map(({ toolName, target }) => [toolName, target]),
		[["edit_file", "notes.txt"]],
	);
	const listed = await api.turnChanges(session, first.requestId);
	assert.deepEqual(listed, { files: [{ path: "notes.txt", kind: "edit", status: "ready" }], canUndo: true });
	const undone = await api.undoTurnChanges(session, first.requestId, ["notes.txt"]);
	assert.equal(undone.undone, 1);
	assert.deepEqual(await readFile(path), original);
	// 恢复副本在资料目录的「撤销恢复」下，工作区里不留 .flower-撤销-*；只能打开或复制变更记录里列出的目录。
	const [restored] = undone.files;
	assert.equal(await readFile(restored.recoveryPath, "utf8"), "\ufeff标题\r\n新内容\r\n追加一行\r\n结尾\r\n");
	assert.equal(basename(dirname(restored.recovery)), "撤销恢复");
	assert.deepEqual(
		(await readdir(workspace)).filter((name) => name.startsWith(".flower-撤销-")),
		[],
	);
	await api.turnRecovery(session, first.requestId, restored.recovery, "open");
	assert.equal(desktop.openedPaths.at(-1), restored.recovery);
	await api.turnRecovery(session, first.requestId, restored.recovery, "copy");
	assert.equal(desktop.clipboardWrites.at(-1).text, restored.recovery);
	await assert.rejects(api.turnRecovery(session, first.requestId, workspace, "open"), /恢复位置无效/);
	await assert.rejects(api.turnRecovery(session, first.requestId, restored.recovery, "delete"), /恢复位置无效/);

	// 再编辑一次，之后手动修改：撤销时保留手动修改。
	const second = await run(desktop, session, "编辑文件");
	await writeFile(path, "用户手动改过");
	const kept = await api.undoTurnChanges(session, second.requestId);
	assert.equal(kept.undone, 0);
	assert.equal(kept.files[0].status, "changed");
	assert.equal(await readFile(path, "utf8"), "用户手动改过");
});

test("自动编辑档：编辑不询问，命令询问；始终允许 npm test 后同一工作区不再询问，另一工作区仍询问", {
	timeout: 60000,
}, async (t) => {
	const { desktop, session, workspace, other } = await setup(t);
	const { api } = desktop;
	await writeFile(join(workspace, "notes.txt"), "旧内容\n");
	const edited = await run(desktop, session, "编辑文件");
	assert.equal(edited.approvals.length, 0);
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), "新内容\n追加一行\n");
	const tested = await run(desktop, session, "运行测试", () => "always");
	assert.equal(tested.approvals.length, 1);
	const [command] = tested.approvals;
	assert.deepEqual([command.category, command.command, command.prefixes[1]], ["command", "npm test", "npm test"]);
	assert.match(tested.row.text, /退出码 0 · 用时 [\d.]+ 秒 · 编号 [\da-f]{8}[\s\S]*测试通过/);
	// 命令步骤带退出码说明，重启前后的历史都从工具结果第一行取。
	assert.match(tested.row.steps[0].note, /^退出码 0 · 用时/);
	assert.equal(tested.row.steps[0].target, "npm test");
	assert.equal((await run(desktop, session, "运行测试")).approvals.length, 0);
	desktop.choose(other);
	const elsewhere = await api.chooseWorkspace();
	assert.equal((await run(desktop, elsewhere, "运行测试")).approvals.length, 1);
});

test("复合命令按完整命令记住：本会话内同一命令不再询问，规则页不新增规则", { timeout: 60000 }, async (t) => {
	const { desktop, session } = await setup(t);
	const { api } = desktop;
	await api.setWriteMode(session, "auto");
	const first = await run(desktop, session, "运行复合命令", () => "session");
	assert.equal(first.approvals.length, 1);
	const [approval] = first.approvals;
	assert.equal(approval.remember, "command");
	// 复合命令没有前缀选项，界面无法按前缀放行后面拼接的命令。
	assert.equal(approval.prefixes, undefined);
	assert.match(first.row.text, /第二段/);
	const second = await run(desktop, session, "运行复合命令");
	assert.equal(second.approvals.length, 0);
	assert.deepEqual(await api.listPermissionRules(), []);
	// 简单命令仍按前缀询问。
	assert.equal((await run(desktop, session, "运行测试")).approvals[0].remember, "prefix");
});

test("工作区外写入按固定位置记住：同一路径不再询问，其他位置仍询问", { timeout: 60000 }, async (t) => {
	const { desktop, session, root } = await setup(t);
	const { api } = desktop;
	await api.setWriteMode(session, "auto");
	const target = join(root, "外部", "a.txt");
	const first = await run(desktop, session, `写到工作区外 ${target}`, () => "always");
	assert.equal(first.approvals[0].remember, "path");
	assert.equal(await readFile(target, "utf8"), "外部内容");
	const [entry] = await api.listPermissionRules();
	assert.deepEqual(
		entry.rules.map(({ category, match }) => [category, match]),
		[["write", { path: target }]],
	);
	assert.equal((await run(desktop, session, `写到工作区外 ${target}`)).approvals.length, 0);
	assert.equal((await run(desktop, session, `写到工作区外 ${join(root, "外部", "b.txt")}`)).approvals.length, 1);
});

test("运行中切换权限：等待中的审批按新档位重新裁决", { timeout: 60000 }, async (t) => {
	const { desktop, session, root } = await setup(t);
	const { api } = desktop;
	/** 提交后等到审批卡出现，返回请求与审批。 */
	const pending = async (input) => {
		const { requestId } = await api.submit(session, input);
		const { approval } = await desktop.state((state) => state.approval?.requestId === requestId);
		return { requestId, approval };
	};
	const finished = (requestId) =>
		desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
	const reply = async (requestId) => (await api.history(session)).find((row) => row.requestId === requestId).text;

	// 命令等待中再选一次自动编辑：命令仍要批准；切到完全访问：自动放行。
	const command = await pending("运行测试");
	await api.setWriteMode(session, "auto");
	assert.equal((await api.state()).approval?.id, command.approval.id);
	await api.setWriteMode(session, "full");
	assert.equal((await finished(command.requestId)).status, "succeeded");
	assert.match(await reply(command.requestId), /测试通过/);

	// 切到只读：按只读拒绝，模型收到只读说明。
	await api.setWriteMode(session, "auto");
	const denied = await pending("运行测试");
	await api.setWriteMode(session, "read");
	await finished(denied.requestId);
	assert.match(await reply(denied.requestId), /只读/);

	// 工作区外写入等待中切到完全访问：放行写入。
	await api.setWriteMode(session, "auto");
	const target = join(root, "外部", "切换.txt");
	const write = await pending(`写到工作区外 ${target}`);
	assert.equal(write.approval.category, "write");
	await api.setWriteMode(session, "full");
	await finished(write.requestId);
	assert.equal(await readFile(target, "utf8"), "外部内容");
	assert.equal((await api.state()).approval, undefined);
});

test("后台命令：启动本地服务后模型读取输出，右栏可见可停止，删除会话后进程结束", { timeout: 60000 }, async (t) => {
	const { desktop, session, workspace } = await setup(t);
	const { api } = desktop;
	await api.setWriteMode(session, "full");
	const started = await run(desktop, session, "启动服务");
	assert.equal(started.approvals.length, 0);
	const [, id] = /编号 ([\da-f]{8})/.exec(started.row.text);
	const [, port] = /PORT=(\d+)/.exec(started.row.text);
	assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "pong");
	const pid = Number(await readFile(join(workspace, "server.pid"), "utf8"));
	const read = await run(desktop, session, `读取输出 ${id}`);
	assert.match(read.row.text, /运行中 · 已运行 [\d.]+ 秒 · 编号 [\da-f]{8} · 输出第 0–\d+ 字节[\s\S]*PORT=/);
	const row = (await api.backgroundTasks()).find((task) => task.id === id);
	assert.deepEqual([row.kind, row.session, row.status, row.cancellable], ["shell", session, "running", true]);
	assert.equal(row.input, "node server.mjs server.pid");
	assert.match(row.result, /^PORT=\d+$/);
	// 只有后台命令未完成时关窗：确认框写明后台命令会被结束（不会显示为已中断）；这里选择取消。
	desktop.confirm(1);
	desktop.requestClose();
	await until(() => desktop.prompts.some(({ message }) => message === "还有 1 个任务未完成"));
	assert.equal(desktop.prompts.at(-1).detail, "关闭后运行中的后台命令会被结束。");
	await api.stopShellJob(session, id);
	await until(() => !alive(pid));
	assert.equal((await api.backgroundTasks()).find((task) => task.id === id).status, "stopped");

	// 删除会话时结束它的后台命令。
	await run(desktop, session, "启动服务");
	const again = Number(await readFile(join(workspace, "server.pid"), "utf8"));
	assert.notEqual(again, pid);
	assert.equal(alive(again), true);
	await api.manageSidebar("session", session, "delete");
	await until(() => !alive(again));
	assert.equal((await api.backgroundTasks()).filter((task) => task.kind === "shell").length, 0);
});

test("执行子代理运行命令时审批显示在父会话，结果计入父会话", { timeout: 60000 }, async (t) => {
	const { desktop, session } = await setup(t);
	const result = await run(desktop, session, "派执行子代理");
	assert.equal(result.approvals.length, 1);
	const [approval] = result.approvals;
	assert.deepEqual(
		[approval.session, approval.category, approval.command, approval.subagent.role],
		[session, "command", "npm test", "worker"],
	);
	const [child] = await desktop.api.subagents(session);
	assert.match(child.result, /退出码 0/);
});
