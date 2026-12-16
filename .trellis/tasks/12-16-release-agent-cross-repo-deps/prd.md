# release-agent 跨仓依赖编排与依赖链视图

## Goal

在保持各仓库独立流水线、同仓合批（`BatchInfo`）与故障隔离的前提下，为 `@flower-ai/flower-release-agent` 增加显式的跨仓前置依赖编排与全链路可视化，彻底解决跨仓联动上线时「下游提前合入 `prod`、靠 2 分钟轮询外部 ACK 盲等、上游失败不联动告警、值班台看不出上下游依赖关系」的问题。

## Background & Confirmed Facts

- 单进程 `Orchestrator` 同时管理 `config.projects` 中的全部受管仓库（`apps/release-agent/src/orchestrator.ts:487-562`），每仓独立一条 `SerialQueue`。
- 合并前处于 `deferred` 且无 `mergeCommitSha` 的 MR 不属于 `inflightList`（`apps/release-agent/src/orchestrator.ts:885-918`），挂起等待前置单时**不会阻塞同仓其它无关 MR 正常上线**。
- `PanelState` 已通过 HMAC-SHA256 签名持久化在 MR 描述中，支持可选 `wait`、`deferUntil`、`recovery`、`resumed`（`apps/release-agent/src/panel.ts:64-125`）；所有状态写回统一经 `persist()`（`apps/release-agent/src/orchestrator.ts:2281-2347`）；审批人已有 `release_resume` 提前恢复推迟能力（`apps/release-agent/src/orchestrator.ts:3239-3261`）。
- 面板勾选解析 `parseTicks()` 只认行尾 `<!-- ra:... -->` 键（`apps/release-agent/src/panel.ts:290-318`），`transition.decide()` 对非法勾选整体拒绝并复位。
- `extractWorkorderIids()` 已能从作者描述提取关联工单编号（`apps/release-agent/src/workorders.ts:14-20`）。
- 值班台前端由 `ui/assets/data.js`、`view.js`、`app.js` 消费 `/api/state` 与 `/api/overview`（`apps/release-agent/src/status-page.ts:434`），左侧按「需要处理 / 自动执行」分组，右侧以流程图、诊断框、会话列表与弹窗展示单 MR 信息。
- 2026-12-16 真实案例：`xhgj-ai-platform!1123` 依赖 `xhgj-ai-sprite!1657/!1658` 的 Web 先上线，但 `!1123` 先合入 `prod` 后在 `pre-deploy` 靠 `release_wait_until` 每 2 分钟查 ACK 镜像轮询 16 分钟。

## Requirements

### R1. 显式跨仓前置依赖模型与兼容
- 在 `PanelState` 中新增可选字段：
  - `dependsOn?: DepSpec[]`：声明的跨仓前置 MR 列表（`project`、`iid`、`until: "deployed" | "done"`、`reason`）。
  - `waitDeps?: DepSpec[]`：当前 `deferred` 状态下正在等待的前置 MR 列表。
  - `resumed.waivedDeps?: Array<{ project: string; iid: number }>`：审批人通过 `release_resume` 提前豁免的前置单列表，防止合并前代码守卫立即重复推迟。
- **默认放行节点为 `deployed`**（上游 MR 状态为 `observing` 或 `done` 即满足，不必多等 10 分钟观察期）；高风险联动场景允许显式指定 `done`（必须上游观察期通过、状态为 `done` 才满足）。
- 全部新增字段可选，旧版已签名面板状态向后兼容解析，无跨仓依赖的 MR 面板与流程完全不变。

### R2. 跨仓活跃 MR 事实注入与分析期自动声明
- `analyze` 和 `pre-merge` 阶段将**其它受管仓库当前活跃的 `prod` MR 列表（含仓库、MR 号、状态、标题及是否同工单标记）**注入「已知事实」。
- 上游 `prod` MR 已存在时，`release_report_analysis` 可选上报 `dependsOn` 列表；编排层过滤校验合法受管仓库、非自身、无环后写入 `PanelState`。
- 上游 `prod` MR 尚未提出时，`analyze` 仅写入 `checks(warn)` 和 `risks` 提示不拦截；到 `pre-merge` 阶段系统再次注入最新跨仓活跃 MR 列表，若上游 MR 已提则由模型调 `release_wait_mr` 挂在合并前，若仍未提且线上未就绪则调 `release_defer` 挂在合并前，避免下游提前合并进 `prod`。

### R3. 面板勾选移除 + 对话受守卫增删改
- 当 `state.dependsOn` 非空时，面板在「发布的 job」下方渲染「**前置依赖**」勾选区，每条带 `<!-- ra:dep:<project>#<iid> -->` 键（例如 `- [x] \`xhgj-ai-sprite!1657\`（部署校验通过）：前端先支持半屏打开 <!-- ra:dep:digital-ai-projects/xhgj-ai-sprite#1657 -->`）。
- 批准前（`pending_confirm` / `pending_approval`），MR 作者、白名单成员或审批人可直接在面板**取消勾选**移除误判的前置依赖；在 `pending_approval` 下取消勾选将清空 `confirmed` 退回 `pending_confirm`（与改 job 口径一致）；手写未登记的 `<!-- ra:dep:... -->` 行一律忽略。
- 新增、修改里程碑（`deployed` / `done`）或清空前置依赖统一通过 GitLab 评论 / 钉钉 `@上线助手` 调用受守卫工具 `release_set_deps` 完成：
  - 未合并且未批准时，作者、白名单成员、审批人均可调整（`pending_approval` 下调整退回 `pending_confirm`）；
  - 已批准未合并（`queued` / `deferred`）时，仅审批人可调整；
  - 已合并后禁止修改 `dependsOn`。
- 工具层强制校验：目标 `project` 必须在 `config.projects` 中、不能依赖自身、目标 MR 必须在 GitLab 存在、依赖图不得成环（DFS 检测到循环依赖直接拒绝并展示环路径）。

### R4. 合并前代码守卫与运行期 `release_wait_mr` 工具
- 在 `runBatch` 的合并循环（`stepMerge` 之前）增加跨仓 `dependsOn` 代码层守卫：
  - 逐项核对未被 `state.resumed?.waivedDeps` 豁免的前置依赖；
  - 若存在未满足项，**不合入 `prod`**，将本单直接置为 `deferred`（清空 `batch`，不影响同仓其它无关 MR 正常合并与部署），写入 `waitDeps`、`deferUntil`（10 分钟兜底检查）、清晰 `result` 与 `recovery`，并发送 `deferred` 通知。
- 在 `pre-merge`、`pre-deploy` 及有权限的审批人对话中注册 `release_wait_mr` 工具（接受 `deps: DepSpec[]`、`reason`、`recovery?`），执行同口径防自等/受管仓库/存在性/防环校验：
  - `pre-merge` 调用：挂起当前单（不合并、退出本批），并同步把未声明的依赖合并进 `dependsOn` 以便面板与值班台展示；
  - `pre-deploy` 调用：按现有推迟口径作用于合并后的整批成员。
- `prompts.ts` 更新 `WAIT_RULE` 与 `analyze` / `pre-merge` 提示词：依赖其它受管仓库 MR 先上线时，优先在 `pre-merge` 用 `release_wait_mr`，禁止为此提前合入 `prod` 或用 `release_wait_until` 写 shell 轮询 ACK 镜像。

### R5. 事件驱动秒级唤醒与上游异常联动
- 在 `persist()` 状态发生变更进入 `observing` / `done` / `failed` / `blocked` / `rejected` 时，以及 Webhook 收到受管 MR 关闭（`state === "closed"`）事件时，非阻塞触发 `wakeDependents(project, iid)`：
  - 扫描其它受管仓库中 `status === "deferred"` 且 `waitDeps` 引用该上游 MR 的单子，清除内存检查退避、标记即时复检并立即 `enqueueRelease(downstreamProject)`。
- `resumeDue()` 对带 `waitDeps` 的 `deferred` 单执行零模型消耗的代码核验：
  - **全部满足**：清空 `waitDeps`、`deferUntil`、`recovery`、`notified` 中的 `deferred`，状态恢复为 `queued`（合并前）或 `deploying`（合并后），结果行写 `▶️ 前置单已就绪(...),继续上线`，立即继续上线。
  - **任一上游进入异常态**（`failed` / `blocked` / `rejected` 或 MR 已 `closed`，或已手工合并但无上线助手记录无法自动确认已部署）：下游**保持 `deferred` 暂停（保留审批、不传染标 `failed`）**，立即发送可行动群通知 `@审批人` 与提单人说明具体前置单异常（按 `(downstreamKey, depKey, abnormalStatus)` 去重避免刷屏）；待上游修复并达到目标里程碑后自动唤醒。
  - **仍在正常进行中**：保持 `deferred`、仅在内存更新下次兜底检查时间（不反复改写 MR 描述刷系统备注）。
- `reconcile()` 启动对账加载全部活跃 MR 状态并触发队列，保证服务重启后不丢依赖唤醒。
- 审批人调用 `release_resume` 时，清空 `waitDeps` 并将原等待的 `(project, iid)` 记入 `resumed.waivedDeps`，使 `runBatch` 代码守卫尊重审批人放行而不重复挂起。

### R6. 钉钉卡片与群通知联动展示
- `deliverCard`（确认/审批卡片）在 `cardReason` 中体现已声明的前置依赖（如 `🔗 前置依赖: xhgj-ai-sprite!1657(部署通过)`）。
- `deferred` 与上游异常联动群通知清晰列出前置单编号、目标节点与当前状态，并附值班台直达链接。

### R7. 值班台「依赖标签 + 详情页关联发布链」视图
- `ReleaseOverview` 与 `/api/state`、`/api/overview` 透出 `dependsOn`、`waitDeps`、`workorders`（从作者描述按 `config.workorders` 提取，未配置时为空）。
- 保留值班台左侧「需要处理 / 自动执行」分组不变；在左侧任务卡片上为有前置依赖或被下游等待的任务显示紧凑依赖标签（如 `等 sprite!1657` / `被 platform!1123 等待`）。
- 在右侧 MR 详情页（诊断框下方）增加「**关联发布链**」卡片（仅当存在显式上下游依赖或跨仓同工单 MR 时渲染）：
  - 横向拓扑串联展示：`[上游前置单] → [当前单] → [下游等待单]`，每节点含仓库图标、`<短仓库名>!<iid>`、里程碑标签、实时状态徽章，点击直接跳转 `#mr/<key>`；
  - 若存在尚未建立显式依赖边的跨仓同工单 MR，在链条下方补一行紧凑提示（`同工单 #<id> 跨仓关联：...`），方便审批人一眼识别漏配的依赖。
- 在「MR 信息」弹窗、`jobsPanel` 与会话调用链中补齐前置依赖展示及 `release_wait_mr` / `release_set_deps` 的图标与中文标题。

## Acceptance Criteria

- [x] **AC1（面板与签名兼容）**：`PanelState` 新增 `dependsOn`、`waitDeps`、`resumed.waivedDeps` 往返签名正常；旧版不含这些字段的签名状态正常解码；无前置依赖时面板渲染与现行完全一致。
- [x] **AC2（分析期注入与声明）**：`analyze` 与 `pre-merge` 提示词包含其它受管仓库活跃 `prod` MR（含同工单标注）；`release_report_analysis` 上报合法 `dependsOn` 后写入面板勾选区；上报非法仓库/自身/成环依赖时被拒绝或过滤。
- [x] **AC3（面板取消勾选与对话调整）**：批准前作者/白名单/审批人在面板取消勾选前置依赖成功移除（`pending_approval` 下退回 `pending_confirm`），无关成员被拒绝复位，手写伪造 `ra:dep:` 行被忽略；`release_set_deps` 按角色权限生效且拒绝非法仓库/不存在 MR/自等/循环依赖。
- [x] **AC4（合并前守卫与同仓不阻塞）**：带未满足 `dependsOn` 的 MR 获批后在 `stepMerge` 前被代码层守卫挂起为 `deferred`（`mergeCommitSha` 为空、未合并），同仓另一张无依赖的已批准 MR 照常合并部署不受阻塞。
- [x] **AC5（事件驱动秒级唤醒）**：上游 MR 从 `deploying` 进入 `observing`（满足 `deployed`）或进入 `done`（满足 `done`）时，下游 `deferred` MR 被立即唤醒进入 `queued` 并继续合并上线，无需等待轮询间隔；`until = "done"` 时上游仅到 `observing` 不提前唤醒，直到 `done` 才唤醒。
- [x] **AC6（上游异常联动止损与去重）**：上游 MR 进入 `failed` / `blocked` / `rejected` 或关闭时，下游保持 `deferred`（保留审批不标 `failed`）并立即发群通知 `@审批人` 与提单人，同状态不重复刷屏；上游修复上线完成后下游自动唤醒。
- [x] **AC7（运行期补挂、豁免与重启恢复）**：`pre-merge` / `pre-deploy` 调用 `release_wait_mr` 正常生效且防环；审批人调 `release_resume` 豁免后写入 `waivedDeps`，`runBatch` 不再重复挂起该前置单；服务重启 `reconcile()` 后等待中的跨仓依赖仍可被正确复核与唤醒。
- [x] **AC8（钉钉通知与值班台依赖链 UI）**：确认/审批卡片展示前置依赖摘要；`/api/state` 输出 `dependsOn`、`waitDeps`、`workorders`；值班台保留左侧原有两栏分组并展示卡片依赖标签，详情页展示可点击跳转的「关联发布链」卡片（含上游、当前、下游与跨仓同工单关联），`activity.ts` 与 `view.js` 覆盖两个新工具的摘要与图标。
- [x] **AC9（工程质量与契约同步）**：`npm run build --workspace @flower-ai/flower-release-agent`、`npx biome check apps/release-agent`、`npm run test --workspace @flower-ai/flower-release-agent` 全绿；同步更新 `.trellis/spec/flower-release-agent/backend/release-contracts.md`。

## Out of Scope

- 不将不同仓库的 MR 强行合并进同一个 `BatchInfo`（各仓继续保持独立流水线、独立 job 与故障隔离）。
- 不引入外部数据库，权威状态仍只保存在 MR 描述的 HMAC 签名标记中。
- 不支持将未接入 `config.projects` 的外部仓库 MR 纳入 `dependsOn` / `release_wait_mr`（此类外部条件继续使用 `release_wait_until` 命令轮询）。
