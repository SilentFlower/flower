import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

async function until(check, timeout = 20000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const result = await check();
		if (result) return result;
		if (Date.now() > deadline) throw new Error("等待条件超时");
		await delay(30);
	}
}

const partner = (name, writeMode, preset) => ({
	name,
	intro: `${name}的简介`,
	persona: `${name}的人设`,
	writeMode,
	model: null,
	avatar: { preset },
});
const propose = (summary, steps) => ({
	toolCall: { name: "propose_division", args: { summary, steps: steps.map(([member, task]) => ({ member, task })) } },
});
const write = (path) => ({ toolCall: { name: "write_file", args: { path, content: path } } });
// 「测试」是自动编辑：先跑一条命令出审批卡（回环模型的审核缺省不放行），批准后再写工作区里的文件。
const check = { toolCall: { name: "run_command", args: { command: "node --version" } } };

test("群聊分工：负责人、只读拟计划与计划卡、调整与重拟、取消、逐步交接、失败处理、停止与重启", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-group-division-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 工作区是 Git 项目且有一个未提交的改动，计划卡据此提醒。
	execFileSync("git", ["init", "-q"], { cwd: workspace });
	await writeFile(join(workspace, "旧改动.txt"), "x");
	await writeFile(join(root, "外面.txt"), "工作区外的文件");
	// 回环模型按系统提示里的伙伴身份取各自的回复脚本；脚本用完时回复 NO_REPLY。
	const calls = [];
	const scripts = new Map();
	const script = (name, ...replies) => scripts.set(name, [...(scripts.get(name) ?? []), ...replies]);
	const model = await startMockModel({
		async attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
			const call = {
				partner: system.match(/你是用户的伙伴「(.+?)」/)?.[1],
				system,
				user: textOf(messages.findLast(({ role }) => role === "user")),
				last: messages.at(-1),
				tools: model.observations.tools.at(-1) ?? [],
			};
			calls.push(call);
			const next = scripts.get(call.partner)?.shift();
			return typeof next === "function" ? next(call) : (next ?? { text: "NO_REPLY" });
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await model.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "主服务", baseUrl: model.baseUrl, modelId: "local-test", apiKey: "" });
	const reviewer = await api.savePartner(partner("审查", "read", "a01"));
	const developer = await api.savePartner(partner("开发", "auto", "a02"));
	const tester = await api.savePartner(partner("测试", "auto", "a03"));
	desktop.choose(workspace);
	const workspaceId = await api.pickGroupWorkspace();
	const members = [reviewer.id, developer.id, tester.id];
	const group = await api.saveGroup({ name: "登录页改版", members, workspaceId });
	await api.selectGroup(group.id);
	const id = group.id;

	/** 群里没有进行中的轮次后读记录。 */
	const idle = async () => {
		await desktop.state((state) => state.group?.running === false);
		return api.groupHistory(id);
	};
	/** 等到第 count 份计划出现且群里空闲。 */
	const plans = async (count) => {
		await until(async () => (await api.groupHistory(id)).filter(({ kind }) => kind === "plan").length >= count);
		return (await idle()).filter(({ kind }) => kind === "plan");
	};
	/** 等某份计划到某个状态。 */
	const planIn = (planId, status) =>
		until(async () => (await api.groupHistory(id)).find((item) => item.id === planId && item.status === status));

	// 一、负责人：缺省第一位；可以设为开发；移出后回到第一位，加回来再设。
	let state = await api.state();
	assert.equal(state.group.leader, reviewer.id);
	await api.saveGroup({ id, name: "登录页改版", members, leader: developer.id });
	assert.equal((await api.state()).group.leader, developer.id);
	await api.saveGroup({ id, name: "登录页改版", members: [reviewer.id, tester.id], leader: developer.id });
	assert.equal((await api.state()).group.leader, reviewer.id);
	const saved = await api.saveGroup({ id, name: "登录页改版", members, leader: developer.id });
	assert.equal(saved.leader, developer.id);

	// 二、拟计划时停止：负责人读工作区外的文件在等批准，点停止后占位标已停止，没有计划卡，群里空闲。
	script("开发", { toolCall: { name: "read_text_file", args: { path: join(root, "外面.txt") } } });
	await api.divideGroup(id, "先看看外面的文件再分工");
	state = await desktop.state((current) => current.approval);
	assert.deepEqual([state.group.mode, state.approval.member.name], ["division", "开发"]);
	await api.stopGroup(id);
	await until(async () => (await api.groupHistory(id)).at(-1).status === "stopped");
	let history = await idle();
	assert.deepEqual(
		history.map((item) => [item.kind, item.kind === "user" ? item.division : item.status]),
		[
			["user", "request"],
			["member", "stopped"],
		],
	);
	assert.equal(history[1].division, true);

	// 三、不需要分工：负责人直接回答，按普通发言贴进群里，没有计划卡。
	calls.length = 0;
	script("开发", { text: "这件事一步就能做完，不用分工。" });
	await api.divideGroup(id, "把标题改成登录");
	await until(async () => (await api.groupHistory(id)).at(-1).status === "spoke");
	history = await idle();
	assert.equal(history.at(-1).text, "这件事一步就能做完，不用分工。");
	assert.equal(
		history.some(({ kind }) => kind === "plan"),
		false,
	);

	// 四、拟计划：只读工具加「提交分工」、分工说明、成员与只读标记；名字不在群里时报错，改对后出计划卡（带未提交改动数）。
	calls.length = 0;
	script(
		"开发",
		propose("先改再测", [["文档", "写说明"]]),
		propose("先改再测，最后审查", [
			["开发", "改 a.txt"],
			["审查", "写测试 b.txt"],
			["开发", "顺手改 README"],
			["审查", "审查改动"],
		]),
	);
	await api.divideGroup(id, "把 a.txt 改成新版并补测试");
	let [plan] = await plans(1);
	assert.equal(calls[0].partner, "开发");
	assert.match(calls[0].system, /当前是群聊分工：你是这次的负责人。/);
	assert.doesNotMatch(calls[0].system, /当前是计划模式/);
	assert.ok(calls[0].tools.includes("propose_division"));
	assert.ok(calls[0].tools.includes("read_text_file"));
	for (const name of ["write_file", "edit_file", "run_command", "submit_plan", "browser"])
		assert.equal(calls[0].tools.includes(name), false, name);
	assert.match(
		calls[0].user,
		/用户请你作为负责人安排分工：把 a\.txt 改成新版并补测试\n群里可以分配的成员：\n- 审查：审查的简介（只读：不能改文件、不能运行命令）\n- 开发：开发的简介\n- 测试：测试的简介/,
	);
	// 负责人上次被问之后群里只有它自己的回答，不另附群消息。
	assert.match(calls[0].user, /^用户请你作为负责人安排分工：/);
	assert.equal(calls[1].last.role, "tool");
	// 名字不在群里：工具参数按群成员名字校验，报错交回负责人改。
	assert.match(textOf(calls[1].last), /propose_division[\s\S]*审查[\s\S]*文档/);
	assert.deepEqual(
		{ ...plan, id: undefined, at: undefined },
		{
			id: undefined,
			at: undefined,
			kind: "plan",
			leader: developer.id,
			request: "把 a.txt 改成新版并补测试",
			summary: "先改再测，最后审查",
			steps: [
				{ partner: developer.id, name: "开发", avatar: { preset: "a02" }, task: "改 a.txt", status: "pending" },
				{ partner: reviewer.id, name: "审查", avatar: { preset: "a01" }, task: "写测试 b.txt", status: "pending" },
				{ partner: developer.id, name: "开发", avatar: { preset: "a02" }, task: "顺手改 README", status: "pending" },
				{ partner: reviewer.id, name: "审查", avatar: { preset: "a01" }, task: "审查改动", status: "pending" },
			],
			status: "draft",
			notes: [],
			dirty: 1,
		},
	);
	history = await api.groupHistory(id);
	// 负责人的「正在拟计划」占位已撤下，计划卡跟在任务后面。
	assert.deepEqual(
		history.slice(-2).map(({ kind, division }) => [kind, division]),
		[
			["user", "request"],
			["plan", undefined],
		],
	);
	await assert.rejects(api.divideGroup(id, "再分一次"), /已有一份分工计划/);

	// 五、开始前调整：至少一步、不能加步、伙伴须在群里、说明 1–300 字；换人、改说明、删步。
	const step = (who, task) => ({ partner: who.id, task });
	await assert.rejects(api.editGroupPlan(id, plan.id, []), /至少留一步。/);
	await assert.rejects(
		api.editGroupPlan(
			id,
			plan.id,
			Array.from({ length: 5 }, () => step(developer, "多一步")),
		),
		/计划不能加步。/,
	);
	await assert.rejects(api.editGroupPlan(id, plan.id, [{ partner: "x", task: "t" }]), /第 1 步的伙伴不在群里，请换人。/);
	await assert.rejects(api.editGroupPlan(id, plan.id, [step(developer, " ")]), /第 1 步的说明不能为空，最多 300 字。/);
	await api.editGroupPlan(id, plan.id, [
		step(developer, "改 a.txt"),
		step(tester, "写测试 b.txt"),
		step(reviewer, "审查 a.txt 与 b.txt"),
	]);
	[plan] = await plans(1);
	assert.deepEqual(
		plan.steps.map(({ name, task, status }) => `${name}:${task}:${status}`),
		["开发:改 a.txt:pending", "测试:写测试 b.txt:pending", "审查:审查 a.txt 与 b.txt:pending"],
	);

	// 六、修改意见：有草稿时发的消息交给负责人重拟，旧卡标已重拟，新卡带上这条意见。
	calls.length = 0;
	script(
		"开发",
		propose("先改再测，测试要跑一遍", [
			["开发", "改 a.txt"],
			["测试", "写测试 b.txt 并跑一遍"],
		]),
	);
	await api.sendGroup(id, "测试那步也要跑一遍");
	const revised = await plans(2);
	assert.deepEqual(
		revised.map(({ status }) => status),
		["revised", "draft"],
	);
	assert.deepEqual(revised[1].notes, ["测试那步也要跑一遍"]);
	assert.equal(revised[1].request, "把 a.txt 改成新版并补测试");
	assert.match(
		calls[0].user,
		/你上次拟的计划：先改再测，最后审查\n1\. 开发：改 a\.txt\n2\. 测试：写测试 b\.txt\n3\. 审查：审查 a\.txt 与 b\.txt\n用户的修改意见：测试那步也要跑一遍\n——\n按修改意见重拟/,
	);
	assert.equal((await api.groupHistory(id)).findLast(({ kind }) => kind === "user").division, "revision");

	// 七、取消：草稿标已取消，之后的消息恢复为普通讨论。
	await api.cancelGroupPlan(id, revised[1].id);
	await assert.rejects(api.cancelGroupPlan(id, revised[1].id), /这份计划已经开始、已重拟或已取消。/);
	await assert.rejects(api.startGroupPlan(id, revised[1].id), /这份计划已经开始、已重拟或已取消。/);
	script("审查", { text: "在。" });
	await api.sendGroup(id, "@审查 在吗");
	await until(async () => (await api.groupHistory(id)).at(-1).end === "quiet");
	history = await idle();
	assert.deepEqual(
		history.slice(-3).map((item) => item.text ?? item.end),
		["@审查 在吗", "在。", "quiet"],
	);
	assert.equal(history.filter(({ kind }) => kind === "plan").at(-1).status, "cancelled");

	// 八、执行：按序交给各步成员；第 2 步等批准时用户补充一句；后一步的提示带前面的交接、改过的文件与补充；全部完成。
	script(
		"开发",
		propose("改、测、审", [
			["开发", "改 a.txt"],
			["测试", "写测试 b.txt"],
			["审查", "审查 a.txt 与 b.txt"],
		]),
	);
	await api.divideGroup(id, "改 a.txt 并补测试");
	plan = (await plans(3)).at(-1);
	calls.length = 0;
	script("开发", write("a.txt"), { text: "改好了 a.txt，下一位注意编码。" });
	script("测试", check, write("b.txt"), { text: "b.txt 写好了。" });
	script("审查", { text: "审查通过。" });
	await api.startGroupPlan(id, plan.id);
	await assert.rejects(api.startGroupPlan(id, plan.id), /分工还在进行/);
	await assert.rejects(api.sendGroup(id, ""), /请输入有效的消息/);
	state = await desktop.state((current) => current.approval);
	assert.deepEqual([state.group.mode, state.approval.member.name, state.approval.group], ["plan", "测试", id]);
	assert.deepEqual(
		(await api.groupHistory(id)).find((item) => item.id === plan.id).steps.map(({ status }) => status),
		["done", "running", "pending"],
	);
	await api.sendGroup(id, "别动样式");
	assert.equal(await api.decideApproval(state.approval.id, "once"), true);
	plan = await planIn(plan.id, "done");
	history = await idle();
	const handoffs = history.filter(({ step }) => step?.plan === plan.id);
	assert.deepEqual(
		handoffs.map(({ name, step, text, files }) => [name, step.index, text, files]),
		[
			["开发", 0, "改好了 a.txt，下一位注意编码。", ["a.txt"]],
			["测试", 1, "b.txt 写好了。", ["b.txt"]],
			["审查", 2, "审查通过。", undefined],
		],
	);
	assert.deepEqual(
		plan.steps.map(({ status, message }) => [status, message]),
		handoffs.map(({ id: message }) => ["done", message]),
	);
	assert.deepEqual(plan.notes, ["别动样式"]);
	assert.equal(history.at(-1).end, "plan-done");
	assert.equal(history.find(({ text }) => text === "别动样式").division, "note");
	assert.equal(await readFile(join(workspace, "a.txt"), "utf8"), "a.txt");
	assert.equal(await readFile(join(workspace, "b.txt"), "utf8"), "b.txt");
	const asked = calls.filter(({ last }) => last.role === "user");
	assert.deepEqual(
		asked.map(({ partner }) => partner),
		["开发", "测试", "审查"],
	);
	// 执行的成员是普通请求：有写入工具，没有分工说明。
	assert.ok(asked[0].tools.includes("write_file"));
	assert.doesNotMatch(asked[0].system, /当前是群聊分工/);
	assert.match(
		asked[0].user,
		/^（群「登录页改版」的分工，共 3 步，现在轮到第 1 步）\n用户的任务：改 a\.txt 并补测试\n负责人的概述：改、测、审/,
	);
	assert.match(asked[0].user, /你负责第 1 步：改 a\.txt\n在群的工作区里直接动手/);
	assert.match(asked[1].user, /第 1 步 · 开发：改好了 a\.txt，下一位注意编码。\n（改过的文件：a\.txt）/);
	assert.doesNotMatch(asked[1].user, /别动样式/);
	assert.match(asked[2].user, /第 2 步 · 测试：b\.txt 写好了。\n（改过的文件：b\.txt）\n——\n用户补充的话：\n- 别动样式/);
	assert.equal((await api.state()).group.running, false);

	// 九、失败：某步失败时暂停，重试这一步、跳过，按所选继续；暂停中不能开讨论。
	script(
		"开发",
		propose("三步", [
			["开发", "第一步"],
			["测试", "第二步"],
			["审查", "第三步"],
		]),
	);
	await api.divideGroup(id, "做三步");
	plan = (await plans(4)).at(-1);
	model.faults.push({ status: 401, body: { error: { message: "invalid key" } } });
	await api.startGroupPlan(id, plan.id);
	plan = await planIn(plan.id, "paused");
	state = await desktop.state((current) => current.group?.paused);
	assert.equal(state.groups[0].busy, false);
	assert.equal(plan.steps[0].status, "failed");
	assert.equal(
		(await api.groupHistory(id)).find(({ id: message }) => message === plan.steps[0].message).status,
		"failed",
	);
	await assert.rejects(api.continueGroup(id), /分工还在进行/);
	await assert.rejects(api.resolveGroupPlan(id, plan.id, "later"), /请选择重试、跳过或停止。/);
	// 重试的第一步成功后，第二步的请求失败。
	script("开发", () => {
		model.faults.push({ status: 401, body: { error: { message: "invalid key" } } });
		return { text: "重试成功。" };
	});
	await api.resolveGroupPlan(id, plan.id, "retry");
	plan = await until(async () => {
		const current = (await api.groupHistory(id)).find((item) => item.id === plan.id);
		return current.status === "paused" && current.steps[1].status === "failed" && current;
	});
	assert.equal(plan.steps[0].status, "done");
	script("审查", { text: "第三步做完。" });
	await api.resolveGroupPlan(id, plan.id, "skip");
	plan = await planIn(plan.id, "done");
	assert.deepEqual(
		plan.steps.map(({ status }) => status),
		["done", "skipped", "done"],
	);
	assert.match(calls.at(-1).user, /2\. 测试：第二步（已跳过）/);
	await assert.rejects(api.resolveGroupPlan(id, plan.id, "retry"), /这份计划没有在等你处理。/);
	await idle();

	// 十、停止：执行中点停止，正在做的那步与计划都标已停止，写一条结束行；暂停时也能停止。
	script(
		"开发",
		propose("写 c", [
			["测试", "写 c.txt"],
			["审查", "审查 c.txt"],
		]),
	);
	await api.divideGroup(id, "写 c");
	plan = (await plans(5)).at(-1);
	script("测试", check, write("c.txt"));
	await api.startGroupPlan(id, plan.id);
	await desktop.state((current) => current.approval);
	await api.stopGroup(id);
	plan = await planIn(plan.id, "stopped");
	history = await idle();
	assert.deepEqual(
		plan.steps.map(({ status }) => status),
		["stopped", "pending"],
	);
	assert.equal(history.at(-1).end, "stopped");
	await assert.rejects(access(join(workspace, "c.txt")));
	script("开发", propose("一步", [["开发", "只有一步"]]));
	await api.divideGroup(id, "一步");
	plan = (await plans(6)).at(-1);
	model.faults.push({ status: 401, body: { error: { message: "invalid key" } } });
	await api.startGroupPlan(id, plan.id);
	await planIn(plan.id, "paused");
	await api.resolveGroupPlan(id, plan.id, "stop");
	plan = await planIn(plan.id, "stopped");
	assert.equal(plan.steps[0].status, "failed");
	assert.equal((await idle()).at(-1).end, "stopped");

	// 十一、重启：执行中关掉，重启后计划标已停止、进行中的那步标中断，不自动继续。
	script("开发", propose("写 d", [["测试", "写 d.txt"]]));
	await api.divideGroup(id, "写 d");
	plan = (await plans(7)).at(-1);
	script("测试", check, write("d.txt"));
	await api.startGroupPlan(id, plan.id);
	await desktop.state((current) => current.approval);
	await desktop.restart();
	state = await desktop.state((current) => current.ready && current.group);
	assert.equal(state.group.running, false);
	history = await api.groupHistory(id);
	plan = history.find((item) => item.id === plan.id);
	assert.deepEqual([plan.status, plan.steps[0].status], ["stopped", "interrupted"]);
	assert.equal(history.find(({ step }) => step?.plan === plan.id).status, "interrupted");

	// 十二、负责人被删除：负责人回到第一位成员。
	await api.removePartner(developer.id);
	assert.equal((await api.state()).group.leader, reviewer.id);

	// 十三、写盘失败：执行中群聊记录写不进去（记录文件被换成同名目录），群交还轮次、不再显示进行中；恢复后还能安排分工。
	script("审查", propose("写 e", [["测试", "写 e.txt"]]));
	await api.divideGroup(id, "写 e");
	plan = (await plans(8)).at(-1);
	script("测试", check, write("e.txt"), { text: "e 写好了。" });
	await api.startGroupPlan(id, plan.id);
	state = await desktop.state((current) => current.approval);
	const record = join(root, "profile", "local-workbench", "groups", `${id}.json`);
	await rm(record);
	await mkdir(join(record, "占位"), { recursive: true });
	assert.equal(await api.decideApproval(state.approval.id, "once"), true);
	state = await desktop.state((current) => current.group?.running === false);
	assert.equal(state.groups[0].busy, false);
	await rm(record, { recursive: true });
	script("审查", propose("写 f", [["测试", "写 f.txt"]]));
	await api.divideGroup(id, "写 f");
	assert.equal((await plans(9)).at(-1).summary, "写 f");
});
