# Desktop 子代理接入 · 技术设计

## 1. 边界

| 层 | 改动 | 不改 |
|---|---|---|
| `packages/agent-runtime` | 无。按 `subagents.md` 契约接入 0.3.0 | 运行时代码、版本 |
| worker（`workbench/worker.mjs`） | 父会话声明子代理策略；子会话授权按父会话解析；角色工具与提示；子代理查询与控制命令；历史行带入结果标签 | 模型网关、请求历史格式 |
| Host（`workbench/main.mjs`、`background-tasks.mjs`） | 子会话事件归属、忙碌判定、写入审批路由、提醒、IPC、删除与修订约束、后台任务行 | 会话列表、草稿、队列、自动化调度 |
| 界面（`ui/`、`renderer.js`、`preload.cjs`、`index.html`） | 子代理卡片、右栏子代理记录、回复头带入标签、审批区来源说明、后台任务行 | 现有工具步骤、导出、搜索 |

## 2. worker

### 2.1 策略声明

- `register` 帧新增可选字段 `subagents: "full" | "inline"`，worker 存入 `subagentScopes`。Host 对普通会话传 `"full"`，自动化会话（`automation: true`）传 `"inline"`，侧边追问不传。字段缺省时不声明策略，行为与现状一致。
- 父会话授权（`scope.parent` 缺省）追加：

```js
subagents: {
	roles: [
		{ name: "scout", description: "只读调研：查找并读取工作区文件与对话附件，整理事实与来源，不生成文件" },
		{ name: "reviewer", description: "只读核对：对照资料核实数据与结论，列出差异、问题和依据，不生成文件" },
		{ name: "worker", description: "执行：按任务完成分析，需要时生成分析表或核对报告，写入经用户的写入方式审批" },
	],
	modes: scope === "full" ? ["foreground", "async", "background"] : ["foreground", "async"],
	fork: true,
}
```

- 不声明 `models` 与 `limits`：运行时只允许沿用父模型，上限取默认值。

### 2.2 子会话授权

- `owner = scope.parent?.sessionId ?? scope.sessionId`。工作区、只读标记、附件解析与 `resolveStoredSource` 都按 `owner` 取；子会话附件查找沿用「本轮引用 → 父会话已成功请求的附件」顺序，使模型从父对话或 fork 快照拿到的 `attachment:` 编号可读。
- 角色未知时返回 `undefined`（运行时按无权限结束该子会话）。
- 工具：`workspaceTools` 的写入回调对 scout、reviewer 固定返回 `"read"`，并过滤 `write_report`；worker 角色使用 `approveWrite`。三种角色都不加 `ask_user_question`，保留已启用的本地扩展。
- 提示：`composePrompt(false, notes)` 去掉提问说明，追加子代理通用说明与角色说明：

```text
你是主会话派出的子代理，只完成下面交给你的任务。你无法向用户提问；遇到缺失或不确定的信息，在结果中写明，由主会话决定。结果要自成一体：结论、依据（文件、页码、表名、行号）和未完成项。
```

- 模型与 `streamFn` 与父会话相同；子会话不做技能资料注入（`withSelectedSkill` 只对父请求的所选技能生效，子会话 `running` 中没有技能）。
- 推理旁路：`reasoning` 继续按会话发帧，Host 只转发登记会话的帧（`main.mjs` 的 `onReasoning`），子会话推理不展示。
- 存储：`request-history.mjs` 的 `store.save` 原本要求请求数增加时必有桌面提交的原话，子会话的请求由运行时直接追加，快照带 `parent` 时跳过这项关联，否则子代理一派发就会因存储错误失败。

### 2.3 写入与本轮变更

- `approveWrite` 帧增加 `subagent: { parent, childId, role }`（来自 `scope.parent`），`session`、`requestId`、`runId` 仍为子会话自身的值，供 Host 校验当前运行。
- `recordTurnChanges` 的归属：子会话的回执记入 `owner` 会话、父请求 ID。父请求 ID 在回执写入时经 `runtime.listSubagents(owner)` 按 `childId` 取 `SubagentRecord.requestId`：模型发起的续跑由运行时更新为发起续跑的请求，界面发起的续跑没有父请求，仍计入原来那一轮。找不到记录时不记账（与无运行时一致）。

### 2.4 新命令

| 命令 | 参数 | 行为 |
|---|---|---|
| `subagents` | `session` | `listSubagents(session)`，映射为界面行：`childId, runId, toolCallId, role, title, task(≤240), mode, status, requestId, delivered, createdAt, endedAt, result(≤240), failure` |
| `subagent-history` | `session, child` | `getSubagent(session, child)`，复用父会话 `history` 的行映射（抽出 `historyRows(session, snapshot)`），附件名登记到 `owner` |
| `subagent-control` | `session, control` | 校验 `action ∈ {stop, steer, resume}`、`childId` 为子会话 ID 格式、`steerId` 为 UUID、`message` 非空且 ≤ 16000 字，再调用 `controlSubagent`；`RuntimeError` 文案原样返回 |

### 2.5 历史行的带入标签

- `history` 的每个成功请求增加 `subagentResults: string[]`：取该请求 `userMessageIndex` 之前、上一成功请求消息之后的 `flowerSubagentResult` 消息，按行首 `## … childId=<id> 批次=` 提取 ID，只保留出现在 `snapshot.subagents` 中的子代理（防止结果正文中的同形文字被误计）。
- 依赖运行时送达消息格式（`subagents.ts:279-314`），以测试固定；格式变化时标签缺省，不影响对话。

## 3. Host

### 3.1 子会话归属

- `onEvent` 中带 `parent` 的事件：
  - 登记 `activeRequests`（`{ session: childId, parent, runId, running }`），使退出确认、更新忙碌、模型设置锁定自动覆盖子代理。
  - 不参与草稿首发、侧边追问回收、自动化完成、`noticeTerminal`（这些分支本就按登记会话判断，保持不变，并在代码中显式跳过以免误判）。
  - 终态与 `cancelling` 时按请求 ID 收回审批（沿用 `dismissApprovals`）。
  - 终态且父会话没有自己的活动请求、状态不是 `cancelled` 时，对父会话调用 `attention.terminal` 并 `remind`：「子代理已完成」或「子代理未完成：<原因首句>」（事件不带标题，通知只写结果，卡片与右栏给出名称）。
  - 继续转发给界面（`send({ kind: "event" })`），并 `announce()` 刷新后台任务。
- `subagentsBusy(id)`：`activeRequests` 中存在 `parent === id` 的项。用于：修订预览与执行、更改写入权限、移除工作区、`workspaceHasRunning`（撤销）、写入方式区的忙碌提示与侧栏状态点。`sessionBusy` 不变，因此父会话发新消息、排队与压缩不受后台子代理影响。拒绝文案：「请先停止或等待此会话的子代理结束。」，移除工作区为「请先停止或等待此工作区中的子代理结束。」。删除单个会话不因子代理拒绝，按 §3.4 先停止再删除。
- 侧栏状态点：父会话有运行中的子代理时显示运行中（`attention.indicator` 的 busy 参数取 `sessionBusy(id) || subagentsBusy(id)`）。

### 3.2 写入审批

- `authorizeWrite` 先用 `subagent.parent` 找到登记会话作为 owner（`findSession`），并核对子会话活动请求的 `parent === owner.id` 和 `isCurrentRun(frame)`（子会话自身的运行），其余校验不变；写入方式取 owner 的 `writeMode`。父子归属直接记在 `activeRequests` 的 `parent` 字段，不另设映射。
- 审批提示存入 `approvals` 时 `session` 记为 owner ID（界面按当前会话展示、侧栏「待批准」），另带 `child`（子会话 ID，供 `isCurrentRun` 核对）与 `subagent: { childId, role }`。界面的「取消任务」对子代理改为「停止子代理」。后台任务行据 `child` 显示「待批准」。

### 3.3 IPC（preload 暴露同名方法）

| 通道 | 校验 | 转发 |
|---|---|---|
| `subagents(sessionId)` | `findSession` | worker `subagents` |
| `subagent-history(sessionId, childId)` | `findSession`、ID 格式 | worker `subagent-history` |
| `subagent-control(sessionId, control)` | `findSession`、`requireWritableWorkbench` | worker `subagent-control` |

### 3.4 删除、修订与后台任务

- 删除父会话：有运行中子代理时先调用 `subagent-control` 的全部停止（运行时最多等待 30 秒写回终态，Host 调用超时 40 秒），再读取父快照的子代理 ID 一并加入 `workbench.deletions`，由 `cleanDeleted` 删除子会话快照文件。停止失败不阻止删除。
- 迟到的终态：停止等待结束后仍有活动子请求的父会话，在删除保存成功后登记到 `retiredSubagents`（父会话 ID → 子会话 ID），保存失败回滚时不登记；登记时已结束的立即回收。这些子代理全部进入终态后，先经父会话串行区调用一次 `subagents`，等运行时的收尾提交写盘，再登记父、子会话 ID 的删除并清理；工作进程退出时直接清理。做法与侧边追问的 `retiredSideChats` 相同，防止已删除的会话记录被重新写出。
- 修订：`revisionPlan` 与执行前检查 `subagentsBusy`；派生快照已不含 `subagents`（`session-revision.mjs:117-131`），无需改动。
- 后台任务：`indexedSession` 已读取父快照，`summarizeBackground` 增加 `subagents` 中 `mode === "background"` 的行（`kind: "subagent"`，`id: childId`，角色、标题或任务摘要、状态、时间）。`mergeBackground` 对子代理行按 `activeRequests` 的 `parent` 判断是否仍在运行，运行时状态为 `queued/running` 但无活动请求的显示中断；审批中的显示待批准。

## 4. 界面

- `ui/subagents.js` + `ui/subagents.css`：
  - `subagentCards(records, actions)`：按 `toolCallId` 分组，挂在回复中包含该 `toolCallId` 的请求的工具步骤之后。行：角色中文名（调研 / 核对 / 执行）、标题或任务摘要、后台标签、状态、运行中的当前步骤目标（来自子会话的 `tool_started` 事件）、结束后的结果摘要与失败原因。操作：运行中「插话」「停止」，已结束「续跑」（行内输入框，Enter 提交，Esc 取消），整行「查看」打开右栏。状态为已完成、未完成或超时且 `delivered === false` 的后台行显示「结果将在下次发消息时交给 Flower」；已停止、已中断的不显示。
  - 父会话无记录（派生会话、旧会话）时，卡片只显示工具步骤目标的静态摘要，不显示操作。
- 右栏子代理记录：与终端、浏览器、Git、后台任务同级的面板模式 `subagent`，页头为角色、标题、方式、状态，正文为任务原文与复用 `thread` 只读渲染的步骤、回复、交付文件，底部为同样的控制。打开中的子代理收到事件时节流刷新 `subagent-history`。
- 事件路由：`renderer.js` 的 `receive` 对带 `parent` 的事件不更新父会话请求状态，只在 `parent.sessionId` 为当前会话时节流刷新卡片（`subagents`），并更新右栏打开中的记录。父会话 `subagent` 工具的 `tool_result` 同样触发刷新。
- 回复头：`subagentResults` 非空时显示「已带入 N 个子代理结果」按钮，展开列出角色与标题，点击某项打开右栏记录。
- 审批区：提示带 `subagent` 时标题前加「执行子代理 · <标题>」。
- 后台任务面板：`kind === "subagent"` 的行显示角色标签，点击切到父会话并打开右栏记录。
- 状态与按钮沿用现有 token、焦点样式、减弱动效与 660 像素窄窗规则。

## 5. 兼容与回滚

- 所有新增帧字段与历史行字段都是可选的；旧会话没有 `subagents`，卡片、标签、后台行都不出现。未登记 `subagents` 的会话不出现 `subagent` 工具，事件序列不变。
- 回滚：撤回本任务提交即可。已生成的子会话快照文件留在 sessions 目录，旧版本不读取，不影响启动；父会话中已有的 `subagent` 工具调用与送达消息仍是合法历史。

## 6. 风险与取舍

- 带入标签解析运行时送达消息文本，属于跨包格式耦合；以 Desktop 测试固定格式，失配时只丢失标签。替代方案是给运行时记录增加送达请求 ID，需要运行时发版，本任务不采用。
- 后台子代理运行时父会话不能修订、改权限、撤销，模型设置也被锁定；这是为了保证子代理所用的工作区权限、模型与变更账本一致。界面在被拒时给出原因。
- 同一父会话最多 4 个子代理并发调用同一个模型服务，可能触发服务商限流；失败按子代理失败显示，可续跑。
