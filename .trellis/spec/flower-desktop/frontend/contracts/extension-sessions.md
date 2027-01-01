# 受信扩展的会话接口：补记、派活与代用户裁决

## Scenario: 随包扩展经 api.sessions 把通话里的一问一答写进会话、往指定会话派活、代用户裁决卡片

### 1. Scope / Trigger

- 触发：改动 `extension-sessions.mjs`，`main.mjs` 的 `sessionAccess`、`sendSpoken`、`appendTurn`、`claimFirst`、`decideApproval`、`approvePlan`、`cancelSpoken`、`pendingCard`，`session-queue.mjs` 的 `record`/`waitingMessages`，`request-history.mjs` 的 `append`/`spokenInput`，worker 的 `append` 帧，或界面的「语音」标记与通话分隔线。
- 为什么要 code-spec：扩展代用户说话时不在当前会话，也不经输入框；任一入口按「用户亲手做的」处理，就会把模型整理的网址当成用户给的放行、清掉用户还没发出的附件，或误停用户自己发的一轮。

### 2. Signatures

- 接口与参数以 [插件手册](../../../../../apps/desktop/plugin-kit/README.md) 的「会话」一节为准；`extensionSessions(host, alive)` 只核对参数，做事的函数由 Main 的 `sessionAccess` 给。
- 来源标记 `spoken: { call, said }` 随排队项、`submit` 帧、桌面原话与历史行一路带；重试、继续中断、重新回答都要带上，编辑重发不带（那是键盘写的）。
- 排队项多一个 `reply: { text, startedAt, endedAt }` 即补记项；worker 帧 `{ type: "append", session, input, text, startedAt, endedAt, spoken, first? }` → 运行时 `appendTurn`（见 [轮次回退与补记](../../../agent-runtime/backend/turn-and-session-lifecycle.md)）。
- Main → 页面 `{ kind: "history-changed", session }`：补记没有运行事件，页面据此重读历史。

### 3. Contracts

- **说明不算用户原话**：`knownLinks.said`、`spokenInput`（写记忆的依据）、`spokenWords`（AI 审核的依据）、`finishedTurns` 的 `said`（自动归纳偏好与引文核对的依据）对带 `spoken` 的一轮都只取 `said`；再加「用户原话」的用处时先看这几处，与群聊的 `group.spoken` 同样处理。插话一律按用户亲口说的算，所以派的活不能插话（界面给「停止并发送」）；转到侧边追问时带着标记走。
- **补记与派活同一条队**：空闲且没有等着的就直接写，否则按说话先后排。补记项不跑模型，所以队列暂停时照样派发、遇到要跑模型的才停；写完没有终态，`dispatch` 自己接着派下一条。写的时候别的一轮抢先开始了，不算失败，等它结束再写。排队的一条被移走后也要补派一次：后面可能是补记，界面上看不到，没有别的会带出它。
- 补记项不显示在排队栏、不占 20 条、不算没做完的事：凡是「还有没有等着的消息」给用户看或影响退出确认的，用 `waitingMessages`；要核对先后与能否移除轮次的，仍用 `storedQueue`。
- 启动时只有补记项的会话不置暂停，`queue.catchUp(id)` 在后台扫描与打开会话（读历史）时补上；工作进程崩溃后不主动补（免得反复拉起）。
- 补记会排到被中断的那一轮后面，所以「最后做到哪一轮」（中断识别、「继续」取哪一轮）都跳过补记（`recordedTurn`：带 `spoken`、成功、没有 `runId`）。不要改成先扣着补记不写：它在界面上看不到，扣在队首会把后面的消息、归档、移动都卡住。
- 排过队的补记把排队编号存进桌面原话（`item`），重来时 worker 先按它核对（`recorded`）：写完还没回话工作进程就退出时，不会记两遍。
- 补记的第一轮不调模型，也不调标题模型：先用那句话作标题并置 `titlePending`，第一次派活或发消息时再起名。
- **首发只有一个**：键盘发送、派活与补记共用 `firstSends`。占位在进串行区之前，进去后重新看还是不是草稿，已转正的走排队。扩展占位带 `keep`：`promoteDraft` 不清 `attachments`，留给用户自己那条；页面这时发来的 `firstOnly` 不当成连点。
- **裁决同一段代码**：`decideApproval`、`questions.answer`、`approvePlan` 点卡片与扩展共用，只多一个来源参数。来源为扩展时不要求停在那个会话，其余照旧（运行是否还在、当前权限重判、企业强制确认只能本次）。审计 `by: "voice"`。扩展在主进程里直接调，不经页面那道登录检查，所以 `sessionAccess.check()` 对每个方法都先看关卡：身份到期后迟到的「可以」不能放行。不给 `session`/`always`：口头听错的代价不能留到以后。
- **停止只停那一件**：`cancelSpoken` 不暂停队列；排队编号在「已入队」事件里与请求编号对上（`dispatching` → `sentFrom`），不能等提交返回，那时「已开始」可能已经发出去。
- 不是页面提交的一轮，事件里没有原话：页面收到不认识的 `queued` 时重读历史补上，正在提交或已在读时不重复读。
- 通话时长不另存：同一 `call` 从第一轮开始算到最后一轮，补记的算到说完，派的活只算到开始（常在挂断后才做完）；有没有 `runId` 区分两者。只派了活的不写时长（后一件的开始时刻里有等前一件的时间），只写「语音通话」。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 会话、请求、卡片编号不是 UUID，文字为空或超长，起止时刻倒置 | 抛错，不改任何东西 |
| 目标开关开着时派活 | 「「目标」开着，请先关掉再交给它做。」；补记不受影响 |
| 补记写不进去（磁盘等） | 留在队首并暂停，提示「通话内容没能记进会话：…」 |
| 卡片已处理、已作废或编号不对 | `decide`、`answer` 返回 `false` |
| 登录关卡关着 | 每个方法都抛「请先登录」 |
| 停的不是这个会话的一轮，或已经结束 | `cancel` 返回 `false` |

### 5. Tests

- `testing/extension-sessions-desktop.test.mjs`（真实 Main、worker 与随包扩展）：空会话先补记、草稿附件不丢、忙时先后、首发竞争、停止、暂停时补记、重启补写、重启补写后仍能继续被中断的那一轮、写过的不重写、口头裁决与审计、切只读后拒绝、说明里的网址要问、计划与目标。
- `testing/session-queue.test.mjs`、`testing/request-history.test.mjs`、`testing/auto-review.test.mjs`、`testing/memory-summary.test.mjs`（归纳只认说过的话）、`testing/extension-host.test.mjs`（登录关卡）、`testing/thinking-steps.test.mjs`（标记与时长）；运行时见 `context-window.test.ts`「补记一轮问答」。
