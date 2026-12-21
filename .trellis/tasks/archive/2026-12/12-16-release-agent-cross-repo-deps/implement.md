# Implementation Plan — release-agent 跨仓依赖编排与依赖链视图

## Ordered Checklist

### Phase 1：面板数据结构、勾选解析与状态流转
- [x] 1. `apps/release-agent/src/panel.ts`
  - 新增 `DepMilestone`、`DepSpec`、`depKey()`、`formatDepShort()` 辅助函数。
  - `PanelState` 新增可选 `dependsOn?: DepSpec[]`、`waitDeps?: DepSpec[]`；`resumed` 新增可选 `waivedDeps?: string[]`。
  - `PanelTicks` 新增 `deps: Map<string, boolean>`；`parseTicks()` 扩展解析 `<!-- ra:dep:<project>#<iid> -->`。
  - `renderPanel()`：当 `waitDeps` 非空且 `deferred` 时状态显示 `⏳ 等待条件`；当 `dependsOn` 非空时在 job 区下方渲染「前置依赖」勾选区。
- [x] 2. `apps/release-agent/src/transition.ts`
  - 实现 `resolveSelectedDeps()`：仅允许取消勾选已存在的 `dependsOn`（忽略手写伪造键）。
  - 在 `decide()` 中支持 `canPrepare || isApprover` 在 `pending_confirm` / `pending_approval` 下移除前置依赖（`pending_approval` 下变更清空 `confirmed` 退回 `pending_confirm`）。

### Phase 2：Agent 工具、提示词与活动摘要
- [x] 3. `apps/release-agent/src/agent/tools.ts` & `apps/release-agent/src/agent/session.ts` & `apps/release-agent/src/activity.ts`
  - `AnalysisReport` 与 `release_report_analysis` schema 新增可选 `dependsOn` 数组。
  - `StageHandlers` 与 `createReleaseTools` 新增 `waitMr`（`release_wait_mr`）与 `setDeps`（`release_set_deps`）。
  - `session.ts` 将 `release_wait_mr` 加入 `STAGE_CONCLUSION_TOOLS`。
  - `activity.ts` 的 `describeToolCall` 支持 `release_wait_mr` 与 `release_set_deps`。
- [x] 4. `apps/release-agent/src/agent/prompts.ts`
  - 更新 `WAIT_RULE`、`analyze`、`pre-merge`、`pre-deploy` 及 `chat` 引导文案：说明跨仓活跃 MR 事实、分析期声明规则、合并前优先 `release_wait_mr` 及对话调整 `release_set_deps`。

### Phase 3：编排器跨仓守卫、防环、事件驱动唤醒与通知
- [x] 5. `apps/release-agent/src/orchestrator.ts`
  - `EVIDENCE_TOOLS` 加入 `release_wait_mr`；`stamp()` 清理离开 `deferred` 时的 `waitDeps`（保留 `dependsOn`）。
  - 实现 `normalizeAndValidateDeps()`、`detectDepCycle()`、`evaluateDependencies()`、`crossRepoActiveFacts()`。
  - `analyze()` 与 `applyChatAnalysis()`：注入跨仓活跃 MR 事实；校验并保存 `report.dependsOn`（异常项降级为 `warn`）。
  - `runBatch()`：在 `stepMerge` 前检查未被 `resumed.waivedDeps` 豁免的 `dependsOn`，未满足时挂起为 `deferred`（退出本批不阻塞同仓其它单）；`stepMerge` 注册 `waitMr` 并注入最新跨仓活跃 MR 事实；`stepDeploy` 注册 `waitMr`。
  - `waitMr()` / `postponeForDeps()` / `resumeDue()`：零模型消耗复核 `waitDeps`，达标立即恢复，上游异常保持 `deferred` 并去重通知 `@审批人` 与提单人，进行中仅内存刷新兜底检查时间。
  - `wakeDependents()`：接入 `persist()` 状态变更（`observing` / `done` / `failed` / `blocked` / `rejected`）与 `onMergeRequestEvent`（`closed`），事件驱动秒级唤醒下游；`reconcile()` 先预热全部仓状态再唤醒队列。
  - `manualResume()`：豁免 `waitDeps` 并记录 `resumed.waivedDeps`。
  - `guardedSetDeps()`：在人类对话按角色与阶段注册 `release_set_deps`。
  - `cardReason()` / `describe()` / `analysisFacts()` / `nextStep()`：补齐前置依赖与 `workorders` 透出。

### Phase 4：值班台 UI 与样式
- [x] 6. `apps/release-agent/ui/assets/data.js`、`view.js`、`app.js`、`app.css`
  - `data.js` 透传 `dependsOn`、`waitDeps`、`workorders`。
  - `view.js` 补齐新工具图标/标题并实现 `releaseChain(r)`。
  - `app.js` & `app.css`：左侧任务卡片增加紧凑依赖徽标（保留原两栏分组）；右侧详情页增加可点击跳转的「关联发布链」卡片（上游 → 当前 → 下游 + 跨仓同工单关联）；弹窗与任务面板补全依赖展示。

### Phase 5：测试与契约文档
- [x] 7. 补充全面单元测试
  - `apps/release-agent/src/__tests__/panel.test.ts`：前置依赖渲染、解析、往返签名与旧状态兼容。
  - `apps/release-agent/src/__tests__/transition.test.ts`：作者/白名单/审批人取消勾选前置依赖、`pending_approval` 回退、无关成员拒改、伪造 `ra:dep:` 忽略。
  - `apps/release-agent/src/__tests__/orchestrator.test.ts`：跨仓活跃 MR 事实注入、`analyze` 声明与防环过滤、`runBatch` 合并前守卫不阻塞同仓无依赖 MR、`observing`/`done` 事件驱动秒级唤醒、`until="done"` 精确等待、上游 `failed`/`blocked`/`rejected`/`closed` 保持 `deferred` + 去重通知 + 修复后自动唤醒、`release_wait_mr` / `release_set_deps` 权限与防环、`release_resume` 豁免不重复推迟、重启 `reconcile()` 恢复、钉钉卡片含前置依赖。
  - `apps/release-agent/src/__tests__/status-page.test.ts`：`/api/state` 输出 `dependsOn`、`waitDeps`、`workorders` 以及 `activity.ts` 新工具摘要。
- [x] 8. 更新契约文档 `.trellis/spec/flower-release-agent/backend/release-contracts.md` 新增「跨仓依赖编排与依赖链视图」章节。

## Validation Commands

```bash
npm run build --workspace @flower-ai/flower-release-agent
npx tsc --noEmit -p apps/release-agent/tsconfig.json
npx biome check apps/release-agent
npm run test --workspace @flower-ai/flower-release-agent
```

## Risky Files & Rollback Points

- **高关注文件**：`apps/release-agent/src/orchestrator.ts`（合并循环、推迟/恢复与事件唤醒核心状态机）、`apps/release-agent/src/panel.ts` 与 `transition.ts`（签名状态与权限边界）。
- **回滚点**：单提交粒度落在 `apps/release-agent/` 与 `.trellis/`；无外部存储结构变更，出问题可直接回滚镜像并 `git revert`。
