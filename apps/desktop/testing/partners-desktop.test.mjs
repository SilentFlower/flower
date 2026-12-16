import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
	assert.equal(state.partnersUnavailable, "伙伴资料暂时无法读取，为免覆盖，本次不能修改；重启 Flower 后再试。");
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

	// 二、还没有任何会话：「对话」要先选工作区，选好直接开这位伙伴的草稿，权限档为伙伴的「只读」。
	assert.deepEqual(await api.openPartnerChat(partner.id), { needWorkspace: true });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace({ partner: partner.id });
	let state = await api.state();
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
	await until(async () => (await api.partnerNotes(helper.id)).tidiedAt);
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
