import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";
import { startGitDaemon, startSilentRemote } from "./git-daemon.mjs";
import { startMockModel } from "./mock-model.mjs";

const git = (path, ...args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", windowsHide: true });

test("工作台 Git 入口只操作选中会话，原生确认展示准确的暂存内容并可取消", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-git-host-"));
	const first = join(root, "first");
	const second = join(root, "second");
	await mkdir(first);
	await mkdir(second);
	for (const folder of [first, second]) {
		git(folder, "init", "-qb", "qa");
		git(folder, "config", "user.name", "Flower QA");
		git(folder, "config", "user.email", "flower-qa@example.invalid");
		await writeFile(join(folder, "report.txt"), folder === first ? "甲资料" : "乙资料");
	}
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await rm(root, { force: true, recursive: true });
	});
	const { api } = desktop;
	await desktop.state(({ ready }) => ready);
	desktop.choose(first);
	const firstId = await api.chooseWorkspace();
	assert.ok((await api.gitStage(firstId, "report.txt", "stage")).entries.some(({ group }) => group === "staged"));
	desktop.choose(second);
	const secondId = await api.chooseWorkspace();
	assert.notEqual(firstId, secondId);
	await assert.rejects(api.gitStage(firstId, "report.txt", "unstage"), /当前会话/);
	await assert.rejects(api.gitCommit(firstId, "跨会话提交"), /当前会话/);
	assert.equal(git(second, "ls-files", "--cached"), "");

	await api.selectSession(firstId);
	const message = "核对并提交甲资料";
	desktop.confirm(1);
	assert.equal(await api.gitCommit(firstId, message), undefined);
	assert.equal(git(first, "ls-files", "--cached").trim(), "report.txt");
	assert.equal(git(first, "rev-list", "--all").trim(), "");
	assert.match(desktop.prompts.at(-1).message, /1 项暂存变更提交到 qa/);
	assert.match(desktop.prompts.at(-1).detail, /report\.txt\n\n核对并提交甲资料/);

	desktop.confirm(0);
	const committed = await api.gitCommit(firstId, message);
	assert.equal(committed.branch, "qa");
	assert.equal(committed.commit, git(first, "rev-parse", "HEAD").trim());
	assert.equal(git(first, "show", "HEAD:report.txt"), "甲资料");
	assert.equal(await readFile(join(second, "report.txt"), "utf8"), "乙资料");
	assert.equal(git(second, "rev-list", "--all").trim(), "");
});

test("拉取、推送与切换分支：只操作选中会话；Agent 运行时停用拉取与切换；推送先确认；联网操作互斥且可取消", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-git-sync-host-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	const seed = join(root, "seed");
	await mkdir(seed);
	git(seed, "init", "-qb", "main");
	git(seed, "config", "user.name", "Flower QA");
	git(seed, "config", "user.email", "flower-qa@example.invalid");
	await writeFile(join(seed, "readme.md"), "说明\n");
	git(seed, "add", "readme.md");
	git(seed, "commit", "-qm", "初始");
	git(root, "clone", "-q", "--bare", seed, "remote.git");
	const url = `${await startGitDaemon(t, root)}/remote.git`;
	git(root, "clone", "-q", url, "work");
	const work = join(root, "work");
	git(work, "config", "user.name", "Flower QA");
	git(work, "config", "user.email", "flower-qa@example.invalid");
	await writeFile(join(work, "a.txt"), "a\n");
	git(work, "add", "a.txt");
	git(work, "commit", "-qm", "加入 a");
	const other = join(root, "other");
	await mkdir(other);

	let release = () => {};
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			const current = messages.findLast(({ role }) => role === "user")?.content;
			const input = typeof current === "string" ? current : current[0].text;
			if (input === "长任务") await new Promise((resolve) => (release = resolve));
			return { text: `回答：${input}` };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		release();
		await desktop.close();
		await fixture.close();
	});
	const { api } = desktop;
	await desktop.state(({ ready }) => ready);
	await api.saveModel({ serviceId: "", name: "本机回环", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(work);
	const session = await api.chooseWorkspace();
	const sync = await api.gitSync(session);
	assert.equal(sync.branch, "main");
	assert.equal(sync.ahead, 1);

	// 推送前确认：取消时什么都不做。
	desktop.confirm(1);
	assert.equal(await api.gitPush(session), undefined);
	assert.equal(git(join(root, "remote.git"), "log", "-1", "--format=%s").trim(), "初始");
	const prompt = desktop.prompts.at(-1);
	assert.equal(prompt.message, "将 1 个提交推送到 origin/main");
	assert.deepEqual(prompt.buttons, ["推送", "取消"]);
	assert.equal(prompt.detail, `仓库：work\n远程：${url}\n\n加入 a`);

	// Agent 运行时：拉取与切换分支被拒，推送照常。
	const run = await api.submit(session, "长任务");
	await desktop.state(({ sessions }) => sessions.some(({ id, busy }) => id === session && busy));
	await assert.rejects(api.gitPull(session), /Agent 正在这个工作区运行/);
	await assert.rejects(api.gitSwitch(session, { kind: "create", name: "x" }), /Agent 正在这个工作区运行/);
	desktop.confirm(0);
	const pushed = await api.gitPush(session);
	assert.equal(pushed.ok, true);
	assert.equal(git(join(root, "remote.git"), "log", "-1", "--format=%s").trim(), "加入 a");
	release();
	const terminal = await desktop.event((item) => item.type === "terminal" && item.requestId === run.requestId);
	assert.equal(terminal.status, "succeeded", terminal.failure?.message);
	await desktop.state(({ sessions }) => sessions.some(({ id, busy }) => id === session && !busy));
	assert.deepEqual(await api.gitSwitch(session, { kind: "create", name: "feature/x" }), { branch: "feature/x" });
	assert.equal((await api.gitBranches(session)).current, "feature/x");

	// 同一时间只有一个联网操作，可以取消。
	git(work, "switch", "-q", "main");
	git(work, "remote", "set-url", "origin", await startSilentRemote(t));
	const pending = api.gitPull(session);
	await new Promise((resolve) => setTimeout(resolve, 300));
	await assert.rejects(api.gitPush(session), /另一个 Git 联网操作正在进行/);
	await assert.rejects(api.gitSwitch(session, { kind: "local", name: "feature/x" }), /另一个 Git 联网操作正在进行/);
	assert.equal(await api.gitCancel(), true);
	assert.deepEqual(await pending, { ok: false, reason: "cancelled", message: "已取消。", output: "" });
	assert.equal(await api.gitCancel(), false);
	// 取消落在联网之前的仓库检查里，同样按已取消返回。
	const early = api.gitPull(session);
	assert.equal(await api.gitCancel(), true);
	assert.deepEqual(await early, { ok: false, reason: "cancelled", message: "已取消。", output: "" });

	// 只能操作当前会话的工作区。
	desktop.choose(other);
	await api.chooseWorkspace();
	await assert.rejects(api.gitPull(session), /当前会话/);
	await assert.rejects(api.gitPush(session), /当前会话/);
	await assert.rejects(api.gitSync(session), /当前会话/);
	await assert.rejects(api.gitSwitch(session, { kind: "local", name: "feature/x" }), /当前会话/);
});
