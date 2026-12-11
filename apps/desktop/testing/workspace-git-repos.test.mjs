import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approveWorkspace } from "../workbench/workspace.mjs";
import {
	commitGitChanges,
	gitChanges,
	gitCommitPreview,
	gitDifference,
	gitRepositories,
	updateGitStage,
} from "../workbench/workspace-git.mjs";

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

async function repository(root, files) {
	await mkdir(root, { recursive: true });
	git(root, "init", "-qb", "main");
	git(root, "config", "user.name", "Flower QA");
	git(root, "config", "user.email", "flower-qa@example.invalid");
	git(root, "config", "core.hooksPath", "/dev/null");
	git(root, "config", "commit.gpgSign", "false");
	for (const [name, content] of Object.entries(files)) {
		await mkdir(join(root, name, ".."), { recursive: true });
		await writeFile(join(root, name), content);
	}
	git(root, "add", "-A");
	git(root, "commit", "-qm", "初始");
}

async function temporary(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-git-repos-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	return root;
}

test("工作区仓库列出已初始化的子模块与独立仓库，文件列表不再出现以 / 结尾的目录项", async (t) => {
	const base = await temporary(t);
	await repository(join(base, "lib"), { "core.txt": "a\n" });
	const app = join(base, "app");
	await repository(app, { "readme.md": "说明\n", "docs/guide.md": "旧\n" });
	git(app, "submodule", "add", "-q", "../lib", "libs/core");
	git(app, "commit", "-qm", "子模块");
	await repository(join(app, "tools", "scripts"), { "run.sh": "echo\n" });
	await writeFile(join(app, "docs", "guide.md"), "新\n");
	await writeFile(join(app, "libs", "core", "core.txt"), "a\nb\n");
	git(join(app, "libs", "core"), "commit", "-qam", "子模块新提交");
	await writeFile(join(app, "libs", "core", "draft.txt"), "草稿\n");
	await writeFile(join(app, "tools", "scripts", "new.ps1"), "Write-Output 1\n");
	const workspace = await approveWorkspace(app);

	const main = await gitChanges(workspace);
	assert.deepEqual(
		main.entries.map(({ path, group, code }) => [path, group, code]),
		[["docs/guide.md", "working", "M"]],
	);
	assert.equal(main.upstream, null);
	assert.equal(main.ahead, 0);

	const { repositories, truncated } = await gitRepositories(workspace);
	assert.equal(truncated, false);
	assert.deepEqual(
		repositories.map(({ path, kind, branch, changes, moved }) => ({ path, kind, branch, changes, moved })),
		[
			{ path: "", kind: "workspace", branch: "main", changes: 1, moved: false },
			{ path: "libs/core", kind: "submodule", branch: "main", changes: 1, moved: true },
			{ path: "tools/scripts", kind: "nested", branch: "main", changes: 1, moved: false },
		],
	);
	assert.equal(repositories[0].name, "app");

	// 子仓库内暂存、查看差异并提交，只改该仓库。
	const nested = await gitChanges(workspace, undefined, "tools/scripts");
	assert.deepEqual(
		nested.entries.map(({ path, code }) => [path, code]),
		[["new.ps1", "?"]],
	);
	assert.deepEqual(await gitDifference(workspace, "new.ps1", "working", undefined, "tools/scripts"), {
		original: "",
		modified: "Write-Output 1\n",
		path: "new.ps1",
	});
	await updateGitStage(workspace, "new.ps1", "stage", undefined, "tools/scripts");
	const preview = await gitCommitPreview(workspace, undefined, "tools/scripts");
	assert.deepEqual(preview.paths, ["new.ps1"]);
	await commitGitChanges(workspace, "加入脚本", preview, undefined, "tools/scripts");
	assert.equal(git(join(app, "tools", "scripts"), "log", "-1", "--format=%s").trim(), "加入脚本");
	assert.equal(git(app, "log", "-1", "--format=%s").trim(), "子模块");
	assert.equal((await gitChanges(workspace, undefined, "tools/scripts")).total, 0);

	// 仓库参数只接受工作区内、本身就是仓库根的目录。
	await assert.rejects(gitChanges(workspace, undefined, "docs"), /不是独立的 Git 仓库/);
	await assert.rejects(gitChanges(workspace, undefined, "../lib"), /工作区路径无效/);
	await assert.rejects(gitChanges(workspace, undefined, "missing"), /不存在/);
	await symlink(join(base, "lib"), join(app, "linked"), "dir");
	await assert.rejects(gitChanges(workspace, undefined, "linked"), /工作区外|不存在/);
	await assert.rejects(gitChanges(workspace, undefined, 42), /无效的仓库位置/);
});

test("工作区本身不是仓库时有界查找下面的仓库，跳过隐藏目录与 node_modules", async (t) => {
	const root = await temporary(t);
	await repository(join(root, "甲"), { "a.txt": "a\n" });
	await repository(join(root, "分组", "乙"), { "b.txt": "b\n" });
	await repository(join(root, ".隐藏"), { "c.txt": "c\n" });
	await repository(join(root, "node_modules", "包"), { "d.txt": "d\n" });
	await repository(join(root, "一", "二", "三", "四"), { "e.txt": "e\n" });
	const workspace = await approveWorkspace(root);
	assert.equal((await gitChanges(workspace)).repository, false);
	const { repositories } = await gitRepositories(workspace);
	assert.deepEqual(
		repositories.map(({ path, kind }) => [path, kind]),
		// 逐层查找：浅层的仓库排在前面。
		[
			["甲", "nested"],
			["分组/乙", "nested"],
		],
	);
});

test("领先落后取自上游，差异超过 1 MiB 或含二进制时只给说明", async (t) => {
	const base = await temporary(t);
	await repository(join(base, "origin"), { "a.txt": "a\n" });
	const clone = join(base, "clone");
	git(base, "clone", "-q", join(base, "origin"), clone);
	git(clone, "config", "core.hooksPath", "/dev/null");
	await writeFile(join(clone, "a.txt"), "a\nb\n");
	git(clone, "commit", "-qam", "本地");
	await writeFile(join(base, "origin", "a.txt"), "a\nc\n");
	git(join(base, "origin"), "commit", "-qam", "远端");
	git(clone, "fetch", "-q");
	const workspace = await approveWorkspace(clone);
	const state = await gitChanges(workspace);
	assert.deepEqual([state.branch, state.upstream, state.ahead, state.behind], ["main", "origin/main", 1, 1]);

	await writeFile(join(clone, "big.txt"), "x".repeat(1024 * 1024 + 1));
	await writeFile(join(clone, "a.txt"), "a\0b\n");
	git(clone, "add", "big.txt");
	assert.deepEqual(await gitDifference(workspace, "big.txt", "staged"), { tooLarge: true });
	assert.deepEqual(await gitDifference(workspace, "a.txt", "working"), { binary: true });
});
