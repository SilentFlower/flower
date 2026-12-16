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
 * 启动工作台并选好工作区。模型对每条新消息调用一次工具（缺省 write_report），拿到工具结果后原样回复。
 * @param {object} t 测试上下文
 * @param {{name: string, args: object}} [toolCall] 每条消息调用的工具
 */
async function setup(t, toolCall = { name: "write_report", args: { markdown: "# 核对报告\n\n结论：一致。" } }) {
	const root = await mkdtemp(join(tmpdir(), "flower-permission-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
			return { toolCall };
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

/**
 * 提交一条消息；需要审批时按 choice 处理，并核对审批卡的类别与记住方式。返回最终回复、是否出现过审批卡与卡片。
 * @param {object} desktop 工作台
 * @param {string} session 会话
 * @param {string} choice 审批选择
 * @param {{category: string, remember: string}} [expected] 审批卡应有的类别与记住方式
 */
async function run(desktop, session, choice, expected = { category: "write", remember: "workspace" }) {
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
	let card;
	while (!done) {
		const { approval } = await api.state();
		if (approval?.requestId === requestId) {
			asked = true;
			card = approval;
			assert.equal(approval.category, expected.category);
			assert.equal(approval.remember, expected.remember);
			await api.decideApproval(approval.id, choice);
		}
		await Promise.race([terminal, delay(30)]);
	}
	assert.equal((await terminal).status, "succeeded");
	return { asked, card, text: (await api.history(session)).at(-1).text ?? "" };
}

const reports = async (workspace) =>
	(await readdir(workspace)).filter((name) => name.startsWith("Flower-分析-")).length;

test("三档下 write_report：只读拒绝，自动编辑和完全访问放行；「请求批准」已删除，选择它被拒", {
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
	for (const mode of ["auto", "full"]) {
		await api.setWriteMode(session, mode);
		result = await run(desktop, session, "deny");
		assert.equal(result.asked, false, mode);
	}
	assert.equal(await reports(workspace), 2);
	await assert.rejects(api.setWriteMode(session, "ask"), /无效的会话权限选择/);
	await assert.rejects(api.setWriteMode(session, "everything"), /无效的会话权限选择/);
});

test("命令：本会话允许只在本会话生效，始终允许作用于工作区，删除规则后恢复询问；AI 审核没有放行时卡片写明理由", {
	timeout: 60000,
}, async (t) => {
	const command = { category: "command", remember: "prefix" };
	const { desktop, session } = await setup(t, { name: "run_command", args: { command: "node --version" } });
	const { api } = desktop;
	const first = await run(desktop, session, "session", command);
	assert.equal(first.asked, true);
	// 回环模型的审核缺省不放行：照旧出卡，卡上带理由。
	assert.deepEqual(first.card.review, { reason: "测试缺省不放行" });
	assert.equal((await run(desktop, session, "once", command)).asked, false);
	assert.deepEqual((await api.listPermissionRules()).length, 0);

	const second = await api.newSession(session);
	assert.equal((await run(desktop, second, "always", command)).asked, true);
	const [entry] = await api.listPermissionRules();
	assert.deepEqual(
		entry.rules.map(({ category, decision }) => ({ category, decision })),
		[{ category: "command", decision: "allow" }],
	);
	const third = await api.newSession(second);
	assert.equal((await run(desktop, third, "once", command)).asked, false);
	assert.equal(await api.deletePermissionRule(entry.id, entry.rules[0].id), true);
	assert.equal((await run(desktop, third, "once", command)).asked, true);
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
