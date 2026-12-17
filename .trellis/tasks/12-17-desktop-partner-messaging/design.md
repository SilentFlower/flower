# Design — 伙伴之间当场委派

## 方案选择

把「交给伙伴」做成发起会话里的一个工具（`ask_partner`），由 Main 编排一条不进侧栏的隐藏会话（往来记录，下称 thread）跑对方那一轮，等终态取回最终回复作为工具结果。沿用群聊 lane 的做法：thread 是一条普通的顶层会话，worker 按 register 帧的 `partner` 自动给身份、模型、笔记、专属技能与资料；工具调用经 `findOwner` 取伙伴当前权限档。

否决的做法：把伙伴当作子代理角色派出。子代理固定不带身份、笔记、技能与资料，权限与「本会话允许」取父会话，`subagent` 工具还开放后台、fork、批量与续跑，要逐项绕开；伙伴与角色在工具说明和界面里也会混在一起（spec 已约定常驻的「人」放在伙伴里）。

## 数据与持久化

- `workbench.json` 的会话条目新增可选 `delegates: [{ partner: UUID, session: UUID, toolAllows?: rule[] }]`，每位伙伴最多一条；删掉的伙伴的项保留，读盘不截断。读盘按 `storedDelegates` 重建：编号不合规、伙伴或会话重复的项丢掉，`toolAllows` 走 `storedAllows`。没有往来的会话不写这个键。
- thread 的运行时记录与普通会话相同，存 `sessions/<thread>.json`；它的桌面原话 `desktopMessages[requestId]` 多 `delegated: { toolCallId, by }`（发起方的工具调用编号与发起者名字）。
- 删除：`forgetSessions` 对被删会话的 `delegates` 按 `retireLanes` 同样处理（忙的先 `cancelSession` 并进 `retiredSideChats`，终态后清理；其余直接进 `deletions`，连同 thread 派出的子代理记录）。删伙伴不删 thread。

## 流程

```
发起会话（worker） ask_partner.execute(toolCallId, {partner, task}, signal)
  → hostCall("delegate", {session, requestId, runId, toolCallId, partner, task}, signal)
Main delegateCall(frame, signal)
  → 核对：isCurrentRun；发起会话在 workbench.sessions 且不是自动化；按名字找伙伴、不是自己；本轮次数 < 5
  → threadFor(owner, partner)：取或建 delegates 项，新建时 persist
  → runtime.call("register", delegateRegistration(thread, owner, partner, frame.requestId))
  → runtime.call("submit", { session: thread, input: task, delegated: { toolCallId, by } }) → { requestId }
  → 等 thread 这个请求的终态（delegations），signal 取消时 cancelDelegation 只停对方这一请求（提交往返期间已取消的，拿到请求 ID 后立即停）
  → succeeded：finalReply 截断到 16000 字返回 { name, reply }；其余抛「「名字」没有完成：原因」/「「名字」的处理已停止。」/「…已中断。」
worker 工具结果 → 发起方继续
```

- 终态与提交回帧的先后：`submit` 回帧前就可能收到这条请求的 `terminal`（例如授权失败）。Main 在 thread 的 `terminal` 时若还没有对应的等待者，先记进 `settledDelegations`（按请求 ID，取走即删），`delegateCall` 拿到 `requestId` 后先查它。
- 次数：`delegationCounts`（发起请求 ID → 已交出次数），提交前占位，提交失败退回；发起请求的 `terminal` 时删除。
- 并行：同一轮交给不同伙伴各自一条 thread，同时运行；交给同一位伙伴的第二次由运行时在该 thread 上排队。
- 工作进程退出：所有等待者按中断收尾（工具报「「名字」的处理已中断。」），计数与暂存清空（worker 已不在，回帧无人接收）。

## Main（`main.mjs`、`runtime-host.mjs`、`preload.cjs`）

- `delegateFrame(owner)`：发起会话 register 帧的 `delegates` 名单 `[{ name, intro, writeMode }]`，按伙伴目录顺序、去掉自己；`partners.unavailable()`、自动化会话或名单为空时不带这个键。`getSessionRuntime` 与首发的 register 都带上。
- `delegateRegistration(thread, owner, partner, requestId)`：`{ session: thread, workspace: withFolders(owner.workspace), subagents: "inline", ...partnerFrame({ partner: partner.id }), delegated: { by, session: owner.id, requestId } }`，`by` 为发起会话的伙伴名字，没有时为「Flower」。
- `delegateOwner(id)`：在 `workbench.sessions[].delegates` 里找 thread，伙伴还在时返回 `{ id, workspace: 发起会话的工作区, writeMode: 伙伴当前的档, partner, name, via: 发起会话 ID, toolAllows（读写 delegates 项上的字段） }`。`findOwner` 先查 lane 再查它，`memoryCall` 的 owner 查找同样认它（只能写伙伴笔记，与 lane 相同）。
- 事件：`onEvent` 对 thread 事件（`delegateOf(session)` 命中）只登记活动请求、收回审批，并以 `{ ...event, delegate: { session: 发起会话, partner } }` 转给渲染层；终态交给 `settleDelegation`。thread 不在 `workbench.sessions` 里，`touchSession`、`noticeTerminal`、摘要、自动化分支本来就跳过。`onReasoning` 对 thread 带上 `delegate` 转发，右栏据此显示思考；`onRetry` 不转发。
- 审批：`authorizeTool` 的 prompt 对 thread 加 `via` 与 `member: { name, writeMode }`；`state()` 的 `shownIn` 改为 `group ?? via ?? session`，`decide-approval` 的选中核对同样；`remind` 把 thread 换成发起会话。`cancel` IPC 对 thread 只停这次处理（`cancelRun`），不暂停发起会话的队列。
- 忙碌：`workspaceBusy` 计入 thread（`delegateEntries()`），退出确认、更新忙碌按 `activeRequests` 已覆盖。
- 删除伙伴：`remove-partner` 对交给它、还没做完的往来逐个 `cancelDelegation`（等待者带 `removed`），等待者收到「「名字」已删除，没有完成。」。
- IPC：
  - `delegation-history(sessionId, toolCallId)`：发起会话须为当前选中项；在它的 `delegates` 里逐条按 `threadFrames` 里最近一次登记的帧再登记（没有时只登记工作区与身份，运行中不改发起请求的归属）并读 `history`，找到 `delegated.toolCallId` 命中的那条 thread，返回 `{ session: thread, partner?: 徽章（伙伴已删除时没有，界面用卡片上的名字）, rows, requestId }`；找不到报「这次往来的记录不在当前会话里。」。
  - `stop-delegation(sessionId, toolCallId)`：按进行中的等待者找到 thread 请求并停止；已结束时返回 false。
  - preload：`delegationHistory(session, toolCallId)`、`stopDelegation(session, toolCallId)`。
- `runtime-host.mjs`：新增 `case "delegate"` → `hostRequest(frame, "delegate-result", delegateCall)`，`createRuntimeHost` 多一个 `delegateCall` 参数。

## worker（`worker.mjs`、新模块 `partner-delegation.mjs`、`request-history.mjs`）

- `partner-delegation.mjs`：
  - `delegationLimits = { perTurn: 5, task: 16000, reply: 16000 }`、`delegateToolName = "ask_partner"`。
  - `createDelegationTool(roster, call)`：参数 `{ partner: enum 名字, task: 1–16000 字 }`；说明列出名单（名字、简介、权限档中文名）、写明「对方看不到当前对话，task 写清背景、要求与交付物；同一位伙伴在本对话里记得之前交给它的事；每轮最多 5 次；对方做完才返回」。`execute(toolCallId, args, signal)` 经 `call` 发 hostCall，返回 `「名字」的回复：\n<reply>`。
  - `delegatedPrompt(by)`：【委派】段，写明这条对话的消息是「by」在与用户的对话中交给你的、最后一条回复会原样交回、不要再交给别的伙伴、不能向用户提问。
  - `delegatesFrom(frame)` / `delegatedFrom(frame)`：核对 register 帧的两个字段，不合规时按没有处理。
- `sessionProfiles` 多存 `delegates`（发起方名单）与 `delegated`（thread 的发起者）。
- `authorize`：
  - 工具：`!scope.parent && !side && !planGrant && !profile?.group && !profile?.delegated && scopeName === "full" && profile?.delegates?.length` 时挂 `ask_partner`；thread（`profile.delegated`）不给 `ask_user_question` 与浏览器。
  - 提示：`composePrompt` 在身份段之后加 `delegatedPrompt`；thread 的「不提问」说明替换掉主会话的提问说明。没有 `delegated` 时提示与之前逐字相同。
  - 账本与用量：thread 的 `ledgerRequest` 与 `streamFn` 的 `owned` 改为 `delegated.session` 与 `delegated.requestId`，变更卡与用量记在发起方这一轮（与子代理相同）；Main 的 `recordUsage` 不把 thread 本身的调用记成子代理调用。
- `submit`：带 `delegated` 时把 `{ toolCallId, by }` 存进桌面原话；`spokenInput` 对它返回 `undefined`（偏好写入被拒，伙伴笔记不受影响）。`display` 带出 `delegated`，供右栏按工具调用编号定位。
- `stepWithNote` 对 `ask_partner` 出错的结果也取首行作 `note`（卡片写原因）。
- 回帧白名单加 `delegate-result`。

## 渲染层

- `tool-display.mjs`：`ask_partner` 的目标为「名字：交代的事首行」（首行最多 60 字）；`ui/agent.js` 的 `toolActions` 加 `ask_partner`（导航预览、摘要等仍用它）。
- 新模块 `ui/partner-delegation.js`（`window.flowerDelegations`）：
  - `card(actions)`：回复里的往来卡片列表，紧随工具步骤；按 `record.steps` 中 `toolName === "ask_partner"` 的步骤逐张更新：标题为步骤目标（「名字：交代的事首行」），头像按目标开头最长匹配的伙伴名字在 `state.partners` 里找（改名、删除后找不到时用首字）、状态与耗时（与工具步骤同一口径：`endedAt` 前为处理中，之后按 `isError` 为已回复或未完成，未完成附步骤 `note` 里的原因；发起这一轮已取消或中断而步骤没结束时为已停止或已中断）；处理中有停止，「查看过程」随时可点。
  - `view(host, root, actions)`：右栏「伙伴往来」：头部头像、名字与往来次数，逐轮显示「<by>交给<名字>」+ 交代的事、工具步骤、思考与回复（复用 `agentUI.toolSteps`、`agentUI.thinking`、`flowerMarkdown.view`），定位到 `requestId` 那一轮；`receive(event, apply)` 原位归并 `delegate` 事件，新一轮与终态重新读取。
- `ui/agent.js` 的回复视图：`actions.delegations` 存在时挂卡片，`ask_partner` 步骤不进 `toolSteps`，有未结束的这类步骤时标题传「等待「名字」回复」（步骤列表只在有其他步骤或思考时显示，与子代理相同）。
- `ui/workspace-panel.js`：新增模式 `delegate`（标题「伙伴往来」，标签归在「后台任务」下，与子代理记录相同），`openDelegation(session, toolCallId)`；切换会话时回到文件。
- `renderer.js`：`receive` 遇到 `event.delegate` 交给 `workspacePanel.receiveDelegate`，不建时间线；`receiveReasoning` 同理；审批卡取消对 `via` 调 `ui.cancel(thread, …)`。

## 兼容与回退

- 旧版读 `workbench.json` 时丢掉 `delegates`，thread 文件留在 `sessions/` 不再引用；发起会话里的 `ask_partner` 步骤按未知工具显示「已调用工具」。旧版不会提交 `delegate` hostCall。
- 没有可交伙伴时 register 帧没有 `delegates`，worker 不挂工具、不改提示，提示词与工具定义逐字不变；thread 之外的会话没有 `delegated`。
- 代码回退：去掉 `ask_partner` 挂载即不再产生新往来；已有 `delegates` 与 thread 文件无害。

## 测试

- `testing/partner-delegation.test.mjs`（单元）：名单与说明文字、参数校验、`delegatedPrompt`、帧字段核对。
- `testing/partner-delegation-desktop.test.mjs`（真实 Main、worker 与两个回环模型）：对应 PRD 各条验收——工具挂载与不挂载的会话、请求发往伙伴模型与提示段、回复交回与截断、变更卡与撤销、用量归属、审批归属与「本会话允许」「取消任务」、同一对话连续与跨对话隔离、5 次上限与错误名字、笔记可写偏好被拒、删伙伴停止、删会话清理、重启中断；没有伙伴时与群聊成员、自动化、子代理、侧边追问的工具清单与提示逐字不变。
- 回跑：`subagents`、`group-chat-desktop`、`partners-desktop`、`partner-automation-desktop`、`request-history`、`tool-display`、`permission`/审批相关测试。
- Windows：`verify-partners-windows.mjs` 新增委派段（卡片、审批卡在发起对话、查看过程、停止）；回跑 `verify-subagents`、`verify-group-chat`。
