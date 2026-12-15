# 会话、模型、权限与提示词链路（2026-12-15 只读核对，HEAD adf82ba4）

路径相对 `apps/desktop/workbench/`。

## 会话元数据
- `workbench` 缺省 `main.mjs:272-281`；草稿只在内存 `drafts`（:283），`firstSends`（:285）。
- 会话字段：`id, title, workspace, writeMode, createdAt, activeAt`，可选 `pinned, archived, autoArchived, muted, automation, planMode, goal, goalDraft, toolAllows, queue, queuePaused, attachments(草稿), titlePending`。
- `record()`（:992-1005）写 `workbench.json`；`persistChange`（:3018-3028）失败回滚；`loadLocal()`（:728-858）按 `...entry` 展开，未知字段（如 `partner`）重启后保留，只规范 `writeMode/planMode/goal/goalDraft/toolAllows/queue`（:773-787）。
- 新建：`enterDraft(workspace, writeMode)`（:3030-3036）；调用方 `choose-workspace`（:2940，`selectedWriteMode()`）、`new-session`（:3080-3088，复制上一条的工作区与权限档）、`manage-sidebar` create（:3216，`members[0]?.writeMode ?? draftWriteMode`——会继承伙伴对话的档）。
- 首条：`submit`（:5113-5177）→ `submitFirst`（:5069-5111：`saveFirstIntent`、`register`、`submit first`、`promoteDraft` :3072-3078 → `addAcceptedSession` :3043-3051，同一对象从草稿移入 `sessions`，草稿上的字段随之带过去）；也可能在 worker `queued` 事件里提升（:2081-2084）。
- 列字段新建会话的地方（要带 `partner`）：自动化 `launchAutomation`（:1029）、修订 `apply-session-revision`（:4660、:4694-4699）、崩溃恢复 `first-session.mjs`（`saveFirstIntent` :28-33 只存 `{id, workspace, writeMode}`，`recoverFirstSessions` :82-110）。
- **已有缺陷**：`first-session.mjs:7` 的 `writeModes` 没有 `"full"`，完全访问的草稿首条中断后不会恢复（:98）。
- `state()`（:658-722）会话行 = `sessionView(owner)`（:610-620：`{id,title,workspaceId,workspace,path,attachments}`）加 `createdAt, activeAt, pinned, archived, muted, awaitingWrite, awaitingAnswer, busy, indicator`；行里没有 `writeMode`、`automation`；当前会话的 `writeMode: selectedWriteMode()` 在顶层；`draft`、`draftIds`；全局 `model, modelSettings, modelServices`。

## 权限档
- `writeModes/storedWriteMode`（:167-168，缺省 auto、未知 read）；`selectedWriteMode()`（:1164-1170）；`set-write-mode`（:2689-2713）。
- **不下发 worker**：`register` 只带 `{session, workspace, subagents}`（:2311-2315、:5075），侧边追问加 `readOnly`（:3308）。Main 自己执行：`permissionDecision`（:1312-1326）→ `evaluatePermission`（`permissions.mjs:16-18`）；`authorizeTool`（:1863+）；`mcpTools`/`warmMcp` 在 read 档不给 MCP（:1390-1400）。

## 模型
- 顶层会话现在只有全局模型（规范「主会话不带 `modelRef`」）。全局：`library`（:293）、`refreshModel`（:2245-2248）、`choose-model` 等（:2457-2475）→ `applyLibrary`（:2267-2281）→ `syncRuntimeModel`（:2255-2265，`configure {model, models}`）；`requireModelChange`（:2250）有请求时拒绝。
- worker：`init`（`runtime-host.mjs:311`，Main `prepare()` :2065-2075）、`worker.mjs:906-912`、`configure`（:1429-1431），`models = modelChoices(frame.models)`（:254-261）。
- 子代理换模型：`authorize`（`worker.mjs:936-943`）按 `role.model` 找 `choice`，`grant.model = choice?.model ?? model`（:1014），`streamModel(…, route)`（:642-672，`model` 帧带 `modelRef`）→ `runtime-host.mjs:162-190` → Main `gateway`（:2189-2219，`modelRef ? modelFor(modelRef) : 全局`）；`modelFor`（:500-508，报错文案写的是子代理）。
- **给顶层会话自己的模型的最小路径**：`register` 帧带 `modelRef`（:2311-2315、:5075）→ worker `register`（`worker.mjs:1440-1446`）存进按会话的表 → `authorize` 里 `choice` 取 `role?.model ?? 该会话的模型`；`gateway`、`usageSource`、用量记账不用改。`register` 在每次提交、读历史、读上下文用量、压缩前都会重发（`getSessionRuntime` :2306-2317），值保持最新。
- 仍按全局模型判断、要改成按会话实际模型的地方：`requireImageSupport`（:4944-4950）、worker 浏览器截图检查（`worker.mjs:1097`）、`webSearchState().native`（:645）、输入框模型标签（`renderer.js:1781-1797`）、`modelFor` 文案。侧边追问不带 ref（:3308）用全局模型；自动标题、记忆摘要用全局或记忆模型，不变。运行时的上下文用量、压缩、图片输入检查已经按 `grant.model`（`packages/agent-runtime/src/index.ts:503`、`:613`、`:1142`）。
- 用量：`usageSource`（:491-493）、`recordUsage`（:531-544）、`usage-ledger.mjs:116-152`（按「服务、模型、币种」）。

## 系统提示
- `composePrompt(readOnly, notes, role, shell, folders, plan, objective, memory)`（`worker.mjs:152-182`），`authorize` 调用（:1107-1116）。顺序：`basePrompt`（:62-67「你是 Flower 桌面 Agent…」）+ `webPrompt`（:134）→ 命令环境 → `folderNotes`（:190-201）→ 子代理 / 侧边追问 / 主会话（`browserPrompt` + ask_user，:168）→ `memoryGuide` → `planPrompt` → `goalPrompt` →「口径偏好」：个人全局指令、FLOWER.md（:108-131）、`memoryPrompt`。
- 伙伴人设放在主会话分支之后（前缀稳定）；伙伴笔记放在 `memory.notes` 旁边。`personalInstructions`、`memoryView` 是模块级变量（:1432-1435），还没有按会话的提示状态。

## 侧栏与气泡
- `ui/agent.js` `sessionList`（:153-434），每行读 `{id,title,awaitingWrite,awaitingAnswer,pinned,indicator,archived,muted}`（:302），分组读 `workspaceId`（:365）；行结构（:303-316）`session-indicator`（:310、:314）在首位；样式 `ui/components.css:135-174`（隐藏的点保留占位 :144-147）。
- 渲染层 `renderer.js:108-126`、`renderSessions()`（:1109-1160）、`matchingSessions`（:1034-1052）。
- 标题栏 `index.html:246-256`，`renderer.js:1810-1816`。
- 回复气泡的作者写死为「Flower」：`ui/agent.js:1552`（`message()` :1495+），`mark()`（`ui/foundation.js:31-37`）；导出与分享也写死（`conversation-export.mjs:98`、:103、:153-154，`ui/conversation-actions.js:39`、:122、:126）。

## 遍历会话的地方
- 摘要：启动扫描（:851-852）、`summarizeSession`（:1554-1576）、终态 `touch`（:2123-2129）；记忆 `memoryCall`（:1594-1616）、`searchMemory`（:1641-1687）、`readMemory`（:1696-1718）；侧栏搜索（:5269-5281）；`backgroundRows`（:891-990）；`state().interrupted`（:688-692）；`workspaceBusy`（:1210）；自动化归档与清理（:2014-2028、:3157-3176）；`forgetSessions`（:3128-3140）；`cleanDeleted`（:3195）；`getSessionRuntime`（:2314）。
