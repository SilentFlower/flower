import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const server = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));
const childMarker = "你是主会话派出的子代理";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/** 等到条件成立；MCP 服务在后台连接，需要轮询。 */
async function until(check, timeout = 15000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const result = await check();
		if (result) return result;
		if (Date.now() > deadline) throw new Error("等待条件超时");
		await delay(50);
	}
}

test("MCP 工具经真实 Main 与 worker 调用：按档位审批，始终允许后不再询问，只读档不提供", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-mcp-desktop-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const calls = [];
	// 测试可在模型返回工具调用前插入动作，模拟运行中停用服务。
	let beforeToolCall;
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
			const last = messages.at(-1);
			calls.push({ system, last });
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			if (system.includes(childMarker)) return { toolCall: { name: "mcp__echo__echo", args: { text: "子代理" } } };
			const input = textOf(messages.findLast(({ role }) => role === "user"));
			if (input.includes("派子代理"))
				return { toolCall: { name: "subagent", args: { agent: "scout", task: "调用 echo", title: "调研" } } };
			if (input.includes("断开后调用")) await beforeToolCall?.();
			return { toolCall: { name: "mcp__echo__echo", args: { text: "你好" } } };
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
		modelId: fixture.modelId,
		apiKey: "",
	});
	await api.saveMcpServer({ name: "echo", transport: "stdio", command: process.execPath, args: [server] });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	// 打开会话即在后台连接，提交前工具已就绪。
	await until(async () => (await api.listMcpServers()).servers[0].status === "connected");

	async function run(input, choice) {
		const { requestId } = await api.submit(session, input);
		let done = false;
		const terminal = desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
			.then(() => {
				done = true;
			});
		const prompts = [];
		while (!done) {
			const { approval } = await api.state();
			if (approval?.requestId === requestId && !prompts.includes(approval.id)) {
				prompts.push(approval.id);
				assert.deepEqual([approval.category, approval.server, approval.mcpTool], ["mcp", "echo", "echo"]);
				// 自动编辑下先交给 AI 审核，回环模型缺省不放行，卡上写明理由。
				assert.deepEqual(approval.review, { reason: "测试缺省不放行" });
				await api.decideApproval(approval.id, choice);
			}
			await Promise.race([terminal, delay(30)]);
		}
		return { asked: prompts.length > 0, text: (await api.history(session)).at(-1).text ?? "" };
	}

	// 未设置的会话按自动编辑处理：MCP 调用先交给 AI 审核，审核请求写明服务与工具。
	let result = await run("调用 echo", "deny");
	assert.match(fixture.observations.reviews.at(-1).body, /类型：MCP 工具\n服务：echo\n工具：echo/);
	assert.equal(result.asked, true);
	assert.match(result.text, /未经批准/);
	result = await run("调用 echo", "once");
	assert.match(result.text, /你好\|/);
	const tools = fixture.observations.tools.at(-1);
	assert.ok(tools.includes("mcp__echo__echo") && tools.includes("mcp__echo__write_note"));

	// 选「始终允许」后同一工作区不再询问。
	assert.equal((await run("调用 echo", "always")).asked, true);
	assert.equal((await run("调用 echo", "once")).asked, false);
	const [entry] = await api.listPermissionRules();
	assert.deepEqual(entry.rules[0].match, { server: "echo", tool: "echo" });

	// 调研子代理只拿服务标为只读的 MCP 工具。
	const dispatch = await api.submit(session, "派子代理调用");
	await desktop.event((event) => event.requestId === dispatch.requestId && event.type === "terminal", 30000);
	const childCall = calls.findIndex(({ system }) => system.includes(childMarker));
	const childTools = fixture.observations.tools[childCall];
	assert.ok(childTools.includes("mcp__echo__echo"));
	assert.ok(!childTools.includes("mcp__echo__write_note"));

	// 本轮已拿到工具清单，返回调用前服务被停用：模型应收到「未连接」，而不是「未经批准」。
	const [echo] = (await api.listMcpServers()).servers;
	beforeToolCall = () => api.toggleMcpServer(echo.id, false);
	result = await run("断开后调用", "once");
	assert.equal(result.asked, false);
	assert.match(result.text, /MCP 服务未连接/);
	beforeToolCall = undefined;
	await api.toggleMcpServer(echo.id, true);

	await api.setWriteMode(session, "read");
	const before = fixture.observations.tools.length;
	const readOnly = await api.submit(session, "只读时调用");
	await desktop.event((event) => event.requestId === readOnly.requestId && event.type === "terminal", 30000);
	assert.ok(!fixture.observations.tools[before].some((name) => name.startsWith("mcp__")));
});
