import assert from "node:assert/strict";
import test from "node:test";
import { clip, promisesMore, sessionTimeline } from "../workbench/diagnostic-timeline.mjs";

const at = Date.parse("2026-12-28T10:00:00Z");
const user = (requestId, text) => ({ role: "user", content: text, flowerRequestId: requestId, timestamp: at });
const reply = (stopReason, ...content) => ({
	role: "assistant",
	content,
	stopReason,
	model: "local",
	timestamp: at + 1000,
});
const text = (value) => ({ type: "text", text: value });
const call = (id, name, args = {}) => ({ type: "toolCall", id, name, arguments: args });
const result = (id, name, value, isError = false) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: name,
	content: [text(value)],
	isError,
});
const step = (id, name, from, to, extra = {}) => ({
	toolCallId: id,
	toolName: name,
	startedAt: at + from,
	endedAt: at + to,
	...extra,
});
/** 一轮成功的对话。 */
const single = (messages, record = {}) => ({
	requests: [
		{
			requestId: "r1",
			status: "succeeded",
			input: "问题",
			text: "",
			toolResults: [],
			userMessageIndex: 0,
			startedAt: at,
			endedAt: at + 5000,
			...record,
		},
	],
	messages: [user("r1", "问题"), ...messages],
	desktopMessages: {},
});
const problems = (snapshot, trace) => sessionTimeline({ snapshot, trace }).findings.map(({ text }) => text);

test("说完要去做就停：命中没有下文的句子，不误报问句、给条件与正常收尾", () => {
	for (const line of [
		"我先查一下这个项目的配置。",
		"好的。\n接下来我去看看日志：",
		"稍等，我这就检查",
		"Let me search the docs",
		"我先看了日志，接下来去查数据库",
		"我去看到底是哪里报错。",
	])
		assert.equal(promisesMore(line), true, line);
	for (const line of [
		"已经改好了，测试全部通过。",
		"要不要我去查一下日志？",
		"如果还不行，我再去看看配置。",
		"需要的话告诉我，我去跑一遍。",
		"我先查了配置，再看了日志。\n结论：端口被占用。",
		"服务正在运行。",
		"接下来你可以运行测试。",
		"我先检查了日志，确认服务正常。",
		"下面是整理好的清单。",
		"接下来的测试结果看起来正常。",
	])
		assert.equal(promisesMore(line), false, line);
});

test("可疑处：没有下文的停止、空回复、截断、工具报错与没有结果、停顿、重试与失败；正常的一轮不报", () => {
	assert.deepEqual(problems(single([reply("stop", text("都改好了。"))])), []);
	assert.match(
		problems(single([reply("stop", text("我去查一下日志。"))]))[0],
		/停止原因是正常结束（stop），没有发起工具/,
	);
	assert.match(problems(single([reply("stop")]))[0], /没有正文/);
	assert.match(problems(single([reply("length", text("写到一半"))]))[0], /截断/);
	const broken = problems(
		single(
			[
				reply("toolUse", call("t1", "read_file"), call("t2", "run_command")),
				result("t1", "read_file", "没有这个文件", true),
				reply("stop", text("好了。")),
			],
			{
				steps: [
					step("t1", "read_file", 0, 100, { isError: true, target: "a.txt" }),
					step("t2", "run_command", 200_000, 200_100),
				],
			},
		),
	);
	assert.deepEqual(broken, [
		"有工具调用没有结果：run_command",
		"工具报错 1 次：read_file（a.txt）",
		"第 1 步与第 2 步之间隔了 3 分 20 秒",
	]);
	const trace = [
		{
			t: "2026-12-28T10:00:00Z",
			setup: {
				version: "0.1.31",
				service: "本机",
				model: "local",
				api: "openai-completions",
				effort: "high",
				mode: "auto",
				tools: ["a", "b"],
				skills: ["c"],
			},
		},
		{
			t: "2026-12-28T10:00:01Z",
			c: "model-retry",
			request: "r1",
			purpose: "chat",
			attempt: 1,
			status: 503,
			kind: "overloaded",
			delayMs: 1000,
		},
		{
			t: "2026-12-28T10:00:09Z",
			c: "model-failed",
			request: "r1",
			purpose: "chat",
			attempt: 2,
			status: 503,
			kind: "overloaded",
			firstMs: 61_000,
			stallMs: 31_000,
		},
	]
		.map((line) => JSON.stringify(line))
		.join("\n");
	const failed = single([], {
		status: "failed",
		userMessageIndex: undefined,
		failure: { message: "模型服务暂时不可用" },
		text: "写到一半",
	});
	failed.messages = [];
	const view = sessionTimeline({ snapshot: failed, trace: `${trace}\n{"t":"写到一半` });
	assert.deepEqual(
		view.findings.map((entry) => entry.text),
		["失败：模型服务暂时不可用", "模型请求自动重试了 1 次", "等了 1 分 1 秒才有第一个字", "输出中途停顿 31 秒"],
	);
	const body = view.lines.join("\n");
	assert.match(
		body,
		/当时的配置：版本 0\.1\.31，本机 \/ local（openai-completions），思考 high，权限 自动编辑，工具 2 个，技能 1 个/,
	);
	assert.match(body, /没有保存模型的完整消息[\s\S]*写到一半/);
	assert.match(body, /第 1 次请求没成功（overloaded，HTTP 503），1\.0 秒后重试/);
});

test("只给最近几轮写细节，较早的没有问题时每轮一行；没有记录的写明没有记录；插话与思考都列出", () => {
	const count = 5;
	const snapshot = {
		requests: Array.from({ length: count }, (_, index) => ({
			requestId: `r${index}`,
			status: "succeeded",
			input: `第 ${index} 问`,
			text: "",
			toolResults: [],
			userMessageIndex: index * 3,
		})),
		messages: Array.from({ length: count }, (_, index) => [
			user(`r${index}`, `第 ${index} 问`),
			{ role: "user", content: [text("补充一句")] },
			reply("stop", { type: "thinking", thinking: "想一想" }, text(index === 1 ? "我去查一下。" : "好了。")),
		]).flat(),
	};
	const { lines, turns } = sessionTimeline({ snapshot, recent: 2 });
	assert.equal(turns, count);
	assert.equal(lines.filter((line) => line.startsWith("- 第 ")).length, 2, "第 1、3 轮一行带过");
	assert.deepEqual(
		lines.filter((line) => line.startsWith("### ")).map((line) => line.slice(4, 9)),
		["第 2 轮", "第 4 轮", "第 5 轮"],
	);
	const body = lines.join("\n");
	assert.match(body, /当时的配置：没有记录/);
	assert.match(body, /\*\*插话\*\*\n\n> 补充一句/);
	assert.match(body, /思考：\n\n> 想一想/);
});

test("截断留头尾并写明省略字数", () => {
	assert.equal(clip("短", 4), "短");
	assert.equal(clip("一二三四五六七八九十", 4), "一二三\n〔省略 6 字〕\n十");
});

test("早期版本的记录没有位置与标记：按历史附件的规则定位，失败回执不挤位；对不上时写明，不当成没做完", () => {
	const old = { requestId: "a", status: "succeeded", input: "第一问", text: "" };
	const failed = {
		requestId: "b",
		status: "failed",
		input: "第二问",
		text: "",
		toolResults: [{ toolCallId: "w", text: [] }],
	};
	const recent = { requestId: "c", status: "succeeded", input: "第三问", text: "" };
	const plain = (content) => ({ role: "user", content });
	const snapshot = {
		requests: [old, failed, recent],
		messages: [
			plain([text("第一问")]),
			reply("stop", text("第一答。")),
			plain("write (w) 已完成"),
			plain([text("第三问")]),
			reply("stop", text("第三答。")),
		],
	};
	const lines = sessionTimeline({ snapshot }).lines.join("\n");
	assert.match(lines, /第 1 轮[\s\S]*第一答。[\s\S]*第 2 轮[\s\S]*第 3 轮[\s\S]*第三答。/);
	assert.doesNotMatch(lines.slice(lines.indexOf("第 3 轮")), /第一答/);

	snapshot.messages.splice(0, 3);
	const lost = sessionTimeline({ snapshot }).lines.join("\n");
	assert.match(lost, /早期版本的记录，缺少定位信息/);
	assert.equal(lost.match(/没有正常完成/g).length, 1, "只有失败的那一轮");
	assert.doesNotMatch(lost, /第三答/, "对不上时不猜");
});
