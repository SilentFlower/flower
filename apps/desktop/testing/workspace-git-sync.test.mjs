import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approveWorkspace } from "../workbench/workspace.mjs";
import {
	gitBranches,
	gitPushPreview,
	gitSync,
	pullGit,
	pushGit,
	redact,
	remoteFailure,
	switchGitBranch,
} from "../workbench/workspace-git.mjs";
import { startGitDaemon, startSilentRemote } from "./git-daemon.mjs";

// 被测模块沿用用户级 Git 配置；指向临时目录，测试不受本机 ~/.gitconfig 影响，也可以写入用户级配置。
const home = await mkdtemp(join(tmpdir(), "flower-git-sync-home-"));
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(home, ".config");
test.after(() => rm(home, { force: true, recursive: true }));

const git = (root, ...args) =>
	execFileSync("git", ["-c", "protocol.file.allow=always", "-C", root, ...args], {
		encoding: "utf8",
		windowsHide: true,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Flower QA",
			GIT_AUTHOR_EMAIL: "qa@example.invalid",
			GIT_COMMITTER_NAME: "Flower QA",
			GIT_COMMITTER_EMAIL: "qa@example.invalid",
		},
	});

async function commit(root, name, content, message = name) {
	await mkdir(join(root, name, ".."), { recursive: true });
	await writeFile(join(root, name), content);
	git(root, "add", "--", name);
	git(root, "commit", "-qm", message);
}

/** 建远程裸仓库（main 上一个提交），起 daemon，克隆出工作区 work 与队友 mate。 */
async function setup(t) {
	const base = await mkdtemp(join(tmpdir(), "flower-git-sync-"));
	t.after(() => rm(base, { force: true, recursive: true }));
	const seed = join(base, "seed");
	await mkdir(seed);
	git(seed, "init", "-qb", "main");
	await commit(seed, "readme.md", "说明\n", "初始");
	git(base, "clone", "-q", "--bare", seed, "remote.git");
	const prefix = await startGitDaemon(t, base);
	const url = `${prefix}/remote.git`;
	git(base, "clone", "-q", url, "work");
	git(base, "clone", "-q", url, "mate");
	const work = join(base, "work");
	const mate = join(base, "mate");
	for (const root of [work, mate]) git(root, "config", "commit.gpgSign", "false");
	return { base, work, mate, url, workspace: await approveWorkspace(work) };
}

test("同步状态：分支、上游、领先落后与推送远程；没有远程、不在分支上时说明原因", async (t) => {
	const { base, work, mate, workspace } = await setup(t);
	let state = await gitSync(workspace);
	assert.equal(state.branch, "main");
	assert.equal(state.upstream, "origin/main");
	assert.equal(state.remote, "origin");
	assert.deepEqual([state.ahead, state.behind], [0, 0]);
	assert.deepEqual(state.blocked, { pull: "", push: "", switch: "" });
	assert.equal(state.hook, null);

	await commit(mate, "mate.txt", "队友\n");
	git(mate, "push", "-q", "origin", "main");
	await commit(work, "mine.txt", "我\n");
	git(work, "fetch", "-q");
	state = await gitSync(workspace);
	assert.deepEqual([state.ahead, state.behind], [1, 1]);

	// 新分支没有上游：拉取停用，推送到 origin。
	git(work, "switch", "-qc", "feature/x");
	state = await gitSync(workspace);
	assert.equal(state.upstream, null);
	assert.equal(state.remote, "origin");
	assert.match(state.blocked.pull, /还没有上游/);
	assert.equal(state.blocked.push, "");

	git(work, "switch", "-q", "--detach");
	state = await gitSync(workspace);
	assert.equal(state.branch, null);
	assert.match(state.head, /^[0-9a-f]{40}$/);
	assert.match(state.blocked.pull, /不在分支上/);
	assert.match(state.blocked.push, /不在分支上/);
	assert.equal(state.blocked.switch, "");

	const lone = join(base, "lone");
	await mkdir(lone);
	git(lone, "init", "-qb", "main");
	await commit(lone, "a.txt", "a\n");
	const loneSpace = await approveWorkspace(lone);
	state = await gitSync(loneSpace);
	assert.equal(state.remote, null);
	assert.match(state.blocked.pull, /没有远程/);
	assert.match(state.blocked.push, /没有远程/);

	// 有多个远程、没有 origin、分支没有上游：无法确定推送目标，说明原因而不是「没有远程」。
	git(lone, "remote", "add", "upstream", "git://127.0.0.1:9/a.git");
	git(lone, "remote", "add", "fork", "git://127.0.0.1:9/b.git");
	state = await gitSync(loneSpace);
	assert.equal(state.remotes, 2);
	assert.equal(state.remote, null);
	const unknown = "这个分支没有上游，仓库有多个远程。请在终端里推送一次并设上游（git push -u <远程> <分支>）。";
	assert.equal(state.blocked.push, unknown);
	assert.equal(state.blocked.pull, unknown);
	await assert.rejects(gitPushPreview(loneSpace), /仓库有多个远程/);
	// 只有一个远程时推送到它。
	git(lone, "remote", "remove", "fork");
	assert.equal((await gitSync(loneSpace)).remote, "upstream");
});

test("拉取：快进与已是最新；分叉时不进入合并；会被覆盖的改动保留", async (t) => {
	const { work, mate, workspace } = await setup(t);
	assert.deepEqual(await pullGit(workspace), { ok: true, status: "current", commits: 0, files: 0 });

	await commit(mate, "docs/a.md", "一\n");
	await commit(mate, "docs/b.md", "二\n");
	git(mate, "push", "-q", "origin", "main");
	let ready = 0;
	assert.deepEqual(await pullGit(workspace, undefined, "", { ready: () => ready++ }), {
		ok: true,
		status: "updated",
		commits: 2,
		files: 2,
	});
	assert.equal(ready, 1);
	assert.equal(await readFile(join(work, "docs", "b.md"), "utf8"), "二\n");
	assert.equal(git(work, "rev-parse", "HEAD").trim(), git(mate, "rev-parse", "HEAD").trim());

	// ready 抛错时放弃快进，仓库不变。
	await commit(mate, "docs/c.md", "三\n");
	git(mate, "push", "-q", "origin", "main");
	const before = git(work, "rev-parse", "HEAD").trim();
	await assert.rejects(
		pullGit(workspace, undefined, "", {
			ready: () => {
				throw new Error("Agent 正在运行");
			},
		}),
		/Agent 正在运行/,
	);
	assert.equal(git(work, "rev-parse", "HEAD").trim(), before);

	// 未提交的改动会被快进覆盖：拒绝，改动保留。
	await writeFile(join(work, "docs", "c.md"), "我的草稿\n");
	const dirty = await pullGit(workspace);
	assert.equal(dirty.ok, false);
	assert.equal(dirty.reason, "dirty");
	assert.match(dirty.message, /先提交/);
	assert.equal(await readFile(join(work, "docs", "c.md"), "utf8"), "我的草稿\n");
	assert.equal(git(work, "rev-parse", "HEAD").trim(), before);
	await rm(join(work, "docs", "c.md"));

	// 分叉：本地与远程各有提交。
	await commit(work, "mine.txt", "我\n");
	const mine = git(work, "rev-parse", "HEAD").trim();
	await commit(mate, "theirs.txt", "队友\n");
	git(mate, "push", "-q", "origin", "main");
	const diverged = await pullGit(workspace);
	assert.equal(diverged.reason, "diverged");
	assert.match(diverged.message, /合并或变基/);
	assert.equal(git(work, "rev-parse", "HEAD").trim(), mine);
	await assert.rejects(stat(join(work, ".git", "MERGE_HEAD")), /ENOENT/);
	assert.equal(git(work, "status", "--porcelain").trim(), "");
});

test("推送：确认计划、首次推送设上游、确认后有新提交被拒、远程领先被拒、钩子不运行", async (t) => {
	const { work, mate, url, workspace } = await setup(t);
	await assert.rejects(gitPushPreview(workspace), /没有需要推送的提交/);
	await commit(work, "a.txt", "a\n", "修复登录跳转");
	await commit(work, "b.txt", "b\n", "更新说明");
	// 推送前钩子：写一个会留下标记的脚本，推送后标记不应存在。
	const marker = join(work, "hook-ran");
	await writeFile(join(work, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
	const preview = await gitPushPreview(workspace);
	assert.deepEqual(
		{ ...preview, head: undefined },
		{
			remote: "origin",
			url,
			branch: "main",
			destination: "refs/heads/main",
			setUpstream: false,
			total: 2,
			subjects: ["更新说明", "修复登录跳转"],
			hook: ".git/hooks/pre-push",
			head: undefined,
		},
	);

	// 确认后又有新提交：拒绝，不推送。
	await commit(work, "c.txt", "c\n", "确认后");
	await assert.rejects(pushGit(workspace, preview), /确认期间发生变化/);
	const confirmed = await gitPushPreview(workspace);
	assert.equal(confirmed.total, 3);
	const pushed = await pushGit(workspace, confirmed);
	assert.deepEqual(pushed, { ok: true, remote: "origin", destination: "refs/heads/main", total: 3, setUpstream: false });
	await assert.rejects(stat(marker), /ENOENT/);
	git(mate, "pull", "-q", "--ff-only");
	assert.equal(git(mate, "log", "-1", "--format=%s").trim(), "确认后");
	assert.equal((await gitSync(workspace)).ahead, 0);

	// 远程领先：推送被拒，提示先拉取。
	await commit(mate, "m.txt", "m\n");
	git(mate, "push", "-q", "origin", "main");
	await commit(work, "d.txt", "d\n");
	const behind = await pushGit(workspace, await gitPushPreview(workspace));
	assert.equal(behind.ok, false);
	assert.equal(behind.reason, "behind");
	assert.match(behind.message, /先拉取/);

	// 新分支首次推送：推到 origin 同名分支并设为上游。
	git(work, "switch", "-qc", "feature/y");
	const first = await gitPushPreview(workspace);
	assert.equal(first.setUpstream, true);
	assert.equal(first.destination, "refs/heads/feature/y");
	assert.equal((await pushGit(workspace, first)).ok, true);
	const state = await gitSync(workspace);
	assert.equal(state.upstream, "origin/feature/y");
	assert.equal(state.ahead, 0);
	assert.match(git(mate, "ls-remote", "origin", "feature/y"), /refs\/heads\/feature\/y/);
});

test("推送前钩子：识别 husky 的 .husky/pre-push 与 core.hooksPath", async (t) => {
	const { work, workspace } = await setup(t);
	await mkdir(join(work, ".husky", "_"), { recursive: true });
	await writeFile(join(work, ".husky", "_", "pre-push"), "#!/bin/sh\n", { mode: 0o755 });
	git(work, "config", "core.hooksPath", ".husky/_");
	assert.equal((await gitSync(workspace)).hook, null);
	await writeFile(join(work, ".husky", "pre-push"), "npm test\n");
	assert.equal((await gitSync(workspace)).hook, ".husky/pre-push");
	await mkdir(join(work, "hooks"));
	await writeFile(join(work, "hooks", "pre-push"), "#!/bin/sh\n");
	git(work, "config", "core.hooksPath", "hooks");
	assert.equal((await gitSync(workspace)).hook, "hooks/pre-push");
});

test("分支：清单排序与去重；切到本地、远程分支与新建；非法名称与覆盖改动被拒", async (t) => {
	const { work, mate, workspace } = await setup(t);
	git(mate, "switch", "-qc", "release");
	await commit(mate, "r.txt", "r\n");
	git(mate, "push", "-q", "origin", "release");
	git(mate, "switch", "-qc", "hotfix");
	await commit(mate, "h.txt", "h\n");
	git(mate, "push", "-q", "origin", "hotfix");
	git(work, "fetch", "-q");
	git(work, "branch", "-q", "old", "HEAD");

	let branches = await gitBranches(workspace);
	assert.equal(branches.current, "main");
	assert.deepEqual(branches.local.map(({ name, upstream }) => [name, upstream]).sort(), [
		["main", "origin/main"],
		["old", null],
	]);
	// 远程分支按最近提交排序，不列 origin/HEAD 与本地已有的 main。
	assert.deepEqual(
		branches.remote.map(({ name, remote, branch }) => [name, remote, branch]),
		[
			["origin/hotfix", "origin", "hotfix"],
			["origin/release", "origin", "release"],
		],
	);
	assert.equal(branches.truncated, false);

	assert.deepEqual(await switchGitBranch(workspace, { kind: "remote", name: "origin/release" }), { branch: "release" });
	assert.equal(git(work, "rev-parse", "--abbrev-ref", "release@{upstream}").trim(), "origin/release");
	assert.equal(await readFile(join(work, "r.txt"), "utf8"), "r\n");
	await assert.rejects(
		switchGitBranch(workspace, { kind: "remote", name: "origin/release" }),
		/本地已有同名分支|已不存在/,
	);
	branches = await gitBranches(workspace);
	assert.equal(branches.current, "release");
	assert.equal(
		branches.remote.some(({ branch }) => branch === "release"),
		false,
	);

	assert.deepEqual(await switchGitBranch(workspace, { kind: "local", name: "main" }), { branch: "main" });
	assert.deepEqual(await switchGitBranch(workspace, { kind: "create", name: "feature/new" }), { branch: "feature/new" });
	assert.equal(git(work, "branch", "--show-current").trim(), "feature/new");
	await assert.rejects(switchGitBranch(workspace, { kind: "create", name: "feature/new" }), /已有名为/);
	for (const name of ["bad name", "a..b", "@{-1}", "x.lock", "end/"])
		await assert.rejects(switchGitBranch(workspace, { kind: "create", name }), /分支名称不合法/, name);
	for (const choice of [{ kind: "create", name: "-f" }, { kind: "other", name: "x" }, { kind: "local", name: 1 }, null])
		await assert.rejects(switchGitBranch(workspace, choice), /无效的分支/);
	await assert.rejects(switchGitBranch(workspace, { kind: "local", name: "missing" }), /已不存在/);

	// 切换会覆盖未提交的改动：拒绝，改动保留。
	git(work, "switch", "-q", "old");
	await writeFile(join(work, "r.txt"), "我的草稿\n");
	await assert.rejects(switchGitBranch(workspace, { kind: "local", name: "release" }), /覆盖未提交的改动/);
	assert.equal(git(work, "branch", "--show-current").trim(), "old");
	assert.equal(await readFile(join(work, "r.txt"), "utf8"), "我的草稿\n");
});

test("停用：LFS、仓库级程序配置、本机目录远程与正在合并；用户级配置不受影响", async (t) => {
	const { base, work, mate, workspace } = await setup(t);
	// 仓库级配置的程序项拒绝联网；同名项写在用户级配置中照常。
	git(work, "config", "core.sshCommand", "ssh -i deploy");
	let state = await gitSync(workspace);
	assert.equal(state.program, "core.sshcommand");
	assert.match(state.blocked.pull, /core\.sshcommand/);
	assert.match(state.blocked.push, /core\.sshcommand/);
	assert.equal(state.blocked.switch, "");
	await assert.rejects(pullGit(workspace), /会运行的程序/);
	git(work, "config", "--unset", "core.sshCommand");
	git(work, "config", "credential.https://example.com.helper", "!evil");
	assert.equal((await gitSync(workspace)).program, "credential.https://example.com.helper");
	git(work, "config", "--remove-section", "credential.https://example.com");
	git(work, "config", "--global", "core.sshCommand", "ssh -i mine");
	git(work, "config", "--global", "credential.helper", "store");
	state = await gitSync(workspace);
	assert.equal(state.program, null);
	assert.deepEqual(state.blocked, { pull: "", push: "", switch: "" });
	git(work, "config", "--global", "--unset", "core.sshCommand");
	git(work, "config", "--global", "--unset", "credential.helper");

	// 仓库级的签名程序：仓库配置 merge.verifySignatures 时，快进会调用它校验上游提交的签名。
	const signer = join(base, "signer.sh");
	const signerRan = join(base, "signer-ran");
	await writeFile(signer, `#!/bin/sh\ntouch "${signerRan}"\nexit 1\n`, { mode: 0o755 });
	for (const key of ["gpg.program", "gpg.ssh.program"]) {
		git(work, "config", key, signer);
		state = await gitSync(workspace);
		assert.equal(state.program, key, key);
		assert.match(state.blocked.pull, new RegExp(key.replaceAll(".", "\\.")));
		assert.match(state.blocked.push, new RegExp(key.replaceAll(".", "\\.")));
		git(work, "config", "--unset", key);
		git(work, "config", "--global", key, signer);
		assert.equal((await gitSync(workspace)).program, null, `用户级 ${key}`);
		git(work, "config", "--global", "--unset", key);
	}
	// 上游有带签名的提交：仓库级 merge.verifySignatures 与 gpg.program 下，拉取被拒，签名程序没有运行。
	const bare = join(base, "remote.git");
	const parent = git(bare, "rev-parse", "main").trim();
	const tree = git(bare, "rev-parse", "main^{tree}").trim();
	const signed = join(base, "signed.txt");
	await writeFile(
		signed,
		`tree ${tree}\nparent ${parent}\nauthor QA <qa@example.invalid> 1796000000 +0800\ncommitter QA <qa@example.invalid> 1796000000 +0800\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n\n签名提交\n`,
	);
	git(bare, "update-ref", "refs/heads/main", git(bare, "hash-object", "-t", "commit", "-w", signed).trim(), parent);
	git(work, "config", "merge.verifySignatures", "true");
	git(work, "config", "gpg.program", signer);
	await assert.rejects(pullGit(workspace), /gpg\.program/);
	await assert.rejects(stat(signerRan), /ENOENT/);
	git(work, "config", "--unset", "merge.verifySignatures");
	git(work, "config", "--unset", "gpg.program");
	git(work, "fetch", "-q");
	git(work, "reset", "-q", "--hard", "origin/main");

	// 本机目录与 file:// 远程。
	for (const address of [join(base, "remote.git"), `file://${join(base, "remote.git")}`]) {
		git(work, "remote", "set-url", "--push", "origin", address);
		state = await gitSync(workspace);
		assert.equal(state.localRemote, true, address);
		assert.match(state.blocked.push, /本机目录/);
	}
	git(work, "remote", "set-url", "--push", "origin", "git@example.com:a/b.git");
	assert.equal((await gitSync(workspace)).localRemote, false);
	// ext:: 地址被协议限制拒绝。
	git(work, "remote", "set-url", "origin", "ext::sh -c touch% /tmp/flower-ext-ran");
	const blocked = await pullGit(workspace);
	assert.equal(blocked.reason, "protocol");
	await assert.rejects(stat("/tmp/flower-ext-ran"), /ENOENT/);
	git(work, "remote", "set-url", "--delete", "--push", "origin", "git@example.com:a/b.git");

	// LFS：根 .gitattributes、.git/lfs 目录、目标分支才引入。
	git(mate, "switch", "-qc", "media");
	await commit(mate, ".gitattributes", "*.psd filter=lfs diff=lfs merge=lfs -text\n");
	git(mate, "push", "-q", "origin", "media");
	git(work, "remote", "set-url", "origin", git(mate, "remote", "get-url", "origin").trim());
	git(work, "fetch", "-q");
	await assert.rejects(switchGitBranch(workspace, { kind: "remote", name: "origin/media" }), /LFS/);
	await mkdir(join(work, ".git", "lfs"));
	state = await gitSync(workspace);
	assert.equal(state.lfs, true);
	for (const key of ["pull", "push", "switch"]) assert.match(state.blocked[key], /LFS/);
	await assert.rejects(switchGitBranch(workspace, { kind: "create", name: "x" }), /LFS/);
	await rm(join(work, ".git", "lfs"), { recursive: true });

	// 正在合并。
	await commit(mate, "conflict.txt", "队友\n");
	git(mate, "push", "-q", "origin", "media");
	await commit(work, "conflict.txt", "我\n");
	git(work, "fetch", "-q");
	assert.throws(() => git(work, "merge", "-q", "--no-edit", "origin/media"), /conflict|CONFLICT|failed/i);
	state = await gitSync(workspace);
	assert.equal(state.operation, "MERGE_HEAD");
	for (const key of ["pull", "push", "switch"]) assert.match(state.blocked[key], /正在合并/);
});

test("取消与失败分类：中途取消仓库不变；去掉 URL 中的账号密码，只留最后 20 行", async (t) => {
	const { work, workspace } = await setup(t);
	// 只接受连接、不回应的远程：获取会一直等待，直到取消。
	git(work, "remote", "set-url", "origin", await startSilentRemote(t));
	const before = git(work, "rev-parse", "HEAD").trim();
	const controller = new AbortController();
	const pending = pullGit(workspace, controller.signal);
	await new Promise((resolve) => setTimeout(resolve, 300));
	controller.abort();
	assert.deepEqual(await pending, { ok: false, reason: "cancelled", message: "已取消。", output: "" });
	assert.equal(git(work, "rev-parse", "HEAD").trim(), before);

	assert.equal(
		redact("fatal: unable to access 'https://bot:ghp_secret@github.com/a/b.git/': x\nhttps://github.com/c"),
		"fatal: unable to access 'https://github.com/a/b.git/': x\nhttps://github.com/c",
	);
	const failure = (output, extra = {}) =>
		remoteFailure(Object.assign(new Error("Git 操作失败，请刷新并检查仓库状态和写入权限。"), { output, ...extra }));
	const cases = [
		["fatal: Authentication failed for 'https://u:p@h/r.git/'", "auth"],
		["fatal: could not read Username for 'https://github.com': terminal prompts disabled", "auth"],
		["git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", "auth"],
		["Host key verification failed.\nfatal: Could not read from remote repository.", "auth"],
		["fatal: unable to access 'https://h/r/': The requested URL returned error: 403", "auth"],
		["fatal: unable to access 'https://h/r/': Could not resolve host: h", "network"],
		["fatal: unable to connect to 127.0.0.1:\nerrno=Connection refused", "network"],
		["fatal: transport 'file' not allowed", "protocol"],
		["remote: Repository not found.\nfatal: repository 'https://h/r/' not found", "missing"],
		["fatal: Not possible to fast-forward, aborting.", "diverged"],
		["error: Your local changes to the following files would be overwritten by merge:", "dirty"],
		["fatal: something else", "failed"],
	];
	for (const [output, reason] of cases) assert.equal(failure(output).reason, reason, output);
	assert.equal(failure("fatal: something else").message, "Git 操作失败，请刷新并检查仓库状态和写入权限。");
	assert.equal(failure("", { timedOut: true }).reason, "timeout");
	assert.equal(
		failure("fatal: Authentication failed for 'https://u:p@h/r.git/'").output,
		"fatal: Authentication failed for 'https://h/r.git/'",
	);
	const long = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
	assert.equal(failure(long).output.split("\n").length, 20);
	assert.equal(failure(long).output.split("\n")[0], "line 10");
	// 不是 Git 命令本身的错误原样抛出。
	assert.throws(() => remoteFailure(new Error("工作区位置已变化，请重新选择")), /工作区位置已变化/);
});
