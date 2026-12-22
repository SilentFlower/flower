# 跨仓依赖编排、流水线判定与等待调度

## Scenario: 跨仓依赖编排与依赖链视图

### 1. Scope / Trigger

- Trigger:不同受管仓库存在先后上线依赖(如前端 `acme-ai-sprite` 先发再发后端 `acme-ai-platform`),保持各仓独立流水线、独立同仓合批与故障隔离,在面板、编排守卫、事件唤醒、钉钉通知与值班台全链路支持显式跨仓前置依赖。

### 2. Signatures

```typescript
// src/panel.ts
export type DepMilestone = "deployed" | "done";
export interface DepSpec { project: string; iid: number; until: DepMilestone; reason: string }
export function depKey(project: string, iid: number): string;
export function formatDepShort(dep: Pick<DepSpec, "project" | "iid">): string;
export function depMilestoneLabel(until: DepMilestone): string;
// PanelState 可选新增(向后兼容旧状态):
dependsOn?: DepSpec[];
waitDeps?: DepSpec[];
resumed?: { actorName: string; at: string; reason: string; waivedDeps?: string[] };
// PanelTicks 新增:
deps: Map<string, boolean>; // 行尾键 `<!-- ra:dep:<project>#<iid> -->`

// src/agent/tools.ts
export interface DepInput { project: string; iid: number; until?: DepMilestone | undefined; reason: string }
AnalysisReport.dependsOn?: DepInput[];
StageHandlers.waitMr?(input: { deps: DepInput[]; reason: string; recovery?: string | undefined }): Promise<string>;   // 工具 release_wait_mr
StageHandlers.setDeps?(input: { deps: DepInput[]; reason: string }): Promise<string>;                                 // 工具 release_set_deps

// src/orchestrator.ts
ReleaseOverview.dependsOn?: DepSpec[];
ReleaseOverview.waitDeps?: DepSpec[];
ReleaseOverview.workorders?: number[];
```

### 3. Contracts

- **默认放行节点与校验守卫**：默认 `until = "deployed"`（上游 MR 状态为 `observing` 或 `done` 即满足，无需多等 10 分钟观察期），高风险联动才显式指定 `"done"`（须上游完成 `done`）。目标仓库必须在 `config.projects` 内（支持全路径或唯一短仓名），禁止自等，目标 MR 必须存在且面向其受管 `targetBranch`，且经 DFS 校验整图不成环。
- **跨仓活跃 MR 事实注入与分析期声明**：`analyze`、`pre-merge` 与人类对话均自动注入其它受管仓库活跃 `prod` MR（命中相同工单号的排前并标 `[同工单 #xxx]`）。上游 `prod` MR 已存在时可在 `release_report_analysis.dependsOn` 声明（非法/成环条目跳过并降级为 `warn`）；上游未提 MR 时仅写 `warn`/`risks`，待 `pre-merge` 补挂 `release_wait_mr` 或由人 `@上线助手` 调 `release_set_deps` 补绑。
- **面板取消勾选与对话调整**：`dependsOn` 非空时面板渲染「前置依赖」勾选区；批准前（`pending_confirm`/`pending_approval`）作者、白名单成员或审批人可取消勾选移除（`pending_approval` 下移除清空确认退回 `pending_confirm`），手写伪造 `ra:dep:` 行一律忽略。新增/修改/清空经 `release_set_deps` 完成：未批准前作者/白名单/审批人可用，已批准未合并（`queued`/`deferred`）仅审批人可用，已合并后不可改。
- **合并前代码守卫与同仓不阻塞**：`runBatch` 在 `stepMerge` 前检查未被 `resumed.waivedDeps` 豁免的 `dependsOn`，未满足时直接挂起为 `deferred`（`mergeCommitSha` 为空、退出本批、不占 `inflightList`），同仓其它无关 MR 照常合并部署；运行期调用 `release_wait_mr` 同步写入 `waitDeps`（合并前同时合并进 `dependsOn`），全部已满足时抛错提示直接继续。
- **事件驱动秒级唤醒与上游异常联动**：`persist()` 状态变更为 `observing`/`done`/`failed`/`blocked`/`rejected` 及 Webhook 收到 `closed` 时，非阻塞触发 `wakeDependents` 立即唤醒下游队列；`resumeDue` 零模型核验 `waitDeps`——全达标立即切回 `queued`/`deploying`；任一上游异常（`failed`/`blocked`/`rejected`/`closed` 或手工合并无状态记录）时下游**保持 `deferred` 保留审批不标 `failed`** 并去重 `@审批人` 与提单人，修复上线后自动唤醒。审批人调用 `release_resume` 将原 `waitDeps` 记入 `resumed.waivedDeps`，避免合并前守卫重复挂起。`reconcile()` 先预热全部受管仓状态再唤醒各仓队列。
- **钉钉与值班台联动**：`cardReason` 与群消息展示 `🔗 前置依赖`；`/api/state` 与 `ReleaseOverview` 透出 `dependsOn`、`waitDeps`、`workorders`；值班台保留左侧「需要处理 / 自动执行」两栏分组，卡片展示紧凑依赖标签，详情页新增可点击跳转的「关联发布链」卡片（上游 → 当前 → 下游 + 跨仓同工单关联），`activity.ts`、`status-page.ts`、`view.js` 覆盖 `release_wait_mr` 与 `release_set_deps`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| `dependsOn` / `waitMr` / `setDeps` 指向非受管仓、不存在 MR、非 `prod` MR、自身或构成环 | 工具抛错拒绝；分析上报阶段跳过该项并记录 `warn` |
| 面板手写未登记 `ra:dep:` 行或无关成员/锁定态取消勾选 | 忽略或拒绝复位，原 `dependsOn` 不变 |
| 下游有未满足 `dependsOn` 时获批 | 合并前挂起 `deferred`（未合入 `prod`），同仓无依赖 MR 照常完成 |
| 上游到 `observing` | `until="deployed"` 下游秒级唤醒；`until="done"` 下游保持等待直至上游 `done` |
| 上游进 `blocked`/`failed`/`rejected`/`closed` | 下游保持 `deferred`（保审批）并去重 @审批人+提单人；上游修复完成后自动唤醒 |
| 审批人调用 `release_resume` 恢复等待前置单的 MR | 写入 `resumed.waivedDeps`，`runBatch` 不再重复挂起该前置单 |

### 5. Scenarios and Examples

- Normal：`sprite!10` 与 `platform!20` 关联同工单 `#614`；`!20` 声明依赖 `sprite!10@deployed` 并先获批 → `!20` 挂起在合并前，同仓 `!21` 照常上线 → `!10` 部署校验通过进入 `observing` → `!20` 秒级唤醒并合并部署完成。
- Boundary：上游 `sprite!10` 被拦截 → `!20` 保持 `deferred` 并仅发一次 @审批人+提单人告警 → `!10` 修复上线后 `!20` 自动继续。

### 6. Tests Required

- `__tests__/panel.test.ts`：前置依赖渲染、解析、往返签名与无依赖兼容。
- `__tests__/transition.test.ts`：作者/白名单/审批人取消勾选、`pending_approval` 回退、无关成员与锁定态拒绝、手写伪造 `ra:dep:` 忽略。
- `__tests__/orchestrator.test.ts`「跨仓依赖编排与事件驱动唤醒」：跨仓事实注入与同工单标记、非法过滤、`cardReason`/`overview`、合并前守卫不阻塞同仓单、`deployed` vs `done` 事件驱动唤醒、上游异常保审批去重告警与修复唤醒、`release_wait_mr` 防环、`release_set_deps` 权限与回退/清空恢复、`release_resume` 豁免、重启 `reconcile()` 恢复。
- `__tests__/status-page.test.ts`：`/api/state` 透出 `dependsOn`/`waitDeps`/`workorders` 以及 `activity.ts`/`summarizeSession` 新工具摘要。

---

## Scenario: prod 流水线判定

### 1. Scope / Trigger

- Trigger:依赖部署模板的父子流水线结构(plan-pipeline 生成子流水线);判定错误会让每单误判失败或在旧流水线点 job。

### 2. Signatures

```typescript
packageState(jobs: Job[], selected: string[]): { kind: "waiting" } | { kind: "ready" } | { kind: "failed"; reason: string; failedJob?: Job | undefined };
deployState(jobs: Job[], selected: string[]): { kind: "waiting" } | { kind: "done" } | { kind: "failed"; jobs: string[] };
latestJobsByName(jobs: Job[]): Job[];
isTransientPackageError(trace: string): boolean;
verifyJobName(submitJob: string): string; // deploy-submit- → deploy-verify-,FC 同样适用
findTestMerges(sandbox: Sandbox, ref: RepoRef, sha: string): Promise<string[]>;
```

### 3. Contracts

- 合并后父流水线先跑 `plan-pipeline`,桥接 job 生成子流水线前 `getDownstreamPipelineId` 返回 undefined;子流水线 job 为空时 `packageState` 必须返回 `waiting`。
- `packageState` 与 `deployState` 均先按 `latestJobsByName` 对同名 job 保留最大 `id`,避免 GitLab 返回历史 retried 失败 job 干扰最新状态判定。
- 子流水线已有 job 但缺少选中的 job → `failed`;package / build 阶段 failed/canceled → `failed`(并透出 `failedJob`);打包/构建 job 正在运行或等待期间下游目标 job 短暂呈 `skipped` 按 `waiting` 处理;submit `manual` / `running` / `success` → 就绪。
- `deployState`:submit 或 verify `failed`/`canceled` → failed;verify `success` 才算完成。
- 合入过 test 的判定:`git rev-list origin/<target>..<sha>` 与 `git rev-list --first-parent origin/<test> ^origin/<target>` 有交集;依赖仓库 `merge_method=merge`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 子流水线未生成 / job 为空 | 等待,直到打包超时(默认 30 分钟) |
| 选中 job 不在已生成的子流水线 | 失败 |
| 源分支 merge 过 test 或从 test 拉出 | 分析与合并前都拦截,列出 test 上的提交 |
| 功能分支本身合入过 test | 不拦截(提交只在 test 第二父链) |

### 5. Scenarios and Examples

- Normal:合并后前几次轮询子流水线不存在 → 等待 → job 出现且 submit 为 `manual` → 就绪。
- Incorrect use:把空 job 列表当成"流水线里没有 job"直接判失败。
- Correct handling:空列表等待,非空且缺 job 才失败。

### 6. Tests Required

- `__tests__/checks.test.ts`:真实 git 仓库覆盖干净分支、已合入 test 的功能分支、merge 过 test、从 test 拉出四种情况;`packageState` 空列表等待、缺 job 失败;`verifyJobName` 覆盖 FC。
- `__tests__/orchestrator.test.ts`:子流水线延迟 3 轮出现后仍正常上线。

---

## Scenario: 等待条件与定时推迟

### 1. Scope / Trigger

- Trigger:PRD R17 给合并前、点 job 前阶段增加两个结论工具,改变推迟状态的字段和恢复逻辑(持久化状态 + 沙箱命令执行)。

### 2. Signatures

```typescript
// agent/tools.ts 的 StageHandlers，在 pre-merge、pre-deploy 和有权限的审批人对话中注册
defer?(minutes: number, reason: string, recovery?: string): Promise<string>; // 工具 release_defer
deferUntil?(input: { at: string; reason: string; recovery?: string | undefined }): Promise<string>; // 工具 release_defer_until
waitUntil?(input: { command: string; intervalMinutes: number; timeoutMinutes: number; reason: string; recovery?: string | undefined }): Promise<string>; // 工具 release_wait_until
// panel.ts
interface WaitCondition { command: string; intervalMinutes: number; deadline: string; reason: string }
PanelState.wait?: WaitCondition;
PanelState.recovery?: string; // 推迟期间的可选恢复条件/待办,离开 deferred 状态时清空
shortTime(at: string): string; // 北京时间 MM-DD HH:mm,resultLine 复用
```

### 3. Contracts

- 不新增状态:沿用 `deferred`,有 `wait` 时面板状态显示「⏳ 等待条件」;标签、对账恢复、合批语义(合并前只影响该 MR,合并后整批)与推迟一致,登记时发 `deferred` 通知。
- `pre-merge` 和 `pre-deploy` 共用 `WAIT_RULE`。必要条件有只读检查命令时用 `release_wait_until`，有指定时间时用 `release_defer_until`，其余用 `release_defer`。`reason` 只写一句话核心卡点（结论前置、20~60 字），具体待办或放行条件填在可选 `recovery`（压平换行、与 `reason` 重复时省略）；面板渲染为结果行下方单独一行 `> 恢复条件:...`，钉钉通知拆成两条要点，值班台诊断框分层展示并在存在 `evidence` 时直达推迟工具调用，离开 `deferred` 状态时由 `stamp` 自动清空。已合并且确实无法继续时才用 `release_fail`。
- `release_wait_until`:`command` trim 后非空、≤2000 字符;`intervalMinutes` 取整夹到 1~60;`timeoutMinutes` 取整夹到 [interval, 1440];`deferUntil = now + interval`(登记时刚确认过不满足),`deadline = now + timeout`。
- 到点(`dueAt`)后在沙箱 `exec(command, workspaceDir, 120)`;退出码 0 → 恢复为 `queued` / `deploying`,清 `wait`、`deferUntil` 与 `deferred` 通知键,结果行「▶️ 等待条件已满足」;非 0 且未过 `deadline` → 下次检查时间 `now + interval` 只记在内存 `nextWaitCheck`(不改 MR 描述,GitLab 每次改描述都会记一条系统备注);过了 `deadline` → `fail`,原因含退出码(超时写「超时」)和输出末尾 300 字。
- `dueAt = max(deferUntil, nextWaitCheck)`(有 `wait` 时);重启后内存丢失 → 按 `deferUntil` 立即检查一次。合并后的整批推迟按 `batch.members` 只检查、恢复一次。
- `release_defer_until`:`at` 必须可解析、晚于现在、不超过 72 小时;结果行「⏸️ 推迟到 MM-DD HH:mm:原因」,没有 `wait`,到点直接恢复。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| `at` 不可解析 | 抛 `at 不是合法时间,请用带时区的 ISO 8601,…`,模型修正后重调 |
| `at` 不晚于现在 / 超过 72 小时 | 抛 `at 必须晚于当前时间` / `最多推迟到 72 小时以后` |
| `command` 为空或超长 | 抛错,状态不变 |
| 检查命令非 0、未到最晚时间 | 状态与面板不变,内存记下次检查时间 |
| 检查命令非 0、已过最晚时间 | 上线失败,通知审批人,不合并 / 不点 job |
| 沙箱 exec 抛错 | 按退出码 -1 处理 |

### 5. Scenarios and Examples

- Normal:合并前发现长任务在跑,agent 调 `release_wait_until { command: "python3 … dms.py query …", intervalMinutes: 5, timeoutMinutes: 60 }`,5 分钟后命令退出 0,重新执行合并前阶段。
- Base/boundary:等待中服务重启,新进程对账时立即检查一次,不满足再按间隔检查。
- Incorrect use:每次检查都把下次检查时间写回面板——MR 活动里每隔几分钟刷一条「修改了描述」。
- Correct handling:下次检查时间只放内存,面板只记登记时确定的 `wait`。

### 6. Tests Required

- `__tests__/orchestrator.test.ts`「等待与定时(R17)」:未满足按间隔再查且面板不变、满足后合并上线、新实例从面板恢复并立即检查;超过最晚时间失败并 @审批人、不合并;点 job 前登记后整批推迟、不重复合并、满足后点 job;`release_defer_until` 三种非法时间各自报错、到点前不执行、到点后上线。

---

## Scenario: 滚动发布就绪守卫与卡 Pending 策略自愈

### 1. Scope / Trigger

- Trigger:PRD R18 在主容器开放唯一生产写操作(复用上游标准 `ack.py set-strategy`),并在 `waitForDeploy` 叠加 ACK 新版副本就绪守卫(防止 CI verify 仅看 Deployment 整体 Ready 提前放行导致慢退出误报失败或容量死锁)。

### 2. Signatures

```typescript
// config.ts / ack.ts / panel.ts
interface RolloutRecoveryConfig { project: string; job: string; namespace: string; deployment: string; pendingMinutes: number /* 缺省 2 */ }
type StrategyValue = number | string;
interface RollingUpdateStrategy { maxSurge: StrategyValue; maxUnavailable: StrategyValue }
interface RolloutSnapshot { replicas: number; strategy?: { type: "Recreate" } | ({ type: "RollingUpdate" } & RollingUpdateStrategy); pods: PodSummary[] }
interface StrategyChange { namespace: string; deployment: string; maxSurge: StrategyValue; maxUnavailable: StrategyValue }
// ack.ts: setStrategy(change, options?: { beforeRun?: () => Promise<boolean> }): Promise<boolean>
interface RolloutStrategyRecord { original: RollingUpdateStrategy; temporary: RollingUpdateStrategy; pending: string; appliedAt: string; restoredAt?: string; restoreSkippedReason?: string }
interface RolloutRecord { deployment: string; deleted?: Array<{ pod: string; pending: string; at: string }>; strategy?: RolloutStrategyRecord }
// PanelState.strictRolloutGuard?: boolean (重试上线持久锁定首轮新版就绪守卫,跨点 job 与进程重启保持,离开 deploying 时清零)
// orchestrator.ts(纯函数)
assessRolloutStatus(input: { deployment; replicas; pods: PodSummary[]; marker }): RolloutAssessment;
planRolloutStrategySwitch(input: { deployment; replicas; strategy?; pods: PodSummary[]; marker; pendingMinutes; strategyRecord?; ignoreActiveStrategy?; now }): RolloutStrategyPlan | undefined;
```

### 3. Contracts

- 统一轮询与新版就绪锁:`waitForDeploy` 对命中 `config.rolloutRecovery` 且配置了 `ack` 的 job,无论 CI `deployState` 处于 `waiting` 还是 `done`,均用同一次 `rolloutSnapshot` 评估 `assessRolloutStatus` 与 `recoverRollout`。常规首次部署从未确认 `in_progress` 时遇读取失败或 `inconclusive` 保持 fail-open;一旦确认 `in_progress`、携带未恢复 `rollout.strategy`、存在历史 `rollout.deleted` 或 `retryPackageOnDeploy`/`strictRolloutGuard` 为真,锁定新版就绪守卫直至 `complete`(`newReady >= replicas`)、人工中止或 `deployTimeoutMs` 超时。
- `planRolloutStrategySwitch` 守卫:仅看属主匹配 `^ReplicaSet/<deployment>-[a-z0-9]+$`(`-v3` 不算);全部满足才切临时策略 `maxSurge=0, maxUnavailable=1`:`replicas >= 2`、当前为 `RollingUpdate` 且有效 `maxUnavailable === 0`、无未恢复 `strategy` 记录(WAL 补切除外)、存在 Pending ≥ `pendingMinutes` 且 `PodScheduled:Unschedulable` 的新 Pod(排除 `ImagePullBackOff`)、有 Running 未删旧 Pod、无 `deleting: true` 旧 Pod、且当前 Ready 副本总数 `>= 2`。
- WAL 记账、全出口条件恢复与只读守卫:切换前先在状态锁内落盘原策略 WAL,再在 ACK 串行队列内经 `beforeRun` 双重复核 `features.execute` 与 `deploying` 状态后执行 `ack.py set-strategy --yes`;取消时按 `appliedAt` 撤销 WAL,失败保留 WAL 供下轮按现网精确策略核对补切或续等。恢复前精确比对完整策略(等于原策略幂等收口、等于临时策略恢复原策略、等于第三策略保留现网并记 `restoreSkippedReason`),覆盖正常就绪放行前(失败留在循环重试)、CI 失败、超时、人工中止/推迟、人工收口及 `reconcile()` 对 `deferred`/`failed`/`done` 遗留记录的后台恢复(后台任务绑定 `appliedAt` 与 `requireNonDeploying`,重试进入 `deploying` 时立即让位);`features.execute=false` 只读试运行下严禁任何策略写入。
- 历史兼容与可观测:保留旧版 `rollout.deleted` 面板与值班台只读展示;`ReleaseOverview.rolloutStrategy` 与 `analysisFacts` 同步透出策略切换与恢复轨迹,主容器配置 `ALIYUN_ACK_WRITE_NAMESPACES=acme-ai`,沙箱与 agent 无写入口。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 单副本、`Recreate`、已有 `maxUnavailable >= 1`、非 `Unschedulable` 或旧 Pod 退出中 | 不切策略,等就绪或超时 |
| `beforeRun` 取消排队切换(人工中止/推迟或热关 `features.execute`) | 跳过 `ack.py`,按 `appliedAt` 撤销未落地 WAL |
| 恢复前现网被人工改成第三策略 | 保留现网不覆盖,补写 `restoredAt` 与 `restoreSkippedReason` |
| `2/2` 就绪后恢复失败 | 不放行进观察,循环重试至 `deadline`;仍失败按超时报错并保留待恢复记录供重启对账 |
| `features.execute=false` 只读试运行 | 禁止切换与恢复写入,保留待恢复记录并记告警日志 |

---
