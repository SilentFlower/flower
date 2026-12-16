import assert from "node:assert/strict";
import test from "node:test";
import { createTrailerFilter, usedEntries } from "../workbench/memory-used.mjs";

const message = (text, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason });

/**
 * 按片段模拟一路模型流（事件跨端口传来，partial 每次都是新对象），经过滤器后汇总。
 * @param {string[]} chunks 正文片段
 * @param {{end?: boolean, reason?: string}} [options] 是否发 text_end，结束原因
 */
function run(chunks, { end = true, reason = "stop" } = {}) {
	const filter = createTrailerFilter();
	const text = chunks.join("");
	const out = [];
	let so = "";
	const push = (event) => out.push(...filter.push(event));
	push({ type: "start", partial: message("") });
	push({ type: "text_start", contentIndex: 0, partial: message("") });
	for (const delta of chunks) {
		so += delta;
		push({ type: "text_delta", contentIndex: 0, delta, partial: message(so) });
	}
	if (end) push({ type: "text_end", contentIndex: 0, content: text, partial: message(text) });
	push({ type: "done", reason, message: message(text, reason) });
	const deltas = out.filter(({ type }) => type === "text_delta").map(({ delta }) => delta);
	return {
		out,
		deltas,
		streamed: deltas.join(""),
		ended: out.find(({ type }) => type === "text_end")?.content,
		final: out.at(-1).message.content[0].text,
		used: filter.used(),
	};
}

const chars = (text) => [...text];

test("逐字流：末尾的标记连同前面的换行去掉，记下编号，各处正文一致", () => {
	const result = run(chars("结论写在开头。\n<memory-used>w2 g1</memory-used>"));
	assert.equal(result.streamed, "结论写在开头。");
	assert.equal(result.ended, "结论写在开头。");
	assert.equal(result.final, "结论写在开头。");
	assert.deepEqual(result.used, ["w2", "g1"]);
	assert.ok(result.deltas.every((delta) => !delta.includes("<")));
});

test("开标签跨片段、编号用逗号分隔、没有闭标签（输出被截断）也认", () => {
	const crossed = run(["结论", "。\n\n<mem", "ory-us", "ed>w2，p3、", "g1</memory-used>\n"]);
	assert.equal(crossed.final, "结论。");
	assert.equal(crossed.streamed, "结论。");
	assert.deepEqual(crossed.used, ["w2", "p3", "g1"]);
	const cut = run(["结论。\n<memory-used>w2"], { reason: "length" });
	assert.equal(cut.final, "结论。");
	assert.deepEqual(cut.used, ["w2"]);
});

test("正文里的「<」与开标签的前缀只晚放一个片段，最终原样保留", () => {
	const result = run(["比较 a <", " b，再看 <me", "mo 这个词"]);
	assert.equal(result.final, "比较 a < b，再看 <memo 这个词");
	assert.equal(result.streamed, result.final);
	assert.deepEqual(result.deltas, ["比较 a", " < b，再看", " <memo 这个词"]);
	assert.deepEqual(result.used, []);
});

test("不在末尾、不是编号、超长或只有开标签的，原样保留且不记编号", () => {
	for (const text of [
		"用 <memory-used>w2</memory-used> 标注用到的条目。",
		"结论。\n<memory-used>金额用万元</memory-used>",
		`结论。\n<memory-used>${"w1 ".repeat(50)}</memory-used>`,
		"结论。\n<memory-used>",
		"结论。\n<memory-used>w2</memory-used>补一句",
	]) {
		for (const chunks of [[text], chars(text)]) {
			const result = run(chunks, { reason: text.endsWith(">") ? "length" : "stop" });
			assert.equal(result.final, text);
			assert.equal(result.streamed, text);
			assert.equal(result.ended, text);
			assert.deepEqual(result.used, []);
		}
	}
});

test("随机切片：各片段之和总等于最终正文", () => {
	const texts = [
		"结论。\n<memory-used>w2 g1</memory-used>",
		"甲 < 乙 <memory-used>w2</memory-used> 丙\n\n",
		"末尾空白   \n\n",
		"<memory-used>p12</memory-used>",
		"表格 <memory-used>w3 </memory-used> \n <memory-used>g1</memory-used>",
	];
	let seed = 7;
	const random = () => {
		seed = (seed * 48271) % 2147483647;
		return seed / 2147483647;
	};
	for (const text of texts)
		for (let round = 0; round < 50; round++) {
			const chunks = [];
			for (let at = 0; at < text.length; ) {
				const size = 1 + Math.floor(random() * 6);
				chunks.push(text.slice(at, at + size));
				at += size;
			}
			const result = run(chunks, { end: round % 2 === 0 });
			assert.equal(result.streamed, result.final);
			if (result.ended !== undefined) assert.equal(result.ended, result.final);
		}
	assert.equal(run(["<memory-used>p12</memory-used>"]).final, "");
	assert.equal(
		run(chars("表格 <memory-used>w3 </memory-used> \n <memory-used>g1</memory-used>")).final,
		"表格 <memory-used>w3 </memory-used>",
	);
});

test("partial 改写为已放出的文字；取消时内容为空也放出扣住的尾巴", () => {
	const filter = createTrailerFilter();
	const [first] = filter.push({ type: "text_delta", contentIndex: 0, delta: "结论 <me", partial: message("结论 <me") });
	assert.equal(first.delta, "结论");
	assert.equal(first.partial.content[0].text, "结论");
	const ended = filter.push({ type: "error", reason: "aborted", error: { role: "assistant", content: [] } });
	assert.deepEqual(
		ended.map(({ type, delta }) => [type, delta]),
		[
			["text_delta", " <me"],
			["error", undefined],
		],
	);
	assert.deepEqual(filter.used(), []);
});

test("编号换成当时的条目：g 全局、w 本工作区、p 这位伙伴的笔记，对不上的丢弃，最多 10 条", () => {
	const workspace = "a".repeat(64);
	const partner = "11111111-2222-4333-8444-555555555555";
	const view = {
		enabled: true,
		global: [{ entry: "g1", text: "回答用中文" }],
		workspaces: { [workspace]: [{ entry: "w2", text: "金额用万元", auto: true }] },
		partners: { [partner]: [{ entry: "p3", text: "周报周五发" }] },
	};
	assert.deepEqual(usedEntries(view, ["w2", "g1", "p3", "w9", "g7"], workspace, partner), [
		{ entry: "w2", text: "金额用万元", auto: true },
		{ entry: "g1", text: "回答用中文" },
		{ entry: "p3", text: "周报周五发" },
	]);
	assert.deepEqual(usedEntries(view, ["p3"], workspace), []);
	assert.deepEqual(usedEntries(view, ["w2"], "b".repeat(64)), []);
	assert.deepEqual(usedEntries({ enabled: false }, ["g1"], workspace), []);
	const many = {
		enabled: true,
		global: Array.from({ length: 12 }, (_, index) => ({ entry: `g${index + 1}`, text: "甲" })),
	};
	assert.equal(
		usedEntries(
			many,
			many.global.map(({ entry }) => entry),
			workspace,
		).length,
		10,
	);
});
