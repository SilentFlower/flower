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

const partner = (name, preset) => ({
	name,
	intro: `${name}的简介`,
	persona: "",
	writeMode: "auto",
	model: null,
	avatar: { preset },
});
const run = (command) => ({ toolCall: { name: "run_command", args: { command } } });

test("自动编辑：只读命令直接运行，其余命令与 .git 写入询问；群里「本群内」全群生效、清空后失效", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-readonly-commands-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "a.txt"), "第一行\n第二行\n");
	execFileSync("git", ["init", "-q"], { cwd: workspace });
	// 回环模型：普通会话按 main 脚本回复，伙伴按名字取脚本；拿到工具结果后把结果原样说出来。
	const scripts = new Map();
	const script = (name, ...replies) => scripts.set(name, [...(scripts.get(name) ?? []), ...replies]);
	const model = await startMockModel({
		async attachmentReply(messages) {
			const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			const name = system.match(/你是用户的伙伴「(.+?)」/)?.[1] ?? "main";
			return scripts.get(name)?.shift() ?? { text: "NO_REPLY" };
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
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	assert.equal((await api.state()).writeMode, "auto");
	/** 发一条并等到结束；需要审批时先等审批卡出现，交给 decide 处理。 */
	const ask = async (text, first = false, decide) => {
		const record = await api.submit(session, text, first);
		if (decide) await decide((await desktop.state((state) => state.approval)).approval);
		const terminal = await desktop.event((event) => event.requestId === record.requestId && event.type === "terminal");
		assert.equal(terminal.status, "succeeded", terminal.failure?.message);
		await desktop.state((state) => !state.sessions.find(({ id }) => id === session)?.busy);
		const history = await api.history(session);
		return history.at(-1);
	};

	// 一、只读的复合命令（含 sed 按行打印）、git status 不出审批卡，直接运行。
	script("main", run(`cd ${workspace} && head -1 a.txt && sed -n '2p' a.txt && wc -l a.txt && git status --short`));
	let reply = await ask("看一下文件", true);
	assert.match(reply.text, /第一行/);
	assert.match(reply.text, /第二行/);
	assert.match(reply.text, /2 a\.txt/);
	assert.equal((await api.state()).approval, undefined);

	// 二、会改动的命令照旧询问；拒绝后文件还在。
	script("main", run("rm a.txt"));
	reply = await ask("删掉 a.txt", false, async (approval) => {
		assert.deepEqual([approval.category, approval.command], ["command", "rm a.txt"]);
		await api.decideApproval(approval.id, "deny");
	});
	await access(join(workspace, "a.txt"));

	// 三、写 .git 里的文件：自动编辑也询问，卡片标 git、按位置记住；选「本会话内」后同一位置不再问。
	const config = { toolCall: { name: "write_file", args: { path: ".git/description", content: "演示" } } };
	script("main", config);
	reply = await ask("改一下仓库描述", false, async (approval) => {
		assert.deepEqual([approval.category, approval.git, approval.remember], ["write", true, "path"]);
		await api.decideApproval(approval.id, "session");
	});
	assert.equal(await readFile(join(workspace, ".git", "description"), "utf8"), "演示");
	script("main", config);
	await ask("再改一次");
	// 写工作区其他文件照旧直接放行。
	script("main", { toolCall: { name: "write_file", args: { path: "b.txt", content: "x" } } });
	await ask("写 b.txt");
	assert.equal(await readFile(join(workspace, "b.txt"), "utf8"), "x");

	// 四、只读命令按静态规则放行，不调用审核模型（「请求批准」档已删除）。
	const reviews = model.observations.reviews.length;
	script("main", run("ls"));
	await ask("列一下");
	assert.equal(model.observations.reviews.length, reviews);
	await assert.rejects(api.setWriteMode(session, "ask"), /无效的会话权限选择/);

	// 五、群里：甲的命令选「本群内」后，乙同一命令不再问；清空记录后重新询问。
	const first = await api.savePartner(partner("甲", "a01"));
	const second = await api.savePartner(partner("乙", "a02"));
	desktop.choose(workspace);
	const workspaceId = await api.pickGroupWorkspace();
	const group = await api.saveGroup({ name: "命令群", members: [first.id, second.id], workspaceId });
	await api.selectGroup(group.id);
	const rounds = (count) =>
		until(async () => (await api.groupHistory(group.id)).filter(({ kind }) => kind === "round").length >= count);
	const touch = "touch c.txt";
	script("甲", run(touch));
	await api.sendGroup(group.id, "@甲 建个文件");
	let approval = (await desktop.state((state) => state.approval)).approval;
	assert.deepEqual([approval.group, approval.member.name, approval.command], [group.id, "甲", touch]);
	await api.decideApproval(approval.id, "session");
	await rounds(1);
	script("乙", run(touch));
	await api.sendGroup(group.id, "@乙 也建一个");
	await rounds(2);
	assert.equal((await api.state()).approval, undefined);
	assert.match((await api.groupHistory(group.id)).findLast(({ kind }) => kind === "member").text, /结果：/);
	await api.clearGroup(group.id);
	script("乙", run(touch));
	await api.sendGroup(group.id, "@乙 再建一个");
	approval = (await desktop.state((state) => state.approval)).approval;
	assert.equal(approval.member.name, "乙");
	await api.decideApproval(approval.id, "deny");
	await rounds(1);
});
