/**
 * checks.ts 单元测试
 *
 * "是否合入过 test"用真实 git 仓库验证(AC4):干净分支、已合入 test 的功能分支本身不误判,
 * 拉进过 test 或从 test 拉出的分支被拦截。流水线判定用固定 job 列表验证。
 */

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	deployJobNames,
	deployState,
	findTestMerges,
	intersectCommits,
	isAncestor,
	isUnmergedAncestor,
	listUniqueCommits,
	packageState,
	prepareRepo,
	type RepoRef,
	repoDir,
	verifyJobName,
} from "../checks.js";
import type { Job } from "../gitlab.js";
import type { Sandbox } from "../sandbox/client.js";
import { runCommand } from "../sandbox/server.js";

/** 在本机执行命令的沙箱替身 */
function localSandbox(): Sandbox {
	return {
		async exec(command, cwd, timeoutSeconds) {
			const result = await runCommand(command, cwd, timeoutSeconds ?? 30, 1024 * 1024);
			return { exitCode: result.exitCode, output: result.output.toString("utf8"), timedOut: result.timedOut };
		},
		operations: {} as Sandbox["operations"],
	};
}

describe("findTestMerges", () => {
	let workspace: string;
	let ref: RepoRef;
	const shas: Record<string, string> = {};

	beforeAll(() => {
		workspace = mkdtempSync(join(tmpdir(), "release-agent-checks-"));
		ref = {
			workspace,
			gitlabUrl: "https://gitlab.invalid",
			project: "group/repo",
			targetBranch: "prod",
			testBranch: "test",
		};
		const dir = repoDir(ref);
		mkdirSync(dir, { recursive: true });
		const git = (command: string) =>
			execSync(`git -c user.name=t -c user.email=t@t ${command}`, { cwd: dir, encoding: "utf8" }).trim();
		const commit = (message: string) => {
			git(`commit -q --allow-empty -m "${message}"`);
			return git("rev-parse HEAD");
		};
		git("init -q -b prod");
		commit("base");
		git("checkout -q -b test");
		git("checkout -q -b feature-x prod");
		shas.featureX = commit("x");
		git("checkout -q -b feature-y prod");
		commit("y");
		git("checkout -q test");
		git("merge -q --no-ff feature-x -m \"Merge branch 'feature-x' into 'test'\"");
		git("merge -q --no-ff feature-y -m \"Merge branch 'feature-y' into 'test'\"");
		git("checkout -q -b clean prod");
		shas.clean = commit("clean");
		git("checkout -q -b dirty prod");
		commit("dirty");
		git("merge -q --no-ff test -m \"Merge branch 'test' into dirty\"");
		shas.dirty = git("rev-parse HEAD");
		git("checkout -q -b from-test test");
		shas.fromTest = commit("from test");
		// 依赖链与第三方共有底座提交:prod → sharedBase → branchA → stackedOnA,以及 prod → sharedBase → branchB
		git("checkout -q -b shared-base prod");
		shas.sharedBase = commit("shared base");
		git("checkout -q -b branch-a shared-base");
		shas.branchA = commit("branch a");
		git("checkout -q -b stacked-on-a branch-a");
		shas.stackedOnA = commit("stacked on a");
		git("checkout -q -b branch-b shared-base");
		shas.branchB = commit("branch b");
		git("update-ref refs/remotes/origin/prod prod");
		git("update-ref refs/remotes/origin/test test");
		shas.prod = git("rev-parse prod");
	});

	afterAll(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	it("干净分支不拦截", async () => {
		expect(await findTestMerges(localSandbox(), ref, shas.clean as string)).toEqual([]);
	});

	it("已合入 test 的功能分支本身不误判", async () => {
		expect(await findTestMerges(localSandbox(), ref, shas.featureX as string)).toEqual([]);
	});

	it("拉进过 test 的分支被拦截并列出 test 上的提交", async () => {
		const hits = await findTestMerges(localSandbox(), ref, shas.dirty as string);
		expect(hits.length).toBeGreaterThan(0);
		expect(hits.join("\n")).toContain("into 'test'");
	});

	it("从 test 拉出的分支被拦截", async () => {
		expect((await findTestMerges(localSandbox(), ref, shas.fromTest as string)).length).toBeGreaterThan(0);
	});

	it("isAncestor 判断提交包含关系", async () => {
		expect(await isAncestor(localSandbox(), ref, shas.prod as string, shas.clean as string)).toBe(true);
		expect(await isAncestor(localSandbox(), ref, shas.clean as string, shas.prod as string)).toBe(false);
	});

	it("isUnmergedAncestor 精确识别未合入祖先,排除已合入 prod 的提交与互不为祖先的分支", async () => {
		expect(await isUnmergedAncestor(localSandbox(), ref, shas.branchA as string, shas.stackedOnA as string)).toBe(true);
		expect(await isUnmergedAncestor(localSandbox(), ref, shas.stackedOnA as string, shas.branchA as string)).toBe(false);
		// prod 已经在目标分支里,不算未合入祖先
		expect(await isUnmergedAncestor(localSandbox(), ref, shas.prod as string, shas.stackedOnA as string)).toBe(false);
		// branchA 与 branchB 共享 sharedBase 但互不为祖先
		expect(await isUnmergedAncestor(localSandbox(), ref, shas.branchA as string, shas.branchB as string)).toBe(false);
		expect(await isUnmergedAncestor(localSandbox(), ref, shas.branchB as string, shas.branchA as string)).toBe(false);
	});

	it("listUniqueCommits 列出相对目标分支的独有提交,配合 intersectCommits 识别共有未合入提交", async () => {
		const commitsA = await listUniqueCommits(localSandbox(), ref, shas.branchA as string);
		const commitsB = await listUniqueCommits(localSandbox(), ref, shas.branchB as string);
		expect(commitsA).toEqual([shas.branchA, shas.sharedBase]);
		expect(commitsB).toEqual([shas.branchB, shas.sharedBase]);
		expect(intersectCommits(commitsA, commitsB)).toEqual([shas.sharedBase]);
	});

	it("prepareRepo 支持一次拉取多个去重 MR 引用", async () => {
		const commands: string[] = [];
		const stubSandbox: Sandbox = {
			async exec(command) {
				commands.push(command);
				return { exitCode: 0, output: "", timedOut: false };
			},
			operations: {} as Sandbox["operations"],
		};
		await prepareRepo(stubSandbox, ref, [101, 102, 101]);
		expect(commands).toHaveLength(1);
		expect(commands[0]).toContain("+refs/merge-requests/101/head:refs/remotes/origin/mr-101");
		expect(commands[0]).toContain("+refs/merge-requests/102/head:refs/remotes/origin/mr-102");
		expect(commands[0]?.match(/merge-requests\/101\/head/g)).toHaveLength(1);
	});
});

describe("纯函数规则", () => {
	const job = (name: string, status: string, stage = "deploy-submit"): Job => ({ id: name.length, name, stage, status });

	it("intersectCommits 保持源分支顺序", () => {
		expect(intersectCommits(["c", "b", "a"], ["a", "c"])).toEqual(["c", "a"]);
	});

	it("deployJobNames 按正则筛选并去重排序", () => {
		const jobs = [
			job("deploy-submit-web", "manual"),
			job("fc-deploy-submit-fc-dataplane", "manual"),
			job("deploy-verify-web", "created", "deploy-verify"),
			job("package-web", "success", "package"),
		];
		expect(deployJobNames(jobs, "^(fc-)?deploy-submit-")).toEqual(["deploy-submit-web", "fc-deploy-submit-fc-dataplane"]);
	});

	it("verifyJobName 同样适用于 FC", () => {
		expect(verifyJobName("deploy-submit-web")).toBe("deploy-verify-web");
		expect(verifyJobName("fc-deploy-submit-fc-dataplane")).toBe("fc-deploy-verify-fc-dataplane");
	});

	it("packageState:打包中等待,manual 就绪,打包失败或缺 job 失败", () => {
		expect(packageState([job("deploy-submit-a", "created")], ["deploy-submit-a"]).kind).toBe("waiting");
		expect(packageState([job("deploy-submit-a", "manual")], ["deploy-submit-a"]).kind).toBe("ready");
		expect(
			packageState([job("package-java", "failed", "package"), job("deploy-submit-a", "created")], ["deploy-submit-a"])
				.kind,
		).toBe("failed");
		expect(packageState([job("deploy-submit-a", "manual")], ["deploy-submit-b"]).kind).toBe("failed");
	});

	it("deployState:submit 失败即失败,verify 成功才完成", () => {
		expect(
			deployState([job("deploy-submit-a", "failed"), job("deploy-verify-a", "skipped")], ["deploy-submit-a"]).kind,
		).toBe("failed");
		expect(
			deployState([job("deploy-submit-a", "success"), job("deploy-verify-a", "running")], ["deploy-submit-a"]).kind,
		).toBe("waiting");
		expect(
			deployState([job("deploy-submit-a", "success"), job("deploy-verify-a", "success")], ["deploy-submit-a"]).kind,
		).toBe("done");
	});
});
