# Technical Design — release-agent 跨仓依赖编排与依赖链视图

## 1. 架构与边界

```
  [acme-ai-sprite SerialQueue]                 [acme-ai-platform SerialQueue]
   !1657 / !1658 (同仓 Batch)                    !1123 (dependsOn: sprite!1657@deployed)
        │                                                │
        │  deploy-verify 通过 → persist(observing)        │ 获批 queued → runBatch 合并前守卫
        ├──── wakeDependents(sprite, 1657) ──────────────┤→ 未满足 → deferred (未合并, 不占 inflight)
        │     立即清除退避 + enqueueRelease(platform)     │→ 收到唤醒 → resumeDue 零模型核验通过
        │                                                ▼→ queued → stepMerge → stepDeploy
        │  若上游 failed/blocked/rejected/closed          │
        └──── wakeDependents ────────────────────────────┤→ 保持 deferred(保审批) + 去重 @审批人/提单人
```

- **职责分离**：
  - 同仓 `BatchInfo` 继续只处理单仓库共享 `prod` 与 CI 流水线的合批；
  - 跨仓依赖以有向边 `DepSpec` 建在各 MR 自己的签名 `PanelState` 中，由单进程 `Orchestrator` 做跨仓读取、守卫与事件驱动唤醒；
  - 各仓流水线与故障域彻底隔离，上游或下游任一侧失败不传染对方状态。

## 2. 核心数据结构与契约

### 2.1 `panel.ts`

```typescript
/** 前置单放行里程碑: deployed = 上游部署校验通过(observing/done); done = 观察期通过(done) */
export type DepMilestone = "deployed" | "done";

/** 一条跨仓前置依赖 */
export interface DepSpec {
	/** 受管仓库路径,如 `digital-ai-projects/acme-ai-sprite` */
	project: string;
	/** 上游 MR 编号 */
	iid: number;
	/** 放行节点,缺省为 deployed */
	until: DepMilestone;
	/** 一句话简短原因 */
	reason: string;
}

// PanelState 新增可选字段(全部可选,向后兼容旧状态):
dependsOn?: DepSpec[];
waitDeps?: DepSpec[];
resumed?: {
	actorName: string;
	at: string;
	reason: string;
	/** 审批人本次提前恢复时豁免的前置单键(`project#iid`),防止合并前守卫重复挂起 */
	waivedDeps?: string[];
};
```

- **唯一键规范**：`depKey(project, iid) = "${project}#${iid}"`（用于去重、面板勾选键、豁免与告警去重）。
- **面板渲染**：
  - 当 `state.status === "deferred" && (state.wait || state.waitDeps?.length)` 时，状态标题显示 `⏳ 等待条件`。
  - 当 `state.dependsOn && state.dependsOn.length > 0` 时，紧跟在「发布的 job」区下方渲染：
    ```markdown
    **前置依赖**(批准前作者、白名单成员或审批人可取消勾选移除;新增或调整请通过评论/钉钉 @上线助手)
    - [x] `acme-ai-sprite!1657`(部署校验通过):前端需先支持半屏打开 <!-- ra:dep:digital-ai-projects/acme-ai-sprite#1657 -->
    ```
- **面板解析（`parseTicks`）**：
  - `PanelTicks` 新增 `deps: Map<string, boolean>`，行尾正则扩展识别 `dep:([^\s#]+#\d+)`。
  - 仅识别状态里已存在的 `dependsOn` 键；面板里手写新 `ra:dep:` 行在 `transition.ts` 中被忽略。

### 2.2 `transition.ts`

- 在 `decide()` 中计算 `nextDeps = resolveSelectedDeps(state.dependsOn, ticks)`（按原序保留未取消勾选的项；未出现在面板中的旧项保留，防止旧面板误删）。
- `depChanged` 判定：长度或键序列与 `state.dependsOn` 不同。
- 授权与状态守卫：
  - 允许 `canPrepare || isApprover`（MR 作者、白名单成员或审批人）；
  - 只允许在 `pending_confirm` 或 `pending_approval` 状态调整，否则拒绝复位；
  - 在 `pending_approval` 状态移除前置依赖时，清空 `confirmed`、退回 `pending_confirm` 并清空 `approval` 通知键（与修改 job 一致），防止绕过确认人/审批人重确认。

### 2.3 `agent/tools.ts` & `agent/prompts.ts`

1. **`release_report_analysis` 扩展**：
   - 新增可选参数 `dependsOn?: Array<{ project: string; iid: number; until?: "deployed" | "done"; reason: string }>`。
2. **新增工具 `release_wait_mr`**（注册于 `pre-merge`、`pre-deploy`、以及有权限的审批人对话）：
   - 参数：`deps: Array<{ project: string; iid: number; until?: "deployed" | "done"; reason: string }>`（至少 1 项）、`reason: waitReason`、`recovery?: waitRecovery`。
   - 效果：校验并登记 `waitDeps` 进入 `deferred`（`pre-merge` 同时写入 `dependsOn` 供面板与值班台展示、退出当前同仓批次；`pre-deploy` 作用于合并后整批）。
3. **新增工具 `release_set_deps`**（注册于人类对话中）：
   - 权限边界：
     - 未合并且未批准（`pending_confirm` / `pending_approval` / `blocked`）：作者、白名单成员、审批人可用（`pending_approval` 修改后退回 `pending_confirm`）；
     - 已批准未合并（`queued` / `deferred`）：仅审批人可用；
     - 已合并（`mergeCommitSha` 存在）：不注册。
   - 参数：`deps: Array<{ project: string; iid: number; until?: "deployed" | "done"; reason: string }>`（传空数组表示清空全部前置依赖）、`reason: string`。
4. **`prompts.ts` 更新**：
   - `analyze` / `pre-merge` 阶段提示补充跨仓依赖原则：
     - `analyze` 仅当已知事实中可见已存在的受管仓库上游 `prod` MR 时才填 `dependsOn`；上游未提 MR 时只写 `checks(warn)` 与 `risks`。
     - `pre-merge` / `pre-deploy` 需等其它受管仓库 MR 先上线时，优先用 `release_wait_mr`（默认 `until="deployed"`），不要提前合入 `prod` 或用 `release_wait_until` 写 shell 轮询 ACK。
     - `WAIT_RULE` 补充 `release_wait_mr`。
   - `SYSTEM_PROMPT` / `StageRun` 注册 `release_wait_mr` 与 `release_set_deps` 的 `STAGE_CONCLUSION_TOOLS`（`release_wait_mr` 属阶段结论工具，调完即可收尾；`release_set_deps` 仅用于对话）。

### 2.4 `orchestrator.ts` 核心流程与不变式

1. **受管仓库归一化与防环校验（`normalizeAndValidateDeps`）**：
   - `project` 支持完整路径（如 `digital-ai-projects/acme-ai-sprite`）或唯一短仓名（如 `acme-ai-sprite`），解析映射到 `config.projects` 中的规范路径；不在受管列表直接抛错。
   - `iid` 必须为正整数，且禁止等于当前 MR 自身 `(project.path, mr.iid)`。
   - 按 `depKey` 去重保序，同一 `(project, iid)` 冲突时保留更严格的 `done`。
   - 调用 `gitlab.getMergeRequest(depProject.path, dep.iid)` 核验目标 MR 真实存在（不存在直接抛错交给模型/对话修正）。
   - **环依赖检测（`detectDepCycle`）**：从每个新增目标出发 DFS 沿目标的 `dependsOn` 与 `waitDeps`（优先读缓存，缺失时按需加载）遍历；一旦回到当前 `(project.path, mr.iid)`，抛错并列出完整环路径（如 `存在循环依赖: acme-ai-platform!1123 → acme-ai-sprite!1657 → acme-ai-platform!1123`）。
   - `analyze` 阶段对 AI 上报的 `dependsOn` 做容错校验：合法且不成环的写入 `state.dependsOn`，非法条目跳过并记录一条 `warn` 检查项，避免单条误报导致整个分析崩溃。
2. **跨仓活跃 MR 事实注入（`crossRepoActiveFacts`）**：
   - 在 `analyze` 与 `pre-merge` 开始前，收集其它受管仓库的活跃 `prod` MR（`opened` 且非草稿，以及带 `in_progress` 标签的已合并上线中 MR，从当前 `this.states` 或轻量 GitLab 列表取）。
   - 用 `extractWorkorderIids` 提取当前 MR 与其它仓 MR 的关联工单编号；命中相同工单号的排在最前并标注 `[同工单 #xxx]`；总条数限制（如最多 15 条）控制上下文长度。
3. **合并前代码层依赖守卫（`runBatch`）**：
   - 在 `runBatch` 第 3 步（`ancestorDeps` 检查之后、`stepMerge` 之前），对 `state.dependsOn` 中未被 `state.resumed?.waivedDeps` 豁免的依赖逐项调用 `evaluateDependencies()`：
     - 全部满足 → 正常进入 `stepMerge`；
     - 存在未满足项 → 直接调用 `postponeForDeps(project, [mr.iid], unmet, ...)` 挂起为 `deferred`（`batch: undefined`，不合并进 `prod`，不进入 `inflightList`，不阻塞同仓其它无关 MR！），加入 `dropped` 列表继续处理同批其它无依赖成员。
4. **前置单达标与异常判定（`evaluateDependencies`）**：
   - 对每条 `DepSpec` 加载上游 MR 与 `PanelState`：
     - `satisfied`：`until === "deployed"` 时 `state.status === "observing" || state.status === "done"`；`until === "done"` 时 `state.status === "done"`。
     - `abnormal`：
       - `mr.state === "closed"` → `reason: "已关闭"`
       - `state?.status` 为 `failed` / `blocked` / `rejected` → 对应中文状态
       - `mr.state === "merged"` 且 `!state` → `reason: "已手工合并但无上线助手记录,需人工确认"`
     - `pending`：其余（`opened`、未分析、`pending_confirm`、`pending_approval`、`queued`、`merging`、`deploying`、以及 `until === "done"` 时的 `observing`）。
5. **事件驱动秒级唤醒（`wakeDependents`）**：
   - `Orchestrator` 新增内存索引/集合：
     - `depWakePending = new Set<string>()`（记录收到上游事件、需在下一轮 `runProject` 立即检查的下游 `project#iid`）；
     - `depAlerted = new Map<string, string>()`（记录已就某上游异常态发过通知的指纹，避免同状态重复发群消息；上游状态变化或离开 `deferred` 时清理）。
   - 在 `persist()` 写回成功后，若 `previous?.status !== next.status` 且 `next.status` 属于 `["observing", "done", "failed", "blocked", "rejected"]`：
     - 同步调用 `this.wakeDependents(project.path, mr.iid)`（轻量内存扫描 `this.states`，不占用 `this.lock`）：找到所有 `status === "deferred"` 且 `waitDeps` 包含 `(project.path, mr.iid)` 的下游单，将其加入 `this.depWakePending`，清除 `this.nextWaitCheck`，并调用 `this.enqueueRelease(downstreamProject)`。
   - 在 `onMergeRequestEvent` 收到 `mr.state === "closed"` 时同样调用 `this.wakeDependents(project.path, mr.iid)`。
   - 在 `runProject()` 的 `due` 筛选中，将 `this.depWakePending.has(key)` 视为立刻到期（`due`）；进入 `resumeDue()` 后先清 `depWakePending`：
     - 若 `state.waitDeps?.length`：调用 `evaluateDependencies()`：
       - 全部 `satisfied` → 清空 `waitDeps`、`deferUntil`、`recovery`、`depAlerted` 及 `notified` 中的 `deferred`，状态切回 `mergeCommitSha ? "deploying" : "queued"`，结果行 `▶️ 前置单已就绪(...),继续上线`。
       - 存在 `abnormal` → 若异常指纹与 `depAlerted` 不同，则更新面板 `result` / `recovery` 并发送 `deferred` 群通知（`@审批人` + 提单人），记入 `depAlerted`；保持 `deferred`（保留 `approved` 不变），设 10 分钟兜底检查时间。
       - 仅 `pending` → 保持 `deferred`，仅更新内存 `nextWaitCheck = now + 10 min`（不改写 MR 描述刷备注）。
6. **`manualResume` 豁免联动**：
   - 审批人调用 `release_resume` 恢复带有 `waitDeps` 的单子时：
     - 清空 `waitDeps`、`deferUntil`、`recovery`、`depAlerted`；
     - 将被等待的 `depKey` 列表写入 `resumed.waivedDeps`；
     - `runBatch` 合并前守卫跳过 `resumed.waivedDeps` 中的项，避免审批人刚放行又被代码守卫立刻重新推迟。
7. **`evidence` 追踪**：
   - `EVIDENCE_TOOLS` 加入 `release_wait_mr`，值班台诊断框「查看依据」可直达该工具调用。

### 2.5 通知、状态页与前端值班台

1. **`notify.ts` & `orchestrator.ts`（`cardReason` / `message`）**：
   - `cardReason`：若 `state.dependsOn?.length`，在摘要要点中附加 `🔗 前置依赖: <short>!<iid>(部署通过|观察完成)`。
   - `activity.ts`：`describeToolCall` 新增 `release_wait_mr` 与 `release_set_deps` 的目标摘要。
2. **`status-page.ts` & `ReleaseOverview`**：
   - `ReleaseOverview` 新增 `dependsOn?: DepSpec[]`、`waitDeps?: DepSpec[]`、`workorders?: number[]`。
   - `describe()` 从作者原始描述（`extractPanel(mr.description).rest`）按 `config.workorders` 提取 `workorders`。
   - `/api/state` 与 `FileReleaseArchive` 自动透传（向后兼容旧快照）。
3. **前端 `ui/assets/`**：
   - `data.js`：`release()` 透传 `dependsOn`、`waitDeps`、`workorders`。
   - `view.js`：
     - `toolIcons` / `toolTitles` 补齐 `release_wait_mr`、`release_set_deps`；
     - 新增 `releaseChain(r)`：汇总显式上游（`dependsOn` ∪ `waitDeps`）、显式下游（其它 `releases` 中引用 `r` 的单子）、以及未建显式边的跨仓同工单 MR。
   - `app.js` + `app.css`：
     - **左侧任务卡片**：保留「需要处理 / 自动执行」两栏分组，在 `.task-repo` 行末/下方按需渲染紧凑依赖徽标（`等 sprite!1657` / `下游 platform!1123`）。
     - **右侧详情页**：在 `diagnosis(r)` 下方新增 `chainCard(r)`（仅当存在上下游依赖或跨仓同工单关联时显示）：横向串联 `[上游前置单] → [当前单] → [下游等待单]`，每节点含仓库图标、`<短仓>!<iid>`、里程碑与状态徽章，点击跳转 `#mr/<key>`；存在跨仓同工单未显式建边 MR 时在下方补一行 `同工单 #xxx 跨仓关联：...`。
     - **「MR 信息」弹窗 & `jobsPanel`**：展示已声明的 `dependsOn` 与当前 `waitDeps`。

## 3. 兼容性、风险与回滚

- **向后兼容**：`PanelState`、`ReleaseOverview`、`FileReleaseArchive` 所有新增字段均可选；旧状态、旧面板、旧快照零迁移直接兼容。
- **循环依赖与重复唤醒防护**：工具层与分析层均执行 DFS 防环；`enqueueRelease` 天然幂等去重；`persist` 仅在状态真正变化时触发 `wakeDependents`；异常告警按 `(downstream, dep, status)` 去重不刷屏。
- **跨仓 `reconcile` 冷启动**：启动时 `reconcile()` 先遍历全部 `config.projects` 加载所有 `open` + `merged(in_progress)` MR 状态写入 `this.states`，再统一触发 `enqueueRelease`，确保冷启动时 `wakeDependents` 和 `resumeDue` 均能拿到完整跨仓状态。
- **回滚策略**：纯应用内增量改动（无外部 schema / ConfigMap 破坏性变更），回滚只需重新部署上一版镜像；面板中的旧新增字段在回滚后若遇到无法识别的 `ra:dep:` 勾选框会被旧版 `parseTicks` 自动忽略。
