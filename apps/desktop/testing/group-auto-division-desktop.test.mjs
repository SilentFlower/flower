import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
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

async function until(check, timeout = 30000) {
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
const judged = (divide, extra = {}) => ({ text: JSON.stringify({ divide }), ...extra });

/**
 * 三位伙伴的群（审查只读、开发与测试自动编辑），负责人为开发。
 * 成员的回复按系统提示里的伙伴身份取各自的脚本，用完时回复 NO_REPLY；判断请求按 verdicts 队列应答，用完时不分工。
 */
async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-group-auto-division-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const calls = [];
	const scripts = new Map();
	const script = (name, ...replies) => scripts.set(name, [...(scripts.get(name) ?? []), ...replies]);
	const verdicts = [];
	const model = await startMockModel({
		divideReply: () => verdicts.shift() ?? judged(false),
		async attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
			const call = {
				partner: system.match(/你是用户的伙伴「(.+?)」/)?.[1],
				user: textOf(messages.findLast(({ role }) => role === "user")),
				last: messages.at(-1),
				tools: model.observations.tools.at(-1) ?? [],
			};
			calls.push(call);
			const next = scripts.get(call.partner)?.shift();
			return next ?? { text: "NO_REPLY" };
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
	const group = await api.saveGroup({ name: "登录页改版", members, leader: developer.id, workspaceId });
	await api.selectGroup(group.id);
	const id = group.id;
	/** 群里没有进行中的轮次后读记录。 */
	const idle = async () => {
		await desktop.state((state) => state.group?.running === false);
		return api.groupHistory(id);
	};
	/** 等到记录最后一条满足条件且群里空闲。 */
	const settled = async (check) => {
		await until(async () => check((await api.groupHistory(id)).at(-1)));
		return idle();
	};
	return {
		root,
		desktop,
		api,
		id,
		members,
		developer,
		calls,
		script,
		verdicts,
		model,
		idle,
		settled,
		profile: join(root, "profile", "local-workbench"),
	};
}

test("自动安排分工：判为要分工时标记消息、负责人出卡；重拟后仍可改为讨论；改为讨论后伙伴们开放接话且负责人看到原消息", {
	timeout: 120000,
}, async (t) => {
	const { desktop, api, id, developer, calls, script, verdicts, model, idle, settled } = await setup(t);
	const plans = async (count) => {
		await until(async () => (await api.groupHistory(id)).filter(({ kind }) => kind === "plan").length >= count);
		return (await idle()).filter(({ kind }) => kind === "plan");
	};
	assert.equal((await api.state()).groups.find((group) => group.id === id).autoDivide, true);

	// 一、判断期间显示「正在看要不要分工」；判为要分工后消息标 auto，负责人按拟计划只读运行并出卡（带 auto 与原消息）。
	verdicts.push(judged(true, { hangMs: 800 }));
	script(
		"开发",
		propose("先改再测", [
			["开发", "改 a.txt"],
			["测试", "写测试 b.txt"],
		]),
	);
	await api.sendGroup(id, "把 a.txt 改成新版并补测试");
	assert.equal((await desktop.state((state) => state.group?.mode === "judging")).group.running, true);
	await assert.rejects(api.divideGroup(id, "再分一次"), /伙伴们还在说/);
	let [plan] = await plans(1);
	assert.equal(model.observations.divides.length, 1);
	const [judge] = model.observations.divides;
	assert.equal(judge.model, "local-test");
	assert.equal(judge.reasoning, null);
	assert.match(
		judge.body,
		/^群「登录页改版」，你是负责人「开发」。\n群成员：\n- 审查：审查的简介\n- 开发：开发的简介\n- 测试：测试的简介\n<user_request>\n把 a\.txt 改成新版并补测试\n<\/user_request>$/,
	);
	assert.equal(calls[0].partner, "开发");
	assert.ok(calls[0].tools.includes("propose_division"));
	assert.equal(calls[0].tools.includes("write_file"), false);
	assert.match(calls[0].user, /^用户请你作为负责人安排分工：把 a\.txt 改成新版并补测试\n/);
	let history = await api.groupHistory(id);
	assert.deepEqual(
		history.map(({ kind, division }) => [kind, division]),
		[
			["user", "auto"],
			["plan", undefined],
		],
	);
	const source = history[0].id;
	assert.deepEqual([plan.status, plan.auto, plan.source, plan.leader], ["draft", true, source, developer.id]);

	// 二、有草稿时发的消息是修改意见：不再判断，重拟出的新卡仍是自动安排的。
	script("开发", propose("先改再测，测试跑一遍", [["测试", "写测试 b.txt 并跑一遍"]]));
	await api.sendGroup(id, "测试那步也要跑一遍");
	const revised = await plans(2);
	assert.deepEqual(
		revised.map(({ status, auto, source }) => [status, auto, source]),
		[
			["revised", true, source],
			["draft", true, source],
		],
	);
	assert.equal(model.observations.divides.length, 1);
	plan = revised[1];

	// 三、改为讨论：卡标已取消并记 discussed，三位按顺序开放接话；负责人的提示里有原消息与修改意见。
	await assert.rejects(api.discussGroupPlan(id, revised[0].id), /这份计划已经开始、已重拟或已取消。/);
	calls.length = 0;
	script("审查", { text: "我先看看 a.txt。" });
	await api.discussGroupPlan(id, plan.id);
	history = await settled((last) => last?.kind === "round");
	plan = history.find((item) => item.id === plan.id);
	assert.deepEqual([plan.status, plan.discussed], ["cancelled", true]);
	assert.equal(history.at(-1).end, "quiet");
	assert.deepEqual(
		calls.map(({ partner }) => partner),
		["审查", "开发", "测试"],
	);
	const leaderTurn = calls.find(({ partner }) => partner === "开发");
	assert.match(leaderTurn.user, /用户：把 a\.txt 改成新版并补测试\n用户：测试那步也要跑一遍\n审查：我先看看 a\.txt。/);
	assert.match(calls[0].user, /用户：把 a\.txt 改成新版并补测试/);
	await assert.rejects(api.discussGroupPlan(id, plan.id), /这份计划已经开始、已重拟或已取消。/);

	// 四、手动安排分工的计划没有「改为讨论」，也不经过判断。
	script("开发", propose("一步", [["开发", "改 a.txt"]]));
	await api.divideGroup(id, "改 a.txt");
	const manual = (await plans(3)).at(-1);
	assert.equal(manual.auto, undefined);
	assert.equal(model.observations.divides.length, 1);
	await assert.rejects(api.discussGroupPlan(id, manual.id), /只有自动安排的计划可以改为讨论。/);
	await api.cancelGroupPlan(id, manual.id);
});

test("自动安排分工：不分工、读不懂、出错与超时照常讨论；@ 人与关掉开关不判断；判断期间插话与停止；负责人直接回答后可继续讨论", {
	timeout: 180000,
}, async (t) => {
	const { desktop, api, id, members, developer, calls, script, verdicts, model, idle, settled, profile } =
		await setup(t);
	const divides = () => model.observations.divides.length;
	/** 发一条消息，等这一轮的结束行；返回这次新增的记录与被问的成员。 */
	const round = async (text) => {
		const before = (await api.groupHistory(id)).length;
		calls.length = 0;
		await api.sendGroup(id, text);
		await until(async () => {
			const history = await api.groupHistory(id);
			return history.length > before + 1 && history.at(-1).kind === "round";
		});
		return { added: (await idle()).slice(before), asked: calls.map(({ partner }) => partner) };
	};

	// 一、不分工、读不懂、401、超时：都按顺序开放接话，群里没有失败的记录，也没有计划卡。
	const cases = [judged(false), { text: "要分工" }, { status: 401 }, judged(true, { hangMs: 11000 })];
	for (const [index, verdict] of cases.entries()) {
		verdicts.push(verdict);
		const { added, asked } = await round(`第 ${index} 件事`);
		assert.equal(divides(), index + 1);
		assert.deepEqual(asked, ["审查", "开发", "测试"], JSON.stringify(verdict));
		assert.deepEqual(
			added.map(({ kind, division, end }) => [kind, division, end]),
			[
				["user", undefined, undefined],
				["round", undefined, "quiet"],
			],
		);
	}

	// 二、@ 某位或 @所有人：不判断，照常点名。
	script("审查", { text: "在。" });
	assert.deepEqual((await round("@审查 在吗")).asked, ["审查"]);
	assert.deepEqual((await round("@所有人 早")).asked, ["审查", "开发", "测试"]);
	assert.equal(divides(), 4);

	// 三、判断期间又发一条（@ 了测试）：不等判断，两条一起讨论，按点名只问测试，它看到两条。
	verdicts.push(judged(true, { hangMs: 4000 }));
	calls.length = 0;
	script("测试", { text: "收到两条。" });
	await api.sendGroup(id, "先说第一句");
	await desktop.state((state) => state.group?.mode === "judging");
	// 判断请求已发到模型、还在等结果时插话。
	await until(() => divides() === 5);
	await api.sendGroup(id, "@测试 再补一句");
	let history = await settled((last) => last?.kind === "round");
	assert.deepEqual(
		calls.map(({ partner }) => partner),
		["测试"],
	);
	assert.match(calls[0].user, /用户：先说第一句\n用户：@测试 再补一句/);
	assert.deepEqual(
		history.slice(-4).map(({ kind, division, text, end }) => [kind, division, text ?? end]),
		[
			["user", undefined, "先说第一句"],
			["user", undefined, "@测试 再补一句"],
			["member", undefined, "收到两条。"],
			["round", undefined, "quiet"],
		],
	);
	assert.equal(divides(), 5);

	// 四、判断期间停止：写「这一轮已停止」，没有人被问。
	verdicts.push(judged(true, { hangMs: 4000 }));
	calls.length = 0;
	await api.sendGroup(id, "这件停下");
	await desktop.state((state) => state.group?.mode === "judging");
	await api.stopGroup(id);
	history = await settled((last) => last?.kind === "round");
	assert.equal(history.at(-1).end, "stopped");
	assert.equal(calls.length, 0);

	// 五、判为要分工、负责人调研后直接回答：回答贴进群里，再补一行结束行，可以继续讨论。
	verdicts.push(judged(true));
	script("开发", { text: "一步就能做完，我直接说：改第 3 行。" });
	calls.length = 0;
	await api.sendGroup(id, "a.txt 的标题怎么改");
	history = await settled((last) => last?.kind === "round");
	assert.deepEqual(
		history.slice(-3).map(({ kind, division, text, end }) => [kind, division, text ?? end]),
		[
			["user", "auto", "a.txt 的标题怎么改"],
			// 负责人拟计划的占位带 division: true，直接回答时原处改为发言。
			["member", true, "一步就能做完，我直接说：改第 3 行。"],
			["round", undefined, "quiet"],
		],
	);
	assert.equal(
		history.some(({ kind }) => kind === "plan"),
		false,
	);
	calls.length = 0;
	await api.continueGroup(id);
	await settled((last) => last?.kind === "round" && calls.length > 0);
	assert.deepEqual(
		calls.map(({ partner }) => partner),
		["审查", "开发", "测试"],
	);

	// 六、关掉开关：不判断，直接讨论；保存的群里记 autoDivide: false，重启后仍是关；打开后字段去掉。
	const judgedSoFar = divides();
	const saved = await api.saveGroup({ id, name: "登录页改版", members, leader: developer.id, autoDivide: false });
	assert.equal(saved.autoDivide, false);
	await assert.rejects(
		api.saveGroup({ id, name: "登录页改版", members, autoDivide: "off" }),
		/无效的自动安排分工设置。/,
	);
	assert.deepEqual((await round("不用判断了")).asked, ["审查", "开发", "测试"]);
	assert.equal(divides(), judgedSoFar);
	const stored = async () =>
		JSON.parse(await readFile(join(profile, "workbench.json"), "utf8")).groups.find((group) => group.id === id);
	assert.equal((await stored()).autoDivide, false);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.equal((await api.state()).groups.find((group) => group.id === id).autoDivide, false);
	await api.saveGroup({ id, name: "登录页改版", members, leader: developer.id, autoDivide: true });
	assert.equal("autoDivide" in (await stored()), false);
	assert.equal((await api.state()).groups.find((group) => group.id === id).autoDivide, true);
});
