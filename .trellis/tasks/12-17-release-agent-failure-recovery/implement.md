# Implementation Plan: release-agent 失败单可见性、打包自愈与重试上线

## 1. 有序实施清单

### Step 1: GitLab 客户端与打包瞬态判定（基础层）
- [ ] `apps/release-agent/src/gitlab.ts`：在 `ReleaseGitlab` 与 `createReleaseGitlab` 实现 `retryJob(project, jobId)` 与 `getJobTrace(project, jobId, maxBytes?)`。
- [ ] `apps/release-agent/src/checks.ts`：
  - `packageState` 对同名 job 取最新 `id`，在 `package`/`build` 阶段失败时返回 `failedJob`；
  - 新增纯函数 `isTransientPackageError(trace: string): boolean`（去 ANSI、匹配末尾 8000 字符的瞬态网络/镜像仓/Runner 特征）。
- [ ] `apps/release-agent/src/__tests__/checks.test.ts` & `fixtures.ts`：补齐 `fakeGitlab` 的 `retryJob`/`getJobTrace` 支持，新增 `packageState`（含同名 job 重试后新 job 覆盖旧失败 job）与 `isTransientPackageError` 正反例单测。

### Step 2: 面板勾选与纯函数状态流转（协议层）
- [ ] `apps/release-agent/src/panel.ts`：
  - `PanelTicks` 新增 `retryDeploy` / `resolveFailed`；`parseTicks` 解析 `ra:retry-deploy`、`ra:resolve-failed`；
  - `PanelState` 新增可选 `retryPackageOnDeploy?: boolean`；
  - `renderPanel` 在已合并 `failed` 且已批准（非 `mergeOnly`）状态下渲染「重试上线」与「标记已人工处理」勾选框。
- [ ] `apps/release-agent/src/transition.ts`：
  - `Decision` 新增 `retryDeploy` 与 `resolveFailed` 分支；
  - `decide()` 校验权限（`retryDeploy`: 作者/白名单/审批人；`resolveFailed`: 仅审批人）、禁止 `failed` 状态改 job、保持单次单动作守卫。
- [ ] `apps/release-agent/src/__tests__/panel.test.ts` & `transition.test.ts`：补充渲染/解析/权限拒绝/合法流转单测。

### Step 3: 编排层自愈、7 天失败可见性与受鉴权重试/收口（核心层）
- [ ] `apps/release-agent/src/orchestrator.ts`：
  - `overview()` 补查 `merged + labels: config.labels.failed`，去重并按 7 天窗口决定是否纳入 `current` 列表；
  - `waitForPackage` 接入瞬态自愈（单 job 最多重试 2 次 + `retriedJobIds` 去重 + 活动事件/面板进度更新）与 `allowInitialManualRetry`（人工触发「重试上线」时对失败打包 job 主动 `retryJob` 一次）；
  - 实现 `guardedRetryDeploy`（同批 `failed` 成员一并恢复到 `deploying`，保留 `played`/`playedPipelines`/`approved`/`mergeCommitSha`，设 `retryPackageOnDeploy: true` 并唤醒上线线）与 `guardedResolveFailed`（同批 `failed` 成员转 `done`、摘 `failed` 标打 `done` 标、触发工单打标与跨仓下游唤醒）；
  - 在 `handleEvent` 分发 `retryDeploy` / `resolveFailed` 决策；在 `handleHumanTurn` 为已合并 `failed` 单按角色注册 `release_retry_deploy` / `release_resolve_failed`。
- [ ] `apps/release-agent/src/agent/tools.ts` & `prompts.ts`：注册 `release_retry_deploy` 与 `release_resolve_failed` 工具并同步角色权限提示。
- [ ] `apps/release-agent/src/__tests__/orchestrator.test.ts`：补充 7 天窗口 `overview()`、`waitForPackage` 瞬态自动重试成功/达上限失败/非瞬态不重试/人工重试拉起打包、面板与对话 `retryDeploy`/`resolveFailed` 权限与防重点击、工单打标与下游唤醒全链路单测。

### Step 4: 值班台与会话历史前端修复（展示层）
- [ ] `apps/release-agent/ui/assets/view.js`：补充 `release_retry_deploy` / `release_resolve_failed` 工具图标与中文标题。
- [ ] `apps/release-agent/ui/assets/app.js`：
  - 修正 `historyRow` 中 `evidenceFlag`，在 `r.status === "failed"` / `"blocked"` 且为最近会话时不再依赖 `r.evidence` 非空即可显示红标；
  - 新增会话历史综合状态归类：关联上线单最终 `failed` 的最近会话在表格状态列展示红色「上线失败」、并计入 30 天柱状图与状态筛选的「失败」桶，彻底消除「失败单全绿 + 失败 0」误导。
- [ ] `apps/release-agent/src/__tests__/status-page.test.ts`：补充失败单在值班台左侧「需要处理」展示与在「会话历史」正确归类为红色失败的回归单测。

### Step 5: 规范同步与全量验证
- [ ] 更新 `.trellis/spec/flower-release-agent/backend/release-contracts.md`（同步 `overview` 7 天失败可见性、`retryJob`/`getJobTrace`、打包瞬态自愈、`ra:retry-deploy`/`ra:resolve-failed` 与对应对话工具契约）。
- [ ] 如用户确认，同步清理 `xhgj-release-agent` 仓库中已本地删除的 `specs/general/recheck-overlapping-mr-after-resume.md`，并按需微调 `specs/platform/prod-shared-package-gate.md` 第 3 条措辞。

## 2. 验证命令

```bash
cd /root/project/flower
npm run build --workspace @flower-ai/flower-release-agent
npm run typecheck
npx biome check apps/release-agent
npm run test --workspace @flower-ai/flower-release-agent
```

## 3. 风险点与回滚点

- **高风险点 1（GitLab `listPipelineJobs` 重试后同名旧 job 残留）**：必须在 `checks.ts` 按 `job.name` 取最大 `job.id` 后再判状态，并用单测显式验证重试返回新 jobId 时不会误读旧 failed job。
- **高风险点 2（合批成员部分已点 job 后失败重试）**：`guardedRetryDeploy` 必须严格保留 `played` / `playedPipelines` 和全部批内成员，防止重复点击已成功的 `deploy-submit-*`。
- **回滚点**：单任务代码全部收敛在 `apps/release-agent/` 与 `.trellis/spec/flower-release-agent/`，可随时单提交回滚并重跑 `deploy.sh`。
