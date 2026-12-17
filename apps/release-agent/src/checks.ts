/**
 * 确定性检查与流水线判定
 *
 * git 命令在沙箱里执行(沙箱有只读令牌和仓库 clone),判定逻辑在主进程用纯函数完成,
 * 规则因此可以脱离 GitLab 单独测试。
 */

import type { Job } from "./gitlab.js";
import type { Sandbox } from "./sandbox/client.js";

/** 业务仓在沙箱中的位置与分支 */
export interface RepoRef {
	/** 沙箱工作区根目录 */
	workspace: string;
	gitlabUrl: string;
	project: string;
	targetBranch: string;
	testBranch: string;
}

/**
 * 单引号转义,命令里拼接分支名、路径时使用
 *
 * @param value 原值
 * @returns 可安全放进 shell 的单引号字符串
 */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 业务仓在沙箱中的 clone 目录
 *
 * @param ref 仓库信息
 * @returns 绝对路径
 */
export function repoDir(ref: RepoRef): string {
	return `${ref.workspace}/repos/${ref.project.replace(/\//g, "__")}`;
}

/**
 * MR head 在本地的远端引用名
 *
 * @param iid MR iid
 * @returns 引用名
 */
export function mrRef(iid: number): string {
	return `origin/mr-${iid}`;
}

// 令牌只在沙箱 shell 里展开,主进程拼出的命令里没有令牌明文
const GIT_AUTH = `-c "http.extraHeader=Authorization: Basic $(printf 'oauth2:%s' "$GITLAB_READ_TOKEN" | base64 | tr -d '\\n')"`;

/**
 * 在沙箱里准备仓库:不存在则初始化,然后拉取目标分支、test 分支和指定 MR head
 *
 * 用 `refs/merge-requests/<iid>/head` 而不是源分支名,来自 fork 或分支已删除时也能取到。
 *
 * @param sandbox 沙箱
 * @param ref 仓库信息
 * @param mrIid 需要同时拉取的单个或多个 MR;不传则只拉分支
 */
export async function prepareRepo(sandbox: Sandbox, ref: RepoRef, mrIid?: number | number[]): Promise<void> {
	const dir = shellQuote(repoDir(ref));
	const url = shellQuote(`${ref.gitlabUrl}/${ref.project}.git`);
	const mrIids = mrIid === undefined ? [] : Array.isArray(mrIid) ? [...new Set(mrIid)] : [mrIid];
	const refspecs = [
		`+refs/heads/${ref.targetBranch}:refs/remotes/origin/${ref.targetBranch}`,
		`+refs/heads/${ref.testBranch}:refs/remotes/origin/${ref.testBranch}`,
		...mrIids.map((iid) => `+refs/merge-requests/${iid}/head:refs/remotes/origin/mr-${iid}`),
	]
		.map(shellQuote)
		.join(" ");
	const script = [
		"set -e",
		`if [ ! -d ${dir}/.git ]; then mkdir -p ${dir} && git -C ${dir} init -q && git -C ${dir} remote add origin ${url}; fi`,
		`git ${GIT_AUTH} -C ${dir} fetch -q --prune origin ${refspecs}`,
	].join("\n");
	const result = await sandbox.exec(script, ref.workspace, 600);
	if (result.exitCode !== 0) throw new Error(`拉取仓库 ${ref.project} 失败:${tail(result.output)}`);
}

/**
 * 取两组提交的交集,保持第一组的顺序
 *
 * @param source 源分支相对目标分支独有的提交
 * @param testFirstParent test 第一父链上、不在目标分支里的提交
 * @returns 交集
 */
export function intersectCommits(source: string[], testFirstParent: string[]): string[] {
	const test = new Set(testFirstParent);
	return source.filter((sha) => test.has(sha));
}

/**
 * 找出源分支里来自 test 分支的提交
 *
 * 判定规则:源分支相对目标分支的提交,与 test 第一父链上(不在目标分支里)的提交有交集。
 * test 第一父链上的提交都是在 test 分支上产生的;功能分支自己的提交合入 test 后只在第二父链上,
 * 所以不会被误判。这依赖仓库使用 merge commit 方式合并。
 *
 * @param sandbox 沙箱
 * @param ref 仓库信息
 * @param sha 源分支 HEAD
 * @returns 命中的提交(`短 sha 标题`),最多 10 条;空数组表示源分支未混入 test 提交
 */
export async function findTestMerges(sandbox: Sandbox, ref: RepoRef, sha: string): Promise<string[]> {
	const dir = shellQuote(repoDir(ref));
	const target = shellQuote(`origin/${ref.targetBranch}`);
	const source = await gitLines(sandbox, ref, `git -C ${dir} rev-list ${target}..${shellQuote(sha)}`);
	const test = await gitLines(
		sandbox,
		ref,
		`git -C ${dir} rev-list --first-parent ${shellQuote(`origin/${ref.testBranch}`)} ^${target}`,
	);
	const hits = intersectCommits(source, test).slice(0, 10);
	if (hits.length === 0) return [];
	return gitLines(
		sandbox,
		ref,
		`git -C ${dir} log --no-walk=unsorted --format='%h %s' ${hits.map(shellQuote).join(" ")}`,
	);
}

/**
 * 判断提交是否是另一个提交的祖先(含相同)
 *
 * @param sandbox 沙箱
 * @param ref 仓库信息
 * @param ancestor 祖先候选
 * @param descendant 后代候选
 * @returns 是否包含
 */
export async function isAncestor(
	sandbox: Sandbox,
	ref: RepoRef,
	ancestor: string,
	descendant: string,
): Promise<boolean> {
	if (ancestor === descendant) return true;
	const dir = shellQuote(repoDir(ref));
	const result = await sandbox.exec(
		`git -C ${dir} merge-base --is-ancestor ${shellQuote(ancestor)} ${shellQuote(descendant)}`,
		ref.workspace,
	);
	if (result.exitCode === 0) return true;
	if (result.exitCode === 1) return false;
	throw new Error(`判断提交包含关系失败:${tail(result.output)}`);
}

/**
 * 列出指定提交相对目标分支尚未合入的提交 SHA 列表
 *
 * 用于合批预检识别共享未合入基础提交;单次查询异常时返回空数组不阻断流程。
 *
 * @param sandbox 沙箱
 * @param ref 仓库信息
 * @param sha 源分支 HEAD 提交
 * @returns 相对目标分支独有的提交 SHA 列表
 */
export async function listUniqueCommits(sandbox: Sandbox, ref: RepoRef, sha: string): Promise<string[]> {
	const dir = shellQuote(repoDir(ref));
	const target = shellQuote(`origin/${ref.targetBranch}`);
	try {
		return await gitLines(sandbox, ref, `git -C ${dir} rev-list ${target}..${shellQuote(sha)}`);
	} catch {
		return [];
	}
}

/**
 * 判断 ancestorSha 是否是 descendantSha 的「尚未合入目标分支的严格祖先」
 *
 * 若 ancestorSha 已经在 origin/<targetBranch> 里,说明前置提交已合入生产,不算未合入依赖;
 * 仅当 ancestorSha 尚未进目标分支且被 descendantSha 严格包含时返回 true,用于防止后代 MR
 * 合并时把未放行或被拦截的前置 MR 提交偷带进生产分支。
 *
 * @param sandbox 沙箱
 * @param ref 仓库信息
 * @param ancestorSha 候选前置提交(批准 SHA)
 * @param descendantSha 候选后代提交(批准 SHA)
 * @returns 是否构成未合入祖先依赖
 */
export async function isUnmergedAncestor(
	sandbox: Sandbox,
	ref: RepoRef,
	ancestorSha: string,
	descendantSha: string,
): Promise<boolean> {
	if (!ancestorSha || !descendantSha || ancestorSha === descendantSha) return false;
	const target = `origin/${ref.targetBranch}`;
	if (await isAncestor(sandbox, ref, ancestorSha, target)) return false;
	return isAncestor(sandbox, ref, ancestorSha, descendantSha);
}

/**
 * 从子流水线 job 里取出可上线的 job 名
 *
 * @param jobs 子流水线 job
 * @param pattern 可上线 job 名正则
 * @returns 去重排序后的 job 名
 */
export function deployJobNames(jobs: Job[], pattern: string): string[] {
	const regex = new RegExp(pattern);
	return [...new Set(jobs.filter((job) => regex.test(job.name)).map((job) => job.name))].sort();
}

/**
 * submit job 对应的 verify job 名
 *
 * 部署模板中两者同名只差阶段前缀,FC 同样适用
 * (`fc-deploy-submit-fc-dataplane` → `fc-deploy-verify-fc-dataplane`)。
 *
 * @param submitJob submit job 名
 * @returns verify job 名
 */
export function verifyJobName(submitJob: string): string {
	return submitJob.replace("deploy-submit-", "deploy-verify-");
}

const WAITING_STATUSES = new Set(["created", "pending", "waiting_for_resource", "preparing", "scheduled"]);

/** 打包阶段判定结果 */
export type PackageState =
	| { kind: "waiting" }
	| { kind: "ready" }
	| { kind: "failed"; reason: string; failedJob?: Job | undefined };

/** 瞬态基础设施/网络错误特征(命中才允许对打包 job 自动重试,避免对代码编译或单测失败盲目重试) */
const TRANSIENT_PACKAGE_PATTERNS: readonly RegExp[] = [
	/no route to host/i,
	/i\/o timeout/i,
	/connection reset by peer/i,
	/connection refused/i,
	/tls handshake timeout/i,
	/unexpected eof/i,
	/network is unreachable/i,
	/temporary failure in name resolution/i,
	/context deadline exceeded/i,
	/dial tcp\b[^\n]*timeout/i,
	/http(?:\/\d(?:\.\d)?)?\s+50[234]\b/i,
	/status(?:=|:\s*)50[234]\b/i,
	/received unexpected http status:\s*50[234]\b/i,
	/\b429\b[^\n]*too many requests|too many requests/i,
	/runner system failure/i,
	/cannot connect to the docker daemon/i,
	/error pulling image configuration/i,
	/failed to copy:\s*httpreadseeker/i,
];

/** 去掉日志中的 ANSI 颜色转义序列 */
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[A-Za-z]`, "g");

/**
 * 判断打包 job 日志末尾是否命中基础设施/网络瞬态错误特征
 *
 * 只截取末尾 8000 字去 ANSI 后匹配:编译错误、单测失败等确定性错误不命中,避免盲目空等。
 *
 * @param trace job 日志原文(或末尾片段)
 * @returns 是否属于可安全自动重试的瞬态错误
 */
export function isTransientPackageError(trace: string): boolean {
	if (!trace?.trim()) return false;
	const tailText = trace.slice(-8000).replace(ANSI_ESCAPE, "");
	return TRANSIENT_PACKAGE_PATTERNS.some((pattern) => pattern.test(tailText));
}

/**
 * 同名 job 只保留 id 最大的最新一次执行,避免 GitLab 返回历史 retried 失败 job 干扰状态判定
 *
 * @param jobs 流水线 job 列表
 * @returns 每个 job 名只保留最新一条后的列表
 */
export function latestJobsByName(jobs: Job[]): Job[] {
	const map = new Map<string, Job>();
	for (const job of jobs) {
		const prev = map.get(job.name);
		if (!prev || job.id > prev.id) map.set(job.name, job);
	}
	return [...map.values()];
}

/**
 * 判断选中的 job 是否已可点
 *
 * 打包完成后 submit job 进入 `manual`;已经点过的(running/success)也视为就绪,
 * 由点 job 的守卫跳过重复点击。
 * 合并后父流水线要先跑完 plan 才会生成子流水线,子流水线还没有 job 时按"等待"处理,
 * 只有子流水线已经生成却缺少选中的 job 才判失败。
 *
 * @param jobs 子流水线 job;子流水线尚未生成时传空数组
 * @param selected 已批准的 submit job
 * @returns 判定结果
 */
export function packageState(jobs: Job[], selected: string[]): PackageState {
	if (jobs.length === 0) return { kind: "waiting" };
	const latest = latestJobsByName(jobs);
	const failedBuild = latest.find(
		(job) => (job.stage === "package" || job.stage === "build") && (job.status === "failed" || job.status === "canceled"),
	);
	if (failedBuild) {
		return {
			kind: "failed",
			reason: `打包 job ${failedBuild.name} 状态为 ${failedBuild.status}`,
			failedJob: failedBuild,
		};
	}
	const runningBuild = latest.find(
		(job) =>
			(job.stage === "package" || job.stage === "build") && (job.status === "running" || WAITING_STATUSES.has(job.status)),
	);
	for (const name of selected) {
		const job = latest.find((item) => item.name === name);
		if (!job) return { kind: "failed", reason: `流水线里没有 job ${name}` };
		if (WAITING_STATUSES.has(job.status)) return { kind: "waiting" };
		// 打包 job 刚被重试并在运行中时,依赖它的下游 job 可能短暂仍显示 skipped,先按等待处理
		if (job.status === "skipped" && runningBuild) return { kind: "waiting" };
		if (job.status === "failed" || job.status === "canceled" || job.status === "skipped") {
			return { kind: "failed", reason: `job ${name} 状态为 ${job.status}` };
		}
	}
	return { kind: "ready" };
}

/** 部署阶段判定结果 */
export type DeployState = { kind: "waiting" } | { kind: "done" } | { kind: "failed"; jobs: string[] };

/**
 * 判断已点的 job 是否部署完成
 *
 * submit 失败时 verify 不会运行(skipped),所以要同时看 submit 和 verify。
 *
 * @param jobs 子流水线 job
 * @param selected 已点的 submit job
 * @returns 判定结果
 */
export function deployState(jobs: Job[], selected: string[]): DeployState {
	const latest = latestJobsByName(jobs);
	const failed: string[] = [];
	let waiting = false;
	for (const name of selected) {
		const submit = latest.find((job) => job.name === name);
		const verify = latest.find((job) => job.name === verifyJobName(name));
		for (const job of [submit, verify]) {
			if (!job) continue;
			if (job.status === "failed" || job.status === "canceled") failed.push(job.name);
		}
		if (verify?.status !== "success") waiting = true;
	}
	if (failed.length > 0) return { kind: "failed", jobs: failed };
	return waiting ? { kind: "waiting" } : { kind: "done" };
}

async function gitLines(sandbox: Sandbox, ref: RepoRef, command: string): Promise<string[]> {
	const result = await sandbox.exec(command, ref.workspace);
	if (result.exitCode !== 0) throw new Error(`git 命令失败:${tail(result.output)}`);
	return result.output
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

function tail(output: string): string {
	return output.trim().slice(-500);
}
