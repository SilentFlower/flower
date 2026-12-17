import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
	checkedDelegation,
	createDelegationTool,
	delegatedFrom,
	delegatedPrompt,
	delegatesFrom,
	delegationLimits,
	delegationReply,
} from "../workbench/partner-delegation.mjs";

const session = "11111111-1111-4111-8111-111111111111";
const requestId = "22222222-2222-4222-8222-222222222222";

test("交给伙伴：名单与发起者的帧字段核对", () => {
	assert.deepEqual(delegatesFrom(undefined), []);
	assert.deepEqual(
		delegatesFrom([
			{ name: "审查", intro: "看代码", writeMode: "read" },
			{ name: "审查", intro: "重名", writeMode: "auto" },
			{ name: "执行", writeMode: "auto" },
			{ name: "越权", intro: "", writeMode: "ask" },
			{ name: "", writeMode: "read" },
			{ name: "名".repeat(21), writeMode: "read" },
			{ name: "文档", intro: "长".repeat(90), writeMode: "full" },
		]),
		[
			{ name: "审查", intro: "看代码", writeMode: "read" },
			{ name: "执行", intro: "", writeMode: "auto" },
			{ name: "文档", intro: "长".repeat(80), writeMode: "full" },
		],
	);
	assert.deepEqual(delegatedFrom({ by: "Flower", session, requestId, extra: 1 }), { by: "Flower", session, requestId });
	assert.equal(delegatedFrom({ by: "", session, requestId }), undefined);
	assert.equal(delegatedFrom({ by: "审查", session: "x", requestId }), undefined);
	assert.equal(delegatedFrom(undefined), undefined);
	assert.match(delegatedPrompt("审查"), /^【委派】这条对话里的消息是「审查」在与用户的对话中交给你的事/);
	assert.match(delegatedPrompt("审查"), /不要再交给别的伙伴；你无法向用户提问/);
});

test("交给伙伴：参数校验、说明里的名单、交给 Main 的字段与回复截断", async () => {
	const roster = [
		{ name: "审查", intro: "看代码", writeMode: "read" },
		{ name: "执行", intro: "", writeMode: "auto" },
	];
	assert.throws(
		() => checkedDelegation({ partner: "测试", task: "x" }, roster),
		/没有可以交给的伙伴「测试」。可以交给：审查、执行。/,
	);
	assert.throws(() => checkedDelegation({ partner: "审查", task: "  " }, roster), /交代的事不能为空/);
	assert.throws(
		() => checkedDelegation({ partner: "审查", task: "x".repeat(delegationLimits.task + 1) }, roster),
		/最多 16000 字符/,
	);
	assert.deepEqual(checkedDelegation({ partner: " 执行 ", task: " 改 a.txt " }, roster), {
		partner: "执行",
		task: "改 a.txt",
	});
	const calls = [];
	const [tool] = createDelegationTool(roster, async (fields) => {
		calls.push(fields);
		return { name: "执行", reply: "已改好。" };
	});
	assert.equal(tool.name, "ask_partner");
	assert.match(tool.description, /- 审查（只读）：看代码\n- 执行（自动编辑）\n/);
	assert.match(tool.description, /每轮最多交 5 次/);
	assert.deepEqual(tool.parameters.properties.partner.enum, ["审查", "执行"]);
	const result = await tool.execute("call-1", { partner: "执行", task: "把 a.txt 改成 B" });
	assert.equal(result.content[0].text, "「执行」的回复：\n已改好。");
	assert.deepEqual(calls, [{ toolCallId: "call-1", partner: "执行", task: "把 a.txt 改成 B" }]);
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(tool.execute("call-2", { partner: "执行", task: "x" }, aborted.signal));
	assert.equal(calls.length, 1);
	assert.equal(delegationReply("短"), "短");
	const long = delegationReply("长".repeat(delegationLimits.reply + 5));
	assert.ok(long.startsWith("长".repeat(delegationLimits.reply)));
	assert.match(long, /（回复超过 16000 字符，后面的部分没有带回，完整内容在往来记录里。）$/);
});

test("往来卡片：按当前伙伴的名字拆出伙伴与交代的事，等待说明写明在等谁", () => {
	// 组件只在使用时调用 DOM 工具，加载时提供同名替身即可测试纯逻辑。
	const window = { flowerUI: { element() {}, icon() {}, button() {}, feedback() {} } };
	runInNewContext(readFileSync(new URL("../workbench/ui/partner-delegation.js", import.meta.url), "utf8"), { window });
	const { split, waiting } = window.flowerDelegations;
	const partners = [
		{ id: "a", name: "审" },
		{ id: "b", name: "审查" },
	];
	const shown = split("审查：看一下：登录页", partners);
	assert.deepEqual([shown.partner.id, shown.name, shown.task], ["b", "审查", "看一下：登录页"]);
	assert.deepEqual({ ...split("审", partners), partner: undefined }, { partner: undefined, name: "审", task: "" });
	// 改名或删除后找不到时，取第一个「：」之前作名字。
	assert.deepEqual({ ...split("旧名：改文件", partners) }, { name: "旧名", task: "改文件" });
	assert.deepEqual({ ...split(undefined, partners) }, { name: "伙伴", task: "" });
	const steps = [
		{ toolName: "ask_partner", target: "审查：看", endedAt: undefined },
		{ toolName: "ask_partner", target: "执行：改", endedAt: 1 },
		{ toolName: "ask_partner", target: "旧名：写" },
		{ toolName: "read_text_file", target: "a.txt" },
	];
	assert.equal(waiting(steps, partners), "等待「审查」、「旧名」回复");
	assert.equal(waiting(steps.slice(1, 2), partners), undefined);
});
