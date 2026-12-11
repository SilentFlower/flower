# 执行计划：Desktop 可靠性与诊断

> 配套 `design.md`。按顺序执行，每步完成后运行该步「验证」，通过再进入下一步。所有用户可见文案、代码注释用中文；公开函数补 JSDoc；跨层新增字段先读 `.trellis/spec/flower-desktop/frontend/index.md` 的 Pre-Development Checklist。
>
> 常用命令：
> - Desktop 全量：`cd apps/desktop && npm test`（= `node --test testing/*.test.mjs testing/preview/demo.test.mjs`）
> - Desktop 单文件：`cd apps/desktop && node --test testing/<文件>.test.mjs`
> - Biome：根目录 `npx biome check apps/desktop packages/agent-runtime`
> - 共享运行时：`npm run build -w @flower-ai/agent-runtime && npm test -w @flower-ai/agent-runtime && npm test -w @flower-ai/flower-code-reviewer`
> - 类型检查：根目录 `npm run build && npm run typecheck`（必须先 build，见 spec `index.md`）
> - Windows 候选包：`npm run package:windows -w @flower-ai/flower-desktop -- <electron.zip> <SHASUMS256.txt> <D:\…\candidate>`（官方 Electron 45.3.2）

---

## 步骤 0：基线

- [ ] 读 spec：`flower-desktop/frontend/{index,workbench-contracts,windows-verification}.md`、`agent-runtime/backend/{index,event-persistence}.md`。
- [ ] 跑一次全部验证命令记录基线（失败项先区分是否既有问题）。
- [ ] 准备 Windows 侧目录：Playwright 目录、证据目录、`run.cmd`（带空格的 EXE 路径写在批处理里）。

## 步骤 1：net.fetch 最小验证（Windows 闸门）

目的：在投入重试与代理之前，确认 Electron `net.fetch` 承载 openai SDK 的 SSE 流可用。

- [ ] `main.mjs`：静态导入 `net`、`session`；定义 `networkFetch = app.isPackaged ? (input, init) => net.fetch(input, init) : undefined`；传给 gateway 回调中的 `openModelStream`（`main.mjs:1210-1219`）、`openTitleStream`（`:2780-2781`）、`listAvailableModels`（`:1413`）；MCP 的 `fetch` 选项（`:226-232`）改用同一个 `networkFetch`。
- [ ] `gateway.mjs:101`：传给 fetcher 的选项加 `credentials: "omit"`。
- [ ] 假 electron：`testing/desktop-harness.mjs:136-138`、`testing/workspace-panel.test.mjs:604-607` 的导出清单与对象补 `net`（`fetch` 调用即失败）与 `session`（`defaultSession.setProxy` 记录配置）。
- [ ] `testing/mock-model.mjs` 增加可选 `faults` 脚本（按请求顺序消费）：`{ status, headers, body }`、`{ reset: true }`（响应前销毁连接）、`{ resetAfter: "文字" }`（输出部分 SSE 后销毁）、`{ silenceMs }`（输出部分后静默）、`{ slow: { chunks, gapMs } }`（分片间隔输出）、`{ redirect: 307 }`。同时记录每次请求的到达时间。
- [ ] 新建 `testing/verify-model-reliability-windows.mjs` 的第一阶段「net.fetch 探针」：启动候选包，配置回环模型服务；发一条请求，服务端分 10 片、每片间隔 500 毫秒，断言界面正文在流结束前已增长（逐块到达）；发一条请求并在第 3 片后点停止，断言 `cancelled` 且服务端连接被关闭；服务端返回 307，断言请求失败且未跟随跳转。
- 验证：
  - [ ] Linux：`cd apps/desktop && npm test`；`npx biome check apps/desktop`。
  - [ ] Windows：打包候选，运行探针阶段，以及 `verify-model-suite-windows.mjs`、`verify-markdown-windows.mjs`（此时 400 文案尚未改变）、`verify-ux-tier1-windows.mjs`（推理预览流式）、`verify-mcp-permissions-windows.mjs`。
- 闸门：任一流式或取消项不通过 → 停止实施，回退本步（不传 `networkFetch`），把「改用 `ses.resolveProxy` + undici ProxyAgent（需新增依赖）」提交用户决策。
- 回退点：删除 `networkFetch` 的传入即恢复 Node fetch。

## 步骤 2：gateway 重试、空闲超时与失败分类

- [ ] 新建 `workbench/model-failure.mjs`（纯函数，Main 与 worker 共用）：`failureText(kind, status)`、`isFailureText(text)`、`classify(probe, error, idleFired, published)`、`waitFor(verdict, attempt, policy)`、`retryAfter(headers)`、`networkCode(error)`、`errorCode(rawMessage)`（从原文提取 `"code"|"type"` 值）。文案与判定矩阵见 design A.5、C.1。
- [ ] `gateway.mjs`：
  - [ ] 删除 `AbortSignal.timeout(180000)`（`:92`）。
  - [ ] fetch 包装记录 `probe`（状态、`retry-after-ms` / `retry-after`、连接错误码），并包装响应体：每个分片重置空闲计时，读取失败记入 `probe.streamError` 后原样抛出。
  - [ ] `openModelStream` 返回自建 `createAssistantMessageEventStream()`，内部循环：缓存 `start`/`text_start`/`thinking_start`/`toolcall_start`，首个其他事件即发布；未发布的可重试失败按退避等待（等待可被 `signal` 打断）后重试，最多 3 次；用户中止原样转发；空闲超时改写为 `reason: "error"` 的「请求超时」；上下文超长改写为 `"exceeds the context window"`；其他失败把 `errorMessage` 改写为 `failureText`。
  - [ ] 新参数：`purpose`、`onRetry`、`log`、`policy`（只供单测）；同步校验与 `context-limit` 抛错保持原样（`:70-86`）。
  - [ ] `listAvailableModels` 复用分类与退避，每次尝试 8 秒，失败文案保持现有模型列表文案；新增 `options.log`。
- [ ] 新建 `testing/gateway-retry.test.mjs`：design「测试策略」表中 gateway 相关全部用例（`policy` 缩短到毫秒级，`retry-after-ms` 代替秒级等待）。
- 验证：`cd apps/desktop && node --test testing/gateway-retry.test.mjs`，再全量 `npm test`；`npx biome check apps/desktop`。
- 回退点：`retryPolicy.delays = []` 即关闭自动重试，空闲超时与文案保留。

## 步骤 3：重试状态与失败文案贯通（含共享运行时 `describeFailure`）

前置：「待确认」1 的答复。若用户选择宿主侧方案 W，跳过 3.1，改按 design C.3 备选实施。

### 3.1 共享运行时

- [ ] `packages/agent-runtime/src/types.ts`：`SessionGrant` 原生分支加 `describeFailure?(message: AssistantMessage): string | undefined`（JSDoc 写明异常、空串时回落默认文案，最长 200 字符）。
- [ ] `src/index.ts:643-644`：上下文错误之外、最后一条助手消息 `stopReason === "error"` 且提供钩子时，用钩子结果生成 `RuntimeError("agent-error", text)`；调用包 try/catch。
- [ ] `test/context-window.test.ts`：钩子返回值写入 `record.failure` 与终态事件；抛错或空串回落「模型运行失败」；未提供钩子不变；上下文错误优先。
- [ ] 新建 `.changeset/agent-runtime-reliability.md`：`"@flower-ai/agent-runtime": minor`，说明可选失败说明钩子（步骤 7 再补压缩策略）。
- 验证：`npm run build -w @flower-ai/agent-runtime && npm test -w @flower-ai/agent-runtime && npm test -w @flower-ai/flower-code-reviewer`；`npx biome check packages/agent-runtime`。

### 3.2 Desktop 贯通

- [ ] `worker.mjs`：`streamModel`（`:367-383`）在 `model` 帧带 `session` 与创建时的 `running.get(session)?.requestId`；授权 grant（`:589-596` 附近）加 `describeFailure: ({ errorMessage }) => (isFailureText(errorMessage) ? errorMessage : undefined)`。
- [ ] `runtime-host.mjs`：`createRuntimeHost` 新增可选 `onRetry`；`modelRequest`（`:147-175`）给 gateway 传 `purpose` 与 `onRetry`（仅当 `session`、`requestId` 为字符串）；错误改写（`:157-166`）改为白名单：超长标记 / `isFailureText` 原样 / 其余「模型请求未完成」。
- [ ] `main.mjs`：`prepare()` 的 `createRuntimeHost` 增加 `onRetry`，归属核对照 `onReasoning`（`:1183-1190`），转发 `{ kind: "model-retry", … }`；gateway 回调透传 `onRetry`、`purpose`。
- [ ] `renderer.js`：订阅分支（`:2441-2470`）处理 `model-retry`；`receiveRetry` 写 `record.retry` 并启动 1 秒节拍；`applyEvent`（`:1515-1567`）在 `text_delta`、`tool_started`、`cancelling`、`terminal` 清除，`receiveReasoning`（`:1696-1704`）也清除。
- [ ] `ui/agent.js`：新增并导出纯函数 `retryLabel(retry, now)`；回复头 `label`（`:1280-1284`）在运行中且有 `retry` 时显示重试文字，`dataset.state = "retrying"`。
- [ ] 测试：
  - [ ] 新 `testing/reliability-desktop.test.mjs`（harness）：503 → 429（`Retry-After: 2`）→ 重置 → 成功，`desktop.updates` 含 attempt 1/2/3 的 `model-retry`，终态 `succeeded`；401 终态文案含「认证失败」「HTTP 401」，`desktop.restart()` 后 `history` 仍为同一文案；重试等待中 `cancel` → `cancelled`，回环计数不再增加。
  - [ ] `testing/navigator.test.mjs`（或新 UI 单测）：`retryLabel` 倒计时与到点文案。
  - [ ] `testing/session-title-flow.test.mjs`：失败夹具 `{ status: 500 }`（`:25`）改为 400，断言「暂时无法生成标题：模型服务拒绝了请求」。
  - [ ] `testing/verify-markdown-windows.mjs:260,282`：断言改为「模型服务拒绝了请求，请检查模型名与服务设置。（HTTP 400）」；`:268-272` 用 `agentUI.thread` 渲染任意失败文本的检查保持不变。
- 验证：`cd apps/desktop && npm test`；`npx biome check apps/desktop`；根目录 `npm run build && npm run typecheck`。
- 回退点：Host 白名单退回固定文案即恢复「模型运行失败」；`model-retry` 为纯旁路，删除订阅即不显示。

## 步骤 4：网络代理

- [ ] 新建 `workbench/network-settings.mjs`：`normalizeProxy`、`proxyConfig`、`readProxySetting`（design E.2）。
- [ ] `main.mjs`：
  - [ ] `networkPath = join(directory, "network.json")`；`app.once("ready")`（`:3082`）创建窗口前同步读取并 `await session.defaultSession.setProxy(proxyConfig(proxy))`，失败时保持默认并（步骤 5 后）写日志。
  - [ ] `handle("save-proxy", (mode, url) => …)`：校验 → `writeJson(networkPath, { proxy })` → 默认会话与 `nativePanels.setProxy` → 返回规范化结果。保存串行化，避免连续点击交错。
  - [ ] `createNativePanelHost`（`:243-248`）传 `proxy: () => proxyConfig(proxy)`。
- [ ] `native-panels.mjs`：`browserFor` 首次创建分区（`:234`）后 `await network.setProxy(proxy())`；返回对象新增 `setProxy(config)`，分区存在时生效。
- [ ] `mcp.mjs` `transportFor`（`:276-296`）：注入 `fetch` 时包装 auth provider 的 `token()`，跳过到期前主动刷新（design E.4，注释写明原因）。
- [ ] `preload.cjs`：`saveProxy: (mode, url) => invoke("save-proxy", mode, url)`。
- [ ] 测试：
  - [ ] 新 `testing/network-settings.test.mjs`：合法地址（含 IPv6、缺省端口）、非法地址（https、socks、带用户名密码、带路径或查询、空）、模式映射、文件缺失与损坏。
  - [ ] `testing/reliability-desktop.test.mjs` 增加：`saveProxy("manual", "http://127.0.0.1:7890/")` 后假 `setProxy` 收到 `{ mode: "fixed_servers", proxyRules: "http://127.0.0.1:7890" }`，`network.json` 已写；`desktop.restart()` 后 ready 阶段即按文件调用。
  - [ ] `testing/native-panels.test.mjs`：假分区补 `setProxy`，断言创建与变更时收到配置。
  - [ ] `testing/mcp-oauth.test.mjs`：新增「本机令牌已到期，刷新经注入 fetch」用例（保存的 `tokensExpireAt` 设为过去，`remote.expire()` 使服务返回 401）。
- 验证：`cd apps/desktop && npm test`；`npx biome check apps/desktop`。
- 回退点：删除 `network.json` 即跟随系统；移除 `setProxy` 调用即恢复 Chromium 默认；MCP 包装可单独撤销。

## 步骤 5：运行日志

- [ ] 新建 `workbench/run-log.mjs`：`createRunLog`、`redact`（design F.1、F.2）。
- [ ] `main.mjs`：设定 `userData` 后（`:150-157`）`app.setAppLogsPath()`，创建 `runLog = createRunLog({ directory: app.getPath("logs"), home: app.getPath("home") })`；按 design F.3 接入记录点：`app-start`、gateway 的 `log`（模型、标题、列表）、`proxy-changed`/`proxy-failed`、`update-failed`（`announceUpdate` 中阶段变为 `error` 时记一次）、`renderer-gone`（`:3121`）。
- [ ] `mcp.mjs`：`createMcpManager` 新增可选 `log`，连接失败（`:353-362`，不含 stderr）、登录失败、刷新失败时调用。
- [ ] `runtime-host.mjs`：新增可选 `onLog`；`exit` 事件（`:237`）记 `worker-exit`（带退出码与是否预期）；命令超时（`:136-141`）记 `worker-timeout`；处理 worker 的 `{ kind: "log" }` 帧（只收 `worker-error`、字符串字段）。
- [ ] `worker.mjs`：末尾 catch（`:950-955`）对非 `RuntimeError` 发 `{ kind: "log", category: "worker-error", code, message }`。
- [ ] 假 electron：两个假 `app` 补 `setAppLogsPath() {}`；`workspace-panel.test.mjs:538-541` 的 `getPath` 断言加入 `"logs"`；harness 的 `getPath` 对 `logs` 返回 `join(profile, "logs")`。
- [ ] 测试：
  - [ ] 新 `testing/run-log.test.mjs`：行格式与白名单、`redact` 规则逐条、`maxBytes` 轮转、`now` 注入 + `utimes` 的 7 天清理、目录不可写时不抛错。
  - [ ] `testing/reliability-desktop.test.mjs` 增加：重试场景后日志有 3 条 `model-retry` 与 1 条 `retries: 3` 的成功记录；日志不含提问原文、API Key（回环用带 Key 的服务）与 baseUrl 路径。
- 验证：`cd apps/desktop && npm test`；`npx biome check apps/desktop`。
- 回退点：`createRunLog` 返回空实现即停写。

## 步骤 6：诊断栏目

- [ ] 新建 `workbench/diagnostics.mjs`：`diagnosticText(info)`（版本、平台、代理、模型摘要、MCP 摘要、压缩设置，经 `redact`）与 `diagnosticBundle(text, logs)`（单个文本，「待确认」2 若改为 zip 则在此实现）。
- [ ] `main.mjs`：`handle("diagnostics")`、`handle("open-log-folder")`、`handle("export-diagnostics")`（design G.3）；`PI_AI_VERSION` 从 `@earendil-works/pi-ai` 导入；`process.getSystemVersion?.()` 可缺省。
- [ ] `preload.cjs`：`diagnostics`、`openLogFolder`、`exportDiagnostics`（`copyText` 已有）。
- [ ] `index.html`：设置栏目新增「诊断」按钮（`#icon-report`）与 `#diagnostics-settings` 面板（版本信息、网络代理表单、运行日志三块）；引入 `ui/diagnostics.js`。
- [ ] `ui/management.js:8-17`：`panes` 增加 `diagnostics`。
- [ ] 新建 `ui/diagnostics.js`：`window.createDiagnostics(host)`；`managemententer` 时读取并渲染；代理单选切换显示地址输入；保存反馈；三个按钮及反馈（复制成功、已导出到路径、打开失败原因）。`renderer.js:292` 旁创建。
- [ ] `ui/README.md`：组件表补「诊断」与回复的重试状态说明。
- [ ] `testing/preview` 的替身 preload 若被页面加载路径调用到新接口，补空实现，保证 `demo.test.mjs` 通过。
- [ ] 测试（`testing/reliability-desktop.test.mjs`）：`diagnostics()` 字段齐全，`text` 不含 API Key、MCP 请求头与环境变量值、baseUrl 路径；`desktop.save(path)` 后 `exportDiagnostics()` 写出文件，含日志、不含会话正文与密钥；已存在文件时报错；`openLogFolder` 调用 harness 的 `shell.openPath` 替身（harness 补该方法并记录）。
- 验证：`cd apps/desktop && npm test`；`npx biome check apps/desktop`。
- 回退点：诊断面板与 IPC 独立，可整体撤下而不影响其他步骤。

## 步骤 7：自动压缩设置

- [ ] 共享运行时：
  - [ ] `types.ts`：`CompactionPolicy`；`SessionGrant` 原生分支加 `compaction?`。
  - [ ] `context-window.ts`：`CONTEXT_FULL_MESSAGE`；`createContextWindow(stream, initial, policy?)`；`prepare`、`forward` 按 design H.1 改动（阈值触发、找不到切点时在预算内照常发送、关闭时的两条失败路径）。
  - [ ] `index.ts`：导出 `CompactionPolicy`、`CONTEXT_FULL_MESSAGE`；`:623` 传 `grant.compaction`。
  - [ ] `test/context-window.test.ts`：design「测试策略」中的压缩用例；现有用例不改即通过。
  - [ ] 更新 `.changeset/agent-runtime-reliability.md` 说明压缩策略。
  - [ ] 验证：`npm run build -w @flower-ai/agent-runtime && npm test -w @flower-ai/agent-runtime && npm test -w @flower-ai/flower-code-reviewer`。
- [ ] Desktop：
  - [ ] `main.mjs`：`workbench.compaction` 默认值（`:180-188`）与 `loadLocal` 规范化；`state()` 输出；`handle("save-compaction")`（照 `save-instructions`，`:1463-1474`）；`createRuntimeHost` 传 `compaction`。
  - [ ] `runtime-host.mjs`：构造参数 `compaction`，`init` 帧（`:238`）携带。
  - [ ] `worker.mjs`：`init`（`:529-536`）与新 `compaction` 帧（`:858-859` 旁）保存策略；授权 grant 加 `compaction`；历史行与终态事件附 `contextFull`（导入 `CONTEXT_FULL_MESSAGE`）。
  - [ ] `preload.cjs`：`saveCompaction(auto, threshold)`。
  - [ ] `index.html` 模型设置概览（`#model-overview`，`:369` 起）新增「自动压缩」表单；`renderer.js` 填充与保存；上下文环注释（`:1142`）更新。
  - [ ] `renderer.js` 把「压缩上下文」点击处理（`:2362-2370`）抽成共用函数；`applyEvent` 终态记 `contextFull`；`ui/agent.js` 失败说明旁的「压缩上下文」按钮（仅 `contextFull`），可用性沿用 `syncCompact`（`:675-693`）。
  - [ ] 测试：`testing/context-continuity.test.mjs` 或 `reliability-desktop.test.mjs` 新增——阈值 50% 时较早出现摘要请求；关闭后超长请求失败、历史行 `contextFull: true`、无摘要请求；`save-compaction` 持久化并在重启后随 `init` 下发；非法阈值报错。
- 验证：`cd apps/desktop && npm test`；`npx biome check apps/desktop packages/agent-runtime`；根目录 `npm run build && npm run typecheck`。
- 回退点：Main 不下发 `compaction` 即恢复运行时原触发线。

## 步骤 8：规范与文档

- [ ] `.trellis/spec/flower-desktop/frontend/workbench-contracts.md` 新增场景：「模型请求重试、空闲超时与失败分类」「网络代理」「运行日志与诊断」，按现有 7 段格式写签名、契约、错误矩阵、测试要求。
- [ ] `.trellis/spec/agent-runtime/backend/event-persistence.md`「手动压缩」后补「自动压缩策略与失败说明钩子」。
- [ ] `.trellis/spec/flower-desktop/frontend/index.md` Pre-Development Checklist：假 electron 现含 `net`、`session`、`setAppLogsPath`；`getPath` 允许 `logs`。
- [ ] 本任务目录写 `verification.md`（步骤 9 的证据）。

## 步骤 9：Windows 验收

候选包：`npm run package:windows -w @flower-ai/flower-desktop -- …`，在私有桌面运行（`flower-ui-private-desktop.py` + `run.cmd`），结束写结果 JSON，截图与 ASAR SHA-256 记入 `verification.md`。收尾顺序、超时与 `taskkill` 规则按 `windows-verification.md` 第 3 节。

### 9.1 `testing/verify-model-reliability-windows.mjs`

用法：`<正式 EXE> <新证据目录> <Playwright 目录> [--long] [--system-pac]`。夹具：扩展后的 `mock-model.mjs`；新 `testing/fixtures/http-proxy.mjs`（回环 HTTP 代理，支持普通转发与 CONNECT，把 `*.flower.test` 解析到 127.0.0.1，记录经过的主机）；MCP 用 `fixtures/mcp-oauth-server.mjs`。

| 阶段 | 覆盖 | 断言 |
|---|---|---|
| 1 net.fetch 探针 | 逐块到达、停止、307 不跟随 | 正文在流结束前增长；`cancelled`；失败且服务端未收到跳转目标请求 |
| 2 重试序列 | 503 → 429（`Retry-After: 2`）→ 连接重置 → 成功 | 回复头依次出现「服务暂不可用，N 秒后第 1 次重试」「请求过于频繁…第 2 次」「连接中断…第 3 次」，最终正文完整、状态已完成；日志 3 条 `model-retry` |
| 3 不重试 | 401；429 `Retry-After: 120` | 回环只收到 1 次请求；`.message-error` 分别为认证失败（HTTP 401）、请求过于频繁（HTTP 429），且无等待 |
| 4 半途断开 | 输出一半后断开 | 不重试；已输出文字保留；点「重试」后新一轮成功 |
| 5 等待中停止 | 503 后在倒计时内点停止 | 「已取消」；回环请求数不再增加 |
| 6（`--long`） | 4 分钟分片流；输出后静默 130 秒 | 前者完整收到；后者「请求超时：模型服务连续 120 秒没有返回数据。」，状态「未完成」而非「已取消」 |
| 7 代理 | 模型服务地址 `http://model.flower.test:<端口>/compatible/v1` | 「手动」指向回环代理：回复成功且代理记录到该主机；「不使用代理」：失败为「无法连接…」且代理无新记录；重启后诊断页仍为「不使用代理」 |
| 8 MCP 经代理 | MCP HTTP 地址用 `mcp.flower.test`，手动代理 | 连接、OAuth 登录（`shell.openExternal` 替身）、调用成功，代理记录 `/register`、`/token`、`/mcp` 所在主机；本机令牌到期后刷新仍经代理 |
| 9（`--system-pac`，显式开启） | 跟随系统 + PAC | 脚本记录原 `HKCU\…\Internet Settings` 的 `AutoConfigURL`，设为回环 PAC 后再启动应用，断言模型请求经代理；`finally` 中恢复原值。默认不运行，不修改用户系统设置 |

NTLM/Kerberos 集成认证需公司环境，作为人工补充项记录在 `verification.md`，不阻塞。

### 9.2 `testing/verify-diagnostics-windows.mjs`

用法：`<正式 EXE> <新证据目录> <Playwright 目录>`。

| 阶段 | 覆盖 | 断言 |
|---|---|---|
| 1 日志位置与清理 | 启动前在 `<profile>/logs` 放 8 天前修改时间的旧文件与接近 5MB 的当前文件 | 启动后旧文件已删除；若干请求后出现轮转文件，单文件不超过 5MB |
| 2 日志内容 | 发带特征字符串的提问、使用带 Key 的服务与 MCP 令牌 | 每行可解析为 JSON，含 `t`、`p`、`c`、`host`、`status`、`durationMs`、`retries`；全部文件不含特征字符串、API Key、MCP 令牌、baseUrl 路径 |
| 3 诊断页 | 设置 →「诊断」 | 显示版本、平台架构、Electron/Chromium/Node 版本；「打开日志目录」调用 `shell.openPath` 替身且路径为日志目录；「复制诊断信息」读回剪贴板文本，不含 Key |
| 4 导出 | `dialog.showSaveDialog` 替身返回证据目录内路径 | 文件存在，含日志段落，不含会话正文、Key、令牌；再次导出同名报「目标文件已存在」 |
| 5 压缩阈值 | 模型上下文窗口设 8192，阈值 50% | 上下文约 50% 时出现摘要请求与「以上对话已自动压缩为摘要」分隔 |
| 6 关闭自动压缩 | 关闭开关后发超长输入 | 无摘要请求；`.message-error` 为「上下文已满…」，旁边「压缩上下文」可见，点击后 toast「已压缩上下文…」 |
| 7 重启保留 | 关闭并重启 | 压缩开关与阈值、代理选项保留 |

### 9.3 回归

`verify-markdown-windows.mjs`（已更新断言）、`verify-model-suite-windows.mjs`、`verify-model-presets-windows.mjs`、`verify-title-windows.mjs`、`verify-mcp-permissions-windows.mjs`、`verify-general-agent-windows.mjs`、`verify-native-panels-windows.mjs`、`verify-ux-tier1-windows.mjs`、`verify-windows.mjs`（`:522` 既有漂移按 spec 说明）。脚本早期断言失败时按 spec 用 `git show HEAD:<脚本>` 对改动前候选包跑基线判断是否既有漂移。

### 9.4 完成判定

- [ ] PRD 全部验收项在 `verification.md` 逐条对应证据（Linux 测试名或 Windows 结果 JSON 字段）。
- [ ] `cd apps/desktop && npm test`、`npx biome check apps/desktop packages/agent-runtime`、根 `npm run build && npm run typecheck`、共享运行时与 code-reviewer 测试全部通过。
- [ ] changeset 已就绪；如本轮随 Desktop 发版，另在 `apps/desktop/release-notes/<版本>.txt` 写用户可见变化（自动重试、失败原因、代理选项、诊断、压缩设置）。
