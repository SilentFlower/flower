# 上下文压缩（手动与自动策略）

> 从 `event-persistence.md` 拆出，覆盖手动压缩（`compact`）与宿主自动压缩策略及失败说明钩子。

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

- 触发线：`limit = budgets(model).input` 是硬上限。`auto` 且比例合法时 `trigger = min(limit, floor(window × threshold))`，否则 `trigger = limit`。`size <= trigger` 原样发送；超出时压缩，目标 `floor(min(limit, trigger × 0.92))`，压缩后仍按 `limit` 校验。大输出模型的输入预算常低于设置的比例（窗口 80% 的设置实际约 72% 就触发），所以 `getContextUsage` 另给 `compactAt`（实际触发线，关闭自动压缩时没有），界面标触发位置只用它，不照抄设置值。
- 阈值触发（`size <= limit`）而 `chooseCut` 找不到切点（小窗口、系统提示占比大）时照常发送，不因设置让本来放得下的请求失败。
- `auto === false`：`size <= limit` 原样发送；超出 `limit`，或服务报告上下文超长，都以 `ContextWindowError(CONTEXT_FULL_MESSAGE)` 失败，不发摘要请求、不强制压缩。失败说明经 `projection.failure()` 写入 `record.failure.message`。
- Desktop 网关的请求上限也算「服务报告超长」：一次请求超过 500 条消息或文本超过 1,500,000 字符时 `gateway.mjs` 抛 `code: "context-limit"`，`runtime-host` 回 `overflow`，工作进程以 `exceeds the context window` 结束。工具调用多的长会话因此可能在 token 远未到阈值时就压缩（关闭自动压缩时为「上下文已满」）；上下文圆环只按 token 计，不反映条数。长会话验收要算消息数（每轮 1 条提问 + 1 条回复，每次工具调用再加 2 条）。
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

- `packages/agent-runtime/test/context-window.test.ts`：阈值 0.5 比缺省更早发出摘要请求，0.95 与 `{ auto: true, threshold: 0.9 }` 与缺省同轮；阈值触发但找不到切点时只调用一次模型、不发摘要；`auto: false` 时超出预算的那一轮不调用模型且失败说明为 `CONTEXT_FULL_MESSAGE`，服务报告超长时只调用一次；`describeFailure` 返回值、抛错、空串、缺省、超长截断与上下文错误优先；`compactAt` 随比例与预算取小、关闭时没有。
- `apps/desktop/testing/reliability-desktop.test.mjs`：关闭后失败事件与历史行带 `contextFull: true`、无摘要请求；开启 50% 后重试先压缩再成功；设置经初始化帧与运行中设置帧两条路径下发。
