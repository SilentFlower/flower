/**
 * 上线编排
 *
 * 三条处理线:
 * - 状态锁:所有 MR 面板的读改写都在这里串行,保证交互事件和上线流程不会互相覆盖;
 * - 分析线:跑分析和复盘这类较慢的 agent 阶段;
 * - 上线线:按批准顺序串行执行 合并 → 等打包 → 点 job → 等 verify → 观察。
 *
 * 进度只记在 MR 面板的签名状态里,重启后由对账从 MR 恢复;合并前查 MR 状态、
 * 点 job 前查 job 状态并逐个记账,保证恢复后不重复合并、不重复点 job。
 */

import { buildStagePrompt } from "./agent/prompts.js";
import type { StageRunner } from "./agent/session.js";
import { type AnalysisReport, createReleaseTools, type ResultReport, type StageHandlers } from "./agent/tools.js";
import {
	deployJobNames,
	deployState,
	findTestMerges,
	isAncestor,
	mrRef,
	packageState,
	prepareRepo,
	type RepoRef,
	repoDir,
	shellQuote,
} from "./checks.js";
import { LABEL_COLORS, type LabelKey, type ProjectConfig, type ReleaseConfig } from "./config.js";
import { type MergeRequestEvent, parseMergeRequestEvent } from "./events.js";
import { GitlabHttpError, type Job, type MergeRequest, type ReleaseGitlab } from "./gitlab.js";
import { buildMessage, type Notifier } from "./notify.js";
import {
	type CheckItem,
	extractPanel,
	labelKeyOf,
	type PanelState,
	readState,
	renderPanel,
	replacePanel,
} from "./panel.js";
import type { Sandbox } from "./sandbox/client.js";
import { routeSpecs, type Spec, type Stage } from "./specs.js";
import { decide, type NotifyKey, resultLine } from "./transition.js";
import { extractWorkorderIids } from "./workorders.js";

/** spec 仓库能力(SpecRepo 的子集,便于测试替换) */
export interface SpecSource {
	sync(): Promise<void>;
	load(): Promise<{ index: string; specs: Spec[] }>;
	commitSpec(input: { path: string; content: string; reason: string }): Promise<string>;
}

/** 编排依赖 */
export interface OrchestratorDeps {
	config: () => ReleaseConfig;
	gitlab: ReleaseGitlab;
	sandbox: Sandbox;
	notifier: Notifier;
	specs: SpecSource;
	runStage: StageRunner;
	stateKey: string;
	workspaceDir: string;
	now?: () => Date;
	sleep?: (ms: number) => Promise<void>;
	timings?: Partial<Timings>;
}

/** 轮询与超时设置 */
export interface Timings {
	pollMs: number;
	packageTimeoutMs: number;
	deployTimeoutMs: number;
	stageTimeoutMs: number;
}

const DEFAULT_TIMINGS: Timings = {
	pollMs: 30_000,
	packageTimeoutMs: 30 * 60_000,
	deployTimeoutMs: 20 * 60_000,
	stageTimeoutMs: 15 * 60_000,
};

/** 串行任务队列 */
class SerialQueue {
	private tail: Promise<void> = Promise.resolve();
	size = 0;

	push<T>(task: () => Promise<T>): Promise<T> {
		this.size++;
		const run = this.tail.then(task);
		this.tail = run.then(
			() => {
				this.size--;
			},
			(error: unknown) => {
				this.size--;
				console.error("[release-agent] 后台任务失败:", error instanceof Error ? error.message : error);
			},
		);
		return run;
	}

	/** 当前已排队任务全部结束时 resolve(期间新入队的任务不等待) */
	drained(): Promise<void> {
		return this.tail;
	}
}

/** 进入复盘的上下文 */
interface RetroContext {
	project: ProjectConfig;
	iid: number;
	what: string;
}

/**
 * 上线编排器
 */
export class Orchestrator {
	private readonly lock = new SerialQueue();
	private readonly analysisLane = new SerialQueue();
	private readonly releaseLane = new SerialQueue();
	private readonly states = new Map<string, PanelState>();
	private readonly seenEvents: string[] = [];
	private readonly pendingAnalysis = new Set<string>();
	private readonly pendingRelease = new Set<string>();
	private readonly timings: Timings;
	private readonly now: () => Date;
	private readonly sleep: (ms: number) => Promise<void>;

	/**
	 * @param deps 编排依赖
	 */
	constructor(private readonly deps: OrchestratorDeps) {
		this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
		this.now = deps.now ?? (() => new Date());
		this.sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
	}

	/**
	 * 当前排队情况(健康检查展示用)
	 *
	 * @returns 各处理线的任务数
	 */
	status(): { analysis: number; release: number } {
		return { analysis: this.analysisLane.size, release: this.releaseLane.size };
	}

	/**
	 * 等待所有处理线空闲
	 *
	 * 任务之间会互相入队(分析后写状态、上线后复盘),所以循环到三条线都为空为止。
	 */
	async idle(): Promise<void> {
		const lanes = [this.lock, this.analysisLane, this.releaseLane];
		while (lanes.some((lane) => lane.size > 0)) {
			await Promise.all(lanes.map((lane) => lane.drained()));
		}
	}

	/**
	 * 接收 MR Webhook 事件
	 *
	 * 只做过滤和去重后入队,调用方先应答 HTTP 再交给这里。
	 *
	 * @param payload 请求体
	 * @param uuid X-Gitlab-Event-UUID
	 * @returns 处理完成的 Promise(测试用;服务里不等待)
	 */
	onMergeRequestEvent(payload: unknown, uuid: string): Promise<void> {
		const event = parseMergeRequestEvent(payload);
		if (!event) return Promise.resolve();
		const config = this.deps.config();
		const project = this.projectOf(config, event.project, event.targetBranch);
		if (!project || event.actorId === config.gitlab.botUserId) return Promise.resolve();
		if (uuid) {
			if (this.seenEvents.includes(uuid)) return Promise.resolve();
			this.seenEvents.push(uuid);
			if (this.seenEvents.length > 1000) this.seenEvents.shift();
		}
		return this.lock.push(() => this.handleEvent(project, event, uuid));
	}

	/**
	 * 对账:补分析遗漏的 MR,恢复进行中的上线
	 *
	 * 服务启动和定时调用。停机期间的面板勾选不会补发事件,需要重新勾选。
	 */
	async reconcile(): Promise<void> {
		const config = this.deps.config();
		const releases: Array<{ project: ProjectConfig; iid: number; approvedAt: string }> = [];
		for (const project of config.projects) {
			try {
				const open = await this.deps.gitlab.listMergeRequests(project.path, {
					state: "opened",
					targetBranch: project.targetBranch,
				});
				const merged = await this.deps.gitlab.listMergeRequests(project.path, {
					state: "merged",
					targetBranch: project.targetBranch,
					labels: config.labels.in_progress,
				});
				for (const mr of [...open, ...merged]) {
					const state = this.latestState(project.path, mr);
					if (!state) {
						if (mr.state === "opened") this.enqueueAnalysis(project, mr.iid);
						continue;
					}
					if (this.isActiveRelease(state)) {
						releases.push({ project, iid: mr.iid, approvedAt: state.approved?.at ?? "" });
					}
				}
			} catch (error) {
				console.error(`[release-agent] 对账 ${project.path} 失败:`, error instanceof Error ? error.message : error);
			}
		}
		// MR 列表按更新时间排序;恢复时按批准时间入队,保证"先上/后上"顺序不因重启改变(R14)
		releases.sort((a, b) => a.approvedAt.localeCompare(b.approvedAt));
		for (const release of releases) this.enqueueRelease(release.project, release.iid);
	}

	/**
	 * 在配置的仓库里补齐上线状态标签
	 */
	async ensureLabels(): Promise<void> {
		const config = this.deps.config();
		for (const project of config.projects) {
			for (const [key, name] of Object.entries(config.labels) as Array<[LabelKey, string]>) {
				await this.deps.gitlab.ensureLabel(project.path, name, LABEL_COLORS[key]);
			}
		}
	}

	// ---------- 交互事件 ----------

	private async handleEvent(project: ProjectConfig, event: MergeRequestEvent, uuid: string): Promise<void> {
		const config = this.deps.config();
		const mr = await this.deps.gitlab.getMergeRequest(project.path, event.iid);
		if (mr.state !== "opened" && !event.changedDescription) return;
		const key = this.keyOf(project.path, mr.iid);
		// 以本服务最近写入的状态为准;重启后缓存为空,用改动前那一版的有效标记,防止组员改标记
		const state =
			this.states.get(key) ??
			(event.previousDescription ? readState(event.previousDescription, this.deps.stateKey) : undefined) ??
			readState(mr.description, this.deps.stateKey);
		if (!state) {
			if (mr.state === "opened") this.enqueueAnalysis(project, mr.iid);
			return;
		}
		this.states.set(key, state);
		const current = readState(event.changedDescription ?? mr.description, this.deps.stateKey);
		const decision = decide(
			state,
			{
				uuid,
				actorId: event.actorId,
				authorId: mr.authorId,
				newCommits: event.newCommits,
				changedDescription: event.changedDescription,
				stateIntact: current?.sequence === state.sequence,
				headSha: mr.sha,
				now: this.now().toISOString(),
			},
			{ approvers: config.approvers, executeEnabled: config.features.execute },
		);
		if (decision.kind === "ignore") return;
		if (decision.kind === "analyze") {
			if (decision.result)
				await this.persist(project, mr, { ...state, sequence: state.sequence + 1, result: decision.result });
			this.enqueueAnalysis(project, mr.iid);
			return;
		}
		await this.persist(project, mr, decision.state, decision.notify);
		if (decision.enqueueRelease) this.enqueueRelease(project, mr.iid);
		if (decision.notify === "rejected") {
			this.enqueueRetro({ project, iid: mr.iid, what: "审批人驳回了上线,驳回理由见 MR 评论" });
		}
	}

	// ---------- 分析 ----------

	private enqueueAnalysis(project: ProjectConfig, iid: number): void {
		const key = this.keyOf(project.path, iid);
		if (this.pendingAnalysis.has(key)) return;
		this.pendingAnalysis.add(key);
		void this.analysisLane.push(async () => {
			this.pendingAnalysis.delete(key);
			await this.analyze(project, iid);
		});
	}

	private async analyze(project: ProjectConfig, iid: number): Promise<void> {
		const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
		if (mr.state !== "opened" || mr.targetBranch !== project.targetBranch) return;
		// 草稿还没准备好上线,不写面板;转为正式 MR 后由定时对账补做分析
		if (mr.draft) return;
		const ref = this.repoRef(project);
		await prepareRepo(this.deps.sandbox, ref, iid);

		const checks: CheckItem[] = [];
		const testMerges = await findTestMerges(this.deps.sandbox, ref, mr.sha);
		checks.push(
			testMerges.length > 0
				? { level: "block", text: `源分支合入过 ${project.testBranch} 分支:${testMerges.join(";")}` }
				: { level: "ok", text: `未合入 ${project.testBranch} 分支` },
		);
		checks.push(...mergeabilityChecks(mr));

		const allJobs = await this.availableJobs(project);
		const paths = await this.changedPaths(ref, iid);
		let report: AnalysisReport | undefined;
		await this.runAgentStage("analyze", project, mr, { all: allJobs, selected: [] }, paths, [], {
			reportAnalysis: async (value) => {
				report = value;
				return "已记录分析结果";
			},
		});

		const reasons: Record<string, string> = {};
		const selected: string[] = [];
		for (const job of report?.jobs ?? []) {
			if (!allJobs.includes(job.name)) continue;
			reasons[job.name] = job.reason;
			if (job.recommended) selected.push(job.name);
		}
		checks.push(...(report?.checks ?? []));
		const blocked = checks.some((check) => check.level === "block");
		const now = this.now().toISOString();

		await this.lock.push(async () => {
			const fresh = await this.deps.gitlab.getMergeRequest(project.path, iid);
			// 分析期间又推了新提交:丢弃本次结果,新提交事件已经排了新的分析
			if (fresh.sha !== mr.sha || fresh.state !== "opened") return;
			const previous = this.latestState(project.path, fresh);
			if (
				previous &&
				previous.analyzedSha === mr.sha &&
				previous.status !== "pending_confirm" &&
				previous.status !== "blocked"
			) {
				return;
			}
			const state: PanelState = {
				v: 1,
				status: blocked ? "blocked" : "pending_confirm",
				analyzedSha: mr.sha,
				jobs: { all: allJobs, selected },
				analysis: {
					summary: report?.summary ?? "agent 未给出分析,请作者和审批人人工判断要上的 job。",
					reasons,
					checks,
					risks: report?.risks ?? [],
					postActions: report?.postActions ?? [],
				},
				notified: [],
				result: resultLine(
					now,
					blocked ? "⛔" : "🔍",
					blocked ? "上线前检查未通过,修复后推新提交会重新分析" : "已完成分析,请作者确认",
				),
				sequence: (previous?.sequence ?? 0) + 1,
			};
			await this.persist(project, fresh, state, blocked ? "blocked" : undefined);
		});
	}

	// ---------- 上线 ----------

	private enqueueRelease(project: ProjectConfig, iid: number): void {
		const key = this.keyOf(project.path, iid);
		if (this.pendingRelease.has(key)) return;
		this.pendingRelease.add(key);
		void this.releaseLane.push(async () => {
			this.pendingRelease.delete(key);
			if (!this.deps.config().features.execute) return;
			await this.runRelease(project, iid);
		});
	}

	private async runRelease(project: ProjectConfig, iid: number): Promise<void> {
		for (let step = 0; step < 20; step++) {
			const { mr, state } = await this.load(project, iid);
			if (!state) return;
			switch (state.status) {
				case "queued":
					await this.stepMerge(project, mr, state);
					break;
				case "merging":
					await this.recoverMerge(project, mr);
					break;
				case "deploying":
					await this.stepDeploy(project, mr, state);
					break;
				case "observing":
					await this.stepObserve(project, mr, state);
					break;
				case "deferred": {
					const due = state.deferUntil ? Date.parse(state.deferUntil) : 0;
					const wait = due - this.now().getTime();
					if (wait > 0) {
						// 到点再排队,不占着上线线
						setTimeout(() => this.enqueueRelease(project, iid), wait).unref?.();
						return;
					}
					await this.update(project, iid, (current) => ({
						...current,
						status: current.mergeCommitSha ? "deploying" : "queued",
						deferUntil: undefined,
					}));
					break;
				}
				default:
					return;
			}
		}
	}

	private async stepMerge(project: ProjectConfig, mr: MergeRequest, state: PanelState): Promise<void> {
		const now = this.now().toISOString();
		if (mr.state === "merged" && mr.mergeCommitSha) {
			// 审批人已手工合并:直接进入上线
			await this.update(project, mr.iid, (current) => ({
				...current,
				status: "deploying",
				mergeCommitSha: mr.mergeCommitSha,
				result: resultLine(now, "🔀", "MR 已被手工合并,继续上线"),
			}));
			return;
		}
		if (mr.state !== "opened" || !state.approved) {
			await this.fail(project, mr, "MR 不是打开状态或缺少批准记录,停止上线");
			return;
		}
		if (mr.sha !== state.approved.sha) {
			await this.resetToConfirm(project, mr.iid, "批准后有新提交,请作者重新确认");
			return;
		}
		const ref = this.repoRef(project);
		await prepareRepo(this.deps.sandbox, ref, mr.iid);
		const testMerges = await findTestMerges(this.deps.sandbox, ref, mr.sha);
		const hardBlock = [
			...(testMerges.length > 0 ? [`源分支合入过 ${project.testBranch} 分支:${testMerges.join(";")}`] : []),
			...mergeabilityChecks(mr)
				.filter((check) => check.level === "block")
				.map((check) => check.text),
		];
		if (hardBlock.length > 0) {
			await this.block(project, mr, hardBlock.join(";"));
			return;
		}

		let outcome = false;
		await this.runAgentStage("pre-merge", project, mr, state.jobs, await this.changedPaths(ref, mr.iid), [], {
			merge: async () => {
				const message = await this.guardedMerge(project, mr.iid);
				outcome = true;
				return message;
			},
			defer: async (minutes, reason) => {
				outcome = true;
				return this.defer(project, mr.iid, minutes, reason);
			},
			block: async (reason) => {
				outcome = true;
				await this.block(project, mr, reason);
				return "已拦截";
			},
		});
		if (!outcome && (await this.load(project, mr.iid)).state?.status === "queued") {
			await this.fail(project, mr, "agent 未给出合并结论,请审批人人工处理");
		}
	}

	/**
	 * 受守卫的合并
	 *
	 * 不变量:状态为已批准、有审批人的批准记录、MR 打开且 HEAD 等于批准时的 SHA;
	 * 合并请求带上该 SHA,由 GitLab 再校验一次。
	 */
	private async guardedMerge(project: ProjectConfig, iid: number): Promise<string> {
		const config = this.deps.config();
		const { mr, state } = await this.load(project, iid);
		if (!state || state.status !== "queued" || !state.approved) throw new Error("当前状态不允许合并");
		if (!config.approvers.includes(state.approved.userId)) throw new Error("批准人不在审批人名单里,拒绝合并");
		if (mr.state !== "opened") throw new Error(`MR 当前状态为 ${mr.state},不能合并`);
		if (mr.sha !== state.approved.sha) {
			await this.resetToConfirm(project, iid, "批准后有新提交,请作者重新确认");
			throw new Error("源分支 HEAD 与批准时不一致,已退回待确认");
		}
		const sha = state.approved.sha;
		await this.update(project, iid, (current) => ({ ...current, status: "merging" }));
		let mergeCommitSha: string;
		try {
			mergeCommitSha = await this.deps.gitlab.mergeMergeRequest(project.path, iid, sha);
		} catch (error) {
			if (error instanceof GitlabHttpError && error.status === 409) {
				await this.resetToConfirm(project, iid, "批准后有新提交,请作者重新确认");
				throw new Error("GitLab 拒绝合并:源分支 HEAD 已变化,已退回待确认");
			}
			// 网络异常时合并结果未知,回读确认,不重试
			const after = await this.deps.gitlab.getMergeRequest(project.path, iid);
			if (after.state === "merged" && after.mergeCommitSha) {
				mergeCommitSha = after.mergeCommitSha;
			} else {
				const reason = error instanceof Error ? error.message : String(error);
				await this.block(project, after, `GitLab 拒绝合并:${reason}`);
				throw new Error(`合并失败:${reason}`);
			}
		}
		await this.update(project, iid, (current) => ({
			...current,
			status: "deploying",
			mergeCommitSha,
			result: resultLine(this.now().toISOString(), "🔀", `已合并,合并提交 ${mergeCommitSha.slice(0, 8)}`),
		}));
		return `已合并,合并提交 ${mergeCommitSha}`;
	}

	private async recoverMerge(project: ProjectConfig, mr: MergeRequest): Promise<void> {
		// 合并请求发出后进程中断:以 MR 实际状态为准
		if (mr.state === "merged" && mr.mergeCommitSha) {
			await this.update(project, mr.iid, (current) => ({
				...current,
				status: "deploying",
				mergeCommitSha: mr.mergeCommitSha,
			}));
		} else {
			await this.update(project, mr.iid, (current) => ({ ...current, status: "queued" }));
		}
	}

	private async stepDeploy(project: ProjectConfig, mr: MergeRequest, state: PanelState): Promise<void> {
		const ref = this.repoRef(project);
		const mergeCommitSha = state.mergeCommitSha as string;
		if (!state.jobs.selected.some((job) => state.played?.[job] !== undefined)) {
			await prepareRepo(this.deps.sandbox, ref);
			const first = state.jobs.selected[0];
			const ready = first ? await this.waitForPackage(project, mergeCommitSha, [first]) : "没有已批准的 job";
			if (ready !== true) {
				await this.fail(project, mr, ready);
				return;
			}
			await this.runAgentStage(
				"pre-deploy",
				project,
				mr,
				state.jobs,
				await this.changedPaths(ref, mr.iid, mergeCommitSha),
				[`合并提交:${mergeCommitSha}`],
				{
					playJobs: () => this.guardedPlay(project, mr.iid),
					defer: (minutes, reason) => this.defer(project, mr.iid, minutes, reason),
					fail: async (reason) => {
						await this.fail(project, mr, reason);
						return "已终止";
					},
				},
			);
			const after = await this.load(project, mr.iid);
			// 推迟或终止时状态已离开 deploying,由上线循环处理
			if (after.state?.status !== "deploying") return;
			if (!after.state.jobs.selected.some((job) => after.state?.played?.[job] !== undefined)) {
				await this.fail(project, mr, "agent 未给出上线结论,MR 已合并,请审批人人工点 job");
				return;
			}
			state = after.state;
		}

		// 逐个上线:最近点的 job 校验通过后才点下一个;任一失败即停止,后续 job 不再点击(AC7)
		for (;;) {
			const played = state.jobs.selected.filter((job) => state.played?.[job] !== undefined);
			const last = played.at(-1) as string;
			const result = await this.waitForDeploy(project, state.pipelineId, [last]);
			if (result.kind !== "done") {
				const facts =
					result.kind === "failed"
						? [`部署失败的 job:${result.jobs.map((job) => `${job.name}(id ${job.id})`).join("、")}`]
						: [`部署超时:${last} 的 verify job 在时限内没有完成`];
				const skipped = state.jobs.selected.filter((job) => !played.includes(job));
				if (skipped.length > 0) facts.push(`未点击的 job:${skipped.join("、")}`);
				await this.diagnoseAndFail(project, mr, state, facts);
				return;
			}
			const next = state.jobs.selected.find((job) => !played.includes(job));
			if (!next) break;
			const ready = await this.waitForPackage(project, mergeCommitSha, [next]);
			if (ready !== true) {
				await this.fail(project, mr, ready);
				return;
			}
			try {
				await this.guardedPlay(project, mr.iid);
			} catch (error) {
				await this.fail(project, mr, `点击 ${next} 失败:${error instanceof Error ? error.message : String(error)}`);
				return;
			}
			const after = (await this.load(project, mr.iid)).state;
			if (after?.status !== "deploying") return;
			state = after;
		}
		await this.update(project, mr.iid, (current) => ({
			...current,
			status: "observing",
			observeSince: this.now().toISOString(),
			result: resultLine(this.now().toISOString(), "👀", "部署校验全部通过,观察中"),
		}));
	}

	/**
	 * 受守卫的点 job:每次只点下一个
	 *
	 * 不变量:已合并;只在最新一条且包含本次合并的 prod 流水线里点;只点批准时锁定的 job,按批准列表顺序逐个点;
	 * 上一个 job 的 verify 通过前不点下一个;只点 manual 状态的 job,点完立即记账,恢复后不会重复点。
	 */
	private async guardedPlay(project: ProjectConfig, iid: number): Promise<string> {
		const { state } = await this.load(project, iid);
		if (!state || state.status !== "deploying" || !state.mergeCommitSha) throw new Error("当前状态不允许点 job");
		const selected = state.jobs.selected;
		const next = selected.find((name) => state.played?.[name] === undefined);
		if (!next) return "已批准的 job 都已点过";
		const previous = selected.filter((name) => state.played?.[name] !== undefined).at(-1);
		if (previous) {
			const verify =
				state.pipelineId === undefined
					? { kind: "waiting" as const }
					: deployState(await this.childJobs(project, state.pipelineId), [previous]);
			if (verify.kind !== "done") throw new Error(`上一个 job ${previous} 的部署校验尚未通过,不能点下一个`);
		}
		const pipeline = await this.latestPipelineContaining(project, state.mergeCommitSha);
		if (!pipeline) throw new Error("最新 prod 流水线还没包含本次合并,请调用 release_defer 稍后重试");
		const jobs = await this.childJobs(project, pipeline.id);
		const ready = packageState(jobs, [next]);
		if (ready.kind === "waiting") throw new Error("最新流水线尚未打包完成,请调用 release_defer 稍后重试");
		if (ready.kind === "failed") throw new Error(`流水线不可用:${ready.reason}`);
		const job = jobs.find((item) => item.name === next) as Job;
		if (job.status === "manual") await this.deps.gitlab.playJob(project.path, job.id);
		const position = `${selected.indexOf(next) + 1}/${selected.length}`;
		await this.update(project, iid, (current) => ({
			...current,
			pipelineId: pipeline.id,
			played: { ...current.played, [next]: job.id },
			result: resultLine(this.now().toISOString(), "🚀", `已点击 ${next}(${position}),等待部署校验`),
		}));
		return `已点击 ${next}(流水线 ${pipeline.id},${position});后续 job 会在它部署校验通过后由服务依次点击`;
	}

	private async stepObserve(project: ProjectConfig, mr: MergeRequest, state: PanelState): Promise<void> {
		const config = this.deps.config();
		const since = state.observeSince ? Date.parse(state.observeSince) : this.now().getTime();
		const remaining = since + config.observeMinutes * 60_000 - this.now().getTime();
		if (remaining > 0) await this.sleep(remaining);

		let report: ResultReport | undefined;
		await this.runAgentStage(
			"observe",
			project,
			mr,
			state.jobs,
			[],
			[
				`部署已通过 verify,已点 job:${state.jobs.selected.join("、")}`,
				`观察窗口:${state.observeSince ?? "未知"} 起 ${config.observeMinutes} 分钟`,
			],
			{
				reportResult: async (value) => {
					report = value;
					return "已记录上线结果";
				},
			},
		);
		if (report && !report.ok) {
			await this.fail(project, mr, report.diagnosis ? `${report.summary}:${report.diagnosis}` : report.summary);
			return;
		}
		await this.finishDone(project, mr, report?.summary ?? "部署校验通过,agent 未完成线上观察,请提单人自行验证");
	}

	private async finishDone(project: ProjectConfig, mr: MergeRequest, summary: string): Promise<void> {
		const config = this.deps.config();
		const state = await this.update(
			project,
			mr.iid,
			(current) => ({
				...current,
				status: "done",
				result: resultLine(this.now().toISOString(), "✅", `已上线:${summary}`),
			}),
			"done",
			[summary],
		);
		if (config.workorders && state) {
			const { rest } = extractPanel(mr.description);
			for (const iid of extractWorkorderIids(rest, config.workorders.project)) {
				try {
					await this.deps.gitlab.addIssueLabels(config.workorders.project, iid, [config.workorders.deployedLabel]);
				} catch (error) {
					console.warn(`[release-agent] 工单 #${iid} 打标失败:`, error instanceof Error ? error.message : error);
				}
			}
		}
	}

	private async diagnoseAndFail(
		project: ProjectConfig,
		mr: MergeRequest,
		state: PanelState,
		facts: string[],
	): Promise<void> {
		let report: ResultReport | undefined;
		await this.runAgentStage("observe", project, mr, state.jobs, [], facts, {
			reportResult: async (value) => {
				report = value;
				return "已记录上线结果";
			},
		});
		const diagnosis = report?.diagnosis ?? report?.summary ?? "agent 未给出诊断";
		await this.fail(project, mr, `${facts.join(";")}。诊断:${diagnosis}`);
	}

	/**
	 * 等最新且包含本次合并的 prod 流水线把指定 job 打包到可点状态
	 *
	 * 合并后要先等父流水线生成子流水线,期间子流水线 job 为空,按等待处理。
	 */
	private async waitForPackage(project: ProjectConfig, mergeCommitSha: string, jobs: string[]): Promise<true | string> {
		const deadline = this.now().getTime() + this.timings.packageTimeoutMs;
		while (this.now().getTime() <= deadline) {
			const pipeline = await this.latestPipelineContaining(project, mergeCommitSha);
			if (pipeline) {
				const ready = packageState(await this.childJobs(project, pipeline.id), jobs);
				if (ready.kind === "ready") return true;
				if (ready.kind === "failed") return `prod 流水线不可用:${ready.reason}`;
			}
			await this.sleep(this.timings.pollMs);
		}
		return "等待 prod 流水线打包超时";
	}

	private async waitForDeploy(
		project: ProjectConfig,
		pipelineId: number | undefined,
		jobs: string[],
	): Promise<{ kind: "done" } | { kind: "failed"; jobs: Job[] } | { kind: "timeout" }> {
		if (pipelineId === undefined) return { kind: "failed", jobs: [] };
		const deadline = this.now().getTime() + this.timings.deployTimeoutMs;
		while (this.now().getTime() <= deadline) {
			const childJobs = await this.childJobs(project, pipelineId);
			const result = deployState(childJobs, jobs);
			if (result.kind === "done") return { kind: "done" };
			if (result.kind === "failed") {
				return { kind: "failed", jobs: childJobs.filter((job) => result.jobs.includes(job.name)) };
			}
			await this.sleep(this.timings.pollMs);
		}
		return { kind: "timeout" };
	}

	// ---------- 状态变更 ----------

	private async resetToConfirm(project: ProjectConfig, iid: number, reason: string): Promise<void> {
		await this.update(project, iid, (current) => ({
			...current,
			status: "pending_confirm",
			confirmed: undefined,
			approved: undefined,
			result: resultLine(this.now().toISOString(), "⚠️", reason),
		}));
	}

	private async defer(project: ProjectConfig, iid: number, minutes: number, reason: string): Promise<string> {
		const clamped = Math.min(240, Math.max(1, Math.round(minutes)));
		const until = new Date(this.now().getTime() + clamped * 60_000).toISOString();
		await this.update(project, iid, (current) => ({
			...current,
			status: "deferred",
			deferUntil: until,
			result: resultLine(this.now().toISOString(), "⏸️", `推迟 ${clamped} 分钟:${reason}`),
		}));
		return `已推迟到 ${until}`;
	}

	private async block(project: ProjectConfig, mr: MergeRequest, reason: string): Promise<void> {
		await this.update(
			project,
			mr.iid,
			(current) => ({ ...current, status: "blocked", result: resultLine(this.now().toISOString(), "⛔", reason) }),
			"blocked",
			[reason],
		);
		this.enqueueRetro({ project, iid: mr.iid, what: `上线被拦截:${reason}` });
	}

	private async fail(project: ProjectConfig, mr: MergeRequest, reason: string): Promise<void> {
		await this.update(
			project,
			mr.iid,
			(current) => ({ ...current, status: "failed", result: resultLine(this.now().toISOString(), "❌", reason) }),
			"failed",
			[reason],
		);
		this.enqueueRetro({ project, iid: mr.iid, what: `上线失败:${reason}` });
	}

	/**
	 * 在状态锁内读改写一单的状态
	 *
	 * @returns 写入后的状态;找不到有效状态时返回 undefined
	 */
	private update(
		project: ProjectConfig,
		iid: number,
		mutate: (state: PanelState) => PanelState,
		notify?: NotifyKey,
		detail: string[] = [],
	): Promise<PanelState | undefined> {
		return this.lock.push(async () => {
			const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
			const state = this.latestState(project.path, mr);
			if (!state) return undefined;
			const next = { ...mutate(state), sequence: state.sequence + 1 };
			return this.persist(project, mr, next, notify, detail);
		});
	}

	/**
	 * 写回面板、标签,并按需发通知
	 *
	 * 先发通知再写状态:崩溃窗口内最多重复一条消息,但不会漏发。
	 * 只读试运行期间组员仍按原流程上线,只写面板和标签,不在群里发通知,避免误导。
	 */
	private async persist(
		project: ProjectConfig,
		mr: MergeRequest,
		state: PanelState,
		notify?: NotifyKey,
		detail: string[] = [],
	): Promise<PanelState> {
		const config = this.deps.config();
		let next = state;
		if (notify && config.features.execute && !state.notified.includes(notify)) {
			try {
				await this.deps.notifier.send(this.message(notify, project, mr, state, detail));
				next = { ...next, notified: [...next.notified, notify] };
			} catch (error) {
				console.warn("[release-agent] 群通知发送失败:", error instanceof Error ? error.message : error);
				next = { ...next, result: `${next.result}(群通知发送失败,请直接查看 MR)` };
			}
		}
		const panel = renderPanel(
			next,
			{ authorName: mr.authorName, executeEnabled: config.features.execute },
			this.deps.stateKey,
		);
		const label = config.labels[labelKeyOf(next.status)];
		// 发通知有网络往返,写回前重读描述,只替换面板部分,避免覆盖作者在这段时间里的编辑
		const latest = await this.deps.gitlab.getMergeRequest(project.path, mr.iid);
		await this.deps.gitlab.updateMergeRequest(project.path, mr.iid, {
			description: replacePanel(latest.description, panel),
			addLabels: [label],
			removeLabels: Object.values(config.labels).filter((name) => name !== label && latest.labels.includes(name)),
		});
		this.states.set(this.keyOf(project.path, mr.iid), next);
		return next;
	}

	private message(kind: NotifyKey, project: ProjectConfig, mr: MergeRequest, state: PanelState, detail: string[]) {
		const config = this.deps.config();
		const dingtalk = (id: number) => config.members[String(id)]?.dingtalkUserId;
		const approvers = config.approvers.map(dingtalk).filter((id): id is string => !!id);
		const author = dingtalk(mr.authorId);
		const context = { project: project.path, iid: mr.iid, title: mr.title, webUrl: mr.webUrl, authorName: mr.authorName };
		const lines = [`job:${state.jobs.selected.join("、") || "未选择"}`, ...detail];
		switch (kind) {
			case "approval":
				return buildMessage(
					"approval",
					context,
					[
						...lines,
						...state.analysis.checks.filter((check) => check.level !== "ok").map((check) => `检查:${check.text}`),
						...state.analysis.risks.map((risk) => `风险:${risk}`),
					],
					approvers,
				);
			case "done":
				return buildMessage(
					"done",
					context,
					[...lines, ...state.analysis.postActions.map((action) => `发布后动作:${action}`)],
					[...(author ? [author] : []), ...approvers],
				);
			case "failed":
				return buildMessage("failed", context, lines, approvers);
			default:
				return buildMessage(kind, context, lines, author ? [author] : []);
		}
	}

	// ---------- 复盘 ----------

	private enqueueRetro(context: RetroContext): void {
		void this.analysisLane.push(async () => {
			const mr = await this.deps.gitlab.getMergeRequest(context.project.path, context.iid);
			const state = this.latestState(context.project.path, mr);
			await this.runAgentStage(
				"retro",
				context.project,
				mr,
				state?.jobs ?? { all: [], selected: [] },
				[],
				[context.what],
				{
					updateSpec: async (input) => {
						const commit = await this.deps.specs.commitSpec(input);
						const config = this.deps.config();
						const approvers = config.approvers
							.map((id) => config.members[String(id)]?.dingtalkUserId)
							.filter((id): id is string => !!id);
						await this.deps.notifier
							.send(
								buildMessage(
									"spec",
									{ project: context.project.path, iid: mr.iid, title: mr.title, webUrl: mr.webUrl, authorName: mr.authorName },
									[`${input.path}:${input.reason}`, `提交 ${commit.slice(0, 8)}`],
									approvers,
								),
							)
							.catch((error: unknown) =>
								console.warn("[release-agent] spec 通知发送失败:", error instanceof Error ? error.message : error),
							);
						return `已提交 ${commit}`;
					},
				},
			);
		});
	}

	// ---------- 工具方法 ----------

	private async runAgentStage(
		stage: Stage,
		project: ProjectConfig,
		mr: MergeRequest,
		jobs: { all: string[]; selected: string[] },
		paths: string[],
		facts: string[],
		handlers: StageHandlers,
	): Promise<void> {
		const config = this.deps.config();
		let index = "";
		let specs: Spec[] = [];
		try {
			await this.deps.specs.sync();
			const loaded = await this.deps.specs.load();
			index = loaded.index;
			specs = routeSpecs(loaded.specs, {
				stage,
				project: project.path,
				paths,
				jobs: jobs.selected.length > 0 ? jobs.selected : jobs.all,
				text: `${mr.title}\n${mr.description}`,
			});
		} catch (error) {
			// spec 仓库不可用不阻断上线,agent 按通用判断处理
			console.warn("[release-agent] 读取 spec 失败:", error instanceof Error ? error.message : error);
		}
		const prompt = buildStagePrompt({
			stage,
			project: project.path,
			mr: {
				iid: mr.iid,
				title: mr.title,
				authorName: mr.authorName,
				webUrl: mr.webUrl,
				description: extractPanel(mr.description).rest,
			},
			repoDir: repoDir(this.repoRef(project)),
			targetBranch: project.targetBranch,
			testBranch: project.testBranch,
			jobs,
			facts,
			specIndex: index,
			specs,
			observeMinutes: config.observeMinutes,
		});
		try {
			await this.deps.runStage({ prompt, tools: createReleaseTools(handlers), timeoutMs: this.timings.stageTimeoutMs });
		} catch (error) {
			// 会话异常按"agent 未给出结论"处理,由调用方决定后续状态
			console.error(`[release-agent] ${stage} 阶段会话失败:`, error instanceof Error ? error.message : error);
		}
	}

	private async availableJobs(project: ProjectConfig): Promise<string[]> {
		const [pipeline] = await this.deps.gitlab.listPipelines(project.path, project.targetBranch);
		if (!pipeline) return [];
		return deployJobNames(await this.childJobs(project, pipeline.id), project.deployJobPattern);
	}

	private async childJobs(project: ProjectConfig, pipelineId: number): Promise<Job[]> {
		const child = await this.deps.gitlab.getDownstreamPipelineId(project.path, pipelineId);
		return child === undefined ? [] : this.deps.gitlab.listPipelineJobs(project.path, child);
	}

	/**
	 * 最新一条 prod 流水线,且必须包含本次合并
	 *
	 * 只看最新一条:prod 只会前进,最新流水线一定包含此前所有合并;
	 * 在旧流水线点 job 会把后合并的改动覆盖回去。
	 */
	private async latestPipelineContaining(project: ProjectConfig, mergeCommitSha: string) {
		const [latest] = await this.deps.gitlab.listPipelines(project.path, project.targetBranch);
		if (!latest) return undefined;
		const ref = this.repoRef(project);
		if (latest.sha !== mergeCommitSha) {
			await prepareRepo(this.deps.sandbox, ref);
			if (!(await isAncestor(this.deps.sandbox, ref, mergeCommitSha, latest.sha))) return undefined;
		}
		return latest;
	}

	private async changedPaths(ref: RepoRef, iid: number, mergeCommitSha?: string): Promise<string[]> {
		const dir = shellQuote(repoDir(ref));
		const range = mergeCommitSha
			? `${shellQuote(`${mergeCommitSha}^1`)} ${shellQuote(mergeCommitSha)}`
			: shellQuote(`origin/${ref.targetBranch}...${mrRef(iid)}`);
		const result = await this.deps.sandbox.exec(`git -C ${dir} diff --name-only ${range}`, ref.workspace);
		if (result.exitCode !== 0) return [];
		return result.output.split("\n").filter(Boolean);
	}

	private async load(project: ProjectConfig, iid: number): Promise<{ mr: MergeRequest; state: PanelState | undefined }> {
		const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
		return { mr, state: this.latestState(project.path, mr) };
	}

	/**
	 * 一单的最新有效状态:缓存与描述中签名有效的标记取 sequence 较大者
	 */
	private latestState(projectPath: string, mr: MergeRequest): PanelState | undefined {
		const cached = this.states.get(this.keyOf(projectPath, mr.iid));
		const stored = readState(mr.description, this.deps.stateKey);
		if (!cached) return stored;
		if (!stored) return cached;
		return stored.sequence > cached.sequence ? stored : cached;
	}

	private isActiveRelease(state: PanelState): boolean {
		return ["queued", "merging", "deploying", "observing", "deferred"].includes(state.status) && !!state.approved;
	}

	private projectOf(config: ReleaseConfig, path: string, targetBranch: string): ProjectConfig | undefined {
		return config.projects.find((project) => project.path === path && project.targetBranch === targetBranch);
	}

	private repoRef(project: ProjectConfig): RepoRef {
		return {
			workspace: this.deps.workspaceDir,
			gitlabUrl: this.deps.config().gitlab.url,
			project: project.path,
			targetBranch: project.targetBranch,
			testBranch: project.testBranch,
		};
	}

	private keyOf(project: string, iid: number): string {
		return `${project}!${iid}`;
	}
}

/**
 * GitLab 可合并状态对应的检查项
 *
 * @param mr MR 快照
 * @returns 检查项
 */
export function mergeabilityChecks(mr: MergeRequest): CheckItem[] {
	const checks: CheckItem[] = [];
	if (mr.draft) checks.push({ level: "block", text: "MR 是草稿状态" });
	switch (mr.detailedMergeStatus) {
		case "mergeable":
			checks.push({ level: "ok", text: "可以合并" });
			break;
		case "conflict":
		case "need_rebase":
			checks.push({ level: "block", text: `有冲突或需要 rebase(${mr.detailedMergeStatus})` });
			break;
		case "draft_status":
			break;
		default:
			checks.push({ level: "warn", text: `GitLab 合并状态:${mr.detailedMergeStatus}` });
	}
	return checks;
}
