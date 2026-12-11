# Research: 可靠性（自动重试 / 跟随系统代理）、运行日志诊断与压缩阈值

- **Query**: 路线图第二节第 4、5 项的代码现状：模型请求链路与重试退避、各出站通道是否跟随系统代理、运行日志与诊断入口、自动压缩开关与阈值
- **Scope**: mixed（内部代码 + Electron/Node 官方文档 + QoneAgent 只读对照）
- **Date**: 2026-12-07

> 本文只写读到的事实，并标出 file:line。凡是按代码推断、没有实测的地方，都标了「推断」。

---

## 0. 结论速览

1. **模型 HTTP 请求在 Main 进程发出，不在 worker**。worker 只发 `model` 帧（`worker.mjs:367-383`）；Host 是 Main 里的一个模块，收到帧后调用 `gateway`，再进入 `openModelStream`（`runtime-host.mjs:147-175` → `main.mjs:1210-1219` → `gateway.mjs:69-103`）。HTTP 用 openai SDK 7.59.0，SDK 拿到的是 Main 的全局 `fetch`，也就是 Node 的 undici fetch。
2. **目前完全没有自动重试**。pi-ai 调 SDK 时写死 `maxRetries: 0`，自带的 `retryProviderRequest` 默认重试次数也是 0；Flower 没传 `maxRetries`。agent-runtime 和 pi-agent-core 都没有重试逻辑。
3. **原始错误在 Main 里就被换成了固定文案**（`runtime-host.mjs:157-166`），worker 和运行时只看得到「模型请求未完成」。所以 UI 上不管是 401、429、5xx 还是断网，统一显示「模型运行失败」（`packages/agent-runtime/src/index.ts:674`）。另外，180 秒总超时按代码推断会落成「已取消」，而不是「失败」。
4. **代理**：MCP HTTP、MCP 登录、Windows 稳定渠道更新、内置浏览器走 Chromium 网络栈，会跟随系统代理。**模型请求、模型列表、自动标题、MCP 令牌的主动刷新、QA 渠道更新走 Node fetch，不跟随系统代理**。Electron 45.3.2 内置的是 **Node 24.22.2 / undici 7.30.1**，不是 Node 22。
5. **日志**：Main、Host、Worker 都没有运行日志文件。worker 的 `stdio: "ignore"`，Main 全局只有一处 `console.warn`。
6. **压缩**：自动压缩已经有了，阈值写死在 `context-window.ts`，不可配置。手动压缩（详情卡上的「压缩上下文」）已经上线。

---

## A. 自动重试与退避

### A1. 一次模型请求的完整链路

| 步骤 | 位置 | 事实 |
|---|---|---|
| 1 运行时调用 streamFn | `packages/agent-runtime/src/index.ts:623-624` | 原生授权时 `createContextWindow(grant.streamFn, checkpoint)` 包一层窗口投影，再交给 pi-agent-core 的 `Agent`（`index.ts:811-829`） |
| 2 窗口投影 | `packages/agent-runtime/src/context-window.ts:345-406` | `forward()` 先 `prepare()`（需要时自动压缩），再调用宿主 stream。首个实质事件发出前，`start`、`text_start`、`thinking_start` 先缓存在 `pending`（`:385-388`）；之后 `published = true` |
| 3 worker 转成帧 | `apps/desktop/workbench/worker.mjs:367-383` | `streamModel` 新建本地事件流，`send({ kind: "model", id, context, maxTokens, reasoningOff })`。只转发 `maxTokens`，以及由 `purpose` 推出的 `reasoningOff`；pi 的其他 options（sessionId、maxRetryDelayMs 等）**不跨进程** |
| 4 Host 收帧 | `apps/desktop/workbench/runtime-host.mjs:202-204`、`:147-175` | `modelRequest` 调 `gateway(...)`，逐个事件 `send({ type: "model-event" })`；有异常就发 `model-failed`，`finally` 发 `model-end` |
| 5 Main 的 gateway 回调 | `apps/desktop/workbench/main.mjs:1210-1219` | `openModelStream({ settings, model, reasoning, context, signal, maxTokens })`，**没传 fetcher** |
| 6 gateway.mjs | `apps/desktop/workbench/gateway.mjs:69-103` | 默认 `fetcher = fetch`（`:69`）；本地先检查上下文上限（500 条消息、1.5M 字符、32MiB 图片，`:79-86`）；调用 `streamSimple`（`:88`）；`signal: AbortSignal.any([signal, AbortSignal.timeout(180000)])`（`:92`）；自定义 `fetch` 核对 URL 必须等于 `/chat/completions`，重写 authorization，并加 `redirect: "error"`（`:95-102`） |
| 7 pi-ai 适配 | `node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js:502-515`（streamSimple）、`:187`（createClient）、`:193-202`（请求与重试包装）、`:516-548` | `new OpenAI({ apiKey, baseURL, dangerouslyAllowBrowser: true, fetch, defaultHeaders })`，HTTP 由 **openai SDK 7.59.0** 发出，底层是传进来的 fetch，也就是 Main 的 Node 全局 fetch（undici） |
| 8 错误回传 | `runtime-host.mjs:157-166` | `error` 事件的 `errorMessage` 被改写：上下文超限是 `"exceeds the context window"`，其余一律是 `"模型请求未完成"`（注释：「SDK 的原始错误可能含网关返回体」）。`reason` / `stopReason` 原样保留 |
| 9 worker 收尾 | `worker.mjs:826-841`、`:444-470` | `model-event` 推进本地流；`model-end` / `model-failed` 走 `fail()`：如果还没收到终态事件，就补一个 `errorMessage: "模型请求未完成"` 的 error 事件 |
| 10 pi-agent-core | `node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:146-158` | 助手消息 `stopReason` 为 error 或 aborted 时直接 `agent_end`，**这条消息里的工具调用不会执行** |
| 11 运行时终态 | `packages/agent-runtime/src/index.ts:636-644`、`:672-693` | 最后一条消息 error → `failed`，aborted → `cancelled`；`failure` 默认是 `{ code: "agent-error", message: "模型运行失败" }`（`:674`），只有窗口错误才带 `context-window.ts` 的文案 |
| 12 UI | `apps/desktop/workbench/renderer.js:1563-1566`、`ui/agent.js:1301-1302`、`ui/agent.js:3-12` | `record.failure = event.failure?.message`，显示在 `.message-error`；状态文字：failed 是「未完成」，cancelled 是「已取消」。系统通知是「任务未完成：<首句>」（`main.mjs:1100-1106`） |

终态类别与文案（读代码得出）：

| 情况 | 终态 | 显示文案 |
|---|---|---|
| 401/403/429/5xx、断网、DNS 失败、流中断 | `failed` | 「模型运行失败」（`index.ts:674`；Windows 验收脚本 `testing/verify-markdown-windows.mjs:260,282` 断言的就是这句） |
| 服务端报上下文超长，且压缩后仍放不下 | `failed` | 「当前模型窗口放不下系统工具和本轮材料。请减少附件或为该模型配置更大的有效窗口。」（`context-window.ts:20`） |
| 自动摘要失败 | `failed` | 「会话摘要未完成，原始记录已保留。请重试，或调整当前模型的上下文窗口。」（`context-window.ts:21`） |
| 本地超出请求限制（gateway 抛 `context-limit`） | `failed` | `model-failed` 带 `overflow: true`，worker 补一个 overflow 事件（`runtime-host.mjs:170`、`worker.mjs:838-840`），之后走窗口溢出流程 |
| 用户取消 | `cancelled` | 「已取消」 |
| **180 秒总超时（推断）** | `cancelled` | pi-ai 在 catch 里用 `options.signal.aborted ? "aborted" : "error"`（`openai-completions.js` catch 段），而传进去的是 `AbortSignal.any([用户信号, timeout(180000)])`，超时也会被标成 `aborted`；运行时把 aborted 判成 `cancelled`（`index.ts:641`）。这 180 秒覆盖整个流（包括长输出），不只是建连阶段 |
| 工作进程退出 | Main 把 `gatewayError` 设为「工作进程已关闭，请重新发起任务。」 | `main.mjs:1207` |

### A2. 现有重试 / 退避能力

| 层 | 事实 | 位置 |
|---|---|---|
| openai SDK 7.59.0 | 构造参数 `maxRetries` 默认 2（`normalizeRetries` 遇到非法值返回 2），默认超时 600000ms。SDK 自带重试**不重试已开始流式的请求体**（`hasStreamingBody`） | `node_modules/openai/client.js:1507-1508`、`:1824`、`:890-904` |
| pi-ai openai-completions | 每次调用 SDK 都**写死 `maxRetries: 0`**，外面套 `retryProviderRequest(..., { maxRetries: options?.maxRetries, maxRetryDelayMs, signal })` | `openai-completions.js:193-202` |
| pi-ai `retryProviderRequest` | `maxRetries` 默认 **0**（`options.maxRetries ?? 0`）。只包住 `.withResponse()`，也就是**拿到响应头之前**的失败。可重试条件：`x-should-retry`；没有 status（连接错误）；408、409、429、≥500。延时优先用 `retry-after-ms`、`retry-after`（超过 `maxRetryDelayMs`，默认 60s，直接报错），否则 `min(0.5·2^n, 8)` 秒 × (1 − 0~25% 抖动)。退避等待可以被 signal 中断 | `node_modules/@earendil-works/pi-ai/dist/utils/provider-retry.js:1-96` |
| pi-ai 类型注释 | 写着「OpenAI and Anthropic SDK clients default to 2」，但 openai-completions 实际给 SDK 传的是 0 | `pi-ai/dist/types.d.ts:94-105` |
| pi-ai `retry.js`（导出但 Flower 没用） | `isRetryableAssistantError(message)` 用**英文错误文本**正则判断：overloaded、rate limit、429/5xx、fetch failed、ECONNRESET、timeout、terminated、stream ended 等算可重试；insufficient_quota、billing、quota exceeded、各类用量上限算不可重试。`retryAssistantCall`、`retryDelayMs`（`baseDelayMs·2^(n-1)`，上限 60s） | `pi-ai/dist/utils/retry.js:4-28`、`:29-123`、`:124-129`、`:166-226`；`pi-ai/dist/index.d.ts:29` 导出 |
| pi-agent-core | 只有 `maxRetryDelayMs` 透传，没有 `maxRetries` 和重试循环 | `pi-agent-core/dist/agent.js:118-119`、`:146`、`:317` |
| agent-runtime | 搜 `retry\|backoff\|429\|overloaded` 没有实现，只有一句注释「agent_end 的监听器与 SDK 重试可能尚未结束」 | `packages/agent-runtime/src/index.ts:633` |
| Flower Desktop | gateway 没传 `maxRetries` / `maxRetryDelayMs`（`gateway.mjs:88-103`）；模型列表 8 秒超时，不重试（`gateway.mjs:15`）；MCP 连接失败后 30 秒内不重连（`mcp.mjs:33`、`:328`），这是节流，不是退避重试 | — |
| 参考：pi-coding-agent（Desktop 没用） | `_isRetryableError` 先排除上下文溢出，再调 `isRetryableAssistantError`；`_prepareRetry` 按设置的次数指数退避，发 `auto_retry_start/end` 事件，并把失败那次从模型投影里剔除后 `continue` | `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3146-3236` |

**结构约束**：worker 和运行时看到的 `errorMessage` 已经是「模型请求未完成」（`runtime-host.mjs:163`），在 worker 或 agent-runtime 里调 `isRetryableAssistantError` 永远返回 false（它的正则都是英文）。原始错误文本（带 status 前缀，例如 `429 ...`，格式见 `pi-ai/dist/utils/error-body.js:139-146`）只在 Main 的 `modelRequest` 改写之前存在。

### A3. 手动重试的语义，以及流式中途失败的边界

- 入口：`preload.cjs:112` `retryRequest` → `main.mjs:2928-2937` `handle("retry-request")`（任务里说的「约 2541 行」，实际在 2928 行）。
  - 先过 `retryableRequest` / `unfinishedRequest`（`main.mjs:2754-2777`）：只接受当前选中会话，状态必须是 `failed | cancelled | interrupted | denied`，并且有 `input`，否则报「只能重试或编辑未完成的请求。」
  - 用**原输入、原附件、原技能**通过 `queue.accept(...)` 新建一轮（`main.mjs:2935`）。原记录留在历史里；会话忙时排队。
- UI：`ui/agent.js:1289-1293`，未完成状态显示「重试」，`interrupted` 显示「继续任务」。重启后批量的「全部继续」走同一套语义（`main.mjs:2946-2975`）。
- 失败那一轮落盘了什么（`packages/agent-runtime/src/index.ts:672-693`）：
  - `snapshot.messages` **只在 succeeded 时**更新（`:677-691`），失败或取消时不写入本轮的助手和工具消息；
  - 失败或取消时调 `rememberToolReceipts`（`:692`、`:888-902`）：把本轮已执行工具的结果（每条最多 2048 字）作为 `flowerToolReceipt` 追加到 messages，并提示模型「续接时核对已发生的操作，避免直接重复外部写入」；
  - `record.text` 是 `text_delta` 逐段累加并落盘的（`:741`），失败那一轮已经输出的部分文字留在原记录里显示，新一轮从空文本开始。
- 已执行的工具会不会重复执行：
  - 同一请求内，前几轮工具已经执行（写文件、跑命令都不回滚）。手动重试从上一次成功的快照加工具回执重新开始，**模型可能再次调用同样的工具**，只靠回执提示来避免；
  - 出错的那条助手消息里的工具调用不会执行（`agent-loop.js:146-158`）。
- 不同层自动重试的边界（读代码得出）：
  1. **pi-ai `retryProviderRequest`（传 `maxRetries`）**：只覆盖响应头之前的失败，那时还没有任何事件发出，重试对上层完全透明。拿到 200 之后 SSE 中断不覆盖。总超时 180 秒（`gateway.mjs:92`）也算在退避等待里。
  2. **context-window `forward()`**：`published === false` 时（只缓存了 start、text_start、thinking_start），pi-agent-core 和运行时都还没收到内容事件，这个时刻在投影层重发不会产生重复文字。服务端上下文溢出已经在用这个机制：`if (!force && !published) return forward(true)`（`context-window.ts:381-383`）。
  3. **已经 published 之后**：text_delta 已经交给 pi-agent-core，并累加进 `record.text`。整轮重发会造成文字重复；要像 pi-coding-agent 那样剔除失败消息再 `continue`，需要运行时支持。

### A4. 错误类别与能否安全自动重试（按读到的代码和 pi-ai 内置规则整理）

| 类别 | 典型表现 | 自动重试是否安全 | 依据 |
|---|---|---|---|
| 连接失败（DNS、拒绝连接、重置、TLS 前断开） | SDK `APIConnectionError`，status undefined；文本含 `fetch failed`、`ECONNRESET`、`ENOTFOUND` | 可以（请求未送达或未响应，且还没发出事件） | `provider-retry.js:15-16`、`retry.js:57-86` |
| 连接或头部超时 | `APIConnectionTimeoutError`、`timed out` | 可以 | `retry.js:84-85`、`openai/client.js:884-930` |
| 429 限流 | `429`、`rate limit`、`too many requests`，常带 `retry-after` | 可以，但要按 `retry-after` 等，有上限 | `provider-retry.js:19`、`:29-45` |
| 429 配额或计费耗尽 | `insufficient_quota`、`billing`、`quota exceeded` | **不可以**（几小时级或需要充值） | `retry.js:4-28` |
| 5xx、overloaded、503、`server_busy` | `500/502/503/504/520/524`、`overloaded` | 可以 | `provider-retry.js:20`、`retry.js:31-43` |
| 408、409 | — | SDK 规则算可重试 | `provider-retry.js:17-18` |
| 流已开始后中断 | `terminated`、`stream ended`、`Stream ended without finish_reason`（`openai-completions.js` 流末尾检查） | 发布前（A3-2）安全；发布后会重复文字 | `retry.js:86-105` |
| 401、403 | 认证或权限 | **不可以** | 不在可重试 status 里 |
| 400、404、422 | 参数、模型名、请求体错误 | **不可以** | 同上 |
| 上下文超长 | `isContextOverflow` | **不重试**，走压缩（已经实现） | `context-window.ts:381-383`、`runtime-host.mjs:163` |
| 用户取消 | `signal.aborted` | **不可以** | `provider-retry.js:85-86` |
| 180 秒总超时（当前标成 aborted） | 和用户取消同一个 `stopReason` | 现在**分不出来**：都是 aborted | `gateway.mjs:92` |

---

## B. 跟随系统代理

### B1. 各出站通道用的网络栈

| 通道 | 发起位置 | 网络栈 | 跟随系统代理？ | 位置 |
|---|---|---|---|---|
| 模型流式请求 | Main | openai SDK + **Node 全局 fetch（undici）** | **否** | `main.mjs:1210-1219`、`gateway.mjs:69,101` |
| 模型列表 `/models` | Main | Node fetch | **否** | `main.mjs:1413`、`gateway.mjs:11,18` |
| 自动标题、用 AI 重命名 | Main | `openModelStream`，即 Node fetch | **否** | `main.mjs:2780-2781` |
| 手动或自动压缩的摘要请求 | 同模型请求 | Node fetch | **否** | `context-window.ts:239-244` 走同一条 streamFn |
| MCP Streamable HTTP | Main | 正式包注入 `net.fetch`（Chromium）；开发和测试是 Node fetch | 正式包：**是** | `main.mjs:226-232`、`mcp.mjs:131,293` |
| MCP OAuth 登录（发现、注册、换令牌） | Main | 注入的 fetch，即 net.fetch | 正式包：**是** | `mcp.mjs:716-719` |
| MCP 401 后的令牌刷新 | Main | 用 transport 的 fetch，即 net.fetch | 是 | `pi-mcp/dist/oauth/auth-provider.js:65`、`transports/streamable-http.js:208-211,293-306` |
| **MCP 令牌到期前的主动刷新** | Main | `refresh(token)` 没传 fetch，默认 `globalThis.fetch`（Node） | **否** | `pi-mcp/dist/oauth/auth-provider.js:29,56` |
| MCP stdio 子进程 | Main 启动 | 子进程自己联网；环境是 `{...process.env, ...env}` | 只继承显式的 `HTTP(S)_PROXY` 环境变量，系统代理设置不会转成环境变量 | `pi-mcp/dist/transports/stdio.js:81` |
| 模型执行的命令 | Main 启动 | 同上，环境过滤掉 `ELECTRON_*` 等 | 同上 | `shell-runner.mjs:106-109,307` |
| Windows 更新（稳定渠道） | Main | `net.request`（Chromium） | **是**（注释：「将 Electron 的系统代理网络请求接入更新校验」） | `main.mjs:3249-3254`、`desktop-update.mjs:56-91` |
| Windows 更新（QA 等非稳定渠道） | Main | 默认 `fetcher = fetch`（Node） | **否** | `desktop-update.mjs:324` |
| macOS 更新 | Main | Electron `autoUpdater`（Squirrel.Mac）`setFeedURL` | 推断：跟随（由系统网络栈处理），代码里看不出来 | `desktop-update-macos.mjs:145` |
| 内置浏览器 | Main 创建 `WebContentsView` | Chromium，独立分区 `session.fromPartition("flower-panel-<uuid>")` | **是**（Chromium 默认用系统设置；没有调用 `setProxy`） | `native-panels.mjs:169-185,235-248` |
| worker | utilityProcess | **不联网**（模型、MCP、命令都通过 Main） | — | `worker.mjs:367-383`；环境只保留 systemroot/windir/temp/tmp：`runtime-host.mjs:28-35` |

补充事实：
- Main 没有任何 `setProxy`、`resolveProxy`、`app.on("login")`（`grep` 结果为空）。Chromium 侧遇到需要 Basic 认证的代理时，Electron 默认取消认证（Electron 文档 `app.md`「Event: 'login'」：「The default behavior is to cancel all authentications」）。
- Main 加了 `disable-background-networking` 开关（`main.mjs:3081`），和代理无关。
- 官方文档（Electron v45.3.2 `docs/api/net.md:1-24,67-96`）：`net` 使用 Chromium 网络库，「Automatic management of system proxy configuration, support of the wpad protocol and proxy pac configuration files」，并支持 basic、digest、NTLM、Kerberos、negotiate 代理认证；`net.fetch`「differs from Node's fetch(), which uses Node.js's HTTP stack」，请求发自 default session。

### B2. 可行方案涉及的事实

**运行环境版本**（`releases.electronjs.org/releases.json`）：Electron **45.3.2**（2026-11-12）内置 **Node 24.22.2**、Chromium 156。Node 24.22.2 的 `deps/undici` 是 **7.30.1**。本机命令行 Node 是 22.23.4（undici 6.29.1），只用于测试，不是运行时。

**根 node_modules**：
- `undici@8.12.4`（engines `node >=22.19.0`），依赖方是 code-reviewer、pi-coding-agent，另外是 openai 的**可选 peer**（`openai/package.json:291,308`）。`@electron/get` 下另有 undici 7.30.2（开发依赖）。
- `http-proxy-agent@9.1.0`、`https-proxy-agent@9.1.0`、`proxy-agent-negotiate@1.1.0` 是 pi-ai 的依赖，只有 bedrock 适配用到（`pi-ai/dist/api/bedrock-converse-stream.js:3-4,104-111`）。openai-completions 不读代理环境变量。
- Desktop 的 `apps/desktop/package.json` **没有声明 undici**。打包用 `npm ci --workspace @flower-ai/flower-desktop --omit=dev`（`apps/desktop/scripts/package-windows.mjs:99-114`），可选 peer 不会自动安装。推断：要在正式包里用 undici，必须显式加依赖。

**方案 1：Main 里把模型请求改走 `net.fetch` / `session.fetch`**
- 已有先例：MCP 用 `app.isPackaged ? net.fetch : undefined`（`main.mjs:226-232`），更新用 `net.request`（`main.mjs:3249-3254`）。
- 接入点：`openModelStream` 已经有 `fetcher` 参数（`gateway.mjs:69,101`），`listAvailableModels` 也有（`gateway.mjs:11`）。
- 支持程度（官方文档）：系统代理、PAC、WPAD、NTLM/Kerberos/Negotiate 都由 Chromium 处理；Basic/Digest 需要在 `app` 上处理 `login` 事件（Main 目前没有）。`net.fetch` 不支持 `data:`/`blob:`，返回的 `.url`、`.type` 不准（`net.md:97-102`）。
- 没核实：`redirect: "error"`（`gateway.mjs:101`）在 net.fetch 里的行为、SSE 长流的表现、与 openai SDK 的组合，本地都没有实测（本机没装 Electron）。

**方案 2：`ses.resolveProxy(url)` 解析后交给 undici `ProxyAgent`**
- `ses.resolveProxy(url)` 返回 `Promise<string>`，是 PAC 风格的路由串，例如 `PROXY h:p; DIRECT`（`session.md:861-865`）。`app.resolveProxy` 用于 utility process 的 net（`app.md:1947-1951`）。`ses.forceReloadProxyConfig()` 可以重新拉取 PAC（`session.md:867-869`）。
- PAC 由 Chromium 求值，按 URL 取结果，所以 PAC 实际可用，但只能按 origin 逐个解析。
- undici 8 `ProxyAgent`：只支持 Basic 代理认证（来源是 URI 里的用户名密码，或 `token`、`auth`）（`undici/lib/dispatcher/proxy-agent.js:134-144`）；`socks5:`/`socks:` 会交给 `Socks5ProxyAgent`（`:156-158`）；**不支持 NTLM/Kerberos**。
- Node 内置 fetch 可以在 init 里传非标准的 `dispatcher`（undici fetch 用 `getRequestDispatcher(requestObject)`，见 `@electron/get/node_modules/undici/lib/web/fetch/index.js:254`）；不传时用全局 `Symbol.for('undici.globalDispatcher.2')`（undici 7 和 8 的 `lib/global.js:5-6`）。
- undici 8 的 `setGlobalDispatcher` 会同时写 `.2` 和 `.1` 两个符号，`.1` 写入时包一层 `Dispatcher1Wrapper`（`undici/lib/global.js:18-53`）。
- 版本混用的风险：openai SDK 专门有报错提示「undici dispatcher, such as ProxyAgent, that is incompatible with the fetch implementation」，建议用同一个 undici 包的 fetch 配 ProxyAgent（`openai/client.js:1898-1902`）。Node 24.22 内置的是 undici 7.30.1，用户态是 8.12.4，属于跨大版本（这里只陈述存在差异，没有实测）。
- 接入点：gateway 的自定义 fetch（`gateway.mjs:95-102`）可以把 dispatcher 加进 options，或者换成 undici 包自己的 `fetch`。

**方案 3：Node 内置的环境变量代理**
- `NODE_USE_ENV_PROXY=1` / `--use-env-proxy`（Node v24.0.0 加入，Stability 1.1），让内置 fetch 和 http 读取 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`（`nodejs.org/docs/latest-v24.x/api/cli.md`「NODE_USE_ENV_PROXY」）。
- `http.setGlobalProxyFromEnv([proxyEnv])`（v24.14.0 加入）可以在运行时对 fetch 和 http 全局启用，会覆盖已设置的 undici 全局 dispatcher（`api/http.md`「http.setGlobalProxyFromEnv」）。代理 URL 支持 `http://user:pass@host:port`。
- 这只认环境变量风格的固定代理，**不支持 PAC/WPAD**。Electron 主进程是否接受 `NODE_USE_ENV_PROXY` 没有核实。
- undici `EnvHttpProxyAgent` 同样只读环境变量（`undici/lib/dispatcher/env-http-proxy-agent.js:186`）。

### B3. QoneAgent 的「跟随系统代理」实现（只读，提交 `0ae08d3` 2026-11-21「feat: system proxy for tools ...」）

- 进程结构：sidecar 是用 `spawn(process.execPath, [script], { env: { ELECTRON_RUN_AS_NODE: "1", QONE_SYSTEM_PROXY: "1", QONE_TOOL_PROXY_ENV: JSON } , stdio: [..., "ipc"] })` 启动的 Node 模式子进程（`/root/project/QoneAgent/apps/desktop/electron/sidecar.ts:47-68`）。模型请求在这个子进程里发出。
- 解析：子进程发 `{ type: "network.proxy.resolve", id, origin }`，Main 只接受 http/https 的 origin，调用 `session.defaultSession.resolveProxy(url.origin)`，回 `network.proxy.resolved`（`sidecar.ts:71-79`）。子进程这边等待超过 5 秒、断开或取消都算失败（`apps/agent-runtime/src/system-proxy.ts:82-108`）。
- 分发：`installSystemProxy` 基于 `undici.Agent().compose(...)` 做路由，每个请求按 origin 解析：回环地址直连（`:28`）；路由串**只取第一项**，不回落 DIRECT（注释「Do not bypass a failed proxy by falling back to DIRECT」，`:10-21`）；支持 `PROXY`、`HTTPS`、`SOCKS5`，路由里带用户名密码直接拒绝；每个代理缓存一个 `undici.ProxyAgent`（`:71-73`）；旧版 handler 走 `Dispatcher1Wrapper`（`:40,78`）；最后 `undici.setGlobalDispatcher(router)`（`:79`）。依赖 `undici@8.12.4`、`proxy-from-env@2.1.0`（`apps/agent-runtime/package.json`）。
- 显式环境变量优先：只要已有 `HTTP(S)_PROXY`、`ALL_PROXY`、`NO_PROXY`，就不用系统解析，改用 `proxy-from-env`（`system-proxy.ts:29,36`；`packages/protocol/src/proxy-environment.ts:3-5`）。
- 工具子进程：Main 用 PowerShell 读 `HKCU\...\Internet Settings`，**只导出手动代理**（PAC 或自动检测时不导出），转成 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`，并加 `NODE_USE_ENV_PROXY=1`（`apps/desktop/electron/tool-proxy.ts:12-47`；`proxy-environment.ts:7-27`；`system-proxy.ts:109-111`）。
- web_fetch 工具单独用 `ProxyAgent({ proxyTunnel: true })`，并固定 IP 防 DNS 重绑（`apps/agent-runtime/src/web-fetch-transport.ts:27-56`）。
- 没有设置界面开关（`QONE_SYSTEM_PROXY` 无条件设为 1）；没有 `login` 处理，也就没有代理认证。
- 测试：`apps/agent-runtime/test/system-proxy.test.ts:9` 覆盖内置 fetch、重定向、WebSocket，以及失败或取消的请求不重放。
- 和 Flower 的差别（事实）：Flower 的模型请求在 Main 里发出（B1），Main 可以直接调 `session.resolveProxy` 或 `net.fetch`，不需要 QoneAgent 那条 IPC 链路。

---

## C. 运行日志、诊断与压缩阈值

### C1. 日志现状

- **没有运行日志文件**。在 `apps/desktop/workbench/*.mjs` 里搜 `console.`、`appendFile`、`setAppLogsPath`、`getPath("logs")`、`crashReporter`、`netLog`、`enable-logging`：
  - Main 全局只有一处 `console.warn("Flower 系统托盘初始化失败", error)`（`main.mjs:3165`），正式包里用户看不到；
  - worker 用 `utilityProcess.fork(..., { stdio: "ignore" })` 启动（`runtime-host.mjs:31-35`），输出被丢弃；
  - Host（`runtime-host.mjs`）不写日志；
  - 没有轮转，也没有敏感信息过滤，因为根本没有日志。
- **原始模型错误不落任何地方**：Main 的 `modelRequest` 只转发固定文案（`runtime-host.mjs:156-166`），会话记录里只有 `failure: { code: "agent-error", message: "模型运行失败" }`（`packages/agent-runtime/src/index.ts:674`）。状态码和网关返回体都拿不到。
- 资料目录（用户能找到的落盘文件）：
  - `userData`：没有 `--user-data-dir` 时是 `<appData>/Flower Desktop Open`，QA 渠道是 `Flower Desktop Update QA`（`main.mjs:150-157`）；工作台目录是 `<userData>/local-workbench`（`main.mjs:165`）；
  - 目录内容：`workbench.json`、`model.json`、`window-state.json`（`main.mjs:167-170`），`automation.json`（`:210`），`sessions/<id>.json`（含 `attachment-assets/`、`turn-changes/`，`main.mjs:261`、`main.mjs:1736-1741`），`mcp-servers.json`、`mcp-trust.json`（`mcp.mjs:138-139`），`permission-rules.json`（`permission-rules.mjs:46`），`local-extensions.json`（`local-extensions.mjs:215`），`command-output/<session>/<id>.log`（后台命令输出，`shell-runner.mjs:226,281`；执行器创建时删除，见 spec `workbench-contracts.md:765`），`updates/`（`desktop-update.mjs:341`）。
- 和诊断相关的现成信息：
  - 会话记录里每个请求有 `status`、`failure`、`steps`、`toolResults`、`startedAt`、`endedAt`，但这些文件也装着**完整对话和工具结果**，属于用户数据；
  - MCP 连接失败时，失败原因里带 stdio stderr 的最后 2048 字符（`mcp.mjs:359-362`），只在内存和界面里。
- 敏感信息现状：
  - API Key、MCP 密钥和 OAuth 令牌都用 `safeStorage` 加密保存（spec `workbench-contracts.md:658`）；
  - openai SDK 自带日志脱敏规则（`openai/client.js:1509-1511`），但 Flower 没开 SDK 日志。
- 用户能找到的只有版本号：侧栏「设置」胶囊显示「版本 x」（`renderer.js:1220`、`index.html:175`）；应用更新页显示「当前版本 x · 稳定渠道」（`ui/conversation-actions.js:518`）。**没有**「打开日志目录」或诊断入口。

### C2. 诊断入口可用的素材与 IPC

- 可取的信息：
  - 应用版本：`app.getVersion()`，已在 `state()` 中（`main.mjs:379`），更新状态里另有 `currentVersion`（`main.mjs:313`）；
  - 平台与架构：`process.platform`、`process.arch`（`main.mjs:146-147,3237`）；
  - Electron、Chromium、Node 版本：`process.versions`，代码里还没用到；
  - pi 版本：worker 初始化返回 `{ pi: PI_AI_VERSION, pid }`（`worker.mjs:681`）；
  - 更新渠道：`updateChannel.id`（`main.mjs:149`）；
  - 模型的非敏感描述：`publicService(...)`（`main.mjs:394-395`）；
  - MCP 服务状态：MCP 管理器有 `listMcpServers`（spec `:638`）；
  - 资料目录：`app.getPath("userData")` 和 `directory`。
- 可复用的 Main 能力（都已在 `main.mjs:6-22` 静态导入）：

| 能力 | 现有用法 |
|---|---|
| `shell.showItemInFolder(path)` | 路径右键菜单「在文件夹中显示」，`main.mjs:2150`，文案 `revealLabel` 来自 `context-menu.mjs` |
| `shell.openPath(path)` | `open-artifact`，`main.mjs:3071-3079` |
| `shell.openExternal(url)` | `open-reply-link`，`main.mjs:2455` |
| `dialog.showSaveDialog` | 导出会话 HTML，`main.mjs:2661-2668` |
| `clipboard.writeText` | `copy-reply`，`main.mjs:2447-2454` |

- 新增 IPC 的约束：
  - preload 和 Main 两边都要加（spec `index.md`「Pre-Development Checklist」）；
  - 新的 electron 具名导入、新的 `app.getPath(name)` 取值要同步改 `testing/workspace-panel.test.mjs` 里的假 electron 模块（同一份清单）。
- 设置栏目现有 6 个：模型与服务商、外观、全局指令、MCP、权限规则、应用更新（`index.html:351-359`）。**没有**「通用」「网络」「诊断」页。

### C3. 自动压缩现状与「开关 + 阈值」涉及的层

**触发条件与阈值（`packages/agent-runtime/src/context-window.ts`）**

- `budgets(model)`（`:65-76`），其中 W 是 `model.contextWindow`：
  - `output = min(maxTokens || 4096, floor(W/5))`
  - `input = W − output − max(64, floor(0.08·W))`
  - `summary = min(maxOutput, 1536, floor(W/7))`
- 触发（`:350-366`）：每次模型调用都会触发 `prepare(false)`，包括同一请求里工具循环的每一轮。投影后的估算 token 数（中文按保守口径，`:46-63`）`> input` 时自动压缩。
- 压缩目标：
  - 普通情况是 `0.92 × input`（`:358`）；
  - 服务端报上下文溢出、且还没发出内容时，`forward(true)` 强制按 `0.73 × 当前大小` 再试一次（`:358`、`:381-383`）；
  - 切点由 `chooseCut` 决定：保留当前用户消息，工具结果和对应调用一起保留或一起进摘要（`:132-156`），并预留 `1.5 × summary + 24`（`:359`）。
- 摘要：分批调用模型（`summarize`，`:213-265`），提示词在 `:18-19`，`purpose: "summary"`，worker 据此关闭推理（`worker.mjs:376,381`）。失败时报 `summaryError`（`:21`）。
- 检查点：只在请求 **succeeded** 时写入 `snapshot.contextCheckpoint`（`index.ts:684-691`）。失败或取消时，本轮的自动摘要作废。
- Desktop 的取值：
  - `maxTokens` 固定 4096（`model-settings.mjs:92`）；
  - W 优先取用户为单个模型填的「上下文窗口」（1024 到 10,000,000，`model-settings.mjs:18-26`；保存在 `model-library.mjs:60-66`），其次是 pi 目录里的值，最后兜底 32768（`model-settings.mjs:28-45`）。
- 按公式算出的触发点（触发 token 数 / W）：

| W | 触发 token 数 | 占比 |
|---|---|---|
| 8,192 | 5,899 | 72.0% |
| 32,768 | 26,051 | 79.5% |
| 128,000 | 113,664 | 88.8% |
| 200,000 | 179,904 | 90.0% |
| 1,000,000 | 915,904 | 91.6% |

  渲染层注释写的是「实际阈值随窗口与输出上限约在 72%～89% 之间」（`renderer.js:1142`）；大窗口时实际超过 89%。
- 上下文环：70% 起显示提醒色，90% 转红（`renderer.js:1143`）；上限取 `budgets().window`（`context-window.ts:285-289`），和触发阈值无关。

**手动压缩（第二档已上线）**

| 层 | 位置 | 事实 |
|---|---|---|
| 运行时 | `context-window.ts:292-313` `compactHistory` | 把还没进检查点的对话全部归纳，`trigger: "manual"` |
| 运行时 | `index.ts:276-326` `compact()` | 占用活动位，运行中拒绝 |
| worker | `worker.mjs:931-943` | `compact` / `cancel-compact` |
| Main | `main.mjs:2426-2445` `compact-context` / `cancel-compact` | 超时 600_000（`:2436`）；压缩期间 `compacting` 集合让会话算作忙碌 |
| preload | `preload.cjs:94-95` | `compactContext` / `cancelCompaction` |
| UI | `index.html:275`、`renderer.js:674-693,2366-2368` | 上下文详情卡里的「压缩上下文」按钮 |
| UI | `ui/agent.js:1251-1274` | 分隔线文案「以上对话已自动/手动压缩为摘要」 |
| 契约 | `.trellis/spec/flower-desktop/frontend/workbench-contracts.md:265-316`、`.trellis/spec/agent-runtime/backend/event-persistence.md:132-174` | — |

**现在没有任何可配置项**

- `RuntimeOptions` 只有 `host`、`store`、`authorize`（`packages/agent-runtime/src/types.ts:368-379`）。
- 原生 `SessionGrant` 的字段只有 `model`、`streamFn`、`tools`、`readAttachments`、`systemPrompt`（`types.ts:140-148`）。
- `createContextWindow(stream, initial)` 没有选项参数（`context-window.ts:345`），调用点在 `index.ts:623`。

**做「开关 + 阈值」需要动的层（清单，不含实现建议）**

1. **agent-runtime**：
   - `createContextWindow`、`budgets`、`prepare` 的签名，以及阈值从哪来：`SessionGrant` 每次授权现算（Desktop 在 `worker.mjs:604-686` 组装），或者 `RuntimeOptions`（`worker.mjs:536`）；
   - 关闭开关时，`prepare` 的超窗分支和服务端溢出分支（`:356-366`、`:381-383`）怎么走；
   - 同步改 spec `event-persistence.md` 和 `packages/agent-runtime/test/context-window.test.ts`；
   - code-reviewer 用的是 `createExecution`，不经过这条路径（`apps/code-reviewer/src/review-execution.ts:68-78`）。
2. **worker**：
   - 设置目前靠 `init` 帧（`worker.mjs:529-536`，读 `model`、`instructions`、`directory`），以及 `configure`、`instructions` 帧（`worker.mjs:856-859`）下发；新设置需要新增字段或新帧；
   - Host 的 init 帧字段在 `runtime-host.mjs:238`，构造参数在 `runtime-host.mjs:12-27`。
3. **Main 存储**，两个候选：
   - 应用级：`workbench.json`，已有 `instructions`、`draftWriteMode`（`main.mjs:180-188`）。可以照「保存并推给 worker」的写法，参考 `save-instructions`：`main.mjs:1463-1474`；
   - 按服务或模型：`model.json`（`model-library.mjs:60-66`，已经按模型存 `contextWindow`）。
4. **渲染层与 preload**：
   - 设置页入口（`index.html:351-359`）；
   - preload 和 handle 两侧；
   - 上下文环的提示阈值和注释（`renderer.js:1142-1143`）。
5. **测试**：
   - `testing/context-continuity.test.mjs`（自动压缩）、`testing/queue-side-chat.test.mjs`（手动压缩）、`testing/request-history.test.mjs`；
   - 新设置界面涉及 Windows 验收时，按 spec 的 Windows Verification 处理。

### C4. 需要用户拍板的产品取舍

**重试**

1. 自动重试的次数、退避上限、要不要开关；`Retry-After` 太长时等多久（pi 默认 60 秒上限）。
2. 范围：只重试「响应头之前」的失败（对上层透明，不会重复），还是也重试流中途断开。没出正文前可以安全重试；已经出了正文，要丢弃已显示的文字或接着输出。
3. 重试中 UI 要不要提示（如「第 n 次重试」），能不能取消。现在没有对应事件；worker→Main 有推理预览的旁路帧可以参照（`runtime-host.mjs:192-201`）。
4. 失败文案要不要细分（认证、限流、配额、服务不可用、网络、超时），要不要显示状态码。现在出于安全，原始错误整体被替换。
5. 180 秒总超时：是否保留；长输出被截断后显示「已取消」是否改成「超时」。
6. 自动标题、模型列表、压缩摘要、自动化计划要不要用同一套重试策略。

**代理**

7. 「跟随系统代理」默认开还是关、有没有开关、要不要再给手动代理地址。QoneAgent 是常开、无开关、无手动地址。
8. 显式的 `HTTP(S)_PROXY` 环境变量和系统代理谁优先（QoneAgent：环境变量优先）；代理失败时是否回落直连（QoneAgent：不回落）。
9. 认证代理：要不要支持 Basic 弹窗输入凭据（需要 `login` 事件）；公司常见的 NTLM/Kerberos 只有 Chromium 网络栈支持。这一条决定选 `net.fetch` 还是 undici。
10. 要不要把系统代理也导出给命令工具和 MCP stdio 子进程（QoneAgent 只导出手动代理）。QA 渠道更新、MCP 令牌主动刷新这两条 Node fetch 路径要不要一起纳入。

**日志与诊断**

11. 日志写什么：URL、状态码、错误原文、耗时等，明确不写正文和密钥；保留期限、大小上限、轮转份数；位置用 `app.getPath("logs")` 还是 `local-workbench` 下。
12. 诊断入口放在哪个设置页（现在没有「通用」页）；诊断包包含什么：系统与版本信息、脱敏后的模型和 MCP 配置、日志、是否带会话记录；导出 zip 还是复制文本。

**压缩**

13. 关闭自动压缩后：超窗直接失败并提示手动压缩，还是服务端报溢出时仍兜底压缩一次。
14. 阈值怎么表达：百分比还是 token 数；取值范围；全局统一还是按模型；和上下文环 70%/90% 提示色怎么对应。

---

## Caveats / Not Found

- 本机**没装 Electron**（根 node_modules 里没有 `electron`）。`net.fetch` 在 `redirect: "error"`、SSE 长流、openai SDK 组合下的行为都没有实测；Electron 主进程是否接受 `NODE_USE_ENV_PROXY` 也没有实测。
- 「180 秒超时显示为已取消」是按 pi-ai catch 分支、`gateway.mjs:92` 和 `index.ts:641` 推断的，没有运行验证。
- 「正式包里没有 undici」是按打包命令和 openai 的可选 peer 推断的，没有拆包核对。
- macOS 更新是否跟随代理是推断（Squirrel.Mac），代码里看不出来。
- 外部资料：Electron v45.3.2 文档 `docs/api/{net,session,app,utility-process,structures/proxy-config}.md`；`releases.electronjs.org/releases.json`（Node 24.22.2）；`nodejs/node@v24.22.2/deps/undici/src/package.json`（7.30.1）；`nodejs.org/docs/latest-v24.x/api/{cli,http}.md`（`NODE_USE_ENV_PROXY`、`http.setGlobalProxyFromEnv`）。
