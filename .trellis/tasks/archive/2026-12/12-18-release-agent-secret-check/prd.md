# release-agent 占位符免打码与零明文密钥一致性校验

## Goal

补齐 `release-agent` 在生产 ACK 配置与凭据核查上的两项能力盲区，同时严格维持「零明文密钥进入模型、会话快照与无登录值班台」的安全红线：

1. **纯环境变量占位符免打码**：在 [ack.ts](file:///root/project/flower/apps/release-agent/src/ack.ts) 的 `maskSensitive` 中放行不带非空默认值的纯占位符（如 `${IQS_PROD_HMAC_SECRET}`、`${VAR:}`、`${VAR:-}`、`$(VAR)`），保留 ConfigMap/YAML → Deployment `env` → `secretKeyRef` → Secret 键的完整引用链可见性，同时继续打码一切硬编码明文及带非空默认值的占位符。
2. **零明文密钥一致性/隔离性与格式校验**：在 `acme-release-agent` 的 [ack.py](file:///root/project/acme-release-agent/skills/aliyun-ops/scripts/ack.py) 新增只读子命令 `secret-check`，并在 `flower` 的 `apps/release-agent` 新增只读工具 `release_secret_check`，让主协调与只读运维/日志子代理无需看到任何明文即可校验生产 Kubernetes Secret 键（含 JSON 对象嵌套键路径）的存在性、非空性、字节长度、首尾空白/换行污染，以及两个 Secret 键之间是否完全一致或隔离。

## Background & Confirmed Facts

- 实际排查 `acme-ai-sprite!1674` 时发现，`release-agent` 虽已支持 `release_ack_get` 读取生产 ConfigMap/Deployment/Secret 结构，但存在两处静态核查盲区：
  1. `maskSensitive`（[ack.ts](file:///root/project/flower/apps/release-agent/src/ack.ts#L84-L87) 与 [ack.ts](file:///root/project/flower/apps/release-agent/src/ack.ts#L436-L466)）会把 `application-prod.yml` 中的 `secret: ${IQS_PROD_HMAC_SECRET}` 整段打码成 `secret: ***`，导致模型无法区分「正确引用环境变量占位符」与「ConfigMap 硬编码明文」，也无法核对占位符变量名是否与 Deployment `env` 拼写一致。
  2. `release_ack_get` 查 `secrets` 仅返回 `<REDACTED>` / `<EMPTY>` 键结构，无法核实两套服务的互调密钥是否逐字节一致（如 `chat` 与 `knowledge`、跨命名空间 `acme-sprite` 与 `acme-ai`）、新增调用方密钥是否与既有凭据隔离（如 `ESC` 与 `IQS` 不得共用密钥），也无法发现因 `echo xxx | base64` 忘加 `-n` 导致的首尾换行符污染。
- 生产发布镜像通过 [deploy.sh](file:///root/project/acme-release-agent/scripts/deploy.sh) 从两个仓库的 HEAD 联合构建：
  - `/root/project/flower`（`apps/release-agent` 应用代码与 `.trellis/spec/flower-release-agent/` 契约）
  - `/root/project/acme-release-agent`（`skills/aliyun-ops/scripts/ack.py` 与 `skills/aliyun-ops/tests/`）
- 本任务仅实现上述第 1、2 项能力及其单测与 spec 更新；**不包含**第 3 项 H0（HZERO）侧路由/授权核查，也**不自动执行** git commit/push 或 `scripts/deploy.sh` 线上部署。

## Requirements

### R1. `maskSensitive` 纯环境变量占位符免打码（`flower`）

- 在 [ack.ts](file:///root/project/flower/apps/release-agent/src/ack.ts#L436-L466) 中，对普通凭据赋值场景（容器 `env` `{name, value}`、ConfigMap 扁平键值对、挂载文件 YAML/properties/JDBC/`-D` 赋值及注解内嵌 JSON 递归打码）：
  - 当值严格为「纯环境变量/属性占位符且无非空默认值」时原样保留：
    - `${NAME}`、`${NAME:}`、`${NAME:-}`（`NAME` 匹配 `[A-Za-z_][A-Za-z0-9_.-]*`）
    - `$(NAME)`（K8s `env[].value` 语法，`NAME` 匹配 `[A-Za-z_][A-Za-z0-9_]*`）
    - 文本赋值允许外层配对的单引号或双引号（如 `secret: "${IQS_PROD_HMAC_SECRET}"`）及周边空白。
  - 下列情况**必须继续打码为 `***`**（保持既有契约与测试兼容，且无任何明文泄露风险）：
    - 带非空默认值的占位符（如 `${VAR:real-secret}`、`${VAR:-real-secret}`、`${VAR: }`）
    - 占位符与字面量拼接的混合值（如 `prefix-${VAR}`、`${VAR}-suffix`）
    - 无花括号的裸 `$VAR`（避免以 `$` 开头的真实密码被误放行）
    - 占位符后跟随注释或其它字符（如 `${VAR} # comment`）
    - 一切普通字面量凭据
  - Kubernetes `Secret` 资源仍由 [sanitizeSecret](file:///root/project/flower/apps/release-agent/src/ack.ts#L387-L421) 先行将所有叶子值强制收口为 `<REDACTED>` / `<EMPTY>`，**绝不对 `Secret` 资源内容放行占位符**。
  - 保持线性时间复杂度（对超长 30 万字符文本仍可在 2 秒内完成，无正则回溯风险）。

### R2. `ack.py secret-check` 零明文只读校验子命令（`acme-release-agent`）

- 在 [ack.py](file:///root/project/acme-release-agent/skills/aliyun-ops/scripts/ack.py) 新增只读子命令 `secret-check`，同时支持 `--via-workbench` 与直连模式（`--internal`），复用既有 `workbench_kubectl_session`（单次会话、单次临时 KubeConfig 上传与两端强制清理）与 `fetch_kubeconfig` + `k8s_request`。
- 入参仅接受集群内 Secret 资源引用，**禁止接受明文字面量参数**：
  - 必填：`--cluster`、`--left-namespace`、`--left-secret`、`--left-key`，可选可重复 `--left-json-path <seg>`（1~6 级对象键名）；
  - 可选对比目标：`--right-namespace`、`--right-secret`、`--right-key`（三者要么全给、要么全不给），可选可重复 `--right-json-path <seg>`（1~6 级对象键名）。
- 参数与安全校验：
  - 校验命名空间、Secret 名、Secret 键名（`[A-Za-z0-9._-]{1,253}`）及 `jsonPath` 深度（<= 6）与合法性；
  - 拒绝 `OPAQUE_SECRET_KEYS`（`.dockerconfigjson`、`.dockercfg`、`release`、`tls.key`、`tls.crt`、`ca.crt`），执行云查询前直接失败。
- 单次会话去重拉取：当 `left` 与 `right` 指向同一 `(namespace, secret)` 时只查一次 Kubernetes Secret。
- 严格零明文返回 JSON：
  - 绝不在 `stdout`、`stderr` 或异常消息中回显任何 Secret 原始字节、base64 片段、JSON 原文或无盐哈希；
  - Secret 不存在（Kubernetes 404 / `NotFound`）时返回结构化 `secretExists: false`（`status: "secret_not_found"`），而非不透明报错；鉴权/网络/超时等真实故障仍抛 `AckError`；
  - 对解析到的单侧目标返回：`secretExists`、`keyExists`、(`pathExists` 当指定 `jsonPath`)、`status`（`ok` / `empty` / `binary` / `secret_not_found` / `key_not_found` / `invalid_base64` / `invalid_json` / `json_path_not_found` / `non_string_leaf`）、`nonEmpty`、`byteLength`、`isUtf8`、`hasEdgeWhitespace`、`hasNewline`；
  - 当提供 `right` 时返回 `comparison`：`comparable`、`equal`（常量时间 `hmac.compare_digest`）、`trimmedEqual`（双方均有效 UTF-8 时对比 `.strip()` 后字节，用于直接定位末尾 `\n` 或首尾空白差异）、`reason`（不可比时说明原因，且任一侧缺失/为空/异常时 `comparable: false`、`equal: null`，防止空值误判为「已隔离」）。

### R3. `release_secret_check` 主容器工具、编排接入与展示脱敏（`flower`）

- [ack.ts](file:///root/project/flower/apps/release-agent/src/ack.ts)：
  - `AckReader` 新增 `secretCheck(query: SecretCheckQuery): Promise<string>`；
  - 与 `get` / `rolloutSnapshot` / `deletePod` 共用同一 `serial` 串行队列、同一子进程环境白名单（`PASSTHROUGH_ENV`）、同一 240 秒超时 + `SIGINT` 中断机制；
  - 执行 `ack.py` 前强校验：`config.ack` 已配置、左右两侧 `namespace` 均在 `config.ack.namespaces` 白名单内、`secret` 符合 DNS 子域名、`key` 符合 K8s 键格式且非不透明键、`jsonPath` 最多 6 级且每段非空无控制字符；
  - **纵深防御结果重建**：解析 `ack.py` 返回的 JSON 后，仅按严格字段白名单（布尔/整数/封闭枚举 + 已校验请求引用）重建返回对象，拒绝未知字段透传，确保即使上游异常也无法透出明文。
- [tools.ts](file:///root/project/flower/apps/release-agent/src/agent/tools.ts)、[orchestrator.ts](file:///root/project/flower/apps/release-agent/src/orchestrator.ts)、[session.ts](file:///root/project/flower/apps/release-agent/src/agent/session.ts)：
  - `StageHandlers` 新增 `ackSecretCheck`，注册工具 `release_secret_check`（仅接受 `{ left, right? }`，无任何明文输入字段）；
  - 注册条件与 `release_ack_get` 一致（`deps.ack && config.ack` 同时存在）；
  - `orchestrator.ts` 将 `ackSecretCheck` 视为只读处理函数（不触发 `mutated = true`，不影响瞬态自动重试），并透传给 `runStage`；
  - `session.ts` 将 `release_secret_check` 与 `release_ack_get` 一并授予 `ops_inspector` 和 `log_analyst` 只读子代理，不授予 `code_inspector` 也不赋予任何写权限。
- [prompts.ts](file:///root/project/flower/apps/release-agent/src/agent/prompts.ts)、[activity.ts](file:///root/project/flower/apps/release-agent/src/activity.ts)、[view.js](file:///root/project/flower/apps/release-agent/ui/assets/view.js)：
  - 主协调 `SYSTEM_PROMPT` 与 `ops_inspector` / `log_analyst` 提示词补充 `release_secret_check` 使用指引（核对服务间密钥一致性、新旧调用方密钥隔离性及首尾空白/换行问题时使用，且不并发调用）；
  - `activity.ts`：`OWN_TOOL` 排除 `release_secret_check`（使其 SSE 摘要同样经过 `maskSensitive` 和 500 字截断），`describeToolCall` 输出脱敏后的目标摘要（如 `acme-sprite/assistant-knowledge-iqs:hmac-secret vs acme-sprite/assistant-knowledge-iqs:esc-hmac-secret`）；
  - `ui/assets/view.js`：`toolIcons` 增加 `release_secret_check: "lock"`，`toolTitles` 增加 `release_secret_check: "校验密钥"`。

### R4. 契约文档同步

- 更新 [.trellis/spec/flower-release-agent/backend/release-contracts.md](file:///root/project/flower/.trellis/spec/flower-release-agent/backend/release-contracts.md) 中的「生产 ACK 只读查询」章节，记录占位符免打码规则、`AckReader.secretCheck` 与 `release_secret_check` 工具契约、纵深防御重建与测试要求。

## Acceptance Criteria

- [ ] **AC1（占位符免打码正向）**：`maskSensitive` 对容器 `env`、ConfigMap 扁平键、YAML/properties/JDBC/`-D` 赋值及注解内嵌 JSON 中的纯 `${VAR}`、`${VAR:}`、`${VAR:-}`、`${a.b-c}`、`$(VAR)` 及带配对引号形式原样保留。
- [ ] **AC2（占位符打码负向与安全边界）**：`maskSensitive` 对硬编码明文、带非空默认值 `${VAR:secret}` / `${VAR:-secret}` / `${VAR: }`、混合拼接 `pre-${VAR}`、裸 `$VAR`、带尾注 `${VAR} # note` 继续打码为 `***`；`Secret` 资源值经 `sanitizeSecret` 后仍强制为 `<REDACTED>` / `<EMPTY>`；30 万字符长串打码耗时仍 < 2s。
- [ ] **AC3（`ack.py secret-check` 能力与零明文）**：`python3 -m unittest discover -s skills/aliyun-ops/tests` 全通过，覆盖：相同/不同 Secret 键比对（含 `equal: true`、`equal: false`）、末尾 `\n`/空格差异（`equal: false, trimmedEqual: true, hasEdgeWhitespace: true, hasNewline: true`）、单侧格式检测（无 `--right-*`）、JSON 嵌套路径比对（含带点号键名）、Secret 不存在（404 / `NotFound`）与键/路径缺失、空值不参与隔离误判（`comparable: false, equal: null`）、非法 base64 / 非法 JSON / 非字符串叶子、同一 Secret 仅查一次（去重）、不透明键拒绝、所有正常与错误输出均不含任何明文密钥片段。
- [ ] **AC4（`ack.ts` 守卫、串行与纵深重建）**：`ack.test.ts` 覆盖 `secretCheck` 参数拼装（含重复 `--left-json-path` / `--right-json-path`）、环境变量裁剪、跨命名空间白名单校验（左右任一侧越界直接拒绝且不执行命令）、不透明键/非法路径深度拒绝、与 `get` 共用串行队列峰值 1、对上游返回多余字段或伪造明文字符时严格白名单重建过滤。
- [ ] **AC5（编排、子代理、提示词与值班台）**：`orchestrator.test.ts`、`runtime-runner.test.ts`、`status-page.test.ts` 覆盖：未配 `ack` 不注册 `release_secret_check`、配置后主会话与 `ops_inspector` / `log_analyst` 均注册且只读不触发 `mutated`、提示词含使用说明、`activity.ts` 的 `summarizeToolResult` 与 `describeToolCall` 正确展示并脱敏、`view.js` 已配置图标与标题。
- [ ] **AC6（跨仓构建与质量门禁）**：`flower` 侧 `npm run build`、`npm run typecheck`、`npx biome check apps/release-agent`、`npm run test --workspace @flower-ai/flower-release-agent` 全通过；`acme-release-agent` 侧 `python3 -m unittest discover -s skills/aliyun-ops/tests` 全通过。
