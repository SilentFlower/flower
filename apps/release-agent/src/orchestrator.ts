/**
 * 上线编排
 *
 * 处理线:
 * - 状态锁:所有 MR 面板的读改写都在这里串行,保证交互事件和上线流程不会互相覆盖;
 * - 分析线:跑分析和复盘这类较慢的 agent 阶段;
 * - 上线线:每个仓库一条,按批串行执行 合批 → 逐个合并 → 等打包 → 点 job → 等 verify → 观察。
 *   同一仓库在合批窗口内批准的 MR 合成一批,job 取并集只点一次;不同仓库互不等待。
 *
 * 进度只记在 MR 面板的签名状态里,批次进度写到每个成员,重启后由对账从 MR 恢复;合并前查 MR 状态、
 * 点 job 前查 job 状态并逐个记账,保证恢复后不重复合并、不重复点 job。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
	AckReader,
	DeploymentStrategy,
	PodSummary,
	RollingUpdateStrategy,
	RolloutSnapshot,
	SecretCheckQuery,
	StrategyValue,
} from "./ack.js";
import { normalizeStrategyValue } from "./ack.js";
import type { ActivityHub } from "./activity.js";
import {
	buildHumanTurnPrompt,
	buildSpecTidyPrompt,
	buildStagePrompt,
	type HumanActorRole,
	type HumanChannel,
} from "./agent/prompts.js";
import type { ReleaseRuntime, StageRunner, StageRunResult } from "./agent/session.js";
import {
	type AnalysisReport,
	createReleaseTools,
	type DepInput,
	type ResultReport,
	type StageHandlers,
} from "./agent/tools.js";
import {
	deployJobNames,
	deployState,
	findTestMerges,
	intersectCommits,
	isAncestor,
	isTransientPackageError,
	isUnmergedAncestor,
	latestJobsByName,
	listUniqueCommits,
	mrRef,
	packageState,
	prepareRepo,
	type RepoRef,
	repoDir,
	shellQuote,
	verifyJobName,
} from "./checks.js";
import {
	LABEL_COLORS,
	type LabelKey,
	type ProjectConfig,
	type ReleaseConfig,
	type RolloutRecoveryConfig,
} from "./config.js";
import type { BotMessage, CardAction, CardActionResult, CardApi } from "./dingtalk-app.js";
import {
	extractCommandMention,
	type MergeRequestEvent,
	parseMergeRequestEvent,
	parseMrReference,
	parseNoteEvent,
} from "./events.js";
import { GitlabHttpError, type Job, type MergeRequest, type ReleaseGitlab } from "./gitlab.js";
import { buildBatchMessage, buildMessage, mrStatusUrl, type Notifier } from "./notify.js";
import {
	type CheckItem,
	type DepMilestone,
	type DepSpec,
	depKey,
	depMilestoneLabel,
	extractPanel,
	formatDepShort,
	labelKeyOf,
	type PanelState,
	type ReleaseStatus,
	type RolloutRecord,
	type RolloutStrategyRecord,
	readState,
	renderPanel,
	replacePanel,
	setTick,
	shortTime,
	type WaitCondition,
	type WaivedBlockRecord,
} from "./panel.js";
import type { FileReleaseArchive } from "./release-archive.js";
import type { Sandbox } from "./sandbox/client.js";
import { type FileSessionStore, sessionIdOf } from "./session-store.js";
import {
	extractMechanicalTidyTargets,
	findSpecs,
	formatSpecFindMarkdown,
	formatSpecLintReport,
	type RoutedSpec,
	routeSpecMatches,
	type Spec,
	type SpecArchiveResult,
	type SpecCatalog,
	type SpecCommitResult,
	type SpecFileContent,
	type SpecLintContext,
	type SpecLintReport,
	type SpecReadResult,
	type Stage,
	summarizeSpecHealthBanner,
} from "./specs.js";
import { decide, type NotifyKey, resultLine } from "./transition.js";
import { extractWorkorderIids } from "./workorders.js";

/** spec 仓库能力(与 SpecRepo 统一契约,便于测试替换且消除生产层重复兜底分支) */
export interface SpecSource {
	sync(): Promise<void>;
	load(): Promise<{ index: string; specs: Spec[] }>;
	readSpec(path: string, startLine?: number, endLine?: number): Promise<SpecReadResult | undefined>;
	lint(context?: SpecLintContext): Promise<SpecLintReport>;
	catalog(context?: SpecLintContext): Promise<SpecCatalog>;
	readFullSpec(path: string): Promise<SpecFileContent | undefined>;
	commitSpec(input: {
		path: string;
		content: string;
		reason: string;
		expectedRevision?: string | undefined;
	}): Promise<string>;
	commitSpecWithReport(
		input: {
			path: string;
			content: string;
			reason: string;
			expectedRevision?: string | undefined;
			beforePush?: (() => void) | undefined;
			rejectMechanicalWarnings?: boolean | undefined;
		},
		context?: SpecLintContext,
	): Promise<SpecCommitResult>;
	archiveSpec(input: {
		path: string;
		reason: string;
		expectedRevision?: string | undefined;
	}): Promise<SpecArchiveResult>;
}

/** 编排依赖 */
export interface OrchestratorDeps {
	config: () => ReleaseConfig;
	gitlab: ReleaseGitlab;
	sandbox: Sandbox;
	notifier: Notifier;
	/** 钉钉卡片投放;配置了企业内部应用时才有,待确认、待审批改发卡片 */
	cards?: CardApi;
	/** 生产 ACK 只读查询;配置了 ack 时各阶段 agent 都能用 */
	ack?: AckReader;
	/** 运行状态网页的实时事件;面板状态或结果行变化时推送 */
	activity?: Pick<ActivityHub, "publishPanel">;
	/** 上线单 30 天快照;网页的历史与空闲页用,上完线的 MR 不在概览里 */
	archive?: Pick<FileReleaseArchive, "save">;
	/** 会话文件只读查询;用于多 MR 合批重启后按 (project, batchId, batchIids) 精确恢复独立 batch 会话 */
	sessions?: Pick<FileSessionStore, "findBatchSession" | "read">;
	specs: SpecSource;
	runStage: StageRunner;
	/** 可选的常驻运行时控制端口(运行中 steer 插话与优雅停机) */
	runtime?: Pick<ReleaseRuntime, "steer" | "isActive" | "shutdown">;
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
	/** 阶段无副作用瞬态异常的重试退避毫秒数 */
	stageRetryDelayMs: number;
	/** 已合并失败单在值班台「需要处理」中保持可见的时间窗口(毫秒) */
	failedVisibleMs: number;
}

/** 等待条件检查命令的单次超时(秒),超过按未满足处理 */
const WAIT_COMMAND_TIMEOUT_SECONDS = 120;
/**
 * 阶段工具执行期间的依据上下文
 *
 * 拦截、失败、推迟都是 agent 调工具时由服务写面板;用异步上下文把「哪次会话的哪次调用」带到 persist,
 * 不用改各处理函数的签名,并行的分析线与上线线也不会串。
 */
const evidenceContext = new AsyncLocalStorage<{ sessionId: string; toolCallId: string }>();
/** 网页「追查原因」要定位依据的状态 */
const EVIDENCE_STATUS = new Set<ReleaseStatus>(["blocked", "failed", "deferred"]);
/** 同提交非硬拦截豁免记录仍需保留的活跃状态(进入观察/终态/驳回或换 SHA 时由 stamp 自动清空) */
const WAIVED_BLOCK_ACTIVE_STATUSES: ReadonlySet<ReleaseStatus> = new Set([
	"pending_confirm",
	"pending_approval",
	"queued",
	"merging",
	"deploying",
	"deferred",
	"blocked",
]);
/** 单张 MR 同提交最多保留的非硬拦截豁免条数,避免签名面板体积膨胀 */
const MAX_WAIVED_BLOCKS = 5;
/** 分析阶段存在拦截项时的默认结果行文案(用于识别并避免当成具体拦截理由重复记录) */
const GENERIC_ANALYZE_BLOCK_RESULT = "上线前检查未通过,修复后推新提交会重新分析,也可在面板勾「重新检查」";
/** 调用时记录依据的工具:执行期间可能把状态写成拦截、失败或推迟的都在内(分析带拦截项、合并被拒、点 job 失败) */
const EVIDENCE_TOOLS = new Set([
	"release_report_analysis",
	"release_merge",
	"release_play_jobs",
	"release_block",
	"release_fail",
	"release_report_result",
	"release_defer",
	"release_defer_until",
	"release_wait_until",
	"release_wait_mr",
]);
/** 跨仓前置依赖等待的兜底轮询间隔(分钟);正常由上游状态变更事件秒级唤醒 */
const DEP_FALLBACK_POLL_MINUTES = 10;
/** 会触发跨仓下游唤醒或异常联动告警的上游终态/关键里程碑 */
const DEP_WAKE_STATUSES: ReadonlySet<ReleaseStatus> = new Set(["observing", "done", "failed", "blocked", "rejected"]);
/** 会触发下游异常联动告警的上游异常状态 */
const DEP_ABNORMAL_STATUSES: ReadonlySet<ReleaseStatus> = new Set(["failed", "blocked", "rejected"]);
/** release_defer_until 最远能推迟到多少小时以后 */
const MAX_DEFER_HOURS = 72;
/** 单个打包 job 遇到瞬态基础设施错误时最多自动重试次数 */
const MAX_TRANSIENT_PACKAGE_RETRIES = 2;
/** 登记了滚动发布自愈的只读 deploy-verify job 在确认现网慢退出或新版已就绪时最多自动重跑次数 */
const MAX_ROLLOUT_VERIFY_RETRIES = 2;

/** 热切为只读试运行模式(features.execute=false)时由写守卫抛出,供部署循环区分只读暂停与真实点击失败 */
class ReadOnlyExecutionError extends Error {}
/** 滚动发布卡 Pending 时自动切换临时策略(maxSurge=0/maxUnavailable=1)的固定目标值 */
const TEMPORARY_ROLLOUT_STRATEGY: RollingUpdateStrategy = { maxSurge: 0, maxUnavailable: 1 };
/** 单轮 waitForDeploy 内策略切换最多尝试次数(覆盖 Workbench 瞬态失败与 WAL 后重启补齐) */
const MAX_STRATEGY_SWITCH_ATTEMPTS = 2;
/** 已合并失败单在值班台「需要处理」中的默认可见窗口(7 天) */
const DEFAULT_FAILED_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;
/** 上线终态单轮顺手清理最多处理的既有 Spec 文件数 */
const MAX_SPEC_TIDY_FILES = 3;
/** 发现仓库可上线 job 时最多顺延检查的近期目标分支流水线条数(规避最新一条尚未拉起子流水线的空窗) */
const MAX_JOB_DISCOVERY_PIPELINES = 5;

const DEFAULT_TIMINGS: Timings = {
	pollMs: 30_000,
	packageTimeoutMs: 30 * 60_000,
	deployTimeoutMs: 20 * 60_000,
	stageTimeoutMs: 15 * 60_000,
	stageRetryDelayMs: 3_000,
	failedVisibleMs: DEFAULT_FAILED_VISIBLE_MS,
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

/** 正在等部署校验、且登记了滚动发布自动处理的 job */
interface RolloutTarget {
	entry: RolloutRecoveryConfig;
	/** 新版本标记:实际点 job 的流水线提交前 8 位 */
	marker: string;
	iids: number[];
}

/** 运行状态网页上一张 MR 的概览 */
export interface ReleaseOverview {
	iid: number;
	title: string;
	author: string;
	webUrl: string;
	status: string;
	/** 已批准、未结束 */
	active: boolean;
	result: string;
	jobs: string[];
	/** 是否为仅合并不部署模式 */
	mergeOnly?: boolean | undefined;
	deferUntil?: string | undefined;
	wait?: { reason: string; deadline: string } | undefined;
	/** 已声明的跨仓前置依赖 */
	dependsOn?: DepSpec[] | undefined;
	/** 推迟期间正在等待的跨仓前置单 */
	waitDeps?: DepSpec[] | undefined;
	/** 从作者描述提取的关联工单编号(值班台跨仓关联展示用) */
	workorders?: number[] | undefined;
	/** 推迟期间的恢复条件或需处理事项 */
	recovery?: string | undefined;
	batch?: number[] | undefined;
	/** 所属合批 ID(多 MR 合批时用于值班台精确关联独立 batch 会话) */
	batchId?: string | undefined;
	/** 历史兼容:旧版自动删除旧 Pod 记录 */
	rollout?: Array<{ pod: string; pending: string; at: string }> | undefined;
	/** 滚动发布卡 Pending 临时调整与恢复策略记录 */
	rolloutStrategy?: ({ deployment: string } & RolloutStrategyRecord) | undefined;
	/** 进入当前状态的时间 */
	since?: string | undefined;
	confirmedAt?: string | undefined;
	approvedAt?: string | undefined;
	mergedAt?: string | undefined;
	observeSince?: string | undefined;
	/** 配置里的审批人姓名 */
	approvers: string[];
	analysis?: { summary: string; checks: CheckItem[]; risks: string[]; postActions: string[] } | undefined;
	/** 拦截、失败、推迟依据所在的会话与工具调用 */
	evidence?: { sessionId: string; toolCallId: string } | undefined;
	/** 绑定的主协调持久会话 ID */
	sessionId?: string | undefined;
	/** 下一步由谁做什么 */
	next: string;
}

/** 进入复盘的上下文 */
interface RetroContext {
	project: ProjectConfig;
	iid: number;
	what: string;
	/** 多 MR 合批失败复盘时的批次 ID 与成员顺序 */
	batchId?: string;
	batchIids?: number[];
	/** 是否允许该次复盘写回 spec;默认 true,自动拦截触发的复盘置 false 防未经确认固化偏差 */
	allowSpecWrite?: boolean;
}

/** 批次里的一单 */
export interface BatchMember {
	mr: MergeRequest;
	state: PanelState;
}

/** 批内多成员面板状态的对账结果 */
export type BatchReconcileResult =
	| {
			ok: true;
			/** 对账收敛后的批次状态 */
			status: ReleaseStatus;
			/** 按 job 合并后的已点 jobId */
			played: Record<string, number>;
			/** 按 job 合并后的已点流水线 ID */
			playedPipelines: Record<string, number>;
			/** 最近已点 job 所在的流水线 ID(向后兼容旧状态) */
			pipelineId?: number;
			/** 最早的观察起始时间 */
			observeSince?: string;
			/** 合并去重后的滚动发布删 Pod 记录 */
			rollout?: PanelState["rollout"];
			/** 终态(done / failed)收敛时沿用的结果行、依据与已通知键 */
			terminalResult?: string;
			terminalEvidence?: PanelState["evidence"];
			notified: string[];
			/** 是否存在落后成员需要补齐写回 */
			needsHeal: boolean;
	  }
	| {
			ok: false;
			/** 不可自动收敛的冲突说明(需要暂停并通知审批人) */
			conflict: string;
	  };

/** 合并前预检结果:单张 queued MR 的未合入祖先强依赖与非阻塞复查提示 */
interface MergePreflightInfo {
	/** 本 MR 的已批准提交所依赖的未合入祖先 MR 编号 */
	ancestorDeps: number[];
	/** 共有未合入提交或重叠改动文件的复查提示(仅作 pre-merge 事实,不硬拦截) */
	reviewHints: Array<{ otherIid: number; text: string }>;
}

/**
 * 上线编排器
 */
export class Orchestrator {
	private readonly lock = new SerialQueue();
	/** 分析与复盘线,按仓库路径隔离,避免某仓长分析阻塞其它仓库 */
	private readonly analysisLanes = new Map<string, SerialQueue>();
	/** 人类对话纠偏线,按 MR 键串行,避免同 MR 并发状态改写又不阻塞其它 MR */
	private readonly chatLanes = new Map<string, SerialQueue>();
	/** 主会话串行线,按 sessionId 串行,避免同会话的阶段轮次与人类对话并发读到旧状态漏注册工具 */
	private readonly sessionLanes = new Map<string, SerialQueue>();
	/** 上线线,键为仓库路径 */
	private readonly releaseLanes = new Map<string, SerialQueue>();
	/** spec 仓库的 git 操作不能并发,多条处理线共用这一条 */
	private readonly specLane = new SerialQueue();
	private readonly states = new Map<string, PanelState>();
	/** 内存缓存每张 MR 绑定的主会话 ID,键同 keyOf */
	private readonly mrSessions = new Map<string, string>();
	/** 内存缓存多 MR 合批独立会话 ID,键为 `${project}::${batchId}::${iids.join(",")}` */
	private readonly batchSessions = new Map<string, string>();
	/** 当前正在运行的主会话元信息(sessionId → stage/role/readOnly),用于判断 steer 安全边界 */
	private readonly activeTurns = new Map<string, { stage: string; role?: HumanActorRole; readOnly?: boolean }>();
	/** 运行中 steer 插话后挂载的回传回调,待本轮结束后把最新结论同步回原渠道 */
	private readonly steeredRelays = new Map<string, Array<(text: string) => Promise<void>>>();
	/** 最近写过的上线单快照内容,键同 states;内容没变不重复写文件 */
	private readonly archived = new Map<string, string>();
	private readonly seenEvents: string[] = [];
	private readonly pendingAnalysis = new Set<string>();
	/** 显式要求同提交重跑分析(含作者/审批人重查)、还没执行分析的 MR */
	private readonly forceAnalysis = new Set<string>();
	/** 审批人要求重新检查、还没执行分析的 MR */
	private readonly recheckRequested = new Set<string>();
	/** 已排队、尚未开始的上线任务,键为仓库路径 */
	private readonly pendingRelease = new Set<string>();
	/** 推迟到点后重新排队的定时器,键为仓库路径 */
	private readonly releaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** 等待条件的下次检查时间,键同 keyOf;只在内存里,重启后先立即检查一次 */
	private readonly nextWaitCheck = new Map<string, number>();
	/** 上游跨仓事件触发后待立即复核前置单的下游 MR 键集合(`keyOf`) */
	private readonly depWakePending = new Set<string>();
	/** 已对下游发送过上游异常联动告警的单条状态表(`keyOf` → (`depKey` → `abnormalStatus`)),按单条依赖精准去重 */
	private readonly depAlerted = new Map<string, Map<string, string>>();
	/** 最近收到关闭事件的 MR 键(`keyOf`),用于关闭 postponeForDeps 写回间隙的丢唤醒窗口 */
	private readonly closedMrs = new Set<string>();
	/** 非部署态遗留临时滚动策略的后台条件恢复串行线(不占主状态锁,idle() 统一等待) */
	private readonly rolloutRestoreLane = new SerialQueue();
	/** 正在排队的后台策略恢复键,防止多次 reconcile/事件重复入队 */
	private readonly pendingStrategyRestores = new Set<string>();
	/** 上线终态顺手清理 Spec 纯机械病灶的独立后台串行线(以 size > 0 实现单飞合并,绝不阻塞上线或分析线) */
	private readonly specTidyLane = new SerialQueue();
	/** 按目标文件记录已尝试清理的纯机械病灶指纹(target → fingerprint);仅跳过未变化的失败目标,绝不因前 3 篇未修净饿死第 4 篇新增病灶 */
	private readonly attemptedSpecTidyFingerprints = new Map<string, string>();
	/** 进程进入优雅停机后置 true,阻止新后台顺手清理入队 */
	private shuttingDown = false;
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
		let analysis = 0;
		for (const lane of this.analysisLanes.values()) analysis += lane.size;
		for (const lane of this.chatLanes.values()) analysis += lane.size;
		let release = 0;
		for (const lane of this.releaseLanes.values()) release += lane.size;
		return { analysis, release };
	}

	/**
	 * 等待所有处理线空闲
	 *
	 * 任务之间会互相入队(分析后写状态、上线后复盘),所以循环到所有处理线都为空为止。
	 */
	async idle(): Promise<void> {
		for (;;) {
			const lanes = [
				this.lock,
				this.specLane,
				this.rolloutRestoreLane,
				this.specTidyLane,
				...this.analysisLanes.values(),
				...this.chatLanes.values(),
				...this.sessionLanes.values(),
				...this.releaseLanes.values(),
			];
			if (!lanes.some((lane) => lane.size > 0)) return;
			await Promise.all(lanes.map((lane) => lane.drained()));
		}
	}

	/**
	 * 优雅停机:停掉推迟定时器,等待在途主会话和子代理收尾并冲刷锁内状态写回
	 *
	 * @param graceMs 最长等待毫秒数,默认 25 秒
	 */
	async shutdown(graceMs = 25_000): Promise<void> {
		this.shuttingDown = true;
		for (const timer of this.releaseTimers.values()) clearTimeout(timer);
		this.releaseTimers.clear();
		await this.deps.runtime?.shutdown(graceMs);
		await Promise.race([
			Promise.allSettled([this.lock.drained(), this.specLane.drained(), this.specTidyLane.drained()]),
			new Promise<void>((resolve) => {
				const t = setTimeout(resolve, 3_000);
				t.unref?.();
			}),
		]);
	}

	/** 取得指定仓库的分析/复盘串行线 */
	private analysisLaneOf(projectPath: string): SerialQueue {
		let lane = this.analysisLanes.get(projectPath);
		if (!lane) {
			lane = new SerialQueue();
			this.analysisLanes.set(projectPath, lane);
		}
		return lane;
	}

	/** 取得指定 MR 的对话纠偏串行线 */
	private chatLaneOf(key: string): SerialQueue {
		let lane = this.chatLanes.get(key);
		if (!lane) {
			lane = new SerialQueue();
			this.chatLanes.set(key, lane);
		}
		return lane;
	}

	/** 取得指定主会话 ID 的串行线 */
	private sessionLaneOf(sessionId: string): SerialQueue {
		let lane = this.sessionLanes.get(sessionId);
		if (!lane) {
			lane = new SerialQueue();
			this.sessionLanes.set(sessionId, lane);
		}
		return lane;
	}

	/** 记录去重键;已见过返回 true */
	private markSeen(key: string): boolean {
		if (!key) return false;
		if (this.seenEvents.includes(key)) return true;
		this.seenEvents.push(key);
		if (this.seenEvents.length > 1000) this.seenEvents.shift();
		return false;
	}

	/** 获取或生成一张 MR 绑定的主协调持久会话 ID */
	private sessionIdFor(project: string, iid: number, state?: PanelState): string {
		const key = this.keyOf(project, iid);
		const existing = state?.sessionId ?? this.mrSessions.get(key);
		if (existing) {
			this.mrSessions.set(key, existing);
			return existing;
		}
		const created = sessionIdOf(project, iid, "release", this.now());
		this.mrSessions.set(key, created);
		return created;
	}

	/**
	 * 解析或新建多 MR 合批的独立 `batch` 会话 ID
	 *
	 * 仅用于 ≥2 个已合并成员的批次阶段;优先复用内存缓存,重启后按完整 `(project, batchId, batchIids)`
	 * 三元组从会话存储找回,磁盘文件缺失时干净新建。
	 */
	private async resolveBatchSessionId(
		project: string,
		batchId: string,
		iids: number[],
	): Promise<{ sessionId: string; continuing: boolean }> {
		const key = `${project}::${batchId}::${iids.join(",")}`;
		const cached = this.batchSessions.get(key);
		if (cached) {
			if (!this.deps.sessions || (await this.deps.sessions.read(cached))) {
				return { sessionId: cached, continuing: true };
			}
			this.batchSessions.delete(key);
		}
		const existing = await this.deps.sessions?.findBatchSession(project, batchId, iids);
		if (existing) {
			this.batchSessions.set(key, existing.meta.sessionId);
			return { sessionId: existing.meta.sessionId, continuing: true };
		}
		const created = sessionIdOf(project, iids[0] as number, "batch", this.now());
		this.batchSessions.set(key, created);
		return { sessionId: created, continuing: false };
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
		const activeProjects: ProjectConfig[] = [];
		const pendingRestores: Array<{ project: ProjectConfig; iids: number[]; deployment: string; appliedAt: string }> = [];
		const restoreSeen = new Set<string>();
		const collectUnrestored = (project: ProjectConfig, mr: MergeRequest, state: PanelState) => {
			if (state.status === "deploying") return;
			const rollout = state.rollout;
			if (!rollout?.strategy || rollout.strategy.restoredAt) return;
			const iids = state.mergeCommitSha && state.batch ? state.batch.members : [mr.iid];
			const appliedAt = rollout.strategy.appliedAt;
			const key = `${project.path}#${rollout.deployment}#${appliedAt}#${iids.join(",")}`;
			if (restoreSeen.has(key)) return;
			restoreSeen.add(key);
			pendingRestores.push({ project, iids, deployment: rollout.deployment, appliedAt });
		};
		// 先预热全部受管仓库的活跃状态进内存缓存,再统一唤醒各仓上线线,确保跨仓前置单检查能立刻命中最新状态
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
				let active = false;
				for (const mr of [...open, ...merged]) {
					const state = this.latestState(project.path, mr);
					if (!state) {
						if (mr.state === "opened") this.enqueueAnalysis(project, mr.iid);
						continue;
					}
					this.states.set(this.keyOf(project.path, mr.iid), state);
					// 重启/冷启动后立即复核等待跨仓上游的单子,避免停机期间上游已达标却白等 10 分钟兜底轮询
					if (state.status === "deferred" && state.waitDeps?.length) {
						this.depWakePending.add(this.keyOf(project.path, mr.iid));
					}
					collectUnrestored(project, mr, state);
					if (this.isActiveRelease(state)) active = true;
				}
				// 已合并失败单与人工收口已上线单(failed/done)标签已离开 in_progress,若本仓配置了滚动策略恢复则一并巡检遗留未恢复策略
				const hasRolloutRecovery =
					Boolean(this.deps.ack && config.ack) && config.rolloutRecovery.some((item) => item.project === project.path);
				if (hasRolloutRecovery) {
					const [failed, done] = await Promise.all([
						this.deps.gitlab.listMergeRequests(project.path, {
							state: "merged",
							targetBranch: project.targetBranch,
							labels: config.labels.failed,
						}),
						this.deps.gitlab.listMergeRequests(project.path, {
							state: "merged",
							targetBranch: project.targetBranch,
							labels: config.labels.done,
						}),
					]);
					for (const mr of [...failed, ...done]) {
						const state = this.latestState(project.path, mr);
						if (!state) continue;
						collectUnrestored(project, mr, state);
					}
				}
				if (active) activeProjects.push(project);
			} catch (error) {
				console.error(`[release-agent] 对账 ${project.path} 失败:`, error instanceof Error ? error.message : error);
			}
		}
		// 批内顺序由上线线按批准时间排,这里只需要唤醒有活跃上线单的仓库上线线
		for (const project of activeProjects) this.enqueueRelease(project);
		// 非部署态(deferred/failed/done)遗留未恢复的临时滚动策略走锁外后台条件恢复(绑定 appliedAt 且严格核验 features.execute 与未重进 deploying)
		for (const item of pendingRestores) {
			this.scheduleStrategyRestore(item.project, item.iids, item.deployment, item.appliedAt, "重启对账恢复");
		}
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

	/**
	 * 运行状态网页的上线概览:各仓库打开的、带面板的 MR,已合并仍在上线中的 MR,以及近 7 天内已合并的失败单
	 *
	 * 只给面板上已经公开的信息(状态、结果行、job、推迟 / 等待、批次、自动删 Pod 记录),不含 MR 描述;
	 * 等待条件只给原因和最晚时间,不给检查命令。
	 *
	 * @returns 每个仓库的 MR 列表,进行中的在前
	 */
	async overview(): Promise<Array<{ project: string; releases: ReleaseOverview[] }>> {
		const config = this.deps.config();
		const nowMs = this.now().getTime();
		const result: Array<{ project: string; releases: ReleaseOverview[] }> = [];
		for (const project of config.projects) {
			const open = await this.deps.gitlab.listMergeRequests(project.path, {
				state: "opened",
				targetBranch: project.targetBranch,
			});
			const merged = await this.deps.gitlab.listMergeRequests(project.path, {
				state: "merged",
				targetBranch: project.targetBranch,
				labels: config.labels.in_progress,
			});
			const failed = await this.deps.gitlab.listMergeRequests(project.path, {
				state: "merged",
				targetBranch: project.targetBranch,
				labels: config.labels.failed,
			});
			const releases: ReleaseOverview[] = [];
			const seen = new Set<number>();
			for (const mr of [...open, ...merged, ...failed]) {
				if (seen.has(mr.iid)) continue;
				seen.add(mr.iid);
				const state = this.latestState(project.path, mr);
				if (!state) continue;
				const release = this.describe(project, mr, state);
				this.archive(project.path, release);
				// 已合并失败单仅在 failedVisibleMs 窗口内纳入值班台「需要处理」,超时后仅留归档快照
				if (mr.state === "merged" && state.status === "failed") {
					const failedAt = state.since ? Date.parse(state.since) : Number.NaN;
					if (!Number.isNaN(failedAt) && nowMs - failedAt > this.timings.failedVisibleMs) continue;
				}
				releases.push(release);
			}
			releases.sort((a, b) => Number(b.active) - Number(a.active) || b.iid - a.iid);
			result.push({ project: project.path, releases });
		}
		return result;
	}

	/**
	 * 运行状态网页只读浏览 `specs/` 目录与体检汇总(经 `specLane` 串行,避免与后台 git 操作冲突)
	 *
	 * @param options `refresh !== false` 时先同步远端(瞬态失败时降级读本地副本并附带 `syncError`)
	 * @returns spec 目录总览
	 */
	async specCatalog(options: { refresh?: boolean } = {}): Promise<SpecCatalog> {
		const config = this.deps.config();
		const context = this.specLintContext(config);
		return this.specLane.push(async () => {
			let syncError: string | undefined;
			if (options.refresh !== false) {
				try {
					await this.deps.specs.sync();
				} catch (error) {
					syncError = error instanceof Error ? error.message : String(error);
					console.warn("[release-agent] 刷新 spec 仓库失败,尝试读取本地副本:", syncError);
				}
			}
			try {
				const catalog = await this.deps.specs.catalog(context);
				return {
					...catalog,
					updatedAt: this.now().getTime(),
					...(syncError ? { syncError } : {}),
				};
			} catch (error) {
				if (syncError) throw new Error(`同步 spec 仓库失败:${syncError}`);
				throw error;
			}
		});
	}

	/**
	 * 运行状态网页只读查阅单篇 spec 原文与元数据(支持 `specs/archive/`,经 `specLane` 串行)
	 *
	 * @param specPath 相对仓库路径
	 * @returns 文档全文与元数据;不存在返回 undefined
	 */
	async specFile(specPath: string): Promise<SpecFileContent | undefined> {
		return this.specLane.push(() => this.deps.specs.readFullSpec(specPath));
	}

	/**
	 * 把一张 MR 的面板状态整理成网页用的上线单
	 *
	 * @param project 仓库配置
	 * @param mr MR
	 * @param state 面板状态
	 * @returns 上线单
	 */
	private describe(project: ProjectConfig, mr: MergeRequest, state: PanelState): ReleaseOverview {
		const config = this.deps.config();
		const approvers = config.approvers.map((id) => config.members[String(id)]?.name ?? `用户 ${id}`);
		const workorders = config.workorders
			? extractWorkorderIids(extractPanel(mr.description).rest, config.workorders.project)
			: [];
		return {
			iid: mr.iid,
			title: mr.title,
			author: mr.authorName,
			webUrl: mr.webUrl,
			status: state.status,
			active: this.isActiveRelease(state),
			result: state.result,
			jobs: state.jobs.selected,
			...(state.mergeOnly ? { mergeOnly: true } : {}),
			deferUntil: state.deferUntil,
			wait: state.wait && { reason: state.wait.reason, deadline: state.wait.deadline },
			...(state.dependsOn && state.dependsOn.length > 0 ? { dependsOn: state.dependsOn } : {}),
			...(state.status === "deferred" && state.waitDeps && state.waitDeps.length > 0 ? { waitDeps: state.waitDeps } : {}),
			...(workorders.length > 0 ? { workorders } : {}),
			recovery: state.status === "deferred" ? state.recovery : undefined,
			batch: state.batch?.members,
			batchId: state.batch?.id,
			rollout: state.rollout?.deleted?.length ? state.rollout.deleted : undefined,
			...(state.rollout?.strategy
				? { rolloutStrategy: { deployment: state.rollout.deployment, ...state.rollout.strategy } }
				: {}),
			since: state.since,
			confirmedAt: state.confirmed?.at,
			approvedAt: state.approved?.at,
			mergedAt: state.mergedAt,
			observeSince: state.observeSince,
			approvers,
			analysis: state.analysis.summary
				? {
						summary: state.analysis.summary,
						checks: state.analysis.checks,
						risks: state.analysis.risks,
						postActions: state.analysis.postActions,
					}
				: undefined,
			evidence: state.evidence,
			sessionId: state.sessionId,
			next: nextStep(state, { author: mr.authorName, approvers, project, observeMinutes: config.observeMinutes }),
		};
	}

	/**
	 * 存一份上线单快照;内容没变时不重复写(概览每次刷新都会经过这里)
	 *
	 * @param project 仓库路径
	 * @param release 上线单
	 */
	private archive(project: string, release: ReleaseOverview): void {
		const store = this.deps.archive;
		if (!store) return;
		const key = this.keyOf(project, release.iid);
		const content = JSON.stringify(release);
		if (this.archived.get(key) === content) return;
		this.archived.set(key, content);
		void store.save(project, release, this.now()).catch((error: unknown) => {
			this.archived.delete(key);
			console.warn("[release-agent] 写上线单快照失败:", error instanceof Error ? error.message : error);
		});
	}

	// ---------- 交互事件 ----------

	private async handleEvent(project: ProjectConfig, event: MergeRequestEvent, uuid: string): Promise<void> {
		const config = this.deps.config();
		const mr = await this.deps.gitlab.getMergeRequest(project.path, event.iid);
		if (mr.state === "closed") {
			this.closedMrs.add(this.keyOf(project.path, mr.iid));
			// 上游 MR 被关闭时立刻触发跨仓下游异常联动告警,避免下游一直空等
			this.wakeDependents(project.path, mr.iid);
		} else if (mr.state === "opened") {
			this.closedMrs.delete(this.keyOf(project.path, mr.iid));
		}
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
			{ approvers: config.approvers, confirmers: config.confirmers, executeEnabled: config.features.execute },
		);
		if (decision.kind === "ignore") return;
		if (decision.kind === "analyze") {
			if (decision.result)
				await this.persist(project, mr, { ...state, sequence: state.sequence + 1, result: decision.result });
			this.enqueueAnalysis(
				project,
				mr.iid,
				decision.recheck ? { force: true, recheck: true } : decision.force ? { force: true } : {},
			);
			return;
		}
		if (decision.kind === "retryDeploy") {
			const memberName = config.members[String(event.actorId)]?.name;
			const actor = memberName ? `${decision.actorLabel} ${memberName}` : decision.actorLabel;
			try {
				await this.retryDeployLocked(project, mr.iid, actor, "面板勾选重试上线");
			} catch (error) {
				// 校验或合批状态检查未通过时重绘面板复原勾选并提示原因
				await this.persist(project, mr, {
					...state,
					sequence: state.sequence + 1,
					result: resultLine(this.now().toISOString(), "⚠️", error instanceof Error ? error.message : String(error)),
				});
				return;
			}
			this.enqueueRelease(project);
			return;
		}
		if (decision.kind === "resolveFailed") {
			const memberName = config.members[String(event.actorId)]?.name;
			const actor = memberName ? `${decision.actorLabel} ${memberName}` : decision.actorLabel;
			let resolved: { iids: number[]; unrestored?: { deployment: string; appliedAt: string } };
			try {
				resolved = await this.resolveFailedLocked(project, mr.iid, actor, "面板勾选标记已人工处理");
			} catch (error) {
				await this.persist(project, mr, {
					...state,
					sequence: state.sequence + 1,
					result: resultLine(this.now().toISOString(), "⚠️", error instanceof Error ? error.message : String(error)),
				});
				return;
			}
			if (resolved.unrestored) {
				this.scheduleStrategyRestore(
					project,
					resolved.iids,
					resolved.unrestored.deployment,
					resolved.unrestored.appliedAt,
					"人工收口恢复",
				);
			}
			return;
		}
		await this.persist(project, mr, decision.state, decision.notify);
		if (decision.enqueueRelease) this.enqueueRelease(project);
		if (decision.notify === "rejected") {
			this.enqueueRetro({ project, iid: mr.iid, what: "审批人驳回了上线,驳回理由见 MR 评论" });
		}
	}

	// ---------- 分析 ----------

	/**
	 * 排一次分析(按仓库分线,不同仓库互不阻塞)
	 *
	 * @param options force: 显式重查(同提交也要重跑); recheck: 审批人重查(允许覆盖同提交已驳回状态)
	 */
	private enqueueAnalysis(
		project: ProjectConfig,
		iid: number,
		options: { force?: boolean; recheck?: boolean } = {},
	): void {
		const key = this.keyOf(project.path, iid);
		if (options.recheck) this.recheckRequested.add(key);
		if (options.force || options.recheck) this.forceAnalysis.add(key);
		if (this.pendingAnalysis.has(key)) return;
		this.pendingAnalysis.add(key);
		void this.analysisLaneOf(project.path).push(async () => {
			this.pendingAnalysis.delete(key);
			await this.analyze(project, iid);
		});
	}

	private async analyze(project: ProjectConfig, iid: number): Promise<void> {
		const key = this.keyOf(project.path, iid);
		const recheck = this.recheckRequested.delete(key);
		const force = this.forceAnalysis.delete(key) || recheck;
		const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
		if (mr.state !== "opened" || mr.targetBranch !== project.targetBranch) return;
		// 草稿还没准备好上线,不写面板;转为正式 MR 后由定时对账补做分析
		if (mr.draft) return;
		const existing = this.latestState(project.path, mr);
		// 同一提交已分析过且不是显式重查时直接跳过,避免首次分析期间二次事件或定时对账重复跑分析并重发卡片
		if (!force && existing && existing.analyzedSha === mr.sha) return;
		const ref = this.repoRef(project);
		await prepareRepo(this.deps.sandbox, ref, iid);

		const checks: CheckItem[] = [];
		const testMerges = await findTestMerges(this.deps.sandbox, ref, mr.sha);
		checks.push(
			testMerges.length > 0
				? { level: "block", text: `源分支混入 ${project.testBranch} 分支提交:${testMerges.join(";")}` }
				: { level: "ok", text: `未混入 ${project.testBranch} 分支提交` },
		);
		checks.push(...mergeabilityChecks(mr));

		const allJobs = await this.availableJobs(project);
		const paths = await this.changedPaths(ref, iid);
		const crossFacts = await this.crossRepoActiveFacts(project, mr);
		const waivedFacts = waivedBlockFacts(mr, existing);
		const hadSession = Boolean(existing?.sessionId ?? this.mrSessions.get(key));
		const targetSessionId = this.sessionIdFor(project.path, iid, existing);
		let report: AnalysisReport | undefined;
		const stageResult = await this.runAgentStage(
			"analyze",
			project,
			mr,
			{ all: allJobs, selected: [] },
			paths,
			[...waivedFacts, ...crossFacts],
			{
				reportAnalysis: async (value) => {
					validateReportedJobs(value, allJobs, { allowEmpty: false });
					report = value;
					return "已记录分析结果";
				},
			},
			[],
			{
				sessionId: targetSessionId,
				continuingSession: hadSession,
				previousAnalyzedSha: existing?.analyzedSha && existing.analyzedSha !== mr.sha ? existing.analyzedSha : undefined,
			},
		);
		const reported = stageResult.evidence;
		const sessionId = stageResult.sessionId ?? targetSessionId;

		const { reasons, selected, mergeOnly } = extractReportedJobs(report, allJobs);
		const { deps: dependsOn, warnings: depWarnings } = await this.sanitizeReportedDeps(project, iid, report?.dependsOn);
		checks.push(...(report?.checks ?? []), ...depWarnings.map((text): CheckItem => ({ level: "warn", text })));
		const blocked = checks.some((check) => check.level === "block");
		// 拦截项来自 agent 上报时,依据就是那次上报;源分支混入 test 提交等硬检查的拦截没有会话依据
		const evidence = report?.checks.some((check) => check.level === "block") ? reported : undefined;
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
				previous.status !== "blocked" &&
				// 同一提交的已驳回单子只有审批人要求重新检查时才覆盖,其它情况保留驳回
				!(recheck && previous.status === "rejected")
			) {
				return;
			}
			// 同一提交重分析时若模型未显式重报 dependsOn,保留当前已设置的跨仓前置依赖,避免人工补绑的依赖意外丢失
			const finalDependsOn =
				report?.dependsOn !== undefined
					? dependsOn
					: previous?.analyzedSha === mr.sha && previous.dependsOn?.length
						? previous.dependsOn
						: dependsOn;
			const preservedWaivers =
				previous?.analyzedSha === mr.sha && previous.status !== "rejected" && previous.waivedBlocks?.length
					? previous.waivedBlocks.filter((item) => item.sha === mr.sha)
					: undefined;
			const blockedReason = blocked
				? checks
						.filter((check) => check.level === "block")
						.map((check) => compactText(check.text))
						.filter(Boolean)
						.join("；")
				: "";
			const state: PanelState = {
				v: 1,
				status: blocked ? "blocked" : "pending_confirm",
				...(blocked && evidence ? { evidence } : {}),
				...(blockedReason ? { blockedReason } : {}),
				sessionId,
				analyzedSha: mr.sha,
				jobs: { all: allJobs, selected },
				...(mergeOnly ? { mergeOnly: true } : {}),
				...(finalDependsOn.length > 0 ? { dependsOn: finalDependsOn } : {}),
				...(preservedWaivers && preservedWaivers.length > 0 ? { waivedBlocks: preservedWaivers } : {}),
				analysis: {
					summary: report?.summary ?? "agent 未给出分析,请作者和审批人人工判断要上的 job。",
					reasons,
					checks,
					risks: report?.risks ?? [],
					postActions: report?.postActions ?? [],
				},
				notified: [],
				result: resultLine(now, blocked ? "⛔" : "🔍", blocked ? GENERIC_ANALYZE_BLOCK_RESULT : "已完成分析,请作者确认"),
				sequence: (previous?.sequence ?? 0) + 1,
			};
			await this.persist(project, fresh, state, blocked ? "blocked" : "confirm");
		});
	}

	// ---------- 上线 ----------

	private enqueueRelease(project: ProjectConfig): void {
		if (this.pendingRelease.has(project.path)) return;
		this.pendingRelease.add(project.path);
		let lane = this.releaseLanes.get(project.path);
		if (!lane) {
			lane = new SerialQueue();
			this.releaseLanes.set(project.path, lane);
		}
		void lane.push(async () => {
			this.pendingRelease.delete(project.path);
			await this.runProject(project);
		});
	}

	/**
	 * 推迟的单子到点后重新唤醒该仓库的上线线
	 *
	 * 只保留最早的一个定时器:到点后上线线会重新扫描,再为剩下的推迟单子排下一个。
	 */
	private scheduleRelease(project: ProjectConfig, at: number): void {
		const existing = this.releaseTimers.get(project.path);
		if (existing) clearTimeout(existing);
		const timer = setTimeout(
			() => {
				this.releaseTimers.delete(project.path);
				this.enqueueRelease(project);
			},
			Math.max(0, at - this.now().getTime()),
		);
		timer.unref?.();
		this.releaseTimers.set(project.path, timer);
	}

	/**
	 * 处理一个仓库的上线:有进行中的批先把它跑完,否则把排队的单子按合批窗口成批
	 *
	 * 合批窗口从该仓库最近一次批准算起,窗口内又有批准就顺延,所以审批人接连批准的几单自然落在同一批。
	 * 等窗口时占着本仓库的上线线:本来就要等,其它仓库的上线线不受影响。
	 */
	private async runProject(project: ProjectConfig): Promise<void> {
		// 每轮处理一批,处理完再看有没有下一批;轮数上限防止异常状态下空转
		for (let round = 0; round < 20; round++) {
			const config = this.deps.config();
			if (!config.features.execute) return;
			const releases = await this.activeReleases(project);
			const now = this.now().getTime();

			const due = releases.filter(
				({ mr, state }) =>
					state.status === "deferred" &&
					((Boolean(state.waitDeps?.length) && this.depWakePending.has(this.keyOf(project.path, mr.iid))) ||
						this.dueAt(project, mr.iid, state) <= now),
			);
			if (due.length > 0) {
				const handled = new Set<number>();
				let resumedAny = false;
				for (const { mr, state } of due) {
					if (handled.has(mr.iid)) continue;
					// 合并后的推迟作用于整批,成员状态相同,只检查、恢复一次;若同批成员状态已分裂(如部分 failed/done/deploying),直接交给 runBatch 对账收敛
					const group = state.mergeCommitSha && state.batch ? state.batch.members : [mr.iid];
					for (const iid of group) handled.add(iid);
					if (group.length > 1) {
						const members = await this.loadMembers(project, group);
						if (members.some(({ state: s }) => s.status !== "deferred")) {
							await this.runBatch(project, group);
							resumedAny = true;
							continue;
						}
					}
					await this.resumeDue(project, group, state);
					resumedAny = true;
				}
				if (resumedAny) continue;
			}
			const deferred = releases.filter(({ state }) => state.status === "deferred");
			if (deferred.length > 0) {
				this.scheduleRelease(project, Math.min(...deferred.map(({ mr, state }) => this.dueAt(project, mr.iid, state))));
			}

			// 已经开始合并的批必须先跑完;若批内全部成员都是推迟中且尚未点任何 job,允许吸收同仓新批准 MR 并入该批解死锁;其余推迟中到点前不开新批
			const inflightList = releases.filter(({ state }) => isInflight(state));
			if (inflightList.length > 0) {
				const activeInflight = inflightList.find(({ state }) => state.status !== "deferred");
				if (activeInflight) {
					await this.runBatch(project, activeInflight.state.batch?.members ?? [activeInflight.mr.iid]);
					continue;
				}
				const splitGroup = await this.findSplitDeferredBatch(project, inflightList);
				if (splitGroup) {
					await this.runBatch(project, splitGroup);
					continue;
				}
				const queuedWhileDeferred = releases.filter(({ state }) => state.status === "queued");
				const absorbable = queuedWhileDeferred.length > 0 ? findAbsorbableDeferredBatch(inflightList) : undefined;
				if (!absorbable) return;
				const lastApproval = Math.max(...queuedWhileDeferred.map(({ state }) => Date.parse(state.approved?.at ?? "") || 0));
				const remaining = lastApproval + config.batchWindowMinutes * 60_000 - now;
				if (remaining > 0) {
					await this.sleep(remaining);
					continue;
				}
				const baseSet = new Set(absorbable.memberIids);
				const candidateIids = queuedWhileDeferred.map(({ mr }) => mr.iid).filter((id) => !baseSet.has(id));
				if (candidateIids.length === 0) return;
				const absorbed = await this.runBatch(project, [...absorbable.memberIids, ...candidateIids], {
					absorbDeferred: absorbable,
				});
				if (absorbed) continue;
				return;
			}

			const queued = releases.filter(({ state }) => state.status === "queued");
			if (queued.length === 0) return;
			// 仅合并不部署与需部署服务的 MR 不混成同一批,避免纯合并单被服务观察耗时或部署失败连坐;按批准顺序取同模式连续前缀
			const firstMergeOnly = Boolean(queued[0]?.state.mergeOnly);
			const batchQueued: BatchMember[] = [];
			for (const item of queued) {
				if (Boolean(item.state.mergeOnly) !== firstMergeOnly) break;
				batchQueued.push(item);
			}
			const lastApproval = Math.max(...batchQueued.map(({ state }) => Date.parse(state.approved?.at ?? "") || 0));
			const remaining = lastApproval + config.batchWindowMinutes * 60_000 - now;
			if (remaining > 0) {
				await this.sleep(remaining);
				continue;
			}
			const members = batchQueued.map(({ mr }) => mr.iid);
			const batch = { id: `${members[0]}@${new Date(now).toISOString()}`, members };
			for (const iid of members) {
				await this.update(project, iid, (current) => (current.status === "queued" ? { ...current, batch } : current));
			}
			await this.runBatch(project, members);
		}
	}

	/**
	 * 跑一批:先全量收敛 merging 成员,再做合并前双向依赖预检与按批准顺序逐个合并,最后对账收敛并整批点 job、观察
	 *
	 * 合并阶段每个成员单独做检查和 HEAD 守卫;拦截、退回、推迟或失败的成员退出本批,其余照常继续。
	 * 最终已合并成员为 0 时直接退出;为 1 时沿用该 MR 自身持久会话;≥2 时启用独立 batch 会话。
	 * 若传入 `options.absorbDeferred`,则在至少有一个新单成功合并后才将原推迟成员唤醒并并入同一批次;若无新单合并则原推迟成员保持不动。
	 *
	 * @param members 成员 iid,按批准顺序
	 * @param options 可选的推迟批次吸收上下文
	 * @returns 是否完成了实质推进(用于吸收模式判断是否继续外层循环)
	 */
	private async runBatch(
		project: ProjectConfig,
		members: number[],
		options?: { absorbDeferred?: { batchId: string | undefined; memberIids: number[] } },
	): Promise<boolean> {
		const absorbBaseIids = options?.absorbDeferred?.memberIids ?? [];
		const absorbBaseSet = new Set(absorbBaseIids);
		// 1. 先对全部 merging 成员做合并恢复收敛,再锁定最终合批成员与批次身份,避免重启中途裂成两个批次
		for (const iid of members) {
			const { mr, state } = await this.load(project, iid);
			if (state?.status === "merging") {
				await this.recoverMerge(project, mr);
			}
		}

		// 2. 合并前双向依赖预检(未合入祖先强依赖 + 共有提交/重叠文件复查提示);预检本身异常时 fail-closed 自动推迟,绝不盲目放行合并
		const beforeMerge = await this.loadMembers(project, members);
		const queuedMembers = beforeMerge.filter(({ state }) => state.status === "queued");
		let preflight = new Map<number, MergePreflightInfo>();
		if (queuedMembers.length > 0) {
			try {
				preflight = await this.preflightMergeDependencies(project, queuedMembers);
			} catch (error) {
				const reason = `合并前依赖预检失败,稍后重试:${error instanceof Error ? error.message : String(error)}`;
				const deferUntil = new Date(this.now().getTime() + 2 * 60_000);
				for (const { mr } of queuedMembers) {
					await this.postpone(project, [mr.iid], deferUntil, `推迟 2 分钟:${reason}`);
				}
			}
		}

		// 3. 按批准顺序逐个合并:未合入祖先强守卫兜底(在途推迟、已停拦截),同批退出与共有提交作为 pre-merge 复查事实
		const dropped: Array<{ iid: number; status: ReleaseStatus; reason: string }> = [];
		for (const iid of members) {
			const { mr, state } = await this.load(project, iid);
			if (state?.status !== "queued") continue;
			if (mr.state === "merged" && mr.mergeCommitSha) {
				await this.stepMerge(project, mr, state);
				// 已手工合并但因跨仓前置未达标挂起部署时,停止继续合并同批其它单,避免 prod 上代码纠缠提前发布
				const afterManual = await this.load(project, iid);
				if (afterManual.state?.status === "deferred" && afterManual.state.waitDeps?.length) break;
				continue;
			}
			const info = preflight.get(iid);
			if (info && info.ancestorDeps.length > 0) {
				const stoppedDeps: Array<{ iid: number; status: string }> = [];
				const activeDeps: Array<{ iid: number; state: PanelState }> = [];
				for (const depIid of info.ancestorDeps) {
					const dep = await this.load(project, depIid);
					if (dep.mr.state === "merged" || dep.state?.mergeCommitSha) continue;
					if (dep.state && this.isActiveRelease(dep.state)) {
						activeDeps.push({ iid: depIid, state: dep.state });
					} else {
						stoppedDeps.push({ iid: depIid, status: dep.state?.status ?? "未分析/草稿" });
					}
				}
				if (stoppedDeps.length > 0) {
					const desc = stoppedDeps.map((item) => `!${item.iid}(${item.status})`).join("、");
					const reason = `依赖未合入的祖先 MR ${desc},请先处理祖先 MR 或基于 ${project.targetBranch} 清理提交后再上线`;
					await this.block(project, mr, reason);
					dropped.push({ iid, status: "blocked", reason });
					continue;
				}
				if (activeDeps.length > 0) {
					const desc = activeDeps.map((item) => `!${item.iid}(${item.state.status})`).join("、");
					const reason = `依赖尚未合并的祖先 MR ${desc},等待其合并后再继续`;
					const nowMs = this.now().getTime();
					const depDueMs = activeDeps
						.map((item) => (item.state.status === "deferred" ? dueOf(item.state) : 0))
						.filter((ms) => ms > nowMs);
					const deferUntil =
						depDueMs.length > 0
							? new Date(Math.min(nowMs + 240 * 60_000, Math.max(...depDueMs)))
							: new Date(nowMs + 2 * 60_000);
					const minutes = Math.max(1, Math.round((deferUntil.getTime() - nowMs) / 60_000));
					await this.postpone(project, [iid], deferUntil, `推迟 ${minutes} 分钟:${reason}`);
					dropped.push({ iid, status: "deferred", reason });
					continue;
				}
			}

			// 跨仓前置依赖代码守卫:审批人未豁免的前置单未达标前不合入 prod,挂起为 deferred 且不阻塞同仓其它无关单
			const declaredDeps = this.activeDeclaredDeps(state);
			if (declaredDeps.length > 0) {
				const depEval = await this.evaluateDependencies(declaredDeps);
				if (depEval.abnormal.length > 0 || depEval.pending.length > 0) {
					const summary = formatDepWaitSummary(depEval);
					// waitDeps 保存完整的有效前置单集合,防止已观察中的上游后续失败时被漏检
					await this.postponeForDeps(project, [iid], declaredDeps, depEval);
					dropped.push({ iid, status: "deferred", reason: summary });
					continue;
				}
			}

			const extraFacts: string[] = [];
			if (absorbBaseIids.length > 0 && !absorbBaseSet.has(iid)) {
				extraFacts.push(
					`同仓存在已合并但尚未点 job 的推迟批次(${absorbBaseIids.map((id) => `!${id}`).join("、")}),本单合并后将并入该批并立即重新触发部署前检查`,
				);
			}
			if (info && info.reviewHints.length > 0) {
				for (const hint of info.reviewHints) {
					const other = await this.load(project, hint.otherIid);
					if (other.mr.state === "merged" || other.state?.mergeCommitSha) continue;
					extraFacts.push(hint.text);
				}
			}
			for (const item of dropped) {
				extraFacts.push(
					`同批更早的 MR !${item.iid} 已退出本批(${item.status}:${item.reason}),合并前请确认本 MR 不依赖它的改动`,
				);
			}
			await this.stepMerge(project, mr, state, extraFacts);
			const afterMerge = await this.load(project, iid);
			if (!afterMerge.state?.mergeCommitSha) {
				dropped.push({
					iid,
					status: afterMerge.state?.status ?? "failed",
					reason: afterMerge.state?.result ?? "未合并",
				});
			}
		}

		// 3.5 吸收模式:仅当有新单实际合入时才将原已合并推迟成员唤醒并并入同一批次;无新单合入则不打扰原推迟批
		if (options?.absorbDeferred) {
			const candidateIids = members.filter((id) => !absorbBaseSet.has(id));
			const candidates = await this.loadMembers(project, candidateIids);
			const newlyMerged = candidates.filter(({ state }) => !!state.mergeCommitSha && state.status === "deploying");
			if (newlyMerged.length === 0) {
				for (const { mr, state } of candidates) {
					if (state.batch) {
						await this.update(project, mr.iid, (current) => ({ ...current, batch: undefined }));
					}
				}
				return false;
			}
			const baseMembers = await this.loadMembers(project, absorbBaseIids);
			const canStillAbsorb =
				baseMembers.length === absorbBaseIids.length &&
				baseMembers.every(
					({ state }) =>
						state.status === "deferred" &&
						!!state.mergeCommitSha &&
						!(state.waitDeps && state.waitDeps.length > 0) &&
						Object.keys(state.played ?? {}).length === 0 &&
						state.pipelineId === undefined,
				);
			if (canStillAbsorb) {
				const newIids = newlyMerged.map(({ mr }) => mr.iid);
				const finalIids = [...absorbBaseIids, ...newIids];
				const absorbedBatchId = options.absorbDeferred.batchId ?? `${finalIids[0]}@${this.now().toISOString()}`;
				const absorbedJobs = mergeJobOrder([
					...baseMembers.map(({ state }) => batchJobs(state)),
					...newlyMerged.map(({ state }) => state.jobs.selected),
				]);
				const absorbedAt = this.now().toISOString();
				const joined = newIids.map((id) => `!${id}`).join("、");
				for (const id of absorbBaseIids) this.nextWaitCheck.delete(this.keyOf(project.path, id));
				await this.updateBatch(project, absorbBaseIids, (current) => ({
					...current,
					status: "deploying",
					deferUntil: undefined,
					wait: undefined,
					recovery: undefined,
					batch: { id: absorbedBatchId, members: finalIids, jobs: absorbedJobs },
					notified: current.notified.filter((key) => key !== "deferred"),
					result: resultLine(absorbedAt, "🔀", `同仓新单 ${joined} 已合入并并入本批,重新检查上线`),
				}));
				await this.updateBatch(project, newIids, (current) => ({
					...current,
					batch: { id: absorbedBatchId, members: finalIids, jobs: absorbedJobs },
				}));
			}
		}

		// 4. 收敛最终已合并成员,清除退出成员的 batch 标记;对账批内成员状态并核验 GitLab 已点 job
		const loaded = await this.loadMembers(project, members);
		const existingBatchId = loaded.find(({ state }) => isInflight(state) && state.batch?.id)?.state.batch?.id;
		const merged = loaded.filter(
			({ state }) =>
				!!state.mergeCommitSha &&
				(isInflight(state) ||
					((state.status === "done" || state.status === "failed") &&
						(!existingBatchId || state.batch?.id === existingBatchId))),
		);
		for (const { mr, state } of loaded) {
			if (!merged.some((member) => member.mr.iid === mr.iid) && state.batch) {
				await this.update(project, mr.iid, (current) => ({ ...current, batch: undefined }));
			}
		}
		const lead = merged.at(-1);
		if (!lead) return false;
		const iids = merged.map(({ mr }) => mr.iid);
		const hasPlayed = merged.some(({ state }) => Object.keys(state.played ?? {}).length > 0);
		const unionJobs = mergeJobOrder(merged.map(({ state }) => state.jobs.selected));
		const existingBatchJobs = merged.find(({ state }) => state.batch?.jobs)?.state.batch?.jobs;
		// 保留已写入的 batch.jobs(包括未点 job 时经 release_reorder_jobs 自愈重排后的顺序),仅当缺失或新吸收成员改变并集时重算
		const keepBatchJobs =
			existingBatchJobs &&
			existingBatchJobs.length === unionJobs.length &&
			existingBatchJobs.every((job) => unionJobs.includes(job));
		const jobs = (hasPlayed ? existingBatchJobs : keepBatchJobs ? existingBatchJobs : undefined) ?? unionJobs;
		const batchId =
			merged.find(({ state }) => state.batch?.id)?.state.batch?.id ?? `${iids[0]}@${this.now().toISOString()}`;

		const reconciled = reconcileBatchMembers(merged, jobs);
		if (!reconciled.ok) {
			await this.fail(project, iids, `批内状态对账冲突,已暂停点 job 请审批人核查:${reconciled.conflict}`, batchId);
			return true;
		}
		const gitlabConflict = await this.verifyPlayedJobsOnGitlab(
			project,
			reconciled.played,
			reconciled.playedPipelines,
			reconciled.pipelineId,
		);
		if (gitlabConflict) {
			await this.fail(
				project,
				iids,
				`批内已点 job 与 GitLab 流水线核验不一致,已暂停点 job 请审批人核查:${gitlabConflict}`,
				batchId,
			);
			return true;
		}
		if (reconciled.status === "done" || reconciled.status === "failed") {
			if (reconciled.needsHeal || merged.some(({ state }) => !sameBatch(state, iids, jobs, batchId))) {
				// 终态部分写回中断:补齐落后成员的终态与已通知标记,不重复发通知/不重复复盘;done 终态补齐时顺带幂等补打关联工单标签
				await this.updateBatch(project, iids, (current) => ({
					...current,
					status: reconciled.status,
					batch: { id: batchId, members: iids, jobs },
					...(Object.keys(reconciled.played).length > 0 ? { played: reconciled.played } : {}),
					...(Object.keys(reconciled.playedPipelines).length > 0 ? { playedPipelines: reconciled.playedPipelines } : {}),
					...(reconciled.pipelineId !== undefined ? { pipelineId: reconciled.pipelineId } : {}),
					...(reconciled.observeSince ? { observeSince: reconciled.observeSince } : {}),
					...(reconciled.rollout ? { rollout: reconciled.rollout } : {}),
					...(reconciled.terminalResult ? { result: reconciled.terminalResult } : {}),
					...(reconciled.terminalEvidence ? { evidence: reconciled.terminalEvidence } : {}),
					notified: [...new Set([...current.notified, ...reconciled.notified])],
				}));
				if (reconciled.status === "done") await this.labelWorkorders(merged);
			}
			return true;
		}
		if (reconciled.needsHeal || merged.some(({ state }) => !sameBatch(state, iids, jobs, batchId))) {
			await this.updateBatch(project, iids, (current) => ({
				...current,
				status: reconciled.status,
				batch: { id: batchId, members: iids, jobs },
				...(Object.keys(reconciled.played).length > 0 ? { played: reconciled.played } : {}),
				...(Object.keys(reconciled.playedPipelines).length > 0 ? { playedPipelines: reconciled.playedPipelines } : {}),
				...(reconciled.pipelineId !== undefined ? { pipelineId: reconciled.pipelineId } : {}),
				...(reconciled.observeSince ? { observeSince: reconciled.observeSince } : {}),
				...(reconciled.rollout ? { rollout: reconciled.rollout } : {}),
			}));
		}

		if (reconciled.status === "deploying" && jobs.length === 0) {
			// 纵深防御:仅当已进入 deploying 且批内已合并成员全部显式签批了「仅合并不部署」才跳过打包、点 job 与线上观察直接收口
			if (merged.every(({ state }) => Boolean(state.mergeOnly))) {
				await this.finishMergeOnlyDone(project, await this.loadMembers(project, iids));
				return true;
			}
			await this.fail(project, iids, "没有已批准的 job", batchId);
			return true;
		}

		for (let step = 0; step < 20; step++) {
			const batch = await this.loadMembers(project, iids);
			const status = batch.at(-1)?.state.status;
			if (status === "deploying") await this.stepDeploy(project, batch);
			else if (status === "observing") await this.stepObserve(project, batch);
			else return true;
		}
		return true;
	}

	/**
	 * 合并前双向依赖预检:扫描本仓所有未合并的 opened MR,识别未合入祖先强依赖与共有提交/重叠改动文件提示
	 *
	 * - 严格未合入祖先(`isUnmergedAncestor(otherSha, selfSha)`):记为 `ancestorDeps`,合并循环按代码强守卫处理;
	 * - 仅共享未合入提交(且互不为祖先)或重叠改动路径:记为 `reviewHints`,只作为 pre-merge 事实供 agent 复查,不硬拦截。
	 */
	private async preflightMergeDependencies(
		project: ProjectConfig,
		queuedMembers: BatchMember[],
	): Promise<Map<number, MergePreflightInfo>> {
		const result = new Map<number, MergePreflightInfo>();
		// 拉取同仓全部未合并 MR 与未合入祖先检查均不能吞错放行,异常直接抛出由上层 fail-closed 推迟重检
		const openMrs = await this.deps.gitlab.listMergeRequests(project.path, {
			state: "opened",
			targetBranch: project.targetBranch,
		});
		const candidateMap = new Map<number, { mr: MergeRequest; state?: PanelState }>();
		for (const mr of openMrs) {
			candidateMap.set(mr.iid, { mr, state: this.latestState(project.path, mr) });
		}
		for (const member of queuedMembers) {
			if (member.mr.state === "opened") candidateMap.set(member.mr.iid, member);
		}
		if (candidateMap.size < 2) return result;

		const ref = this.repoRef(project);
		const candidateList = [...candidateMap.values()];
		await prepareRepo(
			this.deps.sandbox,
			ref,
			candidateList.map(({ mr }) => mr.iid),
		);

		const shaOf = (item: { mr: MergeRequest; state?: PanelState }) => item.state?.approved?.sha ?? item.mr.sha;
		const uniqueCommits = new Map<number, string[]>();
		const changedFiles = new Map<number, string[]>();
		for (const item of candidateList) {
			const sha = shaOf(item);
			uniqueCommits.set(item.mr.iid, await listUniqueCommits(this.deps.sandbox, ref, sha).catch(() => [] as string[]));
			changedFiles.set(item.mr.iid, await this.changedPaths(ref, item.mr.iid));
		}

		for (const member of queuedMembers) {
			if (member.mr.state !== "opened") continue;
			const selfIid = member.mr.iid;
			const selfSha = shaOf(member);
			const selfCommits = uniqueCommits.get(selfIid) ?? [];
			const selfFiles = new Set(changedFiles.get(selfIid) ?? []);
			const ancestorDeps: number[] = [];
			const reviewHints: Array<{ otherIid: number; text: string }> = [];

			for (const other of candidateList) {
				if (other.mr.iid === selfIid) continue;
				const otherSha = shaOf(other);
				const otherIsAncestor = await isUnmergedAncestor(this.deps.sandbox, ref, otherSha, selfSha);
				if (otherIsAncestor) {
					ancestorDeps.push(other.mr.iid);
					continue;
				}
				// 若本 MR 是对方的祖先(本 MR 为底座,对方建立在本 MR 之上),本 MR 不依赖对方,无需提示
				const selfIsAncestor = await isUnmergedAncestor(this.deps.sandbox, ref, selfSha, otherSha).catch(() => false);
				if (selfIsAncestor) continue;

				const sharedCommits = intersectCommits(selfCommits, uniqueCommits.get(other.mr.iid) ?? []);
				const overlapFiles = (changedFiles.get(other.mr.iid) ?? []).filter((file) => selfFiles.has(file));
				if (sharedCommits.length > 0 || overlapFiles.length > 0) {
					const parts: string[] = [];
					if (sharedCommits.length > 0) {
						parts.push(
							`共有未合入提交(${sharedCommits
								.slice(0, 3)
								.map((c) => c.slice(0, 8))
								.join("、")}${sharedCommits.length > 3 ? ` 等 ${sharedCommits.length} 个` : ""})`,
						);
					}
					if (overlapFiles.length > 0) {
						parts.push(
							`重叠改动文件(${overlapFiles.slice(0, 3).join("、")}${overlapFiles.length > 3 ? ` 等 ${overlapFiles.length} 个` : ""})`,
						);
					}
					reviewHints.push({
						otherIid: other.mr.iid,
						text: `与同仓未合入 MR !${other.mr.iid}(${other.state?.status ?? "未分析"})存在${parts.join("、")},合并前请核实是否存在代码依赖`,
					});
				}
			}
			result.set(selfIid, { ancestorDeps, reviewHints });
		}
		return result;
	}

	/**
	 * 检查推迟中的合批是否存在状态分裂(例如同批已有成员进入 failed/done,而当前成员仍停在 deferred)
	 */
	private async findSplitDeferredBatch(
		project: ProjectConfig,
		inflightList: BatchMember[],
	): Promise<number[] | undefined> {
		const checked = new Set<string>();
		for (const { state } of inflightList) {
			const group = state.mergeCommitSha && state.batch ? state.batch.members : undefined;
			if (!group || group.length < 2) continue;
			const key = group.join(",");
			if (checked.has(key)) continue;
			checked.add(key);
			const members = await this.loadMembers(project, group);
			if (members.some(({ state: s }) => s.status !== "deferred")) return group;
		}
		return undefined;
	}

	/**
	 * 对照 GitLab 实际子流水线核验已记录的 `(jobName, jobId, pipelineId)` 是否一致
	 *
	 * 新版状态对所有已点 job 都显式记录 `playedPipelines`,100% 逐项核验;
	 * 旧版跨流水线多 job 状态缺少早期 job 的独立流水线记录时,只核验已明确归属流水线的 job(避免升级瞬间误杀在途旧批),
	 * 但若完全没有任何流水线记录仍判异常。
	 *
	 * @returns 核验通过时返回 undefined,存在缺失或错配时返回冲突说明
	 */
	private async verifyPlayedJobsOnGitlab(
		project: ProjectConfig,
		played: Record<string, number>,
		playedPipelines: Record<string, number>,
		fallbackPipelineId?: number,
	): Promise<string | undefined> {
		const entries = Object.entries(played);
		if (entries.length === 0) return undefined;
		const hasAnyPipeline = Object.keys(playedPipelines).length > 0 || fallbackPipelineId !== undefined;
		if (!hasAnyPipeline) {
			const [firstJob, firstId] = entries[0] as [string, number];
			return `job ${firstJob}(id ${firstId}) 缺少对应的流水线 ID`;
		}
		const jobsByPipeline = new Map<number, Job[]>();
		for (const [jobName, jobId] of entries) {
			const pid = playedPipelines[jobName] ?? (entries.length === 1 ? fallbackPipelineId : undefined);
			if (pid === undefined) continue;
			let jobs = jobsByPipeline.get(pid);
			if (!jobs) {
				jobs = await this.childJobs(project, pid);
				jobsByPipeline.set(pid, jobs);
			}
			const found = jobs.find((item) => item.id === jobId);
			if (!found) return `流水线 ${pid} 中未找到已记录的 job ${jobName}(id ${jobId})`;
			if (found.name !== jobName)
				return `流水线 ${pid} 中 job id ${jobId} 实际名称为 ${found.name},与记录的 ${jobName} 不一致`;
		}
		return undefined;
	}

	private async stepMerge(
		project: ProjectConfig,
		mr: MergeRequest,
		state: PanelState,
		extraFacts: string[] = [],
	): Promise<void> {
		const now = this.now().toISOString();
		if (mr.state === "merged" && mr.mergeCommitSha) {
			// 若已手工合并但仍有未豁免的前置依赖未达标,保留合并记录并挂起部署,避免抢先上线
			const declaredDeps = this.activeDeclaredDeps(state);
			if (declaredDeps.length > 0) {
				const depEval = await this.evaluateDependencies(declaredDeps);
				if (depEval.abnormal.length > 0 || depEval.pending.length > 0) {
					await this.update(project, mr.iid, (current) => ({
						...current,
						mergeCommitSha: mr.mergeCommitSha,
						mergedAt: current.mergedAt ?? now,
					}));
					await this.postponeForDeps(project, [mr.iid], declaredDeps, depEval);
					return;
				}
			}
			// 审批人已手工合并:直接进入上线
			await this.update(project, mr.iid, (current) => ({
				...current,
				status: "deploying",
				mergeCommitSha: mr.mergeCommitSha,
				mergedAt: now,
				result: resultLine(now, "🔀", "MR 已被手工合并,继续上线"),
			}));
			return;
		}
		if (mr.state !== "opened" || !state.approved) {
			await this.fail(project, [mr.iid], "MR 不是打开状态或缺少批准记录,停止上线");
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
			...(testMerges.length > 0 ? [`源分支混入 ${project.testBranch} 分支提交:${testMerges.join(";")}`] : []),
			...mergeabilityChecks(mr)
				.filter((check) => check.level === "block")
				.map((check) => check.text),
		];
		if (hardBlock.length > 0) {
			await this.block(project, mr, hardBlock.join(";"));
			return;
		}

		let outcome = false;
		const paths = await this.changedPaths(ref, mr.iid);
		const crossFacts = await this.crossRepoActiveFacts(project, mr);
		const hadSession = Boolean(state.sessionId ?? this.mrSessions.get(this.keyOf(project.path, mr.iid)));
		await this.runAgentStage(
			"pre-merge",
			project,
			mr,
			state.jobs,
			paths,
			[...analysisFacts(mr, state), ...crossFacts, ...extraFacts],
			{
				merge: async () => {
					const message = await this.guardedMerge(project, mr.iid);
					outcome = true;
					return message;
				},
				defer: async (minutes, reason, recovery) => {
					outcome = true;
					return this.defer(project, [mr.iid], minutes, reason, recovery);
				},
				deferUntil: async (input) => {
					const message = await this.deferUntil(project, [mr.iid], input.at, input.reason, input.recovery);
					outcome = true;
					return message;
				},
				waitUntil: async (input) => {
					const message = await this.waitUntil(project, [mr.iid], input);
					outcome = true;
					return message;
				},
				waitMr: async (input) => {
					const message = await this.waitMr(project, [mr.iid], input);
					outcome = true;
					return message;
				},
				block: async (reason) => {
					outcome = true;
					await this.block(project, mr, reason);
					return "已拦截";
				},
			},
			[],
			{
				sessionId: this.sessionIdFor(project.path, mr.iid, state),
				continuingSession: hadSession,
				mergeOnly: state.mergeOnly,
			},
		);
		if (!outcome && (await this.load(project, mr.iid)).state?.status === "queued") {
			await this.fail(project, [mr.iid], "agent 未给出合并结论,请审批人人工处理");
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
		// 合并前再次核验跨仓前置依赖,关闭 stepMerge 执行期间新增依赖或上游转异常的 TOCTOU 窗口
		let checkedDeps = this.activeDeclaredDeps(state);
		if (checkedDeps.length > 0) {
			const depEval = await this.evaluateDependencies(checkedDeps);
			if (depEval.abnormal.length > 0 || depEval.pending.length > 0) {
				await this.postponeForDeps(project, [iid], checkedDeps, depEval);
				return `前置依赖尚未达标(${formatDepWaitSummary(depEval)}),已挂起等待,未执行合并`;
			}
		}
		const sha = state.approved.sha;
		const tryLockMerging = () =>
			this.lock.push(async () => {
				const freshMr = await this.deps.gitlab.getMergeRequest(project.path, iid);
				const current = this.latestState(project.path, freshMr);
				if (!current || current.status !== "queued" || !current.approved) {
					throw new Error("当前状态已变化,不允许合并");
				}
				if (freshMr.state !== "opened" || freshMr.sha !== current.approved.sha) {
					throw new Error("MR 状态或提交已变化,不能合并");
				}
				const latestDeps = this.activeDeclaredDeps(current);
				if (!sameDepList(latestDeps, checkedDeps)) {
					return { changedDeps: latestDeps } as const;
				}
				await this.persist(project, freshMr, { ...current, status: "merging", sequence: current.sequence + 1 });
				return { changedDeps: undefined } as const;
			});
		const firstLock = await tryLockMerging();
		if (firstLock.changedDeps !== undefined) {
			checkedDeps = firstLock.changedDeps;
			if (checkedDeps.length > 0) {
				const depEval = await this.evaluateDependencies(checkedDeps);
				if (depEval.abnormal.length > 0 || depEval.pending.length > 0) {
					await this.postponeForDeps(project, [iid], checkedDeps, depEval);
					return `前置依赖已更新且尚未达标(${formatDepWaitSummary(depEval)}),已挂起等待,未执行合并`;
				}
			}
			const secondLock = await tryLockMerging();
			if (secondLock.changedDeps !== undefined) {
				throw new Error("前置依赖正在变更,本次取消合并并稍后重试");
			}
		}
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
		const mergedAt = this.now().toISOString();
		await this.update(project, iid, (current) => ({
			...current,
			status: "deploying",
			mergeCommitSha,
			mergedAt,
			result: resultLine(mergedAt, "🔀", `已合并,合并提交 ${mergeCommitSha.slice(0, 8)}`),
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
				// 中断前合并时刻没记下,以恢复时为准
				mergedAt: current.mergedAt ?? this.now().toISOString(),
			}));
		} else {
			await this.update(project, mr.iid, (current) => ({ ...current, status: "queued" }));
		}
	}

	private async stepDeploy(project: ProjectConfig, batch: BatchMember[]): Promise<void> {
		const ref = this.repoRef(project);
		const iids = batch.map(({ mr }) => mr.iid);
		const lead = batch.at(-1) as BatchMember;
		let jobs = batchJobs(lead.state);
		const shas = mergeCommits(batch);
		let state = lead.state;
		let allowInitialManualRetry = Boolean(state.retryPackageOnDeploy);
		if (!jobs.some((job) => state.played?.[job] !== undefined)) {
			await prepareRepo(this.deps.sandbox, ref);
			const first = jobs[0];
			const ready = first
				? await this.waitForPackage(project, shas, [first], { iids, allowInitialManualRetry })
				: "没有已批准的 job";
			allowInitialManualRetry = false;
			if (ready !== true) {
				await this.fail(project, iids, ready);
				return;
			}
			await this.runBatchStage(
				"pre-deploy",
				project,
				batch,
				await this.batchChangedPaths(ref, batch),
				[`合并提交:${shas.join("、")}`],
				{
					reorderJobs: (nextJobs, reason) => this.guardedReorderJobs(project, iids, nextJobs, reason, ["deploying"]),
					playJobs: () => this.guardedPlay(project, iids),
					defer: (minutes, reason, recovery) => this.defer(project, iids, minutes, reason, recovery),
					deferUntil: (input) => this.deferUntil(project, iids, input.at, input.reason, input.recovery),
					waitUntil: (input) => this.waitUntil(project, iids, input),
					waitMr: (input) => this.waitMr(project, iids, input),
					fail: async (reason) => {
						await this.fail(project, iids, reason);
						return "已终止";
					},
				},
			);
			const after = (await this.loadMembers(project, iids)).at(-1)?.state;
			// 推迟或终止时状态已离开 deploying,由上线线处理
			if (after?.status !== "deploying") return;
			// pre-deploy 可能通过 release_reorder_jobs 自愈重排了发布顺序,这里同步刷新后续逐个点击使用的 jobs
			jobs = batchJobs(after);
			if (!jobs.some((job) => after.played?.[job] !== undefined)) {
				await this.fail(project, iids, "agent 未给出上线结论,MR 已合并,请审批人人工点 job");
				return;
			}
			state = after;
		}

		// 逐个上线:最近点的 job 校验通过且新版副本就绪后才点下一个;任一失败即停止,后续 job 不再点击(AC7)
		for (;;) {
			const played = jobs.filter((job) => state.played?.[job] !== undefined);
			const last = played.at(-1) as string;
			const lastPipelineId = state.playedPipelines?.[last] ?? state.pipelineId;
			const result = await this.waitForDeploy(project, lastPipelineId, [last], { iids, shas });
			// 等待期间(含最后一次轮询、失败或超时前)审批人可能已人工终止或推迟;所有分支前统一复核状态,绝不覆盖人工状态
			const refreshed = (await this.loadMembers(project, iids)).at(-1)?.state;
			if (refreshed?.status !== "deploying") return;
			if (result.kind !== "done") {
				if (result.kind === "aborted") return;
				const facts =
					result.kind === "failed"
						? [
								`部署失败的 job:${result.jobs.map((job) => `${job.name}(id ${job.id})`).join("、")}`,
								...(result.retryNote ? [result.retryNote] : []),
								...(result.restoreWarning ? [`⚠️ 自动恢复原滚动策略失败:${result.restoreWarning},请人工核对并恢复`] : []),
							]
						: [result.reason ?? `部署超时:${last} 的 verify job 在时限内没有完成`];
				const skipped = jobs.filter((job) => !played.includes(job));
				if (skipped.length > 0) facts.push(`未点击的 job:${skipped.join("、")}`);
				await this.diagnoseAndFail(project, await this.loadMembers(project, iids), facts, { onlyWhenDeploying: true });
				return;
			}
			state = refreshed;
			jobs = batchJobs(state);
			const next = jobs.find((job) => !played.includes(job));
			if (!next) break;
			// 热切为只读试运行时立即停止继续点击后续 job,保留部署态交人工处理
			if (!this.deps.config().features.execute) return;
			const ready = await this.waitForPackage(project, shas, [next], { iids, allowInitialManualRetry });
			allowInitialManualRetry = false;
			if (ready !== true) {
				await this.fail(project, iids, ready, undefined, undefined, { onlyWhenDeploying: true });
				return;
			}
			if (!this.deps.config().features.execute) return;
			try {
				await this.guardedPlay(project, iids);
			} catch (error) {
				// guardedPlay 查询流水线期间若热切为只读试运行,保留 deploying 暂停态而不误判为点击失败
				if (error instanceof ReadOnlyExecutionError || !this.deps.config().features.execute) return;
				await this.fail(
					project,
					iids,
					`点击 ${next} 失败:${error instanceof Error ? error.message : String(error)}`,
					undefined,
					undefined,
					{
						onlyWhenDeploying: true,
					},
				);
				return;
			}
			const after = (await this.loadMembers(project, iids)).at(-1)?.state;
			if (after?.status !== "deploying") return;
			state = after;
		}
		await this.updateBatch(
			project,
			iids,
			(current) => ({
				...current,
				status: "observing",
				observeSince: this.now().toISOString(),
				retryPackageOnDeploy: undefined,
				strictRolloutGuard: undefined,
				result: resultLine(this.now().toISOString(), "👀", "部署校验全部通过,观察中"),
			}),
			undefined,
			[],
			(current) => current.status === "deploying",
		);
	}

	/**
	 * 受守卫的调整发布顺序:只允许重排尚未点击的已批准 job,严禁增减 job 或改动已点击 job
	 *
	 * @param project 仓库配置
	 * @param iids 批内成员 MR 编号
	 * @param nextJobs 目标完整 job 顺序
	 * @param reason 调整原因
	 * @param allowedStatuses 允许调整的当前状态列表
	 * @returns 给模型的结果说明
	 */
	private async guardedReorderJobs(
		project: ProjectConfig,
		iids: number[],
		nextJobs: string[],
		reason: string,
		allowedStatuses: readonly ReleaseStatus[],
	): Promise<string> {
		const batch = await this.loadMembers(project, iids);
		const lead = batch.at(-1);
		if (
			!lead ||
			batch.length !== iids.length ||
			batch.some(
				({ state }) =>
					!state.approved ||
					!allowedStatuses.includes(state.status) ||
					(state.status === "deploying" && !state.mergeCommitSha),
			)
		) {
			throw new Error("当前状态不允许调整发布顺序");
		}
		const currentJobs = batchJobs(lead.state);
		const approved = new Set(batch.flatMap(({ state }) => state.jobs.selected));
		const deduped = [...new Set(nextJobs)];
		if (deduped.length !== nextJobs.length) throw new Error("发布顺序包含重复 job");
		if (
			deduped.length === 0 ||
			deduped.length !== currentJobs.length ||
			deduped.some((name) => !currentJobs.includes(name) || !approved.has(name))
		) {
			throw new Error(`只能调整已批准 job 的先后顺序,不能增减任何 job(当前:${currentJobs.join(" → ")})`);
		}

		let played: Record<string, number> = {};
		if (batch.every(({ state }) => !!state.mergeCommitSha)) {
			const reconciled = reconcileBatchMembers(batch, currentJobs);
			if (!reconciled.ok) throw new Error(`批内状态冲突:${reconciled.conflict}`);
			played = reconciled.played;
		}
		const playedPrefix = currentJobs.filter((name) => played[name] !== undefined);
		if (playedPrefix.some((name, index) => deduped[index] !== name)) {
			throw new Error(`已点击过的 job(${playedPrefix.join(" → ")})顺序已锁定,只能重排尚未点击的 job`);
		}
		if (currentJobs.every((name, index) => deduped[index] === name)) {
			return `发布顺序已是 ${deduped.join(" → ")},无需调整`;
		}

		const cleanReason = compactText(reason);
		const now = this.now().toISOString();
		await this.updateBatch(project, iids, (current) => ({
			...current,
			// 保持每个成员自己已批准的精确 job 子集,仅同步相对顺序,并更新批次总顺序
			jobs: { ...current.jobs, selected: deduped.filter((name) => current.jobs.selected.includes(name)) },
			...(current.batch ? { batch: { ...current.batch, jobs: deduped } } : {}),
			result: resultLine(now, "🔀", `已调整发布顺序:${deduped.join(" → ")}${cleanReason ? `(${cleanReason})` : ""}`),
		}));
		return `已调整发布顺序为 ${deduped.join(" → ")};现在可直接调用 release_play_jobs 按新顺序发布`;
	}

	/**
	 * 受守卫的点 job:每次只点下一个
	 *
	 * 不变量:批内成员都已合并;全批对账无冲突且与 GitLab 核验一致;只在最新一条且包含全批合并提交的 prod 流水线里点;
	 * 只点成员批准时锁定的 job,按批次顺序逐个点;上一个 job 按其自身记录的流水线核验 verify 通过前不点下一个;
	 * 只点 manual 状态的 job,点完立即记账(含 per-job pipelineId),恢复后不会重复点。
	 *
	 * @param iids 批内成员,按合并顺序
	 */
	private async guardedPlay(project: ProjectConfig, iids: number[]): Promise<string> {
		const batch = await this.loadMembers(project, iids);
		const lead = batch.at(-1);
		if (
			!lead ||
			batch.length !== iids.length ||
			batch.some(({ state }) => state.status !== "deploying" || !state.mergeCommitSha)
		) {
			throw new Error("当前状态不允许点 job");
		}
		const state = lead.state;
		const selected = batchJobs(state);
		// 批次顺序来自签名状态,这里再核对一次:每个 job 都必须是某个成员批准时锁定的选择
		const approved = new Set(batch.flatMap(({ state: member }) => member.jobs.selected));
		if (selected.some((name) => !approved.has(name))) throw new Error("批次里有成员未批准的 job,拒绝点击");
		const reconciled = reconcileBatchMembers(batch, selected);
		if (!reconciled.ok) throw new Error(`批内状态冲突:${reconciled.conflict}`);
		const gitlabConflict = await this.verifyPlayedJobsOnGitlab(
			project,
			reconciled.played,
			reconciled.playedPipelines,
			reconciled.pipelineId,
		);
		if (gitlabConflict) throw new Error(`已点 job 与 GitLab 流水线核验不一致:${gitlabConflict}`);
		const next = selected.find((name) => reconciled.played[name] === undefined);
		if (!next) return "已批准的 job 都已点过";
		const previous = selected.filter((name) => reconciled.played[name] !== undefined).at(-1);
		if (previous) {
			const prevPipelineId = reconciled.playedPipelines[previous] ?? reconciled.pipelineId;
			const verify =
				prevPipelineId === undefined
					? { kind: "waiting" as const }
					: deployState(await this.childJobs(project, prevPipelineId), [previous]);
			if (verify.kind !== "done") throw new Error(`上一个 job ${previous} 的部署校验尚未通过,不能点下一个`);
		}
		const pipeline = await this.latestPipelineContaining(project, mergeCommits(batch));
		if (!pipeline) throw new Error("最新 prod 流水线还没包含本批合并,请调用 release_defer 稍后重试");
		const jobs = await this.childJobs(project, pipeline.id);
		const ready = packageState(jobs, [next]);
		if (ready.kind === "waiting") throw new Error("最新流水线尚未打包完成,请调用 release_defer 稍后重试");
		if (ready.kind === "failed") throw new Error(`流水线不可用:${ready.reason}`);
		const job = latestJobsByName(jobs).find((item) => item.name === next) as Job;
		if (!this.deps.config().features.execute) {
			throw new ReadOnlyExecutionError("当前处于只读试运行模式(features.execute=false),已阻断点击上线 job");
		}
		if (job.status === "manual") await this.deps.gitlab.playJob(project.path, job.id);
		const position = `${selected.indexOf(next) + 1}/${selected.length}`;
		const nextPlayed = { ...reconciled.played, [next]: job.id };
		const nextPlayedPipelines = { ...reconciled.playedPipelines, [next]: pipeline.id };
		await this.updateBatch(project, iids, (current) => ({
			...current,
			pipelineId: pipeline.id,
			played: nextPlayed,
			playedPipelines: nextPlayedPipelines,
			retryPackageOnDeploy: undefined,
			result: resultLine(this.now().toISOString(), "🚀", `已点击 ${next}(${position}),等待部署校验`),
		}));
		return `已点击 ${next}(流水线 ${pipeline.id},${position});后续 job 会在它部署校验通过后由服务依次点击`;
	}

	private async stepObserve(project: ProjectConfig, batch: BatchMember[]): Promise<void> {
		const config = this.deps.config();
		const iids = batch.map(({ mr }) => mr.iid);
		const state = (batch.at(-1) as BatchMember).state;
		const since = state.observeSince ? Date.parse(state.observeSince) : this.now().getTime();
		const remaining = since + config.observeMinutes * 60_000 - this.now().getTime();
		if (remaining > 0) await this.sleep(remaining);

		let report: ResultReport | undefined;
		const stageResult = await this.runBatchStage(
			"observe",
			project,
			batch,
			[],
			[
				`部署已通过 verify,已点 job:${batchJobs(state).join(" → ")}`,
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
			await this.fail(
				project,
				iids,
				report.diagnosis ? `${report.summary}:${report.diagnosis}` : report.summary,
				undefined,
				stageResult.evidence,
			);
			return;
		}
		await this.finishDone(project, batch, report?.summary ?? "部署校验通过,agent 未完成线上观察,请提单人自行验证");
	}

	private async finishDone(project: ProjectConfig, batch: BatchMember[], summary: string): Promise<void> {
		await this.updateBatch(
			project,
			batch.map(({ mr }) => mr.iid),
			(current) => ({
				...current,
				status: "done",
				result: resultLine(this.now().toISOString(), "✅", `已上线:${summary}`),
			}),
			"done",
			[summary],
		);
		await this.labelWorkorders(batch);
		this.schedulePostDoneSpecTidy(project, batch);
	}

	/** 仅合并不部署批次合并完成后直接收口:跳过打包、点 job 与观察,通知结果并照常给关联工单打标 */
	private async finishMergeOnlyDone(project: ProjectConfig, batch: BatchMember[]): Promise<void> {
		const summary = `已合并到 ${project.targetBranch}(仅合并不部署,未触发服务发布与线上观察)`;
		await this.updateBatch(
			project,
			batch.map(({ mr }) => mr.iid),
			(current) => ({
				...current,
				status: "done",
				result: resultLine(this.now().toISOString(), "✅", summary),
			}),
			"done",
			[summary],
		);
		await this.labelWorkorders(batch);
		this.schedulePostDoneSpecTidy(project, batch);
	}

	/** 幂等给本批 MR 关联的工单打上「已上线」标签(同一张工单只打一次) */
	private async labelWorkorders(batch: BatchMember[]): Promise<void> {
		const config = this.deps.config();
		if (!config.workorders) return;
		const issues = new Set<number>();
		for (const { mr } of batch) {
			for (const iid of extractWorkorderIids(extractPanel(mr.description).rest, config.workorders.project)) {
				issues.add(iid);
			}
		}
		for (const iid of issues) {
			try {
				await this.deps.gitlab.addIssueLabels(config.workorders.project, iid, [config.workorders.deployedLabel]);
			} catch (error) {
				console.warn(`[release-agent] 工单 #${iid} 打标失败:`, error instanceof Error ? error.message : error);
			}
		}
	}

	private async diagnoseAndFail(
		project: ProjectConfig,
		batch: BatchMember[],
		facts: string[],
		options?: { onlyWhenDeploying?: boolean },
	): Promise<void> {
		let report: ResultReport | undefined;
		const stageResult = await this.runBatchStage("observe", project, batch, [], facts, {
			reportResult: async (value) => {
				report = value;
				return "已记录上线结果";
			},
		});
		const diagnosis = report?.diagnosis ?? report?.summary ?? "agent 未给出诊断";
		await this.fail(
			project,
			batch.map(({ mr }) => mr.iid),
			`${facts.join(";")}。诊断:${diagnosis}`,
			undefined,
			stageResult.evidence,
			options,
		);
	}

	/**
	 * 等最新且包含全批合并的 prod 流水线把指定 job 打包到可点状态
	 *
	 * 合并后要先等父流水线生成子流水线,期间子流水线 job 为空,按等待处理;
	 * 打包阶段遇到基础设施/网络瞬态故障时,对单个 job 名自动重试最多 MAX_TRANSIENT_PACKAGE_RETRIES 次;
	 * 人工触发「重试上线」进入本轮等待时,额外允许对每个失败的打包 job 主动重跑一次。
	 */
	private async waitForPackage(
		project: ProjectConfig,
		mergeCommitShas: string[],
		jobs: string[],
		options?: { iids?: number[]; allowInitialManualRetry?: boolean },
	): Promise<true | string> {
		const deadline = this.now().getTime() + this.timings.packageTimeoutMs;
		const manualRetriedNames = new Set<string>();
		const transientRetries = new Map<string, number>();
		const retriedJobIds = new Set<number>();
		while (this.now().getTime() <= deadline) {
			const pipeline = await this.latestPipelineContaining(project, mergeCommitShas);
			if (pipeline) {
				const ready = packageState(await this.childJobs(project, pipeline.id), jobs);
				if (ready.kind === "ready") return true;
				if (ready.kind === "failed") {
					const failedJob = ready.failedJob;
					if (failedJob && failedJob.status === "failed" && !retriedJobIds.has(failedJob.id)) {
						// 路径 1: 人工触发「重试上线」时对当前失败的打包 job 主动重跑一次(不限日志错误特征)
						if (options?.allowInitialManualRetry && !manualRetriedNames.has(failedJob.name)) {
							try {
								const retried = await this.deps.gitlab.retryJob(project.path, failedJob.id);
								manualRetriedNames.add(failedJob.name);
								retriedJobIds.add(failedJob.id);
								const message = `已按重试上线指令重跑打包 job ${failedJob.name}(#${failedJob.id} → #${retried.id})`;
								console.info(`[release-agent] ${project.path} ${message}`);
								await this.updateDeployProgress(project, options.iids, message);
								await this.sleep(this.timings.pollMs);
								continue;
							} catch (error) {
								return `prod 流水线不可用:${ready.reason}(重跑打包 job 失败:${error instanceof Error ? error.message : String(error)})`;
							}
						}
						// 路径 2: 常规部署遇到基础设施/网络瞬态故障时自动重试(单个 job 名上限 MAX_TRANSIENT_PACKAGE_RETRIES 次)
						const attempts = transientRetries.get(failedJob.name) ?? 0;
						if (attempts < MAX_TRANSIENT_PACKAGE_RETRIES) {
							let trace = "";
							try {
								trace = await this.deps.gitlab.getJobTrace(project.path, failedJob.id);
							} catch (error) {
								console.warn(
									`[release-agent] 读取打包 job ${failedJob.name}(#${failedJob.id}) 日志失败,跳过自动重试:`,
									error instanceof Error ? error.message : error,
								);
							}
							if (isTransientPackageError(trace)) {
								const nextAttempt = attempts + 1;
								try {
									const retried = await this.deps.gitlab.retryJob(project.path, failedJob.id);
									transientRetries.set(failedJob.name, nextAttempt);
									retriedJobIds.add(failedJob.id);
									const message = `打包 job ${failedJob.name}(#${failedJob.id}) 遇瞬态故障,已自动重试(第 ${nextAttempt}/${MAX_TRANSIENT_PACKAGE_RETRIES} 次,新 job #${retried.id})`;
									console.info(`[release-agent] ${project.path} ${message}`);
									await this.updateDeployProgress(project, options?.iids, message);
									await this.sleep(this.timings.pollMs);
									continue;
								} catch (error) {
									return `prod 流水线不可用:${ready.reason}(自动重试打包 job 失败:${error instanceof Error ? error.message : String(error)})`;
								}
							}
						}
					}
					const retriedCount = failedJob ? (transientRetries.get(failedJob.name) ?? 0) : 0;
					const suffix = retriedCount > 0 ? `(已自动重试 ${retriedCount} 次仍失败)` : "";
					return `prod 流水线不可用:${ready.reason}${suffix}`;
				}
			}
			await this.sleep(this.timings.pollMs);
		}
		return "等待 prod 流水线打包超时";
	}

	/** 尽力把打包重试进度同步到部署中的批次面板与值班台活动流,失败仅记日志不阻断主流程 */
	private async updateDeployProgress(
		project: ProjectConfig,
		iids: number[] | undefined,
		message: string,
	): Promise<void> {
		if (!iids || iids.length === 0) return;
		try {
			await this.lock.push(async () => {
				const now = this.now().toISOString();
				for (const iid of iids) {
					const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
					const state = this.latestState(project.path, mr);
					if (!state || state.status !== "deploying") continue;
					await this.persist(project, mr, {
						...state,
						result: resultLine(now, "🔁", message),
						sequence: state.sequence + 1,
					});
				}
			});
		} catch (error) {
			console.warn("[release-agent] 更新打包重试进度面板失败:", error instanceof Error ? error.message : error);
		}
	}

	/**
	 * 等指定 job 的部署校验结果;登记了滚动发布自动处理的 job 每次轮询顺带检查是否卡在 Pending,
	 * 并在 CI verify 提前通过时继续核对 ACK 新版副本实际就绪数,就绪或退出前自动条件恢复原滚动策略
	 *
	 * @param batch 批内成员与合并提交;给出时才做滚动发布自动处理与新版就绪核验
	 */
	private async waitForDeploy(
		project: ProjectConfig,
		pipelineId: number | undefined,
		jobs: string[],
		batch?: { iids: number[]; shas: string[] },
	): Promise<
		| { kind: "done" }
		| { kind: "failed"; jobs: Job[]; restoreWarning?: string; retryNote?: string }
		| { kind: "timeout"; reason?: string }
		| { kind: "aborted" }
	> {
		if (pipelineId === undefined) return { kind: "failed", jobs: [] };
		const rollout = batch ? await this.rolloutTarget(project, pipelineId, jobs, batch) : undefined;
		const deadline = this.now().getTime() + this.timings.deployTimeoutMs;
		let confirmedInProgress = false;
		let verifyDone = false;
		let readyAwaitingRestore = false;
		let pendingRestoreError: string | undefined;
		let lastAssessment: RolloutAssessment | undefined;
		let lastProgressMessage: string | undefined;
		const tracker = { switchAttempts: 0, observedTemporary: false, switchFailed: false };
		const verifyNames = new Set(jobs.map(verifyJobName).filter((name, index) => name !== jobs[index]));
		const verifyRetries = new Map<string, number>();
		const retriedVerifyJobIds = new Set<number>();
		let pendingRetriedCheck = false;

		// 重启携带未恢复临时策略、存在历史 rollout 记录(如 !1155)或人工触发「重试上线」重进部署(含跨点 job 重启)时,
		// 首轮即锁定新版就绪守卫,绝不因首轮 Workbench 瞬态超时或重建间隙提前 fail-open 跳过自愈
		if (rollout && this.deps.ack) {
			try {
				const initialMembers = await this.loadMembers(project, rollout.iids);
				const shouldLockGuard = initialMembers.some(({ state }) => {
					const memberRollout = state.rollout?.deployment === rollout.entry.deployment ? state.rollout : undefined;
					return (
						Boolean(memberRollout?.strategy && !memberRollout.strategy.restoredAt) ||
						Boolean(memberRollout?.deleted && memberRollout.deleted.length > 0) ||
						Boolean(state.retryPackageOnDeploy) ||
						Boolean(state.strictRolloutGuard)
					);
				});
				if (shouldLockGuard) {
					confirmedInProgress = true;
				}
			} catch (error) {
				console.warn(
					`[release-agent] 预检 ${rollout.entry.namespace}/${rollout.entry.deployment} 批次滚动状态失败:`,
					error instanceof Error ? error.message : error,
				);
			}
		}

		while (this.now().getTime() <= deadline || pendingRetriedCheck) {
			const finalRetriedCheck = pendingRetriedCheck;
			pendingRetriedCheck = false;
			const childJobs = await this.childJobs(project, pipelineId);
			const result = deployState(childJobs, jobs);
			if (result.kind === "failed") {
				const failedJobs = latestJobsByName(childJobs).filter((job) => result.jobs.includes(job.name));
				let failedSnapshot: RolloutSnapshot | undefined;
				let retryNote: string | undefined;
				const canAttemptVerifyRetry =
					Boolean(rollout && this.deps.ack && this.deps.config().features.execute) &&
					failedJobs.length > 0 &&
					failedJobs.every(
						(job) =>
							verifyNames.has(job.name) &&
							job.status === "failed" &&
							!retriedVerifyJobIds.has(job.id) &&
							(verifyRetries.get(job.name) ?? 0) < MAX_ROLLOUT_VERIFY_RETRIES,
					);
				if (canAttemptVerifyRetry && rollout && this.deps.ack) {
					try {
						failedSnapshot = await this.deps.ack.rolloutSnapshot(rollout.entry.namespace, rollout.entry.deployment);
					} catch (error) {
						console.warn(
							`[release-agent] 校验失败后读取 ${rollout.entry.namespace}/${rollout.entry.deployment} 滚动现场失败,跳过自动重跑校验:`,
							error instanceof Error ? error.message : error,
						);
					}
					const retryPlan = failedSnapshot
						? planRolloutVerifyRetry({
								deployment: rollout.entry.deployment,
								replicas: failedSnapshot.replicas,
								pods: failedSnapshot.pods,
								marker: rollout.marker,
							})
						: undefined;
					if (retryPlan) {
						// 重跑前复核批次仍处于 deploying、未临近超时且未热切为只读试运行,避免覆盖审批人手动中止或跳过策略恢复
						let members: BatchMember[] | undefined;
						try {
							members = await this.loadMembers(project, rollout.iids);
						} catch (error) {
							retryNote = `检测到 ${rollout.entry.namespace}/${rollout.entry.deployment} ${retryPlan.reason},但重跑前复核批次状态失败:${error instanceof Error ? error.message : String(error)}`;
							console.warn(`[release-agent] ${project.path} ${retryNote}`);
						}
						if (members) {
							if (members.some((member) => member.state.status !== "deploying")) {
								await this.restoreRolloutStrategyIfNeeded(project, rollout, "上线状态已变更", {
									preloadedSnapshot: failedSnapshot,
									clearIfUnapplied: tracker.switchFailed && !tracker.observedTemporary,
								});
								return { kind: "aborted" };
							}
							const nowMs = this.now().getTime();
							const hasRetryWindow = nowMs < deadline && nowMs + this.timings.pollMs <= deadline;
							if (!hasRetryWindow) {
								retryNote = `检测到 ${rollout.entry.namespace}/${rollout.entry.deployment} ${retryPlan.reason},但已接近部署等待上限,跳过自动重跑只读校验`;
								console.info(`[release-agent] ${project.path} ${retryNote}`);
							} else if (this.deps.config().features.execute) {
								let allRetried = true;
								for (const failedJob of failedJobs) {
									const nextAttempt = (verifyRetries.get(failedJob.name) ?? 0) + 1;
									try {
										const retried = await this.deps.gitlab.retryJob(project.path, failedJob.id);
										verifyRetries.set(failedJob.name, nextAttempt);
										retriedVerifyJobIds.add(failedJob.id);
										confirmedInProgress = true;
										lastAssessment = retryPlan.assessment;
										const progress = `部署校验 ${failedJob.name}(#${failedJob.id}) 提前失败,ACK 核实 ${rollout.entry.namespace}/${rollout.entry.deployment} ${retryPlan.reason},已自动重跑只读校验(第 ${nextAttempt}/${MAX_ROLLOUT_VERIFY_RETRIES} 次,新 job #${retried.id})`;
										console.info(`[release-agent] ${project.path} ${progress}`);
										lastProgressMessage = progress;
										await this.updateDeployProgress(project, rollout.iids, progress);
									} catch (error) {
										allRetried = false;
										retryNote = `检测到 ${rollout.entry.namespace}/${rollout.entry.deployment} ${retryPlan.reason},但自动重跑只读 ${failedJob.name} 失败:${error instanceof Error ? error.message : String(error)}`;
										console.warn(`[release-agent] ${project.path} ${retryNote}`);
										break;
									}
								}
								if (allRetried) {
									// 按剩余部署预算收敛休眠时长,并保留一次兜底核对,防止重跑接口及面板写回耗时导致休眠越过 deadline 漏查重跑结果
									pendingRetriedCheck = true;
									const remainingMs = deadline - this.now().getTime();
									const sleepMs = Math.min(this.timings.pollMs, Math.max(0, remainingMs));
									if (sleepMs > 0) await this.sleep(sleepMs);
									continue;
								}
							}
						}
					}
				}
				if (!retryNote) {
					const retriedItems = failedJobs
						.map((job) => ({ name: job.name, count: verifyRetries.get(job.name) ?? 0 }))
						.filter((item) => item.count > 0);
					if (retriedItems.length > 0) {
						const summary = retriedItems.map((item) => `${item.name} 已自动重跑 ${item.count} 次仍失败`).join("、");
						const reachedLimit = retriedItems.every((item) => item.count >= MAX_ROLLOUT_VERIFY_RETRIES);
						retryNote = reachedLimit
							? `只读校验自愈重试已达上限(${summary})`
							: `只读校验自动重跑已停止(${summary},当前状态不再满足安全重跑条件)`;
					}
				}
				let restoreWarning: string | undefined;
				if (rollout && this.deps.ack) {
					const restored = await this.restoreRolloutStrategyIfNeeded(project, rollout, "部署校验失败", {
						...(failedSnapshot ? { preloadedSnapshot: failedSnapshot } : {}),
						clearIfUnapplied: tracker.switchFailed && !tracker.observedTemporary,
					});
					if (restored.kind === "failed" || restored.kind === "skipped_readonly") {
						restoreWarning = restored.reason;
					}
				}
				return {
					kind: "failed",
					jobs: failedJobs,
					...(retryNote ? { retryNote } : {}),
					...(restoreWarning ? { restoreWarning } : {}),
				};
			}
			if (result.kind === "done") verifyDone = true;
			if (!rollout || !this.deps.ack) {
				if (result.kind === "done") return { kind: "done" };
				await this.sleep(this.timings.pollMs);
				continue;
			}

			// waiting 与 done 分支统一走同一份 ACK 快照评估,避免 verify 期间已观测到的未就绪状态在 verify 通过后丢失
			const { entry, marker, iids } = rollout;
			let snapshot: RolloutSnapshot | undefined;
			try {
				snapshot = await this.deps.ack.rolloutSnapshot(entry.namespace, entry.deployment);
			} catch (error) {
				console.warn(
					`[release-agent] 读取 ${entry.namespace}/${entry.deployment} 滚动发布现场失败:`,
					error instanceof Error ? error.message : error,
				);
				// 从未确认过新版未就绪(且非重试/未携带策略 WAL)时保持既有降级策略,不因 Workbench 故障阻塞部署校验;
				// 一旦已锁定新版就绪守卫,绝不因后续瞬态读取失败提前放行进入观察期
				if (result.kind === "done" && !confirmedInProgress) return { kind: "done" };
			}

			if (snapshot) {
				const assessment = assessRolloutStatus({
					deployment: entry.deployment,
					replicas: snapshot.replicas,
					pods: snapshot.pods,
					marker,
				});
				if (
					result.kind === "done" &&
					(assessment.state === "complete" || (assessment.state === "inconclusive" && !confirmedInProgress))
				) {
					const restoreOutcome = await this.restoreRolloutStrategyIfNeeded(
						project,
						rollout,
						assessment.state === "complete" ? "新版副本已全量就绪" : "未发现活跃旧滚动",
						{
							preloadedSnapshot: snapshot,
							clearIfUnapplied: tracker.switchFailed && !tracker.observedTemporary,
							updateDeployResult: true,
						},
					);
					if (
						restoreOutcome.kind === "noop" ||
						restoreOutcome.kind === "restored" ||
						restoreOutcome.kind === "cleared_unapplied" ||
						restoreOutcome.kind === "skipped_conflict"
					) {
						return { kind: "done" };
					}
					if (restoreOutcome.kind === "skipped_readonly") return { kind: "aborted" };
					// 恢复遇 Workbench 瞬态失败:留在部署轮询内重试至 deadline,绝不带临时 0/1 策略放行
					confirmedInProgress = true;
					readyAwaitingRestore = assessment.state === "complete";
					pendingRestoreError = restoreOutcome.reason;
					const retryMessage = `新版副本已全量就绪,恢复 ${entry.namespace}/${entry.deployment} 原滚动策略失败,稍后自动重试`;
					if (retryMessage !== lastProgressMessage) {
						lastProgressMessage = retryMessage;
						await this.updateDeployProgress(project, iids, retryMessage);
					}
					const members = await this.loadMembers(project, iids);
					if (members.some((member) => member.state.status !== "deploying")) return { kind: "aborted" };
					await this.sleep(this.timings.pollMs);
					continue;
				}
				if (assessment.state === "in_progress") {
					confirmedInProgress = true;
					readyAwaitingRestore = false;
					lastAssessment = assessment;
				}
				const recoverOutcome = await this.recoverRollout(project, rollout, snapshot, tracker);
				if (recoverOutcome === "aborted") {
					await this.restoreRolloutStrategyIfNeeded(project, rollout, "上线状态已变更", {
						preloadedSnapshot: snapshot,
						clearIfUnapplied: tracker.switchFailed && !tracker.observedTemporary,
					});
					return { kind: "aborted" };
				}
				if (result.kind === "done" && recoverOutcome === "noop" && lastAssessment) {
					const progressMessage = formatRolloutWaitProgress(
						entry.namespace,
						entry.deployment,
						lastAssessment,
						tracker.observedTemporary,
					);
					if (progressMessage !== lastProgressMessage) {
						lastProgressMessage = progressMessage;
						await this.updateDeployProgress(project, iids, progressMessage);
					}
				}
			} else {
				// 无论 waiting 还是 done,只要快照读取失败就复核批次是否已被人工中止/推迟,及时释放同仓串行队列
				const members = await this.loadMembers(project, iids);
				if (members.some((member) => member.state.status !== "deploying")) {
					await this.restoreRolloutStrategyIfNeeded(project, rollout, "上线状态已变更", {
						clearIfUnapplied: tracker.switchFailed && !tracker.observedTemporary,
					});
					return { kind: "aborted" };
				}
			}
			if (finalRetriedCheck && this.now().getTime() >= deadline) break;
			await this.sleep(this.timings.pollMs);
		}

		let restoreWarning: string | undefined;
		if (rollout && this.deps.ack) {
			const restored = await this.restoreRolloutStrategyIfNeeded(
				project,
				rollout,
				readyAwaitingRestore ? "新版副本已全量就绪(超时收口恢复)" : "部署等待超时",
				{
					clearIfUnapplied: tracker.switchFailed && !tracker.observedTemporary,
					updateDeployResult: readyAwaitingRestore,
				},
			);
			if (
				readyAwaitingRestore &&
				verifyDone &&
				(restored.kind === "noop" ||
					restored.kind === "restored" ||
					restored.kind === "cleared_unapplied" ||
					restored.kind === "skipped_conflict")
			) {
				return { kind: "done" };
			}
			if (restored.kind === "skipped_readonly" && readyAwaitingRestore) return { kind: "aborted" };
			if (restored.kind === "failed" || restored.kind === "skipped_readonly") {
				restoreWarning = restored.reason;
			}
		}

		if (readyAwaitingRestore && rollout) {
			const { entry } = rollout;
			return {
				kind: "timeout",
				reason: `新版副本已全量就绪,但自动恢复 ${entry.namespace}/${entry.deployment} 原滚动策略失败:${restoreWarning ?? pendingRestoreError ?? "未知错误"},请人工核对并恢复滚动策略`,
			};
		}
		const warningSuffix = restoreWarning ? `;⚠️ 自动恢复原滚动策略失败(${restoreWarning}),请人工核对并恢复` : "";
		if (confirmedInProgress && rollout && lastAssessment) {
			const { entry } = rollout;
			const detail = `${entry.namespace}/${entry.deployment} 新版本当前 ${lastAssessment.newReady}/${lastAssessment.replicas} 副本就绪(${formatRolloutCounters(lastAssessment)})`;
			return {
				kind: "timeout",
				reason: verifyDone
					? `部署校验已通过,但 ${entry.namespace}/${entry.deployment} 新版本在时限内仅 ${lastAssessment.newReady}/${lastAssessment.replicas} 副本就绪(${formatRolloutCounters(lastAssessment)})${warningSuffix}`
					: `部署超时:${jobs.join("、")} 的 verify job 在时限内没有完成(${detail})${warningSuffix}`,
			};
		}
		if (restoreWarning) {
			return {
				kind: "timeout",
				reason: `部署超时:${jobs.join("、")} 的 verify job 在时限内没有完成${warningSuffix}`,
			};
		}
		return { kind: "timeout" };
	}

	/** 正在等校验的 job 是否登记了滚动发布自动处理;未登记、未配置 ACK 时返回 undefined */
	private async rolloutTarget(
		project: ProjectConfig,
		pipelineId: number,
		jobs: string[],
		batch: { iids: number[]; shas: string[] },
	): Promise<RolloutTarget | undefined> {
		const config = this.deps.config();
		const entry = config.rolloutRecovery.find((item) => item.project === project.path && jobs.includes(item.job));
		if (!entry || !this.deps.ack || !config.ack) return undefined;
		// 新 Pod 的镜像来自实际点 job 的流水线提交(可能晚于本批合并);找不到流水线时退回本批最后一个合并提交
		const pipelines = await this.deps.gitlab.listPipelines(project.path, project.targetBranch);
		const sha = pipelines.find((pipeline) => pipeline.id === pipelineId)?.sha ?? batch.shas.at(-1);
		return sha ? { entry, marker: sha.slice(0, 8), iids: batch.iids } : undefined;
	}

	/**
	 * 滚动发布卡 Pending 时临时切换为 maxSurge=0/maxUnavailable=1 策略(PRD R18)
	 *
	 * 判定见 planRolloutStrategySwitch;先在状态锁内落盘原策略 WAL 再执行 ack.py set-strategy,
	 * 覆盖写前记账后重启与切换瞬态失败两类场景(按现网完整策略精确核对,绝不误认人工策略),
	 * 队列排队前经 beforeRun 复核 execute 开关与 deploying 状态,取消时按 appliedAt 精确撤销 WAL。
	 *
	 * @param preloadedSnapshot 由 waitForDeploy 刚读取的 ACK 快照,复用以减少 Workbench 串行调用
	 * @param tracker 本轮 waitForDeploy 内的尝试计数与切换观测状态
	 * @returns `"acted"` 已尝试切策略 / `"aborted"` 批次已离开 deploying / `"noop"` 无需动作
	 */
	private async recoverRollout(
		project: ProjectConfig,
		target: RolloutTarget,
		preloadedSnapshot: RolloutSnapshot,
		tracker: { switchAttempts: number; observedTemporary: boolean; switchFailed: boolean },
	): Promise<"acted" | "aborted" | "noop"> {
		const ack = this.deps.ack;
		const config = this.deps.config();
		if (!ack || !config.ack || !config.features.execute) return "noop";
		const { entry, marker, iids } = target;
		let loaded: BatchMember[];
		let lead: BatchMember | undefined;
		let existing: RolloutRecord | undefined;
		try {
			loaded = await this.loadMembers(project, iids);
			lead = loaded.at(-1);
			if (!lead) return "noop";
			if (loaded.some((member) => member.state.status !== "deploying")) return "aborted";
			const reconciled = reconcileBatchMembers(loaded, batchJobs(lead.state));
			const rolloutState = reconciled.ok ? reconciled.rollout : lead.state.rollout;
			existing = rolloutState?.deployment === entry.deployment ? rolloutState : undefined;
		} catch (error) {
			console.warn(
				`[release-agent] 读取 ${entry.namespace}/${entry.deployment} 批次滚动状态失败:`,
				error instanceof Error ? error.message : error,
			);
			return "noop";
		}

		const liveStrategy = preloadedSnapshot.strategy ?? defaultDeploymentStrategy();
		const activeStrategy = existing?.strategy && !existing.strategy.restoredAt ? existing.strategy : undefined;

		let strategyRecord: RolloutStrategyRecord;
		let recordedResult: string | undefined;

		if (activeStrategy) {
			if (sameRollingUpdateStrategy(liveStrategy, activeStrategy.temporary)) {
				tracker.observedTemporary = true;
				tracker.switchFailed = false;
				return "noop";
			}
			// 既不是原策略也不是临时策略,说明运维或外部已调整策略,绝不覆盖
			if (!sameRollingUpdateStrategy(liveStrategy, activeStrategy.original)) return "noop";
			// 现网仍为 original:覆盖 WAL 落盘后重启或上次切换未落地的场景,复核 Pod 条件并在上限内复用原 WAL 重试
			if (tracker.switchAttempts >= MAX_STRATEGY_SWITCH_ATTEMPTS) return "noop";
			const retryPlan = planRolloutStrategySwitch({
				deployment: entry.deployment,
				replicas: preloadedSnapshot.replicas,
				strategy: preloadedSnapshot.strategy,
				pods: preloadedSnapshot.pods,
				marker,
				pendingMinutes: entry.pendingMinutes,
				strategyRecord: activeStrategy,
				ignoreActiveStrategy: true,
				now: this.now().getTime(),
			});
			if (!retryPlan) return "noop";
			strategyRecord = activeStrategy;
		} else {
			if (tracker.switchAttempts >= MAX_STRATEGY_SWITCH_ATTEMPTS) return "noop";
			const plan = planRolloutStrategySwitch({
				deployment: entry.deployment,
				replicas: preloadedSnapshot.replicas,
				strategy: preloadedSnapshot.strategy,
				pods: preloadedSnapshot.pods,
				marker,
				pendingMinutes: entry.pendingMinutes,
				strategyRecord: existing?.strategy,
				now: this.now().getTime(),
			});
			if (!plan) return "noop";
			const at = this.now().toISOString();
			strategyRecord = {
				original: plan.original,
				temporary: plan.target,
				pending: plan.pending,
				appliedAt: at,
			};
			const origPair = formatStrategyPair(plan.original);
			const tempPair = formatStrategyPair(plan.target);
			const text = `新 Pod ${plan.pending} Pending 超过 ${entry.pendingMinutes} 分钟,已临时调整 ${entry.deployment} 滚动策略为 ${tempPair}(原 ${origPair})`;
			recordedResult = resultLine(at, "🔁", text);
			const recorded = await this.updateBatch(
				project,
				iids,
				(current) => {
					const currentRollout = current.rollout?.deployment === entry.deployment ? current.rollout : undefined;
					return {
						...current,
						rollout: {
							deployment: entry.deployment,
							...(currentRollout?.deleted?.length ? { deleted: currentRollout.deleted } : {}),
							strategy: strategyRecord,
						},
						result: recordedResult as string,
					};
				},
				undefined,
				[],
				(current) => current.status === "deploying",
			);
			if (!recorded) return "aborted";
		}

		tracker.switchAttempts++;
		const appliedAt = strategyRecord.appliedAt;
		const origPair = formatStrategyPair(strategyRecord.original);
		const tempPair = formatStrategyPair(strategyRecord.temporary);
		const text = `新 Pod ${strategyRecord.pending} Pending 超过 ${entry.pendingMinutes} 分钟,已临时调整 ${entry.deployment} 滚动策略为 ${tempPair}(原 ${origPair})`;
		try {
			const executed = await ack.setStrategy(
				{
					namespace: entry.namespace,
					deployment: entry.deployment,
					maxSurge: strategyRecord.temporary.maxSurge,
					maxUnavailable: strategyRecord.temporary.maxUnavailable,
				},
				{
					// 在共享 ACK 串行队列真正启动 ack.py 前再次核验 execute 开关与批次 deploying 状态
					beforeRun: async () => {
						if (!this.deps.config().features.execute) return false;
						const currentMembers = await this.loadMembers(project, iids);
						// 异步读取成员完成后紧邻命令启动再复核一次 execute,关闭热更新只读开关的异步竞态窗口
						if (!this.deps.config().features.execute) return false;
						return (
							currentMembers.length > 0 &&
							currentMembers.every(
								(member) =>
									member.state.status === "deploying" &&
									member.state.rollout?.deployment === entry.deployment &&
									member.state.rollout.strategy?.appliedAt === appliedAt &&
									!member.state.rollout.strategy.restoredAt,
							)
						);
					},
				},
			);
			if (!executed) {
				// 仅当 beforeRun 在启动 ack.py 之前取消执行时撤销本次未落地的策略 WAL,保留历史 deleted 且不覆盖审批人写入
				await this.revokeRolloutStrategyWal(project, iids, entry.deployment, appliedAt, recordedResult);
				const currentMembers = await this.loadMembers(project, iids);
				return currentMembers.some((member) => member.state.status !== "deploying") ? "aborted" : "noop";
			}
		} catch (error) {
			tracker.switchFailed = true;
			const reason = error instanceof Error ? error.message : String(error);
			console.warn(`[release-agent] 自动调整 ${entry.namespace}/${entry.deployment} 滚动策略失败:`, reason);
			await this.updateBatch(
				project,
				iids,
				(current) => ({
					...current,
					result: resultLine(
						this.now().toISOString(),
						"⚠️",
						`新 Pod ${strategyRecord.pending} 一直 Pending,自动调整滚动策略(${tempPair})失败:${reason.slice(0, 300)};继续等部署校验`,
					),
				}),
				undefined,
				[],
				(current) => current.status === "deploying",
			);
			return "acted";
		}

		tracker.observedTemporary = true;
		tracker.switchFailed = false;
		const latestConfig = this.deps.config();
		const approvers = latestConfig.approvers
			.map((id) => latestConfig.members[String(id)]?.dingtalkUserId)
			.filter((id): id is string => !!id);
		const { mr } = lead;
		await this.deps.notifier
			.send(
				buildMessage(
					"rollout",
					{
						project: project.path,
						iid: mr.iid,
						title: mr.title,
						webUrl: mr.webUrl,
						authorName: mr.authorName,
						statusUrl: mrStatusUrl(latestConfig.statusUrl, project.path, mr.iid),
						owner: `审批人 ${this.approverNames(latestConfig)}（已临时调整滚动策略，新版全量就绪后自动恢复）`,
					},
					[
						`${entry.namespace}/${entry.deployment}:${text}`,
						`滚动期间由 K8s 控制器原生逐个排流并保底 1 个 Ready 副本,完成后自动恢复为 ${origPair}`,
					],
					approvers,
				),
			)
			.catch((error: unknown) =>
				console.warn("[release-agent] 自动调整滚动策略通知发送失败:", error instanceof Error ? error.message : error),
			);
		return "acted";
	}

	/**
	 * 撤销尚未启动 ack.py 或确认未落地的策略切换 WAL(仅按 appliedAt 精准匹配,保留历史 deleted 且不覆盖审批人结果行)
	 */
	private async revokeRolloutStrategyWal(
		project: ProjectConfig,
		iids: number[],
		deployment: string,
		appliedAt: string,
		recordedResult?: string,
	): Promise<void> {
		await this.updateBatch(project, iids, (current) => {
			const rollout = current.rollout;
			if (
				!rollout ||
				rollout.deployment !== deployment ||
				rollout.strategy?.appliedAt !== appliedAt ||
				rollout.strategy.restoredAt
			) {
				return current;
			}
			const nextRollout = rollout.deleted?.length ? { deployment, deleted: rollout.deleted } : undefined;
			return {
				...current,
				rollout: nextRollout,
				...(recordedResult && current.result === recordedResult
					? { result: resultLine(this.now().toISOString(), "⏸️", "上线状态已变更,已取消待执行的滚动策略调整") }
					: {}),
			};
		});
	}

	/**
	 * 条件恢复 Deployment 原始滚动策略(三态核对:等于原策略幂等收口、等于临时策略执行恢复、等于第三策略保留现网记冲突)
	 *
	 * 所有写入均受 features.execute 开关守卫;写回严格按 appliedAt 核对记录归属,非 deploying 态绝不覆盖审批人写入的 status/result/recovery。
	 */
	private async restoreRolloutStrategyIfNeeded(
		project: ProjectConfig,
		target: { entry: Pick<RolloutRecoveryConfig, "namespace" | "deployment">; iids: number[] },
		triggerReason: string,
		options?: {
			preloadedSnapshot?: RolloutSnapshot;
			clearIfUnapplied?: boolean;
			updateDeployResult?: boolean;
			/** 后台恢复任务绑定调度时的 appliedAt,避免误处理新批次或新切换记录 */
			expectedAppliedAt?: string;
			/** 后台恢复任务要求批次仍处于非 deploying 态;若已重试上线重进 deploying 则立即放弃交由部署循环管理 */
			requireNonDeploying?: boolean;
		},
	): Promise<
		| { kind: "noop" }
		| { kind: "restored"; summary: string }
		| { kind: "cleared_unapplied" }
		| { kind: "skipped_conflict"; reason: string }
		| { kind: "skipped_readonly"; reason: string }
		| { kind: "failed"; reason: string }
	> {
		const ack = this.deps.ack;
		const config = this.deps.config();
		if (!ack || !config.ack) return { kind: "noop" };
		const { entry, iids } = target;
		let active: RolloutStrategyRecord | undefined;
		try {
			const loaded = await this.loadMembers(project, iids);
			const lead = loaded.at(-1);
			if (!lead) return { kind: "noop" };
			if (options?.requireNonDeploying && loaded.some((member) => member.state.status === "deploying")) {
				return { kind: "noop" };
			}
			const reconciled = reconcileBatchMembers(loaded, batchJobs(lead.state));
			const rolloutState = reconciled.ok ? reconciled.rollout : lead.state.rollout;
			if (rolloutState?.deployment === entry.deployment && rolloutState.strategy && !rolloutState.strategy.restoredAt) {
				if (options?.expectedAppliedAt && rolloutState.strategy.appliedAt !== options.expectedAppliedAt) {
					return { kind: "noop" };
				}
				active = rolloutState.strategy;
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.warn(`[release-agent] 读取 ${entry.namespace}/${entry.deployment} 策略恢复状态失败:`, reason);
			return { kind: "failed", reason: `读取批次策略状态失败:${reason}` };
		}
		if (!active) return { kind: "noop" };

		const origPair = formatStrategyPair(active.original);
		const tempPair = formatStrategyPair(active.temporary);
		if (!config.features.execute) {
			const reason = `只读试运行模式(features.execute=false),跳过恢复 ${entry.namespace}/${entry.deployment} 原滚动策略(${origPair})`;
			console.warn(`[release-agent] ${reason}`);
			return { kind: "skipped_readonly", reason };
		}

		let snapshot: RolloutSnapshot;
		try {
			snapshot = options?.preloadedSnapshot ?? (await ack.rolloutSnapshot(entry.namespace, entry.deployment));
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.warn(`[release-agent] 恢复前读取 ${entry.namespace}/${entry.deployment} 现网策略失败:`, reason);
			return { kind: "failed", reason: `读取现网策略失败:${reason}` };
		}

		const live = snapshot.strategy ?? defaultDeploymentStrategy();
		const appliedAt = active.appliedAt;
		const canCloseCurrent = (current: PanelState): boolean =>
			(!options?.requireNonDeploying || current.status !== "deploying") &&
			current.rollout?.deployment === entry.deployment &&
			current.rollout.strategy?.appliedAt === appliedAt &&
			!current.rollout.strategy.restoredAt;

		// 1. 现网已精确等于 original:未曾落地时撤销 WAL,否则幂等补写 restoredAt
		if (sameRollingUpdateStrategy(live, active.original)) {
			if (options?.clearIfUnapplied) {
				await this.revokeRolloutStrategyWal(project, iids, entry.deployment, appliedAt);
				return { kind: "cleared_unapplied" };
			}
			const restoredAt = this.now().toISOString();
			await this.updateBatch(project, iids, (current) => {
				if (!canCloseCurrent(current) || !current.rollout?.strategy) return current;
				return {
					...current,
					rollout: {
						...current.rollout,
						strategy: { ...current.rollout.strategy, restoredAt },
					},
				};
			});
			return { kind: "restored", summary: `现网已为原滚动策略 ${origPair}` };
		}

		// 2. 现网既不等于 original 也不等于 temporary:说明运维或外部已改写策略,保留现网不覆盖并记录冲突收口
		if (!sameRollingUpdateStrategy(live, active.temporary)) {
			const liveDesc = formatDeploymentStrategy(live);
			const skipReason = `现网策略为 ${liveDesc},非临时策略 ${tempPair}`;
			console.warn(`[release-agent] ${entry.namespace}/${entry.deployment} 恢复策略跳过(${skipReason}),保留现网不覆盖`);
			const restoredAt = this.now().toISOString();
			await this.updateBatch(project, iids, (current) => {
				if (!canCloseCurrent(current) || !current.rollout?.strategy) return current;
				return {
					...current,
					rollout: {
						...current.rollout,
						strategy: { ...current.rollout.strategy, restoredAt, restoreSkippedReason: skipReason },
					},
				};
			});
			return { kind: "skipped_conflict", reason: skipReason };
		}

		// 3. 现网精确等于 temporary:执行条件恢复回 original
		try {
			const executed = await ack.setStrategy(
				{
					namespace: entry.namespace,
					deployment: entry.deployment,
					maxSurge: active.original.maxSurge,
					maxUnavailable: active.original.maxUnavailable,
				},
				{
					// 在串行队列真正启动 ack.py 前复核 execute 开关、同条 WAL 仍未恢复,以及后台恢复未与重试部署冲突
					beforeRun: async () => {
						if (!this.deps.config().features.execute) return false;
						const currentMembers = await this.loadMembers(project, iids);
						if (!this.deps.config().features.execute) return false;
						if (options?.requireNonDeploying && currentMembers.some((member) => member.state.status === "deploying")) {
							return false;
						}
						return currentMembers.some(
							(member) =>
								member.state.rollout?.deployment === entry.deployment &&
								member.state.rollout.strategy?.appliedAt === appliedAt &&
								!member.state.rollout.strategy.restoredAt,
						);
					},
				},
			);
			if (!executed) {
				if (!this.deps.config().features.execute) {
					return {
						kind: "skipped_readonly",
						reason: `只读试运行模式(features.execute=false),已取消恢复 ${entry.namespace}/${entry.deployment} 原滚动策略(${origPair})`,
					};
				}
				return { kind: "noop" };
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.warn(`[release-agent] 自动恢复 ${entry.namespace}/${entry.deployment} 原滚动策略(${origPair})失败:`, reason);
			return { kind: "failed", reason };
		}

		const restoredAt = this.now().toISOString();
		const summary = `已恢复 ${entry.namespace}/${entry.deployment} 原滚动策略(${origPair},${triggerReason})`;
		await this.updateBatch(project, iids, (current) => {
			if (
				current.rollout?.deployment !== entry.deployment ||
				current.rollout.strategy?.appliedAt !== appliedAt ||
				current.rollout.strategy.restoredAt
			) {
				return current;
			}
			return {
				...current,
				rollout: {
					...current.rollout,
					strategy: { ...current.rollout.strategy, restoredAt },
				},
				...(options?.updateDeployResult && current.status === "deploying"
					? { result: resultLine(restoredAt, "🔁", summary) }
					: {}),
			};
		});
		console.info(`[release-agent] ${summary}`);
		return { kind: "restored", summary };
	}

	/**
	 * 锁外排队执行非部署态遗留临时滚动策略的条件恢复(用于重启对账、人工中止/推迟与人工收口)
	 *
	 * 绑定调度时刻的 appliedAt 与 requireNonDeploying,若排队期间批次经「重试上线」重进 deploying 则立即让位。
	 */
	private scheduleStrategyRestore(
		project: ProjectConfig,
		iids: number[],
		deployment: string,
		appliedAt: string,
		triggerReason: string,
	): void {
		const config = this.deps.config();
		const entry = config.rolloutRecovery.find((item) => item.project === project.path && item.deployment === deployment);
		if (!entry || !this.deps.ack || !config.ack) return;
		if (!config.features.execute) {
			console.warn(
				`[release-agent] 只读试运行模式(features.execute=false),跳过后台恢复 ${entry.namespace}/${entry.deployment} 滚动策略(${triggerReason})`,
			);
			return;
		}
		const key = `${project.path}#${deployment}#${appliedAt}#${iids.join(",")}`;
		if (this.pendingStrategyRestores.has(key)) return;
		this.pendingStrategyRestores.add(key);
		void this.rolloutRestoreLane.push(async () => {
			try {
				await this.restoreRolloutStrategyIfNeeded(project, { entry, iids }, triggerReason, {
					expectedAppliedAt: appliedAt,
					requireNonDeploying: true,
				});
			} finally {
				this.pendingStrategyRestores.delete(key);
			}
		});
	}

	// ---------- 状态变更 ----------

	private async resetToConfirm(project: ProjectConfig, iid: number, reason: string): Promise<void> {
		await this.update(project, iid, (current) => ({
			...current,
			status: "pending_confirm",
			confirmed: undefined,
			approved: undefined,
			batch: undefined,
			result: resultLine(this.now().toISOString(), "⚠️", reason),
		}));
	}

	/**
	 * 推迟若干分钟:合并前只推迟该 MR(它退出本批),合并后推迟整批
	 */
	private async defer(
		project: ProjectConfig,
		iids: number[],
		minutes: number,
		reason: string,
		recovery?: string,
	): Promise<string> {
		const clamped = Math.min(240, Math.max(1, Math.round(minutes)));
		const until = new Date(this.now().getTime() + clamped * 60_000);
		const cleanReason = compactText(reason);
		const cleanRecovery = normalizeRecovery(recovery, cleanReason);
		await this.postpone(project, iids, until, `推迟 ${clamped} 分钟:${cleanReason}`, undefined, cleanRecovery);
		return `已推迟到 ${until.toISOString()}`;
	}

	/**
	 * 推迟到指定时间(如「今晚 20:00 后再上」),作用范围同 defer
	 *
	 * @throws 时间不合法、不晚于现在或超过 MAX_DEFER_HOURS 时抛错,交给模型修正
	 */
	private async deferUntil(
		project: ProjectConfig,
		iids: number[],
		at: string,
		reason: string,
		recovery?: string,
	): Promise<string> {
		const until = Date.parse(at);
		if (Number.isNaN(until)) throw new Error("at 不是合法时间,请用带时区的 ISO 8601,如 2026-12-11T20:00:00+08:00");
		const now = this.now().getTime();
		if (until <= now) throw new Error("at 必须晚于当前时间");
		if (until - now > MAX_DEFER_HOURS * 3_600_000) throw new Error(`最多推迟到 ${MAX_DEFER_HOURS} 小时以后`);
		const iso = new Date(until).toISOString();
		const cleanReason = compactText(reason);
		const cleanRecovery = normalizeRecovery(recovery, cleanReason);
		await this.postpone(
			project,
			iids,
			new Date(until),
			`推迟到 ${shortTime(iso)}:${cleanReason}`,
			undefined,
			cleanRecovery,
		);
		return `已推迟到 ${iso}`;
	}

	/**
	 * 登记等待条件,作用范围同 defer
	 *
	 * 首次检查在一个间隔之后:agent 登记时刚确认过条件不满足。命令只在沙箱执行,只能做只读检查。
	 */
	private async waitUntil(
		project: ProjectConfig,
		iids: number[],
		input: {
			command: string;
			intervalMinutes: number;
			timeoutMinutes: number;
			reason: string;
			recovery?: string | undefined;
		},
	): Promise<string> {
		const command = input.command.trim();
		if (!command) throw new Error("command 不能为空");
		if (command.length > 2000) throw new Error("command 不能超过 2000 字符");
		const interval = Math.min(60, Math.max(1, Math.round(input.intervalMinutes)));
		const timeout = Math.min(24 * 60, Math.max(interval, Math.round(input.timeoutMinutes)));
		const now = this.now().getTime();
		const cleanReason = compactText(input.reason);
		const cleanRecovery = normalizeRecovery(input.recovery, cleanReason);
		const wait: WaitCondition = {
			command,
			intervalMinutes: interval,
			deadline: new Date(now + timeout * 60_000).toISOString(),
			reason: cleanReason,
		};
		await this.postpone(
			project,
			iids,
			new Date(now + interval * 60_000),
			`等待条件:${cleanReason}(每 ${interval} 分钟检查一次,最晚到 ${shortTime(wait.deadline)})`,
			wait,
			cleanRecovery,
		);
		return `已登记等待条件,服务每 ${interval} 分钟检查一次,满足后自动继续,最晚到 ${wait.deadline}`;
	}

	/**
	 * 登记跨仓前置 MR 等待,作用范围同 defer
	 *
	 * 先校验目标仓库受管、MR 存在且不成环,再立即核验当前是否已全部满足;
	 * 尚未满足时进入 deferred 并记录 waitDeps,由上游状态变更事件秒级唤醒。
	 */
	private async waitMr(
		project: ProjectConfig,
		iids: number[],
		input: { deps: DepInput[]; reason: string; recovery?: string | undefined },
	): Promise<string> {
		// 先核对当前批/单仍在已批准且未开始点 job 的可执行态,避免驳回后或部署中途登记等待造成状态错乱
		const currentMembers = await this.loadMembers(project, iids);
		if (currentMembers.length === 0) throw new Error("找不到可登记前置单等待的 MR 状态");
		for (const { mr, state } of currentMembers) {
			if (!["queued", "deploying", "deferred"].includes(state.status) || !state.approved) {
				throw new Error(`MR !${mr.iid} 当前状态(${state.status})不允许登记前置单等待`);
			}
			if (Object.keys(state.played ?? {}).length > 0) {
				throw new Error(`MR !${mr.iid} 已开始执行发布 job,不能登记前置单等待`);
			}
		}
		const validated = await this.validateDeps(project, iids, input.deps);
		if (validated.length === 0) throw new Error("deps 至少需要指定一项受管仓库前置 MR");
		const evalResult = await this.evaluateDependencies(validated);
		const unmet = [...evalResult.abnormal.map((item) => item.dep), ...evalResult.pending.map((item) => item.dep)];
		if (unmet.length === 0) {
			throw new Error("所选前置单已全部满足目标节点,无需等待,请直接继续合并或上线");
		}
		// 完整保存 validated 依赖集合(不只保存当前 unmet),防止已观察中的上游后续失败时被漏检
		const saved = await this.postponeForDeps(project, iids, validated, evalResult, input.reason, input.recovery, {
			syncDependsOn: iids.length === 1,
		});
		if (!saved) {
			throw new Error("MR 状态已变化(可能已驳回、终止或开始点击 job),未登记前置单等待");
		}
		return `已登记前置单等待(${validated.map((dep) => `${formatDepShort(dep)}(${depMilestoneLabel(dep.until)})`).join("、")}),上游达标后自动唤醒`;
	}

	/**
	 * 因跨仓前置单未达标挂起当前 MR(或合并后整批),并在上游异常时立即告警审批人与提单人
	 *
	 * @returns 是否成功写入至少一张 MR 的等待状态
	 */
	private async postponeForDeps(
		project: ProjectConfig,
		iids: number[],
		waitDeps: DepSpec[],
		evalResult: DepEvalResult,
		customReason?: string,
		customRecovery?: string,
		options?: { syncDependsOn?: boolean },
	): Promise<boolean> {
		const nowMs = this.now().getTime();
		const until = new Date(nowMs + DEP_FALLBACK_POLL_MINUTES * 60_000);
		const hasAbnormal = evalResult.abnormal.length > 0;
		const summary = customReason ? compactText(customReason) : formatDepWaitSummary(evalResult);
		const depsDesc = waitDeps.map((dep) => `${formatDepShort(dep)}(${depMilestoneLabel(dep.until)})`).join("、");
		const text = hasAbnormal
			? `等待前置单异常(${formatDepAbnormalList(evalResult.abnormal)}):${summary}`
			: `等待前置单 ${depsDesc}:${summary}`;
		const defaultRecovery = hasAbnormal
			? `请处理异常前置单 ${formatDepAbnormalList(evalResult.abnormal)},修复上线后自动继续;或由审批人 @上线助手 放行/终止`
			: `前置单 ${depsDesc} 达标后自动唤醒继续上线,也可由审批人 @上线助手 提前放行`;
		const cleanRecovery = normalizeRecovery(customRecovery ?? defaultRecovery, text);
		const detail = cleanRecovery ? [text, `恢复条件:${cleanRecovery}`] : [text];
		const persistedIids: number[] = [];
		await this.lock.push(async () => {
			const config = this.deps.config();
			const members: BatchMember[] = [];
			for (const iid of iids) {
				const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
				const current = this.latestState(project.path, mr);
				// 只在仍处于已批准未点 job 的状态时落盘等待,防止并发覆盖已驳回、已终止或已开始部署的单子
				if (
					!current ||
					!["queued", "deploying", "deferred"].includes(current.status) ||
					!current.approved ||
					Object.keys(current.played ?? {}).length > 0
				) {
					return;
				}
				const key = this.keyOf(project.path, iid);
				this.nextWaitCheck.delete(key);
				this.depWakePending.delete(key);
				members.push({
					mr,
					state: {
						...current,
						status: "deferred",
						deferUntil: until.toISOString(),
						wait: undefined,
						waitDeps,
						...(options?.syncDependsOn && !current.mergeCommitSha
							? { dependsOn: mergeDepSpecs(current.dependsOn ?? [], waitDeps) }
							: {}),
						recovery: cleanRecovery,
						...(!current.mergeCommitSha ? { batch: undefined } : {}),
						result: resultLine(this.now().toISOString(), hasAbnormal ? "⚠️" : "⏳", text),
						sequence: current.sequence + 1,
					},
				});
			}
			if (members.length === 0) return;
			if (!hasAbnormal && config.features.execute) {
				if (members.length === 1) {
					const only = members[0] as BatchMember;
					await this.persist(project, only.mr, only.state, "deferred", detail);
					persistedIids.push(only.mr.iid);
				} else {
					let sent = false;
					let note = "";
					if (members.some(({ state }) => !state.notified.includes("deferred"))) {
						try {
							await this.deps.notifier.send(this.batchMessage("deferred", project, members, detail));
							sent = true;
						} catch (error) {
							console.warn("[release-agent] 群通知发送失败:", error instanceof Error ? error.message : error);
							note = "(群通知发送失败,请直接查看 MR)";
						}
					}
					for (const { mr, state } of members) {
						let next = state;
						if (note) next = { ...next, result: `${next.result}${note}` };
						if (sent && !next.notified.includes("deferred")) next = { ...next, notified: [...next.notified, "deferred"] };
						await this.persist(project, mr, next);
						persistedIids.push(mr.iid);
					}
				}
			} else {
				for (const { mr, state } of members) {
					await this.persist(project, mr, state);
					persistedIids.push(mr.iid);
				}
			}
		});
		if (persistedIids.length === 0) return false;
		if (hasAbnormal) {
			const leadKey = this.keyOf(project.path, persistedIids[0] as number);
			const freshAbnormals = this.collectNewAbnormalAlerts(leadKey, evalResult.abnormal);
			if (freshAbnormals.length > 0) {
				const sent = await this.sendDepAbnormalAlert(project, persistedIids, text, cleanRecovery);
				if (sent) this.markAbnormalAlerted(project.path, persistedIids, evalResult.abnormal);
			}
		} else {
			for (const iid of persistedIids) this.depAlerted.delete(this.keyOf(project.path, iid));
		}
		// 关闭丢唤醒窗口:若评估后到落盘 deferred 间隙上游已跃迁到终态或被关闭,立刻补发一次唤醒
		if (this.hasUpstreamProgressed(waitDeps, evalResult)) {
			for (const iid of persistedIids) this.depWakePending.add(this.keyOf(project.path, iid));
			this.enqueueRelease(project);
		}
		return true;
	}

	/**
	 * 发送跨仓前置单异常联动告警(同时 @审批人 与提单人,不标失败、保留审批)
	 *
	 * @returns 是否成功送达通知(失败时返回 false,供调用方保留重试机会)
	 */
	private async sendDepAbnormalAlert(
		project: ProjectConfig,
		iids: number[],
		text: string,
		recovery?: string,
	): Promise<boolean> {
		const config = this.deps.config();
		if (!config.features.execute) return false;
		const members = await this.loadMembers(project, iids);
		if (members.length === 0) return false;
		const dingtalk = (id: number) => config.members[String(id)]?.dingtalkUserId;
		const approvers = config.approvers.map(dingtalk).filter((id): id is string => !!id);
		const authors = members.map(({ mr }) => dingtalk(mr.authorId)).filter((id): id is string => !!id);
		const at = [...new Set([...approvers, ...authors])];
		const approverNames = this.approverNames(config);
		const detail = recovery ? [text, `恢复条件:${recovery}`] : [text];
		try {
			if (members.length === 1) {
				const { mr, state } = members[0] as BatchMember;
				const msg = buildMessage(
					"deferred",
					{
						project: project.path,
						iid: mr.iid,
						title: mr.title,
						webUrl: mr.webUrl,
						authorName: mr.authorName,
						statusUrl: mrStatusUrl(config.statusUrl, project.path, mr.iid),
						owner: `审批人 ${approverNames} 与提单人 ${mr.authorName}（前置单异常,当前单已暂停并保留审批）`,
					},
					[`job:${formatJobsLabel(state.jobs.selected, state.mergeOnly, "未选择")}`, ...detail],
					at,
				);
				await this.deps.notifier.send(msg);
			} else {
				const lead = members.at(-1) as BatchMember;
				const jobs = batchJobs(lead.state);
				const batchMergeOnly = jobs.length === 0 && members.every(({ state }) => Boolean(state.mergeOnly));
				const msg = buildBatchMessage(
					"deferred",
					project.path,
					members.map(({ mr }) => ({
						project: project.path,
						iid: mr.iid,
						title: mr.title,
						webUrl: mr.webUrl,
						authorName: mr.authorName,
						statusUrl: mrStatusUrl(config.statusUrl, project.path, mr.iid),
					})),
					[`job:${formatJobsLabel(jobs, batchMergeOnly, "未选择")}`, ...detail],
					at,
					`审批人 ${approverNames}（前置单异常,本批已暂停并保留审批）`,
				);
				await this.deps.notifier.send(msg);
			}
			return true;
		} catch (error) {
			console.warn("[release-agent] 前置单异常联动通知发送失败:", error instanceof Error ? error.message : error);
			return false;
		}
	}

	/** 写入推迟状态并通知提单人;wait 为空时到点直接恢复 */
	private async postpone(
		project: ProjectConfig,
		iids: number[],
		until: Date,
		text: string,
		wait?: WaitCondition,
		recovery?: string,
	): Promise<void> {
		const detail = recovery ? [text, `恢复条件:${recovery}`] : [text];
		let unrestored: { deployment: string; appliedAt: string } | undefined;
		await this.updateBatch(
			project,
			iids,
			(current) => {
				if (current.rollout?.strategy && !current.rollout.strategy.restoredAt) {
					unrestored = { deployment: current.rollout.deployment, appliedAt: current.rollout.strategy.appliedAt };
				}
				// 在状态锁内清理旧的跨仓唤醒与检查标记,避免上游并发事件残留旧标记提前放行新定时推迟
				for (const iid of iids) {
					const k = this.keyOf(project.path, iid);
					this.nextWaitCheck.delete(k);
					this.depAlerted.delete(k);
					this.depWakePending.delete(k);
				}
				return {
					...current,
					status: "deferred",
					deferUntil: until.toISOString(),
					wait,
					waitDeps: undefined,
					recovery,
					// 合并前推迟即退出当前批次,合并后推迟保留原批次信息
					...(!current.mergeCommitSha ? { batch: undefined } : {}),
					result: resultLine(this.now().toISOString(), wait ? "⏳" : "⏸️", text),
				};
			},
			"deferred",
			detail,
		);
		if (unrestored) {
			this.scheduleStrategyRestore(project, iids, unrestored.deployment, unrestored.appliedAt, "上线已推迟");
		}
	}

	/**
	 * 推迟到点:有等待条件时先在沙箱检查,满足才恢复;不满足按间隔再查,过了最晚时间即失败
	 *
	 * @param group 一起恢复的成员(合并后的整批,或合并前的单个 MR)
	 * @param state 任一成员的状态(批内成员的推迟信息相同)
	 */
	private async resumeDue(project: ProjectConfig, group: number[], state: PanelState): Promise<void> {
		for (const iid of group) this.depWakePending.delete(this.keyOf(project.path, iid));
		const now = this.now().getTime();
		const waitDeps = state.waitDeps;
		if (waitDeps && waitDeps.length > 0) {
			const evalResult = await this.evaluateDependencies(waitDeps);
			const leadKey = this.keyOf(project.path, group[0] as number);
			let abnormalAlert: { iids: number[]; text: string; recovery: string } | undefined;
			await this.lock.push(async () => {
				const members: BatchMember[] = [];
				for (const iid of group) {
					const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
					const current = this.latestState(project.path, mr);
					// 版本一致校验:若查询上游期间该单已被人工终止、提前恢复、改推迟或改依赖,丢弃本次过期复检
					if (!current || !isSameDeferredSnapshot(current, state)) return;
					members.push({ mr, state: current });
				}
				if (members.length === 0) return;
				if (evalResult.abnormal.length > 0) {
					const nextPoll = now + DEP_FALLBACK_POLL_MINUTES * 60_000;
					for (const { mr } of members) this.nextWaitCheck.set(this.keyOf(project.path, mr.iid), nextPoll);
					const freshAbnormals = this.collectNewAbnormalAlerts(leadKey, evalResult.abnormal);
					if (freshAbnormals.length > 0) {
						const panelText = `前置单异常(${formatDepAbnormalList(evalResult.abnormal)}),当前单继续暂停并保留审批`;
						const alertItems = freshAbnormals.length < evalResult.abnormal.length ? freshAbnormals : evalResult.abnormal;
						const alertText = `前置单异常(${formatDepAbnormalList(alertItems)}),当前单继续暂停并保留审批`;
						const recovery = `请处理异常前置单 ${formatDepAbnormalList(evalResult.abnormal)},修复上线后自动继续;或由审批人 @上线助手 放行/终止`;
						for (const { mr, state: current } of members) {
							await this.persist(project, mr, {
								...current,
								deferUntil: new Date(nextPoll).toISOString(),
								recovery,
								result: resultLine(new Date(now).toISOString(), "⚠️", panelText),
								sequence: current.sequence + 1,
							});
						}
						abnormalAlert = { iids: members.map(({ mr }) => mr.iid), text: alertText, recovery };
					}
					return;
				}
				if (evalResult.pending.length > 0) {
					// 上游仍在正常流转:只在内存更新兜底检查时间并清掉已恢复的异常记录,不反复改写 MR 描述刷系统备注
					for (const { mr } of members) {
						const k = this.keyOf(project.path, mr.iid);
						this.depAlerted.delete(k);
						this.nextWaitCheck.set(k, now + DEP_FALLBACK_POLL_MINUTES * 60_000);
					}
					return;
				}
				for (const { mr } of members) {
					const k = this.keyOf(project.path, mr.iid);
					this.nextWaitCheck.delete(k);
					this.depAlerted.delete(k);
				}
				const readyLabel = waitDeps.map((dep) => formatDepShort(dep)).join("、");
				for (const { mr, state: current } of members) {
					await this.persist(project, mr, {
						...current,
						status: current.mergeCommitSha ? "deploying" : "queued",
						deferUntil: undefined,
						wait: undefined,
						waitDeps: undefined,
						recovery: undefined,
						notified: current.notified.filter((key) => key !== "deferred"),
						result: resultLine(new Date(now).toISOString(), "▶️", `前置单已就绪(${readyLabel}),继续上线`),
						sequence: current.sequence + 1,
					});
				}
			});
			if (abnormalAlert) {
				const sent = await this.sendDepAbnormalAlert(
					project,
					abnormalAlert.iids,
					abnormalAlert.text,
					abnormalAlert.recovery,
				);
				if (sent) this.markAbnormalAlerted(project.path, abnormalAlert.iids, evalResult.abnormal);
			}
			return;
		}
		const wait = state.wait;
		if (wait) {
			const result = await this.deps.sandbox
				.exec(wait.command, this.deps.workspaceDir, WAIT_COMMAND_TIMEOUT_SECONDS)
				.catch((error: unknown) => ({
					exitCode: -1,
					output: error instanceof Error ? error.message : String(error),
					timedOut: false,
				}));
			if (result.exitCode !== 0) {
				if (now >= Date.parse(wait.deadline)) {
					// 仅当等待状态未被人工修改时才标超时失败
					const stillSame = (await this.loadMembers(project, group)).every(({ state: current }) =>
						isSameDeferredSnapshot(current, state),
					);
					if (!stillSame) return;
					for (const iid of group) this.nextWaitCheck.delete(this.keyOf(project.path, iid));
					const tail = result.output.trim().slice(-300);
					await this.fail(
						project,
						group,
						`等待条件到 ${shortTime(wait.deadline)} 仍未满足:${wait.reason}(检查命令退出码 ${result.timedOut ? "超时" : result.exitCode}${tail ? `,输出:${tail}` : ""})`,
					);
					return;
				}
				// 下次检查时间只记内存,不改 MR 描述
				for (const iid of group) this.nextWaitCheck.set(this.keyOf(project.path, iid), now + wait.intervalMinutes * 60_000);
				return;
			}
		}
		await this.lock.push(async () => {
			const members: BatchMember[] = [];
			for (const iid of group) {
				const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
				const current = this.latestState(project.path, mr);
				if (!current || !isSameDeferredSnapshot(current, state)) return;
				members.push({ mr, state: current });
			}
			if (members.length === 0) return;
			for (const { mr } of members) this.nextWaitCheck.delete(this.keyOf(project.path, mr.iid));
			for (const { mr, state: current } of members) {
				await this.persist(project, mr, {
					...current,
					status: current.mergeCommitSha ? "deploying" : "queued",
					deferUntil: undefined,
					wait: undefined,
					waitDeps: undefined,
					recovery: undefined,
					// 恢复后清掉推迟通知键,下次推迟还能再提醒
					notified: current.notified.filter((key) => key !== "deferred"),
					...(wait
						? { result: resultLine(new Date(now).toISOString(), "▶️", `等待条件已满足:${wait.reason},继续上线`) }
						: {}),
					sequence: current.sequence + 1,
				});
			}
		});
	}

	/** 推迟单子下次该处理的时间:有等待条件或前置单等待时取登记时间与内存里下次检查时间的较晚者 */
	private dueAt(project: ProjectConfig, iid: number, state: PanelState): number {
		const due = dueOf(state);
		const key = this.keyOf(project.path, iid);
		return state.wait || state.waitDeps?.length ? Math.max(due, this.nextWaitCheck.get(key) ?? 0) : due;
	}

	/**
	 * 上游 MR 达到关键里程碑或进入异常态时,立即唤醒等待它的跨仓下游 MR
	 *
	 * 仅做内存扫描并向对应下游仓库上线线入队,不占用状态锁,避免跨仓互相等待导致死锁。
	 */
	private wakeDependents(upstreamProject: string, upstreamIid: number): void {
		const config = this.deps.config();
		const targetProjects = new Map<string, ProjectConfig>();
		for (const [key, candidate] of this.states.entries()) {
			if (candidate.status !== "deferred" || !candidate.waitDeps?.length) continue;
			if (!candidate.waitDeps.some((dep) => dep.project === upstreamProject && dep.iid === upstreamIid)) continue;
			const sepIdx = key.lastIndexOf("!");
			if (sepIdx === -1) continue;
			const downProjectPath = key.slice(0, sepIdx);
			const downProject = config.projects.find((item) => item.path === downProjectPath);
			if (!downProject) continue;
			this.depWakePending.add(key);
			this.nextWaitCheck.delete(key);
			targetProjects.set(downProject.path, downProject);
		}
		for (const downProject of targetProjects.values()) {
			this.enqueueRelease(downProject);
		}
	}

	/** 收集其它受管仓库的活跃 prod MR(优先高亮同工单号),供 analyze / pre-merge / 对话识别跨仓前置依赖 */
	private async crossRepoActiveFacts(currentProject: ProjectConfig, currentMr: MergeRequest): Promise<string[]> {
		const config = this.deps.config();
		const others = config.projects.filter((item) => item.path !== currentProject.path);
		if (others.length === 0) return [];
		const currentWorkorders = config.workorders
			? new Set(extractWorkorderIids(extractPanel(currentMr.description).rest, config.workorders.project))
			: new Set<number>();
		const rows: Array<{ sameWo: number[]; active: boolean; line: string }> = [];
		for (const other of others) {
			try {
				const open = await this.deps.gitlab.listMergeRequests(other.path, {
					state: "opened",
					targetBranch: other.targetBranch,
				});
				const merged = await this.deps.gitlab.listMergeRequests(other.path, {
					state: "merged",
					targetBranch: other.targetBranch,
					labels: config.labels.in_progress,
				});
				const seen = new Set<number>();
				for (const mr of [...open, ...merged]) {
					if (seen.has(mr.iid) || mr.draft) continue;
					seen.add(mr.iid);
					const state = this.latestState(other.path, mr);
					if (state?.status === "done" || state?.status === "rejected") continue;
					const wos = config.workorders
						? extractWorkorderIids(extractPanel(mr.description).rest, config.workorders.project)
						: [];
					const sameWo = wos.filter((id) => currentWorkorders.has(id));
					const woTag = sameWo.length > 0 ? `[同工单 ${sameWo.map((id) => `#${id}`).join("/")}] ` : "";
					const stLabel = state?.status ?? (mr.state === "merged" ? "merged" : "待分析");
					rows.push({
						sameWo,
						active: state ? this.isActiveRelease(state) : false,
						line: `其它受管仓库活跃 prod MR:${woTag}${other.path}!${mr.iid} (${stLabel}) ${compactText(mr.title).slice(0, 80)}`,
					});
				}
			} catch (error) {
				console.warn(
					`[release-agent] 读取跨仓活跃 MR 失败(${other.path}):`,
					error instanceof Error ? error.message : error,
				);
			}
		}
		rows.sort((a, b) => b.sameWo.length - a.sameWo.length || Number(b.active) - Number(a.active));
		return rows.slice(0, 15).map((item) => item.line);
	}

	/** 将仓库全路径或唯一短仓名解析为受管 ProjectConfig */
	private resolveManagedProject(raw: string): ProjectConfig {
		const config = this.deps.config();
		const target = raw.trim();
		if (!target) throw new Error("前置依赖仓库名不能为空");
		const exact = config.projects.find((item) => item.path === target);
		if (exact) return exact;
		const byShort = config.projects.filter((item) => (item.path.split("/").pop() || item.path) === target);
		if (byShort.length === 1) return byShort[0] as ProjectConfig;
		throw new Error(`目标仓库 "${raw}" 不在受管仓库配置中(可选:${config.projects.map((item) => item.path).join("、")})`);
	}

	/** 计算当前未豁免的已声明前置依赖 */
	private activeDeclaredDeps(state: PanelState): DepSpec[] {
		const waived = new Set(state.resumed?.waivedDeps ?? []);
		return (state.dependsOn ?? []).filter((dep) => !waived.has(depKey(dep.project, dep.iid)));
	}

	/**
	 * 过滤出尚未按当前异常状态告警过的前置单,同时清理已从异常恢复的旧记录
	 *
	 * 只在真正送达通知后再写入新状态,保证发送失败时下次复检会自动重试。
	 */
	private collectNewAbnormalAlerts(
		downstreamKey: string,
		abnormal: Array<{ dep: DepSpec; status: string }>,
	): Array<{ dep: DepSpec; status: string }> {
		const recorded = this.depAlerted.get(downstreamKey);
		const currentKeys = new Set(abnormal.map(({ dep }) => depKey(dep.project, dep.iid)));
		if (recorded) {
			for (const oldKey of [...recorded.keys()]) {
				if (!currentKeys.has(oldKey)) recorded.delete(oldKey);
			}
			if (recorded.size === 0) this.depAlerted.delete(downstreamKey);
		}
		return abnormal.filter(({ dep, status }) => recorded?.get(depKey(dep.project, dep.iid)) !== status);
	}

	/** 通知成功送达后记录每条异常依赖的状态,按单条依赖精准去重 */
	private markAbnormalAlerted(
		projectPath: string,
		iids: number[],
		abnormal: Array<{ dep: DepSpec; status: string }>,
	): void {
		for (const iid of iids) {
			const downstreamKey = this.keyOf(projectPath, iid);
			const nextMap = new Map<string, string>();
			for (const { dep, status } of abnormal) nextMap.set(depKey(dep.project, dep.iid), status);
			if (nextMap.size > 0) this.depAlerted.set(downstreamKey, nextMap);
			else this.depAlerted.delete(downstreamKey);
		}
	}

	/** 上游从异常态恢复回普通进行态时清除对应告警去重记录,保证后续若再次异常能够重新告警 */
	private clearDepAlertForUpstream(upstreamProject: string, upstreamIid: number): void {
		const target = depKey(upstreamProject, upstreamIid);
		for (const [downstreamKey, map] of this.depAlerted.entries()) {
			if (map.delete(target) && map.size === 0) this.depAlerted.delete(downstreamKey);
		}
	}

	/** 检查评估完成到落盘 deferred 间隙,内存缓存里是否有上游已达标、转异常或被关闭 */
	private hasUpstreamProgressed(waitDeps: DepSpec[], evalResult: DepEvalResult): boolean {
		const pendingKeys = new Set(evalResult.pending.map(({ dep }) => depKey(dep.project, dep.iid)));
		for (const dep of waitDeps) {
			const dk = depKey(dep.project, dep.iid);
			if (!pendingKeys.has(dk)) continue;
			const memKey = this.keyOf(dep.project, dep.iid);
			if (this.closedMrs.has(memKey)) return true;
			const cached = this.states.get(memKey);
			if (!cached) continue;
			if (
				cached.status === "done" ||
				(dep.until === "deployed" && cached.status === "observing") ||
				DEP_ABNORMAL_STATUSES.has(cached.status)
			) {
				return true;
			}
		}
		return false;
	}

	/** 严格校验前置依赖:受管仓库、正整数 iid、非自身/本批成员、目标 MR 存在且面向目标分支、DFS 防环 */
	private async validateDeps(
		selfProject: ProjectConfig,
		selfIid: number | number[],
		rawDeps: DepInput[],
	): Promise<DepSpec[]> {
		const selfIids = Array.isArray(selfIid) ? selfIid : [selfIid];
		const selfSet = new Set(selfIids);
		const byKey = new Map<string, DepSpec>();
		for (const item of rawDeps) {
			const depProject = this.resolveManagedProject(item.project);
			if (!Number.isInteger(item.iid) || item.iid <= 0) {
				throw new Error(`前置依赖 MR 编号非法:${String(item.iid)}`);
			}
			if (depProject.path === selfProject.path && selfSet.has(item.iid)) {
				throw new Error(
					`不能将当前 MR${selfIids.length > 1 ? "/本批成员" : ""}自身设为前置依赖(${formatDepShort({ project: depProject.path, iid: item.iid })})`,
				);
			}
			const until: DepMilestone = item.until === "done" ? "done" : "deployed";
			const reason = compactText(item.reason || "").slice(0, 80) || "需前置单先上线";
			const key = depKey(depProject.path, item.iid);
			const existing = byKey.get(key);
			if (existing) {
				// 同一前置单重复声明时保留更严格的里程碑(done > deployed)
				if (until === "done") existing.until = "done";
				continue;
			}
			let targetMr: MergeRequest;
			try {
				targetMr = await this.deps.gitlab.getMergeRequest(depProject.path, item.iid);
			} catch (error) {
				if (error instanceof GitlabHttpError && error.status === 404) {
					throw new Error(`找不到前置 MR ${depProject.path}!${item.iid}`);
				}
				throw new Error(
					`核验前置 MR ${depProject.path}!${item.iid} 失败:${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (targetMr.targetBranch !== depProject.targetBranch) {
				throw new Error(
					`前置 MR ${depProject.path}!${item.iid} 目标分支为 ${targetMr.targetBranch},不是受管上线分支 ${depProject.targetBranch}`,
				);
			}
			byKey.set(key, { project: depProject.path, iid: item.iid, until, reason });
		}
		const normalized = [...byKey.values()];
		await this.assertNoDepCycle(selfProject.path, selfIids, normalized);
		return normalized;
	}

	/**
	 * 分析上报时的容错校验:单趟校验每条依赖,过滤明确非法或成环项并转为 warn 提示;
	 * 遇到 GitLab 临时故障(非 404)时保留规范化后的依赖并在合并前守卫再次核验,避免抖动丢失合法前置关系。
	 */
	private async sanitizeReportedDeps(
		selfProject: ProjectConfig,
		selfIid: number,
		rawDeps: DepInput[] | undefined,
	): Promise<{ deps: DepSpec[]; warnings: string[] }> {
		if (!rawDeps || rawDeps.length === 0) return { deps: [], warnings: [] };
		const byKey = new Map<string, DepSpec>();
		const warnings: string[] = [];
		const stateCache = new Map<string, PanelState | undefined>();
		for (const item of rawDeps) {
			try {
				const depProject = this.resolveManagedProject(item.project);
				if (!Number.isInteger(item.iid) || item.iid <= 0) {
					throw new Error(`前置依赖 MR 编号非法:${String(item.iid)}`);
				}
				if (depProject.path === selfProject.path && item.iid === selfIid) {
					throw new Error(`不能将当前 MR 自身设为前置依赖(${formatDepShort({ project: depProject.path, iid: item.iid })})`);
				}
				const until: DepMilestone = item.until === "done" ? "done" : "deployed";
				const reason = compactText(item.reason || "").slice(0, 80) || "需前置单先上线";
				const key = depKey(depProject.path, item.iid);
				const existing = byKey.get(key);
				if (existing) {
					if (until === "done") existing.until = "done";
					continue;
				}
				let targetMr: MergeRequest | undefined;
				try {
					targetMr = await this.deps.gitlab.getMergeRequest(depProject.path, item.iid);
				} catch (error) {
					if (error instanceof GitlabHttpError && error.status === 404) {
						throw new Error(`找不到前置 MR ${depProject.path}!${item.iid}`);
					}
					// GitLab 临时故障(如 503/超时):保留该依赖并写告警提示,避免合法前置关系被静默丢弃
					warnings.push(
						`暂未核实前置依赖(${depProject.path}!${item.iid}):${error instanceof Error ? error.message : String(error)},已保留并将在合并前复核`,
					);
				}
				if (targetMr) {
					if (targetMr.targetBranch !== depProject.targetBranch) {
						throw new Error(
							`前置 MR ${depProject.path}!${item.iid} 目标分支为 ${targetMr.targetBranch},不是受管上线分支 ${depProject.targetBranch}`,
						);
					}
					stateCache.set(this.keyOf(depProject.path, item.iid), this.latestState(depProject.path, targetMr));
				}
				const candidate: DepSpec = { project: depProject.path, iid: item.iid, until, reason };
				try {
					await this.assertNoDepCycle(selfProject.path, [selfIid], [candidate], stateCache);
				} catch (error) {
					if (error instanceof Error && error.message.startsWith("存在循环依赖:")) throw error;
					warnings.push(
						`暂未完成前置依赖(${depProject.path}!${item.iid})环检测:${error instanceof Error ? error.message : String(error)},已保留`,
					);
				}
				byKey.set(key, candidate);
			} catch (error) {
				warnings.push(
					`已忽略无效前置依赖(${item.project}!${item.iid}):${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		return { deps: [...byKey.values()], warnings };
	}

	/** DFS 检测跨仓前置依赖环(包含 dependsOn 与 waitDeps,多成员批次覆盖全部成员) */
	private async assertNoDepCycle(
		selfProject: string,
		selfIids: number[],
		nextDeps: DepSpec[],
		stateCache = new Map<string, PanelState | undefined>(),
	): Promise<void> {
		const selfKeys = new Set(selfIids.map((id) => depKey(selfProject, id)));
		const config = this.deps.config();
		const visited = new Set<string>();
		const stack: string[] = [selfIids.map((id) => formatDepShort({ project: selfProject, iid: id })).join("/")];
		const dfs = async (projectPath: string, iid: number): Promise<void> => {
			const nodeKey = depKey(projectPath, iid);
			const nodeShort = formatDepShort({ project: projectPath, iid });
			if (selfKeys.has(nodeKey)) {
				throw new Error(`存在循环依赖:${[...stack, nodeShort].join(" → ")}`);
			}
			if (visited.has(nodeKey)) return;
			visited.add(nodeKey);
			stack.push(nodeShort);
			const memKey = this.keyOf(projectPath, iid);
			let nodeState = stateCache.has(memKey) ? stateCache.get(memKey) : this.states.get(memKey);
			if (nodeState === undefined && !stateCache.has(memKey)) {
				const proj = config.projects.find((item) => item.path === projectPath);
				if (proj) {
					try {
						const loaded = await this.load(proj, iid);
						nodeState = loaded.state;
					} catch (error) {
						if (!(error instanceof GitlabHttpError && error.status === 404)) {
							throw new Error(
								`环检测读取 ${projectPath}!${iid} 失败:${error instanceof Error ? error.message : String(error)}`,
							);
						}
					}
					stateCache.set(memKey, nodeState);
				}
			}
			const edges = mergeDepSpecs(nodeState?.dependsOn ?? [], nodeState?.waitDeps ?? []);
			for (const edge of edges) {
				await dfs(edge.project, edge.iid);
			}
			stack.pop();
		};
		for (const dep of nextDeps) {
			await dfs(dep.project, dep.iid);
		}
	}

	/** 核验一组跨仓前置单的实时状态:区分已达标、正常进行中与上游异常 */
	private async evaluateDependencies(deps: DepSpec[]): Promise<DepEvalResult> {
		const config = this.deps.config();
		const satisfied: DepSpec[] = [];
		const pending: Array<{ dep: DepSpec; status: string }> = [];
		const abnormal: Array<{ dep: DepSpec; status: string }> = [];
		for (const dep of deps) {
			const depProject = config.projects.find((item) => item.path === dep.project);
			if (!depProject) {
				abnormal.push({ dep, status: "仓库已不在受管配置中" });
				continue;
			}
			let loaded: { mr: MergeRequest; state: PanelState | undefined };
			try {
				loaded = await this.load(depProject, dep.iid);
			} catch (error) {
				if (error instanceof GitlabHttpError && (error.status === 404 || error.status === 403)) {
					abnormal.push({ dep, status: "前置 MR 不存在或无权限访问" });
				} else {
					pending.push({ dep, status: "读取状态失败,稍后重试" });
				}
				continue;
			}
			const { mr, state } = loaded;
			if (mr.state === "closed") {
				abnormal.push({ dep, status: "MR 已关闭" });
			} else if (state?.status === "done" || (dep.until === "deployed" && state?.status === "observing")) {
				satisfied.push(dep);
			} else if (state?.status === "failed" || state?.status === "blocked" || state?.status === "rejected") {
				abnormal.push({ dep, status: depStatusLabel(state.status) });
			} else if (mr.state === "merged" && !state) {
				abnormal.push({ dep, status: "已手工合并但无上线助手记录,需人工确认" });
			} else {
				pending.push({ dep, status: state ? depStatusLabel(state.status) : "待分析" });
			}
		}
		return { satisfied, pending, abnormal };
	}

	private async block(project: ProjectConfig, mr: MergeRequest, reason: string): Promise<void> {
		const cleanReason = compactText(reason);
		await this.update(
			project,
			mr.iid,
			(current) => ({
				...current,
				status: "blocked",
				// 拦截结束本次批准，保留作者确认供豁免时按当前提交复核；同时固化原始拦截原因防止后续作者补充分析覆写 result 丢失。
				approved: undefined,
				batch: undefined,
				...(cleanReason ? { blockedReason: cleanReason } : {}),
				result: resultLine(this.now().toISOString(), "⛔", reason),
			}),
			"blocked",
			[reason],
		);
		// 自动拦截尚未经审批人确认是否成立,复盘仅做只读根因还原与建议,禁止无人值守改写 spec
		this.enqueueRetro({ project, iid: mr.iid, what: `上线被拦截:${reason}`, allowSpecWrite: false });
	}

	/**
	 * 标记失败:同批成员一起失败,诊断相同,只发一条通知、只复盘一次
	 */
	private async fail(
		project: ProjectConfig,
		iids: number[],
		reason: string,
		batchId?: string,
		evidence?: PanelState["evidence"],
		options?: { onlyWhenDeploying?: boolean },
	): Promise<void> {
		const updated = await this.updateBatch(
			project,
			iids,
			(current) => ({
				...current,
				status: "failed",
				deferUntil: undefined,
				wait: undefined,
				waitDeps: undefined,
				recovery: undefined,
				retryPackageOnDeploy: undefined,
				strictRolloutGuard: undefined,
				...(evidence ? { evidence } : {}),
				result: resultLine(this.now().toISOString(), "❌", reason),
			}),
			"failed",
			[reason],
			options?.onlyWhenDeploying ? (current) => current.status === "deploying" : undefined,
		);
		if (!updated) return;
		for (const iid of iids) {
			const k = this.keyOf(project.path, iid);
			this.nextWaitCheck.delete(k);
			this.depAlerted.delete(k);
			this.depWakePending.delete(k);
		}
		const lead = iids.at(-1) as number;
		const resolvedBatchId =
			batchId ?? (iids.length > 1 ? this.states.get(this.keyOf(project.path, lead))?.batch?.id : undefined);
		const scope = iids.length > 1 ? `(同批 ${iids.map((iid) => `!${iid}`).join("、")})` : "";
		this.enqueueRetro({
			project,
			iid: lead,
			what: `上线失败${scope}:${reason}`,
			...(iids.length > 1 && resolvedBatchId ? { batchId: resolvedBatchId, batchIids: iids } : {}),
		});
	}

	/**
	 * 在状态锁内读改写一单的状态
	 *
	 * @param guard 可选锁内前置状态断言,不满足时放弃写入返回 undefined
	 * @returns 写入后的状态;找不到有效状态或未通过 guard 时返回 undefined
	 */
	private update(
		project: ProjectConfig,
		iid: number,
		mutate: (state: PanelState) => PanelState,
		notify?: NotifyKey,
		detail: string[] = [],
		guard?: (state: PanelState) => boolean,
	): Promise<PanelState | undefined> {
		return this.lock.push(async () => {
			const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
			const state = this.latestState(project.path, mr);
			if (!state) return undefined;
			if (guard && !guard(state)) return undefined;
			const next = { ...mutate(state), sequence: state.sequence + 1 };
			return this.persist(project, mr, next, notify, detail);
		});
	}

	/**
	 * 在状态锁内把同一变更写到批内每个成员
	 *
	 * 单个成员时等同 update;多个成员时通知只发一条汇总,再把通知键记到每个成员。
	 * 若传入 guard,所有成员均须满足后才发通知与写回,否则整批放弃并返回 false。
	 *
	 * @param iids 批内成员,按合并顺序
	 * @returns 是否完成写入
	 */
	private updateBatch(
		project: ProjectConfig,
		iids: number[],
		mutate: (state: PanelState) => PanelState,
		notify?: NotifyKey,
		detail: string[] = [],
		guard?: (state: PanelState) => boolean,
	): Promise<boolean> {
		const [only] = iids;
		if (iids.length === 1 && only !== undefined) {
			return this.update(project, only, mutate, notify, detail, guard).then((saved) => saved !== undefined);
		}
		return this.lock.push(async () => {
			const config = this.deps.config();
			const rawMembers: BatchMember[] = [];
			for (const iid of iids) {
				const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
				const state = this.latestState(project.path, mr);
				if (!state) continue;
				if (guard && !guard(state)) return false;
				rawMembers.push({ mr, state });
			}
			if (rawMembers.length === 0) return false;
			const members = rawMembers.map(({ mr, state }) => ({
				mr,
				state: { ...mutate(state), sequence: state.sequence + 1 },
			}));
			let sent = false;
			let note = "";
			if (
				(notify === "done" || notify === "failed" || notify === "deferred") &&
				config.features.execute &&
				members.some(({ state }) => !state.notified.includes(notify))
			) {
				try {
					await this.deps.notifier.send(this.batchMessage(notify, project, members, detail));
					sent = true;
				} catch (error) {
					console.warn("[release-agent] 群通知发送失败:", error instanceof Error ? error.message : error);
					note = "(群通知发送失败,请直接查看 MR)";
				}
			}
			for (const { mr, state } of members) {
				let next = state;
				if (note) next = { ...next, result: `${next.result}${note}` };
				if (sent && notify && !next.notified.includes(notify)) next = { ...next, notified: [...next.notified, notify] };
				await this.persist(project, mr, next);
			}
			return true;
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
		let next = await this.syncCard(project, mr, state);
		if (notify && config.features.execute && !state.notified.includes(notify)) {
			try {
				const app = config.dingtalkApp;
				if (this.deps.cards && app && (notify === "confirm" || notify === "approval")) {
					try {
						const outTrackId = await this.deliverCard(notify, project, mr, next, app);
						next = { ...next, card: { outTrackId, kind: notify } };
					} catch (error) {
						// 卡片投放失败时退回群机器人消息,保证提单人和审批人仍能收到提醒
						console.warn("[release-agent] 钉钉卡片投放失败,改发群消息:", error instanceof Error ? error.message : error);
						await this.deps.notifier.send(this.message(notify, project, mr, state, detail));
					}
				} else {
					await this.deps.notifier.send(this.message(notify, project, mr, state, detail));
				}
				next = { ...next, notified: [...next.notified, notify] };
			} catch (error) {
				console.warn("[release-agent] 群通知发送失败:", error instanceof Error ? error.message : error);
				next = { ...next, result: `${next.result}(群通知发送失败,请直接查看 MR)` };
			}
		}
		const previous = this.latestState(project.path, mr);
		next = this.stamp(previous, next);
		const boundSessionId = next.sessionId ?? previous?.sessionId ?? this.mrSessions.get(this.keyOf(project.path, mr.iid));
		if (boundSessionId) {
			next = { ...next, sessionId: boundSessionId };
			this.mrSessions.set(this.keyOf(project.path, mr.iid), boundSessionId);
		}
		const panel = renderPanel(
			next,
			{
				authorName: mr.authorName,
				executeEnabled: config.features.execute,
				statusUrl: mrStatusUrl(config.statusUrl, project.path, mr.iid),
			},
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
		this.archive(project.path, this.describe(project, mr, next));
		if (previous?.result !== next.result || previous?.status !== next.status) {
			this.deps.activity?.publishPanel({
				project: project.path,
				iid: mr.iid,
				title: mr.title,
				status: next.status,
				result: next.result,
			});
		}
		// 上游从异常态恢复回非异常态时清除下游告警去重记录,确保后续若再次异常能够重新告警
		if (previous && DEP_ABNORMAL_STATUSES.has(previous.status) && !DEP_ABNORMAL_STATUSES.has(next.status)) {
			this.clearDepAlertForUpstream(project.path, mr.iid);
		}
		// 上游进入关键里程碑或异常态时事件驱动秒级唤醒等待它的跨仓下游单
		if (previous?.status !== next.status && DEP_WAKE_STATUSES.has(next.status)) {
			this.wakeDependents(project.path, mr.iid);
		}
		return next;
	}

	/**
	 * 补上状态进入时间与依据
	 *
	 * 状态变化时记当前时间,没变时沿用;在依据上下文里写拦截、失败、推迟时记下对应的会话与工具调用,
	 * 状态离开这三种时清掉,避免网页把旧依据当成当前原因。
	 *
	 * @param previous 写回前的状态
	 * @param next 要写回的状态
	 * @returns 补全后的状态
	 */
	private stamp(previous: PanelState | undefined, next: PanelState): PanelState {
		const at = this.now().toISOString();
		const since = previous?.status === next.status ? (next.since ?? previous.since ?? at) : at;
		const { evidence, recovery, resumed, blockedReason, waivedBlocks, waitDeps, retryPackageOnDeploy, ...rest } = next;
		const cleanedRecovery = next.status === "deferred" && recovery ? compactText(recovery) : "";
		const keepBlockedReason = next.status === "blocked" && blockedReason ? compactText(blockedReason) : "";
		const keepWaitDeps = next.status === "deferred" && waitDeps && waitDeps.length > 0 ? waitDeps : undefined;
		// 审批人提前恢复指令只在 queued/merging/deploying 阶段保留,离开执行态即清空,避免旧豁免串到后续推迟或新周期
		const keepResumed =
			resumed && (next.status === "queued" || next.status === "merging" || next.status === "deploying")
				? resumed
				: undefined;
		// 同提交非硬拦截豁免仅在活跃上线前/部署前状态保留,新提交(analyzedSha 变化)或进入终态/驳回时自动清空
		const keepWaivedBlocks =
			waivedBlocks && WAIVED_BLOCK_ACTIVE_STATUSES.has(next.status)
				? waivedBlocks.filter((item) => item.sha === next.analyzedSha).slice(-MAX_WAIVED_BLOCKS)
				: [];
		// 打包重跑标记只在 deploying 期间有效,离开部署态自动清空,防止串到后续失败/恢复周期
		const keepRetryPackage = retryPackageOnDeploy && next.status === "deploying" ? true : undefined;
		const base = {
			...rest,
			...(keepWaitDeps ? { waitDeps: keepWaitDeps } : {}),
			...(cleanedRecovery ? { recovery: cleanedRecovery } : {}),
			...(keepResumed ? { resumed: keepResumed } : {}),
			...(keepBlockedReason ? { blockedReason: keepBlockedReason } : {}),
			...(keepWaivedBlocks.length > 0 ? { waivedBlocks: keepWaivedBlocks } : {}),
			...(keepRetryPackage ? { retryPackageOnDeploy: true } : {}),
		};
		if (!EVIDENCE_STATUS.has(next.status)) return { ...base, since };
		const current = evidenceContext.getStore() ?? evidence;
		return current ? { ...base, since, evidence: current } : { ...base, since };
	}

	/**
	 * 同步钉钉卡片
	 *
	 * 状态离开卡片对应的阶段时(无论是点卡片、勾 GitLab 面板,还是推新提交重新分析),把卡片改成最终状态,
	 * 避免群里留着还能点的旧卡片。卡片更新失败只记日志,不影响面板写回。
	 *
	 * @returns 清掉已结束卡片后的状态
	 */
	private async syncCard(project: ProjectConfig, mr: MergeRequest, next: PanelState): Promise<PanelState> {
		const previous = this.latestState(project.path, mr);
		// 重新分析或重查会生成不带卡片的新状态,无论 SHA 是否变化都先关掉上一版卡片,避免群里并排留着多张可点卡片
		const open = next.card ?? previous?.card;
		if (!open || (next.card && next.status === CARD_STAGE[open.kind])) return next;
		const outcome = cardOutcome(open.kind, next.status);
		await this.deps.cards
			?.update(open.outTrackId, outcome)
			.catch((error: unknown) =>
				console.warn("[release-agent] 钉钉卡片状态同步失败:", error instanceof Error ? error.message : error),
			);
		return { ...next, card: undefined };
	}

	/** 返回已配置审批人的中文姓名串联串;未配成员表时退回"审批人" */
	private approverNames(config: ReleaseConfig): string {
		return (
			config.approvers
				.map((id) => config.members[String(id)]?.name)
				.filter((name): name is string => Boolean(name))
				.join("、") || "审批人"
		);
	}

	/**
	 * 投放待确认 / 待审批卡片
	 *
	 * @returns 卡片 outTrackId,记在状态里用于点击校验和后续同步
	 */
	private async deliverCard(
		kind: "confirm" | "approval",
		project: ProjectConfig,
		mr: MergeRequest,
		state: PanelState,
		app: NonNullable<ReleaseConfig["dingtalkApp"]>,
	): Promise<string> {
		const config = this.deps.config();
		const approvers = this.approverNames(config);
		const atUserIds: Record<string, string> = {};
		for (const id of kind === "confirm" ? [mr.authorId] : config.approvers) {
			const member = config.members[String(id)];
			if (member) atUserIds[member.dingtalkUserId] = member.name;
		}
		const outTrackId = cardTrackId(project.path, mr.iid, kind, state.sequence);
		// 未配置 statusUrl 时显式传空串,供卡片模板按非空条件隐藏「查看值班台」按钮,避免渲染出未替换占位符
		const statusUrl = mrStatusUrl(config.statusUrl, project.path, mr.iid) ?? "";
		await this.deps.cards?.deliver({
			outTrackId,
			cardTemplateId: app.cardTemplateId,
			openConversationId: app.openConversationId,
			robotCode: app.robotCode,
			atUserIds,
			cardParamMap: {
				lastMessage: kind === "confirm" ? `请 ${mr.authorName} 确认上线 !${mr.iid}` : `请 ${approvers} 审批上线 !${mr.iid}`,
				title: `${project.path.split("/").at(-1)}!${mr.iid} ${mr.title}`,
				type: kind === "confirm" ? `待 ${mr.authorName} 确认` : `待 ${approvers} 审批`,
				hint:
					kind === "confirm"
						? `请提单人 ${mr.authorName} 点「同意」确认上线（审批人 ${approvers} 点「同意」可直接批准）；调整 job 请到 MR 面板`
						: `请审批人 ${approvers} 点「同意」批准上线，点「拒绝」驳回（理由写在 MR 评论里）`,
				amount: formatJobsLabel(state.jobs.selected, state.mergeOnly, "未选择 job"),
				reason: cardReason(state, kind),
				createTime: `提单人 ${mr.authorName} · ${shortTime(this.now().toISOString())}`,
				// 整张卡片点击打开 MR,正文里不再贴网址;底部按钮按需跳 MR 或值班台
				mrUrl: mr.webUrl,
				statusUrl,
				status: "",
			},
		});
		return outTrackId;
	}

	/**
	 * 处理钉钉卡片按钮点击
	 *
	 * 钉钉 userId 按成员名单换成 GitLab 用户后,在当前描述上模拟一次面板勾选,交给与 Webhook 完全相同的状态流转,
	 * 所以确认、批准、驳回的权限、HEAD 校验、通知和入队都和勾面板一致。被拒绝时卡片不变,在群里 @点击人说明原因。
	 *
	 * @param action 点击信息
	 * @returns 处理成功时返回卡片要显示的状态
	 */
	async onCardAction(action: CardAction): Promise<CardActionResult> {
		const config = this.deps.config();
		const uuid = `card-${action.messageId}`;
		if (action.messageId) {
			// 钉钉对未及时回执的点击会重推,同一条消息只处理一次
			if (this.seenEvents.includes(uuid)) return {};
			this.seenEvents.push(uuid);
		}
		const card = parseCardTrackId(action.outTrackId, config.projects);
		if (!card) return {};
		const { project, iid, kind } = card;
		const tell = (text: string) =>
			this.deps.notifier
				.send({ title: "上线助手", text: `@${action.userId} ${text}(!${iid})`, atUserIds: [action.userId] })
				.catch((error: unknown) =>
					console.warn("[release-agent] 卡片点击提示发送失败:", error instanceof Error ? error.message : error),
				);
		const memberId = Object.entries(config.members).find(([, member]) => member.dingtalkUserId === action.userId)?.[0];
		if (!memberId) {
			await tell("你不在上线助手的成员名单里,不能操作这张卡片");
			return {};
		}
		// 待确认卡片:作者或白名单点同意是确认,审批人点同意直接批准(和面板上审批人直接勾批准一致)
		const isApprover = config.approvers.includes(Number(memberId));
		const key =
			kind === "confirm"
				? action.action === "agree"
					? isApprover
						? "approve"
						: "confirm"
					: undefined
				: action.action === "agree"
					? "approve"
					: action.action === "reject"
						? "reject"
						: undefined;
		if (!key) {
			await tell("待确认卡片只能点「同意」;不上线或要调整 job,请到 MR 面板操作");
			return {};
		}
		const expected = { confirm: "pending_approval", approve: "queued", reject: "rejected" }[key];
		const problem = await this.lock.push(async () => {
			const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
			const state = this.latestState(project.path, mr);
			if (!state || state.card?.outTrackId !== action.outTrackId || mr.state !== "opened") {
				return "这张卡片已失效(状态已经变化),请到 MR 面板查看最新状态";
			}
			const previousDescription = mr.description;
			await this.handleEvent(
				project,
				{
					project: project.path,
					iid,
					action: "update",
					targetBranch: project.targetBranch,
					actorId: Number(memberId),
					newCommits: false,
					changedDescription: setTick(previousDescription, key, true),
					previousDescription,
				},
				uuid,
			);
			const after = this.latestState(project.path, await this.deps.gitlab.getMergeRequest(project.path, iid));
			return after?.status === expected ? undefined : (after?.result ?? "操作未生效");
		});
		if (problem !== undefined) {
			await tell(problem);
			return {};
		}
		return { status: key === "reject" ? "reject" : "agree" };
	}

	private message(kind: NotifyKey, project: ProjectConfig, mr: MergeRequest, state: PanelState, detail: string[]) {
		const config = this.deps.config();
		const dingtalk = (id: number) => config.members[String(id)]?.dingtalkUserId;
		const approvers = config.approvers.map(dingtalk).filter((id): id is string => !!id);
		const approverNames = this.approverNames(config);
		const author = dingtalk(mr.authorId);
		const owner = {
			confirm: `提单人 ${mr.authorName}（请确认上线）`,
			approval: `审批人 ${approverNames}（请审批或驳回）`,
			blocked: `提单人 ${mr.authorName}（请修复后推新提交，或在面板勾「重新检查」）`,
			deferred: `提单人 ${mr.authorName}（请处理推迟原因，或等待到点重试）`,
			rejected: `提单人 ${mr.authorName}（已被驳回，如需上线请修改后推新提交）`,
			failed: `审批人 ${approverNames}（上线失败，请查看诊断并人工介入）`,
			done: state.mergeOnly
				? state.analysis.postActions.length > 0
					? `已合并（仅合并不部署），无需审批；请提单人 ${mr.authorName} 按下方发布后动作处理`
					: "已合并（仅合并不部署），无需处理（仅知会）"
				: state.analysis.postActions.length > 0
					? `已上线，无需审批；请提单人 ${mr.authorName} 按下方发布后动作核验`
					: "已上线，无需处理（仅知会）",
		}[kind];
		const context = {
			project: project.path,
			iid: mr.iid,
			title: mr.title,
			webUrl: mr.webUrl,
			authorName: mr.authorName,
			statusUrl: mrStatusUrl(config.statusUrl, project.path, mr.iid),
			owner,
		};
		const depLine =
			state.dependsOn && state.dependsOn.length > 0 && (kind === "confirm" || kind === "approval")
				? [`前置依赖:${state.dependsOn.map((dep) => `${formatDepShort(dep)}(${depMilestoneLabel(dep.until)})`).join("、")}`]
				: [];
		const lines = [`job:${formatJobsLabel(state.jobs.selected, state.mergeOnly, "未选择")}`, ...depLine, ...detail];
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

	/**
	 * 同批多个 MR 的汇总消息:成功 @全部提单人和审批人并附各 MR 的发布后动作,失败只 @审批人
	 */
	private batchMessage(
		kind: "done" | "failed" | "deferred",
		project: ProjectConfig,
		members: BatchMember[],
		detail: string[],
	) {
		const config = this.deps.config();
		const dingtalk = (id: number) => config.members[String(id)]?.dingtalkUserId;
		const approvers = config.approvers.map(dingtalk).filter((id): id is string => !!id);
		const approverNames = this.approverNames(config);
		const authorNames = [...new Set(members.map(({ mr }) => mr.authorName))].join("、");
		const contexts = members.map(({ mr }) => ({
			project: project.path,
			iid: mr.iid,
			title: mr.title,
			webUrl: mr.webUrl,
			authorName: mr.authorName,
			statusUrl: mrStatusUrl(config.statusUrl, project.path, mr.iid),
		}));
		const jobs = batchJobs((members.at(-1) as BatchMember).state);
		const batchMergeOnly = jobs.length === 0 && members.every(({ state }) => Boolean(state.mergeOnly));
		const lines = [`job:${formatJobsLabel(jobs, batchMergeOnly, "未选择")}`, ...detail];
		if (kind === "failed") {
			return buildBatchMessage(
				"failed",
				project.path,
				contexts,
				lines,
				approvers,
				`审批人 ${approverNames}（整批上线失败，请查看诊断并人工介入）`,
			);
		}
		const authors = members.map(({ mr }) => dingtalk(mr.authorId)).filter((id): id is string => !!id);
		if (kind === "deferred") {
			return buildBatchMessage(
				"deferred",
				project.path,
				contexts,
				lines,
				[...new Set(authors)],
				`提单人 ${authorNames}（请处理推迟原因，或等待到点重试）`,
			);
		}
		const actions = members.flatMap(({ mr, state }) =>
			state.analysis.postActions.map((action) => `!${mr.iid} 发布后动作:${action}`),
		);
		const doneOwner = batchMergeOnly
			? actions.length > 0
				? `已合并（仅合并不部署），无需审批；请提单人 ${authorNames} 按下方发布后动作处理`
				: "已合并（仅合并不部署），无需处理（仅知会）"
			: actions.length > 0
				? `已上线，无需审批；请提单人 ${authorNames} 按下方发布后动作核验`
				: "已上线，无需处理（仅知会）";
		return buildBatchMessage(
			"done",
			project.path,
			contexts,
			[...lines, ...actions],
			[...new Set([...authors, ...approvers])],
			doneOwner,
		);
	}

	// ---------- 人类对话纠偏(GitLab 评论 + 钉钉 @上线助手) ----------

	/**
	 * 接收 GitLab MR 评论 Webhook(Note Hook)
	 *
	 * 只响应显式唤醒(`/ra`、`/release-agent`、`@上线助手`、`@release-agent` 或 `@<botUsername>`),
	 * 忽略系统评论与机器人自身回复;按真实 GitLab user.id 分级授权。
	 *
	 * @param payload Webhook 请求体
	 * @param uuid X-Gitlab-Event-UUID
	 * @returns 处理完成的 Promise(测试用;服务里不等待)
	 */
	async onNoteEvent(payload: unknown, uuid: string): Promise<void> {
		const event = parseNoteEvent(payload);
		if (!event) return;
		const config = this.deps.config();
		const project = this.projectOf(config, event.project, event.targetBranch);
		if (!project || event.actorId === config.gitlab.botUserId) return;
		const question = extractCommandMention(event.body, config.gitlab.botUsername);
		if (question === undefined) return;
		if (this.markSeen(`note-${event.noteId}`) || (uuid && this.markSeen(uuid))) return;

		const mr = await this.deps.gitlab.getMergeRequest(project.path, event.iid);
		const actorRole = this.resolveActorRole(config, event.actorId, mr.authorId);
		const replyFn = (body: string) => this.deps.gitlab.createMergeRequestNote(project.path, mr.iid, body);
		if (!actorRole) {
			await replyFn("你不在上线助手的成员名单里,无法发起对话纠偏。").catch((error: unknown) =>
				console.warn("[release-agent] 回复 MR 评论失败:", error instanceof Error ? error.message : error),
			);
			return;
		}
		const actorName = config.members[String(event.actorId)]?.name ?? mr.authorName;
		if (!question) {
			await replyFn(
				"请在 `/ra` 或 `@上线助手` 后附上你的问题或说明,例如:「`/ra` 为什么被拦截?」或「`/ra` 生产 DDL 已执行,请重新核实」。",
			).catch((error: unknown) =>
				console.warn("[release-agent] 回复 MR 评论失败:", error instanceof Error ? error.message : error),
			);
			return;
		}
		await this.handleHumanTurn({
			channel: "gitlab_note",
			project,
			mr,
			actorId: event.actorId,
			actorName,
			actorRole,
			message: question,
			replyFn,
		});
	}

	/**
	 * 接收钉钉群 `@上线助手` 机器人消息(复用同一条 Stream 长连接)
	 *
	 * 仅接受配置群(或成员私聊)的消息,发送者身份只信任钉钉 Stream 给出的 senderStaffId 并经 config.members 反查;
	 * 按文本里的 MR 引用定位目标 MR,未写编号且当前恰好只有一个活跃上线单时自动命中。
	 *
	 * @param message 钉钉机器人消息
	 */
	async onBotMessage(message: BotMessage): Promise<void> {
		if (this.markSeen(`bot-${message.messageId}`)) return;
		const config = this.deps.config();
		const app = config.dingtalkApp;
		// 群聊只响应配置的上线的群,避免机器人被拉到无关群后暴露上线单信息
		if (message.conversationType === "2" && app && message.conversationId !== app.openConversationId) return;

		const tell = async (text: string) => {
			try {
				await this.deps.notifier.send({
					title: "上线助手",
					text: `@${message.senderStaffId} ${text}`,
					atUserIds: [message.senderStaffId],
				});
			} catch (error) {
				console.warn("[release-agent] 钉钉对话回复发送失败:", error instanceof Error ? error.message : error);
			}
		};

		const entry = Object.entries(config.members).find(([, member]) => member.dingtalkUserId === message.senderStaffId);
		if (!entry) {
			await tell("你不在上线助手的成员名单里,无法与上线助手对话。");
			return;
		}
		const actorId = Number(entry[0]);
		const actorName = entry[1].name;
		// 清理可能残留的唤醒词前缀
		const cleaned = extractCommandMention(message.text, config.gitlab.botUsername) ?? message.text.trim();
		if (!cleaned) {
			await tell("请直接说明你的问题或指令,可带 MR 编号(如 `sprite!12 为什么被拦截?`);当前只有一张活跃单时可省略编号。");
			return;
		}

		const target = await this.resolveDingtalkTarget(config, cleaned);
		if (target.kind === "prompt") {
			await tell(target.message);
			return;
		}
		const { project, mr } = target;
		const actorRole = this.resolveActorRole(config, actorId, mr.authorId);
		if (!actorRole) {
			await tell("你没有访问该上线单的权限。");
			return;
		}
		const shortRepo = project.path.split("/").at(-1) ?? project.path;
		await this.handleHumanTurn({
			channel: "dingtalk_bot",
			project,
			mr,
			actorId,
			actorName,
			actorRole,
			message: cleaned,
			replyFn: (replyText) => tell(`[${shortRepo}!${mr.iid}] ${replyText}`),
		});
	}

	/** 根据经核验的 GitLab 用户 ID 确定对话角色 */
	private resolveActorRole(config: ReleaseConfig, actorId: number, authorId: number): HumanActorRole | undefined {
		if (config.approvers.includes(actorId)) return "approver";
		if (actorId === authorId) return "author";
		if (config.confirmers.includes(actorId)) return "confirmer";
		if (config.members[String(actorId)]) return "member";
		return undefined;
	}

	/** 解析钉钉群消息指向的目标 MR:支持显式引用或唯一活跃单自动命中 */
	private async resolveDingtalkTarget(
		config: ReleaseConfig,
		text: string,
	): Promise<{ kind: "hit"; project: ProjectConfig; mr: MergeRequest } | { kind: "prompt"; message: string }> {
		const ref = parseMrReference(text);
		if (ref) {
			const matchedProjects = ref.repoHint
				? config.projects.filter((project) => matchesRepoHint(project.path, ref.repoHint as string))
				: config.projects;
			if (matchedProjects.length === 0) {
				return { kind: "prompt", message: `未找到仓库 ${ref.repoHint},请确认仓库名后重试。` };
			}
			const hits: Array<{ project: ProjectConfig; mr: MergeRequest }> = [];
			for (const project of matchedProjects) {
				try {
					const mr = await this.deps.gitlab.getMergeRequest(project.path, ref.iid);
					if (mr.targetBranch === project.targetBranch) hits.push({ project, mr });
				} catch {
					// 该仓库没有此 iid 时继续查其它仓库
				}
			}
			if (hits.length === 1 && hits[0]) return { kind: "hit", project: hits[0].project, mr: hits[0].mr };
			if (hits.length > 1) {
				const list = hits.map(({ project, mr }) => `\`${project.path.split("/").at(-1)}!${mr.iid}\``).join("、");
				return { kind: "prompt", message: `多个仓库都存在 !${ref.iid}(${list}),请带上仓库短名重试。` };
			}
			return {
				kind: "prompt",
				message: `未找到 !${ref.iid} 对应的上线 MR,请确认编号和目标分支(如 \`${config.projects[0]?.path.split("/").at(-1)}!${ref.iid}\`)。`,
			};
		}

		// 未写 MR 号:扫描所有仓库的当前活跃上线单及近 7 天内已合并失败单,恰好唯一时自动命中
		const nowMs = this.now().getTime();
		const active: Array<{ project: ProjectConfig; mr: MergeRequest; state: PanelState }> = [];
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
				const failed = await this.deps.gitlab.listMergeRequests(project.path, {
					state: "merged",
					targetBranch: project.targetBranch,
					labels: config.labels.failed,
				});
				const seen = new Set<number>();
				for (const mr of [...open, ...merged, ...failed]) {
					if (seen.has(mr.iid)) continue;
					seen.add(mr.iid);
					const state = this.latestState(project.path, mr);
					if (!state || ["done", "rejected"].includes(state.status)) continue;
					if (mr.state === "merged" && state.status === "failed") {
						const failedAt = state.since ? Date.parse(state.since) : Number.NaN;
						if (!Number.isNaN(failedAt) && nowMs - failedAt > this.timings.failedVisibleMs) continue;
					}
					active.push({ project, mr, state });
				}
			} catch (error) {
				console.warn(`[release-agent] 扫描 ${project.path} 活跃单失败:`, error instanceof Error ? error.message : error);
			}
		}
		if (active.length === 1 && active[0]) {
			return { kind: "hit", project: active[0].project, mr: active[0].mr };
		}
		if (active.length === 0) {
			return {
				kind: "prompt",
				message: "当前没有进行中的上线单;如需追查指定 MR,请带上编号(例如 `sprite!12 为什么失败`)。",
			};
		}
		const lines = active
			.slice(0, 6)
			.map(({ project, mr, state }) => `- \`${project.path.split("/").at(-1)}!${mr.iid}\` ${mr.title}(${state.status})`);
		return {
			kind: "prompt",
			message: `当前有 ${active.length} 张活跃上线单,请带上 MR 编号:\n${lines.join("\n")}`,
		};
	}

	/**
	 * 统一处理经身份核验的人类对话轮次:运行中满足安全边界则 steer 插话,否则排队唤醒同一主会话
	 */
	private async handleHumanTurn(input: {
		channel: HumanChannel;
		project: ProjectConfig;
		mr: MergeRequest;
		actorId: number;
		actorName: string;
		actorRole: HumanActorRole;
		message: string;
		replyFn: (text: string) => Promise<void>;
	}): Promise<void> {
		const { channel, project, mr, actorName, actorRole, message, replyFn } = input;
		const key = this.keyOf(project.path, mr.iid);
		const currentState = this.latestState(project.path, mr);
		const sessionId = this.sessionIdFor(project.path, mr.iid, currentState);

		// 若主会话正在运行且处于安全可插话阶段(绝不向 pre-merge/pre-deploy 或高权限对话插话),直接 steer
		const active = this.activeTurns.get(sessionId);
		if (active && this.deps.runtime?.isActive(sessionId) && canSteerActiveTurn(active, actorRole)) {
			const steerText = [
				`[运行中插话 · 来源:${channel === "gitlab_note" ? "GitLab MR 评论" : "钉钉群"} · 发言人:${actorName}(${actorRole})]`,
				message,
				"请结合这条补充继续当前分析或核查;若当前轮次没有回复工具,请在最终结论里一并回应。",
			].join("\n");
			if (await this.deps.runtime.steer(sessionId, steerText)) {
				await replyFn("已转达给正在运行的上线助手,将在当前步骤完成后响应。").catch((error: unknown) =>
					console.warn("[release-agent] 发送插话回执失败:", error instanceof Error ? error.message : error),
				);
				const relays = this.steeredRelays.get(sessionId) ?? [];
				relays.push(replyFn);
				this.steeredRelays.set(sessionId, relays);
				return;
			}
		}

		await this.chatLaneOf(key).push(async () => {
			// 先按同会话串行排队,等在途的 pre-merge/pre-deploy/analyze 写完最终状态后再读最新状态并注册工具,避免漏注册 release_resume 等纠偏工具
			const laneSessionId = this.sessionIdFor(project.path, mr.iid, this.latestState(project.path, mr));
			await this.sessionLaneOf(laneSessionId).push(async () => {
				const loaded = await this.load(project, mr.iid);
				const freshMr = loaded.mr;
				const state = loaded.state;
				const targetSessionId = this.sessionIdFor(project.path, freshMr.iid, state);
				const ref = this.repoRef(project);
				await prepareRepo(this.deps.sandbox, ref, freshMr.state === "opened" ? freshMr.iid : undefined).catch(
					(error: unknown) =>
						console.warn("[release-agent] 对话前同步仓库失败:", error instanceof Error ? error.message : error),
				);
				const allJobs = state?.jobs.all.length ? state.jobs.all : await this.availableJobs(project);
				const paths = await this.changedPaths(ref, freshMr.iid, state?.mergeCommitSha);

				let replied = false;
				const handlers: StageHandlers = {
					reply: async (text) => {
						await replyFn(text);
						replied = true;
						return "已发送回复";
					},
				};

				// 作者/白名单/审批人:未合并的打开 MR 可补充分析、触发重查或调整前置依赖(已批准后仅审批人可调前置依赖)
				if (
					(actorRole === "author" || actorRole === "confirmer" || actorRole === "approver") &&
					freshMr.state === "opened" &&
					!state?.mergeCommitSha
				) {
					// 仅在未批准前允许补充上报分析,避免已批准排队/等待中的单子被误覆写回待确认
					if (!state || ["pending_confirm", "pending_approval", "blocked", "rejected"].includes(state.status)) {
						handlers.reportAnalysis = async (value) =>
							this.applyChatAnalysis(project, freshMr, allJobs, targetSessionId, actorRole, actorName, value);
					}
					handlers.recheck = async (reason) => {
						const latest = (await this.load(project, freshMr.iid)).state;
						if (latest && latest.status === "rejected" && latest.analyzedSha === freshMr.sha && actorRole !== "approver") {
							throw new Error("当前提交处于已驳回状态,只有推新提交或由审批人操作才能重新检查或解除");
						}
						this.enqueueAnalysis(project, freshMr.iid, { force: true, recheck: actorRole === "approver" });
						return `已安排重新分析(${reason})`;
					};
					if (
						state &&
						(["pending_confirm", "pending_approval", "blocked"].includes(state.status) ||
							(actorRole === "approver" && ["queued", "deferred"].includes(state.status)))
					) {
						handlers.setDeps = (input) => this.guardedSetDeps(project, freshMr.iid, actorRole, actorName, input);
					}
				}

				// 已合并失败单恢复能力:作者/白名单/审批人可重试上线(非仅合并不部署);仅审批人可标记已人工处理收口
				if (
					state?.status === "failed" &&
					state.mergeCommitSha &&
					state.approved &&
					!state.mergeOnly &&
					(actorRole === "author" || actorRole === "confirmer" || actorRole === "approver")
				) {
					const roleLabel = actorRole === "approver" ? "审批人" : actorRole === "author" ? "作者" : "白名单成员";
					handlers.retryDeploy = async (reason) =>
						this.guardedRetryDeploy(project, freshMr.iid, `${roleLabel} ${actorName}`, reason);
				}

				// 审批人专属纠偏能力:豁免非硬拦截、提前恢复推迟、推迟/等待、标记失败单已人工处理与更新 spec(绝不开放 merge / playJobs)
				if (actorRole === "approver") {
					if (state?.status === "blocked" && !state.mergeCommitSha) {
						handlers.clearBlock = async (reason) => this.guardedClearBlock(project, freshMr.iid, actorName, reason);
					}
					if (state?.status === "deferred" && state.approved) {
						handlers.resume = async (reason) => this.manualResume(project, freshMr.iid, actorName, reason);
					}
					if (state?.status === "failed" && state.mergeCommitSha) {
						handlers.resolveFailed = async (reason) =>
							this.guardedResolveFailed(project, freshMr.iid, `审批人 ${actorName}`, reason);
					}
					if (state && ["queued", "deploying", "deferred"].includes(state.status) && state.approved) {
						const group = state.mergeCommitSha && state.batch ? state.batch.members : [freshMr.iid];
						handlers.reorderJobs = (nextJobs, reason) =>
							this.guardedReorderJobs(project, group, nextJobs, reason, ["queued", "deploying", "deferred"]);
						handlers.defer = (minutes, reason, recovery) => this.defer(project, group, minutes, reason, recovery);
						handlers.deferUntil = (params) => this.deferUntil(project, group, params.at, params.reason, params.recovery);
						handlers.waitUntil = (params) => this.waitUntil(project, group, params);
						handlers.waitMr = (params) => this.waitMr(project, group, params);
						handlers.fail = (reason) => this.manualAbort(project, freshMr.iid, actorName, reason);
					}
				}

				let index = "";
				let specs: RoutedSpec[] = [];
				let specHealthBanner: string | undefined;
				try {
					const specLoaded = await this.specLane.push(async () => {
						await this.deps.specs.sync();
						const data = await this.deps.specs.load();
						// 审批人对话在同一次 specLane 锁内顺手跑确定性体检,无额外并发开销且仅对具备维护权限的角色暴露
						const lintReport =
							actorRole === "approver" ? await this.deps.specs.lint(this.specLintContext(this.deps.config())) : undefined;
						return { ...data, lintReport };
					});
					index = specLoaded.index;
					specs = routeSpecMatches(
						specLoaded.specs,
						{
							stage: humanTurnSpecStage(state?.status),
							project: project.path,
							paths,
							jobs: state?.mergeOnly ? [] : state?.jobs.selected.length ? state.jobs.selected : allJobs,
							text: `${freshMr.title}\n${message}`,
						},
						{ index },
					);
					specHealthBanner = specLoaded.lintReport ? summarizeSpecHealthBanner(specLoaded.lintReport) : undefined;
				} catch (error) {
					console.warn("[release-agent] 对话读取 spec 失败:", error instanceof Error ? error.message : error);
				}

				const specBundle = this.buildSpecHandlers({
					project,
					mr: freshMr,
					allowLint: actorRole === "approver",
					allowWrite: actorRole === "approver",
					allowArchive: actorRole === "approver",
				});
				Object.assign(handlers, specBundle.handlers);

				const allowedToolNames = createReleaseTools(handlers).map((item) => item.name);
				const crossFacts = await this.crossRepoActiveFacts(project, freshMr);
				const facts = [
					...(state ? analysisFacts(freshMr, state) : ["尚未完成首次分析"]),
					...(state?.result ? [`最近结果:${state.result}`] : []),
					...(state?.status === "deferred" && state.recovery ? [`恢复条件:${state.recovery}`] : []),
					...(specHealthBanner ? [specHealthBanner] : []),
					...crossFacts,
				];
				let batchProgress: string[] | undefined;
				if (state?.batch && state.batch.members.length > 1) {
					const batchMembers = await this.loadMembers(project, state.batch.members).catch(() => [] as BatchMember[]);
					const jobs = batchJobs(state);
					const lines: string[] = [
						`批次 ID:${state.batch.id},成员:${state.batch.members.map((id) => `!${id}`).join("、")}`,
						...(jobs.length > 0 ? [`合批 job 顺序:${jobs.join(" → ")}`] : []),
					];
					if (batchMembers.length > 0) {
						lines.push(`成员状态:${batchMembers.map(({ mr: m, state: s }) => `!${m.iid}=${s.status}`).join("、")}`);
						const rec = reconcileBatchMembers(batchMembers, jobs);
						if (rec.ok) {
							const playedEntries = Object.entries(rec.played);
							if (playedEntries.length > 0) {
								lines.push(
									`已点 job:${playedEntries
										.map(([name, jobId]) => {
											const pid = rec.playedPipelines[name] ?? rec.pipelineId;
											return `${name}(job #${jobId}${pid !== undefined ? `,pipeline #${pid}` : ""})`;
										})
										.join("、")}`,
								);
							}
							if (rec.rollout?.deleted?.length) {
								lines.push(
									`已自动删旧 Pod(${rec.rollout.deployment}):${rec.rollout.deleted.map((d) => `${d.pod}(${shortTime(d.at)})`).join("、")}`,
								);
							}
							if (rec.rollout?.strategy) {
								const s = rec.rollout.strategy;
								const statusText = s.restoredAt
									? s.restoreSkippedReason
										? `恢复跳过(${s.restoreSkippedReason})`
										: `已于 ${shortTime(s.restoredAt)} 恢复为 ${formatStrategyPair(s.original)}`
									: `待恢复为 ${formatStrategyPair(s.original)}`;
								lines.push(
									`滚动策略自愈(${rec.rollout.deployment}):${shortTime(s.appliedAt)} 临时切 ${formatStrategyPair(s.temporary)}(${statusText})`,
								);
							}
						} else {
							lines.push(`合批状态异常:${rec.conflict}`);
						}
					}
					if (state.wait) {
						lines.push(`当前等待条件:${state.wait.reason}(最晚 ${shortTime(state.wait.deadline)})`);
					} else if (state.deferUntil) {
						lines.push(`当前推迟至:${shortTime(state.deferUntil)}`);
					}
					if (state.status === "deferred" && state.recovery) {
						lines.push(`恢复条件:${state.recovery}`);
					}
					batchProgress = lines;
				}
				const prompt = buildHumanTurnPrompt({
					channel,
					actorName,
					actorRole,
					message,
					project: project.path,
					mr: {
						iid: freshMr.iid,
						title: freshMr.title,
						authorName: freshMr.authorName,
						webUrl: freshMr.webUrl,
						sha: freshMr.sha,
						state: freshMr.state,
					},
					status: state?.status ?? "未分析",
					analyzedSha: state?.analyzedSha,
					jobs: state?.jobs ?? { all: allJobs, selected: [] },
					mergeOnly: state?.mergeOnly,
					repoDir: repoDir(ref),
					targetBranch: project.targetBranch,
					testBranch: project.testBranch,
					facts,
					batchProgress,
					specIndex: index,
					specs,
					allowedTools: allowedToolNames,
				});

				const runOutcome = await this.executeStageRun({
					stage: "chat",
					project,
					mr: freshMr,
					prompt,
					handlers,
					sessionId: targetSessionId,
					trigger: channel,
					actor: actorName,
					role: actorRole,
					withinSessionLane: targetSessionId === laneSessionId,
					onRetry: specBundle.resetReadCoverage,
				});

				// 模型未显式调 release_reply 时,自动把最终答复发回原渠道,避免已读不回
				if (!replied) {
					const fallback = runOutcome.text?.trim() || "已完成核查,当前状态见 MR 上线面板。";
					await replyFn(fallback).catch((error: unknown) =>
						console.warn("[release-agent] 兜底回复发送失败:", error instanceof Error ? error.message : error),
					);
				}
			});
		});
	}

	/** 对话轮次调用 release_report_analysis 时写回面板;严格守住非审批人不可在同一提交上解除拦截 */
	private async applyChatAnalysis(
		project: ProjectConfig,
		mr: MergeRequest,
		allJobs: string[],
		sessionId: string,
		actorRole: HumanActorRole,
		actorName: string,
		report: AnalysisReport,
	): Promise<string> {
		const ref = this.repoRef(project);
		const testMerges = await findTestMerges(this.deps.sandbox, ref, mr.sha);
		const hardChecks: CheckItem[] = [
			testMerges.length > 0
				? { level: "block", text: `源分支混入 ${project.testBranch} 分支提交:${testMerges.join(";")}` }
				: { level: "ok", text: `未混入 ${project.testBranch} 分支提交` },
			...mergeabilityChecks(mr),
		];
		const { reasons, selected, mergeOnly } = extractReportedJobs(report, allJobs);
		const { deps: reportedDeps, warnings: depWarnings } =
			report.dependsOn !== undefined
				? await this.sanitizeReportedDeps(project, mr.iid, report.dependsOn)
				: { deps: undefined, warnings: [] };
		const checks = [...hardChecks, ...report.checks, ...depWarnings.map((text): CheckItem => ({ level: "warn", text }))];
		const now = this.now().toISOString();

		return this.lock.push(async () => {
			const fresh = await this.deps.gitlab.getMergeRequest(project.path, mr.iid);
			if (fresh.state !== "opened" || fresh.sha !== mr.sha) {
				throw new Error("MR 状态或提交已变化,本次分析结果未写入");
			}
			const previous = this.latestState(project.path, fresh);
			if (previous && !["pending_confirm", "pending_approval", "blocked", "rejected"].includes(previous.status)) {
				throw new Error("当前 MR 已批准进入上线流程,不能通过重新上报分析覆盖状态;调整前置依赖请使用 release_set_deps");
			}
			const hasPreviousPlan = Boolean(previous && (previous.jobs.selected.length > 0 || previous.mergeOnly));
			validateReportedJobs(report, allJobs, { allowEmpty: hasPreviousPlan });
			// 若本次上报了非空 dependsOn 但全部被判定无效,保留原有合法依赖而不是静默清空
			const allReportedInvalid =
				report.dependsOn !== undefined &&
				report.dependsOn.length > 0 &&
				(reportedDeps?.length ?? 0) === 0 &&
				depWarnings.length > 0;
			const nextDeps = reportedDeps !== undefined && !allReportedInvalid ? reportedDeps : previous?.dependsOn;
			// 代码守卫:同一提交处于已拦截状态时,作者/白名单不能借重新上报绕过拦截,且保留原始拦截原因供审批人后续豁免引用
			if (previous?.status === "blocked" && previous.analyzedSha === fresh.sha && actorRole !== "approver") {
				const existingBlocks = previous.analysis.checks.filter((check) => check.level === "block");
				const mergedChecks = checks.some((check) => check.level === "block") ? checks : [...existingBlocks, ...checks];
				const preservedBlockedReason = extractBlockedReason(previous);
				await this.persist(project, fresh, {
					...previous,
					sessionId,
					...(preservedBlockedReason ? { blockedReason: preservedBlockedReason } : {}),
					...(nextDeps && nextDeps.length > 0 ? { dependsOn: nextDeps } : { dependsOn: undefined }),
					analysis: {
						summary: report.summary,
						reasons: Object.keys(reasons).length > 0 ? reasons : previous.analysis.reasons,
						checks: mergedChecks,
						risks: report.risks,
						postActions: report.postActions,
					},
					result: resultLine(now, "⛔", `${actorName}补充说明已记录;当前仍处于已拦截状态,需推新提交或由审批人豁免`),
					sequence: previous.sequence + 1,
				});
				return "已更新分析说明;当前仍为已拦截状态,非审批人无法在同一提交上解除拦截,请推新提交或请审批人豁免";
			}

			const blocked = checks.some((check) => check.level === "block");
			const blockedReason = blocked
				? checks
						.filter((check) => check.level === "block")
						.map((check) => compactText(check.text))
						.filter(Boolean)
						.join("；")
				: "";
			// 对话重上报显式传 mergeOnly=true 时清空已选 job 并切换模式,避免错误沿用旧的 previous.jobs.selected
			const nextSelected = mergeOnly ? [] : selected.length > 0 ? selected : (previous?.jobs.selected ?? []);
			const nextMergeOnly = mergeOnly ? true : nextSelected.length > 0 ? undefined : previous?.mergeOnly;
			const preservedWaivers =
				previous?.analyzedSha === fresh.sha && previous.status !== "rejected" && previous.waivedBlocks?.length
					? previous.waivedBlocks.filter((item) => item.sha === fresh.sha)
					: undefined;
			const nextState: PanelState = {
				v: 1,
				status: blocked ? "blocked" : "pending_confirm",
				...(blockedReason ? { blockedReason } : {}),
				sessionId,
				analyzedSha: fresh.sha,
				jobs: { all: allJobs, selected: nextSelected },
				...(nextMergeOnly ? { mergeOnly: true } : {}),
				...(nextDeps && nextDeps.length > 0 ? { dependsOn: nextDeps } : {}),
				...(preservedWaivers && preservedWaivers.length > 0 ? { waivedBlocks: preservedWaivers } : {}),
				analysis: {
					summary: report.summary,
					reasons,
					checks,
					risks: report.risks,
					postActions: report.postActions,
				},
				notified: [],
				result: resultLine(
					now,
					blocked ? "⛔" : "🔍",
					blocked ? `${actorName}复查后仍存在拦截项` : `${actorName}复查完成,请确认上线`,
				),
				sequence: (previous?.sequence ?? 0) + 1,
			};
			await this.persist(project, fresh, nextState, blocked ? "blocked" : "confirm");
			return blocked ? "已更新分析(仍有拦截项)" : "已更新分析,状态已进入待确认";
		});
	}

	/**
	 * 审批人受守卫豁免非硬规则拦截
	 *
	 * 硬守卫:MR 必须打开、非草稿、HEAD 未变、未混入 test 分支提交、无合并冲突;
	 * 任一硬规则失败直接抛错拒绝。通过后仅放行到待确认/待审批,不直接批准或合并。
	 */
	private async guardedClearBlock(
		project: ProjectConfig,
		iid: number,
		actorName: string,
		reason: string,
	): Promise<string> {
		const ref = this.repoRef(project);
		await prepareRepo(this.deps.sandbox, ref, iid);
		return this.lock.push(async () => {
			const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
			const state = this.latestState(project.path, mr);
			if (!state || state.status !== "blocked") throw new Error("当前不是已拦截状态,无需豁免");
			if (state.mergeCommitSha) throw new Error("MR 已合并,不能使用合并前豁免");
			if (mr.state !== "opened") throw new Error(`MR 当前状态为 ${mr.state},不能豁免`);
			if (mr.draft) throw new Error("MR 是草稿状态(硬规则),不能豁免");
			if (mr.sha !== state.analyzedSha) {
				throw new Error("源分支 HEAD 已变化(硬规则),请等待新提交重新分析");
			}
			const testMerges = await findTestMerges(this.deps.sandbox, ref, mr.sha);
			const hardBlocks = [
				...(testMerges.length > 0 ? [`源分支混入 ${project.testBranch} 分支提交:${testMerges.join(";")}`] : []),
				...mergeabilityChecks(mr)
					.filter((check) => check.level === "block")
					.map((check) => check.text),
			];
			if (hardBlocks.length > 0) {
				throw new Error(`存在不可豁免的硬规则拦截(${hardBlocks.join(";")}),必须修复后推新提交`);
			}

			const now = this.now().toISOString();
			const cleanReason = compactText(reason) || "审批人已接受对应非硬风险";
			const blockedReason = extractBlockedReason(state);
			const waivedBlocks = mergeWaivedBlocks(state.waivedBlocks, {
				actorName,
				at: now,
				sha: mr.sha,
				reason: cleanReason,
				...(blockedReason ? { blockedReason } : {}),
			});
			const checks: CheckItem[] = state.analysis.checks.map((check) =>
				check.level === "block"
					? { level: "warn", text: `${check.text} [审批人 ${actorName} 已豁免:${cleanReason}]` }
					: check,
			);
			const keepConfirmed = Boolean(
				state.confirmed && state.confirmed.sha === mr.sha && (state.jobs.selected.length > 0 || state.mergeOnly),
			);
			const targetStatus: ReleaseStatus = keepConfirmed ? "pending_approval" : "pending_confirm";
			const notifyKey: NotifyKey = keepConfirmed ? "approval" : "confirm";
			const next: PanelState = {
				...state,
				status: targetStatus,
				// 旧版面板可能保留过期勾选。只沿用有效确认，保证回到待确认或待审批后能重新勾选。
				confirmed: keepConfirmed ? state.confirmed : undefined,
				approved: undefined,
				evidence: undefined,
				waivedBlocks,
				analysis: { ...state.analysis, checks },
				notified: state.notified.filter((key) => key !== notifyKey),
				result: resultLine(
					now,
					"✅",
					`审批人 ${actorName} 已豁免非硬拦截(${cleanReason}),${keepConfirmed ? "等待审批" : "请作者确认"}`,
				),
				sequence: state.sequence + 1,
			};
			await this.persist(project, mr, next, notifyKey);
			return `已豁免非硬拦截并记入当前提交豁免记录,状态已流转到${keepConfirmed ? "待审批" : "待确认"}(真实合并仍需走审批签字)`;
		});
	}

	/** 受守卫调整当前未合并 MR 的跨仓前置依赖列表 */
	private async guardedSetDeps(
		project: ProjectConfig,
		iid: number,
		actorRole: HumanActorRole,
		actorName: string,
		input: { deps: DepInput[]; reason: string },
	): Promise<string> {
		const validated = input.deps.length > 0 ? await this.validateDeps(project, iid, input.deps) : [];
		const cleanReason = compactText(input.reason) || "更新前置依赖";
		let shouldEnqueue = false;
		let abnormalAlert: { text: string; recovery?: string; abnormal: Array<{ dep: DepSpec; status: string }> } | undefined;
		const message = await this.lock.push(async () => {
			const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
			const state = this.latestState(project.path, mr);
			if (!state || mr.state !== "opened" || state.mergeCommitSha) {
				throw new Error("已合并或未初始化的 MR 不能修改前置依赖");
			}
			if (state.status === "queued" || state.status === "deferred") {
				if (actorRole !== "approver") throw new Error("已批准的 MR 只有审批人可以调整前置依赖");
			} else if (!["pending_confirm", "pending_approval", "blocked"].includes(state.status)) {
				throw new Error(`当前状态(${state.status})不能修改前置依赖`);
			}
			const now = this.now().toISOString();
			const label =
				validated.length > 0
					? validated.map((dep) => `${formatDepShort(dep)}(${depMilestoneLabel(dep.until)})`).join("、")
					: "无";
			const nextDependsOn = validated.length > 0 ? validated : undefined;
			// 审批人重新设定前置依赖时清除旧豁免列表,避免升级里程碑或改绑后仍被旧豁免跳过
			const nextResumed = state.resumed
				? { actorName: state.resumed.actorName, at: state.resumed.at, reason: state.resumed.reason }
				: undefined;
			if (state.status === "pending_approval") {
				await this.persist(project, mr, {
					...state,
					status: "pending_confirm",
					confirmed: undefined,
					dependsOn: nextDependsOn,
					resumed: nextResumed,
					notified: state.notified.filter((key) => key !== "approval"),
					result: resultLine(now, "✏️", `${actorName}调整了前置依赖(${label}):${cleanReason},请重新确认`),
					sequence: state.sequence + 1,
				});
				return `已更新前置依赖(${label}),状态已退回待确认`;
			}
			if (state.status === "deferred" && state.waitDeps?.length) {
				const key = this.keyOf(project.path, iid);
				this.nextWaitCheck.delete(key);
				this.depAlerted.delete(key);
				this.depWakePending.delete(key);
				const evalResult = validated.length > 0 ? await this.evaluateDependencies(validated) : undefined;
				const unmet = evalResult
					? [...evalResult.abnormal.map((item) => item.dep), ...evalResult.pending.map((item) => item.dep)]
					: [];
				if (unmet.length === 0) {
					await this.persist(project, mr, {
						...state,
						status: "queued",
						dependsOn: nextDependsOn,
						resumed: nextResumed,
						waitDeps: undefined,
						deferUntil: undefined,
						recovery: undefined,
						notified: state.notified.filter((k) => k !== "deferred"),
						result: resultLine(now, "▶️", `${actorName}更新前置依赖(${label}):${cleanReason},已满足条件并恢复排队`),
						sequence: state.sequence + 1,
					});
					shouldEnqueue = true;
					return `已更新前置依赖(${label}),当前已满足条件并重新排入上线队列`;
				}
				const hasAbnormal = Boolean(evalResult && evalResult.abnormal.length > 0);
				const text =
					hasAbnormal && evalResult
						? `前置单异常(${formatDepAbnormalList(evalResult.abnormal)}),当前单继续暂停并保留审批`
						: `${actorName}更新前置依赖(${label}):${cleanReason}`;
				const recovery =
					hasAbnormal && evalResult
						? `请处理异常前置单 ${formatDepAbnormalList(evalResult.abnormal)},修复上线后自动继续;或由审批人 @上线助手 放行/终止`
						: `前置单 ${label} 达标后自动唤醒继续上线,也可由审批人 @上线助手 提前放行`;
				await this.persist(project, mr, {
					...state,
					dependsOn: nextDependsOn,
					resumed: nextResumed,
					waitDeps: validated,
					deferUntil: new Date(this.now().getTime() + DEP_FALLBACK_POLL_MINUTES * 60_000).toISOString(),
					recovery,
					result: resultLine(now, hasAbnormal ? "⚠️" : "⏳", text),
					sequence: state.sequence + 1,
				});
				if (hasAbnormal && evalResult) {
					abnormalAlert = { text, recovery, abnormal: evalResult.abnormal };
				}
				return `已更新前置依赖(${label}),继续等待未达标前置单`;
			}
			await this.persist(project, mr, {
				...state,
				dependsOn: nextDependsOn,
				resumed: nextResumed,
				result: resultLine(now, "✏️", `${actorName}更新了前置依赖(${label}):${cleanReason}`),
				sequence: state.sequence + 1,
			});
			return `已更新前置依赖(${label})`;
		});
		if (abnormalAlert) {
			const sent = await this.sendDepAbnormalAlert(project, [iid], abnormalAlert.text, abnormalAlert.recovery);
			if (sent) this.markAbnormalAlerted(project.path, [iid], abnormalAlert.abnormal);
		}
		if (shouldEnqueue) this.enqueueRelease(project);
		return message;
	}

	/** 审批人手动提前恢复推迟/等待中的上线单 */
	private async manualResume(project: ProjectConfig, iid: number, actorName: string, reason: string): Promise<string> {
		const now = this.now().toISOString();
		const cleanReason = compactText(reason) || "审批人提前恢复上线";
		const resumedIids = await this.lock.push(async () => {
			const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
			const state = this.latestState(project.path, mr);
			if (!state || state.status !== "deferred" || !state.approved) {
				throw new Error("当前不在已批准的推迟/等待状态,无法恢复");
			}
			const group = state.mergeCommitSha && state.batch ? state.batch.members : [iid];
			const waivedDeps = (state.waitDeps ?? []).map((dep) => depKey(dep.project, dep.iid));
			const members: BatchMember[] = [];
			for (const memberIid of group) {
				const memberMr = memberIid === iid ? mr : await this.deps.gitlab.getMergeRequest(project.path, memberIid);
				const current = this.latestState(project.path, memberMr);
				if (!current || current.status !== "deferred" || !current.approved) continue;
				const k = this.keyOf(project.path, memberIid);
				this.nextWaitCheck.delete(k);
				this.depAlerted.delete(k);
				this.depWakePending.delete(k);
				members.push({
					mr: memberMr,
					state: {
						...current,
						status: current.mergeCommitSha ? "deploying" : "queued",
						deferUntil: undefined,
						wait: undefined,
						waitDeps: undefined,
						recovery: undefined,
						resumed: {
							actorName,
							at: now,
							reason: cleanReason,
							...(waivedDeps.length > 0 ? { waivedDeps } : {}),
						},
						notified: current.notified.filter((key) => key !== "deferred"),
						result: resultLine(now, "▶️", `审批人 ${actorName} 提前恢复上线:${cleanReason}`),
						sequence: current.sequence + 1,
					},
				});
			}
			for (const member of members) {
				await this.persist(project, member.mr, member.state);
			}
			return members.map(({ mr: memberMr }) => memberMr.iid);
		});
		this.enqueueRelease(project);
		return `已恢复上线(${resumedIids.map((id) => `!${id}`).join("、")}),已重新排入上线队列`;
	}

	/** 审批人手动终止自动上线(人工逃生阀),清理推迟状态并立即释放同仓队列 */
	private async manualAbort(project: ProjectConfig, iid: number, actorName: string, reason: string): Promise<string> {
		const cleanReason = compactText(reason) || "审批人人工接管";
		const text = `审批人 ${actorName} 终止自动上线:${cleanReason}`;
		const now = this.now().toISOString();
		let unrestored: { deployment: string; appliedAt: string } | undefined;
		const abortedIids = await this.lock.push(async () => {
			const config = this.deps.config();
			const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
			const state = this.latestState(project.path, mr);
			if (!state || !["queued", "deploying", "deferred"].includes(state.status) || !state.approved) {
				throw new Error("当前状态无法终止自动上线");
			}
			const group = state.mergeCommitSha && state.batch ? state.batch.members : [iid];
			const members: BatchMember[] = [];
			for (const memberIid of group) {
				const memberMr = memberIid === iid ? mr : await this.deps.gitlab.getMergeRequest(project.path, memberIid);
				const current = this.latestState(project.path, memberMr);
				if (!current) continue;
				if (current.rollout?.strategy && !current.rollout.strategy.restoredAt) {
					unrestored = { deployment: current.rollout.deployment, appliedAt: current.rollout.strategy.appliedAt };
				}
				const k = this.keyOf(project.path, memberIid);
				this.nextWaitCheck.delete(k);
				this.depAlerted.delete(k);
				this.depWakePending.delete(k);
				members.push({
					mr: memberMr,
					state: {
						...current,
						status: "failed",
						deferUntil: undefined,
						wait: undefined,
						waitDeps: undefined,
						recovery: undefined,
						retryPackageOnDeploy: undefined,
						strictRolloutGuard: undefined,
						...(!current.mergeCommitSha ? { approved: undefined, batch: undefined } : {}),
						result: resultLine(now, "🛑", text),
						sequence: current.sequence + 1,
					},
				});
			}
			if (members.length === 1) {
				const only = members[0] as BatchMember;
				await this.persist(project, only.mr, only.state, "failed", [text]);
			} else if (members.length > 1) {
				let sent = false;
				let note = "";
				if (config.features.execute && members.some(({ state: s }) => !s.notified.includes("failed"))) {
					try {
						await this.deps.notifier.send(this.batchMessage("failed", project, members, [text]));
						sent = true;
					} catch (error) {
						console.warn("[release-agent] 群通知发送失败:", error instanceof Error ? error.message : error);
						note = "(群通知发送失败,请直接查看 MR)";
					}
				}
				for (const { mr: memberMr, state: nextState } of members) {
					let next = nextState;
					if (note) next = { ...next, result: `${next.result}${note}` };
					if (sent && !next.notified.includes("failed")) next = { ...next, notified: [...next.notified, "failed"] };
					await this.persist(project, memberMr, next);
				}
			}
			return members.map(({ mr: memberMr }) => memberMr.iid);
		});
		if (unrestored) {
			this.scheduleStrategyRestore(
				project,
				abortedIids,
				unrestored.deployment,
				unrestored.appliedAt,
				"审批人手动终止上线",
			);
		}
		this.enqueueRelease(project);
		return `已终止自动上线(${abortedIids.map((id) => `!${id}`).join("、")}),已释放同仓上线队列`;
	}

	/**
	 * 在状态锁内重试已合并失败单的部署流程(面板勾选与对话工具共用)
	 *
	 * 只允许对已合并、已批准、非「仅合并不部署」且处于 `failed` 的单/同批成员执行;
	 * 核验并保留所有未明确失败的已点 job(严禁重复点击已成功的 deploy-submit),
	 * 仅清理明确失败/取消的 submit 记录,同时标记 `retryPackageOnDeploy: true` 让本轮打包允许主动重跑一次。
	 */
	private async retryDeployLocked(
		project: ProjectConfig,
		iid: number,
		actorLabel: string,
		reason: string,
	): Promise<number[]> {
		const config = this.deps.config();
		if (!config.features.execute) throw new Error("只读试运行期间不支持重试上线");
		const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
		const state = this.latestState(project.path, mr);
		if (!state || state.status !== "failed" || !state.mergeCommitSha || !state.approved || state.mergeOnly) {
			throw new Error("当前状态不支持重试上线");
		}
		const group = state.batch ? state.batch.members : [iid];
		const loaded: BatchMember[] = [];
		for (const memberIid of group) {
			const memberMr = memberIid === iid ? mr : await this.deps.gitlab.getMergeRequest(project.path, memberIid);
			const current = this.latestState(project.path, memberMr);
			if (!current) throw new Error(`批内成员 !${memberIid} 缺少有效面板状态,无法重试上线`);
			if (current.status !== "failed" || !current.mergeCommitSha || !current.approved || current.mergeOnly) {
				throw new Error(`批内成员 !${memberIid} 当前状态(${current.status})不支持重试上线`);
			}
			loaded.push({ mr: memberMr, state: current });
		}
		const leadState = (loaded.at(-1) as BatchMember).state;
		const jobs = batchJobs(leadState);
		const reconciled = reconcileBatchMembers(loaded, jobs);
		if (!reconciled.ok) throw new Error(`批内状态冲突,无法重试上线:${reconciled.conflict}`);

		const keptPlayed: Record<string, number> = { ...reconciled.played };
		const keptPipelines: Record<string, number> = { ...reconciled.playedPipelines };
		let keptPipelineId = reconciled.pipelineId;
		const playedEntries = Object.entries(reconciled.played);
		if (playedEntries.length > 0) {
			const jobsByPipeline = new Map<number, Job[]>();
			for (const [jobName, jobId] of playedEntries) {
				const pid = reconciled.playedPipelines[jobName] ?? (playedEntries.length === 1 ? reconciled.pipelineId : undefined);
				if (pid === undefined) continue;
				try {
					let pipelineJobs = jobsByPipeline.get(pid);
					if (!pipelineJobs) {
						pipelineJobs = await this.childJobs(project, pid);
						jobsByPipeline.set(pid, pipelineJobs);
					}
					// 只清理明确失败/取消的 submit job;已成功的 submit(含后续 verify 失败)与未明确失败的一律保留,严禁重复点击
					const latest = latestJobsByName(pipelineJobs);
					const submit = latest.find((item) => item.name === jobName) ?? pipelineJobs.find((item) => item.id === jobId);
					if (submit && (submit.status === "failed" || submit.status === "canceled")) {
						delete keptPlayed[jobName];
						delete keptPipelines[jobName];
					}
				} catch (error) {
					console.warn(
						`[release-agent] 重试上线核验已点 job ${jobName} 失败,保守保留已点记录:`,
						error instanceof Error ? error.message : error,
					);
				}
			}
			const remainingNames = Object.keys(keptPlayed);
			if (remainingNames.length === 0) {
				keptPipelineId = undefined;
			} else {
				const lastRemaining = [...jobs.filter((name) => keptPlayed[name] !== undefined), ...remainingNames].at(-1);
				keptPipelineId = (lastRemaining ? keptPipelines[lastRemaining] : undefined) ?? reconciled.pipelineId;
			}
		}

		const now = this.now().toISOString();
		const cleanReason = compactText(reason) || "重试上线";
		const hasPlayed = Object.keys(keptPlayed).length > 0;
		const hasPipelines = Object.keys(keptPipelines).length > 0;
		const text = `${actorLabel}触发重试上线:${cleanReason}`;
		for (const member of loaded) {
			const k = this.keyOf(project.path, member.mr.iid);
			this.nextWaitCheck.delete(k);
			this.depAlerted.delete(k);
			this.depWakePending.delete(k);
			const nextState: PanelState = {
				...member.state,
				status: "deploying",
				pipelineId: keptPipelineId,
				played: hasPlayed ? { ...keptPlayed } : undefined,
				playedPipelines: hasPipelines ? { ...keptPipelines } : undefined,
				retryPackageOnDeploy: true,
				strictRolloutGuard: true,
				deferUntil: undefined,
				wait: undefined,
				waitDeps: undefined,
				recovery: undefined,
				evidence: undefined,
				// 清掉旧的 failed 通知去重键,保证若本轮重试再次失败仍能正常发出告警
				notified: member.state.notified.filter((key) => key !== "failed"),
				result: resultLine(now, "🔁", text),
				sequence: member.state.sequence + 1,
			};
			await this.persist(project, member.mr, nextState);
		}
		return loaded.map(({ mr: memberMr }) => memberMr.iid);
	}

	/** 对话入口触发重试已合并失败单:获取主状态锁执行后再推入上线队列 */
	private async guardedRetryDeploy(
		project: ProjectConfig,
		iid: number,
		actorLabel: string,
		reason: string,
	): Promise<string> {
		const iids = await this.lock.push(() => this.retryDeployLocked(project, iid, actorLabel, reason));
		this.enqueueRelease(project);
		return `已重新进入部署流程(${iids.map((id) => `!${id}`).join("、")}),已排入上线队列`;
	}

	/**
	 * 在状态锁内把已合并失败单收口为已上线(审批人人工处理完成后确认,面板勾选与对话工具共用)
	 *
	 * 同批失败成员统一转为 `done`,切换标签(`failed` → `done`),发收口通知并触发跨仓下游唤醒与工单打标。
	 */
	private async resolveFailedLocked(
		project: ProjectConfig,
		iid: number,
		actorLabel: string,
		reason: string,
	): Promise<{ iids: number[]; unrestored?: { deployment: string; appliedAt: string } }> {
		const config = this.deps.config();
		if (!config.features.execute) throw new Error("只读试运行期间不支持标记已人工处理");
		const mr = await this.deps.gitlab.getMergeRequest(project.path, iid);
		const state = this.latestState(project.path, mr);
		if (!state || state.status !== "failed" || !state.mergeCommitSha) {
			throw new Error("当前状态不支持标记已人工处理");
		}
		const group = state.batch ? state.batch.members : [iid];
		const now = this.now().toISOString();
		const cleanReason = compactText(reason) || "已人工完成处理";
		const text = `${actorLabel}标记已人工处理:${cleanReason}`;
		const members: BatchMember[] = [];
		let unrestored: { deployment: string; appliedAt: string } | undefined;
		for (const memberIid of group) {
			const memberMr = memberIid === iid ? mr : await this.deps.gitlab.getMergeRequest(project.path, memberIid);
			const current = this.latestState(project.path, memberMr);
			if (!current) throw new Error(`批内成员 !${memberIid} 缺少有效面板状态,无法标记已人工处理`);
			if (current.status !== "failed" || !current.mergeCommitSha) {
				throw new Error(`批内成员 !${memberIid} 当前状态(${current.status})不支持标记已人工处理`);
			}
			if (current.rollout?.strategy && !current.rollout.strategy.restoredAt) {
				unrestored = { deployment: current.rollout.deployment, appliedAt: current.rollout.strategy.appliedAt };
			}
			const k = this.keyOf(project.path, memberIid);
			this.nextWaitCheck.delete(k);
			this.depAlerted.delete(k);
			this.depWakePending.delete(k);
			members.push({
				mr: memberMr,
				state: {
					...current,
					status: "done",
					deferUntil: undefined,
					wait: undefined,
					waitDeps: undefined,
					recovery: undefined,
					retryPackageOnDeploy: undefined,
					strictRolloutGuard: undefined,
					evidence: undefined,
					result: resultLine(now, "✅", text),
					sequence: current.sequence + 1,
				},
			});
		}
		if (members.length === 1) {
			const only = members[0] as BatchMember;
			await this.persist(project, only.mr, only.state, "done", [text]);
		} else if (members.length > 1) {
			let sent = false;
			let note = "";
			if (config.features.execute && members.some(({ state: s }) => !s.notified.includes("done"))) {
				try {
					await this.deps.notifier.send(this.batchMessage("done", project, members, [text]));
					sent = true;
				} catch (error) {
					console.warn("[release-agent] 群通知发送失败:", error instanceof Error ? error.message : error);
					note = "(群通知发送失败,请直接查看 MR)";
				}
			}
			for (const { mr: memberMr, state: nextState } of members) {
				let next = nextState;
				if (note) next = { ...next, result: `${next.result}${note}` };
				if (sent && !next.notified.includes("done")) next = { ...next, notified: [...next.notified, "done"] };
				await this.persist(project, memberMr, next);
			}
		}
		await this.labelWorkorders(members);
		return {
			iids: members.map(({ mr: memberMr }) => memberMr.iid),
			...(unrestored ? { unrestored } : {}),
		};
	}

	/** 对话入口由审批人标记已合并失败单为已人工处理 */
	private async guardedResolveFailed(
		project: ProjectConfig,
		iid: number,
		actorLabel: string,
		reason: string,
	): Promise<string> {
		const resolved = await this.lock.push(() => this.resolveFailedLocked(project, iid, actorLabel, reason));
		if (resolved.unrestored) {
			this.scheduleStrategyRestore(
				project,
				resolved.iids,
				resolved.unrestored.deployment,
				resolved.unrestored.appliedAt,
				"人工收口恢复",
			);
		}
		return `已将 ${resolved.iids.map((id) => `!${id}`).join("、")} 标记为已人工处理(已上线)`;
	}

	// ---------- 复盘 ----------

	private enqueueRetro(context: RetroContext): void {
		void this.analysisLaneOf(context.project.path).push(async () => {
			if (context.batchIids && context.batchIids.length > 1) {
				const batch = await this.loadMembers(context.project, context.batchIids);
				const lead = batch.at(-1);
				const iids = batch.map(({ mr }) => mr.iid);
				const batchId = context.batchId ?? lead?.state.batch?.id;
				if (lead && batch.length > 1 && batchId) {
					const { sessionId, continuing } = await this.resolveBatchSessionId(context.project.path, batchId, iids);
					const others = batch.slice(0, -1).map(({ mr }) => mr);
					const batchFacts = [`本批 MR(按合并顺序):${batch.map(({ mr }) => `!${mr.iid} ${mr.title}`).join(";")}`];
					await this.runAgentStage(
						"retro",
						context.project,
						lead.mr,
						{ all: lead.state.jobs.all, selected: batchJobs(lead.state) },
						[],
						[context.what, ...batchFacts, ...batch.flatMap(({ mr, state }) => analysisFacts(mr, state))],
						{},
						others,
						{
							sessionId,
							sessionStage: "batch",
							continuingSession: continuing,
							batchId,
							batchIids: iids,
							batchContext: { batchId, members: iids },
							allowSpecWrite: context.allowSpecWrite,
						},
					);
					return;
				}
			}

			const mr = await this.deps.gitlab.getMergeRequest(context.project.path, context.iid);
			const state = this.latestState(context.project.path, mr);
			const hadSession = Boolean(state?.sessionId ?? this.mrSessions.get(this.keyOf(context.project.path, mr.iid)));
			await this.runAgentStage(
				"retro",
				context.project,
				mr,
				state?.jobs ?? { all: [], selected: [] },
				[],
				[context.what],
				{},
				[],
				{
					sessionId: this.sessionIdFor(context.project.path, mr.iid, state),
					continuingSession: hadSession,
					allowSpecWrite: context.allowSpecWrite,
				},
			);
		});
	}

	// ---------- 工具方法 ----------

	/**
	 * 以批为单位运行 agent 阶段:单 MR 沿用该 MR 持久会话;≥2 个已合并 MR 走独立 batch 会话
	 *
	 * 最后合并的成员作为主 MR,其余成员的描述和全批绑定提交 SHA 的分析结论一并交给 agent(不混入各 MR 私有对话)。
	 */
	private async runBatchStage(
		stage: Stage,
		project: ProjectConfig,
		batch: BatchMember[],
		paths: string[],
		facts: string[],
		handlers: StageHandlers,
	): Promise<{ evidence?: { sessionId: string; toolCallId: string }; sessionId?: string; text?: string }> {
		const lead = batch.at(-1) as BatchMember;
		const others = batch.slice(0, -1).map(({ mr }) => mr);
		const iids = batch.map(({ mr }) => mr.iid);
		const batchFacts =
			others.length > 0 ? [`本批 MR(按合并顺序):${batch.map(({ mr }) => `!${mr.iid} ${mr.title}`).join(";")}`] : [];

		if (batch.length > 1) {
			const batchId = lead.state.batch?.id ?? `${iids[0]}@${this.now().toISOString()}`;
			const { sessionId, continuing } = await this.resolveBatchSessionId(project.path, batchId, iids);
			return this.runAgentStage(
				stage,
				project,
				lead.mr,
				{ all: lead.state.jobs.all, selected: batchJobs(lead.state) },
				paths,
				[...batchFacts, ...batch.flatMap(({ mr, state }) => analysisFacts(mr, state)), ...facts],
				handlers,
				others,
				{
					sessionId,
					sessionStage: "batch",
					continuingSession: continuing,
					batchId,
					batchIids: iids,
					batchContext: { batchId, members: iids },
				},
			);
		}

		const hadSession = Boolean(lead.state.sessionId ?? this.mrSessions.get(this.keyOf(project.path, lead.mr.iid)));
		return this.runAgentStage(
			stage,
			project,
			lead.mr,
			{ all: lead.state.jobs.all, selected: batchJobs(lead.state) },
			paths,
			[...batch.flatMap(({ mr, state }) => analysisFacts(mr, state)), ...facts],
			handlers,
			[],
			{
				sessionId: this.sessionIdFor(project.path, lead.mr.iid, lead.state),
				continuingSession: hadSession,
			},
		);
	}

	private async runAgentStage(
		stage: Stage,
		project: ProjectConfig,
		mr: MergeRequest,
		jobs: { all: string[]; selected: string[] },
		paths: string[],
		facts: string[],
		handlers: StageHandlers,
		others: MergeRequest[] = [],
		options: {
			sessionId?: string;
			sessionStage?: string;
			continuingSession?: boolean;
			previousAnalyzedSha?: string;
			batchId?: string;
			batchIids?: number[];
			batchContext?: { batchId: string; members: number[] };
			mergeOnly?: boolean;
			allowSpecWrite?: boolean;
		} = {},
	): Promise<{ evidence?: { sessionId: string; toolCallId: string }; sessionId?: string; text?: string }> {
		const config = this.deps.config();
		let index = "";
		let specs: RoutedSpec[] = [];
		const stageFacts = [...facts];
		try {
			const loaded = await this.specLane.push(async () => {
				await this.deps.specs.sync();
				const data = await this.deps.specs.load();
				const lintReport = stage === "retro" ? await this.deps.specs.lint(this.specLintContext(config)) : undefined;
				return { ...data, lintReport };
			});
			index = loaded.index;
			specs = routeSpecMatches(
				loaded.specs,
				{
					stage,
					project: project.path,
					paths,
					jobs: options.mergeOnly && stage !== "analyze" ? [] : jobs.selected.length > 0 ? jobs.selected : jobs.all,
					text: [mr, ...others].map((item) => `${item.title}\n${item.description}`).join("\n"),
				},
				{ index },
			);
			const healthBanner = loaded.lintReport ? summarizeSpecHealthBanner(loaded.lintReport) : undefined;
			if (healthBanner) stageFacts.push(healthBanner);
		} catch (error) {
			// spec 仓库不可用不阻断上线,agent 按通用判断处理
			console.warn("[release-agent] 读取 spec 失败:", error instanceof Error ? error.message : error);
		}
		const allowRetroSpecWrite = stage === "retro" && options.allowSpecWrite !== false;
		const specBundle = this.buildSpecHandlers({
			project,
			mr,
			allowLint: stage === "retro",
			allowWrite: allowRetroSpecWrite,
			allowArchive: false,
			// 无人值守复盘写 Spec 受 features.execute 热重载开关约束,防止切回只读试运行后继续推送
			requireExecute: allowRetroSpecWrite,
		});
		const mergedHandlers: StageHandlers = { ...specBundle.handlers, ...handlers };
		const brief = (item: MergeRequest) => ({
			iid: item.iid,
			title: item.title,
			authorName: item.authorName,
			webUrl: item.webUrl,
			description: extractPanel(item.description).rest,
		});
		const retroReadOnly = stage === "retro" && !allowRetroSpecWrite;
		const prompt = buildStagePrompt({
			stage,
			project: project.path,
			mr: brief(mr),
			others: others.map(brief),
			repoDir: repoDir(this.repoRef(project)),
			targetBranch: project.targetBranch,
			testBranch: project.testBranch,
			jobs,
			mergeOnly: options.mergeOnly,
			facts: stageFacts,
			specIndex: index,
			specs,
			observeMinutes: config.observeMinutes,
			continuingSession: options.continuingSession,
			previousAnalyzedSha: options.previousAnalyzedSha,
			batchContext: options.batchContext,
			retroReadOnly,
		});
		return this.executeStageRun({
			stage,
			project,
			mr,
			prompt,
			handlers: mergedHandlers,
			sessionId: options.sessionId,
			sessionStage: options.sessionStage,
			batchId: options.batchId,
			batchIids: options.batchIids,
			trigger: "stage",
			readOnly: retroReadOnly,
			onRetry: specBundle.resetReadCoverage,
		});
	}

	/**
	 * 上线进入 `done` 终态后异步调度纯机械 Spec 病灶顺手清理
	 *
	 * - 不阻塞任何上线/分析/状态锁,直接以 `specTidyLane.size > 0` 实现跨仓单飞合并;
	 * - 先在 `specLane` 跑零模型开销的 `sync + lint`,按全量纯机械目标逐文件比对已尝试指纹:
	 *   自动清理已消失或指纹已变化的历史记录,先排除未变化的失败项再取前 3 篇,避免前 3 篇未修净饿死后续新增病灶;
	 * - 锁定一次性目标白名单(每个目标成功修净 1 次即移出可写集合)、机械病灶写前硬门禁、禁子代理、禁 ACK、禁归档
	 *   与 `requireExecute`(含 `beforePush` 推送前复核),确保无人值守安全收口。
	 */
	private schedulePostDoneSpecTidy(project: ProjectConfig, batch: readonly BatchMember[]): void {
		const lead = batch.at(-1);
		if (!lead) return;
		if (this.shuttingDown || this.specTidyLane.size > 0 || !this.deps.config().features.execute) return;
		void this.specTidyLane.push(async () => {
			if (this.shuttingDown) return;
			if (!this.deps.config().features.execute) return;
			let report: SpecLintReport;
			try {
				report = await this.specLane.push(async () => {
					await this.deps.specs.sync();
					return this.deps.specs.lint(this.specLintContext(this.deps.config()));
				});
			} catch (error) {
				// 同步/体检瞬态故障不阻断已完成的上线,也不记入已尝试指纹
				console.warn("[release-agent] 终态 Spec 体检失败,跳过顺手清理:", error instanceof Error ? error.message : error);
				return;
			}
			// 先取全量可清理目标再按文件比对指纹,避免截断前 3 篇后漏检第 4 篇新增病灶
			const fullPlan = extractMechanicalTidyTargets(report, report.files.length);
			if (fullPlan.targets.length === 0) {
				this.attemptedSpecTidyFingerprints.clear();
				return;
			}
			const findingsByTarget = new Map<string, typeof fullPlan.findings>();
			for (const item of fullPlan.findings) {
				const target = item.rule === "unindexed-spec" ? "specs/index.md" : item.file;
				const list = findingsByTarget.get(target) ?? [];
				list.push(item);
				findingsByTarget.set(target, list);
			}
			const currentFingerprints = new Map<string, string>();
			for (const target of fullPlan.targets) {
				const items = findingsByTarget.get(target) ?? [];
				currentFingerprints.set(
					target,
					items.map((item) => `${item.file}:${item.line}:${item.rule}:${item.message}`).join("\n"),
				);
			}
			// 清理已修复或病灶已变化的旧记录
			for (const [target, prevSig] of this.attemptedSpecTidyFingerprints) {
				if (currentFingerprints.get(target) !== prevSig) {
					this.attemptedSpecTidyFingerprints.delete(target);
				}
			}
			const freshTargets = fullPlan.targets
				.filter((target) => this.attemptedSpecTidyFingerprints.get(target) !== currentFingerprints.get(target))
				.slice(0, MAX_SPEC_TIDY_FILES);
			if (freshTargets.length === 0) return;
			if (this.shuttingDown || !this.deps.config().features.execute) return;
			// 在实际启动 LLM 回合前按目标记入本轮指纹,防止模型异常或未修净时对相同文件空转,同时不阻碍后续新增文件
			for (const target of freshTargets) {
				const sig = currentFingerprints.get(target);
				if (sig !== undefined) this.attemptedSpecTidyFingerprints.set(target, sig);
			}
			const selectedFindings = freshTargets.flatMap((target) => findingsByTarget.get(target) ?? []);
			const specBundle = this.buildSpecHandlers({
				project,
				mr: lead.mr,
				allowLint: true,
				allowWrite: true,
				allowArchive: false,
				allowedWritePaths: new Set(freshTargets),
				requireExecute: true,
				rejectMechanicalWarnings: true,
				updateOwnerNote: "上线终态已顺手清理 Spec 机械病灶，请知悉",
			});
			const prompt = buildSpecTidyPrompt({
				targets: freshTargets,
				findings: selectedFindings,
				skippedFiles: fullPlan.skippedFiles,
				totalActiveFiles: report.scannedFiles,
			});
			await this.executeStageRun({
				stage: "spec-tidy",
				project,
				mr: lead.mr,
				prompt,
				handlers: specBundle.handlers,
				trigger: "stage",
				includeAck: false,
				enableSubagents: false,
				onRetry: specBundle.resetReadCoverage,
			});
		});
	}

	/** 构造 Spec 体检所需的受管项目上下文 */
	private specLintContext(config: ReleaseConfig): SpecLintContext {
		return { projects: config.projects.map((item) => item.path) };
	}

	/**
	 * 统一装配单轮会话的 Spec 发现、读取、体检、门禁写入与无损归档处理器
	 *
	 * 本轮通过 `readCoverage` 严格追踪经 `release_read_spec` 读取的同一版本行号区间(不从仅含正文无 front matter 的首轮注入预填):
	 * - 仅当同一版本完整覆盖 `1..totalLines` 后才允许全文覆盖或无损归档,防止部分片段盲覆或跨版本拼接覆盖;
	 * - 分页续读发现远端版本变化时立即清空旧片段并提示从第 1 行重读;
	 * - 写入/归档均透传 `expectedRevision` 在远端 `sync()` 后做乐观锁校验,杜绝多会话覆盖竞态。
	 */
	private buildSpecHandlers(input: {
		project: ProjectConfig;
		mr: MergeRequest;
		allowLint: boolean;
		allowWrite: boolean;
		allowArchive: boolean;
		/** 仅允许原地修复的既有路径白名单(启用后每个目标至多成功修复 1 次即移出可写集,禁止新建或二次覆写) */
		allowedWritePaths?: ReadonlySet<string> | undefined;
		/** 写入提交前与推送前实时核验 features.execute(用于无人值守后台写入防热重载穿透) */
		requireExecute?: boolean | undefined;
		/** 为 true 时要求候选内容彻底消除纯机械告警且不可无关覆写 */
		rejectMechanicalWarnings?: boolean | undefined;
		/** 写入成功后钉钉通知的标题备注 */
		updateOwnerNote?: string | undefined;
	}): {
		handlers: Pick<StageHandlers, "findSpec" | "readSpec" | "lintSpecs" | "updateSpec" | "archiveSpec">;
		/** 瞬态重试启动新尝试前清空本轮读取覆盖记录,防止跨会话继承盲覆权限 */
		resetReadCoverage: () => void;
	} {
		const readCoverage = new Map<string, { revision: string; totalLines: number; ranges: Array<[number, number]> }>();
		const initialWhitelist = input.allowedWritePaths ? new Set(input.allowedWritePaths) : undefined;
		const writablePaths = input.allowedWritePaths ? new Set(input.allowedWritePaths) : undefined;

		const notifySpecChange = async (ownerNote: string, details: string[]) => {
			const config = this.deps.config();
			const approvers = config.approvers
				.map((id) => config.members[String(id)]?.dingtalkUserId)
				.filter((id): id is string => !!id);
			await this.deps.notifier
				.send(
					buildMessage(
						"spec",
						{
							project: input.project.path,
							iid: input.mr.iid,
							title: input.mr.title,
							webUrl: input.mr.webUrl,
							authorName: input.mr.authorName,
							statusUrl: mrStatusUrl(config.statusUrl, input.project.path, input.mr.iid),
							owner: `审批人 ${this.approverNames(config)}（${ownerNote}）`,
						},
						details,
						approvers,
					),
				)
				.catch((error: unknown) =>
					console.warn("[release-agent] spec 通知发送失败:", error instanceof Error ? error.message : error),
				);
		};

		const result: Pick<StageHandlers, "findSpec" | "readSpec" | "lintSpecs" | "updateSpec" | "archiveSpec"> = {
			findSpec: async (query) => {
				const loaded = await this.specLane.push(() => this.deps.specs.load());
				const matches = findSpecs(
					loaded.specs,
					{
						query: query.query,
						stage: query.stage,
						project: query.project,
						jobs: query.jobs,
						paths: query.paths,
					},
					{ index: loaded.index, limit: query.limit },
				);
				return formatSpecFindMarkdown(matches, query.query ?? "");
			},
			readSpec: async (params) => {
				const readResult = await this.specLane.push(() =>
					this.deps.specs.readSpec(params.path, params.startLine, params.endLine),
				);
				if (!readResult) return `未找到 spec 文件: ${params.path}`;
				const prev = readCoverage.get(readResult.path);
				let revisionChangedNote = "";
				if (prev && prev.revision !== readResult.revision) {
					readCoverage.set(readResult.path, {
						revision: readResult.revision,
						totalLines: readResult.totalLines,
						ranges: [[readResult.startLine, readResult.endLine]],
					});
					revisionChangedNote = `\n注意:该 spec 版本已变化(原 rev=${prev.revision} → 当前 rev=${readResult.revision}),此前读取的片段已作废,如需全文覆盖或归档请从第 1 行完整读取当前版本。`;
				} else {
					const mergedRanges = mergeLineRanges(prev?.ranges ?? [], [readResult.startLine, readResult.endLine]);
					readCoverage.set(readResult.path, {
						revision: readResult.revision,
						totalLines: readResult.totalLines,
						ranges: mergedRanges,
					});
				}
				const truncHint = readResult.truncated ? ", 已截断,可用 startLine/endLine 续读" : "";
				return `${readResult.path} (rev=${readResult.revision}, lines ${readResult.startLine}-${readResult.endLine}/${readResult.totalLines}${truncHint})${revisionChangedNote}\n${readResult.content}`;
			},
		};

		if (input.allowLint) {
			result.lintSpecs = async (params) => {
				const config = this.deps.config();
				const report = await this.specLane.push(() => this.deps.specs.lint(this.specLintContext(config)));
				if (params?.path) {
					const fileSummary = report.files.find((item) => item.file === params.path);
					if (!fileSummary) {
						return `未在活跃 spec 中找到 ${params.path}(可能不存在或已归档至 specs/archive/)。`;
					}
					const filtered = report.findings.filter((item) => item.file === params.path);
					const subReport: SpecLintReport = {
						ok: fileSummary.errors === 0,
						scannedFiles: 1,
						totalBytes: fileSummary.bytes,
						errors: fileSummary.errors,
						warnings: fileSummary.warnings,
						files: [fileSummary],
						findings: filtered,
					};
					return formatSpecLintReport(subReport);
				}
				return formatSpecLintReport(report);
			};
		}

		if (input.allowWrite) {
			result.updateSpec = async (specInput) => {
				if (initialWhitelist && !initialWhitelist.has(specInput.path)) {
					throw new Error(
						`本轮顺手清理仅允许原地修复目标白名单内的既有 spec(${[...initialWhitelist].join("、")}),已拒绝写入 ${specInput.path}`,
					);
				}
				if (writablePaths && !writablePaths.has(specInput.path)) {
					throw new Error(`目标 spec ${specInput.path} 已完成本轮机械清理,禁止二次无关覆写`);
				}
				const coverage = readCoverage.get(specInput.path);
				if (initialWhitelist && (!coverage || !isFullyCovered(coverage))) {
					throw new Error(
						`目标 spec ${specInput.path} 尚未完整读取原文,全文覆盖前请先用 release_read_spec 读完同一版本的全部行`,
					);
				}
				if (coverage && !isFullyCovered(coverage)) {
					throw new Error(
						`目标 spec ${specInput.path} 仅读取了部分行区间,全文覆盖前请先用 release_read_spec 读完同一版本(rev=${coverage.revision})的全部 1-${coverage.totalLines} 行`,
					);
				}
				const expectedRevision = coverage ? coverage.revision : "none";
				const assertExecuteAllowed = () => {
					if (input.requireExecute && !this.deps.config().features.execute) {
						throw new Error("当前处于只读试运行模式(features.execute=false),已阻断自动写入 spec");
					}
				};
				const committed = await this.specLane.push(async () => {
					// 在串行写入锁内原子复核热重载开关与目标一次性可写额度,并在 git push 前再次复核防推送窗口穿透
					assertExecuteAllowed();
					if (writablePaths && !writablePaths.has(specInput.path)) {
						throw new Error(`目标 spec ${specInput.path} 已完成本轮机械清理,禁止二次无关覆写`);
					}
					const next = await this.deps.specs.commitSpecWithReport(
						{
							...specInput,
							expectedRevision,
							...(input.requireExecute ? { beforePush: assertExecuteAllowed } : {}),
							...(input.rejectMechanicalWarnings ? { rejectMechanicalWarnings: true } : {}),
						},
						this.specLintContext(this.deps.config()),
					);
					writablePaths?.delete(specInput.path);
					return next;
				});
				readCoverage.set(specInput.path, {
					revision: committed.revision,
					totalLines: committed.totalLines,
					ranges: [[1, committed.totalLines]],
				});
				await notifySpecChange(input.updateOwnerNote ?? "上线经验已自动更新，请知悉", [
					`${specInput.path}:${specInput.reason}`,
					`提交 ${committed.commit.slice(0, 8)}`,
				]);
				if (committed.warnings.length > 0) {
					const warnText = committed.warnings
						.map((item) => `- [warn L${item.line} ${item.rule}] ${item.message}`)
						.join("\n");
					return `已提交 ${committed.commit}\n体检提醒(${committed.warnings.length} 处 warn,未阻断提交):\n${warnText}`;
				}
				return `已提交 ${committed.commit}`;
			};
		}

		if (input.allowArchive) {
			result.archiveSpec = async (archiveInput) => {
				const coverage = readCoverage.get(archiveInput.path);
				if (!coverage || !isFullyCovered(coverage)) {
					throw new Error(`归档 ${archiveInput.path} 前请先调用 release_read_spec 完整读取原文以核实内容与可替代依据`);
				}
				const archived = await this.specLane.push(() =>
					this.deps.specs.archiveSpec({ ...archiveInput, expectedRevision: coverage.revision }),
				);
				readCoverage.delete(archiveInput.path);
				await notifySpecChange("过期上线经验已无损归档，请知悉", [
					`${archiveInput.path} → ${archived.archivedTo}:${archiveInput.reason}`,
					`提交 ${archived.commit.slice(0, 8)}`,
				]);
				const indexHint = archived.staleIndexLink
					? "\n提示:specs/index.md 仍包含指向原路径的链接,请先 release_read_spec 读取 specs/index.md 再用 release_update_spec 清理断链。"
					: "";
				return `已无损归档 ${archiveInput.path} → ${archived.archivedTo} (提交 ${archived.commit.slice(0, 8)})${indexHint}`;
			};
		}

		return {
			handlers: result,
			resetReadCoverage: () => {
				readCoverage.clear();
			},
		};
	}

	/**
	 * 统一执行主协调单轮会话:装配工具、绑定证据上下文、无副作用瞬态异常自动重试 1 次并回传插话结果
	 */
	private async executeStageRun(input: {
		stage: string;
		project: ProjectConfig;
		mr: MergeRequest;
		prompt: string;
		handlers: StageHandlers;
		sessionId?: string;
		sessionStage?: string;
		batchId?: string;
		batchIids?: number[];
		trigger: "stage" | HumanChannel;
		actor?: string;
		role?: HumanActorRole;
		/** 调用方已持有同一 sessionId 的 sessionLane 时置 true,避免重复入队死锁 */
		withinSessionLane?: boolean;
		/** 是否向本轮注入 ACK 只读查询工具,默认 true;纯 spec-tidy 会话显式关闭 */
		includeAck?: boolean;
		/** 是否允许本轮派发只读子代理,默认 true;纯 spec-tidy 会话显式关闭 */
		enableSubagents?: boolean;
		/** 自动拦截触发的只读复盘置 true,禁止审批人对话通过 steer 注入而跳过独立授权对话(如 release_clear_block) */
		readOnly?: boolean;
		/** 无副作用瞬态重试前触发的重置钩子(如清空 readCoverage 避免跨会话盲覆) */
		onRetry?: () => void;
	}): Promise<{ evidence?: { sessionId: string; toolCallId: string }; sessionId?: string; text?: string }> {
		const run = async () => {
			const config = this.deps.config();
			const ack = this.deps.ack;
			const allowAck = input.includeAck !== false;
			const ackGet =
				allowAck && ack && config.ack
					? (query: { namespace: string; resource: string; name?: string }) => ack.get(query)
					: undefined;
			const ackSecretCheck =
				allowAck && ack && config.ack ? (query: SecretCheckQuery) => ack.secretCheck(query) : undefined;
			let evidence: { sessionId: string; toolCallId: string } | undefined;
			let activeSessionId: string | undefined;
			let mutated = false;
			let finalText: string | undefined;

			// 包装全部写/外呼处理函数以记录副作用:已发生副作用时绝不自动重试;只读查询工具不置 mutated
			const readOnlyHandlers = new Set<keyof StageHandlers>([
				"ackGet",
				"ackSecretCheck",
				"findSpec",
				"readSpec",
				"lintSpecs",
			]);
			const trackedHandlers: StageHandlers = {};
			for (const [name, fn] of Object.entries(input.handlers) as Array<[keyof StageHandlers, unknown]>) {
				if (typeof fn !== "function") continue;
				if (readOnlyHandlers.has(name)) {
					(trackedHandlers as Record<string, unknown>)[name] = fn;
					continue;
				}
				(trackedHandlers as Record<string, unknown>)[name] = (...args: unknown[]) => {
					mutated = true;
					return (fn as (...params: unknown[]) => Promise<string>)(...args);
				};
			}
			if (ackGet) trackedHandlers.ackGet = ackGet;
			if (ackSecretCheck) trackedHandlers.ackSecretCheck = ackSecretCheck;

			const tools = createReleaseTools(trackedHandlers).map(
				(item): AgentTool =>
					EVIDENCE_TOOLS.has(item.name)
						? {
								...item,
								execute: (toolCallId, ...rest) => {
									if (!activeSessionId) return item.execute(toolCallId, ...rest);
									const current = { sessionId: activeSessionId, toolCallId };
									evidence = current;
									return evidenceContext.run(current, () => item.execute(toolCallId, ...rest));
								},
							}
						: item,
			);

			const trackId = input.sessionId;
			if (trackId) {
				this.activeTurns.set(trackId, {
					stage: input.stage,
					role: input.role,
					...(input.readOnly ? { readOnly: true } : {}),
				});
			}
			try {
				for (let attempt = 0; attempt < 2; attempt++) {
					try {
						const sessionStage = input.sessionStage ?? "release";
						const sessionIid =
							sessionStage === "batch" && input.batchIids && input.batchIids.length > 0
								? (input.batchIids[0] as number)
								: input.mr.iid;
						const runResult = (await this.deps.runStage({
							prompt: input.prompt,
							tools,
							timeoutMs: this.timings.stageTimeoutMs,
							ackGet,
							ackSecretCheck,
							...(input.enableSubagents !== undefined ? { enableSubagents: input.enableSubagents } : {}),
							session: {
								project: input.project.path,
								iid: sessionIid,
								stage: input.stage,
								...(input.sessionId ? { sessionId: input.sessionId, sessionStage } : {}),
								trigger: input.trigger,
								...(input.actor ? { actor: input.actor } : {}),
								...(input.role ? { role: input.role } : {}),
								...(input.batchId ? { batchId: input.batchId } : {}),
								...(input.batchIids ? { batchIids: input.batchIids } : {}),
							},
							onBegin: (id) => {
								activeSessionId = id;
							},
						})) as StageRunResult | undefined;
						if (runResult && typeof runResult === "object") {
							activeSessionId ??= runResult.sessionId;
							finalText = runResult.text;
						}
						break;
					} catch (error) {
						if (attempt === 0 && !mutated && isTransientStageError(error)) {
							console.warn(
								`[release-agent] ${input.stage} 阶段遇瞬态异常且无副作用,退避后重试一次:`,
								error instanceof Error ? error.message : error,
							);
							input.onRetry?.();
							if (this.timings.stageRetryDelayMs > 0) await this.sleep(this.timings.stageRetryDelayMs);
							continue;
						}
						// 会话异常按"agent 未给出结论"处理,由调用方决定后续状态
						console.error(`[release-agent] ${input.stage} 阶段会话失败:`, error instanceof Error ? error.message : error);
						break;
					}
				}
			} finally {
				if (trackId) {
					this.activeTurns.delete(trackId);
					const relays = this.steeredRelays.get(trackId);
					if (relays?.length) {
						this.steeredRelays.delete(trackId);
						const summary = finalText?.trim() || `已完成本轮 ${input.stage} 处理,最新进展请查看 MR 面板。`;
						for (const relay of relays) {
							await relay(summary).catch((error: unknown) =>
								console.warn("[release-agent] 回传插话处理结果失败:", error instanceof Error ? error.message : error),
							);
						}
					}
				}
			}
			return { evidence, sessionId: activeSessionId ?? input.sessionId, text: finalText };
		};
		return input.sessionId && !input.withinSessionLane ? this.sessionLaneOf(input.sessionId).push(run) : run();
	}

	/**
	 * 从目标分支最近的顶层流水线里发现可上线的 deploy job 列表
	 *
	 * 只看第一条会在最新流水线刚触发(plan-pipeline 尚未拉起子流水线)或被取消/跳过时误判为无 job,
	 * 因此在有限窗口内顺延读取最近一条能解析出 deploy job 的子流水线。
	 *
	 * @param project 受管项目配置
	 * @returns 去重排序后的可上线 job 名列表
	 */
	private async availableJobs(project: ProjectConfig): Promise<string[]> {
		const pipelines = await this.deps.gitlab.listPipelines(project.path, project.targetBranch);
		for (const pipeline of pipelines.slice(0, MAX_JOB_DISCOVERY_PIPELINES)) {
			const jobs = deployJobNames(await this.childJobs(project, pipeline.id), project.deployJobPattern);
			if (jobs.length > 0) return jobs;
		}
		return [];
	}

	private async childJobs(project: ProjectConfig, pipelineId: number): Promise<Job[]> {
		const child = await this.deps.gitlab.getDownstreamPipelineId(project.path, pipelineId);
		return child === undefined ? [] : this.deps.gitlab.listPipelineJobs(project.path, child);
	}

	/**
	 * 最新一条 prod 流水线,且必须包含本批全部合并
	 *
	 * 只看最新一条:prod 只会前进,最新流水线一定包含此前所有合并;
	 * 在旧流水线点 job 会把后合并的改动覆盖回去。逐个核对每个合并提交,
	 * 审批人手工先合了批内后面的 MR 时也不会漏判。
	 */
	private async latestPipelineContaining(project: ProjectConfig, mergeCommitShas: string[]) {
		const [latest] = await this.deps.gitlab.listPipelines(project.path, project.targetBranch);
		if (!latest) return undefined;
		const ref = this.repoRef(project);
		const pending = mergeCommitShas.filter((sha) => sha !== latest.sha);
		if (pending.length > 0) await prepareRepo(this.deps.sandbox, ref);
		for (const sha of pending) {
			if (!(await isAncestor(this.deps.sandbox, ref, sha, latest.sha))) return undefined;
		}
		return latest;
	}

	/** 批内全部合并带来的改动路径(去重) */
	private async batchChangedPaths(ref: RepoRef, batch: BatchMember[]): Promise<string[]> {
		const paths = new Set<string>();
		for (const { mr, state } of batch) {
			for (const path of await this.changedPaths(ref, mr.iid, state.mergeCommitSha)) paths.add(path);
		}
		return [...paths];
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

	/** 按给定顺序读取批内成员;没有有效状态的成员跳过 */
	private async loadMembers(project: ProjectConfig, iids: number[]): Promise<BatchMember[]> {
		const members: BatchMember[] = [];
		for (const iid of iids) {
			const { mr, state } = await this.load(project, iid);
			if (state) members.push({ mr, state });
		}
		return members;
	}

	/**
	 * 仓库里所有进行中的上线(已批准、未结束),按批准时间排序
	 *
	 * 已合并的单子只在打开的 MR 列表之外,用"进行中"标签从已合并列表里找回。
	 */
	private async activeReleases(project: ProjectConfig): Promise<BatchMember[]> {
		const config = this.deps.config();
		const open = await this.deps.gitlab.listMergeRequests(project.path, {
			state: "opened",
			targetBranch: project.targetBranch,
		});
		const merged = await this.deps.gitlab.listMergeRequests(project.path, {
			state: "merged",
			targetBranch: project.targetBranch,
			labels: config.labels.in_progress,
		});
		const releases: BatchMember[] = [];
		for (const mr of [...open, ...merged]) {
			const state = this.latestState(project.path, mr);
			if (state && this.isActiveRelease(state)) releases.push({ mr, state });
		}
		return releases.sort((a, b) => (a.state.approved?.at ?? "").localeCompare(b.state.approved?.at ?? ""));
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

/**
 * 合并多个 MR 的 job 顺序
 *
 * 每个列表里相邻两项是一条先后约束;按列表顺序(即批准顺序)加入约束,与已有约束成环的丢弃,
 * 所以冲突时以先批准的为准。没有约束的 job 按首次出现的顺序排列。
 *
 * @param lists 各成员已选 job,按批准顺序
 * @returns 去重后的点击顺序
 */
export function mergeJobOrder(lists: string[][]): string[] {
	const seen: string[] = [];
	const after = new Map<string, Set<string>>();
	const reaches = (from: string, to: string): boolean => {
		const stack = [from];
		const visited = new Set<string>();
		while (stack.length > 0) {
			const job = stack.pop() as string;
			if (job === to) return true;
			if (visited.has(job)) continue;
			visited.add(job);
			stack.push(...(after.get(job) ?? []));
		}
		return false;
	};
	for (const list of lists) {
		for (const job of list) if (!seen.includes(job)) seen.push(job);
		for (let index = 1; index < list.length; index++) {
			const before = list[index - 1] as string;
			const job = list[index] as string;
			if (before === job || reaches(job, before)) continue;
			const edges = after.get(before) ?? new Set<string>();
			edges.add(job);
			after.set(before, edges);
		}
	}
	const order: string[] = [];
	while (order.length < seen.length) {
		// 约束无环,总能找到一个前驱都已排好的 job
		const next = seen.find(
			(job) =>
				!order.includes(job) &&
				seen.every((other) => order.includes(other) || other === job || !after.get(other)?.has(job)),
		) as string;
		order.push(next);
	}
	return order;
}

/** 滚动发布就绪状态评估结果 */
export interface RolloutAssessment {
	/** `complete`: 新版全量 Ready; `in_progress`: 确认新版仍在滚动未就绪; `inconclusive`: 无活跃新版 Pod(如非 SHA tag 或已被新版替换) */
	state: "complete" | "in_progress" | "inconclusive";
	replicas: number;
	newReady: number;
	newPending: number;
	oldDeleting: number;
	oldRunning: number;
}

/** 构造属主为指定 Deployment ReplicaSet 的匹配正则(`<deployment>-<hash>`) */
function deploymentOwnerPattern(deployment: string): RegExp {
	return new RegExp(`^ReplicaSet/${deployment.replaceAll(".", "\\.")}-[a-z0-9]+$`);
}

/** 判断单个 Pod 是否为 Running、未删除且全部容器均已 Ready */
function isPodReady(pod: PodSummary): boolean {
	if (pod.phase !== "Running" || pod.deleting) return false;
	const [readyPart, totalPart] = pod.ready.split("/");
	const ready = Number(readyPart);
	const total = Number(totalPart);
	return Number.isInteger(ready) && Number.isInteger(total) && total > 0 && ready >= total;
}

/**
 * 评估目标 Deployment 当前新版本滚动发布是否已全量就绪
 *
 * 与 `planRolloutRecovery` 共用相同的 ReplicaSet 属主与新版本镜像标记判定口径,
 * 避免 CI verify 仅看 Deployment 整体 `readyReplicas` 提前放行导致观察窗过早开跑或 R18 失效。
 *
 * @param input Deployment 名称、期望副本数、命名空间 Pod 摘要与新版本提交标记
 * @returns 滚动发布状态与新旧副本计数
 */
export function assessRolloutStatus(input: {
	deployment: string;
	replicas: number;
	pods: PodSummary[];
	marker: string;
}): RolloutAssessment {
	const owner = deploymentOwnerPattern(input.deployment);
	const own = input.pods.filter((pod) => pod.owner !== undefined && owner.test(pod.owner));
	const isNew = (pod: PodSummary) => pod.images.some((image) => image.includes(input.marker));
	const newActive = own.filter((pod) => isNew(pod) && !pod.deleting);
	const newReady = newActive.filter(isPodReady).length;
	const newPending = newActive.filter((pod) => pod.phase === "Pending").length;
	const oldDeleting = own.filter((pod) => !isNew(pod) && pod.deleting).length;
	const oldRunning = own.filter((pod) => !isNew(pod) && pod.phase === "Running" && !pod.deleting).length;
	if (input.replicas <= 0 || newReady >= input.replicas) {
		return { state: "complete", replicas: input.replicas, newReady, newPending, oldDeleting, oldRunning };
	}
	if (newActive.length === 0) {
		return { state: "inconclusive", replicas: input.replicas, newReady, newPending, oldDeleting, oldRunning };
	}
	return { state: "in_progress", replicas: input.replicas, newReady, newPending, oldDeleting, oldRunning };
}

/** 命中这些容器终止/等待原因的新版 Pod 属于确定性故障,禁止自动重跑部署校验 */
const UNHEALTHY_NEW_POD_REASON =
	/:(?:CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerConfigError|CreateContainerError|InvalidImageName|OOMKilled|RunContainerError|ContainerCannotRun|Error)(?:\b|$)/i;

/** 滚动发布只读校验失败后的自愈重跑判定结果 */
export interface RolloutVerifyRetryPlan {
	/** 触发自动重跑只读校验的现网事实说明 */
	reason: string;
	/** 本次评估得到的滚动状态 */
	assessment: RolloutAssessment;
}

/**
 * 判断登记了滚动发布自愈的部署在 deploy-verify 失败时,是否可安全自动重跑只读校验
 *
 * 仅当新版活跃 Pod 零重启、无崩溃/拉镜像异常,且满足以下三类健康推进状态之一时才允许重跑:
 * 1) 新版副本已全量就绪(校验窗口刚好早于就绪结束);
 * 2) 仍有旧 Pod 处于 deleting 优雅排空(如长任务排空晚于发布网关单次超时);
 * 3) 旧 Pod 已全部退出、无新 Pod 卡 Pending 且已有至少 1 个新版 Pod 就绪(其余新版 Pod 正完成启动或 minReadySeconds)。
 * 纯容量死锁(无退出中旧 Pod 且新 Pod Pending)或新版崩溃/重启一律返回 undefined,绝不掩盖真实故障。
 *
 * @param input Deployment 名称、期望副本数、命名空间 Pod 摘要与新版本提交标记
 * @returns 可重跑时返回原因与滚动评估;否则返回 undefined
 */
export function planRolloutVerifyRetry(input: {
	deployment: string;
	replicas: number;
	pods: PodSummary[];
	marker: string;
}): RolloutVerifyRetryPlan | undefined {
	if (input.replicas <= 0) return undefined;
	const owner = deploymentOwnerPattern(input.deployment);
	const own = input.pods.filter((pod) => pod.owner !== undefined && owner.test(pod.owner));
	const isNew = (pod: PodSummary) => pod.images.some((image) => image.includes(input.marker));
	const newActive = own.filter((pod) => isNew(pod) && !pod.deleting);
	const hasUnhealthyNew = newActive.some(
		(pod) =>
			pod.restarts > 0 || pod.phase === "Failed" || pod.reasons.some((reason) => UNHEALTHY_NEW_POD_REASON.test(reason)),
	);
	if (hasUnhealthyNew) return undefined;
	const assessment = assessRolloutStatus(input);
	if (assessment.state === "complete") {
		return {
			assessment,
			reason: `新版副本已 ${assessment.newReady}/${assessment.replicas} 就绪`,
		};
	}
	if (assessment.state !== "in_progress") return undefined;
	if (assessment.oldDeleting > 0) {
		return {
			assessment,
			reason: `旧 Pod 仍在优雅退出(${assessment.oldDeleting} 个),滚动尚未完成`,
		};
	}
	if (assessment.oldRunning === 0 && assessment.newPending === 0 && assessment.newReady > 0) {
		return {
			assessment,
			reason: `旧 Pod 已退完,新版副本启动就绪中(${assessment.newReady}/${assessment.replicas})`,
		};
	}
	return undefined;
}

function formatRolloutCounters(assessment: RolloutAssessment): string {
	const parts: string[] = [];
	if (assessment.oldDeleting > 0) parts.push(`旧 Pod 优雅退出中 ${assessment.oldDeleting} 个`);
	if (assessment.newPending > 0) parts.push(`新 Pod Pending ${assessment.newPending} 个`);
	if (parts.length === 0) parts.push("新 Pod 启动就绪中");
	return parts.join("/");
}

function formatRolloutWaitProgress(
	namespace: string,
	deployment: string,
	assessment: RolloutAssessment,
	strategySwitched = false,
): string {
	const strategyNote = strategySwitched ? ",已临时切换滚动策略" : "";
	return `部署校验已通过,等待 ${namespace}/${deployment} 新版副本就绪(${assessment.newReady}/${assessment.replicas},${formatRolloutCounters(assessment)}${strategyNote})`;
}

/** 合并已读行号区间(闭区间,相邻即合并),用于校验同一版本是否完整覆盖 1..totalLines */
function mergeLineRanges(existing: ReadonlyArray<[number, number]>, next: [number, number]): Array<[number, number]> {
	const sorted = [...existing, next].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: Array<[number, number]> = [];
	for (const [start, end] of sorted) {
		const last = merged.at(-1);
		if (!last || start > last[1] + 1) merged.push([start, end]);
		else if (end > last[1]) last[1] = end;
	}
	return merged;
}

/** 判断同一版本的已读区间是否连续完整覆盖第 1 行至 totalLines */
function isFullyCovered(entry: { totalLines: number; ranges: ReadonlyArray<[number, number]> }): boolean {
	if (entry.ranges.length !== 1) return false;
	const first = entry.ranges[0];
	return first !== undefined && first[0] <= 1 && first[1] >= entry.totalLines;
}

/** 根据上线单当前状态推导人类对话默认检索阶段;失败/驳回/已上线/推迟跨阶段检索避免漏召回 */
function humanTurnSpecStage(status: PanelState["status"] | undefined): Stage | undefined {
	if (!status) return undefined;
	switch (status) {
		case "pending_confirm":
		case "pending_approval":
		case "blocked":
			return "analyze";
		case "queued":
		case "merging":
			return "pre-merge";
		case "deploying":
			return "pre-deploy";
		case "observing":
			return "observe";
		case "failed":
		case "rejected":
		case "done":
		case "deferred":
			return undefined;
	}
}

/** 滚动发布卡 Pending 时自动切换临时策略的计划 */
export interface RolloutStrategyPlan {
	/** 现网原 RollingUpdate 策略(恢复时原样还原) */
	original: RollingUpdateStrategy;
	/** 临时切换目标策略(maxSurge=0, maxUnavailable=1) */
	target: RollingUpdateStrategy;
	/** 触发切换时一直 Pending 的新 Pod */
	pending: string;
}

/** 未显式提供策略时按 Kubernetes Deployment 默认值 RollingUpdate(25%/25%) 处理 */
function defaultDeploymentStrategy(): DeploymentStrategy {
	return { type: "RollingUpdate", maxSurge: "25%", maxUnavailable: "25%" };
}

/** 比较两个 RollingUpdate IntOrString 参数在规范化后是否完全一致 */
function sameStrategyValue(a: StrategyValue, b: StrategyValue): boolean {
	try {
		return normalizeStrategyValue(a, "strategy") === normalizeStrategyValue(b, "strategy");
	} catch {
		return String(a).trim() === String(b).trim();
	}
}

/**
 * 精确比对现网 Deployment 策略与预期 RollingUpdate 策略是否一致
 *
 * 恢复前必须精确核对完整策略,避免把运维人工修改的其他策略误判为本服务临时策略并覆盖。
 *
 * @param live 现网策略
 * @param expected 预期 RollingUpdate 参数
 * @returns 是否完全匹配
 */
export function sameRollingUpdateStrategy(live: DeploymentStrategy, expected: RollingUpdateStrategy): boolean {
	return (
		live.type === "RollingUpdate" &&
		sameStrategyValue(live.maxSurge, expected.maxSurge) &&
		sameStrategyValue(live.maxUnavailable, expected.maxUnavailable)
	);
}

/** 按 Kubernetes 规则计算 maxUnavailable 的有效副本数(百分比向下取整) */
function effectiveMaxUnavailable(value: StrategyValue, replicas: number): number {
	const normalized = normalizeStrategyValue(value, "maxUnavailable", 100);
	if (typeof normalized === "number") return normalized;
	const percent = Number.parseInt(normalized.slice(0, -1), 10);
	return Math.floor((percent / 100) * replicas);
}

/** 格式化 RollingUpdate 策略对为紧凑文本(`maxSurge/maxUnavailable`) */
function formatStrategyPair(strategy: RollingUpdateStrategy): string {
	return `${strategy.maxSurge}/${strategy.maxUnavailable}`;
}

/** 格式化 Deployment 完整策略摘要(用于冲突告警与面板展示) */
function formatDeploymentStrategy(strategy: DeploymentStrategy): string {
	return strategy.type === "Recreate" ? "Recreate" : `RollingUpdate(${strategy.maxSurge}/${strategy.maxUnavailable})`;
}

/** 判断两个 RolloutStrategyRecord 是否等价(用于合批对账 needsHeal 判定) */
function sameRolloutStrategyRecord(
	a: RolloutStrategyRecord | undefined,
	b: RolloutStrategyRecord | undefined,
): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return (
		a.appliedAt === b.appliedAt &&
		a.restoredAt === b.restoredAt &&
		a.restoreSkippedReason === b.restoreSkippedReason &&
		a.pending === b.pending &&
		sameStrategyValue(a.original.maxSurge, b.original.maxSurge) &&
		sameStrategyValue(a.original.maxUnavailable, b.original.maxUnavailable) &&
		sameStrategyValue(a.temporary.maxSurge, b.temporary.maxSurge) &&
		sameStrategyValue(a.temporary.maxUnavailable, b.temporary.maxUnavailable)
	);
}

/** 判断新 Pod 是否因资源/节点调度失败而处于 Pending(排除已调度后的 ImagePullBackOff 等容器等待) */
function isUnschedulablePending(pod: PodSummary): boolean {
	return (
		pod.phase === "Pending" &&
		!pod.deleting &&
		pod.reasons.some((reason) => reason.startsWith("PodScheduled:Unschedulable"))
	);
}

/**
 * 滚动发布卡 Pending 时是否需要临时切换为 maxSurge=0/maxUnavailable=1 策略(PRD R18)
 *
 * 只看属主是该 Deployment 的 ReplicaSet(`<deployment>-<hash>`,hash 里没有连字符,所以 `xxx-v3` 的 Pod 不算)的 Pod;
 * 镜像含新版本标记的是新 Pod。全部满足才切策略:副本数 >= 2、当前为 RollingUpdate 且有效 maxUnavailable === 0、
 * 无未恢复临时策略记录(核对未落地 WAL 时可显式忽略)、存在 Pending 超过 pendingMinutes 且 PodScheduled:Unschedulable 的新 Pod、
 * 有 Running 未删旧 Pod、无正在删除的旧 Pod、且当前 Ready 副本总数 >= 2(确保切策略后至少保留 1 个 Ready 副本接流)。
 *
 * @returns 要切换的原策略、目标策略和触发的新 Pod;不需要处理时返回 undefined
 */
export function planRolloutStrategySwitch(input: {
	deployment: string;
	replicas: number;
	strategy?: DeploymentStrategy | undefined;
	pods: PodSummary[];
	marker: string;
	pendingMinutes: number;
	/** 已有临时策略记录;未恢复时默认不再重复切换 */
	strategyRecord?: RolloutStrategyRecord | undefined;
	/** 核对已有未恢复 WAL(现网仍为 original)时置 true,允许复用原记录重算切换条件 */
	ignoreActiveStrategy?: boolean | undefined;
	now: number;
}): RolloutStrategyPlan | undefined {
	if (input.replicas < 2) return undefined;
	if (!input.ignoreActiveStrategy && input.strategyRecord && !input.strategyRecord.restoredAt) return undefined;
	const liveStrategy = input.strategy ?? defaultDeploymentStrategy();
	if (liveStrategy.type !== "RollingUpdate") return undefined;
	if (effectiveMaxUnavailable(liveStrategy.maxUnavailable, input.replicas) !== 0) return undefined;
	const owner = deploymentOwnerPattern(input.deployment);
	const own = input.pods.filter((pod) => pod.owner !== undefined && owner.test(pod.owner));
	const isNew = (pod: PodSummary) => pod.images.some((image) => image.includes(input.marker));
	const byCreated = (a: PodSummary, b: PodSummary) => a.createdAt.localeCompare(b.createdAt);
	const pending = own
		.filter(
			(pod) =>
				isNew(pod) && isUnschedulablePending(pod) && input.now - Date.parse(pod.createdAt) >= input.pendingMinutes * 60_000,
		)
		.sort(byCreated);
	const [stuck] = pending;
	if (!stuck) return undefined;
	if (!own.some((pod) => !isNew(pod) && pod.phase === "Running" && !pod.deleting)) return undefined;
	if (own.some((pod) => !isNew(pod) && pod.deleting)) return undefined;
	if (own.filter(isPodReady).length < 2) return undefined;
	return {
		original: { maxSurge: liveStrategy.maxSurge, maxUnavailable: liveStrategy.maxUnavailable },
		target: { ...TEMPORARY_ROLLOUT_STRATEGY },
		pending: stuck.name,
	};
}

/** 卡片对应的阶段:状态离开这个阶段时卡片就结束了 */
const CARD_STAGE = { confirm: "pending_confirm", approval: "pending_approval" } as const;

/** 已经批准、往后走的状态 */
const PAST_APPROVAL = new Set(["queued", "merging", "deploying", "observing", "deferred", "done", "failed"]);

/**
 * 卡片结束时显示的内容
 *
 * 模板只认 status=agree / reject;作废的卡片用 reject 置灰按钮,并在阶段行写明原因。
 */
function cardOutcome(kind: "confirm" | "approval", status: PanelState["status"]): Record<string, string> {
	if (status === "rejected") return { status: "reject", type: "已驳回", hint: "理由见 MR 评论" };
	// 审批人可以在待确认时直接批准,所以确认卡片也可能直接走到已批准
	if (PAST_APPROVAL.has(status)) return { status: "agree", type: "已批准", hint: "已开始上线,进度见 MR 面板" };
	if (kind === "confirm" && status === "pending_approval") {
		return { status: "agree", type: "已确认", hint: "等待审批人批准" };
	}
	return { status: "reject", type: "已作废", hint: "状态已变化(如有新提交或调整了 job),请看最新卡片或 MR 面板" };
}

/** 卡片说明里最多列几条要点 */
const CARD_NOTES = 3;
/** 卡片摘要上限(约 3 行,避免长段文字墙) */
const CARD_SUMMARY_CHARS = 100;
/** 卡片单条要点上限(约 2 行) */
const CARD_NOTE_CHARS = 60;

/**
 * 网页上的下一步说明:由谁、在哪里、做什么
 *
 * @param state 面板状态
 * @param context 作者、审批人、仓库与观察时长
 * @returns 一句说明
 */
export function nextStep(
	state: PanelState,
	context: { author: string; approvers: string[]; project: ProjectConfig; observeMinutes: number },
): string {
	const approvers = context.approvers.join("、") || "审批人";
	switch (state.status) {
		case "pending_confirm":
			return `请${context.author}在 GitLab MR 面板或钉钉卡片中确认分析结果。`;
		case "pending_approval":
			return `${approvers}可在 GitLab MR 面板或钉钉卡片中批准或驳回。`;
		case "queued":
			return state.mergeOnly
				? "轮到这一单后,助手自动做合并前检查并合并(仅合并不部署)。"
				: "轮到这一单后,助手自动做合并前检查并合并。";
		case "merging":
			return `正在合并到 ${context.project.targetBranch}。`;
		case "deploying":
			return "正在逐个执行上线 job,前一个校验通过才点下一个。";
		case "observing": {
			const since = state.observeSince ? Date.parse(state.observeSince) : Number.NaN;
			return Number.isNaN(since)
				? "正在观察线上情况,结束后上报结果。"
				: `观察到 ${shortTime(new Date(since + context.observeMinutes * 60_000).toISOString())},之后上报结果。`;
		}
		case "deferred":
			if (state.waitDeps && state.waitDeps.length > 0) {
				const list = state.waitDeps.map((dep) => `${formatDepShort(dep)}(${depMilestoneLabel(dep.until)})`).join("、");
				return `等待前置单 ${list} 达标后自动唤醒继续。`;
			}
			if (state.wait) return `等待条件满足后自动继续:${state.wait.reason}(最晚 ${shortTime(state.wait.deadline)})。`;
			return state.deferUntil ? `${shortTime(state.deferUntil)} 自动重新检查。` : "到点后自动重新检查。";
		case "blocked":
			return `请${context.author}处理后推新提交,会重新分析;${context.author}、白名单成员或${approvers}也可以在面板勾「重新检查」。`;
		case "rejected":
			return "需要上线时推新提交,会重新分析。";
		case "failed":
			if (state.mergeCommitSha && state.approved) {
				return state.mergeOnly
					? `请${approvers}查看诊断;人工处理完成后可在面板勾「标记已人工处理」收口。`
					: `请${approvers}查看诊断;排查后${context.author}、白名单成员或${approvers}可在面板勾「重试上线」,或由${approvers}勾「标记已人工处理」收口。`;
			}
			return `请${approvers}查看诊断,人工处理后续。`;
		case "done":
			return state.mergeOnly ? `已合并到 ${context.project.targetBranch}(仅合并不部署)。` : "上线完成。";
	}
}

/**
 * 判断运行中主会话是否允许被指定角色的对话插话
 *
 * 绝不向带有写执行工具的 pre-merge / pre-deploy 阶段插话,也不允许低权限角色向高权限对话插话,
 * 避免通过插话干扰关键执行步骤或越权复用高权限工具。
 */
function canSteerActiveTurn(
	active: { stage: string; role?: HumanActorRole; readOnly?: boolean },
	actorRole: HumanActorRole,
): boolean {
	if (active.stage === "pre-merge" || active.stage === "pre-deploy") return false;
	// 自动拦截触发的只读 retro 不持有 release_clear_block 等状态工具,审批人消息必须排队进入独立授权对话,绝不走 steer 吞掉
	// 可写 retro 持有 release_update_spec 写权限,仅审批人可直接插话,作者/确认人消息走独立对话接受角色权限隔离
	if (active.stage === "retro") return !active.readOnly && actorRole === "approver";
	if (active.stage === "chat") {
		if (!active.role) return actorRole === "approver";
		return roleRank(actorRole) >= roleRank(active.role);
	}
	return actorRole === "approver" || actorRole === "author" || actorRole === "confirmer";
}

function roleRank(role: HumanActorRole): number {
	switch (role) {
		case "approver":
			return 3;
		case "author":
		case "confirmer":
			return 2;
		case "member":
			return 1;
	}
}

/** 匹配仓库全路径或短名提示(如 acme-ai-sprite / sprite) */
function matchesRepoHint(projectPath: string, hint: string): boolean {
	const p = projectPath.toLowerCase();
	const h = hint.toLowerCase();
	const short = p.split("/").at(-1) ?? p;
	return p === h || short === h || short.endsWith(`-${h}`) || short.includes(h);
}

/** 判断阶段会话失败是否属于可重试的瞬态模型/网络异常 */
function isTransientStageError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	if (/已取消|cancelled|timed_out|服务正在停机|未能提交|上下文|denied|invalid-input/i.test(message)) return false;
	return /状态 failed|模型运行失败|429|500|502|503|504|rate.?limit|overloaded|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|socket/i.test(
		message,
	);
}

/**
 * 清理钉钉纯文本卡片里的 Markdown 标记与多余空白
 *
 * 钉钉确认/审批卡片的 reason 是纯文本控件,反引号、加粗与链接标记会原样露出造成杂乱。
 *
 * @param text 原始说明文本
 * @returns 适合卡片单行阅读的纯文本
 */
function cleanCardText(text: string): string {
	return text
		.replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, "$1")
		.replace(/`([^`\n]+)`/g, "$1")
		.replace(/\*\*([^*\n]+)\*\*/g, "$1")
		.replace(/__([^_\n]+)__/g, "$1")
		.replace(/\s*\n\s*/g, " ")
		.replace(/\s{2,}/g, " ")
		.trim();
}

/**
 * 按上限裁剪卡片文本,优先在句末标点或词边界收口,避免把英文标识从中间截断
 *
 * @param text 原始说明文本
 * @param limit 字符上限
 * @returns 裁剪后的单行文本
 */
function clipCardText(text: string, limit: number): string {
	const line = cleanCardText(text);
	if (line.length <= limit) return line;
	const slice = line.slice(0, limit);
	const minBreak = Math.floor(limit * 0.6);
	const punct = Math.max(
		slice.lastIndexOf("。"),
		slice.lastIndexOf("；"),
		slice.lastIndexOf("，"),
		slice.lastIndexOf(";"),
		slice.lastIndexOf(","),
	);
	if (punct >= minBreak) {
		const head = slice.slice(0, punct).trim();
		if (head) return `${head}…`;
	}
	// 下一个字符仍在同一 ASCII 标识/路径内时退回词首(阈值略宽以容纳 30 字左右的长环境变量名/路径),避免出现 `SPRITE…` 残片
	if (/[A-Za-z0-9_.:/-]/.test(line[limit] ?? "")) {
		const asciiTail = /[A-Za-z0-9_.:/-]+$/.exec(slice);
		if (asciiTail && asciiTail.index >= Math.floor(limit * 0.4)) {
			const head = slice.slice(0, asciiTail.index).trimEnd();
			if (head) return `${head}…`;
		}
	}
	return `${slice.trimEnd()}…`;
}

/**
 * 卡片说明:一句精炼摘要 + 最多 3 条高优要点(⛔ 拦截 → ⚠️ 提醒 → 审批卡再加 💡 风险)
 *
 * 卡片面向快速确认/审批,剥离 Markdown 标记、摘要与要点间空行分隔、按自然断点裁剪,完整分析在 MR 面板查看。
 *
 * @returns 纯文本说明正文
 */
export function cardReason(state: PanelState, kind: "confirm" | "approval"): string {
	const blocks = state.analysis.checks
		.filter((check) => check.level === "block")
		.map((check) => `⛔ ${clipCardText(check.text, CARD_NOTE_CHARS)}`);
	const depNotes =
		state.dependsOn && state.dependsOn.length > 0
			? [
					`🔗 前置依赖:${clipCardText(
						state.dependsOn.map((dep) => `${formatDepShort(dep)}(${depMilestoneLabel(dep.until)})`).join("、"),
						CARD_NOTE_CHARS,
					)}`,
				]
			: [];
	const warns = state.analysis.checks
		.filter((check) => check.level === "warn")
		.map((check) => `⚠️ ${clipCardText(check.text, CARD_NOTE_CHARS)}`);
	const risks =
		kind === "approval" ? state.analysis.risks.map((risk) => `💡 ${clipCardText(risk, CARD_NOTE_CHARS)}`) : [];
	const notes = [...blocks, ...depNotes, ...warns, ...risks];
	const shown = notes.slice(0, CARD_NOTES);
	const more = notes.length - shown.length;
	const summary = clipCardText(state.analysis.summary || "分析未给出摘要", CARD_SUMMARY_CHARS);
	if (shown.length === 0) return summary;
	const lines = [...shown, ...(more > 0 ? [`…另有 ${more} 条，点卡片看详情`] : [])];
	return `${summary}\n\n${lines.join("\n")}`;
}

/** 仓库路径的短哈希:放进卡片 outTrackId,配置里仓库顺序变化也能找回 */
function projectHash(path: string): string {
	return createHash("sha1").update(path).digest("hex").slice(0, 8);
}

/**
 * 卡片 outTrackId:ra-<仓库短哈希>-<iid>-<confirm|approval>-<发卡时的状态序号>
 *
 * @returns outTrackId
 */
export function cardTrackId(projectPath: string, iid: number, kind: "confirm" | "approval", sequence: number): string {
	return `ra-${projectHash(projectPath)}-${iid}-${kind}-${sequence}`;
}

/**
 * 从卡片 outTrackId 找回仓库和 MR
 *
 * @returns 不是本服务发出的卡片或仓库已不在配置里时返回 undefined
 */
export function parseCardTrackId(
	outTrackId: string,
	projects: ProjectConfig[],
): { project: ProjectConfig; iid: number; kind: "confirm" | "approval" } | undefined {
	const match = /^ra-([0-9a-f]{8})-(\d+)-(confirm|approval)-\d+$/.exec(outTrackId);
	if (!match) return undefined;
	const project = projects.find((item) => projectHash(item.path) === match[1]);
	if (!project) return undefined;
	return { project, iid: Number(match[2]), kind: match[3] as "confirm" | "approval" };
}

/** 压平换行与多余空白,避免工具入参打断面板引用行或单行摘要 */
function compactText(text: string): string {
	return text
		.replace(/\s*\n\s*/g, " ")
		.replace(/\s{2,}/g, " ")
		.trim();
}

/** 规范化可选恢复条件;为空或与核心原因完全重复时省略 */
function normalizeRecovery(recovery: string | undefined, reason: string): string | undefined {
	if (!recovery) return undefined;
	const clean = compactText(recovery);
	return clean && clean !== reason ? clean : undefined;
}

/**
 * 判断在途的已合并推迟单是否可安全吸收同仓新批准的 queued MR
 *
 * 仅当全部在途成员同属单一批次、均处于合并后 deferred 状态且尚未点击过任何 job(`played` 为空、无 `pipelineId`)时返回该批信息;
 * 一旦已开始点 job 或出现多批歧义即拒绝吸收,保证滚动中途的流水线一致性。
 */
function findAbsorbableDeferredBatch(
	inflightList: BatchMember[],
): { batchId: string | undefined; memberIids: number[] } | undefined {
	if (inflightList.length === 0) return undefined;
	if (
		inflightList.some(
			({ state }) =>
				state.status !== "deferred" ||
				!state.mergeCommitSha ||
				(state.waitDeps?.length ?? 0) > 0 ||
				Object.keys(state.played ?? {}).length > 0 ||
				state.pipelineId !== undefined,
		)
	) {
		return undefined;
	}
	const batchIds = new Set(inflightList.map(({ state }) => state.batch?.id).filter((id): id is string => !!id));
	if (batchIds.size > 1) return undefined;
	const batchId = [...batchIds][0];
	const firstBatch = inflightList.find(({ state }) => state.batch?.members)?.state.batch;
	if (firstBatch) {
		const present = new Set(inflightList.map(({ mr }) => mr.iid));
		if (firstBatch.members.length !== present.size || !firstBatch.members.every((id) => present.has(id))) {
			return undefined;
		}
		return { batchId, memberIids: [...firstBatch.members] };
	}
	if (inflightList.length !== 1) return undefined;
	return { batchId: undefined, memberIids: [(inflightList[0] as BatchMember).mr.iid] };
}

/** 已开始合并的批:合并中、已合并待点 job、观察中,或合并后整批推迟 */
function isInflight(state: PanelState): boolean {
	return (
		state.status === "merging" ||
		state.status === "deploying" ||
		state.status === "observing" ||
		(state.status === "deferred" && !!state.mergeCommitSha)
	);
}

/** 推迟到点的时间;没有记录时视为已到点 */
function dueOf(state: PanelState): number {
	return state.deferUntil ? Date.parse(state.deferUntil) : 0;
}

/** 批次的点击顺序;旧版本状态没有批次信息时用该单自己的选择 */
function batchJobs(state: PanelState): string[] {
	return state.batch?.jobs ?? state.jobs.selected;
}

/**
 * 格式化展示在卡片与群通知里的发布 job 文案
 *
 * @param jobs 已选 job 列表
 * @param mergeOnly 是否显式选择了仅合并不部署
 * @param emptyLabel 未选择时的兜底文案
 * @returns 展示文案
 */
function formatJobsLabel(jobs: string[], mergeOnly: boolean | undefined, emptyLabel: string): string {
	if (jobs.length > 0) return jobs.join(" → ");
	return mergeOnly ? "仅合并不部署" : emptyLabel;
}

/**
 * 从分析上报中提取合法的 job 理由、推荐顺序与仅合并标记
 *
 * @param report agent 上报的分析结果
 * @param allJobs 当前仓库可选的 deploy job 列表
 * @returns 规范化后的理由映射、推荐顺序与仅合并标记
 */
function extractReportedJobs(
	report: AnalysisReport | undefined,
	allJobs: string[],
): { reasons: Record<string, string>; selected: string[]; mergeOnly: boolean } {
	const reasons: Record<string, string> = {};
	const selected: string[] = [];
	for (const job of report?.jobs ?? []) {
		if (!allJobs.includes(job.name)) continue;
		reasons[job.name] = job.reason;
		if (job.recommended && !selected.includes(job.name)) selected.push(job.name);
	}
	const mergeOnly = Boolean(report?.mergeOnly) && selected.length === 0;
	return { reasons, selected, mergeOnly };
}

/**
 * 校验 agent 上报的发布范围是否存在自相矛盾或静默漏选
 *
 * 强制模型在工具调用轮次就显式区分「需部署具体服务」与「仅合并不部署」，避免纯 SQL 改动漏传 mergeOnly
 * 或正常服务改动误全标 false 后留给提单人一张无法点同意的空卡片。
 *
 * @param report agent 上报的分析结果
 * @param allJobs 当前仓库可选的 deploy job 列表
 * @param options allowEmpty 为 true 时允许沿用既有选择（用于对话补充说明）
 */
function validateReportedJobs(report: AnalysisReport, allJobs: string[], options: { allowEmpty: boolean }): void {
	const { selected } = extractReportedJobs(report, allJobs);
	if (report.mergeOnly && selected.length > 0) {
		throw new Error(
			"mergeOnly=true 时不能同时将任何 job 设为 recommended=true,请二选一后重新调用 release_report_analysis",
		);
	}
	const hasBlock = report.checks.some((check) => check.level === "block");
	if (!report.mergeOnly && selected.length === 0 && !options.allowEmpty && allJobs.length > 0 && !hasBlock) {
		throw new Error(
			"当前未推荐任何 job;若本次改动确实无需部署任何服务、只需合并到目标分支(如纯 SQL/文档/脚本),请显式传 mergeOnly=true 后重新上报,否则请至少将一个受影响 job 设为 recommended=true",
		);
	}
}

/**
 * 从被拦截状态中提取原拦截原因(优先取分析检查里的 block 项,其次剥离结果行前缀)
 *
 * @param state 处于 blocked 状态的面板状态
 * @returns 提取到的原拦截原因;无法提取或仅为默认引导文案时返回 undefined
 */
function extractBlockedReason(state: PanelState): string | undefined {
	const structured = state.blockedReason ? compactText(state.blockedReason) : "";
	if (structured) return structured;
	const blockTexts = state.analysis.checks
		.filter((check) => check.level === "block")
		.map((check) => compactText(check.text))
		.filter(Boolean);
	if (blockTexts.length > 0) return blockTexts.join("；");
	const matched = /^⛔\s+\d{2}-\d{2} \d{2}:\d{2} · ([\s\S]*)$/.exec(state.result || "");
	const plain = compactText(matched?.[1] ?? "");
	if (!plain || plain === GENERIC_ANALYZE_BLOCK_RESULT) return undefined;
	return plain;
}

/**
 * 合并并去重同一提交的非硬拦截豁免记录(仅保留同 SHA 且上限为 MAX_WAIVED_BLOCKS)
 *
 * @param existing 原状态中的豁免列表
 * @param next 新增的豁免记录
 * @returns 合并后的同提交豁免列表
 */
function mergeWaivedBlocks(
	existing: readonly WaivedBlockRecord[] | undefined,
	next: WaivedBlockRecord,
): WaivedBlockRecord[] {
	const sameSha = (existing ?? []).filter(
		(item) =>
			item.sha === next.sha && !(item.reason === next.reason && (item.blockedReason ?? "") === (next.blockedReason ?? "")),
	);
	return [...sameSha, next].slice(-MAX_WAIVED_BLOCKS);
}

/**
 * 把同提交有效的审批人非硬拦截豁免转成阶段已知事实
 *
 * @param mr 当前 MR(提供 iid 与源分支 SHA)
 * @param state 当前面板状态
 * @returns 同 SHA 生效的豁免事实列表
 */
function waivedBlockFacts({ iid, sha }: Pick<MergeRequest, "iid" | "sha">, state: PanelState | undefined): string[] {
	if (!state || !sha || sha !== state.analyzedSha || !state.waivedBlocks?.length) return [];
	return state.waivedBlocks
		.filter((item) => item.sha === sha)
		.map(
			(item) =>
				`!${iid} 审批人已豁免非硬拦截(${item.actorName}):${item.reason}${item.blockedReason ? `(原拦截:${item.blockedReason})` : ""}`,
		);
}

/**
 * 把一单分析时的结论转成阶段事实
 *
 * 面板在交给 agent 前会从描述里去掉,分析发现的前置条件(如生产 DDL)和风险只记在状态里,
 * 不转成事实的话,合并前、上线前的会话只能从作者描述重新推断,可能漏掉。
 *
 * @param mr 当前 MR，sha 是源提交
 * @param state 从签名面板恢复的本单状态
 * @returns 标明 MR 归属的审批记录、检查项和风险
 */
function analysisFacts({ iid, sha }: MergeRequest, state: PanelState): string[] {
	// 旧面板可能在拦截或等待重新审批时仍带同一提交的批准记录，单靠 SHA 相等会误报。
	const approved =
		Boolean(sha) &&
		PAST_APPROVAL.has(state.status) &&
		sha === state.analyzedSha &&
		sha === state.confirmed?.sha &&
		sha === state.approved?.sha;
	const depFacts =
		state.dependsOn && state.dependsOn.length > 0
			? [
					`!${iid} 已声明前置依赖:${state.dependsOn.map((dep) => `${dep.project}!${dep.iid}(${dep.until}:${dep.reason})`).join("；")}`,
				]
			: [];
	const resumedFact =
		approved && state.resumed
			? [
					`!${iid} 审批人恢复放行(${state.resumed.actorName}):${state.resumed.reason}${state.resumed.waivedDeps?.length ? `(已豁免前置单:${state.resumed.waivedDeps.join("、")})` : ""}`,
				]
			: [];
	const waivedFacts = waivedBlockFacts({ iid, sha }, state);
	const rolloutFacts: string[] = [];
	if (state.rollout?.strategy) {
		const s = state.rollout.strategy;
		const statusText = s.restoredAt
			? s.restoreSkippedReason
				? `恢复跳过(${s.restoreSkippedReason})`
				: `已于 ${shortTime(s.restoredAt)} 恢复为 ${formatStrategyPair(s.original)}`
			: `待恢复为 ${formatStrategyPair(s.original)}`;
		rolloutFacts.push(
			`!${iid} 滚动策略自愈(${state.rollout.deployment}):${shortTime(s.appliedAt)} 因新 Pod ${s.pending} Pending 临时切 ${formatStrategyPair(s.temporary)}(${statusText})`,
		);
	}
	if (state.rollout?.deleted?.length) {
		rolloutFacts.push(
			`!${iid} 历史自动删旧 Pod(${state.rollout.deployment}):${state.rollout.deleted.map((d) => `${d.pod}(${shortTime(d.at)})`).join("、")}`,
		);
	}
	return [
		...(approved
			? [
					state.mergeOnly
						? `!${iid} 签名审批:源提交 ${sha} 已确认并批准，发布模式为仅合并不部署（合并后跳过服务发布 job 与线上观察）`
						: `!${iid} 签名审批:源提交 ${sha} 已确认并批准，已选 job 为 ${state.jobs.selected.join(" → ") || "无"}`,
				]
			: []),
		...resumedFact,
		...waivedFacts,
		...depFacts,
		...rolloutFacts,
		...state.analysis.checks
			.filter((check) => check.level !== "ok")
			.map((check) => `!${iid} 分析检查:${check.level === "block" ? "⛔" : "⚠️"} ${check.text}`),
		...state.analysis.risks.map((risk) => `!${iid} 风险:${risk}`),
		...state.analysis.postActions.map((action) => `!${iid} 发布后动作:${action}`),
	];
}

/** 跨仓前置依赖评估结果 */
interface DepEvalResult {
	satisfied: DepSpec[];
	pending: Array<{ dep: DepSpec; status: string }>;
	abnormal: Array<{ dep: DepSpec; status: string }>;
}

/** 前置单状态的简明中文说明 */
function depStatusLabel(status: ReleaseStatus): string {
	switch (status) {
		case "pending_confirm":
			return "待确认";
		case "pending_approval":
			return "待审批";
		case "queued":
			return "排队上线";
		case "merging":
			return "合并中";
		case "deploying":
			return "部署中";
		case "observing":
			return "观察中";
		case "deferred":
			return "已推迟";
		case "done":
			return "已上线";
		case "failed":
			return "上线失败";
		case "blocked":
			return "已拦截";
		case "rejected":
			return "已驳回";
	}
}

/** 拼接异常前置单列表 */
function formatDepAbnormalList(items: Array<{ dep: DepSpec; status: string }>): string {
	return items.map(({ dep, status }) => `${formatDepShort(dep)}[${status}]`).join("、");
}

/** 拼接跨仓前置依赖等待的一句话摘要 */
function formatDepWaitSummary(result: DepEvalResult): string {
	const parts: string[] = [];
	if (result.abnormal.length > 0) parts.push(`异常:${formatDepAbnormalList(result.abnormal)}`);
	if (result.pending.length > 0) {
		parts.push(
			result.pending
				.map(({ dep, status }) => `${formatDepShort(dep)}当前${status},需${depMilestoneLabel(dep.until)}`)
				.join("、"),
		);
	}
	return parts.join("；") || "等待前置单达标";
}

/** 比较两组前置依赖是否包含完全相同的目标与里程碑(忽略顺序) */
function sameDepList(a: DepSpec[] | undefined, b: DepSpec[] | undefined): boolean {
	const left = a ?? [];
	const right = b ?? [];
	if (left.length !== right.length) return false;
	const norm = (items: DepSpec[]) => items.map((dep) => `${depKey(dep.project, dep.iid)}@${dep.until}`).sort();
	const l = norm(left);
	const r = norm(right);
	return l.every((item, idx) => item === r[idx]);
}

/** 校验当前最新状态是否仍与进入 resumeDue 时一致,防止旧复检结果覆盖人工终止、恢复或改推迟 */
function isSameDeferredSnapshot(current: PanelState, snapshot: PanelState): boolean {
	return (
		current.status === "deferred" &&
		current.deferUntil === snapshot.deferUntil &&
		Boolean(current.approved) === Boolean(snapshot.approved) &&
		Boolean(current.mergeCommitSha) === Boolean(snapshot.mergeCommitSha) &&
		sameDepList(current.waitDeps, snapshot.waitDeps) &&
		(current.wait?.command ?? "") === (snapshot.wait?.command ?? "") &&
		(current.wait?.deadline ?? "") === (snapshot.wait?.deadline ?? "")
	);
}

/** 合并两组前置依赖,按 project#iid 去重保序(重复项保留更严格的 done 里程碑) */
function mergeDepSpecs(base: DepSpec[], extra: DepSpec[]): DepSpec[] {
	const byKey = new Map<string, DepSpec>();
	for (const dep of [...base, ...extra]) {
		const key = depKey(dep.project, dep.iid);
		const existing = byKey.get(key);
		if (!existing) {
			byKey.set(key, { ...dep });
		} else {
			if (dep.until === "done") existing.until = "done";
			if (dep.reason) existing.reason = dep.reason;
		}
	}
	return [...byKey.values()];
}

/** 批内全部合并提交,按合并顺序 */
function mergeCommits(batch: BatchMember[]): string[] {
	return batch.map(({ state }) => state.mergeCommitSha).filter((sha): sha is string => !!sha);
}

/** 成员状态里的批次信息是否已经是给定的成员、顺序与批次 ID */
function sameBatch(state: PanelState, members: number[], jobs: string[], batchId?: string): boolean {
	const batch = state.batch;
	return (
		!!batch?.jobs &&
		(!batchId || batch.id === batchId) &&
		batch.members.join(",") === members.join(",") &&
		batch.jobs.join(",") === jobs.join(",")
	);
}

/**
 * 批内多成员面板状态对账与收敛
 *
 * 解决多成员串行写回中途崩溃导致的进度分裂(如前一个成员已写 `played`、后一个成员漏写):
 * - 按 job 粒度合并 `(jobId, pipelineId)`(旧状态缺少 `playedPipelines` 时回退到 `state.pipelineId`);
 * - 任一 job 出现 `jobId` 或 `pipelineId` 冲突、`done` 与 `failed` 冲突、`deferred` 与 `deploying`/`observing` 歧义、
 *   `observing` 时仍有未点 job 或 `rollout.deployment` 冲突时返回 `{ ok: false, conflict }`,绝不盲目继续点 job;
 * - 无冲突时返回单调推进后的统一状态并标出 `needsHeal`,由编排器先补齐落后成员再继续执行。
 *
 * @param members 批内已合并成员列表
 * @param jobs 批内合并后的 job 顺序
 * @returns 对账结果
 */
export function reconcileBatchMembers(members: BatchMember[], jobs: string[]): BatchReconcileResult {
	if (members.length === 0) return { ok: false, conflict: "批次成员为空" };

	const batchIds = new Set(members.map(({ state }) => state.batch?.id).filter((id): id is string => !!id));
	if (batchIds.size > 1) {
		return { ok: false, conflict: `批内成员属于不同批次(${[...batchIds].join(" vs ")})` };
	}

	const statuses = new Set<ReleaseStatus>(members.map(({ state }) => state.status));
	if (statuses.has("done") && statuses.has("failed")) {
		return { ok: false, conflict: "批内成员终态冲突:部分标记已完成(done),部分标记失败(failed)" };
	}
	if (statuses.has("deferred") && (statuses.has("deploying") || statuses.has("observing"))) {
		return { ok: false, conflict: "批内成员状态歧义:部分处于推迟(deferred),部分处于上线/观察中" };
	}

	let status: ReleaseStatus;
	if (statuses.has("failed")) status = "failed";
	else if (statuses.has("done")) status = "done";
	else if (statuses.has("deferred")) status = "deferred";
	else if (statuses.has("observing")) status = "observing";
	else status = "deploying";

	const played: Record<string, number> = {};
	const playedPipelines: Record<string, number> = {};
	for (const { mr, state } of members) {
		const memberPlayedEntries = Object.entries(state.played ?? {});
		const memberOrdered = [
			...jobs.filter((job) => state.played?.[job] !== undefined),
			...memberPlayedEntries.map(([name]) => name).filter((job) => !jobs.includes(job)),
		];
		const memberLastPlayed = memberOrdered.at(-1);
		for (const [jobName, jobId] of memberPlayedEntries) {
			// 新版状态按 job 显式记 playedPipelines;旧版无该字段时,标量 pipelineId 仅可归属该成员最后点击的那个 job
			const jobPid =
				state.playedPipelines?.[jobName] ??
				(!state.playedPipelines && jobName === memberLastPlayed ? state.pipelineId : undefined);
			if (played[jobName] === undefined) {
				played[jobName] = jobId;
				if (jobPid !== undefined) playedPipelines[jobName] = jobPid;
			} else {
				if (played[jobName] !== jobId) {
					return {
						ok: false,
						conflict: `job ${jobName} 在批内记录了不同 jobId(${played[jobName]} vs ${jobId},来自 !${mr.iid})`,
					};
				}
				if (jobPid !== undefined) {
					if (playedPipelines[jobName] === undefined) {
						playedPipelines[jobName] = jobPid;
					} else if (playedPipelines[jobName] !== jobPid) {
						return {
							ok: false,
							conflict: `job ${jobName} 在批内记录了不同流水线(pipeline ${playedPipelines[jobName]} vs ${jobPid},来自 !${mr.iid})`,
						};
					}
				}
			}
		}
		for (const [jobName, pid] of Object.entries(state.playedPipelines ?? {})) {
			if (playedPipelines[jobName] !== undefined && playedPipelines[jobName] !== pid) {
				return {
					ok: false,
					conflict: `job ${jobName} 在批内记录了不同流水线(pipeline ${playedPipelines[jobName]} vs ${pid},来自 !${mr.iid})`,
				};
			}
			if (played[jobName] !== undefined && playedPipelines[jobName] === undefined) {
				playedPipelines[jobName] = pid;
			}
		}
	}

	if (status === "observing" && statuses.has("deploying") && !jobs.every((job) => played[job] !== undefined)) {
		return { ok: false, conflict: "批内成员部分已进入观察(observing),但仍有未点击的 job" };
	}

	const orderedPlayed = [
		...jobs.filter((job) => played[job] !== undefined),
		...Object.keys(played).filter((job) => !jobs.includes(job)),
	];
	const lastPlayedJob = orderedPlayed.at(-1);
	let pipelineId = lastPlayedJob ? playedPipelines[lastPlayedJob] : undefined;
	if (pipelineId === undefined) {
		const pids = members.map(({ state }) => state.pipelineId).filter((pid): pid is number => pid !== undefined);
		if (pids.length > 0) pipelineId = Math.max(...pids);
	}

	const observeTimes = members
		.map(({ state }) => state.observeSince)
		.filter((value): value is string => !!value)
		.sort((a, b) => Date.parse(a) - Date.parse(b));
	const observeSince = observeTimes[0];

	let rollout: PanelState["rollout"];
	const rollouts = members
		.map(({ state }) => state.rollout)
		.filter((item): item is NonNullable<PanelState["rollout"]> => !!item);
	if (rollouts.length > 0) {
		const deployment = rollouts[0]?.deployment as string;
		const mismatch = rollouts.find((item) => item.deployment !== deployment);
		if (mismatch) {
			return {
				ok: false,
				conflict: `批内滚动发布记录冲突:deployment ${deployment} vs ${mismatch.deployment}`,
			};
		}
		const byPod = new Map<string, { pod: string; pending: string; at: string }>();
		let strategy: RolloutStrategyRecord | undefined;
		for (const item of rollouts) {
			for (const entry of item.deleted ?? []) {
				const existing = byPod.get(entry.pod);
				if (!existing || Date.parse(entry.at) < Date.parse(existing.at)) {
					byPod.set(entry.pod, entry);
				}
			}
			if (item.strategy) {
				if (!strategy) {
					strategy = item.strategy;
				} else {
					const existingAt = Date.parse(strategy.appliedAt);
					const candidateAt = Date.parse(item.strategy.appliedAt);
					if (candidateAt > existingAt) {
						strategy = item.strategy;
					} else if (item.strategy.appliedAt === strategy.appliedAt && item.strategy.restoredAt && !strategy.restoredAt) {
						strategy = item.strategy;
					}
				}
			}
		}
		const deleted = [...byPod.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
		rollout = {
			deployment,
			...(deleted.length > 0 ? { deleted } : {}),
			...(strategy ? { strategy } : {}),
		};
	}

	const terminalMember =
		status === "done" || status === "failed" ? members.find(({ state }) => state.status === status)?.state : undefined;
	const notified = [...new Set(members.flatMap(({ state }) => state.notified))];

	const needsHeal = members.some(({ state }) => {
		if (state.status !== status) return true;
		for (const [jobName, jobId] of Object.entries(played)) {
			if (state.played?.[jobName] !== jobId) return true;
		}
		for (const [jobName, pid] of Object.entries(playedPipelines)) {
			if (state.playedPipelines?.[jobName] !== pid) return true;
		}
		if (pipelineId !== undefined && state.pipelineId !== pipelineId) return true;
		if (observeSince !== undefined && state.observeSince !== observeSince) return true;
		if (
			rollout !== undefined &&
			(state.rollout?.deployment !== rollout.deployment ||
				(state.rollout?.deleted?.length ?? 0) !== (rollout.deleted?.length ?? 0) ||
				!sameRolloutStrategyRecord(state.rollout?.strategy, rollout.strategy))
		) {
			return true;
		}
		return false;
	});

	return {
		ok: true,
		status,
		played,
		playedPipelines,
		...(pipelineId !== undefined ? { pipelineId } : {}),
		...(observeSince ? { observeSince } : {}),
		...(rollout ? { rollout } : {}),
		...(terminalMember?.result ? { terminalResult: terminalMember.result } : {}),
		...(terminalMember?.evidence ? { terminalEvidence: terminalMember.evidence } : {}),
		notified,
		needsHeal,
	};
}
