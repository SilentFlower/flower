# 子代理

## Scenario: 宿主开启或接入子代理

### 1. Scope / Trigger

- 触发：宿主要让模型派出子代理，或改动 `src/subagents.ts`、`SessionScope.parent`、`SessionGrant.subagents`、子代理相关的快照与事件字段。
- 子代理是同一运行时里的子会话，复用 `SessionRunner` 的排队、授权、提交、取消、插话与重启恢复。子会话的模型、`streamFn`、工具、提示词全部来自宿主 `authorize(childScope)`，运行时不内置业务角色、不读宿主凭据。

### 2. Signatures

```ts
SessionGrant += { subagents?: SubagentPolicy };          // { roles, modes?, fork?, models?, limits? }
SessionScope += { parent?: SubagentLink };               // { sessionId, runId, toolCallId, childId, role, model? }
RuntimeExecutionContext += { tools?: readonly AgentTool[] };
RuntimeExecution += { followUp?(message: AgentMessage): Promise<void> };
RuntimeEvent += { parent?: SubagentLink };
SessionSnapshot += { subagents?: SubagentRecord[]; parent?: SubagentLink };
SubjectRuntime += {
	listSubagents(sessionId): Promise<SubagentRecord[]>;
	getSubagent(sessionId, childId): Promise<SessionSnapshot>;
	controlSubagent(sessionId, control: SubagentControl): Promise<SubagentRecord[]>; // stop / steer / follow_up / resume
};
export const SUBAGENT_TOOL_NAME = "subagent";
```

### 3. Contracts

- 开启：只有父会话授权声明了 `subagents` 且至少一个角色名称与说明非空时才提供工具；子会话的授权即使声明也被忽略，固定一层。`modes` 缺省为前台与请求内异步，`fork` 缺省关闭，`models` 缺省只能沿用父模型。
- 上限（`resolveLimits`）：单次 8 个、同一父会话同时 4 个、单个结果 16000 字符、合计 32000 字符、fork 快照 32000 字符、单批超时 1800 秒。宿主只能调低；超时可在 60–86400 秒内设默认。
- 子会话授权：运行时在 `getGrant` 中要求子会话工作区与父会话一致、显式指定的模型与授权模型 ID 一致，不符按无权限处理。宿主按 `scope.parent.role` 收窄工具，按 `scope.parent.model` 选择模型。
- 结果送达：前台在工具结果中返回；请求内异步在父执行体空闲后经 `followUp` 送入并续一轮，只要父会话最后一轮不是出错或取消（含输出达到上限）就继续收回；后台与其他未送达的终态结果在父会话下次请求开始时以 `flowerSubagentResult` 消息放在输入之前，该请求成功提交后才标记 `delivered`。模型用 `get`/`wait` 读到的终态结果也标记已送达。不主动唤醒空闲的父会话。
- 生命周期：父请求结束（含取消、失败）时停止本请求的前台与请求内异步子代理；后台子代理只在显式停止或超时时停止。宿主删除父会话前调用 `controlSubagent(sessionId, { action: "stop" })`，该调用等待子会话写回终态（最多 30 秒）后返回；会话没有子代理时直接返回空数组，宿主可对任意会话无条件调用。超过 30 秒仍未结束的子代理（如不响应取消的工具）之后进入终态时仍会写出子快照并更新父快照，宿主须在其终态后再清理一次（Desktop `retiredSubagents`）。
- 宿主存储：`SessionStore.save` 会以子会话 ID 收到带 `parent` 的快照，其请求由运行时在派发或续跑时追加，不经宿主的提交入口；按提交入口关联原话的存储须对这类快照跳过关联（Desktop `request-history.mjs`）。
- 持久化：子会话快照经同一 `SessionStore` 按子会话 ID 独立保存；父快照只在派发、子会话状态变化与送达时提交且不发事件。重启后未结束的子代理记录与子会话请求都标为 `interrupted`；续跑非成功结束的子代理时，运行时把原任务连同续跑说明一起送入，因为失败与中断的请求不保存消息。
- 事件：子会话事件经发起者的观察者送达并带 `parent`。不新增事件种类，父会话事件序列不变。接入宿主必须按 `sessionId` 或 `parent` 区分，不能把子会话的 `terminal` 当成父请求结束。
- 宿主执行器：运行时把工具放在 `context.tools`，宿主需注册；未实现 `followUp` 时 `async` 方式在调用时被拒绝。

### 4. Validation & Error Matrix

| 条件 | 行为 |
|---|---|
| 未知角色、超出 `maxTasks`、方式未开放、fork 未允许 | 工具返回错误，不创建子会话（参数结构先由 pi 校验） |
| 指定模型不在 `models` 且不同于父模型 | 整批拒绝，返回“不允许为子代理指定模型” |
| 子会话授权工作区或模型不符 | 子会话请求按无权限结束，记录为 `failed` |
| 对已结束的子代理 `follow_up`，或对运行中的子代理 `resume` | `invalid-input`，提示改用另一动作 |
| 父会话没有子代理时调用不带目标的 stop | 返回空数组 |
| 父会话没有子代理时调用其它控制动作、带目标的 stop 或 `getSubagent` | `not-found` |

### 5. Good / Base / Bad Cases

- Good：企业 sidecar 每个子会话用独立的模型窗口与纠错状态，`modes` 只开前台与异步，子会话沿用同一 `runId` 的工具回调与资金准入。
- Base：宿主只声明角色，模型前台派发并在同一请求内拿到结果。
- Bad：宿主的观察者把任意 `terminal` 当作本次请求结束；或在子会话授权里返回父会话的全部写工具，绕过角色收窄。

### 6. Tests Required

- `test/subagents.test.ts`：前台并行与并发上限、越界拒绝、请求内异步续一轮、后台跨请求送达与 `userMessageIndex`、宿主端口插话/追加/停止/续跑、模型控制动作、取消父请求与全部停止、重启中断与续跑不重放、按角色授权、fork 快照上限、选模型三种情况、宿主执行器 `context.tools`。
- `test/dual-host.test.ts` 的事件序列保持不变。

### 7. Wrong vs Correct

#### Wrong

```ts
// 子会话事件当成父请求结束
runtime.bindSubject(subject, (event) => { if (event.type === "terminal") finish(event); });
```

#### Correct

```ts
runtime.bindSubject(subject, (event) => {
	if (event.type === "terminal" && event.sessionId === sessionId && !event.parent) finish(event);
});
```
