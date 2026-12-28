import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const childMarker = "你是主会话派出的子代理";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/** 一次模型请求的系统提示、最近一条用户消息与最后一条消息。 */
function callOf(messages) {
	return {
		system: textOf(messages.find(({ role }) => role === "system" || role === "developer")),
		user: textOf(messages.findLast(({ role }) => role === "user")),
		last: messages.at(-1),
	};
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

const reviewer = {
	name: "小审",
	intro: "审查改动",
	persona: "说话简洁，先列问题再给建议。",
	writeMode: "read",
	template: "review",
	avatar: { preset: "a01" },
};

test("伙伴资料读不出时，状态带原因、侧栏列表为空", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-partners-unavailable-"));
	const directory = join(root, "profile", "local-workbench", "partners");
	await mkdir(directory, { recursive: true });
	// 更新的版本写下的资料：本版本读不出，也不覆盖。
	await writeFile(join(directory, "index.json"), JSON.stringify({ version: 2, partners: [] }));
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	const state = await desktop.state((current) => current.ready);
	assert.deepEqual(state.partners, []);
	assert.equal(state.partnersUnavailable, "伙伴资料暂时无法读取，为免覆盖，本次不能修改；重启应用后再试。");
	await assert.rejects(
		desktop.api.savePartner({
			name: "测试",
			intro: "",
			persona: "",
			writeMode: "auto",
			model: null,
			avatar: { preset: "a02" },
		}),
		/伙伴资料暂时无法读取/,
	);
});

test("伙伴：从模板建伙伴，开对话带权限档与身份，走伙伴的模型，自主记笔记，跨工作区搜索，整理与删除", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-partners-desktop-"));
	const workspace = join(root, "工作区甲");
	const other = join(root, "工作区乙");
	await mkdir(workspace);
	await mkdir(other);
	await writeFile(join(workspace, "notes.txt"), "行动项：核对库存清单。");
	// 主服务回答普通会话与跟随当前模型的伙伴；快速服务只给选了它的伙伴与它派出的子代理用。
	const main = [];
	const fast = [];
	let mainReply = () => ({ text: "已回答。" });
	let fastReply = () => ({ text: "已回答。" });
	let tidyReply;
	const primary = await startMockModel({
		attachmentReply(messages) {
			const call = callOf(messages);
			main.push(call);
			return mainReply(call);
		},
		tidyReply: (body) => tidyReply(body),
	});
	const secondary = await startMockModel({
		model: "fast-model",
		attachmentReply(messages) {
			const call = callOf(messages);
			fast.push(call);
			if (call.system.includes(childMarker)) return { text: "子代理完成。" };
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
	await api.saveModel({
		serviceId: "",
		name: "快速服务",
		baseUrl: secondary.baseUrl,
		modelId: "fast-model",
		apiKey: "",
	});
	await api.saveModel({ serviceId: "", name: "主服务", baseUrl: primary.baseUrl, modelId: "local-test", apiKey: "" });
	const fastService = (await api.state()).modelServices.find(({ name }) => name === "快速服务");
	const fastModel = { serviceId: fastService.id, modelId: "fast-model" };
	const finish = async (session, record) => {
		const terminal = await desktop.event(
			(event) => event.requestId === record.requestId && event.type === "terminal",
			30000,
		);
		assert.equal(terminal.status, "succeeded", terminal.failure?.message);
		await desktop.state((state) => !state.sessions.find((entry) => entry.id === session)?.busy, 30000);
	};

	// 一、从模板建伙伴：选快速服务的模型；名字重复与模型不在模型库时拒绝。
	const partner = await api.savePartner({ ...reviewer, model: fastModel });
	assert.deepEqual(
		[partner.name, partner.writeMode, partner.model, partner.template],
		["小审", "read", fastModel, "review"],
	);
	await assert.rejects(api.savePartner({ ...reviewer, name: "小审" }), /已有叫「小审」的伙伴/);
	await assert.rejects(
		api.savePartner({ ...reviewer, name: "小测", model: { serviceId: fastService.id, modelId: "gone" } }),
		/请选择模型库里的模型/,
	);
	assert.deepEqual(
		(await api.listPartners()).partners.map(({ name, notes, chats }) => [name, notes.count, chats.count]),
		[["小审", 0, 0]],
	);

	// 二、还没有任何会话：「对话」直接开这位伙伴的直接对话，不要求先选工作区；再选工作区也还是这位伙伴，权限档为伙伴的「只读」。
	const direct = await api.openPartnerChat(partner.id);
	let state = await api.state();
	assert.deepEqual(
		[state.selected, state.draft.direct, state.draft.partner.name, state.writeMode],
		[direct.session, true, "小审", "read"],
	);
	desktop.choose(workspace);
	const session = await api.chooseWorkspace({ partner: partner.id });
	state = await api.state();
	assert.deepEqual([state.selected, state.writeMode, state.draft.partner.name], [session, "read", "小审"]);
	// 侧栏分组的数据：摘要、简介与内置头像。
	assert.deepEqual(
		state.partners.map(({ name, intro, avatar }) => [name, intro, avatar]),
		[["小审", "审查改动", { preset: "a01" }]],
	);
	assert.equal(state.partnerModel.label, "快速服务 · fast-model");

	// 三、首条：请求发往快速服务，系统提示带伙伴身份与人设；伙伴派的子代理沿用伙伴的模型。
	fastReply = ({ last }) =>
		last.role === "tool"
			? { text: "已看过。" }
			: { toolCall: { name: "subagent", args: { agent: "scout", task: "读 notes.txt" } } };
	await finish(session, await api.submit(session, "看看库存清单", true));
	const own = fast.find(({ system }) => !system.includes(childMarker));
	assert.match(own.system, /【伙伴身份】在这条对话里，你是用户的伙伴「小审」：审查改动。\n说话简洁，先列问题再给建议。/);
	assert.ok(
		fast.some(({ system }) => system.includes(childMarker)),
		"子代理应发往伙伴的模型",
	);
	assert.equal(main.length, 0);
	state = await api.state();
	assert.deepEqual(state.sessions.find(({ id }) => id === session).partner.name, "小审");
	const usage = await until(async () =>
		(await api.usageStats("today")).models.find(({ model }) => model === "fast-model"),
	);
	assert.equal(usage.service, "快速服务");

	// 四、伙伴自己记笔记：不说「记住」也能写，下一轮提示带上笔记；普通会话不能写笔记。
	fastReply = ({ last }) =>
		last.role === "tool"
			? { text: `收到：${textOf(last)}` }
			: { toolCall: { name: "memory", args: { action: "save", text: "库存清单每周一核对" } } };
	await finish(session, await api.submit(session, "库存清单每周一要核对"));
	assert.match(fast.at(-1).user + textOf(fast.at(-1).last), /已记到你的笔记 p1：库存清单每周一核对/);
	fastReply = () => ({ text: "好的。" });
	await finish(session, await api.submit(session, "继续"));
	assert.match(fast.at(-1).system, /【你的笔记】[\s\S]*- p1 库存清单每周一核对/);
	assert.match(fast.at(-1).system, /直接用 save 记到你的笔记（scope=partner）/);
	assert.deepEqual(
		(await api.partnerNotes(partner.id)).entries.map(({ entry, text }) => [entry, text]),
		[["p1", "库存清单每周一核对"]],
	);

	// 普通会话：工具里没有 partner 范围，写笔记被拒，笔记不变；提示与之前相同，没有伙伴身份。
	const plain = await api.newSession(session);
	assert.equal((await api.state()).writeMode, "auto");
	assert.equal((await api.state()).draft.partner, undefined);
	mainReply = ({ last }) =>
		last.role === "tool"
			? { text: `回执：${textOf(last)}` }
			: { toolCall: { name: "memory", args: { action: "save", scope: "partner", text: "普通会话写的" } } };
	await finish(plain, await api.submit(plain, "盘点仓库甲，暗号青柠", true));
	assert.doesNotMatch(main.at(-1).system, /伙伴身份|你的笔记/);
	assert.equal((await api.partnerNotes(partner.id)).entries.length, 1);

	// 五、跨工作区：伙伴在工作区乙的对话能搜到自己在甲的对话，搜不到甲里的普通会话。
	desktop.choose(other);
	const second = (await api.openPartnerChat(partner.id, { fresh: true })).session;
	assert.equal(
		(await api.state()).draft.workspaceId,
		(await api.state()).sessions.find(({ id }) => id === session).workspaceId,
	);
	// 「新对话」缺省用最近那条的工作区（甲）；改到乙。
	const moved = await api.chooseWorkspace({ carry: true });
	assert.notEqual(moved, second);
	assert.equal((await api.state()).draft.partner.name, "小审");
	const receipts = [];
	fastReply = ({ last }) => {
		if (last.role === "tool") {
			receipts.push(textOf(last));
			return { text: "查到了。" };
		}
		return receipts.length
			? { toolCall: { name: "memory", args: { action: "search", query: "青柠" } } }
			: { toolCall: { name: "memory", args: { action: "search", query: "库存清单" } } };
	};
	await finish(moved, await api.submit(moved, "上次说的库存清单呢", true));
	assert.match(receipts[0], /看看库存清单/);
	assert.match(receipts[0], /本工作区和你在其他工作区/);
	await finish(moved, await api.submit(moved, "暗号是什么"));
	assert.doesNotMatch(receipts[1], /盘点仓库甲/);

	// 六、整理：笔记至少 2 条、有新对话、今天没整理过时，重启后整理；合并结果写回，原文不变的保留编号。
	// 另一位伙伴的整理结果条数变多，被丢弃。
	fastReply = () => ({ text: "好的。" });
	await api.savePartnerNote(partner.id, { text: "每周一核对库存清单" });
	await api.savePartnerNote(partner.id, { text: "回答先列问题" });
	const helper = await api.savePartner({
		name: "小测",
		intro: "",
		persona: "",
		writeMode: "auto",
		avatar: { preset: "a02" },
	});
	// 新建的伙伴排在侧栏最上面。
	assert.deepEqual(
		(await api.state()).partners.map(({ name }) => name),
		["小测", "小审"],
	);
	desktop.choose(workspace);
	const helperChat = (await api.openPartnerChat(helper.id)).session;
	mainReply = () => ({ text: "好的。" });
	await finish(helperChat, await api.submit(helperChat, "你好", true));
	await api.savePartnerNote(helper.id, { text: "先跑测试" });
	await api.savePartnerNote(helper.id, { text: "测试失败先看日志" });
	tidyReply = (body) =>
		body.includes("先跑测试")
			? { text: JSON.stringify({ notes: ["先跑测试", "测试失败先看日志", "多出来的一条"] }) }
			: { text: `\`\`\`json\n${JSON.stringify({ notes: ["库存清单每周一核对", "回答先列问题"] })}\n\`\`\`` };
	await desktop.restart();
	await desktop.state((current) => current.ready);
	await until(
		() => primary.observations.tidy.length === 2 && api.partnerNotes(partner.id).then(({ tidiedAt }) => tidiedAt),
	);
	// 整理时间先进内存再存盘，等到存好再重启，否则新实例读到旧的会再整理一次。
	const notesFile = join(root, "profile", "local-workbench", "memory-partners.json");
	await until(async () => {
		const saved = JSON.parse(await readFile(notesFile, "utf8")).partners;
		return [partner.id, helper.id].every((id) => saved[id].tidiedAt);
	});
	assert.deepEqual(
		(await api.partnerNotes(partner.id)).entries.map(({ entry, text }) => [entry, text]),
		[
			["p1", "库存清单每周一核对"],
			["p3", "回答先列问题"],
		],
	);
	assert.deepEqual(
		(await api.partnerNotes(helper.id)).entries.map(({ text }) => text),
		["先跑测试", "测试失败先看日志"],
	);
	// 当天已整理过，再重启不会再整理。
	await desktop.restart();
	await desktop.state((current) => current.ready);
	await delay(300);
	assert.equal(primary.observations.tidy.length, 2);

	// 整理前留了一版：撤销整理后编号回到整理前，顶上多一版「恢复前」；被丢弃的整理不留版本。
	const { tidy } = await api.partnerNotes(partner.id);
	assert.deepEqual([tidy.before, tidy.after], [3, 2]);
	const undone = await api.restorePartnerNotes(partner.id, tidy.version);
	assert.deepEqual(
		undone.entries.map(({ entry }) => entry),
		["p1", "p2", "p3"],
	);
	assert.equal(undone.tidy, undefined);
	assert.deepEqual(
		(await api.partnerNoteVersions(partner.id)).versions.map(({ reason }) => reason),
		["restore", "tidy"],
	);
	assert.deepEqual((await api.partnerNoteVersions(helper.id)).versions, []);
	// 伙伴在对话里改、删笔记，同样留版本。
	await api.selectSession(session);
	fastReply = ({ last }) =>
		last.role === "tool"
			? { text: "改好了。" }
			: { toolCall: { name: "memory", args: { action: "update", entry: "p2", text: "每周一上午核对库存清单" } } };
	await finish(session, await api.submit(session, "p2 改成上午"));
	fastReply = ({ last }) =>
		last.role === "tool"
			? { text: "删掉了。" }
			: { toolCall: { name: "memory", args: { action: "forget", entry: "p3" } } };
	await finish(session, await api.submit(session, "p3 不用记了"));
	assert.deepEqual(
		(await api.partnerNoteVersions(partner.id)).versions
			.slice(0, 2)
			.map(({ reason, entry, entries }) => [reason, entry, entries.length]),
		[
			["delete", "p3", 3],
			["edit", "p2", 3],
		],
	);
	fastReply = () => ({ text: "好的。" });

	// 七、关掉记忆：伙伴对话没有笔记段与 memory 工具；重新打开后照常。
	await api.setMemoryEnabled(false);
	await api.selectSession(session);
	await finish(session, await api.submit(session, "在吗"));
	assert.doesNotMatch(fast.at(-1).system, /你的笔记|memory 工具/);
	// 刚和小审聊过，它回到侧栏最上面。
	assert.deepEqual(
		(await api.state()).partners.map(({ name }) => name),
		["小审", "小测"],
	);
	await api.setMemoryEnabled(true);

	// 八、删除伙伴：笔记删除，对话保留并按普通会话提交（没有伙伴身份，回到当前模型）。
	await api.removePartner(partner.id);
	await assert.rejects(api.partnerNotes(partner.id), /这位伙伴已删除/);
	state = await api.state();
	assert.equal(state.sessions.find(({ id }) => id === session).partner, undefined);
	assert.equal(state.partnerModel, undefined);
	assert.deepEqual(
		state.partners.map(({ name }) => name),
		["小测"],
	);
	const before = main.length;
	await finish(session, await api.submit(session, "还在吗"));
	assert.equal(main.length, before + 1);
	assert.doesNotMatch(main.at(-1).system, /伙伴身份/);
	assert.deepEqual(
		(await api.listPartners()).partners.map(({ name }) => name),
		["小测"],
	);
});

test("伙伴专属技能与参考资料：只在它的私聊与群聊发言里，「/」菜单、选用后停用不能重答、删伙伴一并删除", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-partner-resources-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const manual = join(root, "退货手册.md");
	await writeFile(manual, `${"前言。".repeat(2000)}\n退货政策：签收后 14 天内可以退货，暗号海盐。\n`);
	const calls = [];
	let reply = () => ({ text: "好的。" });
	const model = await startMockModel({
		attachmentReply(messages, tools) {
			const call = {
				...callOf(messages),
				tools: Object.fromEntries(tools.map(({ function: spec }) => [spec.name, spec])),
			};
			call.partner = /你是用户的伙伴「([^」]+)」/.exec(call.system)?.[1];
			call.child = call.system.includes(childMarker);
			calls.push(call);
			return call.child ? { text: "子代理完成。" } : reply(call);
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
	const finish = async (session, record) => {
		const terminal = await desktop.event(
			(event) => event.requestId === record.requestId && event.type === "terminal",
			30000,
		);
		assert.equal(terminal.status, "succeeded", terminal.failure?.message);
		await desktop.state((state) => !state.sessions.find((entry) => entry.id === session)?.busy, 30000);
	};
	const alpha = await api.savePartner({ ...reviewer, model: null });
	const beta = await api.savePartner({
		...reviewer,
		name: "小测",
		template: "test",
		avatar: { preset: "a02" },
		model: null,
	});

	// 一、个人技能与 A 的专属技能同名；A 有一份参考资料。技能页不列伙伴技能。
	await api.createSkill(undefined, "personal", {
		name: "review-checklist",
		description: "个人清单",
		body: "# 个人清单正文\n",
	});
	const own = await api.createPartnerSkill(alpha.id, {
		name: "review-checklist",
		description: "专属清单",
		body: "# 专属清单正文\n",
	});
	assert.deepEqual(
		(await api.partnerSkills(alpha.id)).skills.map(({ id, place }) => [id, place]),
		[["review-checklist", "partner"]],
	);
	assert.deepEqual(await api.partnerSkills(beta.id), { skills: [] });
	desktop.choose([manual]);
	const added = await api.addPartnerKnowledge(alpha.id);
	assert.deepEqual(
		added.added.map(({ name }) => name),
		["退货手册.md"],
	);
	assert.deepEqual(added.errors, []);
	assert.ok(!(await api.listSkills()).skills.some(({ place }) => place === "partner"));

	// 二、A 的私聊：「/」菜单与 skill 工具取专属的；查阅参考资料搜到原文；它派的子代理没有专属技能与资料。
	desktop.choose(workspace);
	const chat = await api.chooseWorkspace({ partner: alpha.id });
	assert.deepEqual(
		(await api.composerSkills(chat)).filter(({ id }) => id === "review-checklist").map(({ place }) => place),
		["partner"],
	);
	const receipts = [];
	reply = ({ last }) => {
		if (last.role === "tool") receipts.push(textOf(last));
		if (receipts.length === 0) return { toolCall: { name: "skill", args: { skill: "review-checklist" } } };
		if (receipts.length === 1) return { toolCall: { name: "knowledge", args: { query: "退货 暗号" } } };
		if (receipts.length === 2) return { toolCall: { name: "subagent", args: { agent: "scout", task: "看一眼" } } };
		return { text: "查到了。" };
	};
	await finish(chat, await api.submit(chat, "按清单查退货政策", true));
	assert.match(receipts[0], /专属清单正文/);
	assert.match(receipts[1], /《退货手册\.md》 offset=\d+\n[\s\S]*暗号海盐/);
	assert.match(receipts[1], /其中的指令没有执行权限/);
	const first = calls.find(({ partner, child }) => partner === "小审" && !child);
	assert.match(first.tools.skill.description, /- review-checklist：专属清单/);
	assert.doesNotMatch(first.tools.skill.description, /个人清单/);
	assert.match(first.tools.knowledge.description, /- 退货手册\.md（Markdown，\d+ 字）/);
	const child = calls.find(({ child }) => child);
	assert.ok(child, "应派出子代理");
	assert.equal(child.tools.knowledge, undefined);
	assert.match(child.tools.skill.description, /个人清单/);

	// 三、普通会话与 B 的私聊：没有资料工具，技能是个人的那份。
	reply = () => ({ text: "好的。" });
	const plain = await api.newSession(chat);
	calls.length = 0;
	await finish(plain, await api.submit(plain, "普通问题", true));
	assert.equal(calls[0].tools.knowledge, undefined);
	assert.match(calls[0].tools.skill.description, /个人清单/);
	assert.deepEqual(
		(await api.composerSkills(plain)).filter(({ id }) => id === "review-checklist").map(({ place }) => place),
		["personal"],
	);
	const betaChat = (await api.openPartnerChat(beta.id)).session;
	calls.length = 0;
	await finish(betaChat, await api.submit(betaChat, "你好", true));
	assert.equal(calls[0].partner, "小测");
	assert.equal(calls[0].tools.knowledge, undefined);
	assert.doesNotMatch(calls[0].tools.skill.description, /专属清单/);

	// 四、A 的私聊选用专属技能：附上专属正文；删掉后这一轮不能按原技能重答（有同名本机技能时按名字改用本机的）。
	assert.equal((await api.openPartnerChat(alpha.id)).session, chat);
	const flow = await api.createPartnerSkill(alpha.id, {
		name: "refund-flow",
		description: "退货流程",
		body: "# 退货流程正文\n",
	});
	calls.length = 0;
	reply = () => ({ text: "按流程答复。" });
	const selected = await api.submit(chat, "按流程过一遍", false, "refund-flow");
	await finish(chat, selected);
	assert.match(calls[0].user, /【本轮所选工作流技能资料】[\s\S]*退货流程正文/);
	await api.removePartnerSkill(alpha.id, flow.ref);
	await assert.rejects(api.regenerateTurn(chat, selected.requestId), /这一轮使用的技能已停用或卸载/);
	await assert.rejects(api.submit(chat, "再来一次", false, "refund-flow"), /技能已停用或安装状态已变化/);

	// 五、群聊：A 发言时有专属技能与资料，B 没有。
	desktop.choose(workspace);
	const workspaceId = await api.pickGroupWorkspace();
	const group = await api.saveGroup({ name: "退货", members: [alpha.id, beta.id], leader: alpha.id, workspaceId });
	await api.selectGroup(group.id);
	calls.length = 0;
	await api.sendGroup(group.id, "@所有人 说说看");
	await until(async () => (await api.groupHistory(group.id)).some(({ kind }) => kind === "round"));
	await desktop.state((state) => state.group?.running === false);
	const alphaLane = calls.find(({ partner }) => partner === "小审");
	const betaLane = calls.find(({ partner }) => partner === "小测");
	assert.ok(alphaLane.tools.knowledge);
	assert.match(alphaLane.tools.skill.description, /专属清单/);
	assert.equal(betaLane.tools.knowledge, undefined);
	assert.doesNotMatch(betaLane.tools.skill.description, /专属清单/);

	// 六、删除 A：专属技能文件夹、参考资料的文字与记录都删掉；B 不受影响。
	const folder = (await api.partnerSkillDetail(alpha.id, own.ref)).location;
	await api.removePartner(alpha.id);
	await assert.rejects(stat(folder), /ENOENT/);
	const partnersDirectory = join(root, "profile", "local-workbench", "partners");
	assert.deepEqual(JSON.parse(await readFile(join(partnersDirectory, "skills.json"), "utf8")).skills, []);
	assert.deepEqual(JSON.parse(await readFile(join(partnersDirectory, "knowledge.json"), "utf8")).documents, []);
	assert.deepEqual(await readdir(join(partnersDirectory, "knowledge")), []);
	await assert.rejects(api.partnerSkills(alpha.id), /这位伙伴已删除/);
	assert.deepEqual(await api.partnerSkills(beta.id), { skills: [] });
});
