# 轮次回退与空闲会话缓存生命周期

> 从 `event-persistence.md` 拆出，覆盖移除最后一轮（`removeLastTurn`）、补记一轮（`appendTurn`）与空闲会话驱逐/故障缓存清理（`sessionCache` / `evictSession`）。

## Scenario: 移除最后一轮（removeLastTurn）

### 1. Scope / Trigger

- 触发：改动 `SubjectRuntime.removeLastTurn`、`context-window.ts` 的 `checkpointWithin`，或宿主实现「重新回答」一类需要在原会话删掉最后一轮问答的功能。
- 这是除手动压缩外唯一会改写既有 `requests`/`messages` 的入口（`appendTurn` 只追加），只供宿主在会话空闲时调用；code-reviewer 与企业宿主不调用，行为不变。

### 2. Signatures

```ts
SubjectRuntime.removeLastTurn(sessionId: string, requestId: string): Promise<RequestRecord>; // 返回被移除的记录
export function checkpointWithin(history: readonly AgentMessage[], checkpoint?: ContextCheckpoint): ContextCheckpoint | undefined;
```

### 3. Contracts

- 在 `withAccess` 串行区内校验并提交：只对原生 `model` 授权；`this.active`（运行中或压缩中）与 `queued` 请求、未结束的子代理都拒绝；最后一条请求必须是传入的 `requestId`，且为 `succeeded`，或未完成（`failed`/`cancelled`/`interrupted`/`denied`）又什么都没做过：没有 `steps`、`toolResults` 与 `steers`（`untouched`）。后一种没有进入 `messages`，只去掉请求记录。做过操作的要留着工具回执给模型核对，插话是用户说过的话，都拒绝。
- 本轮提问位置：`record.userMessageIndex ?? messages.findIndex(flowerRequestId === requestId)`，该位置的消息必须是带同一 `flowerRequestId` 的 user 消息，否则拒绝。
- 提交内容：`requests.pop()`；`messages = messages.slice(0, index)`。本轮开头送入的子代理结果在提问之前，属于更早派出的子代理，随前文保留。
- 检查点：`checkpointWithin(截断后的 messages, 原检查点)` 按截断后归一化正文长度重验 `through`。超出时删除 `contextCheckpoint`：摘要已归纳了被删的内容，留着会在新消息补齐长度后重新生效，把旧回答带回上下文。完整消息仍在，之后按自动压缩或手动压缩重建。
- 子代理：`requestId` 等于被移除轮次的记录置 `delivered = true`，避免其结果被 `schedule()` 当作未送达结果注入下一轮；记录保留，宿主删除会话时仍可回收子会话文件。
- `commit(snapshot, [])`：整份落盘，不发事件，`lastSequence` 不变（与手动压缩相同）。宿主存储需接受请求数减一的保存（Desktop `request-history.mjs` 同时删去该请求的原话）。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `createExecution` 授权 | `RuntimeError("invalid-input", "当前宿主不支持移除对话")` |
| 有活动运行、压缩或排队请求 | `RuntimeError("invalid-input", "会话正在运行，结束后再重新回答")` |
| 有未结束的子代理 | `RuntimeError("invalid-input", "子代理尚未结束，结束后再重新回答")` |
| 目标不是最后一条请求、未完成但做过操作或有插话、或会话为空 | `RuntimeError("invalid-input", "只能重新回答最后一轮成功的回答")` |
| 定位不到本轮提问（早期记录既无 `userMessageIndex` 也无 `flowerRequestId`） | `RuntimeError("invalid-input", "这一轮的上下文位置无法核对，请改用「编辑重发」")` |

### 5. Scenarios and Examples

- Normal：两轮后移除第二轮，`requests` 与 `messages` 回到第一轮结束时的状态，事件数与 `lastSequence` 不变；再提交同一问题，模型请求中该问题只出现一次，不含旧回答。
- Base：先压缩第一轮再答第二轮，移除第二轮后检查点原样保留，下一轮仍以「此前会话的检查点」续接。
- Incorrect use：答完后手动压缩（`through = body.length`）再移除，只截断 `messages` 不处理检查点。截断后 `validCheckpoint` 暂时忽略它，新一轮消息补齐长度后摘要重新生效，旧回答经摘要回到上下文。
- Correct handling：移除时用 `checkpointWithin` 重验，超出即删除。
- Incorrect use：宿主先做不可逆的副作用（如撤销本轮文件改动），再调用 `removeLastTurn`；运行时拒绝时副作用已经发生。宿主应先移除、再做副作用（Desktop `regenerate-turn` 的顺序）。

### 6. Tests Required

- `packages/agent-runtime/test/context-window.test.ts`「移除最后一轮」：
  - 移除后状态回到上一轮结束时、不发事件、`lastSequence` 不变，重发同一问题时上下文不含旧回答；
  - 没做过操作的未完成轮次能移除、前文与检查点不变，开始过工具或有插话的拒绝；
  - 非最后一轮拒绝，运行中与排队时拒绝，`createExecution` 拒绝；
  - 检查点覆盖这一轮时删除，只覆盖前文时保留；
  - 本轮子代理置为已送达，更早轮次的未送达结果不变。

## Scenario: 补记一轮已完成的问答（appendTurn）

- 触发：改动 `SubjectRuntime.appendTurn`，或宿主要把在别处答完的问答（如语音通话）写进会话。
- `appendTurn(sessionId, { input, text, startedAt, endedAt })` → 一条 `succeeded` 请求，没有 `runId`；同时追加提问与回答两条模型消息，提问带 `flowerRequestId`、请求带 `userMessageIndex`，与真正跑过的一轮一样，之后移除、分叉、压缩都按它定位。回答用量全为 0，不影响用量统计。
- 整份落盘，不发事件、不调模型，检查点不动。空会话可用。
- 有活动运行、压缩或排队请求，宿主自带执行体（`createExecution`），文字为空，时刻不对时抛 `invalid-input`。运行时不排队，先后由宿主排。
- 测试：`packages/agent-runtime/test/context-window.test.ts`「补记一轮问答」。

## Scenario: 空闲会话内存驱逐与故障缓存清理（sessionCache / evictSession）

### 1. Scope / Trigger

- 触发：改动 `RuntimeOptions.sessionCache`、`SubjectRuntime.evictSession`、`SessionRunner` 空闲判定、或 `SubagentCoordinator.hasLive()`。
- 约束来源：常驻服务长时间运行会累计大量终态会话；`SessionRunner` 长期持有完整 `snapshot` 会导致内存只增不减。驱逐只释放内存缓存，绝不删除持久化存储。

### 2. Signatures

```ts
export interface SessionCachePolicy {
	readonly maxIdleSessions?: number; // 缺省 256；0 表示空闲立即释放；仅非负整数生效
	readonly idleTtlMs?: number;       // 可选，仅正整数生效；不配置时不建定时器
}
RuntimeOptions += { readonly sessionCache?: SessionCachePolicy };
SubjectRuntime += { evictSession(sessionId: string): Promise<boolean> };
```

### 3. Contracts

- 自动驱逐（LRU / TTL）只针对完全空闲的 `SessionRunner`：`leases === 0 && pending === 0 && !active && !fault && observers.size === 0 && 无排队请求 && !coordinator?.hasLive()`。
- `SubagentCoordinator.hasLive()` 须同时覆盖 `live.size > 0 || finishing > 0`，防止子代理从 `live` 移除后、写回父快照完成前的窗口被驱逐；收尾结束后回调 `parent.settled()` 触发空闲检查。
- 跨多次 `serialize()` 的复合入口（`getSubagent`、`controlSubagent`、`compact`、`steer` 等）通过 `withLease()` 持有租约，期间禁止驱逐。
- `idleTtlMs` 只使用单个全局扫描定时器并调用 `.unref?.()`，不得阻塞进程退出；未配置时不建定时器。
- 流式进度落盘 `recordProgress()` 经 `background()` 走统一故障通道，避免 `store.save` 瞬态失败产生未处理拒绝；`run()` 与 `compact()` 在故障退出时仍保证释放 `this.active`。
- `authorize(scope, access)`：只读会话记录（`getSession`、`listSubagents`、`getSubagent`）时 `access` 为 `"records"`，运行时只用 `workspaceId`，宿主可以不准备工具与提示，但身份、会话与子代理角色的核对不能省。Desktop 据此不扫描工作区：WSL 工作区扫一遍约 0.15 秒，会话操作串行，读历史会排在发消息前面。完整授权的各项读取并行；顶层会话同一条消息「提交」与「开始」两次授权复用 1 秒内的扫描结果，子代理不复用（启动时要按当前角色配置重新核对），`submit` 帧先清掉，技能与 `FLOWER.md` 的改动从下一条消息起生效。
- 显式 `evictSession(sessionId)` 按主体隔离，先排空 `drainSerialized()` 再尝试先子后父释放；不依赖仍有效的 `authorize`（便于删除会话后清理）；除空闲会话外，允许释放已完全停稳（无在途操作、无活动运行、无活跃子代理）的存储故障会话，下次访问按 `restore()` 崩溃恢复语义从 `SessionStore` 重读。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 空闲会话数超过 `maxIdleSessions` | 按 LRU 驱逐最久未活跃的空闲会话；活动会话不计入且永不驱逐 |
| `maxIdleSessions: 0` | 会话空闲后立即释放内存；再次访问从 `SessionStore` 恢复并保持同一 `providerSessionId` |
| 后台子代理运行中 | 父会话不可被自动或显式驱逐 |
| `terminal` 回调中调用 `evictSession` | `drainSerialized()` 等待尾步清理完成后释放并返回 `true` |
| 存储瞬态故障后 | 自动驱逐不静默清除 `fault`；存储恢复后宿主显式调用 `evictSession` 返回 `true`，下次访问经 `restore()` 标 `interrupted` 恢复 |
| 跨主体调用 `evictSession` 或会话不在内存 | 返回 `false`，不影响其他主体 |

### 5. Tests Required

- `packages/agent-runtime/test/session-eviction.test.ts`：LRU 驱逐与 `providerSessionId` 延续、`maxIdleSessions: 0` 立即释放与活动保护、`idleTtlMs` 过期、`terminal` 回调内显式释放 + 主体隔离 + 撤销授权后释放、后台子代理保护父会话、父子缓存联动释放、流式存储故障不崩溃且经 `evictSession` 恢复、子代理 `wait` 取消后立即收敛。
