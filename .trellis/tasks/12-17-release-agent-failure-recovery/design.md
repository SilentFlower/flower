# Technical Design: release-agent 失败单可见性、打包自愈与重试上线

## 1. 架构边界与不变量

- **鉴权与只读边界不变**：值班台 `/` 保持无登录只读，不新增写端点；所有写操作仍经 GitLab MR Webhook（按 `event.actorId` 核验身份）与钉钉/GitLab 经核验对话入口执行，且全部受 `Orchestrator` 主锁与代码守卫保护。
- **防重点击不变量不变**：`failed -> deploying` 重试恢复时必须完整保留 `state.played`、`state.playedPipelines`、`state.mergeCommitSha`、`state.approved` 与 `state.jobs.selected`；已点过且成功的 job 绝不重复点击，仅对尚未完成的 job 走既有对账与点击流程。
- **开源仓库洁净度**：`apps/release-agent/` 代码与测试不引入任何公司专属仓库名、域名或项目标识。

## 2. 模块设计与契约变更

### 2.1 GitLab 客户端（`src/gitlab.ts`）

在 `ReleaseGitlab` 接口新增两个方法：
- `retryJob(project: string, jobId: number): Promise<Job>`：
  - 发送 `POST ${projectPath(project)}/jobs/${jobId}/retry`，经 `toJob` 返回新生成的 job 摘要；
  - 遵循写请求约定：网络异常不自动重试（由调用方按幂等边界决定）。
- `getJobTrace(project: string, jobId: number, maxBytes?: number): Promise<string>`：
  - 发送 `GET ${projectPath(project)}/jobs/${jobId}/trace`（纯文本响应，不走 JSON 解析；遇网络/5xx 按读请求重试一次）；
  - 返回日志末尾最多 `maxBytes`（默认 `65536` 字符），避免超大日志撑爆内存。

### 2.2 打包判定与瞬态识别（`src/checks.ts`）

1. **扩展 `PackageState`**：
   ```ts
   export type PackageState =
       | { kind: "waiting" }
       | { kind: "ready" }
       | { kind: "failed"; reason: string; failedJob?: Job | undefined };
   ```
   - 当 `package` / `build` 阶段存在 `failed` 或 `canceled` job 时，在返回中带上 `failedJob: failedBuild`；
   - 保持对所有既有调用方兼容（仅新增可选字段 `failedJob`）。
2. **新增纯函数 `isTransientPackageError(trace: string): boolean`**：
   - 输入为空或空白返回 `false`；
   - 取末尾 8000 字符去除 ANSI 转义符后匹配以下瞬态模式（大小写不敏感）：
     - 网络/连通：`no route to host`、`i/o timeout`、`connection reset by peer`、`connection refused`、`tls handshake timeout`、`unexpected eof`、`network is unreachable`、`temporary failure in name resolution`、`context deadline exceeded`、`dial tcp .* timeout`
     - 网关/限流：`http(?:/\d(?:\.\d)?)?\s+50[234]\b`、`status(?:=|:\s*)50[234]\b`、`received unexpected http status:\s*50[234]`、`429 too many requests`
     - Runner/构建基础设施：`runner system failure`、`cannot connect to the docker daemon`、`error pulling image configuration`、`failed to copy: httpreadseeker`
   - 纯函数，可脱离 GitLab 独立单测覆盖正反例（含编译错误 `TS2322` / `COMPILATION ERROR` / `npm ERR! E404` / 单测断言失败返回 `false`）。

### 2.3 打包自愈与人工重试（`src/orchestrator.ts`）

1. **常量与选项**：
   - `MAX_TRANSIENT_PACKAGE_RETRIES = 2`（单个打包 job 名在一轮 `waitForPackage` 内最多自动重试 2 次）；
   - `FAILED_VISIBLE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000`（默认 7 天，可在 `timings` 覆盖便于测试）。
2. **`waitForPackage(project, mergeCommitShas, jobs, options?)`**：
   - `options?: { iids?: number[]; allowInitialManualRetry?: boolean }`：
     - 维护 `transientRetries = new Map<string, number>()`（key 为 `job.name`）和 `retriedJobIds = new Set<number>()`（防同一 jobId 重复调用 `retryJob`）；
     - 当 `ready.kind === "failed"` 且 `ready.failedJob?.status === "failed"` 且 `!retriedJobIds.has(ready.failedJob.id)`:
       - **路径 1（人工点击「重试上线」的首次拉起）**：若 `options?.allowInitialManualRetry` 且 `!manualRetriedNames.has(job.name)`，直接 `retryJob(project.path, job.id)`，标记 `manualRetriedNames.add(job.name)` 与 `retriedJobIds.add(job.id)`，记录活动事件与面板进度提示，继续轮询；
       - **路径 2（常规瞬态自愈）**：若 `(transientRetries.get(job.name) ?? 0) < MAX_TRANSIENT_PACKAGE_RETRIES`，尝试 `getJobTrace(project.path, job.id)`（异常时视为不可识别不重试）；若 `isTransientPackageError(trace)` 为真，调用 `retryJob(project.path, job.id)`，递增计数并标记 `retriedJobIds.add(job.id)`，写入活动事件并更新面板结果行（`🔁 打包 job <name> 遇瞬态故障,已自动重试(第 N/2 次)`），继续轮询；
       - 重试后由于 GitLab 会创建新 `jobId`（原失败 job 仍可能留在 `listPipelineJobs` 列表里），**关键防误判设计**：在 `checks.ts` 的 `packageState` 中，对**同名 job 按 `id` 取最新一条**后再判断 `failed`/`canceled`！否则重试出新 job 后，旧的失败 job 仍在 `jobs` 数组里会导致下一次轮询立刻把旧失败当成新失败！
       - **这是极其关键的 GitLab 行为细节**：GitLab `GET /pipelines/:id/jobs` 默认包含 retried 后的旧 job 还是只含最新？若 `include_retried=false`（GitLab 默认值）则不含旧 job，但在测试 mock 或不同 GitLab 版本中同名去重取最大 `id` 能彻底杜绝旧 job 干扰！
     - 若不满足重试条件、重试次数已耗尽或 `retryJob` 抛错：立即返回失败原因（如曾自动重试，附带 `（自动重试 N 次后仍失败）`）。
3. **失败单在 `overview()` 的 7 天可见性**：
   - `overview()`（`orchestrator.ts:585-589`）对每个仓库并发/顺序查询：
     - `opened` MR
     - `merged` + `labels: config.labels.in_progress`
     - `merged` + `labels: config.labels.failed`
   - 按 `mr.iid` 去重；对 `state.status === "failed"` 的已合并单，检查 `state.since`（缺省时视为近期保留）：若 `now - Date.parse(state.since) > FAILED_VISIBLE_WINDOW_MS`，仍写归档但**不**加入 `overview` 的 `current` 列表（保持 `active: false`），从而让 7 天内的失败单立即可见于值班台左侧「需要处理」，超过 7 天自动退出待处理栏。

### 2.4 面板、状态流转与对话工具（`panel.ts` / `transition.ts` / `agent/tools.ts` / `orchestrator.ts`）

1. **`PanelTicks` & `panel.ts`**：
   - 勾选键扩展：`ra:retry-deploy` 与 `ra:resolve-failed`；
   - 渲染条件：`context.executeEnabled && state.status === "failed" && Boolean(state.mergeCommitSha) && Boolean(state.approved) && !state.mergeOnly`：
     - `- [ ] 🔁 重试上线(MR 作者、白名单成员或审批人,沿原已批准 job 重试部署) <!-- ra:retry-deploy -->`
     - `- [ ] ✅ 标记已人工处理(审批人,收口失败状态并移出值班台待处理) <!-- ra:resolve-failed -->`
   - 两者均为一次性动作，重绘时复位为 `[ ]`；
   - `PanelState` 新增可选字段 `retryPackageOnDeploy?: boolean | undefined`（仅在人工触发 `retry-deploy` 时置 `true`，进入 `stepDeploy` 消费后清零，重启恢复也能保持语义）。
2. **`transition.ts` (`decide`)**：
   - `actions` 列表纳入 `retryDeploy`（`ticks.retryDeploy === true`）与 `resolveFailed`（`ticks.resolveFailed === true`）；仍保持「单次只能勾一个操作」守卫；
   - `failed` 状态禁止改选 `jobs` / `mergeOnly` / `deps`（保持已合并不可改审批范围的不变量）；
   - `case "retryDeploy"`:
     - 校验 `state.status === "failed" && Boolean(state.mergeCommitSha) && Boolean(state.approved) && !state.mergeOnly`；
     - 权限：`isApprover || canPrepare`（审批人、MR 作者、白名单成员）；
     - 返回新决策 `{ kind: "retryDeploy", state: next }`（或复用 `{ kind: "update", state: next, enqueueRelease: true }` 并在 `orchestrator.ts` 里将同批失败成员一并切回 `deploying` + 设 `retryPackageOnDeploy: true`）；用独立决策 `{ kind: "retryDeploy", actorName }` 最清晰，由 `orchestrator.ts` 统一走 `guardedRetryDeploy`（面板勾选与对话工具共用同一份守卫与合批处理，DRY！）；
   - `case "resolveFailed"`:
     - 校验 `state.status === "failed" && Boolean(state.mergeCommitSha)`；
     - 权限：**仅 `isApprover`**；
     - 返回独立决策 `{ kind: "resolveFailed", actorName }`，由 `orchestrator.ts` 统一走 `guardedResolveFailed`（面板勾选与对话工具共用同一份收口逻辑：状态转 `done`、摘 `failed` 标打 `done` 标、写工单已上线标、唤醒跨仓下游单）。
3. **对话工具（`agent/tools.ts` + `orchestrator.ts`）**：
   - `release_retry_deploy`: 参数 `{ reason: string }`，对已合并 `failed` 单（非 `mergeOnly` 且已批准）向 `author` / `confirmer` / `approver` 开放，调用 `guardedRetryDeploy`；
   - `release_resolve_failed`: 参数 `{ reason: string }`，对已合并 `failed` 单仅向 `approver` 开放，调用 `guardedResolveFailed`；
   - `prompts.ts` 更新 `ROLE_TEXT` 说明新权限边界；`ui/assets/view.js` 补齐这两个工具的图标与中文标题。

### 2.5 「会话历史」状态展示与统计修复（`ui/assets/app.js` / `ui/assets/app.css` / `src/status-page.ts`）

1. **为什么之前误导**：
   - `sessions` 表格和顶部柱状图只以 `s.status`（AI 进程是否崩溃：`done`/`failed`/`running`）为准，导致上线失败但 AI 复盘成功的单据在「会话历史」里全绿且顶部显示「失败 0」。
2. **修复方案（兼顾准确与低侵扰）**：
   - **区分会话结果与上线结果（不破坏 `/api/state` 既有 `s.status` 契约）**：
     - 在 `app.js` 新增辅助 `sessionOutcome(s)`：若 `s.status === "running"` 为 `"running"`；若 `s.status === "failed"` 为 `"failed"`；若关联上线单 `r = s.release` 处于 `failed` 且 `s` 是该单最近会话（或 `r.evidence?.sessionId === s.sessionId`），则在行内明确展示红色 **`上线失败`** 徽标（不再强依赖 `r.evidence?.sessionId` 非空！）；同理 `r.status === "blocked"` 时对最近会话也展示 **`MR 已拦截`** 徽标；
     - 在 `dailyChart` 与顶部筛选中增加对「含上线失败」的准确呈现：在 `sessionOutcome` 层面，如果 `s` 对应的上线单最终为 `failed`（且 `s` 是该单最新会话或 `batch` 失败会话），柱状图与状态筛选项里的「失败」归类同时覆盖 `s.status === "failed"` 与「关联上线失败」（或将图例/列文案明确为「会话/上线异常」并在状态徽标处对 `r.status === "failed"` 展示红色 `上线失败` 而不是绿色 `已完成`）。
     - **最直观且零歧义的呈现**：在「会话历史」表格的「状态」列里：
       - `s.status === "running"` → 蓝色「运行中」；
       - `s.status === "failed"` → 红色「会话失败」；
       - `s.status === "done"` 且 `s` 是关联 `r.status === "failed"` 单据的最近会话 → 红色「上线失败」（而不是绿色「已完成」！），顶部 30 天统计和柱状图也计入红色「失败」桶，筛选选「失败」即可一眼筛出 `!1139` / `!1140`！
       - `s.status === "done"` 且 `r.status === "blocked"`（最近会话）→ 标题旁带红色「MR 已拦截」标签，状态列保持「已完成」或「已拦截」；
       - 其余 `s.status === "done"` → 绿色「已完成」。
   - 这样后端 `/api/state` 的 `SessionSummary.status` 字段语义保持完全向后兼容，前端展示完全消除「失败单显示绿色已完成、顶部失败 0」的认知错位！

## 3. 兼容性与回退

- **向后兼容**：
  - `PanelState.retryPackageOnDeploy` 为可选字段，旧签名面板解码正常；
  - `PackageState.failedJob` 为可选字段；
  - `overview()` 兼容无 `failed` 标签 MR 的老仓库；
  - `app.js` 对历史无 `since` 的归档失败单正常渲染。
- **回退方案**：纯代码/样式回滚即可；若线上遇到异常，可通过 `git revert` 重新执行 `xhgj-release-agent/scripts/deploy.sh` 秒级回退旧镜像，不涉及数据库或面板签名密钥格式破坏性变更。
