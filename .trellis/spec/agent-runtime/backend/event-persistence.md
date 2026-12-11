# 运行事件持久化与宿主旁路

## Scenario: 给运行进度增加需要保存或展示的信息

### 1. Scope / Trigger

- 触发：需要让宿主看到新的运行信息（工具目标、耗时、推理、进度等），或给 `RequestRecord` 增加字段。
- 约束来源：`SessionRunner.commit` 对每个通知都先 `store.save` 整份会话快照（含全部 messages），再按序通知观察者。Desktop 的 store 每次写临时文件并 `flush` 后改名，流式输出时每个 `text_delta` 都会触发一次整份写入。

### 2. Signatures

```ts
// packages/agent-runtime/src/types.ts
export interface ToolStep {
	toolCallId: string;
	toolName: string;
	target?: string;     // 宿主描述，最长 120 字符
	startedAt: number;   // 毫秒
	endedAt?: number;    // 收到工具结果后填写
	isError?: boolean;
}
RequestRecord += { steps?: ToolStep[]; startedAt?: number; endedAt?: number };
RuntimeEvent 公共头 += { at: number };            // commit 时刻
tool_started += { target?: string };
SessionGrant 公共部分 += describeTool?(toolName: string, args: unknown): string | undefined;
```

```js
// Desktop worker 的瞬时旁路（不经运行时）
send({ kind: "reasoning", sessionId, requestId, text }); // text ≤ 120 字符，节流 1 秒
```

### 3. Contracts

- 需要持久化的信息挂在已有的提交上：`started` 写 `startedAt`，终态写 `endedAt`（都在 `commit` 内与事件同批），`tool_started`/`tool_result` 在 `recordProgress` 里改 `record.steps`。不为它们新增提交。
- 不保存工具参数原文。`write_report.markdown` 等参数可达 64 KiB，只保存宿主描述出的短目标。
- `describeTool` 在 `tool_execution_start` 时同步调用；抛错、返回非字符串或空串视为无目标；结果截断到 120 字符。需要附件名等异步才能查到的信息，宿主应提前缓存（Desktop 在读取附件和读取历史时登记 `asset:` 编号与名称）。
- 只用于展示、不必重启后保留的信息（推理分片、进度句子）不得进入 `recordProgress`/`commit`，由宿主在模型流旁路处理：Desktop worker 按会话绑定 `streamFn`，在 `model-event` 中截取 `thinking_delta`，节流后直接发给 Host。摘要请求（`purpose: "summary"`）不旁路。
- 早期快照没有新字段：宿主读取时把 `steps` 视为空数组，缺少起止时间时不显示耗时。

### 4. Validation & Error Matrix

| 条件 | 行为 |
|---|---|
| 宿主未提供 `describeTool` | 照常记录步骤，`target` 缺省 |
| `describeTool` 抛错或返回非字符串 | 步骤无目标，工具执行与事件不受影响 |
| 目标超过 120 字符 | 按字符截断 |
| 重启时补记的中断（`restore`） | 不发事件，`endedAt` 保持缺省，未完成步骤无 `endedAt` |
| 取消排队中的请求 | 有 `endedAt`，没有 `startedAt` |

### 5. Good / Base / Bad Cases

- Good：工具步骤与起止时间随已有事件落盘，重启后宿主从 `history` 读回摘要；推理每秒最多一条旁路帧，`lastSequence` 等于运行时事件数。
- Base：宿主不提供描述，只看到工具名与状态。
- Bad：把 `thinking_delta` 做成新的 `RuntimeEvent` 并 `commit`，每个推理分片都整份写一次会话文件，且双宿主测试的事件序列断言失效。

### 6. Tests Required

- `packages/agent-runtime/test/context-window.test.ts`「工具步骤与起止时间」：断言目标截断到 120 字符、描述抛错时无 `target`、`steps[].endedAt >= startedAt`、`started`/`terminal` 事件的 `at` 等于记录的 `startedAt`/`endedAt`、所有事件都有数字 `at`；无钩子时仍记录步骤。
- `test/dual-host.test.ts`：事件类型序列保持 `queued, started, tool_started, tool_result, text_delta…, terminal`。
- Desktop `testing/reasoning-preview.test.mjs`：经真实 worker 子进程，断言推理帧按节流送达、`saved.lastSequence === events.length`、历史不含推理文本。
- Desktop `testing/context-continuity.test.mjs`：重启后历史行的 `steps` 目标为附件名。

### 7. Wrong vs Correct

#### Wrong

```ts
// 推理逐片提交：落盘次数与分片数相同
if (update.type === "thinking_delta") body = { type: "thinking_delta", delta: update.delta };
await this.commit(snapshot, [[record, body]]);
```

#### Correct

```js
// worker：只在宿主旁路累积并节流，运行时不感知
if (entry.session && frame.event.type === "thinking_delta") reasoning.push(entry.session, frame.event.delta);
```

---

## Scenario: 运行中插话（steer）

### 1. Scope / Trigger

- 触发：改动 `SubjectRuntime.steer`、`RuntimeExecution.steer`、`recordProgress` 的用户消息处理，或 `RequestRecord.steers` / `steered` 事件。
- 插话经 pi `agent.steer` 在当前 turn 结束后注入（最后一个 turn 结束时也会再走一轮），是第一个新增的事件种类，code-reviewer 不提供执行体 `steer`。

### 2. Signatures

```ts
SubjectRuntime.steer(sessionId, runId, steerId, input, attachments?): Promise<void>; // 已排入执行体即兑现
RuntimeExecution.steer?(input: string, attachments?: readonly RuntimeAttachment[]): Promise<void>;
RequestRecord.steers?: SteerRecord[]; // { steerId, input, attachments?, at, textOffset }
RuntimeEvent += { type: "steered"; steerId: string };
```

### 3. Contracts

- 校验在串行区内完成：请求必须是 `running` 且 `active.runId` 匹配、执行体已装配并提供 `steer`、`steerId` 未在待送达或已送达中出现。附件读取与 `execution.steer` 在串行区外执行，避免阻塞进度提交（pi 逐个 await 监听器）。
- 多条插话经 `active.steerTail` 按提交顺序逐条排入执行体，保证执行体队列顺序与 `active.steering` 一致；排入失败时移出 `steering` 并拒绝。
- 送达识别：每轮第一条用户 `message_start` 是请求本身（`active.prompted`），其后的用户 `message_start` 按顺序对应 `steering` 队首。送达时在同一次提交中追加 `steers[]`（`textOffset = record.text.length`）并发出 `steered`，不另起提交。
- 运行已取消（`controller.signal.aborted`）后 pi 仍可能在工具失败后注入排队的插话，此时不算送达：不出队、不写记录、不发事件。宿主据此在终态时判定未送达。
- 运行成功后插话已在 pi 消息序列中，随 `messages` 进入后续上下文；`userMessageIndex` 仍指本轮首条用户消息。失败、取消、中断的请求即使已送达插话，其正文也不进入上下文。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 运行已结束或 `runId` 不是当前运行 | `RuntimeError("invalid-input", "当前运行已结束，无法插话")` |
| `runId` 不存在 | `RuntimeError("not-found")` |
| 执行体未提供 `steer`（如 code-reviewer 的 `createExecution`） | `RuntimeError("invalid-input", "当前运行不支持插话")`，当前运行不受影响 |
| 重复的 `steerId` | `RuntimeError("invalid-input", "这条插话已经提交")` |
| 附件读取失败或纯文本模型收到图片 | 拒绝并移出待送达，`RuntimeError` 说明原样交给宿主 |
| 送达前取消、失败或重启 | 不记录、无 `steered`，宿主负责放回 |

### 5. Scenarios and Examples

- Normal：工具执行中插话 → 工具结果后下一次模型调用的最后一条用户消息是插话 → `steered` 位于 `tool_result` 之后、`terminal` 之前，记录 `textOffset` 等于此前已输出正文长度。
- Base：插话后立刻取消 → `cancelled`，记录没有 `steers`，事件中没有 `steered`。
- Incorrect use：按 `message_start` 角色为 user 就出队，把请求自身的提示当作第一条插话，或在取消后仍记为送达。
- Correct handling：跳过本轮首条用户消息，并在 `signal.aborted` 后直接返回。

### 6. Tests Required

- `packages/agent-runtime/test/context-window.test.ts`「运行中插话」：送达位置、附件读入、重复与已结束拒绝；送达前取消不记录；`createExecution` 执行体拒绝。
- `packages/agent-runtime/test/dual-host.test.ts`「企业宿主运行中插话」：读取闸点期间插话，`steered` 送达且事件序号连续，记录含插话，模型最后一次调用含插话原文。

---

## Scenario: 手动压缩（compact）

### 1. Scope / Trigger

- 触发：改动 `SubjectRuntime.compact`、`context-window.ts` 的 `compactHistory` 或自动压缩，`ContextCheckpoint` 字段，或宿主在时间线中推导压缩位置。

### 2. Signatures

```ts
SubjectRuntime.compact(sessionId: string, signal?: AbortSignal): Promise<boolean>; // true 表示写入了新检查点
export async function compactHistory(model, stream, history, checkpoint, signal): Promise<ContextCheckpoint | undefined>;
interface ContextCheckpoint { through: number; summary: string; trigger?: "auto" | "manual" }
```

### 3. Contracts

- 只对原生 `model` 授权生效；会话有活动运行或排队请求时拒绝。开始时占用 `active`（`runId = "compact:<uuid>"`），期间提交的请求只入队，结束后清除并 `schedule()`。
- 摘要从现有 `through` 归纳到 `modelMessages(history)` 非系统部分的末尾，与已有摘要滚动合并，结果 `through = body.length`。没有新增可归纳的消息时不调用模型，返回 `false`。
- 只写回 `contextCheckpoint`，`commit(snapshot, [])` 不发事件，不改 `requests` 与 `messages`。
- `trigger`：`compactHistory` 写 `"manual"`，运行中超出窗口的自动压缩（`createContextWindow`）写 `"auto"`；没有新对话时返回原检查点，方式不变。早期检查点没有此字段，读取方按「未知」处理，不得补写或拒绝。
- 宿主推导压缩位置：`through` 与成功请求的 `userMessageIndex`（旧记录用消息上的 `flowerRequestId`）在 `snapshot.messages` 的同一下标空间；第一条 `index >= through` 的成功请求之前，或全部已归纳时最后一条成功请求之后，并带出 `trigger`。两者都没有的成功请求跳过（位置字段与检查点同版引入，只会是会话开头的旧轮次），不因此整体放弃。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `createExecution` 授权 | `RuntimeError("invalid-input", "当前宿主不支持手动压缩")` |
| 有活动运行或排队请求 | `RuntimeError("invalid-input", "会话正在运行，结束后再压缩")` |
| 调用方取消 | `RuntimeError("invalid-input", "已取消压缩，原上下文保留")`，检查点不变 |
| 摘要失败 | `RuntimeError("agent-error", <摘要错误说明>)`，检查点不变 |

### 5. Scenarios and Examples

- Normal：两轮后压缩 → `true`、`trigger: "manual"`，下一轮请求以「此前会话的检查点」开头，不再包含第一轮原文；再次压缩 → `false` 且不调用模型。
- Base：会话第一轮由旧版本创建、无位置字段，其后两轮有 `userMessageIndex`；`through` 覆盖全部消息 → 分隔在最后一轮之后。
- Incorrect use：在串行区内直接 await 摘要，压缩期间的提交、历史查询全部卡住，宿主 20 秒调用超时会把工作进程判为失去响应。
- Correct handling：串行区内只做校验与占位，摘要在区外执行，结束时再进串行区写回并释放活动位；宿主为压缩调用单独放宽超时。
- Incorrect use：遇到无法定位的成功请求就返回空，会话开头只要有一条旧轮次，之后的压缩永远不显示分隔（第二档试用中出现）。

### 6. Tests Required

- `packages/agent-runtime/test/context-window.test.ts`「手动压缩」：全量归纳与续接（检查点 `trigger` 为 `manual`）、无新对话不调用模型、失败与取消保留检查点、压缩期间提交的请求排队并在之后完成、运行中与 `createExecution` 拒绝；自动压缩用例断言 `trigger` 为 `auto`。
- `apps/desktop/testing/request-history.test.mjs`：`compactionMark` 跳过缺位置的旧轮次、带出自动/手动方式、早期检查点方式为空、无检查点不显示。

## Scenario: 自动压缩策略与失败说明钩子

### 1. Scope / Trigger

- 触发：改动 `SessionGrant` 原生分支的 `compaction`、`describeFailure`，`context-window.ts` 的 `createContextWindow` 触发线、`CONTEXT_FULL_MESSAGE`，或 `index.ts` 中失败记录的生成。
- 两项都是可选字段：宿主不提供时触发线、目标与报错与此前完全一致，企业宿主和 code-reviewer（`createExecution`）不经过这条路径。

### 2. Signatures

```ts
export interface CompactionPolicy {
	readonly auto?: boolean;      // false：不自动压缩，缺省 true
	readonly threshold?: number;  // 占模型上下文窗口的比例，0.5～0.9，超出范围按缺省处理
}
export const CONTEXT_FULL_MESSAGE = "上下文已满。自动压缩已关闭，请先压缩上下文后再重试。";
// SessionGrant 原生分支
readonly compaction?: CompactionPolicy;
describeFailure?(message: AssistantMessage): string | undefined;
export function createContextWindow(stream, initial?: ContextCheckpoint, policy?: CompactionPolicy);
```

### 3. Contracts

- 触发线：`limit = budgets(model).input` 是硬上限。`auto` 且比例合法时 `trigger = min(limit, floor(window × threshold))`，否则 `trigger = limit`。`size <= trigger` 原样发送；超出时压缩，目标 `floor(min(limit, trigger × 0.92))`，压缩后仍按 `limit` 校验。
- 阈值触发（`size <= limit`）而 `chooseCut` 找不到切点（小窗口、系统提示占比大）时照常发送，不因设置让本来放得下的请求失败。
- `auto === false`：`size <= limit` 原样发送；超出 `limit`，或服务报告上下文超长，都以 `ContextWindowError(CONTEXT_FULL_MESSAGE)` 失败，不发摘要请求、不强制压缩。失败说明经 `projection.failure()` 写入 `record.failure.message`。
- `describeFailure`：运行以 `stopReason === "error"` 结束、且不是上下文窗口错误时调用；返回值去掉首尾空白后截断到 200 字符，作为 `RuntimeError("agent-error", text)` 写入请求记录与终态事件。抛错、非字符串、空串时为默认「模型运行失败」。上下文窗口错误优先于钩子。
- 不新增事件种类，不新增 `RequestRecord` 字段；宿主从失败说明推导的展示标记（如 Desktop 的 `contextFull`）在读取时计算，不写回快照。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `threshold` 为 0.95、0.4、非数字 | 按缺省处理，触发线为输入预算 |
| `auto: false` 且本地估算超出输入预算 | 不调用模型，失败说明为 `CONTEXT_FULL_MESSAGE` |
| `auto: false` 且服务报告上下文超长 | 不重试、不压缩，失败说明为 `CONTEXT_FULL_MESSAGE` |
| `describeFailure` 抛错或返回 `"  "` | 失败说明为「模型运行失败」 |
| 同一失败既有上下文窗口错误又有钩子 | 使用上下文窗口错误说明 |

### 5. Scenarios and Examples

- Normal：Desktop 授权带 `{ auto: true, threshold: 0.5 }`，16384 窗口的会话在约 50% 时压缩，缺省设置要到输入预算才压缩。
- Base：未提供 `compaction` 的宿主（企业宿主、旧版 Desktop）行为不变，现有压缩用例不改即通过。
- Incorrect use：阈值触发后找不到切点直接抛出 `overflowText`，阈值设得越低，原本放得下的请求越容易失败。
- Correct handling：只有 `size > limit` 时才把找不到切点当作失败。
- Incorrect use：宿主在终态事件到达后自行改写失败说明，会话文件仍写着「模型运行失败」，重启后文案回退。
- Correct handling：通过 `describeFailure` 在提交前写入 `record.failure`，事件与会话文件一致。

### 6. Tests Required

- `packages/agent-runtime/test/context-window.test.ts`：阈值 0.5 比缺省更早发出摘要请求，0.95 与 `{ auto: true, threshold: 0.9 }` 与缺省同轮；阈值触发但找不到切点时只调用一次模型、不发摘要；`auto: false` 时超出预算的那一轮不调用模型且失败说明为 `CONTEXT_FULL_MESSAGE`，服务报告超长时只调用一次；`describeFailure` 返回值、抛错、空串、缺省、超长截断与上下文错误优先。
- `apps/desktop/testing/reliability-desktop.test.mjs`：关闭后失败事件与历史行带 `contextFull: true`、无摘要请求；开启 50% 后重试先压缩再成功；设置经初始化帧与运行中设置帧两条路径下发。

## Scenario: 移除最后一轮（removeLastTurn）

### 1. Scope / Trigger

- 触发：改动 `SubjectRuntime.removeLastTurn`、`context-window.ts` 的 `checkpointWithin`，或宿主实现「重新回答」一类需要在原会话删掉最后一轮问答的功能。
- 这是除手动压缩外唯一会改写既有 `requests`/`messages` 的入口，只供宿主在会话空闲时调用；code-reviewer 与企业宿主不调用，行为不变。

### 2. Signatures

```ts
SubjectRuntime.removeLastTurn(sessionId: string, requestId: string): Promise<RequestRecord>; // 返回被移除的记录
export function checkpointWithin(history: readonly AgentMessage[], checkpoint?: ContextCheckpoint): ContextCheckpoint | undefined;
```

### 3. Contracts

- 在 `withAccess` 串行区内校验并提交：只对原生 `model` 授权；`this.active`（运行中或压缩中）与 `queued` 请求、未结束的子代理都拒绝；最后一条请求必须是传入的 `requestId` 且为 `succeeded`。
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
| 目标不是最后一条请求、不是 `succeeded`、或会话为空 | `RuntimeError("invalid-input", "只能重新回答最后一轮成功的回答")` |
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
  - 非最后一轮与失败轮拒绝，运行中与排队时拒绝，`createExecution` 拒绝；
  - 检查点覆盖这一轮时删除，只覆盖前文时保留；
  - 本轮子代理置为已送达，更早轮次的未送达结果不变。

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

