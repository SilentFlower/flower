# Brief — release-agent 失败单可见性、打包自愈与重试上线

## Goal

- 补齐 `apps/release-agent` 上线失败闭环：让失败单在值班台与会话历史清晰可见、为打包瞬态基础设施故障提供有限次自动重试自愈，并为已合并的 `failed` 单据提供受鉴权的重试上线与人工收口入口。

## Scope

- **失败单可见性**：`src/orchestrator.ts`（`overview()` 拉取近 7 天 `failed` 已合并单）与 `ui/assets/app.js`（会话历史红标不依赖 `evidence`、将关联上线失败的最近会话归入失败展示与统计）。
- **打包瞬态自愈**：`src/gitlab.ts`（新增 `retryJob`、`getJobTrace`）、`src/checks.ts`（`packageState` 同名 job 取最新 ID 并返回 `failedJob`、新增 `isTransientPackageError`）与 `src/orchestrator.ts`（`waitForPackage` 受限自动重试）。
- **受鉴权重试与人工收口**：`src/panel.ts`（`ra:retry-deploy`、`ra:resolve-failed`）、`src/transition.ts`、`src/orchestrator.ts`（`guardedRetryDeploy`、`guardedResolveFailed`）、`src/agent/tools.ts` / `prompts.ts`（`release_retry_deploy`、`release_resolve_failed`）、`ui/assets/view.js` 与 `.trellis/spec/flower-release-agent/backend/release-contracts.md`。

## Non-Goals

- 不在无登录只读的值班台 `/` 直接添加写操作按钮；所有写动作继续走 GitLab MR 面板勾选与经核验身份的对话通道。
- 不自动重试非幂等的 `deploy-submit-*` 部署 job，也不改动业务仓库自身 CI DAG 或 k3s 节点网络（相关网络/CI 优化独立处理；本轮仅在 `release-agent` 层兜底自愈与恢复）。

## Technical Overview

- **可见性链路**：`overview()` 并行/补充拉取 `state: "merged"` + `labels: config.labels.failed`，对进入 `failed` 不超过 7 天的单据返回 `current: true`，自动落入值班台左侧「需要处理」；前端会话历史通过关联上线单状态判断，将 `r.status === "failed"` 的最近会话在表格状态列展示为红色「上线失败」并计入 30 天失败统计，不再只因复盘 `retro` 成功而显示全绿。
- **打包自愈链路**：`waitForPackage` 每次轮询按 `packageState` 同名取最大 `job.id` 判定；遇到 `package`/`build` 阶段 `failed` 时，拉取末尾 trace 经 `isTransientPackageError` 匹配瞬态网络/镜像仓/Runner 错误，命中且该 job 名本轮重试 `< 2` 次则调 `retryJob` 并继续等待；人工触发「重试上线」进入 `deploying` 时，首次允许对最新流水线上失败的打包 job 主动 `retryJob` 一次。
- **重试与收口链路**：MR 面板勾选 `ra:retry-deploy` / `ra:resolve-failed` 与人类对话工具共用 `guardedRetryDeploy` / `guardedResolveFailed`，保留既有 `approved`、`mergeCommitSha`、`played`、`playedPipelines` 与批内成员，避免重复点击已成功的部署 job。

## Context & Decisions

- 根因锚点：`orchestrator.ts:585-589` 漏查 `labels.failed`、`app.js:889-892` 仅按 `r.evidence?.sessionId` 渲染失败红标、`checks.ts:238-243` 与 `orchestrator.ts:1991-2007` 遇打包失败立即终结、`panel.ts:491-495` 仅对未合并单提供 `ra:recheck`。
- **【关键决定】打包自愈仅针对瞬态基础设施错误，单 job 最多自动重试 2 次。** 拉取失败 job 末尾 trace 命中网络/镜像仓/Runner 瞬态特征才重试，编译或单测等确定性错误及读取 trace 失败时直接转 `failed`，避免在真代码错误上浪费打包时间。
- **【关键决定】近 7 天未收口 `failed` 单留在值班台「需要处理」，支持「重试上线」和「标记已人工处理」退出。** 超过 7 天的历史失败单自动退居归档不占左侧栏；已随后续单上线或人工在 GitLab 发完的失败单可经审批人收口为 `done`。
- **【重要限制】权限分层：`重试上线` 开放给审批人、MR 作者与白名单成员，但严禁改选 job；`标记已人工处理` 仅审批人可操作。** 重试严格复用原已签字批准的 job 集合与 `played`/`playedPipelines` 防重守卫，无法借重试绕过审批或重复点击已成功的部署 job。

## Risks

- **【交付风险】GitLab 重试打包 job 后若列表残留同名旧 `failed` job，可能引发误判或重复重试。** 必须在 `checks.ts` 按 `job.name` 取最大 `job.id` 并在 `waitForPackage` 按 `retriedJobIds` 去重，补齐专项单测验证。
- **【交付风险】合批场景下部分 job 已点击成功后再失败重试，若状态恢复不完整可能导致重复点击或漏掉同批成员。** `guardedRetryDeploy` 须原样保留 `played` / `playedPipelines` 并同步恢复同批失败成员，单测覆盖多成员部分已点后重试路径。

## Acceptance

- 7 天内已合并 `failed` 单展示在值班台左侧「需要处理」，超过 7 天自动退出；「会话历史」对 `evidence: null` 的失败单稳定显示红色「上线失败」并在 30 天图例/筛选中准确计入失败。
- `waitForPackage` 对命中瞬态 trace 的失败打包 job 最多自动重试 2 次并在成功后继续部署；对非瞬态错误、trace 失败、`canceled` 或超次失败准确转 `failed`。
- 已合并 `failed` 单面板展示 `ra:retry-deploy` 与 `ra:resolve-failed`，权限与防重点击守卫全部生效；审批人收口后转 `done`、摘 `failed` 标、打关联工单标并唤醒跨仓下游单；对话工具 `release_retry_deploy` / `release_resolve_failed` 行为一致。
- `npm run build --workspace @flower-ai/flower-release-agent`、`npm run typecheck`、`npx biome check apps/release-agent` 与 `npm run test --workspace @flower-ai/flower-release-agent` 全部通过，且同步更新 `.trellis/spec/flower-release-agent/backend/release-contracts.md`。

## Next Step

- 确认 Brief 后运行 `task.py start .trellis/tasks/12-17-release-agent-failure-recovery` 并进入 Phase 2 实现（Step 1: `gitlab.ts` 与 `checks.ts`）。
