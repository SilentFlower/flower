import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const childMarker = "你是主会话派出的子代理";

/** 读取消息正文；兼容字符串与分段内容。 */
function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/** 一次模型请求的系统提示、最近一条用户消息与全部工具结果。 */
function callOf(messages) {
	return {
		system: textOf(messages.find(({ role }) => role === "system" || role === "developer")),
		user: textOf(messages.findLast(({ role }) => role === "user")),
		last: messages.at(-1),
		messages,
		results: messages.filter(({ role }) => role === "tool"),
	};
}

/**
 * 按调用次数依次给出主会话的回复：第 n 次请求用 steps[n]，用完后都回最后一项。
 * 汇报与子代理结果会以数据消息进到上下文，按「最后一条用户消息之后有没有工具结果」判断会误判，所以按次数走。
 * @param {object[]} steps 依次的回复
 * @returns {() => object} 场景
 */
function sequence(steps) {
	let index = 0;
	return () => steps[Math.min(index++, steps.length - 1)];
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

test("子代理可配置：自定义角色走所选模型与工具范围，中途汇报、点名、工作流与运行策略经真实 Main 生效", {
	timeout: 120000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-agent-config-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "notes.txt"), "行动项：核对库存清单。");
	// 主服务回答主会话与没选模型的子代理；快速服务只给选了它的角色用。
	const main = [];
	const fast = [];
	let scene = () => ({ text: "好的。" });
	const fastReply = () => ({ text: "审查完成：没有问题。" });
	// 主服务上子代理的回复，缺省回「完成：任务首行」。
	let childReply;
	// 主服务上同时在跑的子代理请求数，用来核对同时运行上限。
	let childDelay = 0;
	let active = 0;
	let peak = 0;
	const primary = await startMockModel({
		async attachmentReply(messages) {
			const call = callOf(messages);
			main.push(call);
			if (!call.system.includes(childMarker)) return scene(call);
			active += 1;
			peak = Math.max(peak, active);
			try {
				if (childDelay) await delay(childDelay);
				return childReply?.(call) ?? { text: `完成：${call.user.split("\n")[0]}` };
			} finally {
				active -= 1;
			}
		},
	});
	const secondary = await startMockModel({
		model: "fast-model",
		attachmentReply(messages) {
			const call = callOf(messages);
			fast.push(call);
			return fastReply(call);
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await primary.close();
		await secondary.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	// 新存的服务商成为当前服务商：先存快速服务，再存主服务。
	await api.saveModel({
		serviceId: "",
		name: "快速服务",
		baseUrl: secondary.baseUrl,
		modelId: "fast-model",
		apiKey: "",
	});
	await api.saveModel({ serviceId: "", name: "主服务", baseUrl: primary.baseUrl, modelId: primary.modelId, apiKey: "" });
	const fastService = (await api.state()).modelServices.find(({ name }) => name === "快速服务");
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	await api.setWriteMode(session, "auto");
	const finish = async (record) => {
		await desktop.event((event) => event.requestId === record.requestId && event.type === "terminal", 30000);
		await desktop.state((state) => !state.sessions.find((entry) => entry.id === session)?.busy, 30000);
	};
	const mainCalls = () => main.filter(({ system }) => !system.includes(childMarker));

	// 一、工作区角色：.claude/agents 里只读、不联网、不用 MCP 的 code-reviewer 不经导入即生效。主代理派出它，
	// 子代理按角色提示词运行，工具收窄到只读且没有联网；中途提问在主代理下一步前送到，卡片读得到汇报。
	await mkdir(join(workspace, ".claude", "agents"), { recursive: true });
	await writeFile(
		join(workspace, ".claude", "agents", "code-reviewer.md"),
		"---\nname: code-reviewer\ndescription: 审查改动，列出问题\ntools: Read, Grep, Glob\n---\n逐项审查，只列问题。\n",
	);
	assert.deepEqual(
		(await api.composerAgents(session)).map(({ name, write }) => [name, write]),
		[
			["code-reviewer", false],
			["scout", false],
			["reviewer", false],
			["worker", true],
		],
	);
	scene = sequence([
		{ toolCall: { name: "subagent", args: { agent: "code-reviewer", task: "审查 notes.txt" } } },
		{ text: "已汇总审查结果。" },
	]);
	childReply = ({ last }) =>
		last.role === "tool"
			? { text: "审查完成：没有问题。" }
			: { toolCall: { name: "report_to_parent", args: { message: "notes.txt 缺少日期", kind: "question" } } };
	await finish(await api.submit(session, "请审查", true));
	childReply = undefined;
	const childAt = main.findIndex(({ system }) => system.includes(childMarker));
	assert.match(main[childAt].system, /逐项审查，只列问题。/);
	const childTools = primary.observations.tools[childAt];
	assert.ok(childTools.includes("report_to_parent") && childTools.includes("read_text_file"));
	for (const name of ["write_file", "edit_file", "run_command", "read_web_page", "web_search", "subagent"])
		assert.ok(!childTools.includes(name), name);
	assert.ok(
		mainCalls().some(({ messages }) => messages.some((message) => textOf(message).includes("notes.txt 缺少日期"))),
	);
	const [child] = await api.subagents(session);
	assert.deepEqual(
		child.reports.map(({ kind, text }) => [kind, text]),
		[["question", "notes.txt 缺少日期"]],
	);
	// 工作区角色不能在 Flower 里编辑，只能停用。
	await assert.rejects(api.updateAgent(session, "project:code-reviewer.md", { model: null }), /不能在 Flower 里编辑/);

	// 一（续）、内置角色改用快速服务的模型：子代理请求发到快速服务，用量记在快速服务的模型上。
	const fastModel = { serviceId: fastService.id, modelId: "fast-model" };
	const reviewer = await api.updateAgent(session, "builtin:reviewer", { model: fastModel });
	assert.deepEqual(reviewer.model, fastModel);
	const listed = (await api.listAgents(session)).agents.find(({ ref }) => ref === "builtin:reviewer");
	assert.equal(listed.model.missing, undefined);
	scene = sequence([
		{ toolCall: { name: "subagent", args: { agent: "reviewer", task: "核对 notes.txt" } } },
		{ text: "已核对。" },
	]);
	await finish(await api.submit(session, "请核对"));
	assert.equal(fast.length, 1);
	assert.match(fast[0].system, new RegExp(childMarker));
	assert.match(fast[0].system, /你的角色是核对/);
	const stats = await until(async () => {
		const value = await api.usageStats("today");
		return value.models.find(({ service, model }) => service === "快速服务" && model === "fast-model");
	});
	assert.equal(stats.calls, 1);

	// 二、点名：这条消息只交给模型一段「由该角色完成」的说明，记录带所点角色；计划模式下不能点名可写角色。
	scene = () => ({ text: "收到。" });
	await finish(await api.submit(session, "帮我看看改动", false, undefined, { agent: "code-reviewer" }));
	assert.match(
		mainCalls().at(-1).user,
		/^帮我看看改动\n\n【用户指定子代理】本条消息请派「code-reviewer」子代理（角色 code-reviewer）完成/,
	);
	assert.deepEqual((await api.history(session)).at(-1).agent, { name: "code-reviewer", label: "code-reviewer" });
	await api.setPlanMode(session, true);
	await assert.rejects(
		api.submit(session, "改一下", false, undefined, { agent: "worker" }),
		/计划模式下只能点名只读的子代理/,
	);
	await assert.rejects(
		api.submit(session, "看看", false, undefined, { agent: "missing-role" }),
		/所点名的子代理未启用或已失效/,
	);
	await api.setPlanMode(session, false);

	// 三、工作流：实现等调研结束才开始，并在任务后带上调研的结果。
	scene = sequence([
		{
			toolCall: {
				name: "subagent",
				args: {
					tasks: [
						{ id: "build", agent: "worker", task: "实现：按调研整理清单", title: "实现", after: ["scan"] },
						{ id: "scan", agent: "scout", task: "调研：读 notes.txt", title: "调研" },
					],
				},
			},
		},
		{ text: "按步骤完成。" },
	]);
	await finish(await api.submit(session, "分两步做"));
	const build = main.find(({ system, user }) => system.includes(childMarker) && user.startsWith("实现"));
	assert.match(build.user, /【前置步骤结果】\n## 调研（scout）\n完成：调研：读 notes.txt/);
	const scanAt = main.findIndex(({ system, user }) => system.includes(childMarker) && user.startsWith("调研"));
	assert.ok(scanAt >= 0 && scanAt < main.indexOf(build));

	// 四、运行策略：同时运行 1 个时并行派出的子代理逐个运行；关掉后台后模型不能用后台方式。
	await api.setAgentRuntime({ maxConcurrent: 1, timeoutMinutes: 10, background: false });
	childDelay = 150;
	peak = 0;
	scene = sequence([
		{ toolCall: { name: "subagent", args: { agent: "scout", task: "后台调研", mode: "background" } } },
		{
			toolCall: {
				name: "subagent",
				args: {
					tasks: [
						{ agent: "scout", task: "查甲" },
						{ agent: "scout", task: "查乙" },
					],
				},
			},
		},
		{ text: "都查完了。" },
	]);
	await finish(await api.submit(session, "并行查两项"));
	const [rejected, parallel] = mainCalls().at(-1).results.slice(-2).map(textOf);
	assert.match(rejected, /background/);
	assert.ok(!main.some(({ user }) => user === "后台调研"));
	assert.match(parallel, /完成：查甲[\s\S]*完成：查乙/);
	assert.equal(peak, 1);
});
