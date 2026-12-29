/**
 * MR 描述顶部的上线面板
 *
 * 面板 = 人能读的上线单 + 勾选框 + 签名后的状态标记。面板外的作者内容按原样保留。
 * 状态标记只是进度记录,不是授权:授权来自 Webhook 事件里的真实操作者(见 transition.ts)。
 * 标记带 HMAC 签名,组员改了标记(例如伪造 approved)时校验失败,按"无状态"处理。
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { RollingUpdateStrategy } from "./ack.js";
import type { LabelKey } from "./config.js";

export const PANEL_START = "<!-- release-agent:panel:start:v1 -->";
export const PANEL_END = "<!-- release-agent:panel:end:v1 -->";
const STATE_PREFIX = "<!-- release-agent:state:v1:";
const STATE_SUFFIX = " -->";
/** 标记当前面板的 job 勾选列表已按执行顺序渲染,便于区分手动调序与旧版字典序面板 */
const JOBS_ORDERED_MARKER = "<!-- ra:jobs:ordered -->";

/** 上线状态 */
export type ReleaseStatus =
	| "pending_confirm"
	| "pending_approval"
	| "queued"
	| "merging"
	| "deploying"
	| "observing"
	| "deferred"
	| "done"
	| "failed"
	| "blocked"
	| "rejected";

/** 一条上线前检查结果 */
export interface CheckItem {
	level: "ok" | "warn" | "block";
	text: string;
}

/** agent 分析结果 */
export interface Analysis {
	summary: string;
	/** job 名 → 推荐或不推荐的理由 */
	reasons: Record<string, string>;
	checks: CheckItem[];
	risks: string[];
	postActions: string[];
}

/** 同仓合批信息 */
export interface BatchInfo {
	/** 批次 id:首个成员 iid + 成批时间 */
	id: string;
	/** 成员 iid,按批准顺序(也是合并顺序);退出的成员会被移除 */
	members: number[];
	/** 全部成员合并后确定的点击顺序(各成员已选 job 的并集) */
	jobs?: string[];
}

/** 前置单放行里程碑: deployed = 部署校验通过(observing/done); done = 观察期通过(done) */
export type DepMilestone = "deployed" | "done";

/** 一条跨仓前置依赖 */
export interface DepSpec {
	/** 受管仓库路径,如 `digital-ai-projects/acme-ai-sprite` */
	project: string;
	/** 上游 MR 编号 */
	iid: number;
	/** 放行节点 */
	until: DepMilestone;
	/** 一句话简短依赖原因 */
	reason: string;
}

/**
 * 拼出跨仓前置依赖的唯一键
 *
 * @param project 仓库路径
 * @param iid MR 编号
 * @returns 形如 `group/repo#123`
 */
export function depKey(project: string, iid: number): string {
	return `${project}#${iid}`;
}

/**
 * 格式化跨仓前置依赖的短标识(供面板、通知与值班台展示)
 *
 * @param dep 前置依赖项
 * @returns 形如 `acme-ai-sprite!1657`
 */
export function formatDepShort(dep: Pick<DepSpec, "project" | "iid">): string {
	const short = dep.project.split("/").pop() || dep.project;
	return `${short}!${dep.iid}`;
}

/**
 * 前置单放行里程碑的中文说明
 *
 * @param until 放行节点
 * @returns 中文标签
 */
export function depMilestoneLabel(until: DepMilestone): string {
	return until === "done" ? "观察完成" : "部署校验通过";
}

/**
 * agent 登记的等待条件:服务按间隔在沙箱执行检查命令,退出码 0 即满足
 *
 * 只记登记时确定的内容;每次检查后的下次检查时间只放在内存里,避免每隔几分钟改一次 MR 描述、刷出一串"修改了描述"。
 */
export interface WaitCondition {
	/** 沙箱里执行的只读检查命令 */
	command: string;
	intervalMinutes: number;
	/** 最晚等到的时间,过了仍不满足即上线失败 */
	deadline: string;
	reason: string;
}

/** 临时调整滚动发布策略与自动恢复的记录(PRD R18) */
export interface RolloutStrategyRecord {
	original: RollingUpdateStrategy;
	temporary: RollingUpdateStrategy;
	/** 触发切换时一直 Pending 的新 Pod */
	pending: string;
	appliedAt: string;
	/** 自动恢复原策略(或检测到外部接管结束恢复)的时间;缺省表示仍待恢复 */
	restoredAt?: string | undefined;
	/** 恢复前检测到现网策略已被人工或外部改成其它值时记录说明,保留现网不覆盖 */
	restoreSkippedReason?: string | undefined;
}

/** 一次发布里滚动发布卡 Pending 自动处理记录(PRD R18) */
export interface RolloutRecord {
	deployment: string;
	/** 历史兼容字段:旧版自动删除旧 Pod 的只读记录,新版本不再写入 */
	deleted?: Array<{ pod: string; pending: string; at: string }> | undefined;
	/** 临时切换滚动策略(maxSurge=0/maxUnavailable=1)与自动恢复记录 */
	strategy?: RolloutStrategyRecord | undefined;
}

/** 经核验的审批人豁免非硬规则拦截记录(绑定源提交 SHA,避免同提交后续阶段以同一非硬风险重复拦截) */
export interface WaivedBlockRecord {
	actorName: string;
	at: string;
	/** 豁免时对应的源分支 HEAD SHA;源分支有新提交时自动失效 */
	sha: string;
	/** 审批人豁免理由 */
	reason: string;
	/** 被豁免时的原拦截原因(若有) */
	blockedReason?: string;
}

/** 面板状态(签名后写入 MR 描述) */
export interface PanelState {
	v: 1;
	status: ReleaseStatus;
	/** 分析时的源分支 HEAD */
	analyzedSha: string;
	jobs: { all: string[]; selected: string[] };
	/** 是否显式选择「仅合并不部署」（与 jobs.selected 非空互斥；缺省表示否） */
	mergeOnly?: boolean;
	analysis: Analysis;
	confirmed?: { userId: number; at: string; sha: string };
	approved?: { userId: number; at: string; sha: string; eventUuid: string };
	mergeCommitSha?: string;
	/** 合批信息;批次进度(流水线、已点 job、观察、推迟)写到每个成员,任一成员都能用于恢复 */
	batch?: BatchInfo;
	/** 实际点 job 的父流水线 */
	pipelineId?: number;
	/** job 名 → job id */
	played?: Record<string, number>;
	/** job 名 → 该 job 所属的父流水线 id(跨流水线逐 job 对账用;旧状态缺省时回退到 pipelineId) */
	playedPipelines?: Record<string, number>;
	/** 已声明的跨仓前置依赖(受管仓库 MR);空时省略 */
	dependsOn?: DepSpec[];
	deferUntil?: string;
	/** 推迟期间的等待条件;没有时到 deferUntil 直接恢复 */
	wait?: WaitCondition;
	/** 推迟期间正在等待的跨仓前置 MR 列表;满足后由事件驱动唤醒恢复 */
	waitDeps?: DepSpec[];
	/** 推迟期间的恢复条件或需处理事项(可选,离开 deferred 状态时清空) */
	recovery?: string;
	/** 经核验的审批人提前恢复推迟时记录的放行/豁免说明(仅 queued/merging/deploying 期间保留,供下一轮复查遵守) */
	resumed?: {
		actorName: string;
		at: string;
		reason: string;
		/** 审批人提前恢复时明确豁免的前置单键(`project#iid`),避免合并前守卫重复推迟 */
		waivedDeps?: string[];
	};
	/** 拦截期间保留的结构化原始拦截原因(离开 blocked 状态时清空,避免被作者补充分析覆写 result 丢失) */
	blockedReason?: string;
	/** 经核验的审批人豁免非硬规则拦截记录(同 SHA 有效,供后续阶段遵守;新提交或离开活跃上线态时自动清空) */
	waivedBlocks?: WaivedBlockRecord[];
	/** 滚动发布卡 Pending 自动处理记录(PRD R18);重启后据此续判并确保恢复原策略 */
	rollout?: RolloutRecord;
	/** 当前还能点的钉钉卡片;状态离开卡片对应阶段时由服务更新卡片并清空 */
	card?: { outTrackId: string; kind: "confirm" | "approval" };
	/** 进入观察期的时间 */
	observeSince?: string;
	/** 进入当前状态的时间;状态变化时由服务写入,网页据此显示已等多久 */
	since?: string;
	/** 守卫合并成功的时间 */
	mergedAt?: string;
	/** 拦截、失败、推迟依据所在的会话与工具调用;状态离开这三种时清掉 */
	evidence?: { sessionId: string; toolCallId: string };
	/** 该 MR 绑定的主协调持久会话 ID;跨阶段续跑与人类对话纠偏共用同一会话 */
	sessionId?: string;
	/** 经人工触发「重试上线」进入 deploying 时为 true,首次遇最新流水线失败打包 job 主动 retryJob 一次(点 job 后清零) */
	retryPackageOnDeploy?: boolean;
	/** 经人工触发「重试上线」进入 deploying 时持久锁定新版就绪守卫(跨点 job 与进程重启保持,离开 deploying 进入观察/终态时清零) */
	strictRolloutGuard?: boolean;
	/** 已发送的通知键 */
	notified: string[];
	/** 最近一次操作结果行 */
	result: string;
	sequence: number;
}

/** 面板上各勾选框的当前值;undefined 表示面板里没有这一项 */
export interface PanelTicks {
	jobs: Map<string, boolean>;
	/** 面板中各 job 勾选框从上到下出现的顺序(去重保序,用于识别作者调整发布顺序) */
	jobOrder: string[];
	/** 面板是否带有按行序发布的标记(旧版字典序面板不含该标记,避免无关勾选误判为调序) */
	jobOrderExplicit: boolean;
	/** 「仅合并不部署」勾选框状态;旧面板不含该项时为 undefined */
	mergeOnly: boolean | undefined;
	/** 前置依赖勾选状态(`project#iid` → checked) */
	deps: Map<string, boolean>;
	confirm: boolean | undefined;
	approve: boolean | undefined;
	reject: boolean | undefined;
	recheck: boolean | undefined;
	retryDeploy: boolean | undefined;
	resolveFailed: boolean | undefined;
}

/**
 * 可以要求「重新检查」的状态:合并前被拦截或已驳回
 *
 * 已拦截允许作者、白名单成员和审批人重查;已驳回仅允许审批人重查。
 * 推迟不在内:推迟到点后服务会自动重新检查,手动重查会和它并发。
 */
export const RECHECK_STATUSES: ReadonlySet<ReleaseStatus> = new Set(["blocked", "rejected"]);

/** 渲染面板需要的上下文 */
export interface RenderContext {
	authorName: string;
	executeEnabled: boolean;
	/** 对应 MR 在值班台上的直达链接;未配置 statusUrl 时缺省 */
	statusUrl?: string | undefined;
}

const STATUS_TEXT: Record<ReleaseStatus, string> = {
	pending_confirm: "🟡 待确认",
	pending_approval: "🟠 待审批",
	queued: "🔵 排队上线",
	merging: "🔵 合并中",
	deploying: "🔵 上线中",
	observing: "🔵 观察中",
	deferred: "⏸️ 已推迟",
	done: "✅ 已上线",
	failed: "❌ 上线失败",
	blocked: "⛔ 已拦截",
	rejected: "⚪ 已驳回",
};

const CHECK_ICON: Record<CheckItem["level"], string> = { ok: "✅", warn: "⚠️", block: "⛔" };

/**
 * 状态对应的标签键
 *
 * @param status 上线状态
 * @returns 标签键
 */
export function labelKeyOf(status: ReleaseStatus): LabelKey {
	switch (status) {
		case "pending_confirm":
		case "pending_approval":
		case "done":
		case "failed":
		case "blocked":
		case "rejected":
			return status;
		default:
			return "in_progress";
	}
}

/**
 * 签名并编码状态
 *
 * @param state 面板状态
 * @param key 签名密钥
 * @returns `<base64url JSON>.<base64url HMAC>`
 */
export function encodeState(state: PanelState, key: string): string {
	const payload = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
	return `${payload}.${sign(payload, key)}`;
}

/**
 * 校验并解码状态
 *
 * @param token encodeState 的输出
 * @param key 签名密钥
 * @returns 校验通过的状态;签名不符或结构异常时返回 undefined
 */
export function decodeState(token: string, key: string): PanelState | undefined {
	const [payload, signature] = token.split(".");
	if (!payload || !signature) return undefined;
	const expected = Buffer.from(sign(payload, key));
	const actual = Buffer.from(signature);
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
	try {
		const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
		if (typeof value !== "object" || value === null) return undefined;
		const state = value as PanelState;
		// 签名已经保证内容出自本服务,这里只防御旧版本或损坏的结构
		if (state.v !== 1 || typeof state.status !== "string" || !Array.isArray(state.jobs?.selected)) return undefined;
		return state;
	} catch {
		return undefined;
	}
}

function sign(payload: string, key: string): string {
	return createHmac("sha256", key).update(payload).digest("base64url");
}

/**
 * 从 MR 描述中拆出面板
 *
 * @param description MR 描述
 * @returns panel 为面板块(含首尾标记),rest 为作者内容;没有完整面板时 panel 为 undefined
 */
export function extractPanel(description: string): { panel: string | undefined; rest: string } {
	const start = description.indexOf(PANEL_START);
	const end = description.indexOf(PANEL_END);
	if (start === -1 || end === -1 || end < start) return { panel: undefined, rest: description };
	const panelEnd = end + PANEL_END.length;
	const before = description.slice(0, start);
	let after = description.slice(panelEnd);
	// 渲染时面板和作者内容之间固定隔一个空行,拆出时一并去掉,保证往返不改动作者内容
	if (after.startsWith("\n\n")) after = after.slice(2);
	else if (after.startsWith("\n")) after = after.slice(1);
	return { panel: description.slice(start, panelEnd), rest: before + after };
}

/**
 * 用新面板替换描述里的面板(没有则插到最前面)
 *
 * @param description 当前 MR 描述
 * @param panel 新面板块
 * @returns 新描述
 */
export function replacePanel(description: string, panel: string): string {
	const { rest } = extractPanel(description);
	return rest === "" ? panel : `${panel}\n\n${rest}`;
}

/**
 * 读取描述中的有效状态
 *
 * @param description MR 描述
 * @param key 签名密钥
 * @returns 签名校验通过的状态
 */
export function readState(description: string, key: string): PanelState | undefined {
	const { panel } = extractPanel(description);
	if (!panel) return undefined;
	const start = panel.indexOf(STATE_PREFIX);
	if (start === -1) return undefined;
	const end = panel.indexOf(STATE_SUFFIX, start + STATE_PREFIX.length);
	if (end === -1) return undefined;
	return decodeState(panel.slice(start + STATE_PREFIX.length, end), key);
}

/**
 * 解析面板上的勾选框
 *
 * 每个勾选框行尾带 `<!-- ra:... -->` 键,只认这个键,不依赖可见文字,
 * 组员改了说明文字也不影响识别。
 *
 * @param description MR 描述
 * @returns 勾选值;没有面板时返回 undefined
 */
export function parseTicks(description: string): PanelTicks | undefined {
	const { panel } = extractPanel(description);
	if (!panel) return undefined;
	const ticks: PanelTicks = {
		jobs: new Map(),
		jobOrder: [],
		jobOrderExplicit: panel.includes(JOBS_ORDERED_MARKER),
		mergeOnly: undefined,
		deps: new Map(),
		confirm: undefined,
		approve: undefined,
		reject: undefined,
		recheck: undefined,
		retryDeploy: undefined,
		resolveFailed: undefined,
	};
	const pattern =
		/^\s*[-*] \[([ xX])\] .*<!-- ra:(confirm|approve|reject|recheck|retry-deploy|resolve-failed|merge-only|job:([^\s]+)|dep:([^\s#]+#\d+)) -->\s*$/;
	for (const line of panel.split("\n")) {
		const match = pattern.exec(line);
		if (!match) continue;
		const checked = match[1] !== " ";
		const key = match[2];
		if (match[3]) {
			const name = match[3];
			if (!ticks.jobs.has(name)) ticks.jobOrder.push(name);
			ticks.jobs.set(name, checked);
		} else if (match[4]) {
			ticks.deps.set(match[4], checked);
		} else if (key === "merge-only") ticks.mergeOnly = checked;
		else if (key === "confirm") ticks.confirm = checked;
		else if (key === "approve") ticks.approve = checked;
		else if (key === "reject") ticks.reject = checked;
		else if (key === "recheck") ticks.recheck = checked;
		else if (key === "retry-deploy") ticks.retryDeploy = checked;
		else if (key === "resolve-failed") ticks.resolveFailed = checked;
	}
	return ticks;
}

/**
 * 设置面板上某个勾选框的值
 *
 * 钉钉卡片点击时用它在当前描述上模拟一次勾选,再交给与 Webhook 相同的状态流转,保证鉴权规则一致。
 *
 * @param description MR 描述
 * @param key 勾选框键,如 `confirm`、`approve`、`reject`
 * @param checked 目标值
 * @returns 新描述;面板里没有这一项时原样返回
 */
export function setTick(description: string, key: string, checked: boolean): string {
	return description
		.split("\n")
		.map((line) => (line.includes(`<!-- ra:${key} -->`) ? line.replace(/\[[ xX]\]/, checked ? "[x]" : "[ ]") : line))
		.join("\n");
}

/**
 * 渲染面板
 *
 * 勾选框的勾选状态完全由 state 决定:非法勾选重绘后自然复位。
 *
 * @param state 面板状态
 * @param context 提单人、是否开放执行与可选值班台链接
 * @param key 签名密钥
 * @returns 面板块
 */
export function renderPanel(state: PanelState, context: RenderContext, key: string): string {
	const lines: string[] = [PANEL_START];
	const status =
		state.status === "deferred" && (state.wait || (state.waitDeps && state.waitDeps.length > 0))
			? "⏳ 等待条件"
			: STATUS_TEXT[state.status];
	const statusLink = context.statusUrl ? ` · [查看值班台](${context.statusUrl})` : "";
	lines.push(`> **上线状态:${status}** · 提单人:${context.authorName}${statusLink}`);
	if (state.result) lines.push(`> ${oneLine(state.result)}`);
	if (state.status === "deferred" && state.recovery) lines.push(`> 恢复条件:${oneLine(state.recovery)}`);
	// 结果行很快会被后续进度覆盖,滚动发布卡 Pending 自动处理记录单独常驻
	for (const item of state.rollout?.deleted ?? []) {
		lines.push(`> 🔁 ${shortTime(item.at)} 新 Pod ${item.pending} 一直 Pending,已自动删除旧 Pod ${item.pod}`);
	}
	if (state.rollout?.strategy) {
		const { deployment, strategy } = state.rollout;
		const orig = `${strategy.original.maxSurge}/${strategy.original.maxUnavailable}`;
		const temp = `${strategy.temporary.maxSurge}/${strategy.temporary.maxUnavailable}`;
		if (strategy.restoredAt && strategy.restoreSkippedReason) {
			lines.push(
				`> ⚠️ ${shortTime(strategy.appliedAt)} 曾临时调整 ${deployment} 滚动策略为 ${temp},恢复时检测到现网策略已变更(${oneLine(strategy.restoreSkippedReason)}),已保留现网未覆盖`,
			);
		} else if (strategy.restoredAt) {
			lines.push(
				`> 🔁 ${shortTime(strategy.appliedAt)} 新 Pod ${strategy.pending} 一直 Pending,已临时调整 ${deployment} 滚动策略为 maxSurge=${strategy.temporary.maxSurge}/maxUnavailable=${strategy.temporary.maxUnavailable},并于 ${shortTime(strategy.restoredAt)} 恢复为 ${orig}`,
			);
		} else {
			lines.push(
				`> 🔁 ${shortTime(strategy.appliedAt)} 新 Pod ${strategy.pending} 一直 Pending,已临时调整 ${deployment} 滚动策略为 maxSurge=${strategy.temporary.maxSurge}/maxUnavailable=${strategy.temporary.maxUnavailable}(原 ${orig},待恢复)`,
			);
		}
	}
	if (state.batch && state.batch.members.length > 1) {
		const order =
			state.batch.jobs && state.batch.jobs.length > 0
				? ` · 发布顺序:${state.batch.jobs.join(" → ")}`
				: state.batch.jobs && state.mergeOnly
					? " · 仅合并不部署"
					: "";
		lines.push(`> 同批上线:${state.batch.members.map((iid) => `!${iid}`).join("、")}${order}`);
	}
	lines.push("");
	if (state.analysis.summary) lines.push(state.analysis.summary, "");

	const selectedJobs = state.jobs.selected.filter((job) => state.jobs.all.includes(job));
	const mergeOnly = Boolean(state.mergeOnly) && selectedJobs.length === 0;
	const orderText = mergeOnly
		? " · 仅合并不部署"
		: selectedJobs.length > 1
			? ` · 发布顺序:${selectedJobs.join(" → ")}`
			: "";
	lines.push(`**发布的 job**(按行序依次发布,批准前作者或白名单成员可增减或调整行序)${orderText} ${JOBS_ORDERED_MARKER}`);
	if (state.jobs.all.length === 0) lines.push("- 未获取到可上线的 job,请联系审批人");
	// 先按实际点击顺序渲染已选 job,再按原列表渲染未选 job,让面板行序与真实执行顺序一致
	const orderedJobs = [...selectedJobs, ...state.jobs.all.filter((job) => !selectedJobs.includes(job))];
	for (const job of orderedJobs) {
		const mark = selectedJobs.includes(job) ? "x" : " ";
		const reason = state.analysis.reasons[job];
		lines.push(`- [${mark}] \`${job}\`${reason ? `:${oneLine(reason)}` : ""} <!-- ra:job:${job} -->`);
	}
	// 仅合并不部署与具体服务 job 互斥,放列表末尾避免影响 job 行序;纯 SQL/文档/脚本改动可显式勾选
	lines.push(
		`- [${mergeOnly ? "x" : " "}] \`仅合并不部署\`:仅合并到目标分支,不触发服务发布 job 与线上观察 <!-- ra:merge-only -->`,
	);

	if (state.dependsOn && state.dependsOn.length > 0) {
		lines.push("", "**前置依赖**(批准前作者、白名单成员或审批人可取消勾选移除;新增或调整请通过评论/钉钉 @上线助手)");
		for (const dep of state.dependsOn) {
			const label = depMilestoneLabel(dep.until);
			const reason = dep.reason ? `:${oneLine(dep.reason)}` : "";
			lines.push(`- [x] \`${formatDepShort(dep)}\`(${label})${reason} <!-- ra:dep:${depKey(dep.project, dep.iid)} -->`);
		}
	}

	if (state.analysis.checks.length > 0) {
		lines.push("", "**上线前检查**");
		for (const check of state.analysis.checks) lines.push(`- ${CHECK_ICON[check.level]} ${oneLine(check.text)}`);
	}
	if (state.analysis.risks.length > 0) {
		lines.push("", "**风险**");
		for (const risk of state.analysis.risks) lines.push(`- ${oneLine(risk)}`);
	}
	if (state.analysis.postActions.length > 0) {
		lines.push("", "**发布后动作**");
		for (const action of state.analysis.postActions) lines.push(`- ${oneLine(action)}`);
	}

	lines.push("");
	if (context.executeEnabled) {
		lines.push(`- [${state.confirmed ? "x" : " "}] ✅ 确认上线(MR 作者或白名单成员) <!-- ra:confirm -->`);
		lines.push(`- [${state.approved ? "x" : " "}] 🟢 批准上线(审批人,待确认时可直接批准) <!-- ra:approve -->`);
		lines.push(`- [${state.status === "rejected" ? "x" : " "}] ⛔ 驳回(审批人,理由写在评论里) <!-- ra:reject -->`);
		// 重新检查是一次性动作,勾选后服务重绘时总是复位为未勾选
		if (RECHECK_STATUSES.has(state.status) && !state.mergeCommitSha) {
			const recheckHint =
				state.status === "blocked" ? "MR 作者、白名单成员或审批人,按当前提交重新分析" : "审批人,按当前提交重新分析";
			lines.push(`- [ ] 🔁 重新检查(${recheckHint}) <!-- ra:recheck -->`);
		}
		// 已合并但上线失败的单据提供一次性恢复与人工收口动作,重绘后自动复位为未勾选
		if (state.status === "failed" && state.mergeCommitSha && state.approved) {
			if (!state.mergeOnly) {
				lines.push("- [ ] 🔁 重试上线(MR 作者、白名单成员或审批人,沿原已批准 job 重试部署) <!-- ra:retry-deploy -->");
			}
			lines.push("- [ ] ✅ 标记已人工处理(审批人,收口失败状态并移出值班台待处理) <!-- ra:resolve-failed -->");
		}
	} else {
		lines.push("> 当前为只读试运行:面板只提供分析,请按原流程找审批人上线。");
	}
	lines.push(`${STATE_PREFIX}${encodeState(state, key)}${STATE_SUFFIX}`);
	lines.push(PANEL_END);
	return lines.join("\n");
}

/**
 * 去掉换行,避免多行文本打断 Markdown 列表或勾选框行
 */
function oneLine(text: string): string {
	return text.replace(/\s*\n\s*/g, " ").trim();
}

/**
 * 北京时间的短格式时间
 *
 * @param at ISO 时间
 * @returns 如 `12-11 10:02`
 */
export function shortTime(at: string): string {
	const parts = new Intl.DateTimeFormat("zh-CN", {
		timeZone: "Asia/Shanghai",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	}).formatToParts(new Date(at));
	const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
	return `${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
}
