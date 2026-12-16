# Frontend Development Guidelines

> `@flower-ai/flower-desktop` Windows 与 macOS 桌面工作台（Electron 45，原生 DOM）开发规范。

---

## Overview

| 层 | 位置 | 职责 |
|---|---|---|
| Main | `workbench/main.mjs` | 窗口、原生菜单与通知、preload IPC 处理器；逐项复核发送窗口、当前会话、请求归属与工作区路径 |
| Host | `workbench/runtime-host.mjs` | 管理 worker 子进程，转发事件、模型流、工具审批（`approval`）、MCP 请求（`mcp-tools` / `mcp-call`）与命令请求（`shell` / `shell-job`） |
| Worker | `workbench/worker.mjs` | 装配共享运行时、工作区工具与附件读取；推理预览等瞬时信息在此旁路 |
| Renderer | `workbench/renderer.js`、`workbench/ui/*.js` | 界面与交互；组件目录见 [workbench/ui/README.md](../../../../apps/desktop/workbench/ui/README.md) |

渲染层的权限请求一律被拒绝，CSP 只允许 `self` 与 `blob:` 图片：剪贴板、通知、右键菜单、文件定位都经 Main IPC 完成，图片用 blob URL 显示。

---

## Guidelines Index

| Guide | 说明 |
|-------|------|
| [开源发版与自动更新](./public-release.md) | GitHub Actions 触发条件、三端制品、签名与公证、稳定频道投放和失败恢复 |
| [Windows Verification](./windows-verification.md) | Playwright `_electron` 实机验收脚本：私有桌面运行、主进程替身、收尾与超时、前台焦点的限制 |
| [Workbench Contracts](./workbench-contracts.md) | 回复路径核对 IPC、设置与管理页（模型库 `deleteModel`/`deleteService`/`addModels`、`flowerManagement` 的 `guard` 与 `release(step)` 离开确认、即改即存的「已保存」提示、设置栏目侧栏与 Ctrl+K）、推理档位「关闭思考」的请求字段映射（含 Anthropic、Gemini、Responses 的关闭字段）、本机排队消息与插话、侧边追问会话、@ 补全文件清单、正文搜索与中断恢复、删除会话先确认、全局指令与 FLOWER.md、交付卡片元信息、会话自动标题与用 AI 重命名、子代理接入（子会话授权与存储、审批路由、删除回收、卡片节点复用、右栏原位归并）、推理预览与思考时间线（`detail`、`parent` 转发、历史 `thoughts`）、工具权限与 MCP（三档裁决与「请求批准」迁移、AI 自动审核与 `tool-review`、`approval` 帧、规则与会话允许、MCP 管理器与 OAuth）、工作区编辑与命令工具（路径与审批、撤销账本、命令执行与收尾、搜索匹配线程）、模型请求重试与失败分类（正文前重试、空闲超时、`model-retry` 帧、分类说明落盘）、网络代理（`network.json`、`net.fetch`、浏览器分区与 MCP 令牌刷新）、运行日志与诊断（日志位置与脱敏、诊断信息与导出）、Markdown 代码高亮与公式（渲染库加载与打包裁剪、共享分词、裸网址在全角标点前截断、表格外框贴合、KaTeX DOM 绘制、复制与导出）、重新回答与全局快捷键（`regenerate-turn` 先移除再撤销、失败并入草稿、`timeline.removed`、`flowerShortcuts` 平台修饰键与 inert 守卫）、侧栏会话时间、归档与免打扰（`createdAt`/`activeAt` 写入与启动回填、`arrangeSessions` 日期分组、已归档仍在 `state.sessions`、新请求取消归档、底部已归档入口与归档撤销、免打扰只跳过终态提醒）、侧栏入口与首页工作区标签（常驻搜索与筛选行、`sessionList` 的 `create`/`folded`/`onFold`、`flower.desktop.sidebar.folded`、`carryPrompt` 文字转移、无工作区时先选再发）、右栏的仓库参数、打开方式与 Monaco 查看（Git 的 `repo` 参数与 `gitRepositories`、差异全文、`open-with` 只认检测到的编辑器、默认程序的 `runsOnOpen` 拦截、1 MiB 文本预览、Monaco 独立内嵌页与私有端口、终端按会话保留）；工具权限另含完整命令与固定位置规则、运行中切换权限与等待项重新裁决；撤销恢复目录在资料目录与 `turn-recovery`、Git 拉取推送与分支切换（`gitSync` 的 `blocked` 与停用顺序、联网协议与仓库级 `programKeys`、只快进、推送确认时的哈希与自写上游、`workspaceBusy`、联网互斥与取消、分支菜单完全同名优先）、用量与费用（`price` 解析顺序、`onUsage` 采集与 `owner` 归属、`usage.json` 与 `sessions/usage/` 账本、`usage` 推送、侧边追问与分叉的用量、`usage-stats`）、自动化的间隔与 Cron、模板库、自动归档与推送（`automation-schedule.mjs` 的 Cron 规则与最短间隔、按计划各留 50 条与 `settled`、终态里先判断归档再提醒、`autoArchived` 与 `forgetSessions` 清理、企业微信与飞书的消息格式、签名与错误翻译、`notify-channels.json` 密文）、技能的目录型存储、范围与同步和「/」菜单（`skills/index.json` 与旧技能迁移、`place` 与 `ref`、同名优先级与令牌、统一的 `skill` 工具与 `location`、Claude Code 来源扫描与 WSL、`completionPicker` 的 `fresh`）；快捷键按下被输入法吞掉时凭抬起补发、多协议服务商（`service.api` 四种接口与缺省不写盘、`sdkBaseUrl` 地址换算、`requestTarget` 与 `authorize` 鉴权头、按接口读取模型列表、`provider` 按服务区分、`describeMaxTokens` 输出上限与运行时五分之一窗口、`output-limit` 失败说明）、右栏文件编辑、新建改名删除与全文搜索（`read-editable-file` 等 7 个 IPC、SHA-256 冲突与 `force`、`text-codec` 编码往返、`release()`/`dirty()` 离开确认与换会话草稿、关窗确认合入 `unsavedEdit`、`shell.trashItem` 失败不永久删除、`searchScope`/`matchFiles` 共用搜索核心与命中范围）、多目录工作区（`folders` 持久化与 `withFolders` 现查、`:<目录 ID>/…` 工作区路径与 `splitWorkspacePath`、审批卡与裁决共用 `liveFolders`、模型只看绝对路径而界面显示「目录名/…」、分析工具的 `folderTarget`、右栏多根与 Git 仓库合并、添加与移除的校验矩阵）、WSL 助手（Go 静态程序的按行 JSON 协议与 `list`/`read`/`resolve`、`createWslHelpers` 的启动、60 秒冷却与重试、`wslBatch` 不可用时退回逐个访问、各接入点与逐个访问一致的规则、字面搜索的先筛条件、目录的 `dev`/`ino` 核对、诊断页「WSL 加速」、`resources/wsl` 打包）、首页工作区菜单的「选择 WSL 文件夹…」、工作区技能按签名缓存、计划模式（`planMode` 与每条消息的 `plan`/`approve` 标记、按 `nextPlans` 在授权时给出计划消息的工具与只读角色、`planRun` 执行处兜底与子代理、`submit_plan` 的 `terminate`、计划卡状态由历史推导、`approve-plan` 与只进提示的计划全文、重试重答与全部继续沿用标记）、联网（`web` 帧的 `fetch`/`render`/`config`/`search`、`net.request` 逐跳审批与 5 MiB、隐藏窗口渲染分区与一次性凭据、worker 中的正文提取与按会话缓存、`web-search.json` 的联网方式 `mode`（缺省模型自带、不自动切换、旧文件迁移）与七个搜索服务（Tavily 靠后）、输入框「联网」切换与 `state().webSearch`、主输入框工具栏按 `composer-tools` 宽度逐级收起与按内容实测的 `--composer-end-min`/`--composer-start-rest`、服务条目 `webSearch`（未关闭即开启，不按地址判断）与 `nativeReason`/`serviceReason`、`onPayload` 搜索字段（DeepSeek 按模型名改带 `deepseek_web_search` 与已开启提示）与 400 去字段重试、`onProviderStreamEvent` 记录搜索与 `.turn-search`、「检测」）、内置浏览器与 Agent 操作（`persist:flower-browser` 持久分区、每个会话一个网页与 4 个上限、`browser` 工具与 `snapshotLines` 编号、CDP 动作与稳定等待、`browser` 权限类别、`reveal` 与「Agent 正在操作这个网页」、清除浏览数据）、目标模式（`goalDraft` 与 `goal` 会话字段、只有可选 tokens 预算（缺省不限轮数）与旧 `rounds` 读盘迁移、`goals.marker` 提交标记与 `goalNote`、按 `nextGoals` 在授权时给出目标说明与 `update_todos`/`update_goal`、判停表与早到事件并入、`settle` 续轮条件、目标停下才提醒、计划卡「批准并持续执行」、与计划开关互斥）、子代理可配置（`agents.mjs` 的个人与工作区 `.claude/agents` 角色目录、Claude Code 格式与 `toolScope` 换算、`settings` 里的启停、模型与内置提示词覆盖（Flower 只改内置角色的模型、可恢复默认提示词，不再新建、编辑或同步 agent）、运行策略、`modelChoices` 下发与 `modelRef` 另开模型流按实际模型记账、`roleDeclaration`、「@」点名与 `agentNote`、汇报与等待前置步骤的卡片行）、记忆（`memory.json` 与按工作区的 `memory-summaries/`、编号不复用、损坏备份与读不出时不写盘、`init`/`memory` 帧与口径段的【个人资料】【记住的偏好】、`memory` 工具的明确要求判定与 `memory-result`、空闲 5 分钟与重启补做的摘要队列及写回核对、退出时 `memory.close()`、`memory-changed` 与设置 › 记忆 页）、伙伴（`partners/index.json` 与头像、会话的 `partner` 字段与 `open-partner-chat`、`register` 帧的伙伴身份与 `modelRef`、【伙伴身份】【你的笔记】提示段、`memory-partners.json` 的 `p` 编号笔记与不看原话的 `partner` 范围、跨工作区搜索自己的对话、每天整理与写回丢弃条件、侧栏「伙伴」分组与 12 张内置头像 `avatarPresets`、伙伴新对话页、伙伴页的模板库与表单、会话行与回复署名）、伙伴群聊（`workbench.groups` 与 `groups/<id>.json`、成员隐藏会话 lane 与 `findOwner`、`group-turns.mjs` 的点名与轮流、`NO_REPLY`、插话与停止、【群聊】提示段与 `group.spoken`、审批与提问归到群、群聊面板与群设置页、侧栏群行与「＋」菜单）、群聊分工（负责人 `leader`、`propose_division` 与 `nextDivisions` 的只读拟计划、`kind: "plan"` 条目与读回停止、`rounds` 的 `division`/`plan` 轮次与 `serial`、换人改说明删步与修改意见重拟、逐步交接的 `stepInput` 与 `stepFiles`、失败暂停的重试跳过停止、计划卡与 `#group-divide`；自动安排分工的 `judging` 轮次与 Main 的 `judgeDivision`、群的 `autoDivide`、计划的 `auto`/`source` 与「改为讨论」`discussPlan`） |

> 共享运行时的事件持久化契约见 [agent-runtime backend spec](../../agent-runtime/backend/index.md)。

---

## Pre-Development Checklist

- 新增 Main 的 electron 具名导入（如 `Notification`）时，同步补到 `testing/workspace-panel.test.mjs` 与 `testing/desktop-harness.mjs` 的假 electron 模块导出列表，否则测试在导入阶段失败。现有导入含 `net`、`session`（Main 中别名 `electronSession`）、`WebContentsView`（Main 经 `electron` 选项交给原生面板，原生面板不在运行时 `import("electron")`：harness 只在加载 `main.mjs` 期间挂替换钩子）；两个假 `app` 都要有 `setAppLogsPath()`，假 `session.defaultSession.setProxy` 返回 Promise（harness 记录到 `desktop.proxies`）。
- Main 新增 `app.getPath(name)` 的取值（现有 `userData`、`home`、`logs`）时，同步放宽 `testing/workspace-panel.test.mjs` 中假 `app.getPath` 的断言；harness 对 `logs` 返回 `<profile>/logs`。
- Main 的 ready 处理先 `await` 代理设置再创建窗口：`desktop-harness.mjs` 的 `launch()` 与 `restart()` 会等到新窗口加载，直接调用 `desktop.launch()` 的测试必须 `await`；自建假 electron 的测试（如 `workspace-panel.test.mjs`）在 `app.emit("ready")` 后至少等一个事件循环再调用 preload。需要保存 API Key 的 harness 测试给 `launchDesktop(root, { safeStorage })` 传可用的加密替身，缺省为不可用。
- 一个 `<form>` 里有两个以上文本输入、却没有提交按钮时，浏览器不做隐式提交，按回车不会触发 `submit`（右栏搜索栏曾因此回车无反应）：在输入框的 `keydown` 上处理 Enter（排除 `isComposing`），或加一个提交按钮。
- 表单里的原生 `select` 用 `window.flowerSelect.mirror(field, label)` 换成主题下拉（原生弹出层不跟随应用深浅色）；改动选项后调用它返回的函数重绘。字段须有 `id` 且位于 `label` 内。`mirror` 会把父级 `label` 的 `for` 改为触发按钮的 ID，之后不要再按原 `id` 用 `label[for=…]` 取标签并直接赋值：取到的是空值，抛错会让整个渲染层初始化中断（工具栏按钮一直停用），需要时判空。
- 样式走墨刻 token（`ui/tokens.css`，深色在 `ui/theme.css`），不写死颜色、阴影与代码字体：卡片与输入框 `--shadow: none`，只有悬浮在内容上的菜单、弹窗与提示用 `--shadow-float`；圆角用 `--radius-s/--radius/--radius-l`，字号用 `--text-xs`～`--text-2xl`；代码与命令文本用 `--mono`（内置 JetBrains Mono 无连字版 TTF，`=>`、`!=` 按原字符显示，中文回落 HarmonyOS Sans SC）。墨色代码区设 `color-scheme: dark` 并用 `--code-bg/--code-ink/--code-line`，`code-highlight.css` 的 `light-dark()` 随之取深色配色。不可撤回的确认按钮用 `.danger-action`。弹出操作菜单（各处「⋯」、打开方式、导入方式、导出和分享会话等）共用 `.tier3-menu`（`ui/conversation-actions.css`：`--radius-l`、`--shadow-float`），新菜单复用它；它目前用在 `index.html` 的 13 个 popover 上，改它的样式时用 `grep -n 'tier3-menu' workbench/index.html` 列出全部菜单逐个核对，不要只看其中一处。popover 打开时给触发按钮加状态用 `body:has(#<popover>:popover-open) <按钮>`，Chromium 不给 `popovertarget` 按钮写 `aria-expanded` 属性。
- 新的滚动容器调用 `flowerUI.softScroll(node)` 使用自动隐藏细滚动条，不要再写 `scrollbar-width: thin`：Chromium 中标准属性 `scrollbar-width` 一旦设置，`::-webkit-scrollbar` 样式整体失效，Windows 上会回到带箭头的原生滚动条。
- 窄到放不下 12 像素滑块的滚动容器（如 28 像素宽的会话导航刻度列表 `.navigator-ticks`）不调用 `softScroll`，用 `scrollbar-width: none` 完全隐藏滚动条，靠滚轮与 `scrollIntoView({ block: "nearest" })` 让当前项可见；Windows 经典滚动条占布局宽度，挂 `softScroll` 会挤占命中区。
- Markdown 渲染出的滚动容器（代码块、`.markdown-table-scroll`、块级公式 `.math-block`）不要调用 `softScroll`：由 `ui/markdown.js` 在 HTML 中直接输出 `soft-scroll` 类，`style.css` 的 `:where(pre, .markdown-table-scroll).soft-scroll:hover` 显示滑块。脚本切换的 `data-scrolling` 会让流式更新时 `updateBlocks` 的 `isEqualNode` 不相等，反复替换节点并丢失横向滚动位置。表格单元格不要设 `white-space: nowrap`，用 `overflow-wrap: anywhere` 加 `min-width`（`border-box` 下 4.5em 约三个汉字）。
- 悬停显示的浮层（如上下文详情卡、会话导航预览卡）不要设 `pointer-events: none`，与触发元素之间有空隙时用浮层的透明伪元素（`::after`/`::before`）桥接，否则指针移向浮层途中就失去 `:hover`。只有覆盖大片区域的透明定位容器（如 `.thread-navigator`）可设 `pointer-events: none`，其中的触发元素与浮层显式恢复 `auto`；脚本收起浮层时用容器的 `pointerleave` 与 `matches(":hover")`，点击浮层前用 `mousedown` 的 `preventDefault()` 保住触发元素的焦点。
- `.conversation-body` 是 `position: relative` 且 `overflow: auto`：挂在其上的绝对定位浮层（导航条、预览卡）要把位置收在 `#thread-scroll` 的可视范围内（`offsetTop`/`clientHeight`），超出会让会话区本身出现滚动条。
- `.conversation-body` 同时是尺寸查询容器（`container-type: inline-size`）。会话版式（消息列正文最宽 914、`.timeline`/`.composition` 的 `--gutter` 50，输入区内边距 `--gutter - 10`）按 `@container (max-width: 699px)` 收到 20，不要改用视口媒体查询：侧栏折叠与右栏并排时会话区宽度与窗口宽度不成比例。首页编辑卡由 `.workbench[data-home="true"] .composition` 覆盖 `--gutter`、`max-width` 与 `padding-inline`，改会话版式时保持首页尺寸不变。
- 主输入框工具栏 `#composer > .composer-toolbar` 另是具名查询容器 `composer-tools`：工具栏内按钮的收起用 `@container composer-tools (…)`；工具栏内新增的未具名 `@container` 规则会落到这个容器上，而不是 `.conversation-body`。
- 在会话区（`#timeline` 等）新增 `contextmenu` 监听时先判断 `event.defaultPrevented`：路径链接与交付卡片已在子元素上 `preventDefault` 并弹出自己的菜单，祖先再弹会出现两个菜单。回复选区菜单还要求右键目标与选区相交（`range.intersectsNode`）。
- 给带 `display` 规则的元素（如 `.panel-tabs .button { display: flex }`）用 `hidden` 属性切换显隐时，同时补 `<选择器>[hidden] { display: none }`：作者样式的 `display` 盖过 `hidden` 的默认样式，元素仍然可见可点。测试与 Windows 验收用 `isVisible()` 断言，不要只读 `hidden` 属性。
- 替换共用选择器的样式块时连同逗号前的选择器一起检查，例如 `.sidebar-heading, .session-list h2 { … }`，只替换后半段会把前一个选择器接到新规则上。
- 新增 preload 接口要在 `preload.cjs` 与 `main.mjs` 的 `handle` 两侧同时出现，处理器先校验会话为当前选中会话、路径经 `workspace.mjs` 的 `locate` 校验。
- preload 读取的 Node 全局（现有 `process.platform`）要同时补进以 `runInNewContext` 加载真实 preload 的两个上下文：`testing/desktop-harness.mjs` 与 `testing/workspace-panel.test.mjs`，否则加载即抛 `ReferenceError`。需要让某次 Main→工作进程调用失败时，用 harness 的 `desktop.failNextWorkerCall(frame => 错误文字)`（一次性，帧不送达、Main 收到该错误响应）。
- 核对系统通知与任务栏闪烁时，用 harness 的 `desktop.focus(false)` 让窗口失焦，假 `Notification` 随之可用，断言 `desktop.notices`、`desktop.flashes`；用完 `desktop.focus(true)` 恢复。窗口缺省聚焦、`Notification.isSupported()` 为假，Main 的 `remind` 直接返回。
- 改动后运行 `cd apps/desktop && npm test`、`npx biome check apps/desktop`；涉及 Windows 行为时按 [Windows Verification](./windows-verification.md) 打包并实机验收。
- 根目录 `npm run typecheck`（`tsc --build --noEmit`）要在根 `npm run build` 之后运行：被引用项目的产物过期时，`--noEmit` 无法重建它们，会报 `TS6310 Referenced project … may not disable emit`。
- 改动运行中发送、关窗确认等交互后，复查依赖旧行为的 Windows 脚本：运行中再发消息返回本机队列项 `{ queued }`（没有 `requestId`），要用 `removeQueueItem` 移除；有未完成任务时 `app.close()` 会弹原生确认框，脚本须桩 `dialog.showMessageBox`，否则在私有桌面里无限等待。`verify-write-permission-windows.mjs` 曾因这两处在第二档后挂住。
- `testing/desktop-harness.mjs` 的 `state(predicate)` 同步调用判断函数；传入异步函数时返回的 Promise 恒为真，等于不等待。需要等待异步条件时自行轮询。
- 测试关窗确认用 `desktop.requestClose()`，先用 `desktop.confirm(1)` 选「取消」：替身窗口没有 `close()`，选「仍然关闭」会在 Main 中抛错。
- 子代理的父会话记录（`status`、`result`）由运行时在子会话 `terminal` 事件之后才提交，并且不另发事件。测试读取 `api.subagents` 前，用 `until` 等它反映终态，否则在整套测试并发时偶发读到旧值。
- 会话区等跟随输出的滚动容器，不跟随时不要每帧写回 `scrollTop`（即使值不变）：Chromium 中任何程序设置滚动位置都会打断正在进行的平滑滚动，流式输出时滚轮每格只动一帧。跟随由用户操作决定：`wheel` 向上或 `scroll` 位置变小即停止，回到最底部（离底 < 4 像素）才恢复；不要用「离底部 65 像素内」判断，刚开始往上滚时下一帧会被拉回底部。
- 回复（`.assistant-message`）是网格布局。其中含不换行文字的子元素（思考预览、折叠的执行过程、子代理卡片，以及包住正文的分享选择包装 `.tier3-share-piece`）要设 `min-width: 0`：百分比宽度在求最小内容宽度时不生效，一行很长的英文推理或子代理标题会把会话区撑出横向滚动条。
- 浏览器夹具或源码直接启动时，`marked`、highlight.js 与 KaTeX 从仓根异步加载，首屏贴底后回复由纯文本重排变高，滚动停在离底部数千像素处且「回到底部」不出现；核对贴底、当前轮次等依赖滚动位置的行为前先显式滚到底部。正式包从应用本地 `node_modules` 同步加载，不受影响，不要据此改动阅读位置逻辑。
