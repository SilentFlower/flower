import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function text(message) {
	return typeof message.content === "string"
		? message.content
		: (message.content ?? []).map((part) => part.text ?? "").join("\n");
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
 * 启动带回环模型的桌面：按队列给出 memory 工具调用，工具结果之后回一句话，并记下系统提示与工具回执。
 * @param {import("node:test").TestContext} t 测试上下文
 * @param {object} [options] 回环模型的额外选项
 * @returns {Promise<object>} 桌面、接口、提问函数与观察记录
 */
async function setup(t, options = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-memory-desktop-"));
	const workspace = join(root, "工作区甲");
	const other = join(root, "工作区乙");
	await mkdir(workspace);
	await mkdir(other);
	const systems = [];
	const receipts = [];
	const calls = [];
	const fixture = await startMockModel({
		...options,
		attachmentReply(messages) {
			systems.push(text(messages.find(({ role }) => role === "system") ?? { content: "" }));
			const last = messages.at(-1);
			if (last.role === "tool") {
				receipts.push(text(last));
				return { text: "已处理记忆。" };
			}
			const next = calls.shift();
			return next ? { toolCall: { name: "memory", args: next } } : { text: "已回答。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: "local-test",
		apiKey: "",
		capability: { mode: "none", contextWindow: "65536", levels: [] },
	});
	const ask = async (id, input, call) => {
		if (call) calls.push(call);
		if ((await api.state()).selected !== id) await api.selectSession(id);
		const { requestId } = await api.submit(id, input);
		const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
		assert.equal(terminal.status, "succeeded", terminal.failure?.message);
		return systems.at(-1);
	};
	return { root, workspace, other, desktop, api, fixture, systems, receipts, calls, ask };
}

test("记忆：资料与偏好带编号进系统提示，对话中按明确要求写入，搜索与读取限本工作区", { timeout: 120000 }, async (t) => {
	const { workspace, other, desktop, api, fixture, receipts, calls, ask } = await setup(t);
	desktop.choose(workspace);
	const first = await api.chooseWorkspace();

	// 缺省开启：没有内容时只多 memory 工具与一行使用说明。
	const empty = await ask(first, "第一问");
	assert.match(empty, /memory 工具：/);
	assert.doesNotMatch(empty, /【个人资料】|【记住的偏好】/);
	assert(fixture.observations.tools.at(-1).includes("memory"));
	assert.equal((await api.contextUsage(first)).memory, undefined);

	const page = await api.memoryState();
	assert.equal(page.enabled, true);
	const workspaceId = page.workspaces.find(({ current }) => current).workspaceId;
	await api.saveMemoryProfile({ name: "小王", role: "财务" });
	await api.saveMemoryPreference({ scope: "global", text: "回答用中文" });
	await api.saveMemoryPreference({ scope: "workspace", workspaceId, text: "金额用万元" });
	await assert.rejects(api.saveMemoryPreference({ scope: "global", text: "密码：hunter2" }), /像是密码/);
	const filled = await ask(first, "第二问");
	assert.match(
		filled,
		/【个人资料】\n称呼：小王\n岗位：财务\n\n【记住的偏好】[^\n]*\n- w1（本工作区）金额用万元\n- g1（全局）回答用中文/,
	);
	assert.deepEqual((await api.contextUsage(first)).memory, { profile: true, preferences: 2 });

	// 用户明确说「记住」：保存为本工作区偏好，记忆页随之出现。
	await ask(first, "记住以后日期写全，比如 2026-12-15", {
		action: "save",
		text: "日期写全",
		evidence: "记住以后日期写全",
	});
	assert.match(receipts.at(-1), /已保存为 w2（本工作区）：日期写全/);
	const saved = (await api.memoryState()).workspaces.find(({ current }) => current);
	assert.deepEqual(
		saved.entries.map(({ entry, text }) => [entry, text]),
		[
			["w1", "金额用万元"],
			["w2", "日期写全"],
		],
	);
	// 没有「记住」类字眼、或证据不是本轮原话时拒绝。
	await ask(first, "以后表格加合计行", { action: "save", text: "表格加合计行", evidence: "以后表格加合计行" });
	assert.match(receipts.at(-1), /未修改记忆：用户本轮没有明确要求记住或忘记/);
	await ask(first, "记住这个", { action: "save", text: "表格加合计行", evidence: "表格加合计行" });
	assert.match(receipts.at(-1), /未修改记忆/);
	// 忘记：按编号删除。
	await ask(first, "忘记日期那条", { action: "forget", entry: "w2", evidence: "忘记日期那条" });
	assert.match(receipts.at(-1), /已删除 w2：日期写全/);
	assert.equal((await api.memoryState()).workspaces.find(({ current }) => current).entries.length, 1);

	// 同一工作区的另一个会话能搜到、读到；其他工作区搜不到。
	const second = await api.newSession(first);
	await ask(second, "核对预算表 B7 的差额");
	await ask(second, "第三问", { action: "search", query: "预算表" });
	const found = JSON.parse(receipts.at(-1));
	assert.deepEqual(found.results, []);
	await ask(first, "上次那个预算表怎么样了", { action: "search", query: "预算表" });
	const hit = JSON.parse(receipts.at(-1)).results;
	assert.equal(hit.length, 1);
	assert.equal(hit[0].conversation, second);
	assert.equal(hit[0].source, "原文");
	await ask(first, "接着上次那个", { action: "read", conversation: second });
	const read = JSON.parse(receipts.at(-1));
	assert.equal(read.source, "最近几轮原文");
	assert.match(read.content, /用户：核对预算表 B7 的差额/);
	desktop.choose(other);
	const away = await api.chooseWorkspace();
	await ask(away, "找预算表", { action: "search", query: "预算表" });
	assert.deepEqual(JSON.parse(receipts.at(-1)).results, []);
	await ask(away, "读那个", { action: "read", conversation: second });
	assert.match(receipts.at(-1), /本工作区没有这个会话/);
	// 其他工作区只带全局偏好。
	assert.doesNotMatch(await ask(away, "第四问"), /金额用万元/);

	// 侧边追问只能查看。
	await api.selectSession(first);
	await api.openSideChat(first);
	await desktop.state((state) => state.sideChats.length === 1);
	calls.push({ action: "save", text: "侧边的偏好", evidence: "记住侧边的偏好" });
	const { requestId } = await api.submitSideChat(first, "记住侧边的偏好");
	await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
	assert.match(receipts.at(-1), /侧边追问只能查看记忆/);

	// 关掉后不带记忆、不给工具。
	await api.setMemoryEnabled(false);
	const off = await ask(first, "关掉之后");
	assert.doesNotMatch(off, /memory 工具|【个人资料】|【记住的偏好】/);
	assert.equal(fixture.observations.tools.at(-1).includes("memory"), false);
	assert.equal((await api.contextUsage(first)).memory, undefined);

	// 重启后视图随初始化下发。
	await api.setMemoryEnabled(true);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.match(await ask(first, "重启后"), /- w1（本工作区）金额用万元/);
});

test("会话摘要：重启后补做与增量覆盖，删除、重新打开与删除会话后不再整理，按所选模型发请求", {
	timeout: 180000,
}, async (t) => {
	let count = 0;
	const { workspace, root, desktop, api, fixture, receipts, ask } = await setup(t, {
		memoryReply: async () => ({ text: `摘要${++count}` }),
		usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
	});
	const memoryCalls = () => fixture.observations.memory;
	const restart = async () => {
		await desktop.restart();
		await desktop.state((state) => state.ready);
	};
	const page = async () => (await api.memoryState()).workspaces.find(({ current }) => current);
	desktop.choose(workspace);
	const first = await api.chooseWorkspace();
	await ask(first, "核对预算表 B7");
	await ask(first, "差额是 37");
	// 空闲计时 5 分钟，测试中不等待；重启后补做。
	assert.equal(memoryCalls().length, 0);
	await restart();
	await until(() => memoryCalls().length === 1);
	assert.match(memoryCalls()[0].body, /用户：核对预算表 B7[\s\S]*用户：差额是 37/);
	assert.doesNotMatch(memoryCalls()[0].body, /previous_summary/);
	assert.equal(memoryCalls()[0].reasoning, null);
	const summarized = await until(async () => (await page()).summaries.length === 1 && (await page()).summaries);
	assert.deepEqual(
		summarized.map(({ session, content }) => [session, content]),
		[[first, "摘要1"]],
	);
	// 摘要写好后顺带发一次归纳请求（缺省不归纳），同样计入整理次数与 tokens。
	await until(() => fixture.observations.learns.length === 1);
	const stats = await until(async () => {
		const value = (await api.memoryState()).stats;
		return value.calls === 2 && value;
	});
	assert.deepEqual(stats, { calls: 2, tokens: 240 });

	// 新会话按摘要找到并读取。
	const second = await api.newSession(first);
	await ask(second, "接着上次那个", { action: "search", query: "预算表" });
	const [hit] = JSON.parse(receipts.at(-1)).results;
	assert.deepEqual([hit.conversation, hit.source], [first, "摘要"]);
	await ask(second, "读一下", { action: "read", conversation: first });
	assert.equal(JSON.parse(receipts.at(-1)).content, "摘要1");

	// 有新消息后增量覆盖：旧摘要加之后的新对话。
	await ask(first, "补充：结论已发邮件");
	await restart();
	await until(() => memoryCalls().length === 3);
	const incremental = memoryCalls().find(({ body }) => body.includes("previous_summary"));
	assert.match(incremental.body, /<previous_summary>\n摘要1\n<\/previous_summary>[\s\S]*用户：补充：结论已发邮件/);
	// 增量只带上次之后的对话（标题里仍有原话）。
	assert.doesNotMatch(incremental.body.split("<conversation>")[1], /核对预算表 B7/);
	const workspaceId = (await page()).workspaceId;
	await until(async () => (await page()).summaries.length === 2);

	// 逐条删除后，没有新消息就不再生成。
	await api.deleteMemorySummary(workspaceId, first);
	assert.deepEqual(
		(await page()).summaries.map(({ session }) => session),
		[second],
	);
	// 关掉再打开：之前的消息不整理。
	const third = await api.newSession(first);
	await ask(third, "这句在重新打开之前");
	await api.setMemoryEnabled(false);
	await api.setMemoryEnabled(true);
	await restart();
	await delay(1500);
	assert.equal(memoryCalls().length, 3);

	// 删除会话后其摘要一并删除。
	await api.manageSidebar("session", second, "delete");
	assert.deepEqual((await page()).summaries, []);

	// 整理模型选非当前的服务商：摘要发往它；当前服务商换成新存的另一个。
	const other = await startMockModel({ attachmentReply: () => ({ text: "另一服务回答。" }) });
	t.after(() => other.close());
	const original = (await api.state()).modelServices.find(({ name }) => name === "回环夹具");
	await api.saveModel({ serviceId: "", name: "另一服务", baseUrl: other.baseUrl, modelId: "local-test", apiKey: "" });
	await api.setMemoryModel({ serviceId: original.id, modelId: "local-test" });
	await ask(third, "换了服务之后的新消息");
	assert.equal(other.observations.model.length, 1);
	await restart();
	await until(() => memoryCalls().length === 4);
	assert.equal(other.observations.memory.length, 0);
	assert.equal((await api.memoryState()).modelMissing, false);
	// 删除所选服务商后回落当前模型，记忆页标明已不存在。
	const state = await api.state();
	await api.deleteService(original.id, state.modelRevision);
	assert.equal((await api.memoryState()).modelMissing, true);
	await ask(third, "删了服务商之后");
	await restart();
	await until(() => other.observations.memory.length === 1);
	assert.match(other.observations.memory[0].body, /previous_summary/);
	void root;
});
