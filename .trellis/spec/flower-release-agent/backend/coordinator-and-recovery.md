# 主协调持久会话、对话纠偏与失败恢复闭环

## Scenario: 主协调持久会话、只读子代理与双入口分级对话纠偏

### 1. Scope / Trigger

- Trigger:单张 MR 跨阶段（`analyze` / `pre-merge` / `pre-deploy` / `observe` / `retro` / `chat`）复用同一持久主会话、按需派发只读子代理隔离重度调研、并支持通过 GitLab MR 评论（`Note Hook`）与钉钉群 `@上线助手`（Stream 机器人消息）分级对话纠偏。

### 2. Signatures

```typescript
// src/agent/session.ts
export interface ReleaseRuntime {
	run: StageRunner;
	steer(sessionId: string, input: string): Promise<boolean>;
	isActive(sessionId: string): boolean;
	shutdown(graceMs?: number): Promise<void>;
}
export function createReleaseRuntime(options: ...): ReleaseRuntime;

// src/panel.ts
PanelState.sessionId?: string;
PanelState.playedPipelines?: Record<string, number>;

// src/checks.ts
prepareRepo(sandbox: Sandbox, ref: RepoRef, mrIid?: number | number[]): Promise<void>;
listUniqueCommits(sandbox: Sandbox, ref: RepoRef, sha: string): Promise<string[]>;
isUnmergedAncestor(sandbox: Sandbox, ref: RepoRef, ancestorSha: string, descendantSha: string): Promise<boolean>;

// src/session-store.ts
recordRequest(sessionId: string, requestId: string, requestMeta: RequestMeta, batch?: number[] | { batchId?: string; batchIids?: number[] }): void;
findBatchSession(project: string, batchId: string, batchIids: number[]): Promise<SessionFile | undefined>;
readSubagent(parentSessionId: string, childId: string): Promise<SubagentSessionFile | undefined>;
stat(sessionId: string): Promise<number | undefined>;

// src/dingtalk-app.ts
export const BOT_MESSAGE_TOPIC = "/v1.0/im/bot/messages/get";
export interface BotMessage { messageId; senderStaffId; senderNick; conversationId; conversationType; text; robotCode?; }

// src/events.ts
parseNoteEvent(payload: unknown): NoteEvent | undefined;
extractCommandMention(body: string, botUsername?: string): string | undefined;
parseMrReference(text: string): MrReference | undefined;

// src/orchestrator.ts
reconcileBatchMembers(members: BatchMember[], jobs: string[]): BatchReconcileResult;
onNoteEvent(payload: unknown, uuid: string): Promise<void>;
onBotMessage(message: BotMessage): Promise<void>;
shutdown(graceMs?: number): Promise<void>;
```

### 3. Contracts

- **常驻单例与子代理边界**：
  - 进程内单一 `createAgentRuntime`（`sessionCache: { maxIdleSessions: 64, idleTtlMs: 30min }`），主会话与子代理统一开启 `compaction: { auto: true, threshold: 0.5 }`，同一 `sessionId` 在运行时入口按序串行；
  - 主会话沙箱仅保留只读 `bash` 与 `read`（彻底移除 `write` / `edit`）；
  - 主会话开放 3 个只读子代理角色（`code_inspector`、`ops_inspector`、`log_analyst`），沿用主模型（不新增子模型配置），仅开放 `foreground` / `async` 模式且 `fork: false`；子会话按角色授最小权限（`code_inspector` 仅 `bash`/`read`，`ops_inspector`/`log_analyst` 额外开放 `release_ack_get`），**严禁授予任何状态写工具**且不能再派子代理；
  - 子会话快照落盘在 `<sessionsDir>/subagents/<childId>.json`，`readSubagent(parentId, childId)` 强校验 `meta.parent.sessionId === parentId`；`prune()` 同步清理超 30 天的子会话文件。
- **跨阶段持久会话、多 MR 独立合批会话与可靠性**：
  - 首次 `analyze` 创建 `<hash>-<iid>-release-<ts>-<rand>` 写入 `PanelState.sessionId`，后续单 MR 阶段与人类对话续跑同一会话；
  - 多 MR 合批合并收敛规则：`runBatch` 先对全部 `merging` 成员执行 `recoverMerge`，再执行合并前双向依赖预检与按批准顺序逐个合并；最终已合并成员为 0 时直接退出，为 1 时继续沿用该 MR 自身 `release` 会话（不建 `batch` 会话），**仅当 ≥2 个已合并成员时**复用常驻运行时创建独立 `batch` 会话（`<hash>-<iids[0]>-batch-<ts>-<rand>`）贯通 `pre-deploy` → `observe` → 批次 `retro`，重启后按完整 `(project, batchId, batchIids)` 三元组在 `FileSessionStore.findBatchSession` 精确找回（磁盘缺失时干净新建）；
  - **合并前双向依赖预检与未合入祖先强守卫**：在首个 `stepMerge` 前扫描本仓全部 `opened` 未合并 MR（按 `approved.sha ?? mr.sha`），预检拉取列表或 `isUnmergedAncestor` 异常时 **fail-closed 自动推迟 2 分钟重检**（绝不吞错放行）；若某 queued MR 严格包含其它未合入祖先 MR（`isUnmergedAncestor`），保留批准顺序不重排，按祖先状态分流——祖先仍在途（`queued`/`merging`/`deploying`/`observing`/`deferred`）则 `defer` 退出本批，祖先已停等待人工处理（`blocked`/`rejected`/`failed`/`pending_*`/未分析）则直接 `block`（防止无限推迟刷屏或偷带未放行提交进 `prod`）；仅共享未合入提交（互不为祖先）或重叠改动路径仅作为 `pre-merge` 复查提示，不硬拦截；
  - **逐 job 跨流水线对账与冲突暂停**：`PanelState` 保留 `played` 并新增可选 `playedPipelines?: Record<string, number>`（旧版无该字段的多 job 状态仅将标量 `pipelineId` 归属最后已点 job，平滑升级不误杀）；部署前与 `guardedPlay` 内均对全部合并成员执行 `reconcileBatchMembers` + GitLab `childJobs` 实查核验，按各 job 自身记录的流水线检查 verify 避免新流水线导致重复点 job；局部写中断无冲突时补齐落后成员（终态补齐不重复发通知/不重复观察，`done` 终态顺带幂等补打关联工单标签），若出现不同非空 `batchId`、同 job 不同 `jobId`/不同 `pipelineId`、`done`/`failed` 冲突、`deferred`/`deploying` 状态分裂或 GitLab 核验不匹配，立即暂停/标失败并通知审批人；`runProject` 遇到同批部分 `deferred` 与非 `deferred` 分裂时直接交给 `runBatch` 收敛，杜绝 0ms 定时器空转；
  - **对话与值班台隔离**：MR 人类对话始终留在各自 `release` 会话中，仅在所属多 MR 合批时注入只读合批进度摘要，绝不把单 MR 私有对话灌入 `batch` 会话；值班台对 `stage === "batch"` 会话按 `(projectPath, batchId, mrIid)` 完整三元组关联到全部成员供「追查原因」跳转，普通单 MR 会话严格按 `(projectPath, mrIid)` 隔离；
  - 分析线按仓库路径隔离（`analysisLanes`），A 仓不阻塞 B 仓；阶段无副作用遇瞬态模型/网络异常自动重试 1 次（已发生任何写/外呼副作用绝不重试）；`SIGINT`/`SIGTERM` 停新入口后调用 `orchestrator.shutdown(25_000)` 等待在途会话收尾落盘。
- **双入口分级对话纠偏**：
  - 身份仅信任 GitLab Webhook `user.id` 与钉钉 Stream `senderStaffId`（经 `config.members` 映射）；钉钉群消息先立刻回执 200 OK 再异步处理，群聊只放行 `config.dingtalkApp.openConversationId`；
  - GitLab 仅响应非系统 MR 评论且显式包含 `/ra`、`/release-agent`、`@上线助手`、`@release-agent` 或 `@<botUsername>`，忽略机器人自身；
  - 分级工具边界：`member` 仅 `release_reply`；`author`/`confirmer` 仅只读追问、补充分析、`blocked` 状态触发完整重跑（`release_recheck`，同提交 `rejected` 仍由代码守卫拒绝）与新提交复查（**代码守卫仍禁止在同一 SHA 上借 `release_report_analysis` 直接解除 `blocked` 状态**）；`approver` 额外可调用 `release_clear_block`（豁免非硬拦截）、`rejected` 状态 `release_recheck`、`release_resume`、`release_defer*`、`release_wait_until`、`release_update_spec`；**任何角色在对话轮次均绝不注入 `release_merge` 与 `release_play_jobs`**；
  - `guardedClearBlock` 硬守卫：复核 MR 为 `opened`、非草稿、`mr.sha === state.analyzedSha`、未合入 `test` 分支、无合并冲突，任一硬规则失败即拒；通过后把原 `block` 项降级为带 `[审批人 <姓名> 已豁免]` 的 `warn`，并将同提交豁免记录写入签名字段 `PanelState.waivedBlocks`（优先取结构化 `PanelState.blockedReason` 避免作者补充分析覆写 `result` 丢失原原因，离开 `blocked` 时自动清空 `blockedReason`；同 SHA 上限 5 条，经 `analysisFacts` / `analyze` 透传至同提交后续阶段并约束不得以同一非硬风险重复拦截，新提交或离开活跃态时由 `stamp` 自动清空），再流转到 `pending_confirm` / `pending_approval`；
  - `block()` 触发的自动拦截复盘（`retro`）仅开放只读诊断与 `release_lint_specs`，关闭 `release_update_spec` 写权限，且标记为只读轮次**禁止任何角色（含审批人）走 `steer` 插话**，确保审批人在复盘期间发来的豁免指令排队进入独立授权对话执行 `release_clear_block`（审批人驳回与上线失败的可写复盘保留原权限）；
  - 运行中 `steer` 插话：仅允许向 `analyze`/`observe`（作者/白名单/审批人）、`retro`（**仅审批人**，避免低权限角色借插话触达 `release_update_spec`）或同级/低级 `chat` 轮次插话，**绝不向 `pre-merge` / `pre-deploy` 轮次插话**。
- **值班台可观测**：
  - `status-page.ts` 按文件 `mtimeMs` + `ActivityHub` 运行事件实时失效持久会话摘要缓存；新增 `GET /api/sessions/<id>/subagents/<childId>` 只读接口，同样执行归属校验、`redactMrDescriptions`、`maskSensitive` 与 4000 字工具结果截断。

### 4. Tests Required

- `__tests__/runtime-runner.test.ts`：常驻单例跨阶段续跑、收掉 `write`/`edit`、派发只读子代理（工具边界与沿用主模型）、子会话落盘与归属校验、运行中 `steer`、超时/落盘故障兜底与 `shutdown`；
- `__tests__/orchestrator.test.ts`：单 MR 跨阶段复用 `PanelState.sessionId`、按仓并发分析、无副作用瞬态重试（有副作用不重试）、GitLab/钉钉双入口路由与分级权限、`guardedClearBlock` 硬规则拒豁免、安全 `steer` 边界；
- `__tests__/status-page.test.ts`：持久会话追加阶段后 `/api/state` 缓存实时失效、阶段切片摘要、`GET /api/sessions/<id>/subagents/<childId>` 归属校验与打码截断、`prune` 清理过期子会话；
- `__tests__/misc.test.ts` & `__tests__/dingtalk-app.test.ts`：`Note Hook` 解析与 HTTP 分发、唤醒词与 MR 引用解析、钉钉同连接订阅 `BOT_MESSAGE_TOPIC` 与即时回执。

---

## Scenario: 失败单可见性、打包瞬态自愈与受鉴权重试/人工收口

### 1. Scope / Trigger

- Trigger:已合并上线单在打包或部署阶段进入 `failed` 后,需在值班台与会话历史清晰可见、对打包基础设施瞬态抖动自动自愈,并提供受鉴权的「重试上线」与「标记已人工处理」闭环入口。

### 2. Signatures

```typescript
// src/gitlab.ts
retryJob(project: string, jobId: number): Promise<Job>;                       // POST /jobs/:id/retry(写请求不自动网络重试)
getJobTrace(project: string, jobId: number, maxChars?: number): Promise<string>; // GET /jobs/:id/trace(读请求 5xx/网络重试 1 次,默认截取末尾 65536 字)

// src/panel.ts
PanelState.retryPackageOnDeploy?: boolean; // 仅首个打包等待有效,点 job 后清零
PanelState.strictRolloutGuard?: boolean;   // 重试上线持久锁定新版就绪守卫(跨点 job 与进程重启),离开 deploying 时清零
PanelTicks.retryDeploy?: boolean;          // <!-- ra:retry-deploy -->
PanelTicks.resolveFailed?: boolean;        // <!-- ra:resolve-failed -->

// src/transition.ts
Decision = ... | { kind: "retryDeploy"; actorLabel: string } | { kind: "resolveFailed"; actorLabel: string };

// src/agent/tools.ts
StageHandlers.retryDeploy?(reason: string): Promise<string>;   // 工具 release_retry_deploy
StageHandlers.resolveFailed?(reason: string): Promise<string>; // 工具 release_resolve_failed

// src/orchestrator.ts
Timings.failedVisibleMs: number; // 默认 7 天(7 * 24 * 60 * 60 * 1000)
```

### 3. Contracts

- **近 7 天已合并失败单可见性与会话历史归类**:
  - `overview()` 与 `resolveDingtalkTarget()` 查询已合并 MR 时,除 `config.labels.in_progress` 外同时查询 `config.labels.failed`(按 `iid` 去重);全量写入 30 天快照(`archive`),仅 `state.since` 距今不超过 `timings.failedVisibleMs`(或历史无 `since`)的合并失败单留在 `overview()` 返回列表中(`current: true` → 值班台左侧「需要处理」);超过 7 天仅留归档快照,不长期占位;
  - 前端 `ui/assets/app.js` 新增 `isPrimaryReleaseSession` / `isReleaseFailedSession` / `historyStatus`:关联上线单 `status === "failed"`(或 `"blocked"`)的代表会话即使 `r.evidence` 为空(确定性代码失败或硬规则拦截)也显示红色 `上线失败`(或 `MR 已拦截`)标签;上线单最终为 `failed` 且会话本身已结束(`s.status === "done"`)的代表会话在状态列展示红色 `上线失败` 徽标,并在 30 天统计柱状图和状态筛选中归入 `failed` 桶,不改动 `/api/state` 既有 `SessionSummary.status` 契约。
- **打包阶段瞬态自愈与滚动只读校验自愈**：
  - `waitForPackage` 检测到 `package`/`build` 阶段 `failedJob.status === "failed"` 且 `!retriedJobIds.has(failedJob.id)` 时,读取 `getJobTrace` 并经 `isTransientPackageError`(末尾 8000 字去 ANSI 后匹配网络、镜像仓、502/503/504/429、Runner 系统故障等瞬态模式)判定;命中才调用 `retryJob`,单个 job 名每轮最多自动重试 `MAX_TRANSIENT_PACKAGE_RETRIES = 2` 次,并同步更新部署中批次面板进度;
  - 编译/单测失败、`getJobTrace` 异常、`canceled` 状态、或超过 2 次仍失败时立即停止并收口 `failed`;绝不自动重试非幂等的 `deploy-submit-*` job;
  - `waitForDeploy` 对已登记 `rolloutRecovery` 且配置了 ACK 的组件，当且仅当失败项全部为只读 `deploy-verify-*`（`status === "failed"`，排除 `canceled` 与任何 `deploy-submit-*`）时，先查 ACK 并经 `planRolloutVerifyRetry` 核实：新版活跃 Pod 零重启且无崩溃/拉镜像异常，且处于「新版已全量就绪」「旧 Pod 仍在 `deleting: true` 优雅排空」或「旧 Pod 已退完、无新 Pod Pending 且已有新版副本就绪启动中」之一，同时复核批次仍在 `deploying` 且 `features.execute=true` 后，自动 `retryJob` 重跑只读 `deploy-verify-*`（单 job 名每轮上限 `MAX_ROLLOUT_VERIFY_RETRIES = 2` 次）并保留临时 `0/1` 策略继续等待收敛，纯容量死锁或新版崩溃立即恢复策略并报失败。
- **受鉴权的「重试上线」与「标记已人工处理」**:
  - 值班台 `/` 保持无登录只读,不新增写端点;已合并且已批准的 `failed` 单在 MR 面板渲染 `ra:retry-deploy`(非 `mergeOnly` 时展示)与 `ra:resolve-failed`;
  - `retryDeploy`(面板或 `release_retry_deploy`):仅允许 **MR 作者、白名单成员、审批人** 触发,严禁同次改选 `jobs.selected` / `mergeOnly` / `dependsOn`;同批失败成员统一切回 `deploying`、清掉 `"failed"` 通知去重键并标记 `retryPackageOnDeploy: true`;经 `childJobs` 核验后**严守保留所有未明确失败的 `played` / `playedPipelines` 记录**(绝不重复点击已成功的 `deploy-submit-*`),仅清理明确 `failed`/`canceled` 的 submit 记录;进入 `waitForPackage` 时 `allowInitialManualRetry` 允许对当前失败的每个打包 job 主动 `retryJob` 1 次(不限日志特征),随后回到常规瞬态保护;
  - `resolveFailed`(面板或 `release_resolve_failed`):仅允许 **审批人** 触发;同批失败成员统一转为 `done`,切换标签(`failed` → `done`),发收口通知,执行 `labelWorkorders` 工单打标,并经 `persist` 触发 `wakeDependents` 唤醒等待它的跨仓下游单;
  - 锁边界:面板 Webhook 入口 `handleEvent` 已在 `this.lock` 内,直接调用无锁内部方法 `retryDeployLocked` / `resolveFailedLocked`(校验失败时重绘面板复原勾选并提示原因),严禁重入 `this.lock` 导致死锁;对话工具入口经 `guardedRetryDeploy` / `guardedResolveFailed` 获取 `this.lock` 后复用同一内部逻辑。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 合并失败单超过 7 天(`now - since > failedVisibleMs`) | 仍写入归档快照,不进入 `overview()` 当前列表 |
| 打包失败 trace 为编译/单测错、读 trace 失败或 job 为 `canceled` | 不自动重试,直接收口 `failed` |
| 打包瞬态失败重试 2 次后仍失败 | 停止重试并收口 `failed`,结果注明「已自动重试 2 次仍失败」 |
| 非授权成员勾 `ra:retry-deploy` 或非审批人勾 `ra:resolve-failed` | 拒绝并重绘复位面板,状态保持 `failed` |
| `failed` 状态下勾选重试同时改动 job 选择 | 拒绝并提示「当前状态下 job 选择已锁定」 |
| 对话通道作者询问已合并失败单 | 开放 `release_retry_deploy`,不注册 `release_resolve_failed` |

### 5. Tests Required

- `__tests__/misc.test.ts`:`createReleaseGitlab` 的 `retryJob`(`POST /jobs/:id/retry`)与 `getJobTrace`(5xx 重试 1 次及末尾截断)。
- `__tests__/checks.test.ts`:`packageState` / `deployState` 同名 job 最大 id 去重、`failedJob` 透出、打包重试运行中下游 `skipped` 判 `waiting`,以及 `isTransientPackageError` 正反例(含 ANSI)。
- `__tests__/panel.test.ts` & `__tests__/transition.test.ts`:`ra:retry-deploy` / `ra:resolve-failed` 渲染、解析、权限守卫、禁改 job 与 `mergeOnly` / 未合并隐藏。
- `__tests__/orchestrator.test.ts`:7 天窗口 `overview()`、瞬态打包自动重试成功/达上限/非瞬态/读日志失败、面板重试主动拉起打包、多 job 重试不重点已成功 job、审批人人工收口换标/打工单标/唤醒下游与作者不可注册 `release_resolve_failed`。
- `__tests__/status-page.test.ts`:值班台左侧「需要处理」展示失败单,会话历史在无 `evidence` 的失败单下仍显示红色 `上线失败` 并计入失败统计。

---
