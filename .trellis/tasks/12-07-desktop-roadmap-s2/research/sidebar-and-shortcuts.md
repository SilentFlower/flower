# Research: 侧栏会话（日期分组、排序、归档、免打扰）与快捷键

- **Query**: 路线图第二节第 2、6 项的现状调研：侧栏会话的数据来源、时间字段、分组排序共存、归档影响面、按会话免打扰；现有键盘处理、应用菜单、输入法约束、候选快捷键与默认快捷键冲突；QoneAgent 参照
- **Scope**: mixed（内部代码为主；Electron 菜单角色加速键取自 electron/electron v45.3.2 源码）
- **Date**: 2026-12-07
- **说明**: 只陈述读到的事实。行号以当前 `v2` 分支工作区为准（任务描述中的「约 N 行」与实际有偏差的，以下按实际行号给出）。

---

## A. 侧栏会话

### A1. 数据来源与渲染链路

| 环节 | 位置 | 事实 |
|---|---|---|
| 持久化文件 | `apps/desktop/workbench/main.mjs:165-169` | `<userData>/local-workbench/workbench.json`；会话记录在同目录 `sessions/<id>.json`（`main.mjs:261` `sessionsDirectory`） |
| 读取 | `main.mjs:431-529` `loadLocal()` | 只校验 `id`（uid 正则）、`workspace.root/id`、`title`（`434-441`）；会话条目以 `...entry` 原样展开（`466-475`），**未知字段会被保留回写**；工作区条目同样整条保留（`442-452`） |
| 写入 | `main.mjs:656-668` `record()`；`1652-1662` `persistChange()` | 整个 `workbench` 对象 `structuredClone` 后 `writeJson`；失败回滚到 `previous` |
| 新会话登记 | `main.mjs:1672-1678` `addAcceptedSession` | `workbench.sessions.unshift(owner)`；分叉/编辑重发/回退也是 `unshift`（`main.mjs:2607-2612`）；自动化每次运行同样 `addAcceptedSession`（`main.mjs:693`） |
| 是否按活动重排 | 全文 grep | **没有**任何按提交/回复把会话挪到前面的代码；`workbench.sessions` 顺序 = 登记先后（新的在前） |
| 下发给渲染层 | `main.mjs:360-370` `sessionView`、`372-428` `state()` | 每个会话只下发 `id, title, workspaceId, workspace, path, attachments, pinned, awaitingWrite, awaitingAnswer, busy, indicator`（`411-423`）；**不含任何时间字段，也不含 `automation` 标记** |
| 渲染层排序 | `apps/desktop/workbench/renderer.js:767-808` `renderSessions()` | `pinnedFirst`（`773`）对会话（`776`）和工作区（`787`）做稳定排序：置顶在前，其余保持 Main 下发顺序 |
| 列表组件 | `apps/desktop/workbench/ui/agent.js:98-316` `sessionList()` | `render`（`207-280`）：`grouped` 为假时平铺 `orderChildren(root, rows.flat())`（`243-247`）；为真时按 `spaces` 顺序建工作区组，组内按 items 顺序（`249-279`） |
| 行结构 | `ui/agent.js:142-155` `managedRow` | 每行 = 会话按钮 + 图钉图标 + 「更多」按钮；右键与「更多」都调 `openMenu`；`row.dataset.pinned`（`229`、`268`）驱动 `style.css:2001` `.managed-row[data-pinned="true"] .sidebar-pin` |
| 组折叠状态 | `ui/agent.js:136-139`、`186-195`、`282-313` | `collapsed`/`searchCollapsed` 两个 Set，按 workspaceId 记；只在内存，搜索态自动展开（`207-210`）；`collapseAll`/`anyExpanded`/`reveal` 只作用于工作区组 |
| 视图切换 | `renderer.js:36-38`、`810-817`、`880-892` | `groupedByWorkspace`；偏好存 `localStorage["flower.desktop.sidebar.view"]`（`"workspace"`/`"session"`） |
| 侧栏折叠 | `renderer.js:35`、`822-833`、`894` | `workbench.dataset.sidebar = "collapsed"/"expanded"`，偏好存 `localStorage["flower.desktop.sidebar.collapsed"]` |
| 会话菜单 | `renderer.js:116-178` `openSidebarMenu` | 选项（`124-130`）：工作区「新建会话」、「置顶/取消置顶」、「重命名」、会话「用 AI 重命名」、「删除会话/移除工作区」 |
| 置顶写入 | `main.mjs:1770` | `manage-sidebar` 的 `pin`：`item.pinned = value`，会话与工作区共用，持久化在 workbench.json |
| 搜索与筛选 | `renderer.js:42-58`、`695-711`、`714-736` | 名称/工作区/路径/状态文字匹配 + 两字起正文搜索；筛选面板状态选项「全部/进行中/待批准/待回答」（`51-56`）和工作区 |

### A1b. 现有时间字段及其位置

| 位置 | 字段 | 说明 |
|---|---|---|
| `workbench.json` `sessions[]` | **无** | 没有 createdAt / updatedAt / lastMessageAt；会话 ID 为 `randomUUID()`（`main.mjs:1665`），不含时间 |
| `workbench.json` `sessions[].queue[]` | `createdAt` | 本机排队消息（`session-queue.mjs:115`、`main.mjs:2970`），只在排队期间存在 |
| `sessions/<id>.json` `requests[]` | `startedAt`、`endedAt` | 类型 `packages/agent-runtime/src/types.ts:255-258`；在 `commit` 时随 `started`/`terminal` 事件写入（`packages/agent-runtime/src/index.ts:493-498`）。排队未开始的请求没有时间；重启补记的中断不写 `endedAt` |
| 同上 `requests[].steers[]` / `steps[]` | `at` / `startedAt`、`endedAt` | `types.ts:208-217`、`221-231` |
| 同上 `subagents[]` | `createdAt`、`endedAt` | `types.ts:94-97` |
| `automation.json` `runs[]` | `at` | `automation.mjs:59-73`；自动化会话 ID 就是 `run.id` |
| 记录文件 stat | `mtimeMs` | Main `indexedSession`（`main.mjs:532-551`）用作正文索引缓存键 |

渲染层能拿到的时间：`history` 行带 `startedAt/endedAt`（`worker.mjs:766-767`，只在打开会话时按会话读取）；右栏后台任务 `at = endedAt ?? startedAt`（`background-tasks.mjs:34`，每会话最近 24 条，`tasksPerSession`）。`loadLocal` 宣告就绪后会后台遍历全部会话 `indexedTurns`（`main.mjs:524-527`），因此 Main 启动后 `bodyIndex` 里已缓存每个会话的 `tasks`（含 `at`）和 `mtimeMs`，但没有下发。

### A2. 日期分组与排序选项：数据是否已有、如何与现有视图共存

**数据层事实**

- 「创建时间」：无持久字段。只能用 `workbench.sessions` 数组顺序近似（新登记在前）；旧会话无法得到精确创建时刻，最接近的是首条请求的 `startedAt`（首条仍在排队时没有）。
- 「最近活动」：可由记录文件 `requests` 推导（最后一条的 `endedAt ?? startedAt`），或用 `mtimeMs`。两者的已知偏差：
  - 运行时恢复时若有未完成请求/子代理或缺 `workspaceId` 会立即 `commit`（`packages/agent-runtime/src/index.ts:488`），打开一个上次中断的会话会改动其文件 mtime。
  - 分叉/编辑重发/回退复制原会话的 `requests`（`session-revision.mjs:111-128`），新会话里的请求时间是原会话的时间。
  - 该值目前不在 `state()` 中，渲染层无法排序。
- 「手动排序」：会话没有拖拽排序。`workbench.sessions` 数组本身由 Main 持久化，可承载顺序；队列有现成的拖动与 Alt+↑/↓ 排序交互（`ui/agent.js:547-551`）。
- 本地日界：现有代码中按本地时间计算钟点的例子是 `automation.mjs:14-25` `latestScheduleSlot`。

**与现有视图共存的现状**

- 现在只有两种视图：平铺（会话）与按工作区分组；置顶在两种视图下都只是「排在前面」+ 图钉图标，**没有单独的「置顶」分区标题**。
- 工作区模式本身已是两层（工作区组 → 会话行），组折叠、全部折叠（`renderer.js:836-848`，只在分组模式显示）、定位当前会话（`renderer.js:851-860`，`render.reveal` 只展开工作区组）都按工作区组设计；日期标题若进入工作区组内部就成三层。
- 工作区本身也有置顶（`renderer.js:787` 对 `spaces` 排序）。

### A3. 归档的影响面（现有代码中依赖 `workbench.sessions` / `state.sessions` 的位置）

| 功能 | 位置 | 与「归档会话」相关的事实 |
|---|---|---|
| 删除会话 | `main.mjs:1755-1827`（spec「删除会话先确认」） | 删除走确认框后立即物理删除，含侧边追问（`dropSideChat`）、子代理子会话（`subagentIds` `1716-1728`）、正文索引、中断标记、后台命令（`1808`）；spec 明确不做撤销 |
| 移除工作区计数 | `renderer.js:123` 与 `main.mjs:1776` | 渲染层用 `state.sessions` 中该工作区的会话数作为 `value`，Main 用 `workbench.sessions` 计数比对，不等则报「工作区的会话数已变化，请重新确认。」——若归档会话只从 `state.sessions` 隐藏而仍在 `workbench.sessions`，两者会不一致 |
| 正文搜索 | `main.mjs:2938-2950` | 遍历 `workbench.sessions`，最多 50 个会话；渲染层再按 `state.sessions` 过滤（`renderer.js:695-711`） |
| 中断横幅 | `main.mjs:396-400`、`524-527`、`2951-2982` | 从 `workbench.sessions` 计算；「全部继续」用 `findSession` |
| 右栏后台任务 | `main.mjs:557-655` `backgroundRows` | 取 `workbench.sessions` 前 60 个或有活动的会话；自动化行按 `run.id` 关联会话；点击行 `selectSession`（`ui/background-tasks.js:65-77`） |
| 自动化 | `main.mjs:684-700`、`1168-1180`、`709-718` | 每次运行新建一个会话（标题 = 计划标题，`automation: true`）；终态回写 `automation.finish` 依赖该会话仍在 `workbench.sessions`；`recoverAutomation` 找不到会话返回 undefined。`state()` 不下发 `automation` 标记，渲染层区分不了自动化会话 |
| 子代理 | `main.mjs:1115-1123`、`790-792` | 子会话不在 `workbench.sessions`，记录在父会话文件 `subagents[].link.childId`；`noticeSubagent` 要求父会话在 `workbench.sessions`（`1116`）；父会话有运行中子代理时 `subagentsBusy` |
| 侧边追问 | `main.mjs:455-464`、`408`；spec「侧边追问会话」 | 独立存 `workbench.sideChats`，按 `parent` 关联，每主会话最多一个；右栏标签按「是否有当前主会话」显示 |
| 完成提醒 | `main.mjs:1165-1167` | `noticeTerminal` 只对 `workbench.sessions` 中的会话触发 |
| 选择会话 | `main.mjs:1697-1712`、`renderer.js:2466-2469` | `select-session` 用 `findSession`（必须在 `workbench.sessions`）；通知点击、后台任务行点击都走它 |
| 渲染层缓存回收 | `renderer.js:1204-1217` | `next.sessions` 变短时，把不在列表中的会话从前进/后退记录、草稿、技能草稿、时间线缓存中删除（按「删除」处理） |
| 关窗确认计数 | `main.mjs:339-347` `pendingWork` | 统计 `workbench.sessions` 的排队消息 |

归档后的查看与恢复入口：**目前不存在**。现有可承载入口的界面事实：侧栏筛选面板（状态选项 `renderer.js:51-56`）、会话菜单（`renderer.js:124-130`）、管理页面板（`ui/management.js:8-17`：models/appearance/instructions/mcp/permissions/update/automation/extensions）。QoneAgent 中 grep `archive/归档` 无实现。

### A4. 免打扰：现有提醒链路

| 环节 | 位置 | 事实 |
|---|---|---|
| 统一入口 | `main.mjs:1065-1072` `remind(session, body)` | 窗口已聚焦则直接返回；否则 `window.flashFrame(true)`，再在 `Notification.isSupported()` 时 `showNotice(会话标题, body, 点击→focus-session)` |
| 系统通知 | `main.mjs:1080-1092` `showNotice` | `new Notification({title, body})`，保存在 `notices` Set 直到 close/failed/click；点击先 `showWorkbench()` 再回调 |
| 调用方 1 | `main.mjs:270` | 提问待回答：`remind(session, "有问题待回答")` |
| 调用方 2 | `main.mjs:1047` | 待批准：`remind(owner.id, "需要你批准…" / "子代理需要你批准…")` |
| 调用方 3 | `main.mjs:1100-1106`（调用在 `1166-1167`） | 任务终态：`attention.terminal` 返回 `done`/`failed` 时提醒「任务已完成」「任务未完成：原因」；用户取消/拒绝不提醒 |
| 调用方 4 | `main.mjs:1115-1123`（调用在 `1162`） | 子代理在父会话空闲时结束 |
| 非会话 | `main.mjs:325-337` | 更新就绪通知，与会话无关 |
| 未读标记 | `apps/desktop/workbench/attention.mjs:1-38` | 内存中的 done/failed 未读，重启不保留；`indicator` 决定侧栏状态点（`main.mjs:418-422`） |
| 清除 | `main.mjs:3134-3137`、`1697-1711` | 窗口获焦 `flashFrame(false)` 并清当前会话未读；选择会话清未读 |
| 已有的「不提醒」例外 | `main.mjs:1165` 注释、spec「侧边追问会话」 | 侧边追问终态不通知、不标未读 |
| Windows 通知归属 | `main.mjs:158-159` | `app.setAppUserModelId("Flower.Desktop.Open")` |
| 通知设置 | grep `index.html`/`renderer.js`/`ui/*.js` | **没有**任何通知开关或设置项；渲染层也没有完成 Toast（只有侧栏状态点） |
| 测试替身 | `testing/desktop-harness.mjs:113`、`testing/verify-ux-tier1-windows.mjs:95-120`、`testing/verify-subagents-windows.mjs:152-160` | 单测 `Notification.isSupported()` 恒假；Windows 脚本替换 `Notification.prototype.show` 与 `BrowserWindow.prototype.flashFrame` 计数 |

按会话关闭时涉及的位置（事实层面）：持久化字段可放在 `workbench.json` 会话条目（`loadLocal` 的 `...entry` 会保留新字段）；判断点集中在 `remind`（四个会话调用方都经过它）；菜单项在 `renderer.js:124-130`；Main 侧写入在 `manage-sidebar`（`main.mjs:1770` 同类分支）；若要在侧栏显示状态需要 `state().sessions` 下发字段（`main.mjs:411-423`）。

### A5. QoneAgent 参照（只读）

| 文件 | 事实 |
|---|---|
| `/root/project/QoneAgent/apps/desktop/src/lib/sidebar-preferences.ts` | `ChatSort = "priority" | "recent" | "manual"`（`7`），默认 `recent`（`31`）；全部偏好（含置顶 `priorityIds`、手动顺序 `manualOrder`、`manualActivity`、工作区顺序、展开状态）存 `localStorage["qone-sidebar-preferences"]`（`23`、`117-163`）；`sortSidebarSessions`（`44-66`）：priority 先按置顶，manual 只固定「拖动后没有新消息」的会话，有新消息/新会话照样上浮（`54-63`），兜底按活动时间→创建时间→ID（`64`）；切到 manual 时把当前可见顺序拍快照（`121-127`）；旧版 manual 偏好迁移回 recent（`155-160`）；项目布局分组 `groupProjectSidebarSessions`（`68-84`：置顶单列，其余按工作区） |
| `/root/project/QoneAgent/apps/desktop/src/lib/session-recency.ts:3-5` | 活动时间 = `lastUserMessageAt ?? updatedAt`（只看用户发消息，助手输出不改变） |
| `/root/project/QoneAgent/packages/protocol/src/index.ts:349-357` | `SessionInfo` 有 `createdAt`、`updatedAt`、`lastUserMessageAt?` |
| `/root/project/QoneAgent/apps/desktop/src/components/assistant-ui/thread-list.tsx:45-106` | 日期分组只有「今天/昨天/更早」三档（`47-51`，按本地零点 `75`）；manual 排序时不分组（`69-70`）；置顶单独一个分区标题（`91-92`），其余按日期分组 |
| `/root/project/QoneAgent/apps/desktop/src/App.tsx:166-176`、`437-442` | `lastMessageAt = sessionActivityAt(session)`；日期分组只在 `list` 布局渲染，`project` 布局走 `components/assistant-ui/project-section.tsx:277`，无日期标题 |
| `/root/project/QoneAgent/apps/desktop/src/components/assistant-ui/sidebar-menu.tsx:18-26`、`30-75` | 侧栏「…」菜单两个子菜单：「整理侧边栏」（按项目/列表）与「聊天排序方式」（优先级/最近更新/手动排序）；文案在 `src/i18n/navigation.ts:3-12` |
| 归档 / 免打扰 | grep 无实现 |

---

## B. 快捷键

### B1. 现有键盘处理清单

**全局（document/window 级）**

| 位置 | 按键 | 条件 |
|---|---|---|
| `renderer.js:1035-1040` | Ctrl/Cmd+K → `showSearch(true)` | 跳过 `isComposing`、Alt、Shift；`event.key.toLowerCase() === "k"`；有 `dialog[open]` 时不处理；**不区分平台**（macOS 上 Ctrl+K 也触发）；不判断焦点是否在输入框 |
| `ui/agent.js:729-731` | Esc 收起回复选区工具条 | 工具条可见时 |
| `ui/workspace-panel.js:932-945` | Esc 收起/还原右栏 | 焦点在右栏或开关上，且无 `dialog[open]`/`:popover-open` |
| `renderer.js:1002-1011` | （pointerdown 捕获，非键盘）点搜索区外收起搜索 | — |

**局部**

| 位置 | 按键 |
|---|---|
| `ui/agent.js:362-401` `bindComposer` | Enter 发送（无修饰键、非组合输入）；空输入框 ↑/↓/Esc 历史召回 |
| `ui/agent.js:849-864` @ 补全 | 捕获阶段截获 ↑/↓/Enter/Tab/Esc 并 `stopImmediatePropagation` |
| `ui/agent.js:501-510` 队列项行内编辑 | Esc 取消、Ctrl/Cmd+Enter 保存 |
| `ui/agent.js:547-551` 队列项 | Alt+↑/↓ 调整顺序 |
| `ui/agent.js:1493-1505` 会话导航刻度 | ↑/↓/Home/End、Esc |
| `ui/ask-user.js:60-80` 提问卡 | 数字键选项、Enter 提交、Esc 跳过（焦点在卡片内，带 Ctrl/Meta/Alt 时不处理） |
| `renderer.js:1023-1034` 侧栏搜索框 | Esc 收起、Enter 打开第一个结果 |
| `renderer.js:198`、`200`、`2319`；`ui/conversation-actions.js:186`、`231` 等 | 菜单内 ↑/↓/Home/End（`menuNavigation` `renderer.js:183-197`） |
| `ui/management.js:118-123`、`renderer.js:2264-2268`、`ui/tool-settings.js:454`、`ui/workbench-automation.js:549`、`577` | 管理页/表单 Esc 返回 |
| `ui/markdown.js:215-221` | 行内路径/图片 Enter/空格激活 |

`aria-keyshortcuts` 只出现在搜索按钮与搜索框（`index.html:127`、`131`，`"Control+K Meta+K"`）。渲染层不知道当前平台（`preload.cjs` 未暴露 platform；`main.mjs:146` 有 `macOS` 常量）。

### B1b. 应用菜单与加速键

- `main.mjs:3083-3085`：`Menu.setApplicationMenu(macOS ? Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }]) : null)`。
  - **Windows/Linux 为 `null`**：没有应用菜单，因此 Electron 菜单角色的加速键（Ctrl+R 重新加载、Ctrl+Shift+R、Ctrl+Shift+I 开发者工具、Ctrl+0/+/- 缩放、F11、Ctrl+W 关闭、Ctrl+M 最小化）都没有注册。
  - Windows 窗口 `titleBarStyle: "hidden"` + `titleBarOverlay`（`main.mjs:3108-3111`），没有原生菜单栏。
- macOS 三个菜单角色在 Electron v45.3.2 中的展开（`shell/browser/api/electron_api_menu_roles.cc` 的 `kRoles` 与 `DefaultSubmenu`）：
  - appMenu：关于、服务、隐藏 **Cmd+H**、隐藏其他 **Cmd+Alt+H**、全部显示、退出 **Cmd+Q**
  - editMenu：撤销 **Cmd+Z**、重做 **Shift+Cmd+Z**、剪切/复制/粘贴 **Cmd+X/C/V**、粘贴并匹配样式 **Cmd+Option+Shift+V**、删除、全选 **Cmd+A**、替换与语音子菜单
  - windowMenu（macOS）：最小化 **Cmd+M**、缩放、前置全部窗口；**macOS 下不含 close**，所以 Cmd+W 未绑定；也没有 viewMenu，Cmd+R / Alt+Cmd+I 未绑定
- Main 没有 `before-input-event`、`globalShortcut`、`openDevTools` 等处理（grep 无结果）。
- 托盘菜单（`main.mjs:3151-3159`）、右键菜单（`context-menu.mjs:15-31`，输入框给剪切/复制/粘贴/全选）都没有加速键。

### B1c. 输入框与中文输入法约束（代码中已有的约定）

- 组合输入判断三重保险：`event.isComposing`、`event.keyCode === 229`、自维护的 `composing` 标志（`compositionstart/end/blur`），见 `ui/agent.js:362-401`、`837-865`、`501-502`；spec「输入框 @ 补全」要求输入法组合中不触发、捕获阶段截获并 `stopImmediatePropagation`。
- 全局 Ctrl/Cmd+K 只判断 `isComposing`（`renderer.js:1036`）。
- 应用内没有 `contenteditable`（只在 `ui/workspace-panel.js:841` 的拖拽豁免选择器中出现）；输入框都是 `textarea/input`。
- 键值判断用 `event.key`（`renderer.js:1037`），不是 `event.code`。

### B1d. 键盘事件收不到的区域

- 右栏终端是 `iframe`（`ui/native-panels.js:189-195`，`ui/native-terminal.html`），焦点在终端时 keydown 不会冒泡到主文档。
- 右栏浏览器是独立 `WebContentsView`（`native-panels.mjs:235-250`，`devTools: false`），焦点在网页内时主渲染层收不到按键。
- 窄窗（`ui/workspace-panel.js:40`，`max-width: 980px`）右栏抽屉打开时侧栏被设为 `inert`；右栏放大时会话区 `inert`（`ui/workspace-panel.js:632-639`）。

### B2. 候选快捷键 ↔ 现有入口 ↔ 冲突

| 候选 | 现有入口（可直接复用的函数/元素） | 冲突与注意（事实） |
|---|---|---|
| Ctrl/Cmd+N 新建会话 | `#new-session` 点击处理 `renderer.js:2346-2361`（首页或空白草稿时只聚焦输入框；否则 `ui.newSession(session)`）；Main `new-session` `main.mjs:1687-1695`（首页 `current` 为空时直接返回）；按钮在未就绪时禁用（`renderer.js:1225-1233`） | Windows：无菜单，Electron 未绑定；macOS：当前菜单未占用 Cmd+N。macOS 文本框中 Ctrl+N 是 Cocoa 文本键位「下一行」（外部常识，未实测） |
| Ctrl/Cmd+B 切换侧栏 | `#sidebar-toggle` → `collapseSidebar()` `renderer.js:822-833`、`894` | Ctrl+B 在 Blink 中只对富文本可编辑区生效（加粗），本应用无 contenteditable；macOS 文本框中 Ctrl+B 是「后退一字符」（外部常识）。窄窗抽屉模式下侧栏 `inert` |
| 快捷键帮助面板 | 无现成面板；可参照 `#sidebar-dialog` 原生 `dialog`（`renderer.js:250-266`） | 现有 Ctrl+K 在 `dialog[open]` 时不触发（`renderer.js:1037`），同类守卫可沿用 |
| Ctrl/Cmd+, 设置 | 侧栏「设置」`#theme-open` → `openModelSettings()`（`renderer.js:2173`、`2220`）；`flowerManagement.show/leave`（`ui/management.js:125`），Esc 返回（`118-123`） | macOS 惯例为设置；当前 appMenu 角色不含「偏好设置」项，未占用 |
| Ctrl/Cmd+F 会话内查找 | 无会话内查找；已有 `CSS.highlights` 名为 `flower-search` 的高亮（`ui/agent.js:1351`）供正文搜索跳转 `thread().reveal`（`ui/agent.js:1669`）；未使用 `webContents.findInPage` | Electron 无浏览器查找栏，未绑定 |
| Ctrl/Cmd+K 搜索（已有） | `renderer.js:1035-1040` | macOS Ctrl+K 同样被截获（Cocoa「删除到行尾」被覆盖，外部常识） |
| 右栏开关 / 切换右栏模式 | `#workspace-panel-toggle`（`index.html:191`）→ `display(panel.hidden)`（`ui/workspace-panel.js:705-722`）；模式菜单 files/git/terminal/browser/tasks/side（`index.html:656-661`）；对外 API `showTasks(id)`（`ui/workspace-panel.js:989-994`），无公开的 toggle/setMode | Ctrl+Shift+I 在 Windows 无绑定（无菜单）；Ctrl+Shift+F 与微软拼音「简繁切换」热键冲突（外部已知问题，未实测）；带 Shift 的组合会被现有 Ctrl+K 处理器排除（`renderer.js:1036` 判断 `shiftKey`） |
| Ctrl+W / Ctrl+R / F5 / Ctrl+Shift+I / Ctrl+±/0 | — | Windows 菜单为 null，均无绑定；macOS 菜单也未含 close/reload/devtools/zoom。若将来改为自定义菜单并加入 `viewMenu`/`windowMenu`（非 mac）角色，会带入这些加速键 |
| Cmd+M / Cmd+H / Cmd+Q（macOS） | 菜单已占用 | 候选不宜复用 |
| Ctrl+Z/Y/A/C/V/X、Ctrl+←/→、Ctrl+Backspace | Blink 文本编辑默认行为 | 在输入框内必须放行 |
| 现有局部键 | Enter、↑/↓、Esc、Tab、Alt+↑/↓、Ctrl/Cmd+Enter、数字键 | 见 B1 局部表 |

现有回归脚本：`testing/verify-sidebar-windows.mjs:193` 用 `page.keyboard.press("Control+k")`。

### B3. QoneAgent 快捷键与菜单

| 文件 | 事实 |
|---|---|
| `/root/project/QoneAgent/apps/desktop/src/components/app-chrome/AppChrome.tsx:55-68` | `window` keydown：仅原生环境、`ctrlKey` 且无 Alt/Meta；Ctrl+B 派发 `qone-toggle-sidebar`，Ctrl+N `newSession()`；**不处理 Cmd、不判断 isComposing** |
| 同文件 `79-114` | 自绘菜单栏（Radix Menubar）：文件（新建会话 Ctrl+N、导入项目、设置、关闭窗口）、编辑（搜索会话 Ctrl+K、复制选中内容）、视图（切换侧边栏 Ctrl+B、终端、Git 变更）、帮助（快捷键） |
| 同文件 `123-134` | 快捷键帮助对话框只列三条：Ctrl+N、Ctrl+K、Ctrl+B |
| `/root/project/QoneAgent/apps/desktop/src/App.tsx:331-349` | Ctrl/Cmd+K 打开搜索；监听 `qone-toggle-sidebar`/`qone-open-search` 事件 |
| `/root/project/QoneAgent/apps/desktop/electron/native-menus.ts:18-25` | 原生菜单只保留 `editMenu` + `viewMenu` 角色，注释说明去掉默认菜单是为避开 Ctrl+W（关窗即退出）与 Ctrl+M |
| `/root/project/QoneAgent/apps/desktop/electron/devtools-policy.ts:16-42` | `before-input-event` 拦截 F12、Ctrl+Shift+I、Alt+Cmd+I |

### B4. 需要用户拍板的产品取舍

**侧栏**

1. 日期分组档位：「今天/昨天/近 7 天/更早」四档，还是参照 QoneAgent 的三档。
2. 分组依据与排序默认值：最近活动（需定义是「用户最后发消息」还是「最后一次回复结束」）、创建时间、手动；默认用哪种。现状实际是「创建先后 + 置顶在前」。
3. 时间数据来源：给 `workbench.json` 会话条目新增时间字段（旧会话如何回填），还是 Main 从记录文件推导后下发（受 mtime/分叉继承时间等偏差影响）。
4. 日期分组是否只在「会话（平铺）」视图出现；工作区视图内是否也按日期分组或只改组内排序；置顶是否改成独立「置顶」分区。
5. 手动排序是否要做（需拖拽交互与持久化）；有新消息时是否上浮（QoneAgent 的做法）。
6. 排序/分组偏好存 localStorage（与视图、折叠偏好一致）还是 workbench.json（与置顶一致）。
7. 归档语义：归档会话是否仍参与正文搜索、中断横幅、右栏后台任务、完成通知；归档时正在运行/排队/有子代理的会话是否允许；有新回复时是否自动取消归档。
8. 归档入口与恢复入口：会话菜单、筛选面板加「已归档」、还是独立页面；移除工作区时是否连同归档会话一起删除（影响 `renderer.js:123` 与 `main.mjs:1776` 的计数约定）。
9. 自动化每次运行产生的会话是否单独处理（自动归档、单独分组或照常）。
10. 免打扰范围：只关系统通知，还是同时关任务栏闪烁、侧栏未读点；「待批准」「待回答」这类阻塞提醒是否也静音；是否需要全局开关。

**快捷键**

11. 首批清单：Ctrl+N、Ctrl+B、帮助面板之外，是否纳入 Ctrl+,、Ctrl+F（需新做会话内查找）、右栏开关及其组合键。
12. macOS 是只认 Cmd，还是 Ctrl/Cmd 都认（现有 Ctrl+K 两者都认，会覆盖 macOS 文本框的 Ctrl 键位）。
13. 焦点在输入框时是否生效（现有 Ctrl+K 生效）；焦点在终端 iframe/浏览器视图时是否需要生效（需 Main 侧 `before-input-event` 或菜单加速键）。
14. 实现位置：仅渲染层 keydown（现状），还是增加 Windows 隐藏应用菜单/macOS 菜单项承载加速键（菜单可显示快捷键，但会引入角色默认加速键需逐项排除）。
15. 帮助面板入口：设置页、侧栏、`?`/`Ctrl+/` 键，还是 macOS 菜单「帮助」。

---

## Caveats / Not Found

- 仓库内未安装 Electron 类型与源码；菜单角色加速键取自 GitHub `electron/electron` 标签 `v45.3.2` 的 `shell/browser/api/electron_api_menu_roles.cc`（该版本角色表已移到 C++，旧路径 `lib/browser/api/menu-item-roles.ts` 已不存在）。
- macOS 上菜单加速键与渲染层 keydown 的先后顺序、macOS 文本框 Ctrl 键位（Cocoa Emacs 键位）、微软拼音 Ctrl+Shift+F 热键，均为外部常识，未在本仓库或实机验证。
- 「最近活动」两种推导方式（请求时间 / 文件 mtime）的偏差只按代码推断，未实测。
- 未找到任何通知设置、会话归档、会话手动排序、快捷键帮助的现有实现；QoneAgent 也无归档与免打扰实现。
