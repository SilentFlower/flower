/**
 * 面板勾选事件的状态流转(纯函数)
 *
 * 授权只看 Webhook 事件里的真实操作者;勾选差异以"本服务上次写入的状态"为基准计算,
 * 而不是以事件前的描述为基准,这样组员手改勾选或状态标记都无法绕过校验。
 * 任何非法勾选都整体拒绝:返回原状态并附原因,重绘面板后勾选自然复位。
 */

import {
	type DepSpec,
	depKey,
	type PanelState,
	type PanelTicks,
	parseTicks,
	RECHECK_STATUSES,
	shortTime,
} from "./panel.js";

/** 通知键(用于去重) */
export type NotifyKey = "confirm" | "approval" | "rejected" | "done" | "failed" | "blocked" | "deferred";

/** 一次 MR 事件中与面板相关的信息 */
export interface PanelEvent {
	/** X-Gitlab-Event-UUID */
	uuid: string;
	actorId: number;
	authorId: number;
	/** 本次事件推了新提交 */
	newCommits: boolean;
	/** 本次事件改了描述时的新描述;未改描述为 undefined */
	changedDescription: string | undefined;
	/** 当前描述里的状态标记是否仍是本服务写入的那份 */
	stateIntact: boolean;
	headSha: string;
	/** ISO 时间 */
	now: string;
}

/** 状态流转所需的配置 */
export interface DecideContext {
	approvers: number[];
	/** 除作者外可以调整 job 和确认的白名单 */
	confirmers: number[];
	executeEnabled: boolean;
}

/** 状态流转结果 */
export type Decision =
	| { kind: "ignore" }
	| {
			kind: "analyze";
			result: string;
			/** 同一提交强制重新分析(用于已拦截时作者/白名单重查,不覆盖同提交已驳回状态) */
			force?: boolean;
			/** 审批人要求重新检查:同一提交的已驳回单子也要用新分析覆盖 */
			recheck?: boolean;
	  }
	| { kind: "retryDeploy"; actorLabel: string }
	| { kind: "resolveFailed"; actorLabel: string }
	| { kind: "update"; state: PanelState; notify?: NotifyKey; enqueueRelease?: boolean };

/** 合并前的状态:这些状态下推新提交需要重新分析 */
const PRE_MERGE: ReadonlySet<PanelState["status"]> = new Set([
	"pending_confirm",
	"pending_approval",
	"queued",
	"blocked",
	"rejected",
	"deferred",
]);

/**
 * 根据事件计算新状态
 *
 * @param state 本服务上次写入的状态;没有时需要先分析
 * @param event 事件
 * @param context 审批人与执行开关
 * @returns 流转结果
 */
export function decide(state: PanelState | undefined, event: PanelEvent, context: DecideContext): Decision {
	if (!state) return { kind: "analyze", result: "" };

	if (event.newCommits) {
		if (PRE_MERGE.has(state.status) && !state.mergeCommitSha) {
			return { kind: "analyze", result: resultLine(event.now, "🔄", "检测到新提交,正在重新分析") };
		}
		return { kind: "ignore" };
	}

	if (event.changedDescription === undefined) return { kind: "ignore" };
	const ticks = parseTicks(event.changedDescription);
	if (!ticks) return restore(state, event, "面板被删除,已按当前状态恢复");

	const nextSelected = resolveSelectedJobs(state.jobs, ticks);
	const jobChanged =
		nextSelected.length !== state.jobs.selected.length ||
		nextSelected.some((job, index) => job !== state.jobs.selected[index]);
	const prevMergeOnly = Boolean(state.mergeOnly);
	const tickMergeOnly = ticks.mergeOnly ?? prevMergeOnly;
	const mergeOnlyChanged = tickMergeOnly !== prevMergeOnly;
	const planChanged = jobChanged || mergeOnlyChanged;
	const prevDeps = state.dependsOn ?? [];
	const nextDeps = resolveSelectedDeps(prevDeps, ticks);
	const depChanged = nextDeps.length !== prevDeps.length;
	const actions = changedActions(state, ticks);
	if (!planChanged && !depChanged && actions.length === 0) {
		return event.stateIntact ? { kind: "ignore" } : restore(state, event, "状态标记被改动,已恢复");
	}
	if (!context.executeEnabled) return reject(state, event, "只读试运行期间面板不接受勾选");
	if (actions.length > 1) return reject(state, event, "一次只能勾选一项操作");

	const isAuthor = event.actorId === event.authorId;
	const isApprover = context.approvers.includes(event.actorId);
	// 调整 job 和确认:作者,或配置白名单里的人(可替作者操作);批准仍只有审批人能做
	const canPrepare = isAuthor || context.confirmers.includes(event.actorId);
	const who = isAuthor ? "作者" : "白名单成员";
	const wasPendingApproval = state.status === "pending_approval";
	let next: PanelState = { ...state, jobs: { ...state.jobs }, sequence: state.sequence + 1 };

	if (planChanged) {
		if (!canPrepare) return reject(state, event, "只有 MR 作者或白名单成员可以调整 job");
		if (next.status !== "pending_confirm" && next.status !== "pending_approval") {
			return reject(state, event, "当前状态下 job 选择已锁定");
		}
		const addedJobs = nextSelected.filter((job) => !state.jobs.selected.includes(job));
		let changeLabel: string;
		// 仅合并不部署与具体发布 job 互斥:单向切换自动取消另一侧,同次同时新增两边则拒绝
		if (!prevMergeOnly && tickMergeOnly && addedJobs.length > 0) {
			return reject(state, event, "不能同时选择发布 job 和「仅合并不部署」");
		}
		if (!prevMergeOnly && tickMergeOnly) {
			next.jobs.selected = [];
			next.mergeOnly = true;
			changeLabel = "切换为仅合并不部署";
		} else if (prevMergeOnly && addedJobs.length > 0) {
			next.jobs.selected = nextSelected;
			next.mergeOnly = undefined;
			changeLabel = "调整了 job";
		} else if (prevMergeOnly && !tickMergeOnly) {
			next.jobs.selected = nextSelected;
			next.mergeOnly = undefined;
			changeLabel = nextSelected.length > 0 ? "调整了 job" : "取消了仅合并不部署";
		} else {
			const onlyReordered =
				nextSelected.length === state.jobs.selected.length &&
				nextSelected.every((job) => state.jobs.selected.includes(job));
			next.jobs.selected = nextSelected;
			next.mergeOnly = undefined;
			changeLabel = onlyReordered ? "调整了 job 顺序" : "调整了 job";
		}
		next.result = resultLine(event.now, "✏️", `${who}${changeLabel}`);
		if (wasPendingApproval) {
			// 审批人看到的必须是最终选择与顺序,确认后再改 job 或顺序都要退回待确认并清掉旧审批通知键
			next = {
				...next,
				status: "pending_confirm",
				confirmed: undefined,
				notified: next.notified.filter((key) => key !== "approval"),
			};
			next.result = resultLine(event.now, "✏️", `${who}${changeLabel},请重新确认`);
		}
	}

	if (depChanged) {
		if (!canPrepare && !isApprover) return reject(state, event, "只有 MR 作者、白名单成员或审批人可以调整前置依赖");
		if (next.status !== "pending_confirm" && next.status !== "pending_approval") {
			return reject(state, event, "当前状态下前置依赖已锁定");
		}
		next.dependsOn = nextDeps.length > 0 ? nextDeps : undefined;
		const depActor = isAuthor ? "作者" : isApprover ? "审批人" : "白名单成员";
		if (wasPendingApproval) {
			// 确认后改动前置依赖(含与 job 同次编辑)须退回待确认并清掉旧审批通知键,确保重新确认后重发审批提醒
			next = {
				...next,
				status: "pending_confirm",
				confirmed: undefined,
				notified: next.notified.filter((key) => key !== "approval"),
			};
			next.result = resultLine(event.now, "✏️", `${depActor}移除了前置依赖,请重新确认`);
		} else {
			next.result = resultLine(event.now, "✏️", `${depActor}移除了前置依赖`);
		}
	}

	const action = actions[0];
	if (!action) return { kind: "update", state: next };

	const hasReleaseTarget = next.jobs.selected.length > 0 || Boolean(next.mergeOnly);
	switch (action.key) {
		case "confirm":
			if (!canPrepare) return reject(state, event, "只有 MR 作者或白名单成员可以确认上线");
			if (action.checked) {
				if (next.status === "blocked") return reject(state, event, "上线前检查未通过,不能确认");
				if (next.status !== "pending_confirm") return reject(state, event, "当前状态不能确认");
				if (!hasReleaseTarget) return reject(state, event, "至少选择一个 job,或勾选「仅合并不部署」");
				next = {
					...next,
					status: "pending_approval",
					confirmed: { userId: event.actorId, at: event.now, sha: event.headSha },
					result: resultLine(event.now, "✅", `${who}已确认,等待审批`),
				};
				// 审批人自己确认时不必再在群里 @ 审批人
				return isApprover ? { kind: "update", state: next } : { kind: "update", state: next, notify: "approval" };
			}
			if (next.status !== "pending_approval") return reject(state, event, "当前状态不能撤回确认");
			next = { ...next, status: "pending_confirm", confirmed: undefined };
			next.result = resultLine(event.now, "↩️", `${who}撤回了确认`);
			return { kind: "update", state: next };

		case "approve":
			if (!isApprover) return reject(state, event, "只有审批人可以批准");
			if (action.checked) {
				// 审批人对上线负责:待确认时可以直接批准,同时记下确认和批准,作者不必再确认
				const direct = next.status === "pending_confirm";
				if (direct) {
					if (!hasReleaseTarget) return reject(state, event, "至少选择一个 job,或勾选「仅合并不部署」");
					// 面板上的分析和 job 推荐对应 analyzedSha;之后又有提交时要等重新分析,避免批准看不到的改动
					if (next.analyzedSha !== event.headSha) return reject(state, event, "分析后有新提交,等重新分析完成后再批准");
				} else if (next.status !== "pending_approval" || !next.confirmed) {
					return reject(state, event, "当前状态不能批准");
				} else if (!hasReleaseTarget) {
					return reject(state, event, "至少选择一个 job,或勾选「仅合并不部署」");
				}
				const confirmed = direct ? { userId: event.actorId, at: event.now, sha: event.headSha } : next.confirmed;
				if (!confirmed || confirmed.sha !== event.headSha) {
					next = { ...next, status: "pending_confirm", confirmed: undefined };
					next.result = resultLine(event.now, "⚠️", "确认后有新提交,请作者重新确认");
					return { kind: "update", state: next };
				}
				next = {
					...next,
					status: "queued",
					confirmed,
					approved: { userId: event.actorId, at: event.now, sha: event.headSha, eventUuid: event.uuid },
					result: resultLine(event.now, "🟢", direct ? "审批人直接批准,排队上线" : "已批准,排队上线"),
				};
				return { kind: "update", state: next, enqueueRelease: true };
			}
			if (next.status !== "queued") return reject(state, event, "已开始执行,不能撤回批准");
			next = { ...next, status: "pending_approval", approved: undefined };
			next.result = resultLine(event.now, "↩️", "审批人撤回了批准");
			return { kind: "update", state: next };

		case "reject":
			if (!isApprover) return reject(state, event, "只有审批人可以驳回");
			if (action.checked) {
				if (!PRE_MERGE.has(next.status) || next.mergeCommitSha || next.status === "rejected") {
					return reject(state, event, "已合并或已驳回,不能驳回");
				}
				next = { ...next, status: "rejected", approved: undefined };
				next.result = resultLine(event.now, "⛔", "审批人驳回,理由见 MR 评论");
				return { kind: "update", state: next, notify: "rejected" };
			}
			if (next.status !== "rejected") return reject(state, event, "当前不是驳回状态");
			next = { ...next, status: "pending_confirm", confirmed: undefined };
			next.result = resultLine(event.now, "↩️", "审批人撤销了驳回,请作者重新确认");
			return { kind: "update", state: next };

		case "recheck":
			// 面板上的「重新检查」总是渲染为未勾选,有变化只可能是勾上
			if (!RECHECK_STATUSES.has(state.status) || state.mergeCommitSha) {
				return reject(state, event, "当前状态不能重新检查");
			}
			// 已驳回属于审批人人工决定,同提交原地重审只限审批人;已拦截允许作者/白名单/审批人触发完整重新分析
			if (state.status === "rejected") {
				if (!isApprover) return reject(state, event, "已驳回状态只有审批人可以重新检查");
				return {
					kind: "analyze",
					result: resultLine(event.now, "🔁", "审批人要求重新检查,正在按当前提交重新分析"),
					recheck: true,
				};
			}
			if (!isApprover && !canPrepare) {
				return reject(state, event, "只有 MR 作者、白名单成员或审批人可以重新检查");
			}
			if (isApprover) {
				return {
					kind: "analyze",
					result: resultLine(event.now, "🔁", "审批人要求重新检查,正在按当前提交重新分析"),
					recheck: true,
				};
			}
			// 非审批人仅传 force 而不传 recheck:防止分析排队期间审批人已驳回时被覆盖
			return {
				kind: "analyze",
				result: resultLine(event.now, "🔁", `${who}要求重新检查,正在按当前提交重新分析`),
				force: true,
			};

		case "retryDeploy":
			// 已合并失败单复用原已批准 job 重试部署:审批人、作者、白名单均可触发,严禁同次改选 job
			if (state.status !== "failed" || !state.mergeCommitSha || !state.approved || state.mergeOnly) {
				return reject(state, event, "当前状态不能重试上线");
			}
			if (!isApprover && !canPrepare) {
				return reject(state, event, "只有 MR 作者、白名单成员或审批人可以重试上线");
			}
			return {
				kind: "retryDeploy",
				actorLabel: isApprover ? "审批人" : who,
			};

		case "resolveFailed":
			// 标记已人工处理会把失败单收口为已上线并移出值班台待处理,仅限审批人操作
			if (state.status !== "failed" || !state.mergeCommitSha) {
				return reject(state, event, "当前状态不能标记已人工处理");
			}
			if (!isApprover) {
				return reject(state, event, "只有审批人可以标记已人工处理");
			}
			return {
				kind: "resolveFailed",
				actorLabel: "审批人",
			};
	}
}

/**
 * 生成结果行
 *
 * @param now ISO 时间
 * @param icon 图标
 * @param text 说明
 * @returns 如 `✅ 12-11 10:02 · 作者已确认,等待审批`
 */
export function resultLine(now: string, icon: string, text: string): string {
	return `${icon} ${shortTime(now)} · ${text}`;
}

/**
 * 按面板勾选与行序计算新的已选 job 列表(保留执行顺序)
 *
 * 带 `jobOrderExplicit` 的新版面板直接以勾选框从上到下的行序为准,既保留原推荐顺序又支持作者手动调序;
 * 旧版字典序面板不含该标记,仅保留已有 `selected` 顺序并将新勾选项追加到末尾,避免无关勾选误触发调序校验。
 *
 * @param jobs 当前状态里的可选与已选 job
 * @param ticks 面板解析结果
 * @returns 新的已选 job 列表(按执行顺序)
 */
function resolveSelectedJobs(jobs: PanelState["jobs"], ticks: PanelTicks): string[] {
	const allowed = new Set(jobs.all);
	const isChecked = (job: string) => ticks.jobs.get(job) ?? jobs.selected.includes(job);
	if (ticks.jobOrderExplicit) {
		const ordered = ticks.jobOrder.filter((job) => allowed.has(job) && isChecked(job));
		for (const job of jobs.selected) {
			if (allowed.has(job) && isChecked(job) && !ordered.includes(job)) ordered.push(job);
		}
		for (const job of jobs.all) {
			if (isChecked(job) && !ordered.includes(job)) ordered.push(job);
		}
		return ordered;
	}
	const preserved = jobs.selected.filter((job) => allowed.has(job) && isChecked(job));
	for (const job of jobs.all) {
		if (isChecked(job) && !preserved.includes(job)) preserved.push(job);
	}
	return preserved;
}

/**
 * 按面板勾选状态过滤已声明的前置依赖
 *
 * 只认状态中已有依赖的勾选值,组员在面板中手写未登记的 `ra:dep:` 行会被直接忽略;
 * 若旧面板缺失某条依赖的勾选框(undefined),默认保留以免误删。
 *
 * @param deps 当前状态中已声明的前置依赖
 * @param ticks 面板勾选解析结果
 * @returns 保留后的前置依赖列表
 */
function resolveSelectedDeps(deps: DepSpec[], ticks: PanelTicks): DepSpec[] {
	return deps.filter((dep) => ticks.deps.get(depKey(dep.project, dep.iid)) ?? true);
}

type ActionKey = "confirm" | "approve" | "reject" | "recheck" | "retryDeploy" | "resolveFailed";

function changedActions(state: PanelState, ticks: PanelTicks): Array<{ key: ActionKey; checked: boolean }> {
	const expected: Record<ActionKey, boolean> = {
		confirm: !!state.confirmed,
		approve: !!state.approved,
		reject: state.status === "rejected",
		recheck: false,
		retryDeploy: false,
		resolveFailed: false,
	};
	const changes: Array<{ key: ActionKey; checked: boolean }> = [];
	for (const key of ["confirm", "approve", "reject", "recheck", "retryDeploy", "resolveFailed"] as const) {
		const value = ticks[key];
		if (value !== undefined && value !== expected[key]) changes.push({ key, checked: value });
	}
	return changes;
}

function reject(state: PanelState, event: PanelEvent, reason: string): Decision {
	return {
		kind: "update",
		state: { ...state, sequence: state.sequence + 1, result: resultLine(event.now, "❌", reason) },
	};
}

function restore(state: PanelState, event: PanelEvent, reason: string): Decision {
	return {
		kind: "update",
		state: { ...state, sequence: state.sequence + 1, result: resultLine(event.now, "🛠️", reason) },
	};
}
