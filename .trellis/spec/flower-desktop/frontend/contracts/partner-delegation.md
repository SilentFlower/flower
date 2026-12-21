# 伙伴之间当场委派

## Scenario: 伙伴之间当场委派：交给伙伴工具、往来记录、往来卡片与审批归属

### 1. Scope / Trigger

- 触发：改动 `partner-delegation.mjs`，worker 的 `partnerProfile` 的 `delegates`/`delegated`、`authorize` 里 `ask_partner` 的挂载与往来记录的提示、工具、账本与用量归属、`submit` 的 `delegated`、`spokenTexts`、`stepWithNote`，`request-history.mjs` 的 `delegated`，Main 的 `delegateFrame`/`delegateRegistration`/`delegateOf`/`delegateOwner`/`delegateCall`/`cancelDelegation`/`settleDelegation`、会话的 `delegates`、`findOwner`、`memoryCall`、事件与推理的 `delegate` 转发、审批 `via`、`forgetSessions`、`remove-partner`、`delegation-history`/`stop-delegation`，`runtime-host.mjs` 的 `delegate`，或渲染层 `ui/partner-delegation.js`、`agent.js` 的 `actions.delegations`、`workspace-panel.js` 的 `delegate` 模式。
- 跨 worker、Main、渲染层，新增一类不进侧栏却会用工具的会话（往来记录）与 `workbench.json` 字段，属于 code-spec 深度。决定见 `.trellis/tasks/archive/2026-12/12-17-desktop-partner-capabilities/prd.md`（D1）与 `.trellis/tasks/archive/2026-12/12-17-desktop-partner-messaging/`。

### 2. Signatures

```js
// partner-delegation.mjs（worker 与 Main 共用）
delegateToolName = "ask_partner"
delegationLimits = { perTurn: 5, task: 16000, reply: 16000 }
delegatedPrompt(by) → "【委派】这条对话里的消息是「by」在与用户的对话中交给你的事…"
delegatesFrom(value) → [{ name /* ≤20 */, intro /* ≤80 */, writeMode }]   // 最多 30，重名取第一个
delegatedFrom(value) → { by, session: UUID, requestId: UUID } | undefined
checkedDelegation(args, roster) → { partner, task }
delegationReply(text) → string   // 超 16000 截断并注明完整内容在往来记录里
createDelegationTool(roster, call) → [{ name: "ask_partner", label: "交给伙伴", parameters: { partner: enum(名单), task: 1–16000 } }]
// Main → worker
register 帧（发起对话）+= { delegates?: [{ name, intro, writeMode }] }   // 自动化、伙伴资料读不出、名单为空时没有
register 帧（往来记录）= { session: thread, workspace: withFolders(发起工作区), subagents: "inline", ...partnerFrame({ partner }), delegated: { by, session, requestId } }
submit 帧（往来记录）= { session: thread, input: task, delegated: { toolCallId } }
// worker → Main（hostCall，回帧 delegate-result）
{ kind: "delegate", id, session, requestId, runId, toolCallId, partner /* 名字 */, task } → { name, reply }
// workbench.json 会话
delegates?: [{ partner: UUID, session: UUID /* 往来记录 */, toolAllows?: rule[], activeAt?: number /* 往来最近的活动：请求被接受与终态时由 touchSession 更新，供 scheduleTidies；非有限正数读盘丢掉 */ }]   // 每位伙伴一项；删掉的伙伴的项保留，读盘不截断
// 往来记录的桌面原话与历史行
desktopMessages[requestId].delegated = { by, toolCallId }   // history 行带 delegated
// 事件与推理（Main → 渲染层）
event += { delegate: { session: 发起会话, partner } }   // 往来记录的事件
// 审批 prompt（往来记录）
{ session: thread, via: 发起会话, member: { name, writeMode }, ... }
// preload
delegationHistory(session, toolCallId) → { session: thread, partner?: badge, rows, requestId }
stopDelegation(session, toolCallId) → boolean
// 渲染层
window.flowerDelegations = { card(actions), view(host, root, actions), waiting(steps, partners), split(target, partners) }
describeToolCall("ask_partner", { partner, task }) → "名字：交代的事首行（≤60）"
```

### 3. Contracts

- 挂载：worker 只给满足全部条件的会话：顶层（非子代理）、非侧边追问、非计划消息、非群聊成员、非往来记录、`subagents` 为 `full`（自动化是 inline）、register 帧带非空名单。Main 的 `delegateFrame` 去掉对话所属的伙伴。没有名单时提示词与工具定义与之前逐字相同。
- 往来记录：每条对话 × 每位伙伴一条隐藏会话，第一次交出时建并 `record()`；不进 `workbench.sessions`、侧栏、搜索与记忆范围。登记用伙伴身份与模型（`partnerFrame`），工作区取发起对话的（含附加目录），只开前台与异步子代理。同一条往来连续，同一位伙伴的并行调用由运行时在这条会话上排队。
- 往来记录的 worker 授权：`composePrompt` 不给浏览器与提问说明，在身份段后加 `delegatedPrompt(by)`；不给 `ask_user_question`、`browser`、`ask_partner`；专属技能、参考资料、伙伴笔记与 `memory` 照常。写入账本与用量记在 `delegated.session` 的 `delegated.requestId`（发起方这一轮，含往来记录派出的子代理），变更卡与撤销在发起对话里；Main 的 `recordUsage` 判定子代理调用时排除往来记录本身（`!delegateOf(sessionId)`），这一轮的「子代理 N 次」只数真正的子代理。`spokenInput` 对带 `delegated` 的请求返回空，`spokenTexts` 先于自动化判断写「这一轮不是用户亲自发的消息。」：偏好不能写，伙伴笔记照写；Main 的 `memoryCall` 对 `owner.via` 同样拒绝偏好写入。
- `delegateCall`：核对 `isCurrentRun`、发起会话在 `workbench.sessions` 且不是自动化、`task`、伙伴资料可读、按名字在去掉自己的名单里找到伙伴、本轮次数（`delegationCounts` 按发起请求先占后提交，没交出去退回，发起请求终态时删除）。`register` 前把帧记进 `threadFrames`（读历史时照原样再登记，运行中不改归属）。提交后等这个请求的终态：提交回帧前已到的终态暂存在 `settledDelegations`（最多 20 条）。成功时读快照 `finalReply`（没有正文写「（没有回复正文。）」）经 `delegationReply` 交回；`cancelled`、`interrupted`、失败与伙伴已删除分别抛「「名字」的处理已停止。」「…已中断。」「「名字」没有完成：原因」「「名字」已删除，没有完成。」。发起方取消（hostCall 中止）时 `cancelDelegation` 只停这个请求（`.catch` 吞掉工作进程已关闭）；提交往返期间已经取消的，拿到请求 ID 后立即停（监听不会再触发），排队事件还没到时按等待者记下的往来记录撤出队列；工作进程退出时等待者按中断收尾并清空三张表。
- 归属：`findOwner` 依次查 lane、往来记录（`delegateOwner`：发起对话的工作区、伙伴当前的 `writeMode`、`via`、`toolAllows` 读写往来那一项），再查会话；伙伴已删除时取不到，工具调用按无归属拒绝。`workspaceBusy`、`workspaceHasRunning` 计入往来记录。
- 事件：`onEvent` 对往来记录登记活动请求、收回审批，转发时带 `delegate`，终态交给 `settleDelegation`；`touchSession`、`noticeTerminal`、摘要与自动化分支本来就跳过不在会话列表里的会话。`onReasoning` 带 `delegate` 转发，`onRetry` 不转发。
- 审批与提醒：prompt 带 `via` 与 `member`；`state()` 的 `shownIn` 为 `group ?? via ?? session`，会话行「待批准」按 `via ?? session`；`decide-approval` 按同一口径核对选中项，「本会话允许」写往来那一项的 `toolAllows`（发起对话自己的不变）；提醒正文以「「名字」需要你批准…」开头，点开回到发起对话；`cancel` IPC 对往来记录只 `cancelDelegation`，不暂停发起对话的队列。
- 生命周期：`forgetSessions` 连同被删会话的往来记录一起登记删除（忙的先 `cancelSession` 并进 `retiredSideChats`，终态后清理），往来记录派出的子代理记录一并删除；删伙伴时停下交给它、还没做完的往来（等待者带 `removed`），往来记录保留可查看；重启后运行时在读入往来记录时把未结束的请求标为 `interrupted`。
- 渲染层：回复视图 `actions.delegations` 存在时挂 `flowerDelegations.card`，`ask_partner` 步骤不进 `toolSteps`，有未结束的这类步骤时步骤标题为「等待「名字」回复」（步骤列表只在有其他步骤或思考时显示）。卡片行：头像（按 `state.partners` 名字最长前缀匹配，找不到用首字）、名字、交代的事、状态（`endedAt` 前「正在处理 · 耗时」；之后「已回复」或步骤 `note` 里的原因；这一轮已取消或中断而步骤没结束为「已停止」「已中断」），处理中有停止（`stopDelegation`），「查看过程」打开右栏模式 `delegate`（标题「伙伴往来」，页签停在「后台任务」，换会话回到文件）。右栏读 `delegationHistory`，逐轮显示「<by>交给<名字>」（英文名后加空格）、交代的事、步骤、思考与回复，第一次打开定位到那一轮；`receive` 按 `delegate.session` 与往来记录会话认领事件原位追加，新一轮与终态 200 ms 后重读。`receive(event)` 遇到 `event.delegate` 交给 `workspacePanel.receiveDelegate`，不建时间线；推理同理。
- 兼容：旧版读 `workbench.json` 丢掉 `delegates`，往来记录文件留在 `sessions/` 不再引用；发起对话里的 `ask_partner` 步骤按未知工具显示。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 发起请求已结束 / 发起会话是自动化或不在会话列表 | 「当前运行已结束。」/「只有对话里可以交给伙伴。」 |
| `task` 为空或超 16000 | 「交代的事不能为空，最多 16000 字符。」（worker 与 Main 各校验一次） |
| 名字不在去掉自己的名单里（拼错、已删除、交给自己） | 「没有可以交给的伙伴「X」。可以交给：A、B。」（参数枚举先由 pi 校验） |
| 伙伴资料读不出 | 伙伴目录的原因原文 |
| 本轮已交出 5 次 | 「这一轮已经交给伙伴 5 次，剩下的请自己完成，或请用户决定。」，不计次 |
| 对方被停止 / 中断 / 失败 / 伙伴已删除 | 工具错误「「名字」的处理已停止。」/「…已中断。」/「「名字」没有完成：原因」/「「名字」已删除，没有完成。」，发起方接着回答 |
| 往来记录写偏好 | worker「未修改记忆：这一轮不是用户亲自发的消息。」；Main 兜底「只有主会话可以修改记忆。」 |
| `delegation-history` 的编号无效 / 非选中会话 / 找不到 | 「无效的往来。」/「会话已切换，请在当前会话操作。」/「这次往来的记录不在当前会话里。」 |
| `stop-delegation` 时这次已结束 | 返回 false |

### 5. Scenarios and Examples

- Normal：Flower 对话「让执行把 a.txt 改成 B」：Flower 调 `ask_partner`；执行这边请求发往它的模型，系统提示有【伙伴身份】与【委派】，工具有它的专属技能与 `knowledge`、没有 `ask_partner`/`ask_user_question`/`browser`；它记一条笔记、写偏好被拒、改完 a.txt；回复「「执行」的回复：\n已改好 a.txt。」交回，Flower 接着回答；这一轮的变更卡列出 a.txt；卡片「查看过程」打开右栏，定位到这一轮。
- Base：执行写工作区外时审批卡出现在 Flower 对话（`via`、`member`），「本会话允许」后同一往来再写不问，Flower 对话自己的 `toolAllows` 仍为空；同一对话第二次交给执行时上下文里有第一次，另一条对话里没有。
- Base：没有伙伴、或伙伴都删掉后，新对话的系统提示与工具定义和之前逐字相同；群聊成员、自动化运行、子代理没有 `ask_partner`；伙伴私聊的枚举不含自己。
- Incorrect use：`historyRows` 按字段白名单组装历史行，只在 `request-history.display` 里加 `delegated`，右栏按工具调用编号永远找不到这一轮（本任务首轮测试即如此）。
- Correct handling：`historyRows` 的解构与输出同时带上 `delegated`。
- Incorrect use：往来记录也是 inline 子代理范围，`spokenTexts` 先判断 inline，写偏好被拒的原因写成「自动化运行只能查看记忆。」。
- Correct handling：先按 `sessionProfiles.get(session)?.delegated` 判断，写「这一轮不是用户亲自发的消息。」。
- Incorrect use：`signal.addEventListener("abort", () => cancelDelegation(requestId))`，工作进程已关闭时 `host.call` 拒绝没人处理，重启时成为未捕获异常。
- Correct handling：`() => void cancelDelegation(requestId).catch(() => {})`，收尾交给 `onExit`。
- Incorrect use：只在 `submit` 返回后挂 `abort` 监听；用户在提交往返期间停止时信号已中止，监听不触发，对方在用户停止之后照常干活（Check-All FBK-001）。
- Correct handling：挂监听前先看 `signal.aborted`，已中止就直接 `cancelDelegation`。
- Incorrect use：`recordUsage` 以「调用会话 ≠ 归属会话」判定子代理，往来记录的调用都记成「子代理 N 次」（CHK-001）；`storedDelegates` 读盘截前 30 项而写入不设上限，重启后多出的往来读不到、删对话时也清理不到（FBK-002）。
- Correct handling：判定时排除 `delegateOf(sessionId)`；读盘不截断。

### 6. Tests Required

- `testing/partner-delegation.test.mjs`：`delegatesFrom` 的过滤、截断与去重；`delegatedFrom`；`delegatedPrompt`；`checkedDelegation` 的名单、空与超长；工具说明列出名单与档、枚举、交给 Main 的字段带 `toolCallId`、回复前缀、已取消不调用；`delegationReply` 截断；`ui/partner-delegation.js` 的 `split`（最长前缀、改名后取「：」之前、缺省「伙伴」）与 `waiting`。
- `testing/partner-delegation-desktop.test.mjs`（真实 Main、worker 与两个回环模型）：Flower 交给执行的提示、工具、笔记与偏好、文件、回复、步骤目标、变更卡、这一轮用量（调用数含执行的、`subagentCalls` 为 0）、`delegationHistory`、`delegate` 事件、`workbench.json` 的 `delegates`；审批 `via`/`member`、会话行 `approval`、「本会话允许」只记在往来、同一对话连续；审批卡「取消任务」只停对方、步骤 `note`；另一对话不连续；删对话后往来记录文件被清理。第二项：名字不在名单里、第 6 次被拒且对方只跑 5 次；伙伴私聊枚举不含自己；群聊成员、自动化运行、子代理没有工具；伙伴都删掉后提示与工具定义与没有伙伴时逐字相同。第三项：处理中删伙伴，发起方收到「已删除」、往来记录可读、`partner` 为空；用 `desktop.holdNextWorkerCall` 扣住往来记录的 `submit`，期间停止发起方再放行，对方这次为 `cancelled`；处理中重启，两边都为 `interrupted`；在 `workbench.json` 里把 31 项往来排在前面后重启，后面的往来仍能找到。第四项：伙伴没有自己的对话、只在往来里记了 2 条笔记，`delegates` 那一项保存了 `activeAt`，重启后整理（`tidiedAt` 出现）。
- `testing/tool-display.test.mjs`：`ask_partner` 的目标。回跑 `subagents`、`group-chat-desktop`、`partners-desktop`、`partner-automation-desktop`、`partner-group-journey-desktop`、`request-history`、`memory-tools`。
- Windows `verify-partners-windows.mjs` 的「七（四续）」：见 `windows-verification.md`；回跑 `verify-subagents`、`verify-group-chat`。
