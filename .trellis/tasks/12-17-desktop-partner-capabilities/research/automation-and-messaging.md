# Research: 自动化现状、伙伴对话构成与伙伴间通信

- **Query**: 摸清自动化（数据/调度/建会话/模型权限/通知/表单/IPC/删除与关闭/记忆）、伙伴对话的构成与注入路径、伙伴间通信现状、worker 工具注册与 hostCall、限流与安全，为「伙伴的自动化」「伙伴互发消息」做规划
- **Scope**: internal（`apps/desktop/workbench/`、`packages/agent-runtime/`、`.trellis/spec/flower-desktop/`）
- **Date**: 2026-12-17

路径缩写：`wb/` = `apps/desktop/workbench/`，`ar/` = `packages/agent-runtime/src/`。

---

## 1. 自动化

### 1.1 数据结构与存储

- 文件：`<资料>/local-workbench/automation.json`，结构 `{ plans: [], runs: [] }`（`wb/main.mjs:342-343`，`wb/automation.mjs:82`）。
- 计划字段（`planInput`，`wb/automation.mjs:14-46`）：`workspaceId`、`title`（≤120）、`prompt`（≤16000）、时间字段（见 1.2）、`writeMode`（`read|auto|full`，`wb/permissions.mjs:7`）、可选 `skill`（`/^[a-z0-9][a-z0-9-]{0,63}$/`）、可选 `notify: { channel, when: "always"|"failure" }`。保存时另加 `id`、`enabled`（默认 true）、`cursor`（最近已处理的时刻）（`wb/automation.mjs:249`）。
- **没有** 模型字段、伙伴字段、会话复用字段；`planInput` 是白名单，多余字段会被丢弃（`wb/automation.mjs:37-45`）。
- 执行记录（`newRun`，`wb/automation.mjs:48-64`）：`id`（**同时就是会话 ID**，`wb/automation.mjs:305`）、`plan`、`workspaceId`、`title`、`prompt`、`writeMode`、`skill?`、`notify?`（按开始时快照）、`at`、`trigger`（`scheduled|manual`）、`status`，结束后加 `result`（≤240 字）、`request`、`push`。
- 状态：活动 `queued|starting|running|cancelling`；终态 `succeeded|failed|denied|cancelled|interrupted|missed`（`wb/automation.mjs:8-9`）。
- 上限：计划数**无上限**；每个计划保留已结束记录 50 条，未结束的不删（`wb/automation.mjs:12`、`101-111`）。读盘时旧 `ask` 权限档迁为 `auto` 并落盘（`wb/automation.mjs:156-161`）。

### 1.2 调度

- 频率：`daily|weekly`（`time`、`weekday`）、`interval`（`every` ∈ 5…720 分钟且整除一天，`wb/automation-schedule.mjs:7`）、`cron`（五段，两次至少相隔 5 分钟，`wb/automation-schedule.mjs:62-82`）；全部按本机钟点（`wb/automation-schedule.mjs:1-4`、`192-214`）。
- 驱动：Main 初始化完成后 `automation.load()`，再 `setInterval(tick, 10_000).unref()`（`wb/main.mjs:1058-1062`）。`tick` = `settleOld` + `drain`（`wb/automation.mjs:238-241`）。
- `available()` = `initialized && model && !exiting && !updateRestarting`（`wb/main.mjs:345`），**依赖全局当前模型**。
- 错过怎么办（`settleOld`，`wb/automation.mjs:133-148`）：每个启用计划只看「最近一次到期时刻」，晚于 `cursor` 才处理；若是启动时、钟点无效（夏令时）、上一次仍在运行、或已过 60 秒以上，记一条 `missed`（原因「应用在这个时刻无法启动任务。」/「上一次任务尚未结束。」），**不补跑**、只留最近一次。界面说明「按本机时间在 Flower 运行时执行。关闭或休眠期间错过的最近一次会留记录。」（`wb/index.html:957`）。
- 应用关着：不运行。Windows 打包版关窗口时若托盘可用则只隐藏窗口，应用继续运行，自动化照常（`wb/main.mjs:6573-6578`，托盘只在 `packagedWindows` 时创建 `wb/main.mjs:6539-6560`）；其它平台 `window-all-closed` 即退出（`wb/main.mjs:6690-6693`）。
- 启动恢复：读盘时把未结束的运行按会话记录文件回读终态，取不到记 `interrupted`「上次运行已中断。」（`wb/automation.mjs:162-169`；`recoverAutomation` `wb/main.mjs:1285-1293`）。
- 派发 `drain`（`wb/automation.mjs:190-230`）：串行地把 `queued` 改为 `starting` 并 `await launch()`；`launch` 在**请求被运行时接受**时就返回，所以多个计划的运行会**并发执行**，只是逐个启动。
- `runNow`：同一计划有未结束运行时拒绝（`wb/automation.mjs:271-283`）。

### 1.3 每次运行如何建会话

`launchAutomation`（`wb/main.mjs:1259-1275`）：
1. `serializeTaskChange` 内执行，先 `requireWritableWorkbench()`、`approveWorkspace(root)` 核对工作区身份。
2. `addAcceptedSession({ id: run.id, title: run.title, workspace, writeMode: run.writeMode, automation: true })` —— **每次运行新建一个会话**，ID = 运行 ID，标题 = 计划名，带 `automation: true` 标记；不复用会话（`wb/main.mjs:1268`，`addAcceptedSession` `wb/main.mjs:3753-3761`）。
3. `persistChange` 后 `submitRequest(run.id, { input: run.prompt, skill: run.skill })`（`wb/main.mjs:1271`）。
- 会话归属：普通 `workbench.sessions` 条目（进侧栏），没有 `partner` 字段。
- 结束：终态事件里 `automation.finish(session, status, result, requestId)`（`wb/main.mjs:2763-2775`）；成功且没人在看、无排队/子代理/后台命令时自动归档 `archived + autoArchived`、不提醒（`archiveAutomation` `wb/main.mjs:2644-2660`、`2749-2755`）；被挤出 50 条记录的自动归档会话随后由 `pruneAutomationSessions` 删除（`wb/main.mjs:3854-3889`）。

### 1.4 模型与权限

- 模型：会话没有 `partner`，`getSessionRuntime` 的 `partnerFrame(session)` 为空（`wb/main.mjs:2943-2950`），worker 用全局 `model`（`wb/worker.mjs:1046-1051`、`1127`）。计划无法指定模型。
- 权限：`run.writeMode` 写到会话，`authorizeTool → permissionDecision(owner)` 按 `owner.writeMode` 裁决（`wb/main.mjs:1588-1612`、`2444-2456`）。`auto` 档下非只读命令/MCP 会 `ask`：有 AI 自动审核时先审（`wb/main.mjs:2460-2496`），否则在该会话出审批卡并 `remind`，**无超时**，无人处理就一直等（`wb/main.mjs:2497-2539`）；窗口销毁时直接 `deny`（`wb/main.mjs:2497`）。
- 子代理范围：`subagents: session.automation ? "inline" : "full"`（`wb/main.mjs:2948`），inline 时 `modes` 只有 `foreground|async`，没有 `background`（`wb/worker.mjs:276-285`）。
- `ask_user_question` 对自动化会话照常提供（`wb/worker.mjs:1196-1200`），需窗口存在（`wb/main.mjs:2861`）。

### 1.5 通知（钉钉等）

- 渠道：`<资料>/notify-channels.json`，`safeStorage` 加密地址与密钥，平台由 Webhook 主机名识别：企业微信/飞书/钉钉（`wb/automation-notify.mjs:48-54`、`171-329`）。
- 触发：`createAutomation({ settled })` 在运行从活动态转终态并保存后调用（`wb/automation.mjs:116-117`）→ `pushRun`（`wb/main.mjs:2669-2689`）。只推 `succeeded|failed|denied|interrupted`（`wb/main.mjs:340`），`when: failure` 时不推成功。内容为计划名、状态、工作区名、开始时刻、最后一轮回复正文（`indexedTurns` 取 `run.request` 那一轮的 `text`，取不到用 `run.result`）。
- 钉钉：Markdown，固定落款「——来自 Flower 自动化」，按字节截断（`wb/automation-notify.mjs:115-121`、`12`），加签放在 URL（`wb/automation-notify.mjs:152-159`）。失败只记 `run.push` 和日志，不重试（`wb/main.mjs:2683-2688`）。
- 另有窗口不在前台时的系统通知：非自动归档的终态走 `noticeTerminal`（`wb/main.mjs:2749-2755`）。

### 1.6 自动化页表单与 IPC

- 表单 `#automation-form`（`wb/index.html:971-1033`）：计划名称、工作区（下拉 + 选择目录）、任务（textarea ≤16000）、技能、频率分段（每天/每周/间隔/Cron）、星期、本机时间（时/分）、间隔、Cron、权限（只读/自动编辑/完全访问，默认只读 `wb/ui/workbench-automation.js:461`）、推送渠道 + 时机。提交体见 `wb/ui/workbench-automation.js:1349-1363`。另有模板库 `templateGroups`（`wb/ui/workbench-automation.js:55-…`）、预览接下来 3 次（`automationPreview`，200ms 防抖，`wb/ui/workbench-automation.js:412-432`）。
- IPC（`wb/preload.cjs:95-106`，Main `wb/main.mjs:4477-4535`）：`automation-state`、`automation-skills`、`save-automation`、`enable-automation`、`remove-automation`、`run-automation`、`cancel-automation`、`automation-preview`、`notify-channels`、`save-notify-channel`、`remove-notify-channel`、`test-notify-channel`。推送 `automation-changed`（`wb/main.mjs:350`）。
- 右栏「后台任务」把执行记录合进列表，可取消（`backgroundRows` `wb/main.mjs:1174-1206`；UI `wb/ui/background-tasks.js:124`）。

### 1.7 删除工作区 / 关闭

- 移除工作区（`manage-sidebar` delete 分支 `wb/main.mjs:3966-4016`）：要求工作区内无运行/排队会话、无子代理、无进行中的群聊；删会话、删群（`groupChat.removeWorkspace`）。**不处理自动化计划**：计划保留，之后派发时 `automationWorkspace` 抛「这项自动化的工作区已移除，请重新选择。」，该次运行记 `failed`（`wb/main.mjs:1253-1257`、`wb/automation.mjs:212-217`）；`runNow`/`savePlan` 同样拒绝（`wb/automation.mjs:245`、`274`）；右栏显示「工作区已移除」（`wb/main.mjs:1186`）。
- 删除计划只删计划，不动执行记录和已有会话（`wb/automation.mjs:265-270`）。
- 退出：`will-quit` 中 `clearInterval(automationTimer)`、`automation.close()`（中止正在启动的运行）（`wb/main.mjs:6698-6700`，`wb/automation.mjs:329-332`）；工作进程退出时所有活动请求的会话 `automation.finish(..., "interrupted", "工作进程已关闭。")`（`wb/main.mjs:2806-2807`）。

### 1.8 自动化会话与记忆（核对「不生成摘要」）

确认：自动化会话**不生成摘要、不自动归纳、不能写记忆**，但**可被搜索/读取原文**。
- 不入摘要队列：启动扫描 `!owner.automation`（`wb/main.mjs:1075`）、终态 `summaries.touch` 只对非自动化（`wb/main.mjs:2756-2762`）、`summarizeSession` 首行返回（`wb/main.mjs:2017`）、整理以前会话跳过（`wb/main.mjs:2095`）。自动归纳在摘要之后进行（`wb/main.mjs:2005-2007`），因此同样不发生。
- 不能写：Main `memoryCall` 对 `owner.automation` 拒绝 save/update/forget（`wb/main.mjs:2154`）；worker `spokenTexts` 对 `subagentScopes === "inline"` 返回「自动化运行只能查看记忆。」（`wb/worker.mjs:821`）。
- 可读：`searchMemory`/`readMemory` 的候选只按 `memoryReach` 过滤，不排除自动化会话（`wb/main.mjs:2200-2217`、`2243-2256`、`2274-2299`），无摘要时按原文匹配/返回最近几轮原文。

---

## 2. 伙伴对话的构成

### 2.1 标记字段

- 会话/草稿上的 `partner: <伙伴 ID>`（`enterDraft` `wb/main.mjs:3740-3742`；读盘校验 `wb/main.mjs:995-996`）。伙伴本体存 `<资料>/local-workbench/partners/index.json`，字段 `id,name,intro,persona,writeMode,model?,template?,avatar,createdAt,updatedAt`，上限 30 位（`wb/partners.mjs:8`、`36-55`、`98-110`）。
- `partnerOf(owner)`：取不到伙伴就当普通会话（`wb/main.mjs:724-726`）；`partnerChats(id)` 按 `entry.partner === id` 过滤所有会话（`wb/main.mjs:4826-4830`）。
- 打开伙伴对话：`open-partner-chat` 取最近一条未归档的伙伴对话，否则 `enterDraft(workspace, partner.writeMode, partner.id)`（`wb/main.mjs:4924-4948`）。

### 2.2 模型 / 权限 / 身份的注入路径

- **权限**：创建草稿时把 `partner.writeMode` 复制到会话 `writeMode`（`wb/main.mjs:3639`、`4946`），之后按会话自己的档裁决、可在会话里改（`set-write-mode` `wb/main.mjs:3384-3400`）。群聊 lane 例外：`laneOwner` 每次取伙伴**当前**的 `writeMode`（`wb/group-chat.mjs:790-813`）。
- **模型（Main）**：`partnerTarget(partner)` → `modelFor(partner.model)`，模型已不在模型库时为空、回落全局模型（`wb/main.mjs:759-766`）。`partnerFrame(owner)` 生成 `{ partner: {id,name,intro,persona}, modelRef? }`（`wb/main.mjs:773-781`），随 `register` 帧下发：首条消息 `submitFirst`（`wb/main.mjs:6110-6115`）、之后每次 `getSessionRuntime`（`wb/main.mjs:2943-2950`）、群 lane `laneRegistration`（`wb/main.mjs:789-797`）。界面模型选择器因 `state.partnerModel` 锁定（`wb/main.mjs:858-879`）。审批的 AI 审核也按伙伴模型（`reviewTarget` `wb/main.mjs:1627-1637`）。
- **模型（worker）**：`register` 帧经 `partnerProfile` 校验存入 `sessionProfiles`（`wb/worker.mjs:790-811`、`1571-1582`）；每次授权 `wanted = role?.model ?? profile?.modelRef`，在模型库找到才用（`wb/worker.mjs:1047-1054`），经 `streamModel` 的 `route.ref` → `model` 帧 `modelRef` → Main `gateway` 用 `modelFor(modelRef)`（`wb/worker.mjs:717`、`wb/main.mjs:2823-2826`）。伙伴派的子代理没选模型时沿用伙伴模型（同 `wb/worker.mjs:1046`）。
- **身份**：`composePrompt` 的【伙伴身份】段（名字、简介、人设），位于固定前缀之后（`wb/worker.mjs:196-205`）；群聊另加 `groupPrompt`（`wb/worker.mjs:206`、`89-94`）；记忆段 `memoryPrompt(view, workspaceId, partnerId)` 带伙伴笔记，工具指引换 `partnerMemoryGuide`（`wb/worker.mjs:207`、`1245`，`wb/memory-tools.mjs:27`、`68`）；`memory` 工具带 `{ partner: true }`（`wb/worker.mjs:1212`）。子代理与侧边追问不带身份（`wb/worker.mjs:1248-1249`、`791`）。
- 伙伴记忆范围：可搜/读本工作区 + 自己在其它工作区的对话（`memoryReach` `wb/main.mjs:2200-2201`），可写自己的笔记（`wb/main.mjs:2155-2163`）。

### 2.3 删除伙伴后

`remove-partner`（`wb/main.mjs:4898-4910`）：删目录条目与头像（`wb/partners.mjs:241-249`）、从所有群移出并退役其 lane（正在说的先停，`wb/group-chat.mjs:1272-1294`）、`memory.removePartner` 删笔记。和它的私聊会话**保留 `partner` 字段**，`partnerOf` 取不到后按普通会话处理：全局模型、无身份、署名 Flower（`wb/main.mjs:995`；spec `workbench-contracts.md` 伙伴节第 47、84 行）。

### 2.4 若自动化「以伙伴身份运行」，现有代码的接入点

| 位置 | 现状 | 影响 |
|---|---|---|
| `wb/automation.mjs:14-46` `planInput` / `48-64` `newRun` | 字段白名单，无 `partner` | 需加字段并在运行快照里带上 |
| `wb/main.mjs:1268` `launchAutomation` → `addAcceptedSession` | 只写 `automation: true` | 会话带上 `partner` 后，`getSessionRuntime` 的 `partnerFrame` 会自动注入身份与模型（`wb/main.mjs:2949`） |
| `wb/main.mjs:345`、`6081` | `available()` 与 `submitRequest` 要求**全局** `model` | 伙伴有固定模型但全局未配置时仍不能跑 |
| `wb/main.mjs:4484-4503` `save-automation` | 校验工作区、技能、渠道 | 需校验伙伴存在 |
| `wb/ui/workbench-automation.js:442-470`、`1351-1363`；`wb/index.html:971-1033` | 无伙伴选择 | 表单/模板 |
| `wb/main.mjs:4826-4830` `partnerChats`、`4924-4948` `open-partner-chat`、`741-752` `sidebarPartners`、`1993-2001` `scheduleTidies` | 按 `partner` 字段收集全部会话 | 带 `partner` 的自动化会话会算进伙伴的对话数/最近活动；失败（不自动归档）的运行会被 `open-partner-chat` 当成「最近一条未归档对话」打开 |
| `wb/main.mjs:2200-2201` `memoryReach` | 伙伴可读自己全部工作区的对话 | 自动化会话将进入伙伴的跨工作区可读范围 |
| `wb/main.mjs:2017/2095/2154`、`wb/worker.mjs:821` | 以 `automation`/`inline` 排除摘要与写记忆 | 仍按自动化处理；伙伴笔记写入也会被 `2154` 挡住 |
| `wb/main.mjs:4898-4910` `remove-partner` | 不知道自动化计划 | 删伙伴后引用它的计划如何处理需定 |
| 权限 | 计划自带 `writeMode` | 与伙伴 `writeMode` 的关系需定（lane 用伙伴当前档，私聊用复制值） |

---

## 3. 伙伴之间通信的现状

### 3.1 群聊里伙伴如何「看到」别人

- 每位成员在每个群有一条隐藏会话 lane（不进 `workbench.sessions`），带伙伴身份与群说明登记（`wb/group-chat.mjs:63-89`、`168-178`；Main `submit` 回调 `wb/main.mjs:446-461`）。
- 拼提示：`unseen(messages, member.seen, partner)` 取该成员上次被问后的用户消息与其他成员已说完的发言，首次取最近 20 条（`wb/group-turns.mjs:132-144`）；`turnInput` 排成「名字：内容」行，单条 4000 字、合计 12000 字截断，末行写被问原因（点名/@所有人/接力/开放接话，`wb/group-turns.mjs:146-182`）。系统提示 `groupPrompt` 要求「没有要补充的只回复 NO_REPLY」、需要别人接手写「@名字」（`wb/worker.mjs:89-94`）。
- 调度：`createRound` 按 @ 点名 / @所有人 / 开放接话排队（`wb/group-turns.mjs:47-65`）；`advance` 逐个提交、`settleLane` 在 lane 终态时取 `finalReply` 贴回群里，回复中 @ 到的成员插到队首（relay）（`wb/group-chat.mjs:240-280`、`363-392`；`wb/group-turns.mjs:100-112`）。上限：每条用户消息最多 3 圈、10 条发言（`wb/group-turns.mjs:4`）。群 ≤10 个、成员 2–6（`wb/groups.mjs:7`）。
- 分工交接：负责人以计划消息只读运行，用 `propose_division` 提交 1–6 步（`wb/group-turns.mjs:250-341`）；用户开始后 `proceed` 逐步把「原始任务 + 整份计划 + 前面各步交接与改过的文件 + 用户补充」交给该步成员（`stepInput` `wb/group-turns.mjs:490-513`；`wb/group-chat.mjs:560-604`），成员最后一条回复作为交接、`stepFiles` 记文件（`wb/group-chat.mjs:610-635`）。自动判断要不要分工用负责人模型、关推理、10 秒（`judgeDivision` `wb/main.mjs:1705-…`）。
- 群里的交流全部由 **Main 编排**：伙伴本身没有「给某人发消息」的工具，只能在回复文字里写 @名字，由 `mentionsOf` 解析（`wb/group-turns.mjs:23-40`）。

### 3.2 子代理派发与回传（agent-runtime）

- 工具 `subagent`（`ar/subagents.ts:23`、`470-540`）：`action` = `run|capabilities|list|get|wait|stop|steer|follow_up|resume`；`mode` = `foreground|async|background`；`tasks` 并行与 `after` 依赖；`context` = `fresh|fork`。「子代理不能再派子代理」。
- 子→父：`report_to_parent`（`ar/subagents.ts:25`、`907-933`），`progress|question`，每次 ≤4000 字、每次运行 ≤20 条（`ar/subagents.ts:44-46`）。结果在下一轮前以 `flowerSubagentResult` 消息带回（`wb/worker.mjs:1286-…` `deliveredSubagents`）。
- 角色来自 `agents.mjs`（内置 scout/reviewer/worker，`wb/agents.mjs:35-52`），**不是伙伴**；spec 写明常驻的「人」放在伙伴里，不再新建角色（`workbench-contracts.md:3077`）。
- Flower 中**没有** `message_parent` 之类的其它跨代理工具；全仓搜索 `send_message|message_parent|handoff_to|notify_partner|ask_partner` 无结果。

### 3.3 跨会话发消息 / 排队提交入口

- `session-queue.mjs`：**单会话**本机队列，`accept(record, …)` 空闲直接 `submit`、忙时入队（≤20 条），终态后派发队首（`wb/session-queue.mjs:3`、`119-140`、`282-319`）；只由 Main 的渲染层 IPC 调用（`submit`/`approve-plan`/重试等，`wb/main.mjs:6208`、`6254`、`6302`、`6348`）。
- `queue-to-side-chat`：把主会话的一条排队消息改发给它自己的侧边追问，用户手动触发（`wb/main.mjs:4255-4272`）。
- `submitRequest(id, …)` 的全部调用方：自动化（新会话）、队列、目标续轮、修订/重答（同一会话谱系）（`wb/main.mjs:1271`、`5739`、`5863`、`6079-6102`）；它经 `getSessionRuntime → findSession` 要求目标是已登记的会话（`wb/main.mjs:2942-2943`）。
- 群 lane 的 `runtime.call("submit")`（`wb/main.mjs:455`），侧边追问（`wb/main.mjs:4252`）。
- 结论：**模型侧没有任何能把消息投到另一个会话/伙伴的入口**；所有跨会话投递都是 Main 内部编排（群聊、自动化、侧边追问）。worker 能请求 Main 的只有固定的 hostCall 种类（见 4.2）。

### 3.4 一个伙伴在私聊里触发另一个伙伴干活的最短路径

- 现有产品路径：用户把两位伙伴拉进同一个群（≥2 人），在群里 @ 对方；或用户自己去另一位伙伴的私聊发消息。私聊里的伙伴只能派 `subagent` 角色（非伙伴），无法点名伙伴。
- 现有代码里可复用的最短链路（描述现状，不含取舍）：worker 新工具 → `hostCall(kind)` → `runtime-host` 转发 → Main 处理函数 → 找/建目标伙伴的会话（`partnerChats` / `addAcceptedSession({ partner })`）→ `queue.accept` 或 `submitRequest`；结果回传则需监听目标会话的 `terminal` 事件（同自动化 `wb/main.mjs:2763-2775` 或群聊 `settleLane` 的做法）并读取 `finalReply`（`wb/group-turns.mjs:221-240`）。另一条现成形态是群 lane：`laneRegistration` + `runtime.call("submit")` 已能以某伙伴身份在某工作区跑一轮（`wb/main.mjs:446-461`、`789-797`）。

---

## 4. 工具注册与 hostCall

### 4.1 worker 里给模型的工具

在 `createAgentRuntime({ authorize })` 中按每次授权组装（`wb/worker.mjs:1128-1256`）：
- 工作区：`list_workspace`、`inspect_excel`、`analyze_excel`、`write_report`（`wb/workspace.mjs:1171-1227`）
- 文件：`read_text_file`、`search_files`、`find_files`、`edit_file`、`write_file`（`wb/file-tools.mjs:616-827`）
- 命令：`run_command`、`command_job`（`wb/worker.mjs:596-660`，侧边追问不给）
- `ask_user_question`（`wb/ask-user.mjs:59`；只读与子代理不给）
- `submit_plan`（计划消息，`wb/plan-tool.mjs:6`）/ `propose_division`（群负责人拟分工，`wb/group-turns.mjs:250`）
- `update_todos`、`update_goal`（目标轮，`wb/goal-tools.mjs:6-7`）
- `memory`（记忆开启且非子代理，`wb/memory-tools.mjs:7`）
- `read_web_page`、`web_search`（`wb/worker.mjs:469`、`505`）、`browser`（主会话且非群 lane，`wb/worker.mjs:551`）
- 本地扩展工具（`local-extensions.mjs:379`）、`skill`（`wb/skills.mjs:694`）、MCP 工具（`wb/worker.mjs:416`）
- 运行时提供：`subagent`（父会话登记了 `subagents` 策略时）、`report_to_parent`（子会话）（`ar/subagents.ts:23-25`）
- 过滤：只读角色去写工具；计划消息隐藏 `edit_file|write_file|write_report|run_command|command_job`（`wb/plan-tool.mjs:10`，`wb/worker.mjs:1193-1194`）。

### 4.2 hostCall 模式

- worker：`hostCall(kind, fields, signal)` 发 `{kind, id, ...fields}`，等同 id 回帧，取消时发 `cancel-host-call`（`wb/worker.mjs:372-391`）。业务封装都先取 `running.get(session)` 附上 `requestId/runId`（如 `memoryCall` `wb/worker.mjs:769-780`、`goalCall` `755-759`、`commandTools.call` `596-603`）。回帧白名单：`mcp-tools-result|mcp-call-result|web-result|shell-result|shell-job-result|goal-result|memory-result`（`wb/worker.mjs:1539-1551`）。
- Main 侧 `runtime-host.mjs`：`child.on("message")` 的 switch 把 `mcp-tools|mcp-call|web|goal|memory|shell|shell-job` 交给 `hostRequest(frame, "<kind>-result", handler)`（`wb/runtime-host.mjs:108-124`、`272-295`），处理函数由 `createRuntimeHost({...})` 参数注入（`wb/runtime-host.mjs:16-41`；Main 注入处 `wb/main.mjs:2851-2861`）。
- Main 处理函数惯例：核对会话归属与 `isCurrentRun(frame)`（`wb/main.mjs:1490-1493`；例 `goalCall` `1919-1926`、`memoryCall` `2140-2160`）。
- 新增一个需要 Main 的工具大致要改：① worker 定义工具并在 `authorize` 的 `tools` 组装处按会话类型（主会话/子代理/侧边追问/计划/群 lane/自动化）挂载，必要时在 `composePrompt` 加说明；② worker 回帧白名单加 `<kind>-result`；③ `runtime-host.mjs` switch 加 case 与参数；④ Main 实现处理函数并传入 `createRuntimeHost`；⑤ 界面 `wb/ui/agent.js:62-90` `toolActions` 文案、`1324-1334` `plainTargets`，`wb/tool-display.mjs` `describeToolCall` 目标显示；⑥ 若有写副作用考虑 `planHiddenTools`；⑦ spec `workbench-contracts.md` 与测试。

---

## 5. 限流与安全

- **全局并发**：无跨会话的并发上限或费用预算（`main.mjs` 无相关逻辑；`usage-ledger.mjs` 只记账）。运行时每个会话内请求串行（`ar/index.ts` 队列）。
- 局部上限：子代理每父会话并发 ≤4（可设 1–4）、单批超时 10/30/60/120 分钟、一次 ≤8 个（`wb/agents.mjs:27`、`156-164`；`ar/subagents.ts:27-34`、`438-440`）；群每轮 3 圈/10 条（`wb/group-turns.mjs:4`）；自动化每计划同时 1 个运行、最短间隔 5 分钟；会话排队 ≤20（`wb/session-queue.mjs:3`）；目标模式可设 tokens 预算 1 万–1 亿，轮数不限（`wb/goal-mode.mjs:6-32`）。
- 关窗确认：`pendingWork()` = 活动请求（含自动化与群 lane 的请求）+ 手动压缩 + 首发 + 后台命令 + 未暂停的排队消息（`wb/main.mjs:676-684`）；群聊轮次在两位发言之间的空档不计。摘要/伙伴笔记整理不计（`wb/main.mjs:365-376`）。
- 停止覆盖：会话 `cancel`（群 lane 上的取消停整轮，`wb/main.mjs:6420-6432`）；`stop-group`（`wb/main.mjs:4125-4128`）；`cancel-automation`（排队直接取消，运行中改 `cancelling` 再 `abortAutomation`，`wb/automation.mjs:284-295`、`wb/main.mjs:1277-1283`）；右栏 `cancel-background-task`（会话请求）与自动化行（`wb/main.mjs:4462-4470`；`wb/ui/background-tasks.js:124-126`）；子代理 `subagent-control`；后台命令 `stop-shell-job`。没有「全部停止」。
- 安全边界：IPC 只接受主窗口主框架（`currentWindow` `wb/main.mjs:2917-2938`）；worker 只能通过固定 hostCall 种类请求 Main；权限裁决在 Main（`permissions.mjs` 档位表 `wb/permissions.mjs:21-27`），子代理按父会话裁决（`wb/main.mjs:2446-2449`）；群 lane 权限取伙伴当前档、「本群内允许」记在群上（`wb/group-chat.mjs:785-813`）。

---

## 6. 对规划的影响

### 可复用

- 自动化框架（计划/记录/调度/错过记录/恢复/推送/自动归档）可直接扩字段；建会话走 `addAcceptedSession` + `submitRequest`，只要会话带 `partner`，`partnerFrame` 就把伙伴身份、模型、笔记注入，worker 侧无需改。
- 群 lane 是「以伙伴身份、在指定工作区、不进侧栏地跑一轮并取回最终回复」的现成形态（`laneRegistration` + `runtime.call("submit")` + `settleLane` + `finalReply`）。
- 子代理的 `report_to_parent`/`steer`/`wait` 是现成的「代理间消息 + 等待结果」语义，但只限父子、角色不是伙伴。
- hostCall 通道与 `isCurrentRun` 校验是新增「发消息给伙伴」类工具的标准路径。
- 推送渠道（钉钉等）可复用于伙伴自动化的结果通知。

### 关键约束与风险

- **循环互发**：现有防循环只在群聊（3 圈/10 条）与子代理（不能再派）里；跨会话投递没有任何深度/次数/去重机制，A→B→A 可无限续。
- **权限越级**：私聊会话的 `writeMode` 是创建时复制值，lane 取伙伴当前值，计划自带值——三种来源并存；若 A（只读）能让 B（完全访问）干活，等于绕过 A 的档位。现有审批归属以「发起会话」为准（`findOwner`/`permissionDecision`），跨会话后审批出现在哪个会话需定。
- **无人值守审批**：自动化遇到 `ask` 会无限等待，无超时；托盘隐藏时窗口未销毁，卡会一直挂着。
- **费用失控**：没有全局并发/预算；每次自动化运行新建会话且并发执行；伙伴互发会叠加。只有目标模式有 tokens 预算可借鉴。
- **会话膨胀与伙伴列表污染**：每次运行一个新会话；带 `partner` 后会进 `partnerChats`、侧栏伙伴排序、`open-partner-chat` 的「最近对话」与伙伴的跨工作区记忆范围。
- **记忆**：自动化会话不摘要、不能写（含伙伴笔记），但会被搜/读原文；伙伴自动化若期望积累笔记，与现有 `owner.automation` 拦截冲突。
- **全局模型依赖**：`available()` 与 `submitRequest` 都要求全局模型，即使伙伴有自己的模型。
- **生命周期**：删伙伴、删工作区都不会处理自动化计划；需要定义引用失效时的行为。

## Related Specs

- `.trellis/spec/flower-desktop/frontend/workbench-contracts.md`：「本机排队消息与插话」(133)、「子代理接入」(605)、「自动化：间隔与 Cron、模板库、自动归档与推送」(1974)、「子代理可配置」(3071)、「记忆」(3159)、「伙伴：目录、伙伴对话、模型与笔记」(3324)、「伙伴群聊」(3432)、「伙伴群聊分工」(3529)。
- 相关测试：`apps/desktop/testing/automation*.test.mjs`、`partners-desktop.test.mjs`、`group-chat-desktop.test.mjs`、`group-division-desktop.test.mjs`、`partner-group-journey-desktop.test.mjs`、`session-queue.test.mjs`、`queue-side-chat.test.mjs`、`subagents.test.mjs`。

## Caveats / Not Found

- 未逐行核对 `ar/index.ts` 的会话队列实现，只确认存在单会话 `queued` 串行（`ar/index.ts:346-413`、`810-824`）。
- `judgeDivision` 的完整实现未展开，只引用其模型选择（`wb/main.mjs:1705-1706`）。
- 未发现任何跨会话消息工具、全局并发上限或费用预算（已搜索确认）。
