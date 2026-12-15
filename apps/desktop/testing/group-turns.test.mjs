import assert from "node:assert/strict";
import test from "node:test";
import {
	createRound,
	finalReply,
	mentionsOf,
	nextSpeaker,
	roundLimits,
	settle,
	silent,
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
