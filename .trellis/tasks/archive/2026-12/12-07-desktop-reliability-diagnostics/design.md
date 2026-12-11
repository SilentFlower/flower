# 技术设计：Desktop 可靠性与诊断

> 依据：本任务 `prd.md`（R1–R13）、调研 `../12-07-desktop-roadmap-s2/research/reliability-logs-compaction.md`、规范 `.trellis/spec/flower-desktop/frontend/{index,workbench-contracts,windows-verification}.md`、`.trellis/spec/agent-runtime/backend/{index,event-persistence}.md`。
> 文中 file:line 均为 2026-12-07 `v2` 分支读到的位置；未实测的结论标「推断」或列入 Windows 实机验证。

---

## 0. 范围与边界

| 范围内 | 说明 |
|---|---|
| R1–R6 | 模型请求的自动重试、重试状态显示、失败文案分类、空闲超时。全部在 Main 的 `gateway.mjs` 完成，worker 与共享运行时看到的仍是一条模型流 |
| R7–R9 | 代理三选一，作用于 Electron 默认会话与内置浏览器分区；模型类请求改走 `net.fetch`；MCP 到期前的令牌刷新改为经注入 fetch |
| R10–R11 | Main 内新增运行日志模块（JSON 行、5MB 轮转、7 天清理）；设置新增「诊断」栏目 |
| R12–R13 | 共享运行时增加可选的自动压缩策略；Desktop 在模型设置中提供开关与阈值；关闭后超长失败给出手动压缩入口 |

| 范围外（不做） | 依据 |
|---|---|
| Basic 认证代理凭据弹窗、SOCKS、按服务分别设置代理 | PRD Out of Scope、R9 |
| 命令工具与 MCP stdio 子进程的代理环境变量 | R9，`shell-runner.mjs:106-109`、`pi-mcp/dist/transports/stdio.js:81` 保持不变 |
| 正文已输出后的断点续传 / 自动接续 | Out of Scope；已发布后中断只失败，保留文字，用现有「重试」 |
| 按模型分别设置压缩阈值 | Out of Scope |
| pi-ai / openai SDK 自带重试 | 不启用（理由见 A.1） |

**共享运行时改动（仅 H 与 C 各一个可选钩子，详见 C.3、H.1）**：`SessionGrant` 原生分支新增可选 `compaction`、`describeFailure`；新增导出类型 `CompactionPolicy` 与常量 `CONTEXT_FULL_MESSAGE`。未提供这些字段的宿主行为不变，需要一个 `@flower-ai/agent-runtime` minor changeset。

---

## A. 自动重试放在哪一层

### A.1 结论：放在 `gateway.mjs` 的 `openModelStream` 内部

现状链路（调研 A1）：worker `streamModel` 发 `model` 帧（`worker.mjs:367-383`）→ Host `modelRequest` 调 `gateway(...)` 并逐个转发事件（`runtime-host.mjs:147-175`）→ Main 的 gateway 回调（`main.mjs:1210-1219`）→ `openModelStream`（`gateway.mjs:69-103`）→ pi `streamSimple` → openai SDK 7.59.0。

把重试循环放进 `openModelStream` 自身（而不是 Host 的 `modelRequest` 或 Main 的回调），原因：

1. R4 要求自动标题、模型列表、压缩摘要、自动化使用同一套规则。自动标题直接在 Main 调 `openModelStream`（`main.mjs:2780-2781`），不经 Host；压缩摘要和自动化走 worker → Host → gateway。只有放在 `openModelStream` 才能一处覆盖全部调用者。模型列表 `listAvailableModels`（`gateway.mjs:11-63`）是非流式请求，在同文件内复用同一套分类与退避函数。
2. 仍在 Main 内：原始错误、HTTP 头、`settings.baseUrl` 都只在这里可见；Host 之后错误文本已被改写（`runtime-host.mjs:156-166`）。
3. 不启用 pi / SDK 自带重试：pi 每次调用 SDK 写死 `maxRetries: 0`（`pi-ai/dist/api/openai-completions.js:196`），`retryProviderRequest` 只包住 `withResponse()`（`:198`），没有回调可报告「第 n 次重试」，不区分 `insufficient_quota`（429 一律重试），也不覆盖「200 之后、正文之前」的流中断。自己包一层更简单可控。

### A.2 「实质内容事件」的判定（已核对 pi 源码）

- pi 在 `withResponse()` 成功（拿到 2xx 响应头）之后才 `stream.push({ type: "start" })`（`openai-completions.js:198-204`）。非 2xx 时 SDK 在 `withResponse()` 内抛错，进入 catch，只推一个 `error` 事件（`:480-497`）。所以 **HTTP 响应前不会有任何事件**。
- 2xx 之后依次可能出现 `start`、`text_start`、`thinking_start`、`toolcall_start`（空块），随后才是 `*_delta`、`*_end`、`done`。
- 判定规则：gateway 在本次尝试内先缓存 `start`、`text_start`、`thinking_start`、`toolcall_start`；收到第一个**其他类型**的事件（任何 `*_delta`、`*_end`、`done`）即视为「已发布」，先冲刷缓存再转发，此后本请求不再自动重试。
  - 与 `context-window.ts:385-388` 的 `pending` 规则一致（该处缓存 `start`、`text_start`、`thinking_start`），gateway 多缓存一个 `toolcall_start`，不影响上层。
  - `thinking_delta` 也算已发布：它已经进入 worker 的推理预览（`worker.mjs:831-833`）与 pi-agent-core 的部分消息，再重发会产生第二个 `start`。这与 PRD「正文开始输出前」的边界一致（思考出现后中断按「已输出」处理）。
- 透明性：重试发生在同一个 `AssistantMessageEventStream` 内、首个事件转发之前。Host 只是在 `for await` 中多等了一会儿（`runtime-host.mjs:153-168`），worker 的 `streamModel` 与运行时没有任何模型流超时，`context-window.ts` 的 `published` 逻辑不受影响。**重试本身不需要改 worker 或共享运行时。**

### A.3 每次尝试的探针：gateway 自定义 fetch 包装

在现有包装（`gateway.mjs:95-102`，核对 URL、重写 authorization、`redirect: "error"`）上扩展，每次尝试一个 `probe` 对象：

```js
// gateway.mjs 内部（示意）
const probe = { started: Date.now(), status: undefined, retryAfterMs: undefined, network: undefined, streamError: undefined };
fetch: async (input, options) => {
	// URL 与头部处理同现状
	idle.touch();
	let response;
	try {
		response = await fetcher(input, { ...options, headers, redirect: "error", credentials: "omit" });
	} catch (error) {
		if (!options?.signal?.aborted) probe.network = networkCode(error); // ECONNRESET / net::ERR_* / 原始名
		throw error;
	}
	probe.status = response.status;
	probe.retryAfterMs = retryAfter(response.headers); // retry-after-ms → retry-after（秒或 HTTP 日期）
	idle.touch();
	// 包装响应体：每个分片重置空闲计时；读取失败记入 probe.streamError（不吞错，原样抛给 SDK）
	return response.body ? new Response(tracked(response.body, idle, probe), response) : response;
}
```

- `insufficient_quota` 识别**不读取响应体**：pi 的 `formatProviderError` 已把 SDK 解析出的错误体（≤4000 字符）拼进 `errorMessage`（`pi-ai/dist/utils/error-body.js:139-146`），这段原文在 Main 的 gateway 内可见，用正则判断即可；fetch 包装只负责响应头（状态码、`retry-after-ms`、`retry-after`）和连接错误，避免 `clone()` 双读。
- `credentials: "omit"`：改走 `net.fetch` 后避免默认会话的 Cookie 被带上或写入（Node fetch 忽略该项）。
- `networkCode(error)`：取 `error.cause` 链最深层的 `code`（Node：`ECONNRESET`、`ENOTFOUND`），或消息里的 `net::ERR_[A-Z_]+`（Electron，推断，需 Windows 验证实际形态）。

### A.4 重试循环（`openModelStream` 返回自建流）

```js
export function openModelStream({ settings, model, reasoning, context, signal, maxTokens,
	fetcher = fetch, purpose = "chat", onRetry, log, policy = retryPolicy }) {
	// 现有同步校验与 context-limit 抛错保持不变（gateway.mjs:70-86）
	const outgoing = createAssistantMessageEventStream();
	void (async () => {
		for (let attempt = 0; ; attempt++) {
			const probe = …; const attemptAbort = new AbortController();
			const idle = idleWatch(attemptAbort, policy.idleMs);          // D 节
			const events = streamSimple(model, context, { …现有选项,
				signal: AbortSignal.any([signal, attemptAbort.signal]), fetch: guarded(probe, idle) });
			let failure; let published = false; let pending = [];
			for await (const event of events) {
				if (event.type === "error") { failure = event; break; }
				if (!published && bufferable.has(event.type)) { pending.push(event); continue; }
				for (const item of pending) outgoing.push(item);
				pending = []; published = true; outgoing.push(event);
				if (event.type === "done") { log(attempt 成功); return; }
			}
			idle.stop();
			failure ??= 合成「流未结束」错误;
			if (signal.aborted) { outgoing.push(failure /* aborted，原样 */); return; }
			const verdict = classify(probe, failure.error, idle.fired, published);   // C 节
			const delay = !published && attempt < policy.delays.length ? waitFor(verdict, attempt, policy) : undefined;
			if (delay !== undefined) {
				log(retry); onRetry?.({ attempt: attempt + 1, delayMs: delay, kind: verdict.kind, status: probe.status });
				if (!(await sleep(delay, signal))) { outgoing.push(aborted 事件); return; }   // 等待可被「停止」打断
				continue;
			}
			log(failed); outgoing.push(rewrite(failure, verdict)); return;              // C、D 节
		}
	})().finally(() => outgoing.end());
	return outgoing;
}
```

- `retryPolicy = { delays: [1000, 2000, 4000], jitter: 0.2, maxWaitMs: 60_000, idleMs: 120_000 }`：最多 3 次重试；无 `Retry-After` 时等待 `delays[n] × (0.8～1.2)`；有 `Retry-After` 时按其等待，**超过 60 秒不重试**直接按限流失败（R1）。`policy` 参数只供单测缩短时间，Main 不传。
- 用户取消：`signal` 已中止时，任何失败都原样转发 `reason: "aborted"`，不重试；退避等待用 `signal` 打断（R3「停止后不再继续重试」）。
- `isContextOverflow` 命中时不重试，`errorMessage` 写成现有标记 `"exceeds the context window"`（Host、`context-window.ts:381` 原本就识别它）。

### A.5 可重试判定（R1、R2）

| 情况 | 判定来源 | 类别 `kind` | 自动重试 |
|---|---|---|---|
| fetch 抛错（拒绝、重置、DNS、TLS 前断开、Chromium `ERR_TIMED_OUT` 等） | `probe.network` | `network` | 是；但 `ERR_CERT_*`、`ERR_SSL_*`、`ERR_PROXY_AUTH_*`、重定向被拒（`redirect: "error"`）为确定性错误，不重试 |
| 2xx 之后、首个实质事件前，响应体读取失败或 `Stream ended without finish_reason` / `terminated` | `probe.streamError` / 文本 | `network` | 是（未发布） |
| 尚未收到响应头即空闲 120 秒 | `idle.fired && !probe.status` | `timeout` | 是（「未收到响应的超时」） |
| 已收到响应头后空闲 120 秒 | `idle.fired && probe.status` | `timeout` | 否（见「待确认」4） |
| 429，正文含 `insufficient_quota`/`quota`/`billing`/`余额`/`欠费`；或 402 | 状态 + `errorMessage` 正则 | `quota` | 否 |
| 429（其他），`Retry-After` ≤ 60 秒或缺省 | 状态 + 头 | `rate` | 是 |
| 429，`Retry-After` > 60 秒 | 状态 + 头 | `rate` | 否 |
| 500、502、503、504、529；或 2xx 流内错误含 `overloaded`/`server_busy` | 状态 / 文本 | `unavailable` | 是 |
| 其他 5xx（501、505 等） | 状态 | `unavailable` | 否 |
| 401、403（非额度） | 状态 | `auth` | 否 |
| 408 | 状态 | `timeout` | 否（PRD R2「其他 4xx 不重试」） |
| 其他 4xx（400、404、409、422…） | 状态 | `rejected` | 否 |
| 上下文超长（`isContextOverflow`） | pi | `overflow` | 否，走现有压缩流程 |
| 2xx 流内其他错误 | 文本 | `unknown` | 否 |
| 任意时刻已发布（A.2） | — | 按上表分类 | 否 |

### A.6 模型列表的重试

`listAvailableModels(settings, fetcher, effortCatalog, { log })`：同一套 `classify` + `waitFor`，每次尝试保持 8 秒超时（`gateway.mjs:15`），只在拿到可用响应头之前重试；失败文案保持现有的模型列表专用文案（`gateway.mjs:24-30`），不改为 C 节的回复文案。最坏约 4×8 + 7 ≈ 39 秒（见「待确认」5）。

---

## B. 重试状态显示到界面（R3）

### B.1 请求归属：worker 在 `model` 帧带上会话与请求

现状 `model` 帧只有 `id, context, maxTokens, reasoningOff`（`worker.mjs:381`），Host 和 Main 不知道它属于哪一轮。worker 已知道：`streamModel(model, context, options, session)` 的 `session` 是授权会话（`worker.mjs:367`、授权中 `:590-593`），`running.get(session)?.requestId` 是当前请求（`running` 在 `started` 事件登记，`:674`；推理旁路同样用它，`:161-164`）。

改动：`send({ kind: "model", id, context, maxTokens, reasoningOff, session, requestId })`，`requestId` 在 `streamModel` 创建时读取一次。手动压缩时 `running` 没有该会话（压缩不是请求），`requestId` 缺省，重试只记日志、不显示到回复。

### B.2 Host → Main → 渲染层

- Host `modelRequest`（`runtime-host.mjs:147-153`）：`session`、`requestId` 都是字符串时，给 gateway 传 `onRetry: (info) => onRetry?.({ sessionId: frame.session, requestId: frame.requestId, ...info })`；同时传 `purpose: frame.reasoningOff ? "summary" : "chat"` 供日志使用。`createRuntimeHost` 新增可选回调 `onRetry`、`onLog`（与 `onReasoning` 同级，`runtime-host.mjs:12-27`）。
- Main `prepare()` 中的 `createRuntimeHost`（`main.mjs:1125-1222`）新增 `onRetry(frame)`，归属核对照搬 `onReasoning`（`main.mjs:1183-1190`）：`activeRequests.get(frame.requestId)?.session === frame.sessionId` 才转发；子会话附 `parent`。转发 `send({ kind: "model-retry", sessionId, requestId, attempt, delayMs, kind, status?, parent? })`。
- Main 的 gateway 回调（`main.mjs:1210-1219`）把 `onRetry`、`purpose` 原样交给 `openModelStream`，并加上 `fetcher: networkFetch`、`log`（E、F 节）。
- 这是瞬时展示信息，按 `event-persistence.md`「只用于展示、不必重启后保留的信息不得进入 recordProgress/commit」走宿主旁路，不改运行时事件。

### B.3 渲染层显示与倒计时

- `renderer.js` 订阅分支（`:2441-2470`）新增 `message.kind === "model-retry"` → `receiveRetry(message)`：找到 `timelines.get(sessionId)?.requests.get(requestId)` 且 `status === "running"` 时写 `record.retry = { attempt, kind, until: Date.now() + delayMs }`，当前会话则重绘，并启动 1 秒节拍（当前时间线没有带 `retry` 的运行中记录时自动停止）。带 `parent` 的帧（子代理）与侧边追问的帧本次不显示，只记日志（「待确认」10）。
- 清除：`applyEvent`（`renderer.js:1515-1567`）在 `text_delta`、`tool_started`、`cancelling`、`terminal` 时 `delete record.retry`；`receiveReasoning`（`:1696-1704`）同样清除。历史重读后的记录本来就没有 `retry`。
- `ui/agent.js` 新增纯函数 `retryLabel(retry, now)`（导出到 `window.agentUI`，便于 `navigator.test.mjs` 同式单测）：
  - `until > now`：`${原因}，${秒数} 秒后第 ${attempt} 次重试`，原因按 `kind`：`network` 连接中断、`timeout` 连接超时、`rate` 请求过于频繁、`unavailable` 服务暂不可用；
  - 否则：`正在第 ${attempt} 次重试`。
  - 在回复头状态（`ui/agent.js:1280-1284` 的 `label`）中，`record.status === "running" && record.retry` 时优先显示该文字，`status.dataset.state = "retrying"`。

### B.4 「停止」如何中断等待

停止按钮照常显示（状态仍是 running，`ui/agent.js:1288`）。点停止 → Main `cancel`（`main.mjs:3041`）→ worker `cancelRunning` → 运行时中止 → pi-agent-core 中止 streamFn 的 signal → worker `streamModel` 的 `abort` 发 `cancel-model`（`worker.mjs:371-374`）→ Host `streams.get(id).abort()`（`runtime-host.mjs:205-206`）→ gateway 的 `sleep(delay, signal)` 立即返回 false，推送 aborted 错误并结束，不再调用 `streamSimple`。运行时终态为 `cancelled`（`index.ts:641`）。验收「重试等待期间点停止」用回环服务的请求计数核对没有新请求。

---

## C. 失败文案分类（R5）

### C.1 文案与类别（新模块 `workbench/model-failure.mjs`，Main 与 worker 共用的纯函数）

| `kind` | 文案（有状态码时追加 `（HTTP nnn）`） |
|---|---|
| `auth` | 认证失败，请在模型设置中检查 API Key。 |
| `rate` | 请求过于频繁，请稍后重试。 |
| `quota` | 额度不足，请检查模型服务账户的余额或套餐。 |
| `unavailable` | 模型服务暂不可用，请稍后重试。 |
| `network` | 无法连接模型服务，请检查网络或代理设置。 |
| `timeout` | 请求超时：模型服务连续 120 秒没有返回数据。（408 时为「请求超时，请稍后重试。（HTTP 408）」） |
| `rejected` | 模型服务拒绝了请求，请检查模型名与服务设置。 |
| `unknown` | 模型请求未完成，请重试。 |

- 导出 `failureText(kind, status)` 与 `isFailureText(text)`（按上表前缀匹配）。2xx 不显示状态码。
- 不显示服务返回的原文（R5）；原文只在 gateway 内用于分类和提取错误代码写日志（F 节）。
- `rejected`、`unknown` 是 PRD 未列出的兜底类别（「待确认」3）。

### C.2 文案在各层的传递

1. gateway 在最终错误事件里把 `error.errorMessage` 改写为 `failureText(...)`（上下文超长改写为 `"exceeds the context window"`），原文不出 gateway。自动标题因此显示「暂时无法生成标题：模型服务暂不可用，请稍后重试。（HTTP 500）」（`session-title.mjs:94` → `main.mjs:2915`），不再透出 SDK 原文。
2. Host 的改写（`runtime-host.mjs:157-166`）改为白名单：`isContextOverflow(...)` → 标记；`isFailureText(errorMessage)` → 原样；其他（含取消时的 `Request was aborted`）→ 仍为「模型请求未完成」。Host 是对 gateway 的纵深防御。
3. worker 收到 `model-event` 原样推进流（`worker.mjs:826-836`）。pi-agent-core 把该错误消息作为本轮最后一条助手消息（`stopReason: "error"`，`errorMessage` 为分类文案）。
4. 运行时把它写进 `record.failure.message`（C.3），终态事件与会话文件都带着这段文案。
5. 渲染层 `applyEvent` 的 `record.failure = event.failure?.message`（`renderer.js:1564`）与历史行 `failure: record.failure?.message`（`worker.mjs:756`）不变，显示在 `.message-error`（`ui/agent.js:1233,1301-1302`）。系统通知取首句（`main.mjs:1104`）、自动化结果（`main.mjs:1175`）、后台任务摘要（`background-tasks.mjs:31`）自动得到分类文案。

### C.3 持久化：推荐共享运行时新增可选钩子 `describeFailure`

**评估「Main 在终态到达时改写 record.failure」不可行**：会话文件由 worker 的 `requestHistory.store` 写入（`request-history.mjs:32-47`），运行时在 `commit` 中先 `store.save(structuredClone(snapshot))` 再通知（`packages/agent-runtime/src/index.ts:511-518`）；Main 只能改转发给渲染层的事件，重启后历史仍读到 `index.ts:674` 的「模型运行失败」。

**宿主侧可行但分散的方案（备选 W）**：worker 记下每个请求的分类文案，存进会话文件的 `desktopMessages[requestId].failure`（与原话同处保存，`request-history.mjs:28-45`），再在 `display()`、`historyRows`（`worker.mjs:756`）、终态事件转发（`worker.mjs:672-680`）、Main 直接读会话文件的 `background-tasks.mjs:31` 四处覆盖。运行时内存快照仍是旧文案，以后新增任何读取 `record.failure` 的地方都要记得覆盖。

**推荐方案（R）**：`SessionGrant` 原生分支新增可选钩子，失败文案直接落到 `record.failure`，所有读取方零改动。

```ts
// packages/agent-runtime/src/types.ts，SessionGrant 原生分支（:140-148 附近）
/**
 * 运行因模型错误失败、且不是上下文窗口错误时，为请求记录生成可展示的失败说明。
 * 抛错、返回非字符串或空串时使用默认说明「模型运行失败」。
 * @param message 以 error 结束的最后一条助手消息
 * @returns 失败说明，最长保留 200 字符
 */
describeFailure?(message: AssistantMessage): string | undefined;
```

```ts
// packages/agent-runtime/src/index.ts:643-644 之后
const contextError = projection?.failure();
if (status === "failed" && contextError) failure = new RuntimeError("agent-error", contextError);
else if (status === "failed" && last?.role === "assistant" && last.stopReason === "error" && "describeFailure" in grant)
	failure = describedFailure(grant, last); // try/catch、类型与空串检查、截断 200
```

- worker 授权（`worker.mjs:589-596` 附近）加 `describeFailure: ({ errorMessage }) => (isFailureText(errorMessage) ? errorMessage : undefined)`。
- 兼容：未提供钩子时行为不变；企业宿主与 code-reviewer（`createExecution`，`apps/code-reviewer/src/review-execution.ts:68-78`）不经过这里；不新增事件种类，`dual-host.test.ts` 事件序列不变。
- 子会话走同一 `run` 路径，子代理记录的失败原因也是分类文案。
- 重启后显示：文案已在会话文件的 `requests[].failure.message` 中，历史行与界面直接读出。旧记录保持「模型运行失败」。
- 由于 H 节本来就要改共享运行时并发布 minor 版本，此钩子随同一次发布，增量很小。是否接受见「待确认」1；若坚持 C 零改动共享运行时，按备选 W 实施。

---

## D. 空闲超时（R6）

### D.1 替换总时长计时

删除 `gateway.mjs:92` 的 `AbortSignal.timeout(180000)`。每次尝试一个 `idleWatch(attemptAbort, 120_000)`：

- 计时起点：调用 fetch 时（`idle.touch()`）；收到响应头时重置；**响应体每个分片重置**（A.3 的 `tracked()` 包装），因此服务端的 SSE 心跳注释、无可见增量的分片也算「收到数据」，持续输出的长回复不会被切断。
- 计时到期：`attemptAbort.abort()`，`idle.fired = true`。pi 看到 `signal.aborted` 后推 `reason: "aborted"` 的错误事件（`openai-completions.js:486`）。

### D.2 让超时成为「请求超时」而不是「已取消」

gateway 在收到这次失败后判断：

- `signal.aborted`（用户取消）优先：原样转发 aborted，终态 `cancelled`。
- 否则若 `idle.fired`：按 A.5 决定是否重试；不重试时把事件改写为 `{ type: "error", reason: "error", error: { ...event.error, stopReason: "error", errorMessage: failureText("timeout") } }`。
- 下游：Host 白名单放行文案 → worker → pi-agent-core 最后一条消息 `stopReason: "error"` → 运行时判 `failed`（`index.ts:640`）→ `describeFailure` 写入「请求超时：模型服务连续 120 秒没有返回数据。」。正文已输出的部分保留在 `record.text`（`index.ts:741` 逐段落盘）。
- `context-window.ts:315-317` 的 `failureEvent` 用的是运行时自己的 signal，不受影响。

### D.3 其他计时

- openai SDK 的默认 10 分钟超时只覆盖到响应头（`openai/client.js:1086-1119`，`finally clearTimeout`），空闲 120 秒先到，不冲突。
- 模型列表仍为每次尝试 8 秒（A.6）；自动标题保持 15 / 30 秒外层超时（`main.mjs:2805`、`:2913`），重试等待被外层信号打断。
- 手动压缩的 Host 调用上限 600 秒（`main.mjs:2436`）不变，风险见「风险」节。

---

## E. 网络代理（R7–R9）

### E.1 各出站通道与改动

| 通道 | 现状 | 改动后 | 走的会话 |
|---|---|---|---|
| 模型流式请求 | Node fetch（`main.mjs:1210-1219` 未传 fetcher，`gateway.mjs:69`） | 正式包传 `networkFetch`（`net.fetch`） | 默认会话 |
| 模型列表 | Node fetch（`main.mjs:1413` 传 `undefined`） | 同上 | 默认会话 |
| 自动标题、用 AI 重命名 | Node fetch（`main.mjs:2780-2781`） | 同上 | 默认会话 |
| 压缩摘要（自动、手动） | 经 worker → gateway，Node fetch | 同上（自动获得） | 默认会话 |
| MCP Streamable HTTP、OAuth 登录、401 后刷新 | 正式包 `net.fetch`（`main.mjs:226-232`、`mcp.mjs:293,716-719`） | 改用同一个 `networkFetch`，行为不变 | 默认会话 |
| MCP 到期前主动刷新 | `globalThis.fetch`（`pi-mcp/dist/oauth/auth-provider.js:29,49-57`） | 见 E.4 | 默认会话 |
| Windows 稳定渠道更新 | `net.request`（`main.mjs:3249-3254`、`desktop-update.mjs:56-91`） | 不变；`net.request` 未指定 session 即默认会话，随 `setProxy` 生效 | 默认会话 |
| 内置浏览器 | 独立内存分区 `flower-panel-<uuid>`（`native-panels.mjs:169-185,234-248`） | 分区创建时与设置变化时 `setProxy` | 浏览器分区 |
| QA 渠道更新 | Node fetch（`desktop-update.mjs:324`） | 不变（仅内部验收用，「待确认」6） | — |
| macOS 更新 | Squirrel.Mac（`desktop-update-macos.mjs:145`） | 不受应用内设置控制（推断，「待确认」6） | — |
| 命令工具、MCP stdio | 子进程自行联网 | 不变（R9） | — |

`networkFetch` 定义在 Main，与 MCP 现有写法一致：正式包用 Electron 网络栈，开发与测试（假 Electron）用 Node fetch。

```js
// main.mjs：静态导入 net、session（同步补假 electron 模块，见 E.6）
// 正式应用经 Chromium 网络栈，跟随代理设置（含 PAC 与集成认证）；开发与测试环境用 Node fetch。
const networkFetch = app.isPackaged ? (input, init) => net.fetch(input, init) : undefined;
```

### E.2 设置、校验与 proxyRules

新模块 `workbench/network-settings.mjs`（纯函数，便于单测）：

- `normalizeProxy({ mode, url })` → `{ mode: "system" | "direct" | "manual", url?: string }`：
  - `mode` 不在三者之中：「无效的代理设置。」
  - `manual`：`url` 为字符串且 ≤ 2048；`URL.parse` 成功；协议必须是 `http:`（`https:`、`socks*:` 报「只支持 HTTP 代理地址。」）；有主机名；不含用户名密码（报「暂不支持需要用户名密码的代理。」，R9）；路径只能为空或 `/`，不含查询与片段；端口可省略（按 80）。规范化为 `http://${url.host}`（IPv6 带方括号）。不合规统一报「请输入形如 http://主机:端口 的 HTTP 代理地址。」
  - 切换到 `system`/`direct` 时保留上次的 `url`，再选回手动不必重填。
- `proxyConfig(setting)` → Electron `ProxyConfig`：`system` → `{ mode: "system" }`；`direct` → `{ mode: "direct" }`；`manual` → `{ mode: "fixed_servers", proxyRules: setting.url }`。`proxyRules` 为单个 `http://host:port`，含义是所有协议都经该 HTTP 代理（HTTPS 走 CONNECT）。不设 `proxyBypassRules`：Chromium 默认隐式绕过 localhost 与回环地址，本机模型服务（如 Ollama）仍直连（「待确认」7）。
- `readProxySetting(path)`：同步读取，文件缺失或损坏时返回 `{ mode: "system" }`。

### E.3 存储位置与生效时机

- 存储：`<userData>/local-workbench/network.json`，内容 `{ "proxy": { "mode": "manual", "url": "http://127.0.0.1:7890" } }`，用 `writeJson` 原子写入（`storage.mjs:52-60`）。
- 不放进 `workbench.json` 的原因：`workbench.json` 在页面 `dom-ready` 后才由 `loadLocal` 异步读取（`main.mjs:431`），而启动后 1.5 秒就会检查更新（`main.mjs:3278`）、MCP 预热也可能抢先。照 `window-state.json` 的先例（`main.mjs:166-167` 注释：需在创建窗口前同步读取的设置单独保存），代理设置在 `app.once("ready")`（`main.mjs:3082`）创建窗口前同步读取并 `await session.defaultSession.setProxy(...)`，确保任何出站请求之前已生效。`setProxy` 失败时写日志并保持 Chromium 默认（跟随系统）。
- 修改：IPC `save-proxy` → 校验 → 写 `network.json` → `session.defaultSession.setProxy(config)` → `nativePanels.setProxy(config)` → 写日志 `proxy-changed`（只记模式）。不调用 `closeAllConnections()`（会中断进行中的模型流）；Chromium 的连接池按代理链区分，新发起的请求按新配置解析（推断，Windows 验证），满足「对新发起的请求立即生效」。已建立的 MCP SSE 长连接在重连前沿用旧路由。
- 内置浏览器：`createNativePanelHost` 新增选项 `proxy: () => config`；`browserFor` 首次创建分区后 `await network.setProxy(proxy())` 再加载页面；新增方法 `setProxy(config)` 对已有分区生效（`native-panels.mjs:169-185,234`）。

### E.4 MCP 到期前主动刷新

`createMcpAuthProvider` 的 `token()` 在令牌将到期时调 `refresh(token)`，第二个参数缺省为 `globalThis.fetch`（`auth-provider.js:29,49-57`），没有注入口。401 后的刷新走传输层传入的 fetch（`streamable-http.js:293-310` 的 `onUnauthorized({ ..., fetch: this.fetch })`）。

方案：`mcp.mjs` 的 `transportFor`（`:276-296`）在注入了 `fetch` 时包装 provider，跳过主动刷新，让刷新统一走 401 路径：

```js
const provider = createMcpAuthProvider({ ... });
// pi-mcp 到期前的主动刷新固定使用全局 fetch，不跟随代理设置。注入 fetch 时改为发送已保存的令牌，
// 过期由服务返回 401，再经传输层注入的 fetch 刷新；共用 pi-mcp 的刷新去重与跨进程锁。
const authProvider = fetch
	? { ...provider, token: async () => { await provider.settled(); return (await store.load())?.tokens?.access_token; } }
	: provider;
```

代价：令牌本机已到期时多一次 401 往返。不复制 `refreshStoredTokens` 逻辑，避免两条刷新路径争用会轮换的刷新令牌。

### E.5 认证与集成认证

- 不处理 `app.on("login")`：Basic/Digest 代理认证由 Electron 默认取消（调研 B1），请求以连接错误失败，分类为 `network`（不重试 `ERR_PROXY_AUTH_*`）。用户可改选「不使用代理」。
- NTLM/Kerberos/Negotiate 代理由 Chromium 自动处理（`net` 文档，调研 B1），需公司环境实测，列入 Windows 验证。

### E.6 测试约束

- `main.mjs` 新增静态导入 `net`、`session`：同步给 `testing/desktop-harness.mjs:136-138` 与 `testing/workspace-panel.test.mjs:604-607` 的假 electron 导出清单加 `net`、`session`；harness 的 `session.defaultSession.setProxy` 记录收到的配置，供测试断言；`net.fetch` 在假环境里不会被调用（`app.isPackaged` 为假）。
- `native-panels.test.mjs` 的假 `session.fromPartition` 返回对象补 `setProxy`。

### E.7 只能在 Windows 实机验证的点

1. `net.fetch` + openai SDK 的 SSE 流：分片是否逐块到达（无整体缓冲）、4 分钟长流、中途 `AbortSignal` 取消。
2. `redirect: "error"` 在 `net.fetch` 中的行为与错误形态；`credentials: "omit"` 被接受。
3. `net.fetch` 各类失败（拒绝、重置、DNS、证书、代理不可达、407）的错误对象形态，用于 `networkCode`。
4. `Retry-After`、`retry-after-ms` 头经 `net.fetch` 可读。
5. 「跟随系统」含 PAC/WPAD；NTLM/Kerberos 集成认证（需公司环境，可作为人工补充项）。
6. `setProxy` 对默认会话与浏览器分区立即生效，进行中的流不中断。
7. 手动代理不代理回环地址（Chromium 隐式绕过）。
8. 稳定渠道更新检查经代理；MCP HTTP、OAuth 登录与令牌刷新经代理。
9. `app.getPath("logs")` 实际位置与 `shell.openPath` 打开资源管理器（F、G 节）。

---

## F. 运行日志（R10）

### F.1 模块 `workbench/run-log.mjs`

```js
/** 本机运行日志：JSON 行，单文件 5MB 轮转，保留 7 天。写入失败静默，不影响业务。 */
export function createRunLog({ directory, maxBytes = 5 * 1024 * 1024, keepDays = 7, now = Date.now, home })
// → { directory, write(entry), files(): Promise<string[]>, flush(): Promise<void> }
export function redact(text, home) // 纯函数，单测覆盖
```

- 位置：`launchWorkbench` 设定 `userData` 之后（`main.mjs:150-157`）调用一次 `app.setAppLogsPath()`（Windows/Linux 为 `<userData>/logs`，macOS 为 `~/Library/Logs/<应用名>`），再取 `app.getPath("logs")`。Windows 正式包即 `%APPDATA%\Flower Desktop Open\logs`；验收脚本用 `--user-data-dir=<证据>/profile` 时为 `<证据>/profile/logs`（推断，Windows 验证）。
- 文件：当前文件 `flower-desktop.log`；写入前若「当前大小 + 本行」超过 5MB，改名为 `flower-desktop-YYYYMMDD-HHmmss.log` 再新建。启动时与每次轮转后删除修改时间早于 7 天的 `flower-desktop*.log`。
- 写入：内存中按 Promise 链串行 `appendFile`，首次写入前 `mkdir -p`；任何异常吞掉。
- 行格式：`{"t":"2026-12-07T08:00:00.000Z","p":"main","c":"model-retry", ...字段}`。
- 字段白名单（其余字段丢弃）：`host`、`status`、`durationMs`、`attempt`、`retries`、`delayMs`、`kind`、`code`、`purpose`、`outcome`、`mode`、`channel`、`server`、`transport`、`exitCode`、`reason`、`message`、`version`、`platform`、`arch`、`electron`、`chrome`、`node`。字符串经 `redact` 后截断到 300 字符，数字须有限。

### F.2 脱敏规则（`redact`）

1. URL 只留协议与主机：`/\b(https?|wss?):\/\/[^\s"'<>]+/gi` → `scheme://host[:port]`（去掉路径、查询、片段；解析失败为 `[url]`）。
2. `Bearer <令牌>` → `Bearer [redacted]`；`sk-…`、`eyJ….….…`（JWT）→ `[redacted]`。
3. `api_key=`、`apikey:`、`access_token`、`refresh_token`、`token`、`secret`、`password`、`authorization` 后的值 → `[redacted]`。
4. 32 位以上的连续字母数字串（十六进制 Key、哈希）→ `[redacted]`。
5. 用户主目录前缀 → `~`。

**不写入的内容**：对话正文、附件、工具参数与结果、模型服务返回的错误原文（可能回显请求内容）、MCP stdio 的 stderr、请求头、API Key、MCP 令牌与密钥。模型错误只记 gateway 从原文中提取的错误代码（`"code"|"type": "xxx"`，如 `insufficient_quota`、`rate_limit_exceeded`）和连接错误码（`ECONNRESET`、`net::ERR_*`）。

### F.3 记录点

| 类别 `c` | 进程 `p` | 位置 | 字段 |
|---|---|---|---|
| `app-start` | main | `app.once("ready")`（`main.mjs:3082`） | version、channel、platform、arch、electron、chrome、node、mode（代理模式） |
| `model-attempt` | main | gateway 每次尝试结束 | purpose（chat/summary/title/models）、host、status、durationMs、attempt、outcome（ok/retry/fail）、kind、code |
| `model-retry` | main | gateway 安排重试 | purpose、host、attempt、delayMs、kind、status |
| `model-failed` | main | gateway 最终失败 | purpose、host、kind、status、retries、code |
| `proxy-changed` / `proxy-failed` | main | `save-proxy`、启动时 `setProxy` 失败 | mode、message |
| `mcp-failed` | main | `mcp.mjs` 连接失败 catch（`:353-362`）、登录失败、刷新失败 | server（服务名）、transport、host（HTTP）、kind（needs-login/failed）、message（Flower 或 pi-mcp 的错误说明，不含 stderr） |
| `update-failed` | main | `announceUpdate` 观察到 `phase === "error"`（`desktop-update.mjs:353-357`） | channel、message（Flower 自己的说明） |
| `worker-exit` | host | `runtime-host.mjs:237` 的 `exit`（带退出码） | exitCode、reason（expected/unexpected） |
| `worker-timeout` | host | `runtime-host.mjs:136-141` 命令超时 | reason（命令名） |
| `worker-error` | worker | `worker.mjs:950-955` 的非 `RuntimeError` 异常，经新帧 `{ kind: "log" }` | code、message（错误名与消息，Main 脱敏） |
| `renderer-gone` | main | `render-process-gone`（`main.mjs:3121`） | reason、exitCode |

- `createMcpManager` 新增可选 `log` 选项；`createRuntimeHost` 新增可选 `onLog`；`openModelStream`、`listAvailableModels` 新增可选 `log`。都可缺省，现有测试不受影响。
- worker 的 `log` 帧：Host 校验 `category === "worker-error"`、各字段为字符串后转交 `onLog`，其余丢弃。

### F.4 测试约束

- `testing/workspace-panel.test.mjs:538-541` 的假 `app.getPath` 断言放宽为 `["userData", "home", "logs"]`；两个假 `app` 补 `setAppLogsPath() {}`（spec `index.md` Pre-Development Checklist）。
- harness 的 `getPath` 建议改为 `name === "logs" ? join(profile, "logs") : profile`，测试据此读取日志。

---

## G. 诊断栏目（R11）

### G.1 导航与页面结构

- `index.html:351-359` 设置栏目末尾（「应用更新」之后）新增：`<button type="button" class="button" data-setting="diagnostics" id="settings-diagnostics" aria-controls="diagnostics-settings">`，图标复用已有 `#icon-report`。
- `ui/management.js:8-17` 的 `panes` 增加 `diagnostics: by("diagnostics-settings")`；导航与 `managemententer` 事件沿用现有机制（`:55-94`），无需改其它逻辑。
- 新面板 `<section class="management-pane" id="diagnostics-settings" hidden aria-labelledby="diagnostics-title">`，结构沿用 MCP、权限规则页（`settings-heading` + `settings-scroll` + `tool-settings-block`），三块：
  1. 版本信息：应用版本与渠道、平台与架构、系统版本、Electron / Chromium / Node / pi 版本（`<dl>`）。
  2. 网络代理（`<form id="proxy-form">`）：`settings-segmented` 单选三项「跟随系统」「不使用代理」「手动」（同 `index.html:421-425` 的推理档位写法）；选「手动」时显示「HTTP 代理地址」输入框（placeholder `http://127.0.0.1:7890`）；说明「作用于模型请求、MCP、内置浏览器与更新检查；命令工具与 MCP 本机命令不受影响；需要用户名密码的代理暂不支持。」；原位反馈与「保存」。
  3. 运行日志：说明「日志保存在本机 7 天，不含对话内容、附件与密钥。」；按钮「打开日志目录」「复制诊断信息」「导出诊断包」；原位反馈。
- 新脚本 `ui/diagnostics.js`（`window.createDiagnostics(host)`），在 `index.html:34` 之后以 `defer` 引入，`renderer.js:292` 旁边创建。进入面板（`managemententer`）时调用 `host.diagnostics()` 重绘。样式复用现有类，必要时在 `ui/management.css` 补少量规则，不新增样式文件。

### G.2 数据来源

| 信息 | 来源 |
|---|---|
| 应用版本 | `app.getVersion()`（已在 `state()`，`main.mjs:379`） |
| 更新渠道 | `updateChannel?.id`（`main.mjs:149`） |
| 平台、架构 | `process.platform`、`process.arch` |
| 系统版本 | `process.getSystemVersion?.()`（Electron 主进程 API；假环境缺省） |
| Electron / Chromium / Node | `process.versions.electron`、`.chrome`、`.node` |
| pi 版本 | `PI_AI_VERSION`（`@earendil-works/pi-ai` 导出，worker 已用，`worker.mjs:5`） |
| 日志目录 | `runLog.directory` |
| 代理设置 | 内存中的当前 `proxy` |
| 模型配置摘要 | 当前服务：名称、主机名（只取 `new URL(baseUrl).host`）、模型名、上下文窗口、是否已设置 Key（`publicService` 的 `hasKey`，`model-library.mjs:220-239`），不含 Key 与路径 |
| MCP 配置摘要 | `mcp.list()`：名称、传输方式、HTTP 只取主机名、stdio 只取命令文件名、启用与连接状态；不含参数、环境变量、请求头、令牌 |
| 压缩设置 | `workbench.compaction`（H 节） |

### G.3 IPC

| preload | Main `handle` | 行为 |
|---|---|---|
| `diagnostics()` | `diagnostics` | 返回 `{ version, channel, platform, arch, system, electron, chrome, node, pi, logDirectory, proxy, text }`；`text` 由新纯函数模块 `diagnostics.mjs` 的 `diagnosticText(info)` 生成并经 `redact` |
| `copyText(text)`（已有） | `copy-text`（`main.mjs:3037-3040`，上限 20 万字符） | 「复制诊断信息」直接复用 |
| `openLogFolder()` | `open-log-folder` | 先 `mkdir -p`，再 `shell.openPath(runLog.directory)`；返回错误字符串时抛「无法打开日志目录。」 |
| `exportDiagnostics()` | `export-diagnostics` | `dialog.showSaveDialog(window, { title: "导出诊断包", defaultPath: "Flower 诊断 YYYY-MM-DD.txt", filters: [{ name: "文本文件", extensions: ["txt"] }] })`；先 `runLog.flush()`，拼接「诊断信息」与 7 天内全部日志文件（按时间先后，各段以文件名为标题），`writeFile(..., { flag: "wx" })`，已存在时报「目标文件已存在，请选择另一个文件名。」（同 `export-session-html`，`main.mjs:2661-2679`）；返回保存路径，界面反馈「已导出到 …」 |
| `saveProxy(mode, url)` | `save-proxy` | E.3 |

「导出前提示保存位置」由保存对话框满足。不使用新的 `app.getPath` 名称（默认路径只给文件名）。

### G.4 诊断包格式

- Desktop 生产依赖没有 zip 写入库：`apps/desktop/package.json` 的 `dependencies` 只有 `yauzl`（只读解压），`jszip` 在 `devDependencies`，打包用 `--omit=dev`（调研 B2）。
- 按「不新增依赖」，**导出单个 UTF-8 文本文件**：开头为诊断信息，随后是各日志文件原样内容。不包含会话记录、`model.json`、`mcp-servers.json` 原文。
- 与 PRD「诊断包」的差异及可选方案（自写最小 zip、或把 `jszip` 移入 `dependencies`）列入「待确认」2。

---

## H. 自动压缩设置（R12–R13）

### H.1 共享运行时参数化（`packages/agent-runtime`）

```ts
// src/types.ts
/** 宿主为原生运行提供的自动压缩设置。缺省时只按输入预算触发，与此前一致。 */
export interface CompactionPolicy {
	/** 为 false 时不自动压缩：超出输入预算或服务报告上下文超长时，以 CONTEXT_FULL_MESSAGE 失败。默认 true。 */
	readonly auto?: boolean;
	/** 触发比例（占模型上下文窗口），取 0.5～0.9，超出范围按缺省处理；实际触发线不超过输入预算。 */
	readonly threshold?: number;
}
// SessionGrant 原生分支新增：readonly compaction?: CompactionPolicy;
```

```ts
// src/context-window.ts
export const CONTEXT_FULL_MESSAGE = "上下文已满。自动压缩已关闭，请先压缩上下文后再重试。"; // 经 index.ts 导出
export function createContextWindow(stream, initial?, policy?: CompactionPolicy)
```

`prepare(force)`（现 `context-window.ts:350-366`）：

- `limit = budgets(model).input`（硬上限，公式不变，`:65-76`）；`ratio` 合法时 `trigger = min(limit, floor(window × ratio))`，否则 `trigger = limit`。
- `auto !== false`：`!force && size <= trigger` 时原样发送；否则压缩，目标 `floor(min(limit, force ? size × 0.73 : trigger × 0.92))`；压缩后仍按硬上限 `limit` 校验（`:363`）。若由阈值触发（`size <= limit`）而 `chooseCut` 找不到切点（小窗口、系统提示占比大），**不报错，照常发送**，避免阈值设得低反而让原本能发的请求失败。
- `auto === false`：`!force && size <= limit` 时原样发送（不按阈值压缩）；`size > limit` 时抛 `ContextWindowError(CONTEXT_FULL_MESSAGE)`，不发请求。
- `forward`（`:381-383`）：服务报告超长且未发布时，`auto` 为真才 `forward(true)` 强制压缩；`auto === false` 时抛 `CONTEXT_FULL_MESSAGE`。
- `index.ts:623` 改为 `createContextWindow(grant.streamFn, checkpoint, grant.compaction)`。`compactHistory`（手动压缩，`:300-313`）与 `estimateRuntimeUsage` 不受影响。
- 兼容：未传 `compaction` 的宿主触发线、目标与报错完全不变；code-reviewer 走 `createExecution` 不经过此路径。不新增事件种类。
- 需要 changeset：`@flower-ai/agent-runtime` minor（新增可选字段与导出），连同 C.3 的 `describeFailure` 写在同一个 changeset 文件；`updateInternalDependencies: "patch"`（`.changeset/config.json`）会在 `changeset version` 时同步 Desktop 的依赖版本。

### H.2 Desktop 存储与下发

- 存储：`workbench.json` 新增 `compaction: { auto: boolean, threshold: number }`（百分比整数 50～90，缺省 `{ auto: true, threshold: 80 }`），读取照 `storedWriteMode` 写法在 `loadLocal`（`main.mjs:431-490`）规范化，默认值写在 `main.mjs:180-188`。`state()`（`main.mjs:372-425`）新增 `compaction`。
- 保存：IPC `save-compaction(auto, threshold)`，照 `save-instructions`（`main.mjs:1463-1474`）：`serializeTaskChange` → 校验（「触发阈值须在 50%～90% 之间。」）→ `persistChange` → 已启动的 worker `runtime.call("compaction", { auto, threshold })`。运行中也可保存，从下一次授权（下一轮）起生效。
- 下发：`createRuntimeHost({ ..., compaction })` 的 `init` 帧带 `compaction`（`runtime-host.mjs:238`）；worker `init`（`worker.mjs:529-536`）与新帧 `compaction`（照 `instructions` 帧，`:858-859`）保存为 `{ auto, threshold: threshold / 100 }`；授权返回的原生 grant 加 `compaction`（`worker.mjs:589-596` 附近）。子会话授权同一路径，策略一致。`init` 帧缺少该字段时（如 `context-continuity.test.mjs` 直接创建 Host）不传策略，保持运行时原行为。

### H.3 界面

- 模型设置概览（`index.html:369-389` 的 `#model-overview`）在模型列表下新增一块 `<form id="compaction-form" class="management-surface">`：标题「自动压缩」；复选「上下文接近上限时自动压缩为摘要」；数字输入「触发阈值（占上下文窗口的百分比）」`min=50 max=90 step=5`，关闭时禁用；说明「对所有模型生效。关闭后，上下文已满的请求会失败，可在提示处手动压缩。」；原位反馈与「保存」。由 `renderer.js` 的 `renderModelOverview` 按 `state.compaction` 填充。
- 上下文环注释（`renderer.js:1142`）改为说明阈值来自设置；颜色阈值 70%/90% 不变（R12 未要求联动）。

### H.4 关闭后超长失败的提示与手动压缩入口（R13）

- 运行时失败文案为 `CONTEXT_FULL_MESSAGE`。worker 在历史行（`worker.mjs:756` 附近）与转发的终态事件（`worker.mjs:672-680`）上附 `contextFull: true`（`record.failure?.message === CONTEXT_FULL_MESSAGE`）。Main 原样转发事件（`main.mjs:1161`）。渲染层 `applyEvent` 的 `terminal` 分支记 `record.contextFull`。
- 现有手动压缩：上下文详情卡「压缩上下文」按钮（`index.html:275`，`renderer.js:675-693` 的 `syncCompact` 管可用性，点击处理 `renderer.js:2362-2370`）→ preload `compactContext`（`preload.cjs:94`）→ Main `compact-context`（`main.mjs:2426-2441`）→ worker `compact`（`worker.mjs:931-943`）→ 运行时 `compact()`（`index.ts:276-326`）。
- 新入口：`ui/agent.js` 的失败说明（`:1233`、`:1301-1302`）旁增加「压缩上下文」按钮，仅在 `record.contextFull` 时显示，调用 `actions.compact()`；`renderer.js` 把现有点击处理抽成 `compactCurrentContext()` 供两处共用，可用性与提示沿用 `syncCompact`（运行中停用、没有可压缩的已完成轮次时禁用并说明）。压缩完成后 toast「已压缩上下文，后续以摘要续接。」，用户再点该轮的「重试」。

---

## 数据与 IPC 契约

### 跨进程帧（全部为新增可选字段或新帧，旧字段语义不变）

| 方向 | 帧 / 回调 | 字段 | 校验 |
|---|---|---|---|
| worker → Host | `{ kind: "model", id, context, maxTokens, reasoningOff, session?, requestId? }` | `session`：授权会话 ID；`requestId`：`running` 中的当前请求，压缩等非请求场景缺省 | Host 只在两者为字符串时启用 `onRetry` |
| Host → gateway 回调 | `gateway({ context, maxTokens, reasoningOff, signal, purpose, onRetry })` | `purpose`：`"chat" \| "summary"`；`onRetry(info)` | 测试里自带 gateway 的调用方可忽略新参数 |
| Host → Main | `onRetry({ sessionId, requestId, attempt, delayMs, kind, status? })` | `attempt` 从 1 起，为即将进行的第几次重试 | Main 按 `activeRequests` 核对归属 |
| Host → Main | `onLog(entry)` | `{ process: "host" \| "worker", category, ...白名单字段 }` | 由 `run-log` 白名单与脱敏兜底 |
| worker → Host | `{ kind: "log", category: "worker-error", code?, message? }` | 字符串字段 | 其他类别丢弃 |
| Host → worker | `model-event` 的 `error.errorMessage` | 只可能是「模型请求未完成」、`"exceeds the context window"`、`failureText(...)` 之一 | Host 白名单改写（C.2） |
| Main → worker | `init` 帧 `compaction?: { auto, threshold }`；新帧 `{ type: "compaction", auto, threshold }` | `threshold` 为百分比整数 | worker 换算为 0.5～0.9 的比例 |
| worker → Main | 终态事件、历史行附 `contextFull?: true` | 仅当失败文案为 `CONTEXT_FULL_MESSAGE` | — |
| Main → 渲染层 | `{ kind: "model-retry", sessionId, requestId, attempt, delayMs, kind, status?, parent? }` | 瞬时，不落盘 | 渲染层只处理运行中的主会话记录 |

### preload / Main IPC（两侧同时新增，按 spec `index.md` 要求）

| preload | `handle` 名 | 参数校验 | 返回 |
|---|---|---|---|
| `diagnostics()` | `diagnostics` | 无 | G.3 |
| `openLogFolder()` | `open-log-folder` | 无 | `undefined` |
| `exportDiagnostics()` | `export-diagnostics` | 无（路径来自原生对话框） | 保存路径或 `false`（取消） |
| `saveProxy(mode, url)` | `save-proxy` | `normalizeProxy` | 规范化后的设置 |
| `saveCompaction(auto, threshold)` | `save-compaction` | 布尔与 50～90 整数 | `undefined`，`state()` 刷新 |

`state()` 新增 `compaction: { auto, threshold }`。

### 共享运行时（`@flower-ai/agent-runtime`）

| 项 | 变化 |
|---|---|
| `SessionGrant` 原生分支 | + `compaction?: CompactionPolicy`；+ `describeFailure?(message: AssistantMessage): string \| undefined` |
| 新导出 | `type CompactionPolicy`；`const CONTEXT_FULL_MESSAGE` |
| `createContextWindow` | 内部函数新增第三个可选参数 `policy` |
| 事件、`RequestRecord`、`RuntimeOptions` | 不变 |

### 文件

| 文件 | 内容 |
|---|---|
| `<userData>/local-workbench/network.json`（新） | `{ proxy: { mode, url? } }` |
| `<userData>/local-workbench/workbench.json` | + `compaction` |
| `<logs>/flower-desktop.log`、`flower-desktop-YYYYMMDD-HHmmss.log`（新） | JSON 行 |
| 会话文件 `sessions/<id>.json` | 不新增字段；失败请求的 `requests[].failure.message` 改为分类文案 |

---

## 兼容与迁移

- 旧 `workbench.json` 没有 `compaction`：按开启、80% 处理。**行为变化**：大窗口模型（如 128k）的触发点由约 88.8%（调研 C3 表）提前到 80%；小窗口（≤ 32k）仍由输入预算决定，基本不变。
- 没有 `network.json`：跟随系统。**行为变化**：正式包的模型类请求改走 Chromium 网络栈后，已配置系统代理的用户，模型请求会经代理；需要 Basic 认证的代理会导致此前直连可用的请求失败（提示检查网络或代理），可改选「不使用代理」。另外 Chromium 使用系统证书库，公司 TLS 解密网关的根证书随之生效。
- 旧失败记录保持「模型运行失败」；新失败记录带分类文案。
- 未打包运行（开发、测试）时模型请求仍走 Node fetch，代理设置不生效，与 MCP 现状一致。
- 新帧字段均可选：旧 worker 与新 Main 不会同时存在（同包发布），测试中直接创建 Host 的用例不受影响。
- `verify-markdown-windows.mjs:260,282` 断言回环 400 显示「模型运行失败」，改为「模型服务拒绝了请求，请检查模型名与服务设置。（HTTP 400）」。

---

## 测试策略

### Linux（`cd apps/desktop && npm test`，共享运行时 `npm test -w @flower-ai/agent-runtime`）

| 测试 | 覆盖 |
|---|---|
| 新 `testing/gateway-retry.test.mjs` | 直接调用 `openModelStream`，`policy` 缩短为毫秒级，配合扩展后的 `mock-model.mjs`：503 → 429（`Retry-After: 2`，用 `retry-after-ms` 缩短）→ 连接重置 → 成功，只发布一次正文、`onRetry` 依次为 1/2/3、日志 3 条 `model-retry`；401 不重试且文案带「HTTP 401」；429 + `Retry-After: 120` 不等待直接「请求过于频繁」；429 `insufficient_quota` 为「额度不足」；400 为 `rejected`；输出一半后断开不重试、错误为 `network`、已转发文字不重复；等待中中止只发 1 次请求、事件为 aborted；响应头前空闲超时重试；有输出后空闲超时为 `reason: "error"` 的「请求超时」；分片间隔小于空闲时长的长流完整收到；上下文超长改写为标记；`listAvailableModels` 503 后成功 |
| 新 `testing/model-failure.test.mjs`（可并入上面） | `failureText`、`isFailureText`、`classify` 的状态与文本矩阵 |
| 新 `testing/run-log.test.mjs` | 行格式、白名单、`redact`（URL 路径查询、Bearer、`sk-`、JWT、长串、主目录）、5MB 轮转（用小 `maxBytes`）、7 天清理（`now` 注入 + `utimes`）、目录不可写不抛错 |
| 新 `testing/network-settings.test.mjs` | `normalizeProxy` 合法与非法输入、`proxyConfig` 映射、`readProxySetting` 缺失与损坏回落 |
| 新 `testing/reliability-desktop.test.mjs`（真实 Main + worker + 回环模型，`desktop-harness.mjs`） | 503→429→重置→成功，界面消息含 3 个 `model-retry` 且最终 succeeded（真实退避约 7 秒）；401 终态与重启后历史均为分类文案；重试等待中取消为 `cancelled` 且回环无新请求；`save-proxy` 调用假 `setProxy` 并写 `network.json`，重启时在 ready 阶段按文件生效；`diagnostics` 文本不含 API Key、MCP 密钥与 baseUrl 路径；`export-diagnostics`（`desktop.save(path)`）文件不含会话正文与密钥；日志文件存在且不含提问原文与 Key；`save-compaction` 持久化并在重启后随 `init` 下发 |
| `packages/agent-runtime/test/context-window.test.ts` 新增 | `threshold: 0.5` 在约 50% 时产生摘要请求；未传策略时现有用例全部不变；`auto: false` 超出输入预算以 `CONTEXT_FULL_MESSAGE` 失败且不调用模型，服务报告超长时不强制压缩；阈值触发但找不到切点时照常发送；`describeFailure` 返回值写入 `record.failure`，抛错或空串时为默认文案，未提供时不变 |
| `packages/agent-runtime/test/dual-host.test.ts` | 事件序列不变（回归） |
| `testing/context-continuity.test.mjs` 或新用例 | worker `compaction` 帧生效；关闭后超长失败的历史行带 `contextFull` |
| `testing/mcp-oauth.test.mjs` 新增 | 本机令牌已到期（`tokensExpireAt` 早于现在）时，刷新经注入的 fetch（`requested` 含 `/token`），全局 fetch 不被调用 |
| `testing/native-panels.test.mjs` | 浏览器分区创建时与 `setProxy` 调用时收到配置 |
| `testing/navigator.test.mjs` 或新 UI 单测 | `agentUI.retryLabel` 倒计时与「正在第 n 次重试」 |
| `testing/session-title-flow.test.mjs` | 「失败」夹具由 500 改为 400，保持快速失败；断言文案为分类文案 |
| `testing/workspace-panel.test.mjs`、`desktop-harness.mjs` | 假 electron 补 `net`、`session`、`setAppLogsPath`，`getPath` 允许 `logs` |

另：`npx biome check apps/desktop`；根目录 `npm run build && npm run typecheck`；`npm test -w @flower-ai/flower-code-reviewer`（共享运行时回归）。

### Windows 实机（按 `windows-verification.md`）

- 新 `testing/verify-model-reliability-windows.mjs`：net.fetch 流式探针、重试序列与界面状态、401 / 429 文案、半途断开、等待中停止、（`--long`）4 分钟长流与 130 秒静默、代理三选一（回环代理 + 假主机名）、MCP HTTP 与令牌刷新经代理、（`--system-pac`，可选且需显式开启）系统 PAC。
- 新 `testing/verify-diagnostics-windows.mjs`：日志位置、字段与脱敏、轮转与清理、诊断页、导出、压缩阈值 50%、关闭后的手动压缩入口、重启保留。
- 回归：`verify-markdown-windows.mjs`（更新断言）、`verify-model-suite-windows.mjs`、`verify-title-windows.mjs`、`verify-mcp-permissions-windows.mjs`、`verify-general-agent-windows.mjs`（MCP OAuth）、`verify-native-panels-windows.mjs`（浏览器分区）、`verify-ux-tier1-windows.mjs`（推理预览流式）、`verify-windows.mjs`（已知 `:522` 漂移按 spec 处理）。
- 脚本细节与步骤见 `implement.md`。

---

## 风险与回退

| 风险 | 影响 | 缓解 / 回退 |
|---|---|---|
| `net.fetch` 与 openai SDK 的 SSE 组合有缓冲、取消或 `redirect: "error"` 差异 | 模型流不逐块显示或无法停止 | 实施第一步就在 Windows 做闸门验证；不通过时 Main 不传 `networkFetch`（一行回退），代理方案改为「待确认」中的 `resolveProxy` + undici（需新增依赖） |
| 正式包模型请求改经系统代理 | 原本直连可用的用户遇到 Basic 认证代理而失败 | 失败文案提示检查代理；诊断页可选「不使用代理」；日志记录 `ERR_PROXY_AUTH_*` |
| 重试放大限流 | 服务端压力 | 最多 3 次，尊重 `Retry-After`，超过 60 秒不重试，额度用尽不重试 |
| 空闲超时误判（长时间思考且不发心跳的模型） | 原来 180 秒内可完成的请求不受影响；超过 120 秒无任何字节才判超时 | 按字节计时，心跳与空增量都算数据 |
| 手动压缩分批调用 + 重试 + 空闲超时，超过 Host 调用上限 600 秒（`main.mjs:2436`） | 极端情况下工作进程被判失去响应 | 记录为已知边界；如验收发现再单独放宽 |
| 日志泄露敏感信息 | 隐私 | 字段白名单、只记错误代码不记原文、`redact` 单测、Windows 脚本检索提问原文、Key 与令牌 |
| 日志磁盘占用 | 7 天内文件数不设上限 | 单行很短；如有需要再加文件数上限（YAGNI） |
| 共享运行时改动影响企业宿主 | — | 全部为可选字段；`dual-host.test.ts` 与 code-reviewer 测试回归 |
| 默认阈值 80% 让大窗口更早压缩 | 多一次摘要请求的成本 | 用户可调到 90% 或关闭 |

各步回退点：不传 `networkFetch` → 恢复 Node fetch；`retryPolicy.delays = []` → 关闭自动重试；删除 `network.json` 或不调用 `setProxy` → Chromium 默认；`createRunLog` 返回空实现 → 停写日志；诊断栏目是独立面板，可单独撤下；Main 不下发 `compaction` → 运行时原行为。

---

## 已定事项（2026-12-07 主会话审定，原「待确认」）

1. 失败文案持久化：采用共享运行时可选钩子 `describeFailure`（C.3），与 H 的压缩策略同一个 minor changeset；不采用宿主侧方案 W。
2. 诊断包格式：导出单个 `.txt`（诊断信息 + 7 天内日志原文），不新增 zip 依赖；PRD R11 已同步为「导出诊断文件」。
3. 兜底文案：其他 4xx 显示「模型服务拒绝了请求，请检查模型名与服务设置。（HTTP nnn）」；无法归类的流内错误显示「模型请求未完成，请重试。」；408 不重试，文案用「请求超时」。
4. 空闲超时：仅「尚未收到响应头」时视为可重试的超时；已收到响应头后静默 120 秒直接以「请求超时」失败。
5. 模型列表：保持每次 8 秒超时，最坏约 39 秒，可接受。
6. 更新检查代理覆盖：Windows 稳定渠道随设置生效；QA 渠道仍走 Node fetch；macOS 更新由系统网络栈处理，不受应用内设置控制。作为已知限制写入 PRD。
7. 手动代理沿用 Chromium 对回环地址的隐式绕过；Windows 验收用经代理才能解析的测试主机名。
8. 默认阈值 80%（用户已确认），大窗口模型会比现在更早压缩，写入 Brief 风险。
9. 关闭自动压缩后，本地估算超出输入预算即判「上下文已满」不发请求；服务端报告超长时同样失败，不兜底压缩。
10. 重试倒计时只在主会话当前回复显示；子代理与侧边追问的重试只写日志，最终失败文案仍按分类显示。作为已知限制写入 PRD。
