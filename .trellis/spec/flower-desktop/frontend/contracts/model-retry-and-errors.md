# 模型请求重试、空闲超时与失败分类

## Scenario: 模型请求重试、空闲超时与失败分类

### 1. Scope / Trigger

- 触发：改动 `gateway.mjs` 的 `openModelStream` / `listAvailableModels`、`model-failure.mjs`，worker `streamModel` 的 `model` 帧，Host `modelRequest` 的错误改写与 `onRetry`，Main 的 `onRetry` 转发，渲染层 `receiveRetry` 与回复头 `retryLabel`。
- 重试全部在 Main 的 gateway 内完成，对 worker 与共享运行时透明；自动标题、模型列表、压缩摘要、自动化共用同一套规则。

### 2. Signatures

```js
openModelStream({ settings, model, reasoning, context, signal, maxTokens, fetcher, purpose /* chat|summary|title */, onRetry, log, policy })
listAvailableModels(settings, fetcher, effortCatalog, { log, policy })
retryPolicy = { delays: [1000, 2000, 4000], jitter: 0.2, maxWaitMs: 60_000, idleMs: 120_000 }
classify(probe /* { status?, network?, streamError? } */, message, idleFired) // → { kind, retry, status? }
failureText(kind, status) / isFailureText(text) / waitFor(verdict, attempt, policy, retryAfterMs) / retryAfter(headers) / networkCode(error)
// worker → Host：{ kind: "model", id, context, maxTokens, reasoningOff, session, requestId? }  手动压缩没有 requestId
// Host → gateway：onRetry({ attempt, delayMs, reason, status? })；Host → Main 补 { sessionId, requestId }
// Main → 渲染层（瞬时）：{ kind: "model-retry", sessionId, requestId, attempt, delayMs, reason, status?, parent? }
```

### 3. Contracts

- 只在正文开始前重试：每次尝试先缓存 `start`、`text_start`、`thinking_start`、`toolcall_start`，收到第一个其他事件（任何 delta、end、done）即视为已输出，之后失败不再重试，已输出内容保留在失败消息中。
- 分类（`kind`）：
  - 可重试：429、500/502/503/504/529、流内 `overloaded`、未收到响应头的空闲超时、连接错误（`ERR_CERT_*`、`ERR_SSL_*`、`ERR_PROXY_AUTH_*`、跳转被拒除外）、2xx 后响应体中断。
  - 不重试：401/403、额度（402，或 429 且原文含 `insufficient_quota`/`quota`/`billing`/`余额`/`欠费`）、408、输出上限（400 且原文匹配 `/max_(?:completion_|output_)?tokens|maxOutputTokens/i`，`kind: "output-limit"`）、其他 4xx、其他 5xx、已收到响应头后的空闲超时、`Retry-After` 超过 60 秒。
  - 上下文超长先于分类：改写为 `"exceeds the context window"`，交给运行时的压缩流程。
- 等待：有 `retry-after-ms` / `retry-after` 时按其等待，否则 `delays[n] × (0.8～1.2)`；等待被 `signal` 中止时推送 `reason: "aborted"` 的错误并结束，不再请求。
- 空闲超时：调用 fetch、收到响应头、响应体每个分片都重置计时；到期中止本次尝试，最终改写为 `reason: "error"` 的「请求超时：模型服务连续 120 秒没有返回数据。」，运行时判 `failed` 而不是 `cancelled`。
- 失败说明：`failureText` 生成，非 2xx 时追加「（HTTP nnn）」，不透出服务原文。Host 只放行上下文超长标记与 `isFailureText` 的说明，其余换成「模型请求未完成」；worker 授权的 `describeFailure` 只放行 `isFailureText`，说明随请求记录落盘。
- 界面：Main 按 `activeRequests` 核对归属才转发 `model-retry`，侧边追问不转发；带 `parent` 的子代理帧渲染层不显示。渲染层写 `record.retry = { attempt, reason, until }`，每秒刷新，`text_delta`、推理、`tool_started`、`cancelling`、`terminal` 清除。回复头显示 `retryLabel`（如「服务暂不可用，3 秒后第 1 次重试」），`data-state="retrying"` 用 `--warn` 色，不叠加首包扫光 `data-thinking`。
- 模型列表：每次尝试限时 8 秒，只在拿到可用响应头前重试，失败沿用模型列表专用文案。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 503 → 429（Retry-After: 2）→ 连接重置 → 成功 | 3 次 `model-retry`，一次 `start`，正文只发布一次 |
| 401 | 不重试，「认证失败，请在模型设置中检查 API Key。（HTTP 401）」 |
| 429 + Retry-After: 120 | 不等待，「请求过于频繁，请稍后重试。（HTTP 429）」 |
| 400（非超长） | 「模型服务拒绝了请求，请检查模型名与服务设置。（HTTP 400）」 |
| 400 且原文提到 `max_tokens`、`max_completion_tokens`、`max_output_tokens` 或 `maxOutputTokens` | 不重试，「输出上限超出模型服务允许的范围，请在模型设置里调小「输出上限」。（HTTP 400）」 |
| 输出一半后断开 | 不重试，「无法连接模型服务，请检查网络或代理设置。」，已输出文字保留 |
| 307 跳转 | `redirect: "error"` 拒绝，不重试 |
| 重试等待中「取消任务」 | 终态 `cancelled`，不再请求 |

### 5. Scenarios and Examples

- Normal：服务临时 503，回复头依次显示「服务暂不可用，2 秒后第 1 次重试」「…1 秒后…」，随后正常输出。
- Base：用户在正文输出后取消，`signal` 已中止，原样转发 aborted，不分类、不重试。
- Incorrect use：在 Host 的 `modelRequest` 外层重试，自动标题（Main 直接调 gateway）得不到重试，且原始错误在 Host 已被改写，无法分类。
- Correct handling：重试放在 `openModelStream` 内，原文只在 gateway 内用于分类与提取日志错误码。
- Incorrect use：用 `AbortSignal.timeout` 限制总时长，持续输出超过上限的长回复被切断并显示为已取消。
- Correct handling：按字节空闲计时，SSE 心跳与空增量都算收到数据。

### 6. Tests Required

- `testing/gateway-retry.test.mjs`（毫秒级 `policy`）：重试序列与 `onRetry` 的 attempt/reason/status/delayMs；各不重试类别的文案与请求次数；上下文超长标记；半途断开；等待中中止；响应头前后的空闲超时；长回复；用户中止；模型列表重试；分类矩阵、`retryAfter`、`networkCode`（含 Electron 的 `net::ERR_*` 消息形态）；日志每条带 `durationMs`。
- `testing/reliability-desktop.test.mjs`（真实 Main、worker 与回环模型）：`model-retry` 帧归属；401 分类文案在重启后的历史中保持；等待中取消。
- `testing/navigator.test.mjs`：`retryLabel` 倒计时向上取整与「正在第 n 次重试」。
- `testing/multi-protocol.test.mjs`「失败与地址」：三种接口的 429、529 重试与 401 不重试；400「max_tokens …」得到 `failureText("output-limit", 400)`；`openModelStream` 的模型与服务接口、地址不一致时抛「请先配置模型。」。Windows `verify-multi-protocol-windows.mjs` 断言输出上限被拒只请求一次。
- `testing/mock-model.mjs` 的 `faults` 脚本：`status`、`reset`、`resetAfter`、`hangMs`、`silenceMs`、`slow`、`redirect`；每次应答后关闭连接，避免 Chromium 在复用连接上自动重发导致故障落空。
- Windows `verify-model-reliability-windows.mjs`：阶段 1–6（`--long` 含 4 分钟长流与 130 秒静默），倒计时颜色与无扫光。
