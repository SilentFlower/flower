import assert from "node:assert/strict";
import test from "node:test";
import {
	checkedMemory,
	createMemoryTools,
	memoryFrom,
	memoryGuide,
	memoryIntent,
	memoryPrompt,
	partnerMemoryGuide,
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

test("提示段：自动归纳排在全局之后并注明优先级更低；视图只认 auto 为真", () => {
	const view = memoryFrom({
		enabled: true,
		global: [{ entry: "g1", text: "回答用中文" }],
		workspaces: {
			[workspace]: [
				{ entry: "w3", text: "金额用万元", auto: true },
				{ entry: "w4", text: "结论写在开头" },
				{ entry: "w5", text: "日期写全", auto: "yes" },
			],
		},
	});
	assert.deepEqual(view.workspaces[workspace], [
		{ entry: "w3", text: "金额用万元", auto: true },
		{ entry: "w4", text: "结论写在开头" },
		{ entry: "w5", text: "日期写全" },
	]);
	assert.equal(
		memoryPrompt(view, workspace),
		"【记住的偏好】用户明确要求记住的做法：本轮用户要求优先，本工作区条目优先于全局条目，偏好优先于上面的全局指令与 FLOWER.md；标「自动归纳」的是从用户以前的话里推断的，优先级低于其余条目。\n- w4（本工作区）结论写在开头\n- w5（本工作区）日期写全\n- g1（全局）回答用中文\n- w3（本工作区 · 自动归纳）金额用万元",
	);
});

test("使用说明要求在回复末尾标注用到的编号", () => {
	assert.match(
		memoryGuide,
		/另起一行写 <memory-used>用到的编号，空格分隔<\/memory-used>（如 <memory-used>w2 g1<\/memory-used>）/,
	);
	assert.match(partnerMemoryGuide, /记住的偏好或你的笔记做了调整.*<memory-used>p3 w2<\/memory-used>/);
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

const partner = "0f3a6b1e-2c4d-4e5f-8a9b-0c1d2e3f4a5b";

test("伙伴对话：提示段带它的笔记，只认 p 编号；别的伙伴与普通会话看不到", () => {
	const view = memoryFrom({
		enabled: true,
		profile: {},
		global: [],
		workspaces: {},
		partners: {
			[partner]: [
				{ entry: "p2", text: "先跑测试" },
				{ entry: "w1", text: "坏" },
			],
			other: [{ entry: "p1", text: "别人的" }],
		},
	});
	assert.deepEqual(view.partners[partner], [{ entry: "p2", text: "先跑测试" }]);
	const prompt = memoryPrompt(view, workspace, partner);
	assert.match(prompt, /^【你的笔记】你在以前的协作里自己记下的/);
	assert.match(prompt, /- p2 先跑测试$/);
	assert.equal(memoryPrompt(view, workspace), "");
	assert.equal(memoryPrompt(view, workspace, "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"), "");
	assert.notEqual(partnerMemoryGuide, memoryGuide);
	assert.match(partnerMemoryGuide, /不用等用户说「记住」/);
});

test("伙伴对话的参数：save 缺省记到笔记，写笔记不需要 evidence；写偏好仍要；普通会话不认 partner", () => {
	assert.deepEqual(checkedMemory({ action: "save", text: "先跑测试" }, true), {
		action: "save",
		scope: "partner",
		text: "先跑测试",
	});
	assert.deepEqual(checkedMemory({ action: "update", entry: "p3", text: "改" }, true), {
		action: "update",
		entry: "p3",
		text: "改",
	});
	assert.deepEqual(checkedMemory({ action: "forget", entry: "p3" }, true), { action: "forget", entry: "p3" });
	assert.throws(() => checkedMemory({ action: "save", scope: "workspace", text: "偏好" }, true), /evidence/);
	assert.throws(() => checkedMemory({ action: "forget", entry: "w2" }, true), /evidence/);
	assert.throws(
		() => checkedMemory({ action: "save", scope: "partner", text: "x", evidence: "y" }),
		/workspace 或 global/,
	);
	assert.throws(() => checkedMemory({ action: "forget", entry: "p3", evidence: "y" }), /偏好编号/);
});

test("伙伴对话的工具：写笔记不看本轮原话直接交给 Main；写偏好仍先判定；说明与参数范围不同", async () => {
	const calls = [];
	const call = async (action, fields) => {
		calls.push([action, fields]);
		return action === "forget"
			? { entry: fields.entry, text: "旧笔记", scope: "partner" }
			: { entry: "p1", text: fields.text, scope: fields.scope ?? "partner", left: 1990 };
	};
	const spoken = async () => ({ texts: ["帮我看看"] });
	const [tool] = createMemoryTools(call, spoken, { partner: true });
	const [plain] = createMemoryTools(call, spoken);
	assert.deepEqual(tool.parameters.properties.scope.enum, ["partner", "workspace", "global"]);
	assert.deepEqual(plain.parameters.properties.scope.enum, ["workspace", "global"]);
	assert.match(tool.description, /默认作用于你的笔记/);
	const saved = await tool.execute("1", { action: "save", text: "先跑测试" });
	assert.match(saved.content[0].text, /^已记到你的笔记 p1：先跑测试。从下一轮起自动带入；笔记还可写 1990 字。$/);
	const forgot = await tool.execute("2", { action: "forget", entry: "p4" });
	assert.equal(forgot.content[0].text, "已删除笔记 p4：旧笔记。");
	await assert.rejects(
		tool.execute("3", { action: "save", scope: "global", text: "偏好", evidence: "帮我看看" }),
		/用户本轮没有明确要求记住或忘记/,
	);
	assert.deepEqual(calls, [
		["save", { scope: "partner", text: "先跑测试" }],
		["forget", { entry: "p4" }],
	]);
});
