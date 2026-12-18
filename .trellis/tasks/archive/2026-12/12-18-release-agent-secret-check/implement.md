# Implementation Plan: release-agent 占位符免打码与零明文密钥一致性校验

## 执行顺序（先上游脚本、再主服务、后文档与全量验证）

### Step 1: `xhgj-release-agent` — `ack.py` 新增 `secret-check` 只读子命令与单测
- [ ] 修改 [skills/aliyun-ops/scripts/ack.py](file:///root/project/xhgj-release-agent/skills/aliyun-ops/scripts/ack.py)：
  - 补充 `SAFE_SECRET_KEY`、`MAX_SECRET_JSON_PATH_SEGMENT_LEN` 校验与 `validate_secret_ref_args`；
  - 封装共享辅助函数：提取单个 Secret（Workbench 单次会话复用 `workbench_kubectl_session` + 识别 Kubernetes `NotFound`；直连模式单次 `fetch_kubeconfig` + 识别 HTTP 404），支持 `(namespace, secret)` 去重；
  - 实现内存解析 `inspect_secret_ref(secret_obj, ref)`（base64 解码、可选 `jsonPath` 逐级提取、计算 `byteLength`/`nonEmpty`/`isUtf8`/`hasEdgeWhitespace`/`hasNewline`/`status`，所有异常分支零明文）；
  - 实现双侧常量时间比对 `compare_secret_sides(left, right)`（`hmac.compare_digest`，区分原字节 `equal` 与去首尾空白 `trimmedEqual`，缺失/空值返回 `comparable: false, equal: null`）；
  - 注册 `secret-check` CLI 子命令与 `cmd_secret_check`。
- [ ] 新增 `/root/project/xhgj-release-agent/skills/aliyun-ops/tests/test_secret_check.py`：
  - 覆盖等值、不等值、尾随 `\n`/空格（`equal=False, trimmedEqual=True`）、单侧检查、JSON 嵌套路径（含带点号键名）、404/`NotFound`、缺键/缺路径、空值不可比、非法 base64 / 非法 JSON / 非字符串叶子、同 Secret 去重仅拉取一次、不透明键拒绝、CLI 参数校验、以及零明文断言（任意返回与报错均不含真实明文）。
- [ ] 验证命令：`python3 -m unittest discover -s /root/project/xhgj-release-agent/skills/aliyun-ops/tests -v`

### Step 2: `flower` — `ack.ts` 占位符免打码与 `secretCheck` 实现
- [ ] 修改 [apps/release-agent/src/ack.ts](file:///root/project/flower/apps/release-agent/src/ack.ts)：
  - 实现 `isPureEnvPlaceholder` 并接入 `maskSensitive` 与 `maskText`（保留纯 `${VAR}` / `${VAR:}` / `${VAR:-}` / `$(VAR)` 及外层配对引号，继续打码字面量、非空默认值、混合串、裸 `$VAR` 与带尾注字符串）；
  - 导出 `SecretRef`、`SecretCheckQuery`、`SecretSideSummary`、`SecretComparison`、`SecretCheckResult`；
  - `AckReader` 新增 `secretCheck(query: SecretCheckQuery): Promise<string>`；
  - 实现参数白名单校验（`namespaces`、`NAME_PATTERN`、`SECRET_KEY_PATTERN`、`OPAQUE_SECRET_KEYS`、`jsonPath` 深度与字符校验）、串行执行 `ack.py secret-check` 及 `sanitizeSecretCheckResult` 严格字段白名单重建。

### Step 3: `flower` — 工具、编排、子代理、提示词与值班台接入
- [ ] 修改 [apps/release-agent/src/agent/tools.ts](file:///root/project/flower/apps/release-agent/src/agent/tools.ts)：`StageHandlers` 新增 `ackSecretCheck`，注册 `release_secret_check` 工具。
- [ ] 修改 [apps/release-agent/src/orchestrator.ts](file:///root/project/flower/apps/release-agent/src/orchestrator.ts)：在 `ack && config.ack` 时装配 `ackSecretCheck`，豁免 `mutated = true`，并传入 `runStage`。
- [ ] 修改 [apps/release-agent/src/agent/session.ts](file:///root/project/flower/apps/release-agent/src/agent/session.ts)：`StageRun` / `ActiveTurn` 增加 `ackSecretCheck`，`authorize` 中透传给 `ops_inspector` 和 `log_analyst`。
- [ ] 修改 [apps/release-agent/src/agent/prompts.ts](file:///root/project/flower/apps/release-agent/src/agent/prompts.ts)：主协调与 `ops_inspector` / `log_analyst` 提示词补充 `release_secret_check` 指引。
- [ ] 修改 [apps/release-agent/src/activity.ts](file:///root/project/flower/apps/release-agent/src/activity.ts)：`OWN_TOOL` 排除 `secret_check`，`describeToolCall` 支持 `release_secret_check`。
- [ ] 修改 [apps/release-agent/ui/assets/view.js](file:///root/project/flower/apps/release-agent/ui/assets/view.js)：`toolIcons` 新增 `release_secret_check: "lock"`，`toolTitles` 新增 `release_secret_check: "校验密钥"`。

### Step 4: `flower` — 单元测试与 Spec 契约同步
- [ ] 扩展 [apps/release-agent/src/__tests__/ack.test.ts](file:///root/project/flower/apps/release-agent/src/__tests__/ack.test.ts)：补充占位符免打码正/反例、Secret 不放行占位符、30 万字符性能回归、`secretCheck` 参数拼装/白名单拒绝/串行并发峰值/严格字段重建过滤测试。
- [ ] 扩展 [apps/release-agent/src/__tests__/orchestrator.test.ts](file:///root/project/flower/apps/release-agent/src/__tests__/orchestrator.test.ts)：更新 `AckReader` mock，断言未配 `ack` 不注册 `release_secret_check`、配置后注册且转发调用、提示词含 `release_secret_check`。
- [ ] 扩展 [apps/release-agent/src/__tests__/runtime-runner.test.ts](file:///root/project/flower/apps/release-agent/src/__tests__/runtime-runner.test.ts)：验证 `ops_inspector` 子代理拿到 `release_secret_check` 而 `code_inspector` 不拿到（按文件现有风格补充）。
- [ ] 扩展 [apps/release-agent/src/__tests__/status-page.test.ts](file:///root/project/flower/apps/release-agent/src/__tests__/status-page.test.ts)：补充 `summarizeToolResult("release_secret_check", ...)` 与 `describeToolCall("release_secret_check", ...)` 断言。
- [ ] 更新 [.trellis/spec/flower-release-agent/backend/release-contracts.md](file:///root/project/flower/.trellis/spec/flower-release-agent/backend/release-contracts.md)：同步写入占位符免打码与 `release_secret_check` 契约和测试要求。

### Step 5: 全量验证与质量检查（Check-All）
- [ ] `python3 -m unittest discover -s /root/project/xhgj-release-agent/skills/aliyun-ops/tests -v`
- [ ] `npm run build`
- [ ] `npm run typecheck`
- [ ] `npx biome check apps/release-agent`
- [ ] `npm run test --workspace @flower-ai/flower-release-agent`

## 风险文件与回滚点
- **高敏文件**：`apps/release-agent/src/ack.ts`、`xhgj-release-agent/skills/aliyun-ops/scripts/ack.py`（涉及生产 Secret 读取与脱敏边界，必须逐条通过零明文与白名单负向测试）。
- **双仓边界**：修改仅落工作区，不自动 commit/push，不自动执行 `xhgj-release-agent/scripts/deploy.sh`；任一阶段有问题可直接按仓库 `git checkout` 回退。
