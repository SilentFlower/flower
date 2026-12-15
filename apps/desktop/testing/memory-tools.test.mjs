import assert from "node:assert/strict";
import test from "node:test";
import {
	checkedMemory,
	createMemoryTools,
	memoryFrom,
	memoryIntent,
	memoryPrompt,
} from "../workbench/memory-tools.mjs";

const workspace = "a".repeat(64);

test("视图格式不对按关闭处理，坏条目丢弃", () => {
	assert.deepEqual(memoryFrom(undefined), { enabled: false });
	assert.deepEqual(memoryFrom({ enabled: "yes" }), { enabled: false });
	const view = memoryFrom({
		enabled: true,
		profile: { name: "小王", role: 3 },
		global: [{ entry: "g1", text: "甲" }, { entry: "x", text: "坏" }, { entry: "g2" }],
		workspaces: { [workspace]: [{ entry: "w1", text: "乙" }] },
	});
	assert.deepEqual(view.profile, { name: "小王", role: "", about: "" });
	assert.deepEqual(view.global, [{ entry: "g1", text: "甲" }]);
});

test("提示段：资料在前，本工作区偏好排在全局之前；都为空或关闭时为空", () => {
	const view = memoryFrom({
		enabled: true,
		profile: { name: "", role: "财务", about: "" },
		global: [{ entry: "g1", text: "回答用中文" }],
		workspaces: { [workspace]: [{ entry: "w3", text: "金额用万元" }] },
	});
	assert.equal(
		memoryPrompt(view, workspace),
		"【个人资料】\n岗位：财务\n\n【记住的偏好】用户明确要求记住的做法：本轮用户要求优先，本工作区条目优先于全局条目，偏好优先于上面的全局指令与 FLOWER.md。\n- w3（本工作区）金额用万元\n- g1（全局）回答用中文",
	);
	assert.doesNotMatch(memoryPrompt(view, "b".repeat(64)), /金额用万元/);
	assert.equal(memoryPrompt(memoryFrom({ enabled: true }), workspace), "");
	assert.equal(memoryPrompt({ enabled: false }, workspace), "");
});

test("明确要求：原话含记住类字眼且证据出自这段原话", () => {
	assert.equal(memoryIntent(["记住以后金额用万元"], "金额用万元"), true);
	assert.equal(memoryIntent(["Remember to cite sources"], "cite sources"), true);
	assert.equal(memoryIntent(["以后金额用万元"], "金额用万元"), false);
	assert.equal(memoryIntent(["记住这个", "以后金额用万元"], "金额用万元"), false);
	assert.equal(memoryIntent(["第一句", "插话：忘掉那条"], "忘掉那条"), true);
	assert.equal(memoryIntent(["记住以后金额用万元"], "  "), false);
});

test("参数按操作校验", () => {
	assert.deepEqual(checkedMemory({ action: "save", text: " 甲 ", evidence: "记住甲" }), {
		action: "save",
		scope: "workspace",
		text: "甲",
		evidence: "记住甲",
	});
	assert.throws(() => checkedMemory({ action: "save", scope: "team", text: "甲", evidence: "记住" }), /scope/);
	assert.throws(() => checkedMemory({ action: "update", entry: "x1", text: "甲", evidence: "记住" }), /偏好编号/);
	assert.throws(() => checkedMemory({ action: "save", text: "字".repeat(201), evidence: "记住" }), /最多 200 字/);
	assert.throws(() => checkedMemory({ action: "read", conversation: "abc" }), /conversation/);
	assert.throws(() => checkedMemory({ action: "drop" }), /action/);
	assert.deepEqual(checkedMemory({ action: "search", query: "预算" }), { action: "search", query: "预算" });
});

test("工具：写入先判定本轮要求，不满足时不请求 Main；查询直接转交", async () => {
	const sent = [];
	const call = async (op, fields) => {
		sent.push([op, fields]);
		return op === "search" ? { results: [] } : { entry: "w1", scope: "workspace", text: fields.text, left: 1190 };
	};
	let spoken = { texts: ["记住以后金额用万元"] };
	const [tool] = createMemoryTools(call, async () => spoken);
	const saved = await tool.execute("c1", { action: "save", text: "金额用万元", evidence: "记住以后金额用万元" });
	assert.match(
		saved.content[0].text,
		/已保存为 w1（本工作区）：金额用万元。从下一轮起自动带入；本工作区偏好还可写 1190 字。/,
	);
	await assert.rejects(
		tool.execute("c2", { action: "save", text: "甲", evidence: "别的话" }),
		/未修改记忆：用户本轮没有明确要求/,
	);
	spoken = { reason: "侧边追问只能查看记忆。" };
	await assert.rejects(
		tool.execute("c3", { action: "forget", entry: "w1", evidence: "记住" }),
		/未修改记忆：侧边追问只能查看记忆/,
	);
	const found = await tool.execute("c4", { action: "search", query: "预算" });
	assert.equal(found.content[0].text, '{"results":[]}');
	assert.deepEqual(
		sent.map(([op]) => op),
		["save", "search"],
	);
});
