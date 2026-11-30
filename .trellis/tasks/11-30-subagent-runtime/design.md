# 运行时子代理设计

## 1. 边界

- 子代理就是同一运行时里的另一个会话（子会话），走现有 `SessionRunner` 的排队、授权、提交、取消、插话和重启恢复。运行时只新增四样东西：父子关系、面向模型的 `subagent` 工具、结果回送、面向宿主的子会话端口。
- 宿主仍掌管一切能力：子会话的模型、`streamFn`、工具、系统提示词由宿主在 `authorize(childScope)` 中按角色返回。运行时不内置业务角色，不读宿主凭据。
- 只有一层：子会话的授权即使声明了子代理策略也被忽略，子会话看不到 `subagent` 工具。
- 不改 pi-agent-core，不引入新依赖。

## 2. 宿主契约（`src/types.ts`）

```ts
/** 子会话与父会话的关联，由运行时生成并持久化；派发后不再变化。 */
export interface SubagentLink {
	readonly sessionId: string;      // 父会话
	readonly runId: string;          // 本批派发的标识（一次调用一个）
	readonly toolCallId: string;     // 派发它的那次 subagent 工具调用
	readonly childId: string;        // 本批内子任务标识，等于子会话 ID
	readonly role: string;           // 宿主声明的角色名
	readonly model?: string;         // 显式指定的模型 ID；缺省沿用父会话模型
}
export type SubagentMode = "foreground" | "async" | "background";

/** 宿主声明的角色。提示词与工具在 authorize(childScope) 中按 role 装配。 */
export interface SubagentRole { readonly name: string; readonly description: string }

/** 父会话授权上开启子代理。缺省即不开启，行为与 0.2.0 相同。 */
export interface SubagentPolicy {
	readonly roles: readonly SubagentRole[];
	readonly modes?: readonly SubagentMode[];      // 缺省 ["foreground", "async"]
	readonly fork?: boolean;                        // 缺省 false
	readonly models?: readonly string[];            // 允许显式指定的模型 ID；缺省只允许沿用父模型
	readonly limits?: Partial<SubagentLimits>;      // 只能调低默认值；timeout 可在 60–86400 秒内设默认
}

SessionScope += { readonly parent?: SubagentLink };   // 仅子会话有
SessionGrant 公共部分 += { readonly subagents?: SubagentPolicy };
RuntimeExecutionContext += { readonly tools?: readonly AgentTool[] };   // SDK 宿主需自行注册
RuntimeExecution += { followUp?(message: AgentMessage): Promise<void> }; // 请求内异步收回结果用
RuntimeEvent 公共头 += { parent?: SubagentLink };    // 子会话发出的事件带上关联
SessionSnapshot += { subagents?: SubagentRecord[]; parent?: SubagentLink };
```

- `SubagentRecord`：`{ link, title?, task, mode, status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted" | "timed_out", requestId, delivered, createdAt, endedAt?, result?, failure? }`，存于父会话快照。`mode` 与 `requestId`（发起当前一轮的父请求）随续跑更新；`result` 为子会话最后一条助手消息正文，按单条上限截断。
- 子会话 ID 由运行时生成（`randomUUID()`），宿主存储按 `scope.sessionId` 存取即可，`scope.parent` 让宿主可把子会话放到单独位置。
- 子会话授权的工作区必须与父会话一致，否则按 `denied` 拒绝；指定了 `model` 时，原生模式核对 `grant.model.id` 与请求一致。

### 默认上限（`SubagentLimits`）

| 项 | 默认 | 说明 |
|---|---|---|
| `maxTasks` | 8 | 单次派发的子任务数 |
| `maxConcurrent` | 4 | 同一父会话同时运行的子会话数，超出的排队 |
| `maxResultChars` | 16000 | 单个结果返回给模型的字符数 |
| `maxTotalResultChars` | 32000 | 一次返回或一次回送的合计字符数 |
| `timeoutSeconds` | 1800 | 单批整体超时，模型可在 60–86400 内指定 |
| `forkChars` | 32000 | fork 快照字符数 |

## 3. 面向模型的 `subagent` 工具（`src/subagents.ts`）

- 父会话授权带 `subagents` 时，原生模式由运行时把工具追加到 `grant.tools`；SDK 模式经 `context.tools` 交给宿主注册。工具说明由宿主角色清单生成，保持简短；`action: "capabilities"` 返回角色、可用模式、可选模型、fork 是否允许与上限。宿主执行器是否实现 `followUp` 在创建工具后才知道，`async` 在调用时校验。
- 参数：`action`（`run` 缺省 / `capabilities` / `list` / `get` / `wait` / `stop` / `steer` / `follow_up` / `resume`）；`run` 用 `{agent, task, title?, model?}` 或 `tasks: [...]`，外加 `mode`、`context: "fresh" | "fork"`、`timeoutSeconds`；控制类用 `taskId`（批次）、`childId`、`message`、`waitSeconds`。`waitSeconds` 是工具参数，缺省 30 秒、最多 60 秒，不属于宿主上限。
- 校验失败（未知角色、模式未开放、fork 未允许、模型不在允许列表、超过上限、子会话层级）作为工具错误返回原因，不创建子会话。

## 4. 执行流程

### 4.1 派发（三种模式共用）

1. 在父会话的串行区内写入 `SubagentRecord`（`queued`），提交父快照，不发事件。
2. 为每个子任务构造 `scope.parent` 并取得子会话 runner；fork 时先生成快照（4.4）。
3. 经父会话级的并发闸门（`maxConcurrent`）向子会话 `submit(task)`。观察者是绑定主体时的 `onEvent`，运行时在转发前补上 `parent` 关联；同时登记内部等待者，用于收集终态。
4. 子会话终态时，在父会话串行区更新记录状态与截断结果并提交父快照。

### 4.2 前台

工具调用等本批全部子会话终态，按 `maxResultChars` / `maxTotalResultChars` 拼接结果作为工具结果返回，超出处注明可用 `get` 查看。工具的 `AbortSignal` 触发（父请求取消或失败）时取消本批未结束的子会话，记录为 `cancelled`。

### 4.3 请求内异步与后台

- `async`：工具立即返回批次与子任务标识。`SessionRunner.run` 在 `waitForIdle()` 之后检查本请求发起的、尚未投递的 `async` 批次：等待其终态（受父请求取消信号与批次超时约束），以一条 `flowerSubagentResult` 自定义消息调用 `execution.followUp()`，再次 `waitForIdle()`，循环直至没有待收的批次。原生执行用 `agent.prompt(message)` 实现 `followUp`；SDK 宿主未实现 `followUp` 时不开放 `async`。父请求取消或失败时取消这些批次。
- `background`：工具立即返回。父请求结束不影响子会话。子会话结束后记录为待投递；父会话下一次请求开始时，运行时把全部已结束、未投递的后台结果合成一条 `flowerSubagentResult` 消息放在本次输入之前（受合计上限约束），该请求成功提交后才标记已投递，失败则下次重投。不主动唤醒空闲的父会话。
- 模型可用 `list` / `get` / `wait` 主动查看；完整读取某批终态结果后，该批不再自动回送。

### 4.4 fork 快照

在派发时读取父会话当前执行体的 `getMessages()`（含本请求已产生的内容），按父会话的压缩检查点投影为模型可见历史（`context-window.ts` 的 `transcriptRecords`），去掉系统消息与思考内容，图片以占位文字代替。在 `forkChars` 内优先保留最新一条用户消息（过长时保留首尾），其次是压缩摘要，再从最近往前补充消息与工具结果，保持时间顺序。快照渲染为文本，标明只读后放在子任务原文之前作为子会话的第一条输入，避免拆散工具调用与结果的配对；子任务原文单独保留，不因快照预算被截断。

### 4.5 控制

| 动作 | 实现 |
|---|---|
| `stop` | 子会话当前请求 `cancelRunning`，排队请求 `cancelQueued`；已结束则幂等返回。宿主调用时等待子会话写回终态，最多 30 秒 |
| `steer` | 子会话当前运行 `steer` |
| `follow_up` | 向运行中的子会话 `submit`，按现有队列在当前请求后执行，记录以最后一轮为准 |
| `resume` | 向已结束的子会话 `submit`，保留原上下文；按本次 `mode` 回送结果。上一轮未成功时（失败与中断的请求不保存消息）把原任务连同续跑说明一起送入 |
| `list` / `get` / `wait` | 读父会话记录与子会话快照；`wait` 最多等 `waitSeconds`，超时不停止子会话 |

宿主端口提供同一组操作（第 5 节），两条入口共用实现。

## 5. 宿主端口（`SubjectRuntime` 新增）

```ts
listSubagents(sessionId: string): Promise<SubagentRecord[]>;
getSubagent(sessionId: string, childId: string): Promise<SessionSnapshot>;
controlSubagent(sessionId: string, control: SubagentControl): Promise<SubagentRecord[]>;
// SubagentControl = { runId?, childId? } & ({ action: "stop" } | { action: "steer", steerId, message }
//   | { action: "follow_up", message } | { action: "resume", message, mode? })
```

`controlSubagent` 与模型的控制动作共用同一实现；不指定批次与子任务的 `stop` 作用于全部子代理，供宿主删除父会话前调用。宿主发起的续跑缺省为后台方式，结果在父会话下次请求时带入。子会话只能经父会话访问：运行时先以父会话身份授权并读取记录，再用记录中的关联构造子会话 scope。直接用子会话 ID 调用旧端口时 scope 没有 `parent`，交由宿主授权（通常拒绝）。

## 6. 持久化、重启与兼容

- 子会话快照经同一 `SessionStore` 独立保存，流式输出只写子会话自己的快照，不放大父会话写入（符合 `event-persistence.md` 的整份提交约束）。父快照只在派发、子代理状态变化（排队、运行、终态、续跑）与送达时提交，不随子会话流式输出写入，不发事件。
- 重启：子会话沿用现有恢复，未完成请求标为 `interrupted` 并保留工具回执；父会话恢复时把未结束的记录标为 `interrupted`。可经 `resume` 续跑，不自动重放。
- `modelMessages` 把 `flowerSubagentResult` 投影为用户消息（同 `flowerToolReceipt`），并在 `CustomAgentMessages` 中声明。
- `RuntimeError` 移到 `src/errors.ts`，供 `src/subagents.ts` 使用，`index.ts` 原样导出。
- 不新增事件种类；新增字段均可选。未声明 `subagents` 的宿主看不到工具，快照与事件序列与 0.2.0 相同，双宿主事件序列测试不变。

## 7. 取舍

- 用 `mode` 枚举而非 Cindy 的 `async` + `notify` 两个布尔值，三种模式各自语义清楚。
- 宿主只能调低上限，避免一个宿主配置放大资源消耗；企业 v25 需要的 3 组并发在默认内。
- 请求内异步统一在父执行体空闲后收回，而非在运行中插入，少一条并发路径，代价是可能多一次模型调用。
- 子会话只经父会话访问，宿主不必理解子会话 ID 的来源，代价是端口多一层父会话授权。

## 8. 回滚

运行时以新的次版本发布（0.3.0）。宿主未声明 `subagents` 时零行为变化；出现问题时宿主去掉声明即可关闭，或回退到 0.2.0（快照新增字段为可选，旧版读取会忽略）。
