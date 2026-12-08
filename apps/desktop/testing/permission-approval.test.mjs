import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { approveWorkspace } from "../workbench/workspace.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/**
 * 启动工作台并选好工作区。模型对每条新消息调用一次 write_report，拿到工具结果后原样回复。
 */
async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-permission-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
			return { toolCall: { name: "write_report", args: { markdown: "# 核对报告\n\n结论：一致。" } } };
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
	});
	desktop.choose(workspace);
	const session = await desktop.api.chooseWorkspace();
	const profile = join(root, "profile", "local-workbench");
	return { desktop, workspace, session, profile };
}

/** 提交一条消息；需要审批时按 choice 处理。返回最终回复与是否出现过审批卡。 */
async function run(desktop, session, choice) {
	const { api } = desktop;
	const { requestId } = await api.submit(session, "生成核对报告");
	let done = false;
	const terminal = desktop
		.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
		.then((event) => {
			done = true;
			return event;
		});
	let asked = false;
	while (!done) {
		const { approval } = await api.state();
		if (approval?.requestId === requestId) {
			asked = true;
			assert.equal(approval.category, "write");
			assert.equal(approval.remember, "workspace");
			await api.decideApproval(approval.id, choice);
		}
		await Promise.race([terminal, delay(30)]);
	}
	assert.equal((await terminal).status, "succeeded");
	return { asked, text: (await api.history(session)).at(-1).text ?? "" };
}

const reports = async (workspace) =>
	(await readdir(workspace)).filter((name) => name.startsWith("Flower-分析-")).length;

test("四档下 write_report 与升级前一致：只读拒绝，请求批准询问，自动编辑和完全访问放行", {
	timeout: 60000,
}, async (t) => {
	const { desktop, workspace, session } = await setup(t);
	const { api } = desktop;
	// 未设置的会话按「自动编辑」处理。
	assert.equal((await api.state()).writeMode, "auto");
	await api.setWriteMode(session, "read");
	let result = await run(desktop, session, "once");
	assert.equal(result.asked, false);
	assert.match(result.text, /只读/);
	assert.equal(await reports(workspace), 0);
	await api.setWriteMode(session, "ask");
	result = await run(desktop, session, "deny");
	assert.equal(result.asked, true);
	assert.match(result.text, /未经批准/);
	result = await run(desktop, session, "once");
	assert.equal(result.asked, true);
	assert.equal(await reports(workspace), 1);
	for (const mode of ["auto", "full"]) {
		await api.setWriteMode(session, mode);
		result = await run(desktop, session, "deny");
		assert.equal(result.asked, false, mode);
	}
	assert.equal(await reports(workspace), 3);
	await assert.rejects(api.setWriteMode(session, "everything"), /无效的会话权限选择/);
});

test("本会话允许只在本会话生效，始终允许作用于工作区，删除规则后恢复询问", { timeout: 60000 }, async (t) => {
	const { desktop, session } = await setup(t);
	const { api } = desktop;
	await api.setWriteMode(session, "ask");
	assert.equal((await run(desktop, session, "session")).asked, true);
	assert.equal((await run(desktop, session, "once")).asked, false);
	assert.deepEqual((await api.listPermissionRules()).length, 0);

	const second = await api.newSession(session);
	assert.equal((await run(desktop, second, "always")).asked, true);
	const [entry] = await api.listPermissionRules();
	assert.deepEqual(
		entry.rules.map(({ category, match, decision }) => ({ category, match, decision })),
		[{ category: "write", match: { scope: "workspace" }, decision: "allow" }],
	);
	const third = await api.newSession(second);
	assert.equal((await run(desktop, third, "once")).asked, false);
	assert.equal(await api.deletePermissionRule(entry.id, entry.rules[0].id), true);
	assert.equal((await run(desktop, third, "once")).asked, true);
	assert.equal(await api.decideApproval("not-a-request", "everything"), false);
});

test("拒绝规则在完全访问下仍生效；规则文件损坏时放行降级为询问", { timeout: 60000 }, async (t) => {
	const { desktop, session, profile, workspace } = await setup(t);
	const { api } = desktop;
	await api.setWriteMode(session, "full");
	// 工作区在会话收到第一条消息后才登记，规则页只列出已登记的工作区。
	assert.equal((await run(desktop, session, "once")).asked, false);
	assert.equal(await reports(workspace), 1);
	const workspaceId = (await approveWorkspace(workspace)).id;
	await assert.rejects(
		api.addPermissionRule(workspaceId, { category: "write", match: { scope: "workspace" }, decision: "allow" }),
		/只能添加拒绝规则/,
	);
	const rule = await api.addPermissionRule(workspaceId, {
		category: "write",
		match: { scope: "workspace" },
		decision: "deny",
	});
	let result = await run(desktop, session, "once");
	assert.equal(result.asked, false);
	assert.match(result.text, /未经批准/);
	assert.equal(await reports(workspace), 1);
	await api.deletePermissionRule(workspaceId, rule.id);

	await writeFile(join(profile, "permission-rules.json"), "{");
	result = await run(desktop, session, "once");
	assert.equal(result.asked, true);
	assert.equal(await reports(workspace), 2);
});
