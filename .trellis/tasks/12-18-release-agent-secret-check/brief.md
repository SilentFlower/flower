# Brief — release-agent 占位符免打码与零明文密钥一致性校验

## Goal

- 在严格保证零明文密钥泄露的前提下，补齐 `release-agent` 对纯环境变量占位符的引用可见性，以及对生产 Kubernetes Secret 的零明文一致性、隔离性与格式校验能力。

## Scope

- **`flower` 仓库（`apps/release-agent`）**：
  - `src/ack.ts`：`maskSensitive` 放行纯环境变量占位符；`AckReader` 新增 `secretCheck`，落实白名单前置校验、与 `get` 共用串行队列及响应字段严格白名单重建。
  - `src/agent/tools.ts`、`src/orchestrator.ts`、`src/agent/session.ts`、`src/agent/prompts.ts`：注册只读工具 `release_secret_check`，接入主协调与 `ops_inspector` / `log_analyst` 只读子代理，并豁免编排副作用标记。
  - `src/activity.ts`、`ui/assets/view.js`：补充实时事件脱敏防线、工具调用目标摘要及值班台图标/中文名称。
  - `src/__tests__/` 与 `.trellis/spec/flower-release-agent/backend/release-contracts.md`：补全回归测试并同步更新契约文档。
- **`xhgj-release-agent` 仓库**：
  - `skills/aliyun-ops/scripts/ack.py`：新增只读子命令 `secret-check`（支持 `--via-workbench` 与直连模式）。
  - `skills/aliyun-ops/tests/test_secret_check.py`：新增单测覆盖全部比对场景、边界与零明文断言。

## Non-Goals

- 不包含 H0（HZERO）侧路由、客户端授权与转发核查（需另行申请只读 API 或只读库权限；期间 H0 侧仍保持未直验提示）。
- 不支持明文字面量传入比对或输出无盐哈希，避免工具退化为猜解/撞库入口。
- 本轮不包含自动 `git commit/push` 及 `xhgj-release-agent/scripts/deploy.sh` 生产发布；需两仓代码验证完毕并经人工确认后再提交部署。

## Technical Overview

- **占位符免打码**：`maskSensitive` 在容器 `env`、ConfigMap 扁平键、挂载文件（YAML/properties/JDBC/`-D`）及注解 JSON 中识别纯占位符（`${NAME}`、`${NAME:}`、`${NAME:-}`、`$(NAME)` 及外层配对引号）并原样保留；其余字面量与带非空默认值的占位符保持打码为 `***`；Kubernetes `Secret` 仍由 `sanitizeSecret` 先行强制收口为 `<REDACTED>`/`<EMPTY>`。
- **零明文密钥校验**：主容器 `release_secret_check({ left, right? })` 校验命名空间/资源名/键名/嵌套路径深度与不透明键黑名单后，串行调用 `ack.py secret-check`；`ack.py` 在单次 Workbench 会话（或直连会话）内去重拉取 1～2 个 Secret，在内存中完成 base64 解码、可选 `jsonPath` 提取、字节长度与空白/换行检测以及常量时间 `hmac.compare_digest` 比对（含去首尾空白 `trimmedEqual`），只返回封闭枚举和布尔/整数元数据，再由 `ack.ts` 按严格白名单字段重建返回给模型。

## Context & Decisions

- 生产 `release-agent` 镜像由 `/root/project/xhgj-release-agent/scripts/deploy.sh` 联合 `/root/project/flower` HEAD 与 `/root/project/xhgj-release-agent` HEAD 构建，两仓需配套演进。
- **【关键决定】字面量打码保持 `***` 而非改为新占位符**：兼容全部既有单测与值班台展示契约；由于纯 `${ENV_NAME}` 会原样保留，出现 `***` 即可明确区分硬编码字面量或带非空默认值的占位符。
- **【重要限制】仅允许校验白名单命名空间内非不透明 Secret 键，且空值/缺失侧禁止参与等值判断**：拒绝 `.dockerconfigjson`、`tls.*`、`release` 等不透明键；任一侧缺失或为空时返回 `comparable: false, equal: null`，避免空 Secret 在隔离检查中被误判为「与既有密钥不同」。
- **【重要限制】`release_secret_check` 仅接受集群内 Secret 引用、不接受明文输入，且 `right` 可选**：单传 `left` 时可用于排查单密钥是否存在末尾 `\n` 或首尾空白污染，双传时用于服务间一致性或调用方隔离性校验。
- **【关键决定】与 `release_ack_get` 共用串行队列并授予 `ops_inspector` / `log_analyst` 只读子代理**：避免多工具并发经 Workbench 在同一 ACK Worker 上排队超时，同时不触发编排层 `mutated` 副作用标记。

## Risks

- **【交付风险】双仓镜像须配套部署**：若线上仅更新 `flower` 代码而未同步更新 `xhgj-release-agent` 的 `ack.py`，调用 `release_secret_check` 会报未知子命令（不影响既有 `release_ack_get` 与上线主链路）；部署前需确认两仓均已提交并由 `deploy.sh` 联合构建。
- **【交付风险】零明文防线涉及双层脱敏**：`ack.py` 异常分支（如非法 base64、非法 JSON）与 `ack.ts` 重建层必须严格避免回显原始值，否则可能经会话快照流向无登录值班台；需以专门的零明文负向测试兜底。

## Acceptance

- `maskSensitive` 对纯 `${VAR}` / `${VAR:}` / `${VAR:-}` / `$(VAR)`（含外层配对引号）原样保留，对硬编码明文、带非空默认值 `${VAR:x}`、混合串、裸 `$VAR`、尾注串继续打码 `***`，`Secret` 资源不受影响且 30 万字符长串耗时 < 2s。
- `ack.py secret-check` 通过全套 `unittest`，覆盖等值/不等值、尾随 `\n` 差异（`equal=false, trimmedEqual=true`）、单侧格式检、JSON 嵌套路径（含带点号键名）、404/`NotFound`、空值不可比、同 Secret 去重拉取、不透明键拒绝及零明文输出断言。
- `flower` 侧 `ack.test.ts`、`orchestrator.test.ts`、`runtime-runner.test.ts`、`status-page.test.ts` 覆盖白名单校验、串行队列、字段重建过滤、主会话与子代理授权、提示词及值班台摘要展示。
- `xhgj-release-agent` 侧 `python3 -m unittest discover -s skills/aliyun-ops/tests` 与 `flower` 侧 `npm run build`、`npm run typecheck`、`npx biome check apps/release-agent`、`npm run test --workspace @flower-ai/flower-release-agent` 全部通过，且 `release-contracts.md` 已同步更新。

## Next Step

- 确认本 Brief 后，运行 `task.py start .trellis/tasks/12-18-release-agent-secret-check`，按 `implement.md` 先实现 `xhgj-release-agent` 的 `ack.py secret-check` 与单测，再完成 `flower` 侧代码、测试与契约更新。
