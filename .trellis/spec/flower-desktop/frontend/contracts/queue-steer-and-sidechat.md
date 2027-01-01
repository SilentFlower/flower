# 本机排队插话与侧边追问会话

## Scenario: 本机排队消息与插话

### 1. Scope / Trigger

- 触发：改动 `session-queue.mjs`、Main 的 `submit` / `retry-request` / `cancel` / 队列处理器、`onEvent` 中的 `queue.receive`，或渲染层 `agentUI.queueBar`、发送键状态、`ui/drafts.js`。
- Desktop 不再依赖运行时的 `queued` 记录：同一会话同一时刻最多一条活动请求，其余消息在 Main 排队。

### 2. Signatures

```js
// workbench.json 会话项（可缺省）
{ queue?: [{ id, input, attachments?, createdAt }], queuePaused?: true }
// preload → Main（均校验当前选中会话）
submit(session, input, …, { plan?, agent?, later? }) // → 运行时请求记录 | { queued: itemId }；later 为排到下一轮
editQueueItem(session, item, input, keepAttachmentIds) / removeQueueItem(session, item)
reorderQueue(session, ids) / resumeQueue(session) / holdQueueItem(session, item | null)
steerQueueItem(session, item)       // 不进入 serializeTaskChange，附件读取可能较慢
sendQueueItemNow(session, item)     // 「停止并发送」：取消当前运行，终态到达时先发这一条
// state().queue（仅当前会话）
{ items: [{ id, input, attachments, steering, sending? }], paused, steerable }
```

### 3. Contracts

- 分流：会话空闲、队列空且未暂停才直接提交；否则入队（最多 20 条），附件随消息离开草稿，失败放回草稿。暂停中再次发送即恢复，新消息排队尾。
- 运行中发送默认直接插话：Main 判断（没有 `later`、不是设目标的第一轮、没带技能、计划与点名），渲染层的 `steersNow()` 只用来写发送键说法，两边条件要一致。`accept` 先落盘入队再 `deliver`，不等它排入（附件读得慢时不挡别的操作），失败静默留在队列里照常发。Ctrl/⌘ + 回车传 `later: true` 照旧排队。
- 受理途中点了停止：受理要先存附件，那时队列里还没有这一条，停止管不到它。`submit` 一开始取 `queue.stops(id)`，`accept` 时次数变了就按暂停入队，不发出也不插话。
- 随包扩展派的活与补记也走这条队，补记项不显示、不计数、暂停时照写，见 [会话接口](./extension-sessions.md)。
- 发送键三态（`agentUI.sendState`，主会话与群聊共用）：输入为空且有可停止的运行时为 `data-state="stop"`（主会话的条件同回复上的「取消任务」：排队或运行中、不是在等回答的那一轮，上下文压缩不算；群聊为进行中），点击即取消；有字时能直接插话为 `send`（输入框下方 `#steer-hint` 写明两种发法），否则会话忙或队列非空（含取消后暂停）为 `queue`，再否则 `send`。回车只发送、插话与入队，输入为空时什么也不做，永远不会停止运行。
- 输入框草稿（`ui/drafts.js`）：`localStorage["flower.desktop.drafts.v1"]` 按身份存文字——首页 `home`、正式会话与未发送的新会话 `session:<id>`（新会话条目带 `fresh`，转为正式会话时 `adopt` 去掉）、群聊 `group:<id>`；启动时把上次留下的 `fresh` 条目与 `home` 合成一条（取最近写的），首页与本次新开的新会话都显示它，直到用户在其中一处编辑或发出，之后别处没动过的副本去掉。输入 400ms 防抖写入，切换与关窗时立即写入；单条 20000 字、最多 200 条，写满时删最旧的重试一次，仍失败只留内存。提交时先把文字记在本会话名下（受理前退出不丢），发送成功后改为与该会话输入框现在的文字一致（已清空即删除，发送期间又打的字留着）；会话删除或新会话丢弃时清掉它的草稿。附件仍由 Main 保存，技能与点名子代理不进草稿。
- 消息交出去之后（已提交、插话已送达）移出队列时写盘失败也不放回，否则这一轮结束后会再发一遍。
- 派发：运行时 `terminal` 事件在 Main 删除活动请求后交给 `queue.receive`，经 `serializeTaskChange` 派发队首。队首发送失败时保留并暂停，发 `{ kind: "notice", tone: "error" }`。
- 暂停：`cancel` 处理器先同步置 `queuePaused`（保证随后的终态不派发）；工作进程退出 `pauseAll`；启动加载时有队列一律暂停。
- 编辑暂缓：行内编辑前 `holdQueueItem(item)`，队首正在编辑时不派发；保存（`edit` 内解除）、放弃（`hold(null)`）、切换会话（`selectWorkspaceSession`）或页面 `dom-ready` 时解除并补派发。
- 插话：`steerQueueItem` 把消息 ID 作为 `steerId` 交给运行时，送达前保留在队列并标 `steering`（只在内存）；`steered` 事件到达时移出队列，Main 给事件附上 `input` / `attachments` 再转发渲染层。运行结束仍未送达的移到队首并马上作为下一轮发出（用户点了停止的照旧暂停）：直接插话是用户的缺省动作，没赶上不能让它停在队列里等人点。插话里的网址与直接提交的一样记入 `knownLinks`。
- 插话的显示：回复仍是一个容器，插话是正文组里的一整行 `message-steer`，气泡与提问同样式；它之后的步骤、思考、子代理与伙伴卡片、正文跟在下面（`agent.js` 的 `stretches` 与 `work`）。步骤按 `startedAt >= steers[].at` 分，思考按 `thoughts[].steers`（其前已送达几条）分，实时与历史都要带这两个字段，否则结束后重读历史时会换位置。子代理与伙伴卡片按派出它的那次调用归段，后台子代理之后的进展仍在原来那张上。
- 还没送达的插话：显示在那一轮末尾（`record.waitingSteers`，`message-steer` 加 `steer-waiting`，带「停止并发送」），排队栏不再列一遍；那一轮还没读出来时没有地方挂，照旧列在排队栏。重排时把没列出的 ID 补回，否则对不上当前队列。
  - 直接插话会连推两次状态：先入队，再改成 `steering`，条数不变。界面要按 `queueKey`（ID 加插话状态）判断重绘，只比条数气泡画不出来。
  - 送达前附件归这条排队消息：气泡按排队消息 ID 打开附件（`attachmentPreview` 先查队列），送达后归那一轮。已打开的预览手里还是排队编号，按 `steers[].steerId` 或 `sentAs` 找到所在的一轮。
- 不把回复拆成多个容器：插件编排、分享勾选、右键菜单、选区工具条都认这一个容器。给回复加框的皮肤按 `message-steer` 画断口，`data-status` 的 `above`/`below`/`last` 说明哪一边没有内容。
- 插话马上送达：运行时只在当前这一步的工具都结束后注入，所以插话排入执行体后 `urge(runId)` 让正在等的命令转到后台先交回（见「工作区编辑与命令工具」）。必须等 `steer` 兑现才让：附件还在读时就让，模型会先走一步。连发的几条等齐再让，最多等 `gather` 毫秒；共享核心设 `steeringMode: "all"` 一起送达。等子代理、MCP、浏览器时不能提前交回，界面给「停止并发送」。
- 停止并发送：意图 `{ runId, item }` 只在内存、只用一次，必须与终态的 `runId` 相同才生效。终态时把那条放到队首（取消前恰好送达的已移出队列，而取消的运行不进上下文，用留下的副本重发）、不暂停、派发；写盘失败则留在队首、暂停并提示。普通停止、取消失败、工作进程退出都清掉意图。
- 附件回收：`discardUnused` 的保留集合包含草稿、全部排队消息与历史请求的 `attachments` 及 `steers[].attachments`。
- worker 对 `RuntimeError` 原样返回说明（如「当前运行已结束，无法插话」），其余异常仍返回固定提示。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 排队消息 ID 不是 UUID | 「无效的排队消息。」 |
| 消息已发送或已删除 | 「这条排队消息已发送或已删除。」 |
| 编辑或删除正在插话的消息 | 「这条消息正在插话，送达后会从队列移除。」 |
| 重排的 ID 集合与当前队列不一致 | 「队列已变化，请重新排序。」 |
| 会话没有运行中的请求时插话 | 「当前没有运行中的任务，无法插话。」 |
| 第 21 条入队 | 「排队消息最多 20 条，请等待当前任务结束。」 |

### 5. Scenarios and Examples

- Normal：运行中回车 → `{ queued }`，气泡先挂在回复末尾，这一步结束后送达并接着回答；Ctrl + 回车发两条 → 排在输入框上方，终态后依次发送。
- Base：取消当前运行 → 队列暂停，终态不派发；`resumeQueue` 后发送队首。
- Incorrect use：在渲染层记录编辑状态而不告知 Main，当前任务恰好结束时修改前的原文被发出，保存时报「已发送或已删除」。
- Correct handling：进入编辑前先 `holdQueueItem`，成功后才显示编辑框；连续点击先占位，只发一次暂缓请求。

### 6. Tests Required

- `testing/session-queue.test.mjs`：直接提交与入队、按序派发、暂停与恢复、发送失败暂停、行内编辑保留位置与附件、重排校验、20 条上限、直接插话先落盘再送达、受理途中点停止、插话送达移出与未送达的接着发出、让命令交回的时机、停止并发送、写盘失败不重发、编辑暂缓与解除、`pauseAll`。
- `testing/queue-side-chat.test.mjs`（真实 Main、preload、worker 与回环模型）：插话送达的 `textOffset`、取消后暂停与继续、编辑暂缓后按改后原文发送、重启后队列保留且暂停。
- `testing/steer-jobs-desktop.test.mjs`（真实 Main 与 worker）：命令运行中连插两条同时送达、停止并发送。`testing/live-progress-desktop.test.mjs`：直接插话带附件、审核依据与搜索，运行刚结束时的插话不丢不重。
- `testing/composer.test.mjs`：发送键三态与空输入回车；`testing/drafts.test.mjs`：防抖与立即写入、重启读回、长度与条数上限、新会话条目启动时并入首页、写满回退。Windows：`testing/verify-ui-pass-windows.mjs`（停止、排队、回车不停止、草稿跨重启），`verify-group-chat-windows.mjs`（群聊停止键）。

---

## Scenario: 侧边追问会话

### 1. Scope / Trigger

- 触发：改动 Main 的 `open-side-chat` / `close-side-chat` / `side-chat-history` / `submit-side-chat` / `queue-to-side-chat` / `cancel-side-chat`、`dropSideChat`、worker 的只读授权，或 `ui/side-chat.js`。

### 2. Signatures

```js
// workbench.json：每个主会话最多一个，不在 sessions 中
sideChats: [{ id, parent, workspace, turns }]
// worker register 帧
{ type: "register", session, workspace, readOnly: true }
// state()
sideChats: [{ id, parent, turns, busy }]
```

### 3. Contracts

- 分叉：读取主会话记录文件，至少一条成功请求；以其 `workspaceId`（旧记录取首条请求的）、`messages`、`contextCheckpoint` 写出新会话文件，`requests` 与 `desktopMessages` 为空。主会话的 `messages` 只在成功时整体替换，文件中就是已完成的上下文。
- 只读：worker 对 `readOnly` 会话去掉 `write_report`，写入审批固定返回 `"read"`（`analyze_excel` 的 `createOutputs` 因此报只读），系统提示追加侧边追问说明。
- 只收文字、不排队：回答中提交被拒；`queue-to-side-chat` 取出排队消息作为文字发送，失败时放回队首并恢复取出前的暂停（取走最后一条时暂停随之清掉，不恢复的话用户停住的会自己发出去），附件不随行并在不再被引用时回收。
- 删除：替换、关闭、删除主会话或工作区都走 `dropSideChat`：移出列表、登记 `deletions`、取消其活动请求；仍在运行的登记 `retiredSideChats`，其终态写盘后再登记一次删除并清理，防止收尾提交重新写出文件。启动时父会话已不存在的侧边追问直接登记删除。
- 事件：侧边追问的终态不触发系统通知与未读标记；渲染层按 `state().sideChats` 的 ID 把事件交给侧边追问，`runtimeRevision` 变化时重读其历史。
- 入口：回复选区、队列项「更多」与右栏「侧边追问」标签。标签按是否有当前主会话显示（`sideAvailable(Boolean(parent))`），不看是否已建立；未建立时页头显示「发送第一条后，以主会话已完成的对话为参考开始」、隐藏新建与关闭，发送按钮按 `parent` 启用。页内发送时先 `openSideChat(parent)` 再 `submitSideChat`，新建失败（如首轮未完成）由 Toast 说明并把原文放回输入框；Main 侧契约不变。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 主会话尚无成功请求 | 「请先等待主会话完成一次回答。」 |
| 非当前选中会话 | 「会话已切换，请在当前会话操作。」 |
| 没有侧边追问 | 「侧边追问已关闭。」 |
| 侧边追问回答中再次提交 | 「侧边追问正在回答，请稍候或先停止。」 |
| 写出会话文件后保存 workbench.json 失败 | 删除新文件并回滚列表 |

### 5. Scenarios and Examples

- Normal：主会话运行中打开 → 只带入已完成的轮次；侧边追问回答，主会话继续运行，主会话历史不变。
- Base：重启后侧边追问仍在，首次读取历史时以只读权限重新登记。
- Incorrect use：把侧边追问放进 `workbench.sessions`，会出现在侧栏、搜索与中断横幅中，并被当作普通会话通知。
- Correct handling：单独保存在 `sideChats`，所有入口经 `sideChatOf(parent)` 定位。
- Incorrect use：标签靠 `hidden` 隐藏，但 `.panel-tabs .button { display: flex }` 盖过了它，未建立时标签仍可点，进入后发送按钮因 `!chat` 永远停用（第二档试用中出现）。
- Correct handling：为 `.panel-tabs .button[hidden]` 补 `display: none`；页内未建立时首条消息即新建。

### 6. Tests Required

- `testing/queue-side-chat.test.mjs`：首轮完成前打开被拒；分叉文件含主会话消息；侧边请求的系统提示含侧边说明且工具不含 `write_report`；关闭删除文件；删除主会话连带删除。
- Windows `verify-ux-tier2-windows.mjs`「侧边追问标签直接发送」：关闭后标签仍**可见**（用 `isVisible`，不能只查 `hidden` 属性），页内发送后建立并得到回答。

---
