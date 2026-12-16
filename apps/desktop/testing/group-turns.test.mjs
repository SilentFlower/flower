import assert from "node:assert/strict";
import test from "node:test";
import {
	checkedDivision,
	createDivisionTool,
	createRound,
	divisionInput,
	divisionPlan,
	finalReply,
	judgeInput,
	judgePrompt,
	mentionsOf,
	nextSpeaker,
	parseJudgement,
	roundLimits,
	settle,
	silent,
	stepFiles,
	stepInput,
	stopRound,
	turnInput,
	unseen,
} from "../workbench/group-turns.mjs";

const members = [
	{ partner: "a", name: "代码审查" },
	{ partner: "b", name: "测试" },
	{ partner: "c", name: "测试小组" },
];
const ids = members.map(({ partner }) => partner);

/** 按结果表跑完一轮，返回依次被问的成员与原因。 */
function run(round, results = {}) {
	const asked = [];
	for (let item = nextSpeaker(round); item; item = nextSpeaker(round)) {
		asked.push(`${item.partner}:${item.reason}`);
		const plan = results[item.partner];
		const result = typeof plan === "function" ? plan(asked.length) : (plan ?? { spoke: false });
		settle(round, item.partner, result);
	}
	return asked;
}

test("@ 识别：最长名字、所有人、按出现顺序去重，邮箱里的 @ 不算", () => {
	assert.deepEqual(mentionsOf("@测试小组 先看，@代码审查 再看 @测试小组", members), {
		all: false,
		partners: ["c", "a"],
	});
	assert.deepEqual(mentionsOf("@测试 你来", members), { all: false, partners: ["b"] });
	assert.deepEqual(mentionsOf("@所有人 看一下", members), { all: true, partners: [] });
	assert.deepEqual(mentionsOf("发到 me@测试.com", members), { all: false, partners: [] });
	assert.deepEqual(mentionsOf("没有点名", members), { all: false, partners: [] });
});

test("点名：只有被 @ 的按点名顺序回答，走一遍就结束", () => {
	const round = createRound({ members: ids, mentions: { all: false, partners: ["b", "a"] } });
	assert.deepEqual(run(round, { a: { spoke: true }, b: { spoke: true } }), ["b:mentioned", "a:mentioned"]);
	assert.equal(round.end, "quiet");
});

test("@所有人：全员按成员顺序回答一遍", () => {
	const round = createRound({ members: ids, mentions: { all: true, partners: [] } });
	assert.deepEqual(run(round, { a: { spoke: true } }), ["a:all", "b:all", "c:all"]);
	assert.equal(round.end, "quiet");
});

test("没 @：一圈有人发言就再来一圈，没有新内容的成员跳过，一圈没人说话结束", () => {
	// 第一圈 a、c 发言：第二圈 a、b 看到了 c 的新回答再被问，c 自己之后没人说话跳过；都不说就结束。
	const round = createRound({ members: ids });
	assert.deepEqual(run(round, { a: (count) => ({ spoke: count === 1 }), c: (count) => ({ spoke: count === 3 }) }), [
		"a:open",
		"b:open",
		"c:open",
		"a:open",
		"b:open",
	]);
	assert.equal(round.end, "quiet");
	assert.equal(round.messages, 2);
	// 第一圈只有 a 发言：b、c 被问时已看到它的回答，没有新内容，不再来一圈。
	const single = createRound({ members: ids });
	assert.deepEqual(run(single, { a: { spoke: true } }), ["a:open", "b:open", "c:open"]);
	assert.equal(single.end, "quiet");
});

test("没 @：一直有人接话时最多 3 圈", () => {
	const round = createRound({ members: ["a", "b"] });
	const asked = run(round, { a: { spoke: true }, b: { spoke: true } });
	assert.equal(asked.length, 6);
	assert.equal(round.circle, roundLimits.circles);
	assert.equal(round.end, "limit");
});

test("接力：回复里 @ 的成员排到下一位，自己 @ 自己不算，计入 10 条上限", () => {
	const round = createRound({ members: ids, mentions: { all: false, partners: ["a"] } });
	assert.deepEqual(
		run(round, {
			a: (count) => ({ spoke: true, mentions: count === 1 ? ["c", "a"] : [] }),
			c: { spoke: true, mentions: ["b"] },
			b: { spoke: true },
		}),
		["a:mentioned", "c:relay", "b:relay"],
	);
	assert.equal(round.messages, 3);
	// 互相 @ 不停时到 10 条为止。
	const pingPong = createRound({ members: ["a", "b"], mentions: { all: false, partners: ["a"] } });
	const asked = run(pingPong, { a: { spoke: true, mentions: ["b"] }, b: { spoke: true, mentions: ["a"] } });
	assert.equal(asked.length, roundLimits.messages);
	assert.equal(pingPong.end, "limit");
});

test("停止后不再排人；没发言的不计数", () => {
	const round = createRound({ members: ids });
	assert.equal(nextSpeaker(round).partner, "a");
	stopRound(round);
	settle(round, "a", { spoke: true });
	assert.equal(nextSpeaker(round), undefined);
	assert.equal(round.end, "stopped");
	assert.equal(round.messages, 0);
});

test("提示：新消息、被问原因，第一次带最近记录，超长截断并注明", () => {
	const input = turnInput({
		group: "登录页改版",
		messages: [
			{ name: "用户", text: "看下登录页" },
			{ name: "代码审查", text: "令牌放在 localStorage 不安全" },
		],
		reason: "open",
	});
	assert.equal(
		input,
		"（群「登录页改版」里自你上次发言以来的消息）\n用户：看下登录页\n代码审查：令牌放在 localStorage 不安全\n——\n没有人点名你。有要补充、纠正或回应的再说，没有就只回复 NO_REPLY。",
	);
	assert.match(
		turnInput({ group: "g", messages: [], reason: "mentioned", first: true }),
		/^（群「g」最近的消息）[\s\S]*用户点名请你回答。$/,
	);
	assert.match(turnInput({ group: "g", messages: [], reason: "all" }), /用户 @所有人，请你回答。$/);
	assert.match(turnInput({ group: "g", messages: [], reason: "relay", by: "测试" }), /「测试」点名请你接着说。$/);
	assert.match(turnInput({ group: "g", messages: [], reason: "open", continued: true }), /用户请大家接着讨论。/);
	const long = turnInput({
		group: "g",
		messages: Array.from({ length: 5 }, (_, index) => ({ name: `n${index}`, text: "字".repeat(5000) })),
		reason: "open",
	});
	assert.match(long, /（较早的消息已略）/);
	assert.match(long, /…（已截断）/);
	assert.doesNotMatch(long, /n0：/);
	assert.match(long, /n4：/);
});

test("回复切取：只取本轮最后一条助手正文，失败或没有位置时为空", () => {
	const snapshot = {
		requests: [
			{ requestId: "r1", status: "succeeded", userMessageIndex: 0 },
			{ requestId: "r2", status: "succeeded", userMessageIndex: 2 },
			{ requestId: "r3", status: "failed" },
		],
		messages: [
			{ role: "user", content: "第一轮" },
			{ role: "assistant", content: [{ type: "text", text: "第一轮的回答" }] },
			{ role: "user", content: "第二轮" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "我先看看文件。" },
					{ type: "toolCall", id: "t1" },
				],
			},
			{ role: "toolResult", content: [{ type: "text", text: "文件内容" }] },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "想想" },
					{ type: "text", text: " 结论在这里 " },
				],
			},
		],
	};
	assert.equal(finalReply(snapshot, "r1"), "第一轮的回答");
	assert.equal(finalReply(snapshot, "r2"), "结论在这里");
	assert.equal(finalReply(snapshot, "r3"), undefined);
	assert.equal(finalReply(snapshot, "missing"), undefined);
	assert.equal(finalReply(undefined, "r1"), undefined);
});

test("NO_REPLY 判定容忍空白、引号、反引号与句末标点", () => {
	for (const text of ["NO_REPLY", " no_reply ", "`NO_REPLY`", "「NO_REPLY」。", '"NO_REPLY".'])
		assert.equal(silent(text), true, text);
	for (const text of ["NO_REPLY，不过我补充一点", "好的", "", undefined])
		assert.equal(silent(text), false, String(text));
});

test("未看过的消息：上次之后的用户消息与别人说完的发言，第一次取最近 20 条", () => {
	const log = [
		{ id: "m1", kind: "user", text: "早" },
		{ id: "m2", kind: "member", partner: "a", name: "代码审查", status: "spoke", text: "我先看" },
		{ id: "m3", kind: "member", partner: "b", name: "测试", status: "spoke", text: "我也看" },
		{ id: "m4", kind: "member", partner: "c", name: "测试小组", status: "failed" },
		{ id: "m5", kind: "round", end: "quiet" },
		{ id: "m6", kind: "user", text: "继续" },
	];
	assert.deepEqual(unseen(log, "m2", "a"), {
		first: false,
		messages: [
			{ name: "测试", text: "我也看" },
			{ name: "用户", text: "继续" },
		],
	});
	assert.deepEqual(unseen(log, undefined, "b").messages, [
		{ name: "用户", text: "早" },
		{ name: "代码审查", text: "我先看" },
		{ name: "用户", text: "继续" },
	]);
	assert.equal(unseen(log, "gone", "b").first, true);
	const many = Array.from({ length: 30 }, (_, index) => ({ id: `u${index}`, kind: "user", text: String(index) }));
	assert.deepEqual(
		unseen(many, undefined, "a").messages.map(({ text }) => text),
		Array.from({ length: 20 }, (_, index) => String(index + 10)),
	);
});

/** 一次请求的快照：requestId 为 r1，messages 跟在用户消息之后。 */
const snapshotOf = (messages, status = "succeeded") => ({
	requests: [{ requestId: "r1", status, userMessageIndex: 0 }],
	messages: [{ role: "user", content: "任务" }, ...messages],
});
const call = (id, name, args) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (id, text = "好", isError = false) => ({
	role: "toolResult",
	toolCallId: id,
	content: [{ type: "text", text }],
	isError,
});

test("分工参数：概述与 1–6 步，成员按群里的名字核对并换成原名", () => {
	const names = ["代码审查", "Tester"];
	assert.deepEqual(
		checkedDivision(
			{
				summary: " 先改再测 ",
				steps: [
					{ member: "@代码审查", task: " 改登录页 " },
					{ member: "tester", task: "补测试" },
				],
			},
			names,
		),
		{
			summary: "先改再测",
			steps: [
				{ member: "代码审查", task: "改登录页" },
				{ member: "Tester", task: "补测试" },
			],
		},
	);
	assert.throws(
		() => checkedDivision({ summary: "", steps: [{ member: "Tester", task: "测" }] }, names),
		/概述不能为空/,
	);
	assert.throws(() => checkedDivision({ summary: "x".repeat(201), steps: [] }, names), /最多 200 字/);
	assert.throws(() => checkedDivision({ summary: "x", steps: [] }, names), /1–6 步/);
	const seven = Array.from({ length: 7 }, () => ({ member: "Tester", task: "测" }));
	assert.throws(() => checkedDivision({ summary: "x", steps: seven }, names), /1–6 步/);
	assert.throws(
		() => checkedDivision({ summary: "x", steps: [{ member: "文档", task: "写" }] }, names),
		/第 1 步的成员「文档」不在群里，只能从这些名字里选：代码审查、Tester/,
	);
	assert.throws(
		() => checkedDivision({ summary: "x", steps: [{ member: "Tester", task: "测".repeat(301) }] }, names),
		/第 1 步的说明不能为空，最多 300 字/,
	);
	// 不给名字时只按结构核对（Main 读回时用）。
	assert.equal(checkedDivision({ summary: "x", steps: [{ member: "谁都行", task: "做" }] }).steps[0].member, "谁都行");
});

test("提交分工工具：只在拟计划的那一轮可用，提交后本轮结束", async () => {
	const tool = createDivisionTool(() => true, ["代码审查", "测试"]);
	assert.equal(tool.name, "propose_division");
	assert.deepEqual(tool.parameters.properties.steps.items.properties.member.enum, ["代码审查", "测试"]);
	const args = { summary: "分两步", steps: [{ member: "测试", task: "跑测试" }] };
	const done = await tool.execute("t1", args);
	assert.equal(done.terminate, true);
	assert.match(done.content[0].text, /等待用户确认/);
	await assert.rejects(tool.execute("t2", { ...args, steps: [{ member: "文档", task: "写" }] }), /不在群里/);
	await assert.rejects(createDivisionTool(async () => false, ["测试"]).execute("t3", args), /只有群聊分工时/);
});

test("读回分工：取本轮最后一次成功的提交，报错的、失败的请求与普通回答都没有", () => {
	const first = { summary: "旧", steps: [{ member: "测试", task: "测" }] };
	const second = { summary: "新", steps: [{ member: "代码审查", task: "改" }] };
	const snapshot = snapshotOf([
		call("t1", "propose_division", first),
		result("t1"),
		call("t2", "propose_division", { summary: "坏", steps: [{ member: "文档", task: "写" }] }),
		result("t2", "不在群里", true),
		call("t3", "propose_division", second),
		result("t3"),
	]);
	assert.deepEqual(divisionPlan(snapshot, "r1"), second);
	assert.equal(divisionPlan(snapshotOf([call("t1", "propose_division", first)]), "r1"), undefined);
	assert.equal(
		divisionPlan(snapshotOf([call("t1", "propose_division", first), result("t1")], "failed"), "r1"),
		undefined,
	);
	assert.equal(
		divisionPlan(snapshotOf([{ role: "assistant", content: [{ type: "text", text: "不用分工" }] }]), "r1"),
		undefined,
	);
	assert.equal(
		divisionPlan(snapshotOf([call("t1", "propose_division", { summary: "" }), result("t1")]), "r1"),
		undefined,
	);
});

test("改过的文件：成功的写入与编辑、报告产物，去重并按先后", () => {
	const snapshot = snapshotOf([
		call("t1", "edit_file", { path: "src/a.js" }),
		result("t1"),
		call("t2", "write_file", { path: "src/b.js" }),
		result("t2", "被拒绝", true),
		call("t3", "write_report", { markdown: "# 报告" }),
		result("t3", JSON.stringify({ artifacts: ["Flower-分析-1/核对报告.md"] })),
		call("t4", "write_file", { path: "src/a.js" }),
		result("t4"),
		call("t5", "read_text_file", { path: "src/c.js" }),
		result("t5"),
		call("t6", "write_file", { path: "src/d.js" }),
	]);
	assert.deepEqual(stepFiles(snapshot, "r1"), ["src/a.js", "Flower-分析-1/核对报告.md"]);
	assert.deepEqual(stepFiles(snapshot, "missing"), []);
});

test("拟计划的提示：群消息、任务、成员与只读标记；重拟时附旧计划与意见", () => {
	const members = [
		{ name: "代码审查", intro: "看代码", writeMode: "auto" },
		{ name: "测试", intro: "", writeMode: "read" },
	];
	const text = divisionInput({
		group: "前端组",
		messages: [{ name: "测试", text: "登录页有个 bug" }],
		request: "修好登录页并补测试",
		members,
	});
	assert.match(text, /^（群「前端组」里自你上次发言以来的消息）\n测试：登录页有个 bug\n——\n/);
	assert.match(text, /用户请你作为负责人安排分工：修好登录页并补测试/);
	assert.match(text, /- 代码审查：看代码\n- 测试（只读：不能改文件、不能运行命令）/);
	assert.match(text, /先只读查看工作区弄清任务，再用 propose_division 提交分工计划；不需要分工时直接回答。$/);
	const again = divisionInput({
		group: "前端组",
		messages: [],
		first: true,
		request: "修好登录页并补测试",
		members,
		revision: { summary: "先改再测", steps: [{ name: "代码审查", task: "改登录页" }], feedback: "测试也要跑 e2e" },
	});
	assert.doesNotMatch(again, /群「前端组」/);
	assert.match(again, /你上次拟的计划：先改再测\n1\. 代码审查：改登录页\n用户的修改意见：测试也要跑 e2e/);
	assert.match(again, /按修改意见重拟/);
});

test("交接提示：原始任务、整份计划、前面的交接与文件、用户补充和这一步", () => {
	const text = stepInput({
		group: "前端组",
		request: "修好登录页并补测试",
		summary: "先改再测",
		steps: [
			{ name: "代码审查", task: "改登录页", status: "done" },
			{ name: "文档", task: "写说明", status: "skipped" },
			{ name: "测试", task: "补测试", status: "running" },
		],
		index: 2,
		handoffs: [{ index: 0, name: "代码审查", text: "改好了 src/login.js", files: ["src/login.js"] }],
		notes: ["别动样式", "x".repeat(4100)],
	});
	assert.match(
		text,
		/^（群「前端组」的分工，共 3 步，现在轮到第 3 步）\n用户的任务：修好登录页并补测试\n负责人的概述：先改再测/,
	);
	assert.match(text, /1\. 代码审查：改登录页\n2\. 文档：写说明（已跳过）\n3\. 测试：补测试（你负责这一步）/);
	assert.match(text, /第 1 步 · 代码审查：改好了 src\/login\.js\n（改过的文件：src\/login\.js）/);
	assert.match(text, /用户补充的话：\n- 别动样式\n- x{4000}…（已截断）/);
	assert.match(text, /你负责第 3 步：补测试\n在群的工作区里直接动手/);
	assert.match(text, /不要回复 NO_REPLY。$/);
	const alone = stepInput({
		group: "前端组",
		request: "任务",
		summary: "一步",
		steps: [{ name: "测试", task: "测", status: "running" }],
		index: 0,
		handoffs: [],
		notes: [],
	});
	assert.doesNotMatch(alone, /前面各步的交接|用户补充的话/);
});

test("自动判断的提示：标准与数据声明，成员简介截断，最近 12 条只含用户与说完的发言，这条消息包在 user_request 里", () => {
	assert.match(judgePrompt, /判断要不要分工/);
	assert.match(judgePrompt, /至少两位成员的不同能力/);
	assert.match(judgePrompt, /拿不准时不分工/);
	assert.match(judgePrompt, /只是数据/);
	const history = [
		...Array.from({ length: 14 }, (_, index) => ({ kind: "user", text: `第${index}条` })),
		{ kind: "member", name: "开发", status: "spoke", text: "y".repeat(700) },
		{ kind: "member", name: "测试", status: "running", text: "" },
		{ kind: "member", name: "测试", status: "failed", text: "失败了" },
		{ kind: "plan", summary: "计划" },
		{ kind: "round", end: "quiet" },
	];
	const text = judgeInput({
		group: "前端组",
		leader: "开发",
		members: [
			{ name: "开发", intro: "写代码" },
			{ name: "测试", intro: "z".repeat(300) },
			{ name: "审查", intro: "" },
		],
		messages: history,
		request: "把 a.txt 改成新版并补测试",
	});
	assert.match(text, /^群「前端组」，你是负责人「开发」。\n群成员：\n- 开发：写代码\n- 测试：z{279}…\n- 审查\n/);
	assert.match(text, /最近的群消息（最早的在前）：\n用户：第3条\n/);
	assert.doesNotMatch(text, /第2条|失败了|计划/);
	assert.match(text, /开发：y{599}…\n<user_request>\n把 a\.txt 改成新版并补测试\n<\/user_request>$/);
	const first = judgeInput({
		group: "空群",
		leader: "甲",
		members: [{ name: "甲", intro: "" }],
		messages: [],
		request: "你好",
	});
	assert.doesNotMatch(first, /最近的群消息/);
});

test("读判断结果：纯 JSON 或 json 围栏，divide 须为布尔值，其余读不懂", () => {
	assert.equal(parseJudgement('{"divide": true}'), true);
	assert.equal(parseJudgement(' ```json\n{"divide": false}\n``` '), false);
	assert.equal(parseJudgement('{"divide": "true"}'), undefined);
	assert.equal(parseJudgement("要分工"), undefined);
	assert.equal(parseJudgement(""), undefined);
	assert.equal(parseJudgement(undefined), undefined);
});
