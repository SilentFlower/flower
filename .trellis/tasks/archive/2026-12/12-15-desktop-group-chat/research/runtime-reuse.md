# Research: 群聊 lane（成员隐藏会话）可复用的运行时与界面链路

- **Query**: 按 A–I 九个问题只读调研 Main / worker / agent-runtime / 渲染层 / 规范，为「每位成员在每个群一条隐藏会话（lane），Main 轮流 submit、取最终回复贴回群」方案找复用点与必须改的入口
- **Scope**: internal（`apps/desktop/workbench/`、`packages/agent-runtime/src/`、`.trellis/spec/`）
- **Date**: 2026-12-16
- **代码基线**: 分支 `v2`，`8c35a756`；行号以此为准（main.mjs 6037 行、worker.mjs 1634 行、renderer.js 3864 行、ui/agent.js 2227 行）

下文路径均相对 `apps/desktop/workbench/`，另有说明的除外。

---

## Files Found

| File Path | Description |
|---|---|
| `main.mjs` | Main：会话/草稿/侧边追问存储、IPC 处理器、`onEvent`、审批、记忆、通知、gateway |
| `runtime-host.mjs` | Main 侧 worker 宿主：`call` 命令帧、`model`/`approval`/`question`/`memory`/`shell`… 帧分派 |
| `worker.mjs` | utilityProcess：`register`/`submit`/`history`…，`authorize` 装配工具与系统提示 |
| `request-history.mjs` | 桌面 SessionStore：`<sessions>/<id>.json` 读写、`desktopMessages` 原话、`spokenInput` |
| `session-queue.mjs` | Main 的本机排队与插话；`find` 只认 `workbench.sessions` |
| `goal-mode.mjs` | 目标驱动；`find` 认 drafts + sessions |
| `ask-user.mjs` | `createQuestionTool`（worker）与 `createQuestionBroker`（Main，按选中会话发布） |
| `attention.mjs` | 未读/状态点：`terminal`/`clear`/`indicator`，按任意 ID 记 |
| `memory-tools.mjs` | worker 记忆提示段、`memory` 工具、写入意图判定 |
| `memory-summary.mjs` | 会话摘要与伙伴笔记整理 |
| `first-session.mjs` | 首发意图标记 `.first-send/<id>.json` 与启动恢复 |
| `session-search.mjs` | `searchableTurns`（正文索引用 `record.text`） |
| `usage-ledger.mjs` | 用量，按会话存 `<sessions>/usage/<id>.json` |
| `ui/agent.js` | `agentUI.thread` / `toolSteps` / `message` / `sessionList` 等 |
| `ui/side-chat.js` | 侧边追问页：第二个 `agentUI.thread` 实例的先例 |
| `ui/ask-user.js` | 提问卡 `window.flowerQuestion` |
| `ui/partner-settings.js` | 侧栏「伙伴」分组、`flowerPartnerAvatar.node`、伙伴新对话页 |
| `renderer.js` | 主时间线、事件接收、审批卡、状态刷新 |
| `index.html` | `#timeline`、`#write-approval`、`#ask-user`、`#side-chat-*`、`#sidebar-partner-*` |
| `packages/agent-runtime/src/index.ts` | `createAgentRuntime`、`SessionRunner`（submit/commit/run/recordProgress） |
| `packages/agent-runtime/src/types.ts` | `RequestRecord`、`ToolStep`、`RuntimeEvent` |

---

## A. Main 会话生命周期

### A1. 新会话的运行时记录怎么产生

链路：草稿 → `submit` 处理器 → `submitFirst` → `register` → `runtime.call("submit", { first: true })` → worker → `requestHistory.submit` → `runtime.submit` → 核心首次 `commit` 落盘 → `queued` 事件 → Main `onEvent` 里 `promoteDraft`。

- 草稿：`enterDraft(workspace, writeMode, partner)` `main.mjs:3214`，只放进内存 `drafts`（`main.mjs:284`），字段 `{ id, title: "新会话", workspace, writeMode, partner? }`，并 `selectWorkspaceSession(id)`。
- `handle("submit", (id, text, firstOnly, skill, options))` `main.mjs:5466`：
  - 草稿时先 `firstSends.set(id, { owner: draft, input: text })`（`main.mjs:5478`，在进入串行区前登记，供 `onEvent` 提前转正）；
  - 串行区内：校验、技能、`requireImageSupport`、计划开关、点名子代理、目标开关；
  - 草稿 → `submitFirst(owner, text, refs, skill, plan, agent)`（`main.mjs:5510`）；
  - 已有会话 → `queue.accept(owner, text, refs, skill, { plan, agent })`（`main.mjs:5521`），空闲时内部直接调 `submitRequest`，否则本机排队。
- `submitFirst(owner, …)` `main.mjs:5417`：
  1. `approveWorkspace(workspace.root)` 核对工作区身份；
  2. `saveFirstIntent(sessionsDirectory, owner)` 写 `.first-send/<id>.json`（`first-session.mjs:28`，只存 `id, workspace, writeMode, partner?`）；
  3. `prepare()` 取 worker，`register`（字段见 A2）；
  4. `runtime.call("submit", { session, input, attachments, first: true, skill?, plan?, agent?, goal?, goalNote? })`；
  5. IPC 失败时 `acceptedFirst(sessionsDirectory, owner)` 读盘兜底（`main.mjs:5443-5450`）；
  6. `promoteDraft(owner, first.input)` → `record()` → `finishFirstIntent`；之后 `suggestFirstTitle`。
- `submitRequest(id, { input, attachments, skill, plan, approve, agent, continued })` `main.mjs:5392`：只认 `workbench.sessions` 里的 owner（`main.mjs:5396`），`getSessionRuntime(id)`（含 `register`）后 `runtime.call("submit", …)`，返回运行时请求记录；目标模式在此 `goal.commit(requestId)`。
- `first: true` 的含义（worker `worker.mjs:1517-1524`）：若该会话快照已有 `requests[0]`，直接返回 `requestHistory.display(session, accepted)`，**不再提交**——防止「首发响应丢失后重试」再次启动工具。普通提交不带。
- `promoteDraft(owner, input)` `main.mjs:3256`：从 `drafts` 删除、标题换成 `placeholderTitle(input)`、`addAcceptedSession(owner)`（`main.mjs:3227`，`unshift` 进 `workbench.sessions`，补 `createdAt/activeAt`，必要时登记工作区）。另一处触发：`onEvent` 收到草稿的 `queued` 且有 `firstSends` 时（`main.mjs:2249-2252`）。
- **会话文件由谁创建**：Main 不预建（侧边追问例外，见 C）。核心 `withAccess` 在 `store.load` 返回空时用内存空快照（`packages/agent-runtime/src/index.ts:701-729`，注释「空会话只在首条请求保存成功后绑定」），首个 `commit` 调 `store.save` → `request-history.mjs:41-61` 写 `<userData>/local-workbench/sessions/<id>.json`（`directory` 来自 `runtime-host.mjs` 的 init：`join(directory, "sessions")`）。

### A2. `register` 帧

- 发送点（全部在 Main）：
  - `getSessionRuntime(id)` `main.mjs:2474-2486`：`findSession(id)` 后 `{ session: id, workspace: withFolders(session.workspace), subagents: session.automation ? "inline" : "full", ...partnerFrame(session) }`。被 `history`(4786)、`subagents`(4793)、`subagent-history`(4800)、`subagent-control`(4809)、`context-usage`(4814)、`compact-context`(4831)、`copy-reply`(4846)、`regenerate-turn`(5149)、`unfinishedRequest`(5321)、`submitRequest`(5401)、`approve-plan`(5558)、`open-artifact`(5764) 调用。
  - `submitFirst` `main.mjs:5423-5428`：同字段，`subagents: "full"`。
  - `getSideRuntime(side)` `main.mjs:3494-3498`：`{ session: side.id, workspace: withFolders(side.workspace), readOnly: true }`（不带 subagents、partner）。
- `partnerFrame(owner)` `main.mjs:690-701`：伙伴存在时 `{ partner: { id, name, intro, persona }, modelRef?: partner.model }`（`modelRef` 来自 `partnerTarget`，模型库里没有就不带）；普通会话返回 `{}`。
- **帧里没有 `writeMode`**：权限完全在 Main 裁决（见 A4）。
- worker 处理 `worker.mjs:1477-1488`：
  - 同 ID 已登记且 `workspace.id` 不同 → 抛「会话工作区已绑定」；
  - `sessions.set(session, workspace)`；`readOnly === true` → `readOnlySessions.add`（**从不删除**）；`subagents` 为 `full|inline` → `subagentScopes.set`（**从不删除**）；
  - `partnerProfile(frame)`（`worker.mjs:744-757`，`readOnly` 时直接返回空）有值则 `sessionProfiles.set`，否则 `delete`——每次登记覆盖，改资料下一轮生效。
- 重新登记：worker 的上述 Map 只在内存。worker 退出时 `onExit`（`main.mjs:2337-2356`）清 `host/ready/activeRequests`、`questions.dismiss()`、`queue.pauseAll()`、`goals.pauseAll`、`runtimeRevision++`；下一次任何入口经 `prepare()` 新建 worker（init 帧带 `model/models/instructions/memory/compaction/wsl`，`runtime-host.mjs:311`），而 **每个入口在调用前都会再发一次 `register`**，所以不存在单独的「重启后补登记」步骤。核心的 `restore()`（`index.ts:745-772`）在首次访问时把 `queued/running/cancelling` 标为 `interrupted`。

### A3. 每次请求用哪个模型

- worker `authorize(scope)` `worker.mjs:955-1162`（每次 `withAccess`——提交、读历史、估算用量——都会调用）：
  - `owner = scope.parent?.sessionId ?? scope.sessionId`；`workspace = sessions.get(owner)`，未登记直接返回 `undefined`（核心报「无会话或工作区权限」）；
  - `profile = sessionProfiles.get(owner)`；`wanted = role?.model ?? profile?.modelRef`（`worker.mjs:968-969`）；`choice` 在 Main 下发的 `models` 里查找；`route = { ref?, offline? }`；
  - grant 的 `model: choice?.model ?? model`，`streamFn` → `streamModel(current, projected, options, scope.sessionId, owned, route)`（`worker.mjs:1053`）。
- `streamModel` `worker.mjs:656-690`：发 `{ kind: "model", id, context, maxTokens, reasoningOff, session, requestId, owner?, modelRef? (= route.ref), offline? }`。
- Host `modelRequest` `runtime-host.mjs:162-216`：校验 `modelRef` 形状后调 Main 的 `gateway({ …, modelRef, offline })`；`onRetry` 仅在帧带 `session/requestId` 时转发；`onUsage` 带 `sessionId` 与 `owner`。
- Main `gateway` `main.mjs:2357-2390`：`target = modelRef ? modelFor(modelRef) : { settings, model, reasoning }`，`search: !offline && nativeOn(service)`。**Main 在 gateway 里不按会话查伙伴**，模型区分完全靠 worker 的 `sessionProfiles`（即 `register` 带的 `modelRef`）。
- `partnerTarget(partner)` `main.mjs:676-683` 的使用点：`partnerFrame`（693）、`webSearchState` 的 `nativeService`（725，按 `workbench.selected` 的会话/草稿）、`state().partnerModel`（744，同上）、`requireImageSupport`（5292，`drafts.get(id) ?? workbench.sessions.find`）。

### A4. 权限：按会话取 `writeMode`，以及所有「按会话 ID 查 owner」的入口

- 裁决函数 `permissionDecision(owner, request, workspace)` `main.mjs:1406-1421`：`evaluatePermission({ mode: owner.writeMode, request, rules, sessionAllows: owner.toolAllows ?? [], inside, home })`（`main.mjs:1410`）。规则文件读不出时非读取的 `allow` 降为 `ask`。
- owner 从哪来——`authorizeTool(frame, signal)` `main.mjs:2031-2082`：
  - `if (signal.aborted || !uid.test(id) || !uid.test(runId) || !isCurrentRun(frame)) return "deny"`；
  - `owner = findSession(subagent ? subagent.parent : session)`（`main.mjs:2036`）——`findSession`（`main.mjs:1101-1106`）**只查 `workbench.sessions`，找不到抛「没有找到对应的本机会话。」**，不查 drafts、不查 sideChats；
  - Host 的 `approvalRequest`（`runtime-host.mjs:87-101`）把异常吞成 `"deny"`。
- `mcpTools(frame)` `main.mjs:1484-1489`：`owner = drafts.get(frame.session) ?? findSession(frame.session)`（1486），`owner.writeMode === "read"` 返回空（1487）。
- 侧边追问如何处理：worker 侧对 `readOnlySessions` 的写入审批固定返回 `"read"`、不发 approval 帧（`worker.mjs:1004-1009`），不请求 MCP（`worker.mjs:988-991`），不给命令、提问、浏览器、`read_web_page`；所以它从不走到 `authorizeTool`。规范「联网」原文：「侧边追问只提供 `web_search`：它的会话不在 `workbench.sessions` 中，`authorizeTool` 的 `findSession` 找不到，面板也没有审批卡。」（workbench-contracts.md:2829）
- **按会话 ID 查 owner 的入口清单（worker 帧与事件链路，lane 不在 `workbench.sessions` 时的结果）**：

| 入口 | 位置 | 查法 | lane 结果 |
|---|---|---|---|
| `authorizeTool`（写入/命令/MCP/读网页/网页操作/工作区外读取的审批） | main.mjs:2036 | `findSession` | 抛错 → Host 吞成 `deny`；所有需审批的操作被拒 |
| `runShell` | main.mjs:1991-2014（1995） | 先 `authorizeTool`，再 `findSession` | 报错「没有找到对应的本机会话。」 |
| `shellJob` | main.mjs:2021 | `findSession` | 报错 |
| `mcpTools` | main.mjs:1486 | drafts → `findSession` | 报错，worker `mcpCatalog` 吞成 `[]`：没有 MCP 工具 |
| `callMcp` | main.mjs:1502 | 经 `authorizeTool` | `deny` |
| `webCall` fetch/render | main.mjs:1534-1570 | 经 `authorizeWeb`→`authorizeTool` | 读网页被拒；`op: "config"` 与 `search` 不查 owner，可用 |
| `browserCall` | main.mjs:1895 | `workbench.sessions.some` | 「只有主会话可以操作浏览器。」 |
| `goalCall` | main.mjs:1597 | `workbench.sessions.find` | 「只有主会话可以使用目标工具。」 |
| `memoryCall` | main.mjs:1728-1730 | sessions，再 `sideChats` | 「只有主会话可以使用记忆。」（search/read/save 全部） |
| `recordUsage` 推送 | main.mjs:552-554 | sessions 或 sideChats | 记账照常，不推 `usage` 给界面 |
| `onEvent` → `queue.receive` | main.mjs:2271；session-queue.mjs:282-318 | `find` = sessions | `steered` 不匹配；`terminal` 时 `if (!record) return`，安全 |
| `onEvent` → `goals.event/settle` | main.mjs:2272/2277；goal-mode.mjs:390,413 | drafts+sessions | 返回空，安全 |
| `onEvent` → `touchSession` | main.mjs:2281；3244-3254 | sessions | 跳过 |
| `onEvent` → `noticeTerminal`/`summaries.touch`/自动化 | main.mjs:2284-2310 | `workbench.sessions.some` | 跳过（无通知、无未读、无摘要） |
| `onReasoning` | main.mjs:2318 | `workbench.sessions.some` | 推理预览被丢弃 |
| `onRetry` | main.mjs:2330 | 同上 | 重试倒计时被丢弃 |
| `requestQuestion` → `questions.request` | main.mjs:2396；ask-user.mjs:110-133 | 不查 owner，只 `isCurrent` | 能登记，但 `current()`/`answer()` 只认选中会话（见 D） |
| `remind` 标题 | main.mjs:2101 | sessions | 标题回落「Flower Desktop」，点通知 `focus-session` 发 lane ID |
| `muted` | main.mjs:2230 | sessions | false |
| `workspaceBusy` | main.mjs:1303-1307 | sessions + sideChats | lane 运行不计入：可拉取/切分支/移除附加目录 |
| `workspaceHasRunning` | main.mjs:4877-4881 | sessions + sideChats | lane 运行不计入：可撤销/回到此处改文件 |
| `backgroundRows` | main.mjs:985-1084 | sessions | 右栏任务不列 lane |
| `pendingWork` | main.mjs:599-607 | `activeRequests.size` | **计入**（关窗确认、更新等待会算 lane） |

- 渲染层 IPC 入口（都要求 `findSession`/`draftOwner` 或 `id === workbench.selected`，lane 一律失败）：`history`(4784)、`cancel`(5733-5747，`findSession` 在 5741)、`cancel-background-task`(3778)、`decide-approval`(2963，`entry.prompt.session !== workbench.selected` 即返回 false；「本会话允许」再 `findSession`，2977)、`answer-question`(3070 → `questions.answer`)、`select-session`(3274-3289，`findSession`)、`set-write-mode`(2858)、`copy-reply`(4844) 等。

---

## B. 事件流 worker → Main → 渲染层

- worker：`runtime = host.bindSubject(localService, (event) => …)` `worker.mjs:1167-1177`：`started` 时 `running.set(sessionId, { requestId, runId, refs: [] })`，`cancelling/terminal` 时删；上下文满时附 `contextFull`；`send({ kind: "event", event })`。
- 核心事件种类（`packages/agent-runtime/src/types.ts:395-413`）：`queued{position}`、`started`、`cancelling`、`text_delta{delta}`、`tool_started{toolName, toolCallId, target?}`、`steered{steerId}`、`tool_result{toolName, toolCallId, text, isError}`、`terminal{status, failure?}`；公共头 `sessionId, requestId, runId?, sequence, at, parent?`。
- **顺序保证**：`commit`（`index.ts:775-805`）先 `store.save` 整份快照，再按序通知观察者——收到 `terminal` 时会话文件已写好最终状态。
- Host：`case "event": onEvent(frame.event)`（`runtime-host.mjs:231-233`）。
- Main `onEvent` `main.mjs:2244-2312`（逐条）：
  1. 草稿 `queued` + `firstSends` → `promoteDraft`（2249-2252）；
  2. `added = queued && !activeRequests.has(requestId)`；`added || started` → `activeRequests.set(requestId, { session, runId, running: type === "started", parent? })`（2253-2255）；
  3. `cancelling` → `running = false`；`terminal` → `activeRequests.delete`（2256-2260）；
  4. `terminal` 且 `retiredSideChats.delete(session)` → 登记删除并 `cleanDeleted`（2261-2264）；
  5. `terminal|cancelling` → 按 `requestId` 收回审批与提问（2265-2269）；
  6. `queue.receive(event)`（插话送达附原文，终态派发下一条）、`goals.event(event)`（2271-2272）；
  7. **转发**：`send({ kind: "event", event: visible })`，`tool_result` 的 `text` 置空，`steered` 附 `{ input, attachments }`（2273-2274）——**不按会话过滤，所有会话（含 lane）的事件都发给渲染层**；
  8. 子会话终态 `noticeSubagent`；`settleGoal`；`retireSubagents`；
  9. `!parent && (added || terminal)` → `touchSession`（2281）；
  10. `terminal` 且在 `workbench.sessions` → `noticeTerminal`（经 `archiveAutomation`）、`summaries.touch`、自动化 `finish`（2284-2310）；
  11. `added || started || terminal` → `announce()` 推整份 `state`（2311）。
- 忙碌判定：`sessionBusy(id)` `main.mjs:1284-1286` = `compacting.has(id) || activeRequests` 里有该会话（排队、运行、取消中都算）；`subagentsBusy(id)` 1293；`isCurrentRun({ session, child, requestId, runId })` 1309-1312 = `activeRequests.get(requestId)` 的 `session === (child ?? session) && runId 相同 && running`。
- 其他旁路帧：`onReasoning`（2313-2320，`{ kind: "reasoning", sessionId, requestId, text, detail, parent? }`）、`onRetry`（2324-2336，`kind: "model-retry"`）、`recordUsage` 推 `{ kind: "usage", sessionId, requestId, usage }`、`runShell` 推 `{ kind: "tool-output", sessionId, toolCallId, tail }`（2009）、`queue` 的 `{ kind: "notice", session, tone, text }`。
- 渲染层 `send` 的 kind 分派 `renderer.js:3827-3862`：`state` → `update`，`event` → `receive`，`reasoning`/`model-retry`/`usage`/`tool-output`/`notice`/`focus-session`。
- 渲染层 `receive(event)` `renderer.js:2382-2423`：
  - `sideChat.receive(event)` 先认领侧边追问 ID（按 `state().sideChats`，`ui/side-chat.js:247-271`）；
  - 带 `parent` → `receiveSubagent`；
  - 其余：`terminal` 且没有该会话时间线时丢弃；否则 `timelineFor(sessionId)`（956，**任何会话 ID 都会建时间线，lane 也会**）、`applyEvent(record, event)`（2247-2311，主会话与侧边追问共用）；
  - 终态：`invalidateHistory`、`pruneTimelines`（963-967，非当前、非最近、无活动的删掉），是当前会话才 `reloadHistory` 与 `refreshContextUsage`；
  - **只有 `sessionId === session`（当前选中）才 `renderRequests()`**（`text_delta` 合并到一帧）。
- `cancel-running`：Main `cancelRun(session, requestId, runId)` `main.mjs:1320-1328`：先把 `activeRequests` 里的 `running` 置 false，`host.call("cancel-running", { session, runId })`，再按 `session + runId` 收回审批与提问。worker `case "cancel-running"` → `runtime.cancelRunning(session, runId)`（`worker.mjs:1585-1587`）→ 核心把请求标 `cancelling`、commit、`active.controller.abort()`（`index.ts:423-435`），收尾时终态为 `cancelled`（`index.ts:970`）。排队中的请求用 `cancel-queued`。界面的 `cancel` 处理器（5733）另先 `queue.pause(id)`。

---

## C. 侧边追问的完整实现（lane 的先例）

- 存储：`workbench.sideChats: [{ id, parent, workspace, turns }]`（初值 `main.mjs:273-282`）；`record()`（1086-1099）整份写 `workbench.json`。
- 启动读回 `loadLocal` `main.mjs:842-859`：`id` 为 UUID、有 `workspace.id/root`；父会话存在且工作区一致、每个父会话只留一个；其余进 `orphans` 并入 `deletions`。`recoverFirstSessions` 的 `known` 包含 sideChats 的 ID（901）。
- 新建 `open-side-chat` `main.mjs:3514-3547`：
  - 读父会话文件，成功请求数为 0 抛「请先等待主会话完成一次回答。」；
  - 已有的旧侧边追问先 `dropSideChat(old)`；
  - **分叉写文件**：直接 `writeJson(join(sessionsDirectory, \`${side.id}.json\`), { version: 1, workspaceId, lastSequence: 0, requests: [], messages: snapshot.messages ?? [], contextCheckpoint?, artifacts: [], operations: [], desktopMessages: {} })`（3524-3534），没有单独的分叉函数；
  - `persistChange(previous)` 失败时删新文件并回滚。
- 登记：`getSideRuntime(side)` 3494-3498，`register { session, workspace, readOnly: true }`；每次读历史、提交前都发。
- 历史：`side-chat-history` 3549-3555 → `withUsage(side.id, runtime.call("history", { session: side.id }))`。
- 提交：`submitSideChat(side, text, skill)` 3562-3569：校验长度、`model`，`sessionBusy(side.id)` 时拒绝（**不排队**），`runtime.call("submit", { session: side.id, input, skill? })`。`submit-side-chat` 3570；`queue-to-side-chat` 3571-3588 把主会话排队消息转来（附件不随行）。
- 取消：`cancel-side-chat` 3589-3596 → `cancelRun(side.id, …)` 或 `cancel-queued`。
- 删除：`dropSideChat(side)` 3504-3513：移出列表、`deletions.push(side.id)`；仍有活动请求的登记 `retiredSideChats` 并取消；`onEvent` 终态时再登记一次删除并 `cleanDeleted`（2261-2264），防止收尾提交重新写出文件。`close-side-chat` 3597-3605；删除父会话时 `forgetSessions` 连带 `dropSideChat`（3317）。
- `cleanDeleted` 3363-3389：`memory.removeSessions(deletions)`、删 `<id>.json`、`usage.remove([id])`、`attachment-assets/<id>`、`turn-changes/<id>`，清空 `deletions` 后 `record()`。
- 事件路由：Main 不区分（B.7）；渲染层 `sideChat.receive` 按 `state().sideChats` 的 ID 认领（`ui/side-chat.js:247-271`），`setState(selected, list, runtimeRevision)` 在 `runtimeRevision` 变化时重读历史（211-232）。`state().sideChats` = `{ id, parent, turns, busy: sessionBusy(id) }`（main.mjs:781）。
- 为何不通知、不标未读：`noticeTerminal` 只对 `workbench.sessions.some(id === session)` 调用（main.mjs:2284-2290，注释「侧边追问在右栏中进行，不单独提醒」）；`touchSession`、`summaries.touch` 同样只认 sessions。`attention` 本身不区分 ID。
- worker 对 `readOnly` 的处理：系统提示加 `sidePrompt`（worker.mjs:77、170）；只读工具；`partnerProfile` 返回空（伙伴身份与模型不生效）；`spokenTexts(…, side)` 返回「侧边追问只能查看记忆。」。

---

## D. 审批卡与提问卡

- 审批存储：`approvals = new Map()`（main.mjs:430），键为 worker 发来的审批 `id`，值 `{ prompt, request, workspace, finish }`（authorizeTool 2066-2080，`approvals.set` 在 2076）。`prompt` = `{ id, session: owner.id, child?, subagent?: { childId, role }, requestId, runId, workspace: root, category, …展示字段, prefix?, prefixes?, remember }`（2050-2065）。子代理审批以父会话为 `session`。
- 提问存储：`createQuestionBroker({ selected: () => workbench.selected, isCurrent: isCurrentRun, changed: announce, notify })`（main.mjs:431-436；ask-user.mjs:110-155）。`request` 要求 `isCurrent` 且**同一会话同时只有一题**（ask-user.mjs:116）；`prompt = { id, session, requestId, runId, questions }`。
- 进 `state()`（main.mjs:739-810）：
  - `approval: waiting.find(({ session }) => session === workbench.selected)`（759）、`approvalCount`（760）；
  - `question: questions.current()`（762）——`current()` = `prompt.session === selected()` 的第一题；
  - 会话行 `awaitingWrite: waitingSessions.has(id)`、`awaitingAnswer: questionSessions.has(id)`、`indicator`（790-805）。
- 处理：`decide-approval` main.mjs:2963-2995（`isCurrentRun` 不符即 `deny`；`prompt.session !== workbench.selected` 返回 false；`session` 范围写 `findSession(prompt.session).toolAllows`；`always` 写工作区规则）；`answer-question` 3070 → `questions.answer`（ask-user.mjs:140-152，`prompt.session !== selected()` 返回 false）。
- 收回：`onEvent` 终态/取消按 `requestId`（2265-2269）；`cancelRun` 按 `session + runId`；`reconsiderApprovals(owner)`（2955-2962）只在 `set-write-mode` 后对 `prompt.session === owner.id` 重裁决。
- 渲染层：
  - 审批卡 DOM `index.html:299-328` `section#write-approval`、提问卡 `index.html:330-347` `section#ask-user`，都在 `.composition`（主会话区底部、`#composer` 之上，`index.html:285-349`），全局只有一份；
  - `update(next)` 调 `syncWriteControls(next)`（renderer.js:1806、1955-1984：按 `next.approval` 显隐卡片、`renderApproval`、副标题用当前会话档位 `next.writeMode`）与 `showQuestion(next.question)`（renderer.js:1808，`window.flowerQuestion` 于 `ui/ask-user.js:6`）；
  - 卡片按钮：`write-deny/allow` → `ui.decideApproval(id, choice, prefix)`（2202-2212）；`write-cancel-task` → `ui.cancel(session, requestId, runId)` 或子代理 `controlSubagent`（2213-2221），其中 `session` 取自 `prompt.session`；提问卡「取消任务」同样 `ui.cancel(prompt.session, …)`（renderer.js:31-35）；
  - 时间线把 `state.question.requestId` 对应行标 `awaitingAnswer`（renderer.js:990-997）。
- **lane 的审批/提问要显示在群界面，涉及的点**（按现有代码列出受影响位置）：
  1. `authorizeTool` 的 owner 查找（2036）与 `workspaceId` 核对（2038），`prompt.session` 取值（2052），`remind(owner.id, …)`（2079）；
  2. `state().approval/approvalCount` 只按 `session === workbench.selected`（759-760）；
  3. `questions` 的 `selected()` 回调与 `current()/answer()` 的比较（ask-user.mjs:134-152）；
  4. `decide-approval` 的选中会话核对（2970）与「本会话允许」写 `toolAllows` 的 `findSession`（2977）；
  5. `cancel` 处理器 `findSession(id)`（5741）——审批卡与提问卡的「取消任务」都走它；
  6. 渲染层 `syncWriteControls` 副标题用 `next.writeMode`（`selectedWriteMode()`，main.mjs:1258-1264，群被选中时会回落 `draftWriteMode`）；`renderRequests` 用 `question.requestId` 匹配主时间线的行（lane 的 requestId 不在群消息里）；
  7. 会话行/群行的 `awaitingWrite/awaitingAnswer` 目前只在 `sessions` 映射里算（790-804）。

---

## E. worker.mjs

- `partnerProfile(frame)` worker.mjs:744-757（见 A2）；`sessionProfiles` 声明 63 行，读取点 968（模型）、1116（`createMemoryTools` 的 `partner`）、1149-1151（提示段笔记与身份，子代理不带）。
- `composePrompt(readOnly, notes, role, shell, folders, plan, objective, memory, partner)` worker.mjs:155-202，**位置参数**。拼接顺序：`basePrompt`、`webPrompt` → 命令环境 → 附加目录 → 子代理说明 / 侧边追问说明 / 主会话（浏览器说明 + 提问说明）→ **【伙伴身份】**（174-183）→ `memoryGuide`/`partnerMemoryGuide`（184）→ 计划说明 → 目标说明 → 口径段（个人全局指令、FLOWER.md、`memory.notes`；其中【你的笔记】由 `memoryPrompt(view, workspaceId, partnerId)` 在 `memory-tools.mjs:63-95` 生成）。调用点 worker.mjs:1140-1154（`memory.notes: memoryPrompt(memoryView, workspace.id, scope.parent ? undefined : profile?.partner?.id)`）。
  - 加一段新系统提示的现有方式：给 `composePrompt` 加参数并在 `authorize` 的调用处传入；数据来源只有 `register` 帧（存 `sessionProfiles` 之类的 Map）、`submit` 帧（如 `nextPlans`/`nextGoals`，在 submit 时记下、下一次 authorize 读取，worker.mjs:1552-1555）或 Host 下发的全局帧。规范要求「没有伙伴的会话 register 帧、提示词、工具定义与之前逐字相同」（workbench-contracts.md:3247），且系统提示每次 authorize 重算。
  - 只交给模型、不存原话的现有通道：`submit` 里的 `note`（worker.mjs:1556-1562，只由批准计划、`goalNote`、点名子代理拼出），`requestHistory.submit` 把 `note` 拼进 prompt、不存进 `desktopMessages`（request-history.mjs:62-85）。Main 的 submit 帧目前没有可放任意说明的字段（worker 只读 `input/file/attachments/skill/agent/plan/approve/goal/goalNote/first`）。
- `history(session)` worker.mjs:1361-1363 = `runtime.getSession(session)` → `historyRows(session, snapshot)` 1307-1359。每行：
  - `input`（桌面原话，`requestHistory.display`）、`file`、`skill?`、`agent?`、`plan?`、`approve?`、`goal?`、`plans?`、`attachments`；
  - `requestId`、`runId`、`status`（`queued|running|cancelling|succeeded|failed|cancelled|denied|interrupted`）；
  - `text`（= 核心 `record.text`）、`failure`、`contextFull?`、`artifacts`、`hasTurnChanges`；
  - `steps`（`{ toolCallId, toolName, target?, startedAt, endedAt?, isError?, note? }`）、`steers`（`{ steerId, input, attachments, textOffset }`）；
  - `startedAt`、`endedAt`、`compactedBefore/After/By`、`subagentResults?`、`thoughts?`、`archivedUsage?`。Main 再经 `withUsage` 合并 `usage`（main.mjs:562-565）。
- **「最终回复文字」**：核心 `recordProgress` 对每个 `text_delta` 做 `record.text += delta`（`index.ts:1029、1049`），**整轮所有助手消息的正文无分隔地连在一起**（含工具调用之前的过程话、插话后的回复段）；`ToolStep` 没有正文位置字段。只取最后一条助手消息需要会话文件的 `messages`：成功请求有 `userMessageIndex`，`turnMessages(snapshot)(record)`（worker.mjs:1203-1218）切出本轮消息，最后一条 `role === "assistant"` 的 `content` 里 `type === "text"` 的部分即最终回复；**失败/取消的请求不保存 messages**（index.ts:968-995，只有 `succeeded` 才在 983 行整体替换 `snapshot.messages`）。现有代码没有现成的「取最后一条助手正文」函数；Main 已有直接 `readJson(join(sessionsDirectory, \`${id}.json\`))` 读会话文件的先例（open-side-chat 3520、summarizeSession 1697、rename-session-ai 5583）。
- 运行时来源：`import { CONTEXT_FULL_MESSAGE, createAgentRuntime, RuntimeError } from "@flower-ai/agent-runtime"`（worker.mjs:6）→ `packages/agent-runtime`（`package.json` `@flower-ai/agent-runtime: 0.4.0`，经 `node_modules` 链到 `packages/agent-runtime/dist`）。会话文件 `<userData>/local-workbench/sessions/<sessionId>.json`，由核心首次 `commit` 经桌面 store 写出（A1）。
- 桌面 store 的约束（request-history.mjs:41-61）：顶层快照请求数变化时必须有 `pending` 原话（即必须经 `requestHistory.submit` 提交），否则抛「无法关联桌面请求与原始输入」；子会话（`snapshot.parent`）跳过。
- lane（非 readOnly、非子代理）在 `authorize` 里会拿到的工具：工作区与文件工具、`commandTools`（1102）、`ask_user_question`（1109）、`memory`（1113，`partner: Boolean(profile?.partner)`）、`read_web_page` + 可能的 `web_search`、`browser`（1129）、扩展、技能、MCP（经 `mcpCatalog`）；`subagents` 只在 `subagentScopes` 有值时声明（985、1155-1161）。`spokenTexts`（762-773）对非侧边、非 `inline` 会话返回 `requestHistory.spokenInput(session, requestId)`——即 submit 时的 `input` 原文（除批准计划与目标续轮外都算「用户亲口说的」）。

---

## F. 渲染层

- 主时间线：`timelines: Map<sessionId, { requests: Map<requestId, record>, active, removed, submitting, loaded?, stale?, reading? }>`（renderer.js:15、956-961）；`renderRequests(follow)` 974-1016 取当前 `session` 的时间线交给 `thread.update(rows, follow)`；`reloadHistory(id)` 1622-1683 调 `ui.history(id)` 并与内存事件按 `eventRevision` 合并；实时事件见 B。
- 线程组件：`agentUI.thread(root, scroll, actions, bottom, navigator)` `ui/agent.js:2091-2201`，按 `requestId` 复用 `message(requestId, actions)` 视图并保持顺序；返回 `{ reset(previous, next), update(records, forceFollow), reveal(requestId, query) }`。主会话实例 `renderer.js:540-650`，侧边追问实例 `ui/side-chat.js:43-66`（只传 cancel/copy/copyInput/retry/edit/openLink 等少量 actions）——**可再建一个实例**的先例。
- 单个回复块：`message(id, actions)` `ui/agent.js:1514-1832`（模块内部函数，未导出）：一条 `article.task` = 用户气泡（`input`）+ `section.assistant-message`（头部、子代理卡、`toolSteps()` 折叠步骤、正文 markdown、插话分段、思考、计划卡、失败、联网、交付卡、变更卡）。导出的是 `thread`、`toolSteps`（1275，`details.step-list` 折叠步骤，`update(steps, record, waiting)`）、`thinking`、`stepProgress`、`duration`、`retryLabel` 等（导出表 2203-2226）。
- 头像与署名：`message()` 创建时调一次 `actions.author?.()`（`ui/agent.js:1572`，**不带参数，每个 thread 实例只有一个作者**），有作者用 `window.flowerPartnerAvatar.node(author)` + 名字，否则 Flower 标识（1573-1585）。主会话的 `author` 取当前会话/草稿的 `partner`（renderer.js:571-572）。`flowerPartnerAvatar` 定义于 `ui/partner-settings.js:48`。
- 审批卡、提问卡位置：见 D（`index.html:299`、`index.html:330`，在 `.composition` 内、`#queue` 与 `#composer` 之上）。
- `agent.js` 规模与划分（2227 行）：常量与状态点 1-84；侧栏会话列表 `sessionList` 85-459（行渲染 296-360、工作区分组聚合 375-410）；输入回忆与 `bindComposer` 460-547；排队条 `queueBar` 548-800；引用与选区工具条 801-889；`@`/`/` 补全 890-1214；时长/重试/步骤 `toolSteps`/时间线/思考 1215-1445；交付卡 1446-1513；回复块 `message` 1514-1832；滚动、高亮与会话导航 1834-2090；`thread` 2091-2201；导出 2203-2226。

---

## G. 记忆

- `memoryCall(frame)` main.mjs:1727-1761：
  - `owner = workbench.sessions.find(id === frame.session)`；`side = !owner && workbench.sideChats.find(...)`；子代理或两者皆无 → 「只有主会话可以使用记忆。」；
  - `isCurrentRun(frame)`、记忆开关；
  - `partner = partnerOf(owner)?.id`（1737，**侧边追问时 owner 为空 → partner 为空**）；
  - search/read → `searchMemory/readMemory(workspaceId, current, …, partner)`；
  - 写：`!owner || owner.automation` → 「只有主会话可以修改记忆。」；`scope === "partner"` 或 `p` 编号且无 `partner` → 「未修改记忆：只有伙伴对话可以写笔记。」；成功后 `memoryChanged()` + `partnersChanged()`。
  - 规范：「Main 只在 `owner.partner` 对应的伙伴存在时接受（不是自动化、侧边追问、子代理）」（workbench-contracts.md:3248）；「Main 再核对：会话在 `workbench.sessions`（侧边追问按 `sideChats`）…」（3135）。
- `memoryReach(owner, workspaceId, partner)` main.mjs:1786-1787：`owner.workspace.id === workspaceId || (partner !== undefined && owner.partner === partner)`。`searchMemory`（1797-1849）与 `readMemory`（1860-1886）的候选只来自 `workbench.sessions`，排除 `current`。
- 会话摘要（memory-summary.mjs 与 main.mjs:1687-1709 `summarizeSession`）：只对 `workbench.sessions` 里非自动化的会话；`onEvent` 终态 `summaries.touch`（2292-2297）与启动扫描（loadLocal 936-944）都只认 sessions；读 `<id>.json` 用 `finishedTurns`（`searchableTurns` 的 `input` 原话 + `record.text`）。
- 伙伴笔记整理 `scheduleTidies` main.mjs:1670-1678：触发条件之一 `active = max(partnerChats(id).activeAt)`，`partnerChats`（4142-4146）只看 `workbench.sessions`。
- worker 侧：`memoryPrompt` 的【你的笔记】只要 `register` 带了 `partner` 就会出现（不经 Main 查 owner）；`memory` 工具在记忆开启且非子代理时授予，伙伴模式写笔记不判定原话（memory-tools.mjs:191-199）。
- **lane 不在 sessions 时**：worker 会给它伙伴笔记段与伙伴版 `memory` 工具，但调用全部被 Main 的 `memoryCall` 拒绝（「只有主会话可以使用记忆。」）——笔记读得到、写不进、search/read 不可用；lane 的对话不进摘要、不被其他伙伴对话搜到；群活动不推动该伙伴的 `tidiedAt` 判断与 `sidebarPartners` 排序（657-671 只看 sessions 的 `activeAt`）。另：偏好（w/g）写入在 worker 侧以 `spokenInput` 判定意图，lane 的 `input` 若由 Main 拼群消息，会被当成用户本轮原话。

---

## H. 侧栏状态指示与系统通知

- Main `state().sessions[]`（main.mjs:790-805）：`awaitingWrite`、`awaitingAnswer`、`busy: sessionBusy(id)`、`indicator: attention.indicator(id, waitingSessions.has(id), sessionBusy(id) || subagentsBusy(id))`。
- `attention`（attention.mjs:1-38）：`terminal(session, status, viewing)` 记 `done|failed`（成功/失败或中断，前台查看时不记）；`clear(session)`；`indicator(session, approval, busy)` 优先级 `approval > running > 未读`。清除点：`select-session`（3285）、`open-partner-chat`（4247）、窗口获得焦点清当前选中（5847）。键是任意字符串 ID，可按群 ID 记。
- 渲染层：`ui/agent.js:338-342` `label = awaitingWrite ? "approval" : awaitingAnswer ? "answer" : indicator`，`showIndicator(dot, label, true)` 与「待批准/待回答」徽标；文案表 `indicators` 15-21，工作区分组按 `indicatorRank` 取最高（22、384-390）。侧栏伙伴行 `sidebarRow`（`ui/partner-settings.js:381-396`）目前**没有状态点**。
- 系统通知：`remind(session, body)` main.mjs:2097-2104（窗口未聚焦才发；`flashFrame`；标题取 `workbench.sessions` 里的标题，否则「Flower Desktop」；点击 `send({ kind: "focus-session", id })`，渲染层 `goToConversation(ui.selectSession(id))`，renderer.js:3859-3862）。触发点：
  - 审批：`authorizeTool` 2079「需要你批准…」；
  - 提问：broker `notify` 435「有问题待回答」；
  - 终态：`noticeTerminal` 2134-2143（`attention.terminal` + `muted` 判断，`goal` 时用目标文案）；
  - 子代理：`noticeSubagent` 2161-2172；
  - 目标：`goals` 的 `notify` → `noticeTerminal`（477）。
- `muted(id)` 2229-2231 只看 sessions 的 `muted`。

---

## I. 规范中与 lane 方案相关、必须遵守或会冲突的条目

`flower-desktop/frontend/workbench-contracts.md`：

1. 侧边追问（189-238）：「Incorrect use：把侧边追问放进 `workbench.sessions`，会出现在侧栏、搜索与中断横幅中，并被当作普通会话通知。Correct：单独保存在 `sideChats`」；删除走 `dropSideChat` + `retiredSideChats`，终态写盘后再清理一次；终态不通知、不标未读；渲染层按 `state().sideChats` 的 ID 认领事件，`runtimeRevision` 变化重读历史。——lane 需要同类的独立存储、删除与认领机制。
2. 排队与插话（133-187）：「Desktop 不再依赖运行时的 `queued` 记录：同一会话同一时刻最多一条活动请求，其余消息在 Main 排队」；`queue.receive` 只处理 sessions。
3. 工具权限与 MCP（717-810）：帧的会话不是当前运行、父会话不符、工作区不符 → `deny`；运行中改档「每次工具调用都按父会话当时的 `writeMode` 裁决」，`reconsiderApprovals(owner)` 只重判 `prompt.session === owner.id`；「只读档返回空清单；侧边追问不请求」；`state()`：`approval`（当前会话第一项）、`approvalCount`。——lane 的 owner、`writeMode` 来源（伙伴页）与审批归属都要落在这些规则内。
4. 联网（2829）：「侧边追问只提供 `web_search`：它的会话不在 `workbench.sessions` 中，`authorizeTool` 的 `findSession` 找不到，面板也没有审批卡。」——lane 若沿用会话列表外的存储，同样会命中这一点。
5. 浏览器（2953、2980）：子代理与侧边追问不提供 `browser`；Main「只有主会话可以操作浏览器。」——lane 在 worker 侧仍会拿到 `browser` 工具（不是 readOnly、不是子代理）。
6. 记忆（3130-3140、3166）：子代理与侧边追问带记忆段；写入先由 worker 判定「本轮原话（`spokenInput`，目标续轮与批准计划的合成原话为空）」含记住类字眼；Main 再核对会话在 sessions（侧边追问按 sideChats）、`isCurrentRun`、非自动化；search/read 限本工作区、不含当前会话。
7. 伙伴（3246-3249）：`register` 带 `partner`/`modelRef`，worker `choice = role?.model ?? sessionProfiles.get(owner)?.modelRef`，`gateway`、`usageSource` 不变；身份段「放在固定前缀之后」，「子代理、侧边追问没有这两段。没有伙伴的会话 register 帧、提示词、工具定义与之前逐字相同」；笔记「Main 只在 `owner.partner` 对应的伙伴存在时接受」；`memoryReach` 只覆盖本工作区与同伙伴对话；`sidebarPartners` 的 `activeAt` 来自它的对话。
8. 子代理接入（615、633）：`register` 的 `subagents` 「普通会话 full，自动化 inline，侧边追问不传」；带 `parent` 的事件不进入队列、草稿、侧边追问、自动化与 `noticeTerminal`。
9. 推理预览（685-692）：「Main 先查 `activeRequests`…带 `parent` 时附 `parent` 转发；否则只转发侧栏会话的帧」。模型重试（985）：「侧边追问不转发」。——lane 的推理与重试按现规则会被丢弃。
10. 用量（1879、1899-1900）：`usage` 推送只发给 `workbench.sessions` 或 `workbench.sideChats`；侧边追问历史也经 `withUsage`。
11. 侧栏时间（1334）：`touchSession` 只对「无 `parent` 且在 `workbench.sessions` 中」的会话。
12. 正文索引与搜索（305）：只遍历 `workbench.sessions`（与 D1「群聊不进全局搜索」一致）。
13. Git 与附加目录（1725、2413）：`workspaceBusy` = sessions 与 sideChats 中同工作区任一 `sessionBusy`/`subagentsBusy`；工作区有任务在跑时不能移除附加目录、拉取、切分支。——lane 不计入则会放行。
14. 删除会话（351-356）与自动化清理（1972、2046）：删除复用 `forgetSessions`，`deletions` 先落盘再 `cleanDeleted`；「直接过滤 `workbench.sessions` 并删除记录文件，漏掉侧边追问、子会话记录与 `deletions` 落盘」是反例。

`agent-runtime/backend/`：

15. `index.md` Pre-Development Checklist：「新增字段一律可选…不新增事件种类，除非同步更新 `test/dual-host.test.ts`…」。lane 方案只用现有 submit/cancel/history 时不触及。
16. `event-persistence.md:8`：每个通知先 `store.save` 整份快照再通知；只用于展示的信息不得进 `commit`。
17. `event-persistence.md` 驱逐（278-318）：驱逐只释放内存、不删存储；空闲会话可被 LRU 驱逐（缺省 `maxIdleSessions` 256），下次访问 `restore()`——每位成员每个群一条 lane 会增加会话数，但不改语义。
18. `event-persistence.md` 插话（83-131）：失败、取消、中断的请求正文不进入上下文；成功后 `messages` 整体替换——与「取最终回复」只在成功时可从 messages 拿到一致。

---

## Caveats / Not Found

- 未找到现成的「取某请求最后一条助手消息正文」的函数；`history` 行的 `text` 是整轮正文拼接（含工具前的过程话），见 E。
- 未找到任何「按 lane / 群」区分的代码或规范条目（当前代码中不存在群概念）。
- `readOnlySessions`、`subagentScopes` 在 worker 中只增不删（worker.mjs:1481-1482）；同一 ID 若曾以 `readOnly` 登记，之后不能改回可写。
- `ui/agent.js` 的 `message()` 未导出，外部只能经 `thread()` 使用；作者每个 thread 实例固定（1572）。
- 本文件只读调研，未运行任何测试。

---

## 对 lane 方案的结论

### 可直接复用

- **运行时提交与存储**：lane 只要先 `register`（带 `workspace` = 群工作区、`...partnerFrame` 的身份与 `modelRef`），再 `runtime.call("submit", { session: laneId, input })`，核心首次 commit 自动创建 `<sessions>/<laneId>.json`，无需像侧边追问那样预写文件；伙伴身份段、伙伴笔记段、伙伴模型（worker `sessionProfiles` → `modelRef` → Main `gateway.modelFor`）全部在 worker 侧按会话生效，不依赖 Main 查 owner。
- **事件与忙碌**：`onEvent` 不过滤会话，lane 的 `queued/started/terminal` 会进 `activeRequests`，`sessionBusy(laneId)`、`isCurrentRun`、`cancelRun`、`cancel-queued` 均可直接用；`queue.receive`/`goals`/`touchSession`/`noticeTerminal`/摘要对 lane 自动跳过（与侧边追问相同）。收到 `terminal` 时会话文件已落盘，可直接读。
- **删除机制**：`deletions` + `cleanDeleted`（会话文件、用量、附件、变更账本、摘要墓碑）+ `retiredSideChats` 式的「运行中删除、终态后再清理」模式可照搬。
- **渲染组件**：`agentUI.thread` 可再建实例（侧边追问先例）；`applyEvent` 是主会话与侧边追问共用的纯函数；`toolSteps()` 已导出，可渲染折叠的工具步骤；`flowerPartnerAvatar.node` 可给每条成员消息署名；`attention` 可按群 ID 记未读与状态点。
- **提问登记**：`questions.request` 本身不查 owner，只校验 `isCurrentRun`，lane 的提问能登记（显示与回答受 `selected()` 限制）。

### 必须改成「也认 lane」的入口（不改则对应能力对 lane 失效）

1. `authorizeTool`（main.mjs:2036）——lane 的写入、命令、MCP 调用、读网页、网页操作、工作区外读取全部被 `deny`；连带 `runShell`(1995)、`shellJob`(2021)、`mcpTools`(1486，lane 拿不到 MCP 工具)。owner 需能给出 `workspace`、`writeMode`（按 D2 取伙伴当前 `writeMode`）、`toolAllows`。
2. 审批与提问的展示/处理：`state().approval/approvalCount`（759-760）、`questions` 的 `selected()`（431-436 与 ask-user.mjs:136-152）、`decide-approval` 的选中核对与「本会话允许」写入（2970、2977）、`cancel` 处理器的 `findSession`（5741，审批卡/提问卡的「取消任务」都走它）、渲染层 `syncWriteControls` 的档位副标题与 `renderRequests` 的 `question.requestId` 匹配。
3. `memoryCall`（1728-1737）——伙伴笔记写入、search/read 全部被拒；`partnerOf(owner)` 也需从 lane 取伙伴。
4. `browserCall`（1895）、`goalCall`（1597）对 lane 拒绝；worker 仍会给 lane `browser`、`ask_user_question` 等主会话工具（worker.mjs:1109、1129），是否提供需在 worker 侧决定。
5. `onReasoning`（2318）、`onRetry`（2330）、`recordUsage` 推送（552-554）、`withUsage` 读历史——不改则群界面看不到推理预览、重试倒计时与用量。
6. `workspaceBusy`（1303）、`workspaceHasRunning`（4877）及渲染层 `workspaceBusy`（renderer.js:1286）——不改则 lane 运行时可拉取、切分支、移除附加目录、撤销/回到此处改文件。
7. `remind` 的标题与 `focus-session` 跳转（2101、renderer.js:3859）、`muted`（2230）——lane 的审批/提问通知会显示「Flower Desktop」，点击后 `select-session` 因 `findSession` 失败。
8. 渲染层 `receive`（renderer.js:2382）对 lane 事件会建主时间线条目（不渲染、稍后修剪），需像 `sideChat.receive` 一样先认领。
9. 删除工作区/伙伴：`manage-sidebar` 删除工作区（3392 起）、`remove-partner`（4214）、`forgetSessions`（3313）目前只处理 sessions 与 sideChats，lane 与群需要被一并登记删除与停止。

### 明显的风险点

- **「最终回复」取值**：`record.text`/历史 `text` 是整轮正文拼接（含工具调用前的过程话与插话后分段），直接贴回群会混入过程话；只有成功请求的会话文件 `messages` 能切出最后一条助手消息，失败/取消没有 messages（index.ts:968-995）。`NO_REPLY` 判定同样受此影响。
- **lane 的 `input` 显示与记忆判定**：Main 拼进 submit 的群消息会作为 `desktopMessages` 原话存下（历史行 `input`），并被 `spokenTexts` 当成「用户本轮亲口说的」（worker.mjs:762-773），偏好写入的意图判定会被群里其他伙伴的文字触发；现有不存原话的 `note` 通道没有对 Main 开放的字段。
- **一会话一活动请求**：同一 lane 在 Main 侧没有 `session-queue`（只认 sessions），连续 submit 会在核心里排队（核心允许多条 queued 顺序执行），与「Desktop 每会话最多一条活动请求」的约定不同；侧边追问的做法是忙时直接拒绝。
- **worker 状态只增不删**：`readOnlySessions`/`subagentScopes` 不清理；`register` 若误带 `readOnly` 或 `subagents`，同一 worker 生命周期内无法撤回。`register` 的 `workspace.id` 一旦绑定不可换（与 D2「建群后不能换工作区」一致）。
- **权限档来源变化**：现有 `writeMode` 存在会话条目上、改档后 `reconsiderApprovals` 重判；lane 若按伙伴页实时取档，`save-partner` 不会触发等待中审批的重判。
- **伙伴删除**：`partnerOf` 取不到时普通会话按「Flower」继续（规范 3246）；lane 失去身份与 `modelRef` 后同样会退回全局模型、无身份提示，需另行处理成员失效。
- **会话数量与驱逐**：群 × 成员数的 lane 数会增加 `<sessions>` 文件与核心缓存条目（LRU 256），驱逐只释放内存、语义不变；但 `recoverFirstSessions` 的 `known`（main.mjs:898-903）只含 sessions/sideChats/deletions——若 lane 也走首发意图标记，需要纳入，否则会被当成待恢复会话。
- **关窗与更新等待**：`pendingWork()` 用 `activeRequests.size`，lane 运行会计入关窗确认与更新等待，而 `backgroundRows` 不列 lane，用户在右栏找不到可停止的任务。
