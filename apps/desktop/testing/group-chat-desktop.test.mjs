import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

test("伙伴群聊：建群、点名与轮流、接力、权限与审批、笔记、插话与停止、重启、删伙伴与删群", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-group-chat-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 回环模型按系统提示里的伙伴身份取各自的回复脚本；脚本用完时回复 NO_REPLY。
	const calls = [];
	const scripts = new Map();
	const script = (name, ...replies) => scripts.set(name, [...(scripts.get(name) ?? []), ...replies]);
	const answers = [];
	const model = await startMockModel({
		async attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
			const call = {
				partner: system.match(/你是用户的伙伴「(.+?)」/)?.[1],
				system,
				user: textOf(messages.findLast(({ role }) => role === "user")),
				last: messages.at(-1),
			};
			calls.push(call);
			// 按提问内容回复的优先（被停下的那位在取消时可能还会多调一次模型，按顺序取的脚本会被它用掉）。
			const exact = answers.find(([pattern]) => pattern.test(call.user));
			if (exact) return exact[1];
			const next = scripts.get(call.partner)?.shift();
			return typeof next === "function" ? next(call) : (next ?? { text: "NO_REPLY" });
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await model.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "主服务", baseUrl: model.baseUrl, modelId: "local-test", apiKey: "" });
	const reviewer = await api.savePartner(partner("审查", "read", "a01"));
	const tester = await api.savePartner(partner("测试", "auto", "a02"));
	const writer = await api.savePartner(partner("文档", "auto", "a03"));

	/** 本轮结束：群里写了第 count 条结束行，且没有进行中的轮次。 */
	const rounds = async (group, count) => {
		await until(async () => (await api.groupHistory(group)).filter(({ kind }) => kind === "round").length >= count);
		await desktop.state((state) => state.group?.running === false);
		return api.groupHistory(group);
	};
	const spoken = (history) =>
		history
			.filter(({ kind }) => kind !== "round")
			.map((item) => (item.kind === "user" ? `用户：${item.text}` : `${item.name}：${item.text ?? item.status}`));

	// 一、建群：人数与名字不合规时拒绝；选文件夹登记工作区后建好，侧栏出现群，不进会话列表。
	desktop.choose(workspace);
	const workspaceId = await api.pickGroupWorkspace();
	await assert.rejects(api.saveGroup({ name: "g", members: [reviewer.id], workspaceId }), /群聊需要 2–6 位伙伴。/);
	await assert.rejects(api.saveGroup({ name: "", members: [reviewer.id, tester.id], workspaceId }), /请填写群名/);
	await assert.rejects(api.saveGroup({ name: "g", members: [reviewer.id, tester.id] }), /请选择工作区。/);
	const created = await api.saveGroup({ name: "登录页改版", members: [reviewer.id, tester.id, writer.id], workspaceId });
	let state = await api.state();
	assert.deepEqual(
		state.groups.map(({ name, count, workspaceId: space, members }) => [
			name,
			count,
			space,
			members.map(({ name }) => name),
		]),
		[["登录页改版", 3, workspaceId, ["审查", "测试", "文档"]]],
	);
	assert.deepEqual(state.sessions, []);
	await api.selectGroup(created.id);
	state = await api.state();
	assert.deepEqual(
		[state.selected, state.group.name, state.group.members.map(({ name }) => name)],
		[created.id, "登录页改版", ["审查", "测试", "文档"]],
	);

	// 二、点名：只有被 @ 的回答；提示有伙伴身份、群聊说明、成员名单与被点名的原因。
	script("审查", { text: "令牌放在 localStorage 不安全。" });
	await api.sendGroup(created.id, "@审查 看下登录页");
	let history = await rounds(created.id, 1);
	assert.deepEqual(spoken(history), ["用户：@审查 看下登录页", "审查：令牌放在 localStorage 不安全。"]);
	assert.deepEqual(history.at(-1).end, "quiet");
	assert.deepEqual(
		calls.map(({ partner }) => partner),
		["审查"],
	);
	assert.match(calls[0].system, /【伙伴身份】在这条对话里，你是用户的伙伴「审查」：审查的简介。\n审查的人设/);
	assert.match(
		calls[0].system,
		/【群聊】这条对话是你在群「登录页改版」里的视角。群里有用户和这些伙伴：\n- 审查：审查的简介\n- 测试：测试的简介\n- 文档：文档的简介/,
	);
	assert.doesNotMatch(calls[0].system, /browser/);
	assert.match(calls[0].user, /（群「登录页改版」最近的消息）\n用户：@审查 看下登录页\n——\n用户点名请你回答。/);
	// 成员的发言带上 lane 里那一轮的记录（步骤、正文与状态）。
	assert.equal(history[1].record.status, "succeeded");
	assert.deepEqual((await api.state()).sessions, []);

	// 三、没 @：按成员顺序问，没话说的不留痕；文档 @ 测试接力；第二圈只问看到新内容的成员，都不说就结束。
	calls.length = 0;
	script("审查", { text: "我觉得要改成 Cookie。" }, { text: "NO_REPLY" });
	script("测试", { text: "NO_REPLY" }, { text: "补充：要加刷新后的用例。" });
	script("文档", { text: "@测试 你补一下用例。" }, { text: "NO_REPLY" });
	await api.sendGroup(created.id, "大家觉得呢");
	history = await rounds(created.id, 2);
	assert.deepEqual(spoken(history).slice(2), [
		"用户：大家觉得呢",
		"审查：我觉得要改成 Cookie。",
		"文档：@测试 你补一下用例。",
		"测试：补充：要加刷新后的用例。",
	]);
	assert.deepEqual(
		calls.map(({ partner }) => partner),
		["审查", "测试", "文档", "测试", "审查", "文档"],
	);
	// 后说的看到前面的回答；接力的写明谁点了它；第二圈不重复自己说过的话。
	assert.match(calls[1].user, /审查：我觉得要改成 Cookie。[\s\S]*没有人点名你。/);
	assert.match(calls[3].user, /文档：@测试 你补一下用例。\n——\n「文档」点名请你接着说。$/);
	assert.match(calls[4].user, /文档：@测试 你补一下用例。\n测试：补充：要加刷新后的用例。/);
	assert.doesNotMatch(calls[4].user, /审查：我觉得要改成 Cookie。/);

	// 四、权限：只读的审查改文件被拒；自动编辑的测试写工作区外时在群里出带名字的审批卡，批准后写入。
	const write = (path) => ({ toolCall: { name: "write_file", args: { path, content: "x" } } });
	const outside = (name) => join(root, "外部", name);
	script("审查", write("a.txt"), ({ last }) => ({ text: `结果：${textOf(last)}` }));
	await api.sendGroup(created.id, "@审查 改一下文件");
	history = await rounds(created.id, 3);
	assert.match(history.at(-2).text, /只读/);
	await assert.rejects(access(join(workspace, "a.txt")));
	script("测试", write(outside("b.txt")), { text: "写好了。" });
	await api.sendGroup(created.id, "@测试 写个文件");
	state = await desktop.state((current) => current.approval);
	assert.deepEqual([state.approval.member.name, state.approval.group], ["测试", created.id]);
	assert.equal(state.groups[0].awaitingWrite, true);
	assert.equal(await api.decideApproval(state.approval.id, "once"), true);
	history = await rounds(created.id, 4);
	assert.equal(history.at(-2).text, "写好了。");
	assert.equal(await readFile(outside("b.txt"), "utf8"), "x");
	// 伙伴页改了权限，下一次发言就按新档：审查改为自动编辑后直接写入。
	await api.savePartner({ ...partner("审查", "auto", "a01"), id: reviewer.id, avatar: { keep: true } });
	script("审查", write("a.txt"), { text: "改好了。" });
	await api.sendGroup(created.id, "@审查 再改一次");
	await rounds(created.id, 5);
	assert.equal(await readFile(join(workspace, "a.txt"), "utf8"), "x");

	// 五、笔记：文档在群里记的笔记进它自己的笔记。
	script(
		"文档",
		{ toolCall: { name: "memory", args: { action: "save", text: "群里约定周五发版" } } },
		{ text: "记下了。" },
	);
	await api.sendGroup(created.id, "@文档 周五发版");
	await rounds(created.id, 6);
	assert.deepEqual(
		(await api.partnerNotes(writer.id)).entries.map(({ text }) => text),
		["群里约定周五发版"],
	);

	// 六、插话：测试在等审批时用户 @ 文档，测试说完后这一轮剩下的不再说，按新消息只排文档。
	// 成员的发言从开始回答时就占位，插话的消息排在它后面。
	calls.length = 0;
	script("测试", write(outside("c.txt")), { text: "c 写好了。" });
	script("文档", { text: "我来接手。" });
	await api.sendGroup(created.id, "@测试 @审查 写 c");
	state = await desktop.state((current) => current.approval);
	await api.sendGroup(created.id, "@文档 先停一下，你来");
	assert.equal(await api.decideApproval(state.approval.id, "once"), true);
	history = await rounds(created.id, 7);
	assert.deepEqual(spoken(history).slice(-4), [
		"用户：@测试 @审查 写 c",
		"测试：c 写好了。",
		"用户：@文档 先停一下，你来",
		"文档：我来接手。",
	]);
	assert.deepEqual(
		calls.filter(({ last }) => last.role === "user").map(({ partner }) => partner),
		["测试", "文档"],
	);

	// 七、停止：测试等审批时点停止，它标「已停止」，本轮以「已停止」结束；停止后立刻再发的消息在收尾后另开一轮。
	script("测试", write(outside("d.txt")));
	await api.sendGroup(created.id, "@测试 写 d");
	await desktop.state((current) => current.approval);
	// 成员在跑时同一工作区不能拉取（拉取会改写它正在用的文件）。
	desktop.choose(workspace);
	const draft = await api.chooseWorkspace();
	await assert.rejects(api.gitPull(draft), /Agent 正在这个工作区运行，结束后才能拉取或切换分支。/);
	assert.equal((await api.state()).approval, undefined);
	await api.selectGroup(created.id);
	// 停止后立刻再发：等被停下的测试真正结束、写完「这一轮已停止」，再按新消息另开一轮。
	answers.push([/改写 f\n——/, { text: "重新来过。" }]);
	await api.stopGroup(created.id);
	await api.sendGroup(created.id, "@测试 改写 f");
	history = await rounds(created.id, 9);
	assert.deepEqual(
		history.slice(-5).map((item) => item.end ?? `${item.name ?? "用户"}:${item.status ?? item.text}`),
		["测试:stopped", "用户:@测试 改写 f", "stopped", "测试:spoke", "quiet"],
	);
	assert.equal(history.at(-2).text, "重新来过。");
	assert.equal(history.filter(({ status }) => status === "running").length, 0);
	assert.match(calls.at(-1).user, /用户：@测试 改写 f\n——\n用户点名请你回答。$/);
	await assert.rejects(access(outside("d.txt")));

	// 八、继续讨论：开一轮没有点名的开放接话，提示写明用户请大家接着讨论。
	calls.length = 0;
	await api.continueGroup(created.id);
	await rounds(created.id, 10);
	assert.match(calls[0].user, /用户请大家接着讨论。/);

	// 九、重启：等审批时关掉，重启后群与记录都在，那条发言标中断。
	script("测试", write(outside("e.txt")));
	await api.sendGroup(created.id, "@测试 写 e");
	await desktop.state((current) => current.approval);
	await desktop.restart();
	state = await desktop.state((current) => current.ready);
	assert.deepEqual([state.selected, state.groups[0].name], [created.id, "登录页改版"]);
	history = await api.groupHistory(created.id);
	assert.equal(history.findLast(({ kind }) => kind === "member").status, "interrupted");
	assert.equal(state.group.running, false);

	// 十、删伙伴：从群里移出，以前的发言保留署名；不足 2 位时不能发消息。
	await api.removePartner(reviewer.id);
	state = await api.state();
	assert.deepEqual(
		state.group.members.map(({ name }) => name),
		["测试", "文档"],
	);
	assert.ok((await api.groupHistory(created.id)).some(({ name }) => name === "审查"));
	await api.removePartner(tester.id);
	state = await api.state();
	assert.equal(state.group.blocked, "群里至少要有 2 位伙伴，请先在群设置里加人。");
	await assert.rejects(api.sendGroup(created.id, "还在吗"), /群里至少要有 2 位伙伴/);

	// 十一、改名加人、清空记录、删群：不影响伙伴与笔记，lane 记录文件一并清理。
	const helper = await api.savePartner(partner("调研", "read", "a04"));
	await api.saveGroup({ id: created.id, name: "发版群", members: [writer.id, helper.id] });
	state = await api.state();
	assert.deepEqual([state.group.name, state.group.members.map(({ name }) => name)], ["发版群", ["文档", "调研"]]);
	await api.clearGroup(created.id);
	assert.deepEqual(await api.groupHistory(created.id), []);
	await api.removeGroup(created.id);
	state = await api.state();
	// 删掉正开着的群后没有别的会话可看，停在一条新对话的草稿上，仍是这个工作区。
	assert.deepEqual([state.groups, state.group, state.selected], [[], undefined, state.draft.id]);
	assert.equal(state.draft.path, workspace);
	assert.equal((await api.partnerNotes(writer.id)).entries.length, 1);
	const files = await until(async () => {
		const names = await readdir(join(root, "profile", "local-workbench", "sessions")).catch(() => []);
		return names.filter((name) => name.endsWith(".json")).length === 0 && names;
	});
	assert.ok(Array.isArray(files));
});

test("伙伴群聊：伙伴资料读不出时，群聊写明原因、不能发消息", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-group-unavailable-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const model = await startMockModel();
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await model.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "主服务", baseUrl: model.baseUrl, modelId: "local-test", apiKey: "" });
	const first = await api.savePartner(partner("审查", "read", "a01"));
	const second = await api.savePartner(partner("测试", "auto", "a02"));
	desktop.choose(workspace);
	const workspaceId = await api.pickGroupWorkspace();
	const group = await api.saveGroup({ name: "登录页改版", members: [first.id, second.id], workspaceId });
	await api.selectGroup(group.id);
	// 更新的版本写下的伙伴资料：本版本读不出，群成员都取不到。
	await writeFile(
		join(root, "profile", "local-workbench", "partners", "index.json"),
		JSON.stringify({ version: 2, partners: [] }),
	);
	await desktop.restart();
	const state = await desktop.state((current) => current.ready && current.group);
	const reason = "伙伴资料暂时无法读取，为免覆盖，本次不能修改；重启应用后再试。";
	assert.equal(state.partnersUnavailable, reason);
	assert.equal(state.group.blocked, reason);
	await assert.rejects(api.sendGroup(group.id, "还在吗"), new RegExp(reason));
	await assert.rejects(api.continueGroup(group.id), new RegExp(reason));
});

test("伙伴群聊：只在群里记过笔记的伙伴，重启后照常参与每天的笔记整理（与往来、自动化一致）", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-group-tidy-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 被点名的审查把每件事记成一条笔记；其他人不发言。
	let saved = 0;
	const model = await startMockModel({
		attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
			if (!system.includes("你是用户的伙伴「审查」")) return { text: "NO_REPLY" };
			if (messages.at(-1).role === "tool") return { text: "记下了。" };
			saved += 1;
			return { toolCall: { name: "memory", args: { action: "save", text: `群里记的第 ${saved} 条` } } };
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
	const tester = await api.savePartner(partner("测试", "auto", "a02"));
	desktop.choose(workspace);
	const workspaceId = await api.pickGroupWorkspace();
	const group = await api.saveGroup({ name: "登录页改版", members: [reviewer.id, tester.id], workspaceId });
	await api.selectGroup(group.id);
	for (const [index, text] of ["@审查 先看边界条件", "@审查 再看命名"].entries()) {
		await api.sendGroup(group.id, text);
		await until(async () => (await api.groupHistory(group.id)).filter(({ kind }) => kind === "round").length > index);
		await desktop.state((state) => state.group?.running === false);
	}
	// 它没有自己的对话：群的活动时间计入整理判断。
	assert.equal((await api.partnerNotes(reviewer.id)).entries.length, 2);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	await until(async () => (await api.partnerNotes(reviewer.id)).tidiedAt);
	assert.equal(model.observations.tidy.length, 1);
});
