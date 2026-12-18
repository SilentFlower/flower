# release-agent 失败单可见性、打包自愈与重试上线

## Goal

补齐 `apps/release-agent` 上线失败闭环的三项能力：
1. 修复已合并 `failed` 上线单从值班台左侧「需要处理」消失、以及在「会话历史」里误显为全绿成功/漏显红色「上线失败」徽标的问题；
2. 为 `prod` 流水线 `package` / `build` 阶段因基础设施瞬态故障导致的失败增加自动重试自愈，避免网络/ARP/镜像仓偶发抖动直接判死整单；
3. 为已合并且进入 `failed` 状态的上线单提供受鉴权的「重试上线」与「标记已人工处理」入口，严守既定审批与防重点击守卫。

## Background

2026-12-17 `xhgj-ai-platform!1139` 与 `!1140` 合并进 `prod` 后，因 `k3s-woker-201` 到内网 Harbor `192.168.27.236` ARP 丢包触发 `package-agent-runtime` 3 秒 `no route to host`，暴露出三处工程缺口：
- **可见性缺陷**：`apps/release-agent/src/orchestrator.ts:585-589` 的 `overview()` 查已合并 MR 时仅传 `labels: config.labels.in_progress`，漏查 `config.labels.failed`，导致失败单在 `status-page.ts:254-258` 退回归档并标记 `current: false`，触发 `ui/assets/data.js:99` 将其从值班台左侧「需要处理」过滤掉（尽管 `ui/assets/view.js:23` 的 `needsHelp` 已含 `"failed"`）。同时 `status-page.ts:607-612` 按最后一次 AI 会话状态判定 `s.status = "done"`（复盘 `retro` 跑完即为绿色「已完成」），且 `ui/assets/app.js:889-892` 仅在 `r.evidence?.sessionId === s.sessionId` 时显示红标，导致确定性代码失败（`evidence: null`）在会话历史里完全看不出上线失败。
- **打包零自愈**：`apps/release-agent/src/gitlab.ts:62-89` 缺少 `retryJob` 与 `getJobTrace`；`apps/release-agent/src/checks.ts:238-243` 与 `orchestrator.ts:1991-2007` 的 `waitForPackage` 见到任意 `package`/`build` job 为 `failed` 即刻判整单 `failed`。
- **无恢复入口**：值班台 `/` 为无登录只读页不放置写按钮；`apps/release-agent/src/panel.ts:209,491-495` 仅对未合并 `blocked`/`rejected` 提供 `<!-- ra:recheck -->`，已合并的 `failed` 单在 MR 面板与 `/ra` 对话中均无重试或人工收口入口。

## Requirements

### R1. 失败单在值班台与会话历史的可见性

1. **值班台「需要处理」展示近 7 天未收口 `failed` 单**：
   - `orchestrator.ts` 的 `overview()` 查询已合并 MR 时，除 `config.labels.in_progress` 外同时查询 `config.labels.failed`（按 MR iid 去重）；
   - 仅保留进入 `failed`（`since` 或 `state.failedAt` / MR 面板状态时间）在 **7 天内**的未收口失败单为 `current: true`，避免历史陈年失败单永久占满值班台左侧「需要处理」；超过 7 天仍在归档中可查但不再占左侧活跃列表。
2. **「会话历史」准确暴露上线失败/拦截结果**：
   - 修复 `ui/assets/app.js:889-892`：对关联上线单 `r.status === "failed"` 或 `r.status === "blocked"` 的最近主协调/合批会话，即使 `r.evidence` 为空（确定性代码失败或硬规则拦截），也在标题旁稳定展示红色「上线失败」/「MR 已拦截」徽标；
   - 在会话历史列表、顶部图例统计与状态筛选中清晰区分/呈现「上线失败」状态（或引入独立上线结果徽标并修正顶部汇总，避免上线失败单在会话历史仅显绿色 `已完成` 且顶部统计 `失败 0` 误导值班人）。

### R2. 打包阶段瞬态故障自动自愈

1. **GitLab 客户端补齐最小写/读接口**：
   - `gitlab.ts` 的 `ReleaseGitlab` 新增 `retryJob(project, jobId): Promise<Job>`（调用 `POST /projects/:id/jobs/:job_id/retry`，写请求不自动网络重试）与 `getJobTrace(project, jobId): Promise<string>`（调用 `GET /projects/:id/jobs/:job_id/trace`，返回原始文本，截取末尾有界字节）。
2. **瞬态基础设施错误判定与受限自动重试**：
   - `checks.ts` 新增纯函数 `isTransientPackageError(trace: string): boolean` 与返回失败 job 信息的 `packageState`（保留失败 `job` 的 `id` / `name` / `status`）；
   - 瞬态特征覆盖：网络与镜像仓连通故障（`no route to host`、`i/o timeout`、`connection reset by peer`、`connection refused`、`TLS handshake timeout`、`unexpected EOF`、`dial tcp` 超时、HTTP `502`/`503`/`504`、`Too Many Requests`/`429`、`runner system failure`、`Cannot connect to the Docker daemon`、`context deadline exceeded`）；
   - `waitForPackage` 检测到 `package`/`build` 阶段 job 状态为 `failed` 时：
     - 拉取该 job 末尾 trace（读取 trace 异常或为空时保守视为非瞬态，不重试）；
     - 仅命中 `isTransientPackageError(trace)` 且**该 job 名在本轮等待中自动重试次数 `< 2`**（单 job 最多自动重试 2 次）时，调用 `retryJob(project, failedJob.id)`，记录活动事件并刷新面板进度提示（如 `🔁 打包 job <name> 遇瞬态故障,已自动重试(第 1/2 次)`），继续在截止时间内轮询等待打包就绪；
     - 遇到非瞬态错误（如编译错误、单测失败、Dockerfile 语法错）、`canceled` 状态、同一 job 已重试满 2 次仍失败、或 `retryJob` 调用抛错时，立即停止重试并按原链路进入 `failed`（附简明原因与已重试次数）。
   - 不在 `waitForPackage` 中盲目重试已合并后的 `deploy-submit-*` / `deploy-verify-*`（避免非幂等部署副作用）。

### R3. 已合并 `failed` 单的受鉴权重试与人工收口

1. **MR 面板动作（`panel.ts` + `transition.ts`）**：
   - 当 `executeEnabled` 为真、`state.status === "failed"` 且 `Boolean(state.mergeCommitSha)` 且 `Boolean(state.approved)`（且非 `mergeOnly`）时，在 MR 面板渲染两个一次性勾选框（重绘后自动复位为未勾选）：
     - `- [ ] 🔁 重试上线(MR 作者、白名单成员或审批人,沿原已批准 job 重试部署) <!-- ra:retry-deploy -->`
     - `- [ ] ✅ 标记已人工处理(审批人,收口失败状态并移出值班台待处理) <!-- ra:resolve-failed -->`
   - 权限边界（`transition.ts` 纯函数强校验）：
     - `retry-deploy`：允许 **MR 作者、白名单成员、审批人** 触发；非授权成员拒绝并复位；严禁在 `failed` 状态下借同次编辑增减/篡改 `jobs.selected` 或 `mergeOnly`；触发后清空失败结果并进入 `deploying`，保留既有 `approved`、`mergeCommitSha`、`played`、`playedPipelines` 与合批成员（若有同批 `failed` 成员一并恢复，确保不重复点击已成功 job）；
     - `resolve-failed`：**仅审批人**可触发；非审批人拒绝并复位；触发后状态转为 `done`（摘掉 `failed` 标签、打上 `done` 标签，结果行记 `✅ <时间> · 审批人已标记人工处理完成`），并按既定规则执行关联工单打标与唤醒跨仓下游单（若存在）。
2. **对话纠偏工具（`agent/tools.ts` + `orchestrator.ts` + `prompts.ts`）**：
   - 在已合并的 `failed` 单人类对话轮次中：
     - 对 `author` / `confirmer` / `approver` 开放 `release_retry_deploy(reason)`：校验同面板一致的守卫，若最新包含该提交的 `prod` 流水线存在失败的 `package`/`build` job 先自动 `retryJob` 一次，再切换状态到 `deploying` 并唤醒上线线；
     - 对 `approver` 额外开放 `release_resolve_failed(reason)`：将失败单（及同批失败成员）标记人工处理完成转 `done`、退出值班台「需要处理」并唤醒跨仓下游单。
   - **重试上线时的失败打包兜底**：经面板 `ra:retry-deploy` 或对话 `release_retry_deploy` 恢复进入 `deploying` 后，在 `waitForPackage` 首次见到最新流水线上有 `failed` 的 `package`/`build` job 时，自动对其触发一次 `retryJob`（由显式人工重试授权，不限瞬态特征，但单 job 仅主动触发 1 次），之后再回到 R2 的瞬态保护逻辑，确保用户点「重试上线」能真正拉起此前卡住的打包 job。

## Non-Goals

- 不在无登录的值班台 `/` 网页直接添加写操作按钮（所有写操作继续严格走 GitLab 面板签字与经核验身份的对话通道）；
- 不自动重试非幂等的 `deploy-submit-*` 部署 job，也不改动 GitLab 业务仓库自身的 CI DAG 定义；
- 不在本任务范围内改动生产 k3s 节点网络或 `devops-infra` 仓库（这两项属于独立运维排查项）。

## Acceptance Criteria

- [ ] **AC1（值班台可见性）**：已合并且进入 `failed` 状态的 MR（7 天内）出现在 `/api/state` 中且 `current: true`、`active: true`，展示在值班台左侧「需要处理」分组；超过 7 天的 `failed` 单不再占「需要处理」。
- [ ] **AC2（会话历史可见性）**：确定性代码失败（`evidence: null`）的 `failed` 单在「会话历史」中稳定展示红色「上线失败」标识，顶部统计与筛选能准确识别和筛出上线失败单，不再出现「上线失败却只见绿色已完成、顶部失败 0」的误导。
- [ ] **AC3（打包瞬态自愈）**：`waitForPackage` 遇到 `package`/`build` job 失败且 trace 命中瞬态错误特征时，自动调用 `retryJob` 并继续等待至就绪（单 job 最多重试 2 次）；`package` 重试成功后正常进入 `pre-deploy → play → verify → observe`。
- [ ] **AC4（非瞬态与超限保护）**：打包失败 trace 为代码编译/单测错误、trace 读取失败、job 状态为 `canceled`，或同一 job 自动重试满 2 次仍失败时，不进入死循环，准确收口为 `failed` 并记录失败原因。
- [ ] **AC5（面板重试上线权限与防重守卫）**：已合并的 `failed` 单面板渲染 `ra:retry-deploy`（作者/白名单/审批人可勾）与 `ra:resolve-failed`（仅审批人可勾）；无关成员勾选被拒并复位；重试期间严禁改选 job，已 `played` 的 job 不重复点击；若最新流水线存在失败打包 job，重试上线可自动 `retryJob` 拉起打包并完成部署。
- [ ] **AC6（人工收口闭环）**：审批人勾选 `ra:resolve-failed` 或经对话调用 `release_resolve_failed` 后，失败单状态转为 `done`、摘除 `failed` 标签、退出值班台「需要处理」，并正常触发关联工单打标与跨仓下游唤醒。
- [ ] **AC7（全量质量门禁）**：`npm run build --workspace @flower-ai/flower-release-agent`、`npm run typecheck`、`npx biome check apps/release-agent` 与 `npm run test --workspace @flower-ai/flower-release-agent` 全部通过，并同步更新 `.trellis/spec/flower-release-agent/backend/release-contracts.md`。
