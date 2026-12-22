## 技术方案设计：release-agent 滚动发布卡 Pending 自愈改造（临时切换策略与自动恢复）

### 1. 现有约束与真实锚点

#### 1.1 问题现场与根因（2026-12-20 `!1155` 实证）
- 生产 `acme-ai/ai-acme-workflow` 为 2 副本 Deployment，策略为 `RollingUpdate { maxSurge: 1, maxUnavailable: 0 }`，单 Pod 内存请求 `6Gi`，`terminationGracePeriodSeconds: 810`。生产集群 13 个节点单节点可用内存余量均低于 `6Gi`（可容纳 2 个 Pod、无法同时容纳第 3 个 surge Pod）。
- 既有 R18 方案（直接调用 `ack.py delete-pod` 删旧 Pod）在机制上存在两重实证硬伤：
  1. **旧 ReplicaSet 补建竞争**：在 `maxSurge=1, maxUnavailable=0` 下直接删旧 Pod，旧 ReplicaSet 期望副本数未降，K8s 会立刻补建旧 Pod 与 Pending 新 Pod 争抢同一块刚释放的 `6Gi` 内存；
  2. **2 副本死锁不可收敛**：`orchestrator.ts:planRolloutRecovery` 硬编码累计删除上限 `deleted.length < replicas - 1`（2 副本仅能删 1 次）。第 1 轮删旧 Pod #1 使新 Pod #1 Ready（CI verify 提前绿灯）后，第 2 轮新 Pod #2 再次因内存不足卡 `Pending`，因额度耗尽不再动作，白等至 `deployTimeoutMs`（20 分钟）超时失败（`!1155` 现网正卡在 `1 新 Ready + 1 旧 Running + 1 新 Pending`）。
- 历史正确基线（Codex 2026-12-09 / 12-10 连续 3 次实战验证）：将 Deployment 滚动策略临时切为 `maxSurge=0, maxUnavailable=1`，交由 K8s Deployment 控制器原生缩容旧 ReplicaSet（`2 → 1 → 0`，绝不补建旧 Pod，且始终保底 1 个 Ready 副本），等新版 `2/2 Ready` 后自动恢复原策略 `maxSurge=1, maxUnavailable=0`。

#### 1.2 涉及模块与真实符号
- ACK 适配层：`apps/release-agent/src/ack.ts`
  - `AckReader`、`RolloutSnapshot`、`createAckReader`（`rolloutSnapshot`、移除 `deletePod` 替换为 `setStrategy`）
- 面板状态与渲染：`apps/release-agent/src/panel.ts`
  - `RolloutRecord`、`PanelState`、`renderPanel`（保留 `deleted?` 只读向后兼容已签名旧面板，如当前 `!1155`）
- 编排状态机与恢复：`apps/release-agent/src/orchestrator.ts`
  - `Orchestrator.waitForDeploy`、`Orchestrator.recoverRollout`、`Orchestrator.restoreRolloutStrategyIfNeeded`、`Orchestrator.stepDeploy`、`Orchestrator.reconcile`、`Orchestrator.manualAbort`、`Orchestrator.postpone`、`Orchestrator.retryDeployLocked`、`Orchestrator.describe`、`reconcileBatchMembers`、`assessRolloutStatus`、`planRolloutStrategySwitch`（替代 `planRolloutRecovery`）
- 提示词与值班台展示：
  - `apps/release-agent/src/agent/prompts.ts`（`STAGE_TASK.observe`）
  - `apps/release-agent/ui/assets/data.js`、`apps/release-agent/ui/assets/app.js`
- 外部部署仓库（不改应用核心配置结构，仅随部署同步文档与上线）：
  - `/root/project/acme-release-agent/skills/aliyun-ops/scripts/ack.py`：已内置 `set-strategy` 子命令，尊重 `ALIYUN_ACK_WRITE_NAMESPACES=acme-ai` 且完全幂等（目标策略与现网一致时返回 0 不写入）
  - `/root/project/acme-release-agent/config/release-agent.json`：复用既有 `rolloutRecovery` 登记项，零配置结构变更
  - `/root/project/acme-release-agent/specs/platform/workflow-pending.md`：更新观察/复盘 SOP 描述

#### 1.3 遵循的 `.trellis/spec/` 不变量
- **权限与安全边界**（`sandbox-and-ack.md`、`pipeline-and-scheduling.md`）：
  - 主容器是唯一持有生产 ACK 写能力的进程，agent 与沙箱均无策略修改入口；
  - `ack.ts:setStrategy` 严格校验命名空间在 `config.ack.namespaces` 白名单内、Deployment 名符合 `NAME_PATTERN`、`maxSurge`/`maxUnavailable` 合法且不同时为 0，经共享串行队列调用 `ack.py set-strategy --yes --workbench-timeout 90`，并沿用 `ALIYUN_ACK_WRITE_NAMESPACES` 环境变量透传；
  - 严禁在 `Orchestrator.lock` 状态锁内发起耗时的 Workbench / ACK 调用。
- **状态签名与旧单兼容**（`panel-and-dingtalk.md`、`merge-and-batch.md`）：
  - `PanelState.v` 维持 `1`，`RolloutRecord.deleted` 保留可选只读兼容，不破坏当前线上已签名面板（含 `!1155`）；
  - 人工中止或推迟后绝不覆盖审批人写入的 `status`、`result`、`recovery`。

---

### 2. 方案对比（最简基准 vs 完整方案）

| 维度 | 方案 A：修补 `delete-pod`（放宽上限至 `replicas` + 改判 `isPodReady`） | 方案 B：基于标准 `ack.py set-strategy` 临时切 `0/1` 并在就绪/退出时自动恢复（推荐基准） | 方案 C：保留 `delete-pod` + `set-strategy` 双模式可配置切换 |
| --- | --- | --- | --- |
| 核心思路 | 继续删旧 Pod，放开次数上限到 `replicas` | 利用 `rolloutSnapshot` 现成读取的 `spec.strategy`，卡 Pending 时通过 `ack.py set-strategy` 临时切 `maxSurge=0, maxUnavailable=1`，交由 K8s 原生滚动，全量就绪或退出前幂等恢复原策略 | 在 `RolloutRecoveryConfig` 新增模式开关和自定义策略/超时字段 |
| 改动范围 | `orchestrator.ts`、测试 | `ack.ts`、`panel.ts`、`orchestrator.ts`、`prompts.ts`、`ui/assets/{data,app}.js`、测试与规范 | 另增 `config.ts` 兼容分支与双套测试矩阵 |
| 优点 / 风险 | 改动小，但有**实证硬伤**：(1) 在 `maxSurge=1, maxUnavailable=0` 下旧 RS 会立即补建旧 Pod 抢内存，无法根治竞态；(2) 仍依赖私有 fork 的 `delete-pod` 子命令 | (1) 消除旧 RS 补建竞态，彻底支持多轮（1/2 → 2/2）滚动收敛；(2) K8s 原生保证始终 ≥1 个 Ready 副本且走完整优雅排流；(3) 复用上游标准 `ack.py set-strategy`，移除 `deletePod` 收敛写攻击面；(4) 零配置项变更，升级后 `!1155` 点「重试上线」即可直接自愈 | 维护两套生产写路径与历史死分支，明显过度设计 |
| 取舍结论 | ❌ 放弃（机制存在补建竞态硬伤） | ✅ 采纳（最简且机制正确的闭环） | ❌ 放弃（YAGNI，无双模式诉求） |

---

### 3. 精确契约与数据/接口变更

#### 3.1 `apps/release-agent/src/ack.ts`
- 新增策略类型与扩展 `RolloutSnapshot`：
  ```ts
  export type StrategyValue = number | string;

  export interface RollingUpdateStrategy {
      maxSurge: StrategyValue;
      maxUnavailable: StrategyValue;
  }

  export type DeploymentStrategy =
      | { type: "Recreate" }
      | ({ type: "RollingUpdate" } & RollingUpdateStrategy);

  export interface RolloutSnapshot {
      replicas: number;
      /** Deployment 当前发布策略;测试夹具省略时按 K8s 默认 RollingUpdate(25%/25%) 处理 */
      strategy?: DeploymentStrategy | undefined;
      pods: PodSummary[];
  }

  export interface StrategyChange {
      namespace: string;
      deployment: string;
      maxSurge: StrategyValue;
      maxUnavailable: StrategyValue;
  }
  ```
- `AckReader` 变更：
  - **移除** `deletePod(deletion: PodDeletion, ...)` 与 `PodDeletion`；
  - **新增** `setStrategy(change: StrategyChange, options?: { beforeRun?: () => Promise<boolean> }): Promise<boolean>`；
  - `rolloutSnapshot(namespace, deployment)` 零新增调用，直接从已拉取的 `deployments` 对象解析 `spec.strategy`（未指定 `type` 默认 `RollingUpdate`，未指定 `maxSurge`/`maxUnavailable` 默认 `"25%"`）；
  - `setStrategy` 参数校验：
    - `checkNamespace(ack, change.namespace)`、`checkName(change.deployment)`；
    - `maxSurge` 须匹配非负整数或非负百分比（`/^(?:0|[1-9][0-9]*)%?$/`，兼容 `"0%"`，与 `ack.py` 严格对齐）；`maxUnavailable` 同步校验且百分比不超过 `100%`；拒绝两者同时等效为 `0`（`0` 或 `"0%"`）；
    - 调用参数：`[ack.script, "set-strategy", "--cluster", ack.cluster, "--namespace", change.namespace, "--deployment", change.deployment, "--type", "RollingUpdate", "--max-surge", String(maxSurge), "--max-unavailable", String(maxUnavailable), "--yes", "--workbench-timeout", "90"]`；
    - 经共享 `serial` 队列执行，启动子进程前若 `options?.beforeRun` 返回 `false` 直接跳过并返回 `false`。

#### 3.2 `apps/release-agent/src/panel.ts`
- `RolloutRecord` 向后兼容扩展（无状态版本号变更、无迁移）：
  ```ts
  export interface RolloutStrategyRecord {
      original: RollingUpdateStrategy;
      temporary: RollingUpdateStrategy;
      /** 触发切换时一直 Pending 的新 Pod */
      pending: string;
      appliedAt: string;
      /** 恢复原策略(或检测到外部接管结束自动恢复)的时间;未设置表示仍待恢复 */
      restoredAt?: string | undefined;
      /** 恢复前发现现网策略已被人工或外部改成其它值时记录说明,保留现网不覆盖 */
      restoreSkippedReason?: string | undefined;
  }

  export interface RolloutRecord {
      deployment: string;
      /** 历史兼容字段:旧版自动删旧 Pod 的只读记录,新版不再新增 */
      deleted?: Array<{ pod: string; pending: string; at: string }> | undefined;
      /** 当前或已完成恢复的临时滚动策略记录 */
      strategy?: RolloutStrategyRecord | undefined;
  }
  ```
- `renderPanel`：
  - 若存在历史 `state.rollout?.deleted`，继续按原格式常驻渲染（保持 `!1155` 等历史面板审计连续性）；
  - 若存在 `state.rollout?.strategy`：
    - 未恢复（`!restoredAt`）：`> 🔁 ${shortTime(appliedAt)} 新 Pod ${pending} 一直 Pending,已临时调整 ${deployment} 滚动策略为 maxSurge=${temporary.maxSurge}/maxUnavailable=${temporary.maxUnavailable}(原 ${original.maxSurge}/${original.maxUnavailable},待恢复)`；
    - 已恢复（`restoredAt && !restoreSkippedReason`）：`> 🔁 ${shortTime(appliedAt)} 新 Pod ${pending} 一直 Pending,已临时调整 ${deployment} 滚动策略为 maxSurge=${temporary.maxSurge}/maxUnavailable=${temporary.maxUnavailable},并于 ${shortTime(restoredAt)} 恢复为 ${original.maxSurge}/${original.maxUnavailable}`；
    - 外部已改写冲突收口（`restoredAt && restoreSkippedReason`）：`> ⚠️ ${shortTime(appliedAt)} 曾临时调整 ${deployment} 滚动策略为 ${temporary.maxSurge}/${temporary.maxUnavailable},恢复时检测到现网策略已变更(${restoreSkippedReason}),已保留现网未覆盖`。

#### 3.3 `apps/release-agent/src/orchestrator.ts`
- 新增纯函数 `planRolloutStrategySwitch`（替代 `planRolloutRecovery`）：
  ```ts
  export interface RolloutStrategyPlan {
      original: RollingUpdateStrategy;
      target: RollingUpdateStrategy; // 固定 { maxSurge: 0, maxUnavailable: 1 }
      pending: string;
  }
  ```
  - **全部满足才返回切换计划**（保护线上零中断与避免误切）：
    1. `replicas >= 2`（单副本绝不切 `maxUnavailable=1`，否则会直接打成 0 可用导致业务中断）；
    2. 当前策略类型为 `RollingUpdate`（缺省按 K8s 默认 `25%/25%` 折算，**`Recreate` 绝不改动**），且按 K8s 规则折算后的有效 `maxUnavailable === 0`（`maxUnavailable` 百分比向下取整，如 2 副本 `25%` → `0`）——若现网已允许 `maxUnavailable >= 1`，无需切换；
    3. 面板中不存在针对同一 `deployment` 且未恢复（`!restoredAt`）的活跃 `strategy` 记录（避免覆盖真实 `original` 或反复切换）；
    4. 存在属主匹配 `^ReplicaSet/<deployment>-[a-z0-9]+$`、镜像含 `marker`、未删除、`phase === "Pending"`、创建时间已满 `pendingMinutes`、且 `reasons` 包含 `PodScheduled:Unschedulable`（排除已调度但卡 `ImagePullBackOff`/`ContainerCreating` 的场景，避免无谓驱逐健康旧 Pod）的新 Pod，取创建最早者；
    5. 存在至少 1 个旧版 `Running` 且未删除 Pod（`oldRunning >= 1`），且**无**正在退出的旧版 Pod（`oldDeleting === 0`，沿用 `!1148` 保护：旧 Pod 正在优雅排流时不叠切策略）；
    6. 当前所属 Pod 中 `isPodReady` 总数 `>= 2`（确保切到 `maxUnavailable=1` 后至少留 1 个 Ready 副本持续承载流量，覆盖首轮 `2 旧 Ready` 与次轮 `1 新 Ready + 1 旧 Ready`）。
- **释放与恢复边界（明确对用户/运维的影响）**：
  - 切换为 `maxSurge=0, maxUnavailable=1` 期间，目标 Deployment 可用副本数会短暂从 `2` 降至 `1`（由另一个旧 Pod 或已就绪的新 Pod 持续接流，零中断）；若单副本部署或新 Pod 并非调度失败（如拉镜像失败），守卫明确拒绝切换并沿正常超时诊断报错；
  - `ReleaseOverview` 新增可选 `rolloutStrategy` 字段（同步保留既有 `rollout` 兼容旧历史快照），供值班台详情页展示策略切换与恢复时间线；
  - `reconcileBatchMembers` 扩展对 `rollout.strategy` 的合并与一致化检查（同 `appliedAt` 优先保留已带 `restoredAt` 的记录，不同 `appliedAt` 取较新记录；`deleted` 字段兼容缺省 `[]`）。
- **提示词与状态页**：
  - `prompts.ts`（`observe`）：补充核对面板自动切换/恢复滚动策略记录的说明，与慢退出/纯容量死锁区分口径一致；
  - `ui/assets/data.js`、`ui/assets/app.js`：在上线单详情页展示 `滚动策略自愈`（原策略 → 临时策略、触发新 Pod、切换与恢复状态），保留旧 `自动删除的旧 Pod` 兼容区块。

---

### 4. 并发、超时与失败回滚路径

1. **统一只读试运行守卫（`features.execute`）**：
   - 所有生产策略写入路径（切换、正常恢复、退出恢复、`reconcile()` 对账恢复、`resolveFailed` 收口恢复）执行前及 `beforeRun` 内均强制复核当前 `this.deps.config().features.execute === true`；关闭执行时严禁调用 `ack.setStrategy`，保留未恢复记录并输出明确告警日志。
2. **写前记账（WAL）、排队取消回滚与重启续接统一处理**：
   - 切换策略前，先在 `this.lock` 内断言 `current.status === "deploying"` 后把 `rollout.strategy`（含真实 `original`、`temporary: {0, 1}`、`pending`、`appliedAt`）写入全批成员面板；
   - 随后在锁外调用 `ack.setStrategy(target, { beforeRun })`，`beforeRun` 在共享 ACK 串行队列真正启动 `ack.py` 前复核 `features.execute === true` 且全批仍为 `deploying`；
   - 若 `beforeRun` 返回 `false`（排队窗口内审批人已中止/推迟或关掉执行开关），跳过 `ack.py` 并精确按 `appliedAt` 撤销该条未执行的 `rollout.strategy`（保留历史 `deleted`，绝不覆盖审批人写入的 `status`/`result`/`recovery`）；
   - **统一处理「切换抛错」与「写前记账后、启动 `ack.py` 前重启」**：若面板已存在针对同 `deployment` 的未恢复 `rollout.strategy` WAL，每轮轮询根据新鲜 `snapshot.strategy` 精确比对完整策略（`sameRollingUpdateStrategy`，核对 `type === "RollingUpdate"` 及规范化后的 `maxSurge`/`maxUnavailable`，绝不仅凭 `maxUnavailable >= 1` 猜测）：
     - 现网精确等于 `active.temporary` → 确认切换已生效，等待滚动完成；
     - 现网精确等于 `active.original` → 确认上次未落地（上次抛错或 WAL 后重启），重新核验 Pod 切换条件且在单轮内存重试上限 `switchAttempts < 2` 内，复用原 WAL 记录（不覆盖 `original`、不重复记账）执行 `ack.setStrategy(active.temporary, { beforeRun })`；
     - 现网既不等于 `original` 也不等于 `temporary` → 认定为外部/人工介入，不重复切换。
3. **条件恢复与防覆盖保护（绝不误覆人工策略）**：
   - 统一入口 `restoreRolloutStrategyIfNeeded(project, rollout, reason, options)`：
     1. 校验 `this.deps.config().features.execute === true` 与 `ack` 可用；读取最新批次 `rollout.strategy`，无未恢复记录时直接返回；
     2. 读取新鲜现网 `snapshot.strategy`（同轮刚拉取可复用，异步/退出路径重新拉取），做三态精确比对：
        - **现网精确等于 `active.original`**：幂等收口——若本次运行已知切换从未生效（或重启后确认现网仍为 `original` 且从未观测到 `temporary`），按 `appliedAt` 撤销未生效 WAL；否则按 `appliedAt` 补写 `restoredAt`；
        - **现网精确等于 `active.temporary`**：调用 `ack.setStrategy(active.original, { beforeRun })`（`beforeRun` 复核 `features.execute === true` 且面板中该 `appliedAt` 记录仍未恢复——**不要求 `status === "deploying"`**），成功后按 `appliedAt` 补写 `restoredAt`（若 `current.status !== "deploying"` 绝不改写 `status`/`result`/`recovery`）；
        - **现网为其它第三策略**（如运维人工切成了 `Recreate` 或 `0/2`）：**保留现网绝不覆盖**，按 `appliedAt` 写入 `restoredAt` 与 `restoreSkippedReason`（记录现网实际策略摘要）并写告警日志/通知，避免覆盖人工接管或后续发布设置。
   - **全出口覆盖**：
     - **出口 1（正常完成：`deployState === "done"` 且 `assessment.state === "complete"` 或 `inconclusive` 放行前）**：必须先完成恢复/收口后才返回 `{ kind: "done" }` 进入 `observing`；恢复遇瞬态 Workbench 报错时留在 `waitForDeploy` 循环内重试直至 `deadline`，超时仍未恢复时在 `timeout.reason` 显式告警；
     - **出口 2（CI 校验失败 `result.kind === "failed"`）**：返回前尽力执行条件恢复，失败时将未恢复告警拼入失败诊断事实并保留 `restoredAt: undefined`；
     - **出口 3（部署超时 `deadline` 到期）**：返回前尽力执行条件恢复，失败时追加明确告警并保留 `restoredAt: undefined`；
     - **出口 4（人工中止 `manualAbort` / 推迟 `postpone` / 轮询检出 `aborted` / 人工收口 `resolveFailed`）**：`waitForDeploy` 检出 `aborted` 返回前执行条件恢复；`manualAbort`、`postpone` 与 `resolveFailed` 离开原状态后在锁外异步触发一次条件恢复（走共享 ACK 串行队列 + `appliedAt` 归属核验，先到者恢复收口、后到者自动跳过）。
4. **重启对账与 `!1155` 重试防提前放行**：
   - **首轮 ACK 失败 / `inconclusive` 防提前放行**：进入 `waitForDeploy` 时，若批次在当前 `deployment` 上已存在未恢复的 `rollout.strategy`、或已存在历史 `rollout.deleted`（如 `!1155`）、或处于 `retryPackageOnDeploy === true`（人工触发「重试上线」重进部署），直接将 `confirmedInProgress` 初始化为 `true`——避免首轮 Workbench 瞬态超时或 Pod 重建间隙直接 fail-open 跳过策略切换进入 `observing`（常规首次部署且无历史 rollout 记录时仍保持既有首次读失败 fail-open 契约）；
   - **重启对账覆盖 `deferred` 与近期 `failed` 失败单**：`reconcile()` 除扫描 `opened` 与 `merged + in_progress` 外，当 `features.execute === true` 且已配置 `ack` 与 `rolloutRecovery` 时，复用 `overview()` 的 `merged + failed` 列表查询，扫描非 `deploying`（含 `deferred` 与 `failed`）批次中遗留的未恢复 `rollout.strategy`（按批次去重），在锁外异步排队执行条件恢复；
   - **`deploying` 重启与 `!1155` 重试上线**：`deploying` 重启自动回 `stepDeploy → waitForDeploy` 续接 WAL 与恢复；`!1155` 升级后点「重试上线」保留已成功的 `deploy-submit-workflow` 与历史 `rollout.deleted`，初始即锁定 `confirmedInProgress = true`，拉取 ACK 后立即识别 `1/2 新版 Ready + 1 旧 Running + 1 新 Pending(Unschedulable)` 并切 `0/1` → K8s 排流 `6d76q`、`dnvbl` 就绪达成 `2/2` → 条件恢复 `1/0` → 进入 `observing` → `done`。
5. **超时预算说明**：沿用现有 `deployTimeoutMs = 20 分钟`（单轮正常排流 + 启动约 2~14 分钟；若遇到两副本同时满额 13.5 分钟长任务排流导致超 20 分钟，到期会先条件恢复原策略再准确回报「旧 Pod 优雅退出中」而不无限占锁）。

---

### 5. 真实行为验证计划

1. **自动化单元测试**（全量真实状态机与时钟推进，拒绝仅断言 mock 调用）：
   - `apps/release-agent/src/__tests__/ack.test.ts`：
     - `rolloutSnapshot` 正确解析 `RollingUpdate` 显式值、省略默认 `25%/25%` 及 `Recreate`；
     - `setStrategy` 参数拼装（`--type RollingUpdate --max-surge ... --max-unavailable ... --yes --workbench-timeout 90`）、合法 `"0%"` 放行、非白名单命名空间/非法值/双 0（含 `0` 与 `"0%"` 组合）拒绝、`beforeRun` 排队后返回 `false` 跳过执行、与 `get`/`secretCheck` 共享串行队列峰值为 1。
   - `apps/release-agent/src/__tests__/panel.test.ts`：
     - 旧面板含 `rollout.deleted` 解码与渲染向后兼容；新面板 `rollout.strategy`（待恢复 / 已恢复 / 外部冲突跳过）及 `deleted + strategy` 共存往返编码、签名校验与渲染文案断言。
   - `apps/release-agent/src/__tests__/orchestrator.test.ts`：
     - `planRolloutStrategySwitch` 纯函数全边界：2 副本 `1/0` 且新 Pod `Unschedulable` 满 2 分钟触发；`25%/25%`（2 副本折算 `maxUnavailable=0`）触发；`1 / "0%"` 触发并恢复 `"0%"`；单副本不触发；`Recreate` 或已为 `0/1` 不触发；已有未恢复 `strategy` 不重复触发；新 Pod 仅为 `ImagePullBackOff`（无 `Unschedulable`）不触发；有旧 Pod `deleting: true` 不触发；Ready 总数 `< 2` 不触发；`-v3` 同前缀 Pod 忽略；
     - 集成回归 1（完整两轮滚动自愈）：首轮 `0/2` 触发切 `0/1` → 旧 #1 退出 → 新 #1 Ready（CI verify 提前绿灯）→ 旧 #2 退出 → 新 #2 Ready 达 `2/2` → 条件恢复 `1/0` 并写入 `restoredAt` → 进入 `observing` → `done`；
     - 集成回归 2（复现 `!1155` 升级后重试自愈 + 首轮读失败防护）：初始状态为 `failed` + `played` 含已成功 submit + 旧面板含 `rollout.deleted` → 触发 `retryDeploy` → 首轮 ACK 读取瞬态失败或 `inconclusive` 绝不提前放行 → 下轮读到 `1/2 新 Ready + 1 旧 Running + 1 新 Pending(Unschedulable)` → 自动切 `0/1`（保留旧 `deleted` 审计记录）→ `2/2` 就绪 → 条件恢复 `1/0` → `observing` → `done`；
     - 集成回归 3（恢复遇 Workbench 瞬态失败与外部改写冲突）：`2/2` 就绪后首次恢复 `1/0` 抛错 → 不提前返回 `done`，下轮重试恢复成功后才进入 `observing`；恢复前若现网策略已被人工改为第三策略（如 `Recreate` 或 `0/2`）→ 保留现网不覆盖并记录 `restoreSkippedReason`；持续失败至 `deadline` 时明确超时告警策略未恢复；
     - 集成回归 4（切换遇瞬态失败与 WAL 后重启）：首次切 `0/1` 抛错且现网仍 `1/0` → 下轮重试成功并最终恢复 `1/0`；首次抛错但现网已精确为 `0/1` → 沿用 WAL 不重复切并在就绪后恢复 `1/0`；写前记账 WAL 后进程在启动 `ack.py` 前重启 → 重启后核对现网仍 `1/0`，复用原 WAL 完成切 `0/1` 与恢复 `1/0`；
     - 集成回归 5（异常出口与失败单重启对账 + 只读试运行守卫）：CI verify 失败 / 部署超时 / 审批人排队期中止（`beforeRun` 撤销 WAL）/ 审批人切换生效后中止（条件恢复 `1/0` 且绝不覆盖审批人写入的 `status`/`result`/`recovery`）；失败单遗留未恢复策略时重启 `reconcile()` 自动条件恢复；`features.execute = false` 只读试运行时 `reconcile()` 严禁执行 ACK 写入并保留待恢复记录；
     - 集成回归 6（重启恢复与多 MR 合批对账）：切 `0/1` 后新建 Orchestrator 实例调用 `reconcile()`，正确继承 `original: 1/0` 与 `confirmedInProgress` 完成就绪与恢复；`reconcileBatchMembers` 合并部分写回中断的 `rollout.strategy`。
   - `apps/release-agent/src/__tests__/status-page.test.ts`：验证 `/api/state` 透出 `rolloutStrategy` 与兼容旧 `rollout`。
2. **质量与红队门禁**：
   - 写前：1 轮 `ftl red-team --mode design` 审视本 `design.md`；
   - 写后：`npm run build`、`npm run typecheck`、`npx biome check apps/release-agent`、`npm run test --workspace @flower-ai/flower-release-agent`，并按尺度二执行 `ftl red-team --mode diff`；
   - 收尾：同步更新 `.trellis/spec/flower-release-agent/backend/` 活规范；待用户确认提交并部署至 k3s 后，同步更新 `/root/project/acme-release-agent/specs/platform/workflow-pending.md`，并在 `!1155` 上触发「重试上线」实测端到端自愈闭环。
