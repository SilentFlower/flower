# Research: 记忆页的界面接线、模型选择、上下文弹层、工具步骤、测试与 Windows 验收

- **Query**：设置新增「记忆」页（总开关、整理用模型、个人资料、偏好条目、会话摘要），调研设置页套路、模型下拉、上下文详情弹层、工具步骤标题、测试与验收、相关契约
- **Scope**：内部（`apps/desktop/`、`.trellis/spec/flower-desktop/`、近期任务记录）
- **Date**：2026-12-15
- 行号以当前工作区（分支 `v2`，HEAD `e52fd50d`）为准

---

## 1. 设置页的实现套路

**结论**：设置栏目的切换只由 `ui/management.js` 管理。它维护一张「栏目键 → section」的 `panes` 表，侧栏按钮写 `data-setting="<键>"`，点击后调用 `show(键)`。进出页面时，它向对应 section 派发 `managemententer` / `managementleave` 事件。各页面模块是 `ui/*.js` 里的 IIFE，挂成 `window.createXxx(host, actions)`，在 `renderer.js` 顶部用 `ui`（即 `window.flower`）初始化，在 `managemententer` 时读取数据并渲染。IPC 一律是 `preload.cjs` 中的 `invoke("<名>")` 对应 `main.mjs` 中的 `handle("<名>")`，两侧都要加。

### 1.1 侧栏到 section 的切换

- 侧栏：`workbench/index.html:209-223`。`<nav id="sidebar-settings">` 内每个按钮写 `data-setting`、`id="settings-<键>"`、`aria-controls="<section id>"`，图标用 `<use href="#icon-…"/>`。
  - 当前共 11 个栏目：`models`、`usage`、`appearance`、`instructions`、`web`、`mcp`、`permissions`、`notify`，`<hr>` 之后是 `update`、`diagnostics`、`shortcuts`。
  - 可用图标符号见 `index.html` 的 `<symbol id="icon-…">`，例如 `icon-checklist` 在 `index.html:131`。目前没有专门表示「记忆」的图标。
- 页面容器：`index.html:443-447`。`#management-page` 包着 `#settings-page`，后者包着 `.settings-content`；各栏目是 `<section class="management-pane" id="…" hidden aria-labelledby="<标题 id>">`。
- `ui/management.js`：
  - `panes` 表：`management.js:11-25`，新栏目必须登记在这里，否则 `show()` 直接返回 false（`management.js:141`）。
  - 栏目名取自侧栏按钮文字：`management.js:26,31-35`，离开确认的文案会用到它。
  - 切换：`enter` 在 `management.js:111-125`。先给原页面派发 `managementleave` 并隐藏，再显示新页面、派发 `managemententer`，最后把焦点放到 `aria-labelledby` 指向的标题上（所以标题要 `tabindex="-1"`）。
  - 侧栏按钮绑定：`management.js:196`。
  - 未保存确认：`guard(section, isDirty)` 在 `management.js:158-160`，`release` / `back` 在 `management.js:87-98,167-169`。
  - 对外接口：`window.flowerManagement = { show, leave, release, back, guard, crumbs, current, useConfirm }`，见 `management.js:209-221`。
  - 设置模式下侧栏换成设置栏目：`management.js:57-71`。

### 1.2 「权限规则」页：按工作区列出，可删除

- HTML：`index.html:648-664`。
  - 页头 `.management-heading`：`h2#permission-title`、一行说明，以及 `.management-actions` 里的主按钮。
  - `.settings-scroll` 内：状态行 `p.feedback#permission-status[role=status]`、默认隐藏的添加表单 `#permission-form`、列表容器 `#permission-list`。
- 模块：`ui/tool-settings.js`（与 MCP 页共用一个工厂 `createToolSettings(host, { confirm, menus })`，见 `tool-settings.js:9`，导出在 `:776`）。
  - 原生下拉换成主题下拉：`window.flowerSelect.mirror(...)`，见 `tool-settings.js:34-37`。
  - `renderRules()`（`tool-settings.js:639-678`）调用 `host.listPermissionRules()`，并分三种情况渲染：
    - 列表为空时显示 `.management-empty` 空状态：图标、`h3`、`p`。
    - 每个工作区一个 `section.settings-group.permission-workspace`：组头 `h3` 写工作区名，工作区已移除时写「已移除的工作区」，`span.permission-root` 显示根目录。
    - 每组内是 `ul.tool-settings-rules.management-surface`。
  - 单行 `ruleRow`（`tool-settings.js:604-636`）：
    - 删除按钮由 `button("删除", fn, "quiet danger-item row-reveal")` 生成，悬停或聚焦时才出现。
    - 点击后先 `confirm(标题, 说明, "删除", true)`，再调用 `host.deletePermissionRule`，然后重新执行 `renderRules()`、把焦点移回主按钮。失败时写入 `feedback(status, msg, "error")`。
    - 按钮设有 `aria-label`。
  - 进入页面时（`tool-settings.js:745-749`）：收起表单、清空状态行、重新渲染。
  - 表单未保存时登记离开确认：`tool-settings.js:722`。
- renderer 接线：`renderer.js:378`，`const toolSettings = window.createToolSettings(ui, { confirm: confirmAction, menus: {...} })`。状态推送在 `renderer.js:1800`，`toolSettings.sync(next)`。确认框函数 `confirmAction(title, detail, apply, danger)` 在 `renderer.js:755-757`。
- preload：`preload.cjs:33-35`，`listPermissionRules`、`addPermissionRule`、`deletePermissionRule`。
- Main：
  - `handle("list-permission-rules")` 在 `main.mjs:2462-2468`：把存储的 `{ [workspaceId]: rules }` 与 `workbench.workspaces` 对照，返回 `{ id, title, root, rules }`。工作区已移除时 `title` 为空。
  - `add-permission-rule` 在 `main.mjs:2469-2477`，`delete-permission-rule` 在 `:2478-2482`，改完后调用 `announce()`。
- 存储模块：`workbench/permission-rules.mjs`。
  - `createPermissionRules(directory)` 写到 `<资料>/local-workbench/permission-rules.json`，格式 `{ schemaVersion: 1, workspaces }`。
  - 写入通过 `modify()` 串行：读、改、`writeJson`，见 `permission-rules.mjs:102-112`。文件损坏时读取抛错（`:75-100`）。
  - Main 在 `main.mjs:323` 创建它（`directory` 定义于 `main.mjs:251`）。

### 1.3 「联网」页：带模型选择

- HTML：`index.html:665-701`。
  - 表单 `#web-search-form` 内有 `select#web-search-provider`，以及默认隐藏的 `div#web-search-model-line`，里面是两个 `select`：`#web-search-service` 和 `#web-search-model`。
  - 状态行 `#web-search-status`。
  - 其余两个 `section.settings-group` 只有说明文字和按钮。
- 模块：`ui/web-settings.js`，入口 `createWebSettings(host, { confirm })`，在 `web-settings.js:9`，导出在 `:201`。
  - `render()`（`web-settings.js:93-109`）：先调用 `host.webSearchSettings()`，再调用 `host.state()` 取 `modelServices`，填好两个下拉后执行 `redraw*()` 重绘。
  - `save()` 调用 `host.saveWebSearch(input)`，成功后在状态行写「已保存。」。
  - 离开确认：`management.guard("web", …)`，见 `web-settings.js:164-171`。
  - 进入页面时重新渲染：`web-settings.js:194-198`。
- renderer 接线：`renderer.js:382`，`window.createWebSettings(ui, { confirm: confirmAction })`，返回值没有保留。
- preload：`preload.cjs:94-98`，`webSearchSettings`、`testNativeSearch`、`saveWebSearch`、`testWebSearch`、`openWebSearchSite`。
- Main：`handle("web-search-settings")` 在 `main.mjs:3295`，`save-web-search` 在 `:3332-3335`（先 `requireWritableWorkbench()`），`test-web-search` 在 `:3336-3343`。存储是 `createWebSearch({ path: <资料>/web-search.json })`，见 `main.mjs:332-336`。

### 1.4 补充：「全局指令」页没有独立模块，写在 renderer.js 里

- HTML 在 `index.html:571-588`；逻辑在 `renderer.js:3266-3337`，包括 `managemententer`、`guard("instructions")`、`submit` 时调用 `ui.saveInstructions`，保存后执行 `void refreshContextUsage()`。
- Main：`handle("save-instructions")` 在 `main.mjs:2311-2322`。处理过程是：`serializeTaskChange`、`requireWritableWorkbench`、`structuredClone(workbench)`、改字段、`persistChange(previous)`，最后用 `runtime.call("instructions", …)` 推给已启动的 worker。
- 持久化工具函数：`persistChange` 在 `main.mjs:2652-2662`，写失败时回滚内存；`record()` 在 `main.mjs:936-949`，执行 `writeJson(workbench.json)` 和 `announce()`；`requireWritableWorkbench` 在 `main.mjs:1096-1099`；`serializeTaskChange` 在 `main.mjs:1101-1106`。

### 1.5 新增一个设置页需要改的文件

| 文件 | 改什么 |
|---|---|
| `workbench/index.html` | ① `#sidebar-settings` 加按钮 `data-setting="memory"`、`id="settings-memory"`、`aria-controls="memory-settings"`，位置按产品顺序，例如放在「全局指令」后（`:214` 附近）；② `.settings-content` 里加 `<section class="management-pane" id="memory-settings" hidden aria-labelledby="memory-title">`，标题为 `h2#memory-title tabindex="-1"`；③ `<head>` 加 `<link rel="stylesheet" href="./ui/<新>.css">`（`:9-31`）与 `<script src="./ui/<新>.js" defer>`，后者放在 `renderer.js` 之前（`:32-71`）；④ 需要时新增 `<symbol id="icon-…">` |
| `workbench/ui/management.js` | `panes` 表加 `memory: by("memory-settings")`（`:11-25`） |
| `workbench/ui/<新>.js`（+ `.css`） | `window.createMemorySettings(host, { confirm })`：在 `managemententer` 时读取并渲染；表单部分用 `guard("memory", …)`；即改即存的控件在状态行提示「已保存，…」 |
| `workbench/renderer.js` | 在 `:378-382` 附近初始化；需要随状态刷新时在 `update()`（`:1717` 起，参照 `:1800`）调用 `.sync(next)` |
| `workbench/preload.cjs` | 新增 `invoke("memory-…")` 方法 |
| `workbench/main.mjs` | 新增对应的 `handle("memory-…")`，写操作先 `requireWritableWorkbench()`；创建存储实例（参照 `:323`、`:332`） |
| `workbench/<新存储>.mjs` | 参照 `permission-rules.mjs`：串行 `modify`、`readJson`/`writeJson`、校验、上限 |
| `workbench/ui/README.md` | 组件表加一行（现有「推送渠道」「诊断」等，见 `README.md:20-21`） |
| `testing/verify-settings-pages-windows.mjs` | 栏目计数 `:202`、`:207` 由 11 改为 12；「页头标题与栏目同名」清单（`:219-230`）加入新键 |
| `.trellis/spec/flower-desktop/frontend/*` | 见第 7 节和文末 |

---

## 2. 模型选择控件

**结论**：仓库里没有统一的模型选择组件，两处各自用原生 `<select>` 加 `window.flowerSelect.mirror` 实现。

- **方式 A：子代理表单，单个下拉，「跟随主会话」加上全部模型**。与「跟随当前模型或模型库任一模型」最接近。
  - 文件：`workbench/ui/agent-editor.js`。HTML 是 `index.html:1054-1057` 的 `select#agent-model`，放在 `.settings-row` 中。
  - `fillModels(current)`（`agent-editor.js:69-80`）：
    - 第一项为 `new Option("跟随主会话", "")`；
    - 然后对每个 `service` 的每个 `models[].id` 生成一项，标签为 `「服务商名 · 模型ID」`，值为 `JSON.stringify([serviceId, modelId])`（`modelValue`，`:59`）；
    - 已保存的模型不在库里时，追加一项 `「<modelId>（已不存在，改用当前模型）」`。
  - 保存时（`agent-editor.js:131-138`）把值解析成 `{ serviceId, modelId }`；值为空表示跟随主会话，此时传 `null`。
  - 主题下拉包装 `mirror`（`agent-editor.js:34-39`）会把行标签的 `for` 改成 `<id>-choice`。
  - 服务商来源：调用方传入 `services: () => state?.modelServices ?? []`（`ui/workbench-automation.js:201-203`）。数据由 Main 的 `state().modelServices` 提供（`main.mjs:632`，`publicService` 在 `model-library.mjs:271-300`，返回 `{ id, name, models: [{ id, context, pricing… }], modelId, … }`）。
  - Main 侧：
    - `agents.mjs:159-168` 的 `validModel` 只校验 `{ serviceId, modelId }` 都是 ≤200 的非空字符串，`:222-223` 允许 `null`。
    - `list-agents` 等处理器用 `agentView` 补 `missing: true`（`main.mjs:3497-3510`，依据是 `modelChoices()`）。
- **方式 B：联网页，两个联动下拉，先选服务商再选模型**。
  - 文件：`workbench/ui/web-settings.js`。`fillModels(preferred)`（`:69-75`）根据所选服务商列出模型，缺省选中该服务商当前的 `modelId`。服务商下拉的 `change` 事件会重新填充模型（`:127`）。
  - 没有「跟随当前」选项。所选模型保存在 `web-search.json` 的 `model: { serviceId, modelId }` 中。
- **Main 按模型引用发请求的现有函数**：
  - `modelFor(ref)` 在 `main.mjs:486-494`：从模型库找服务商与模型，执行 `runtimeSelection`，返回 `{ settings, model, reasoning }`。找不到时抛出「子代理所选的模型已不存在，请在子代理设置中重新选择。」，**文案是子代理专用的**。
  - `modelChoices()` 在 `main.mjs:500-510`：列出可用模型，不可用的跳过。
  - `modelSearch(choice, …)` 在 `main.mjs:1492-1500` 自己做同样的查找，报联网专用的错误。
  - `gateway` 的 `modelRef` 分支在 `main.mjs:1912-1914`：`modelRef ? modelFor(modelRef) : { settings, model, reasoning }`，记账用 `usageSource(service, model)`（`main.mjs:477-479`）。
  - 「跟随当前模型」的后台调用先例是 `openTitleStream`（`main.mjs:4603-4616`）：直接用闭包里的 `settings`、`model`，`reasoning: undefined`，`maxTokens: 256`，`purpose: "title"`，并执行 `onUsage → recordUsage({...info, ...usageSource()})`，不带 `owner`，因此只计入统计。

---

## 3. 输入框上方的上下文详情弹层

**结论**：弹层 `#context-detail` 在悬停或聚焦上下文圆环时出现。内容依次是：上下文 tokens 与上限、进度条、来源说明（「估算值」或「占用待估算」，以及「未识别型号，上限为兜底值」），口径行 `#context-instructions`（「已应用全局指令 · 已读取 FLOWER.md（只读取前 8000 字）」），以及「压缩上下文」按钮。数据来自 `ui.contextUsage(session)`，链路是 Main 的 `handle("context-usage")` 调用 worker 的 `context-usage` 帧。

- HTML：`index.html:346-355`。`#context-meter` 内有 `#context-usage`（圆环按钮）和 `#context-detail`，后者包含 `#context-amount`、`.context-bar`、`#context-source`、`p#context-instructions[hidden]`、`#context-compact`。
- 渲染：`renderer.js:1663-1703`，`showContextUsage(usage)`。
  - 没有会话、没有模型、模型没有 `context`，或处于首页（`data-home="true"`）时，整个计量器隐藏（`:1667`）。也就是说，空白新会话在发出首个请求之前看不到弹层。
  - 口径行在 `:1689-1696`：读取 `usage?.instructions`，`personal` 为真时加「已应用全局指令」，`workspace` 存在时加「已读取 FLOWER.md…」，用「 · 」连接；没有内容时隐藏该行。
- 刷新时机：`refreshContextUsage(reset)` 在 `renderer.js:1705-1715`，按 `contextRevision` 丢弃过期结果。调用点有：
  - 首页状态切换（`:978`）；
  - 会话、模型或运行时变化（`:1852-1858`）；
  - 当前会话的终态（`:2351`）；
  - 保存全局指令后（`:3333`）；
  - 历史失效（`:3687`）。
- 数据源：
  - Main：`main.mjs:4102-4107`，在 `serializeTaskChange` 中执行 `getSessionRuntime(id)`，然后 `runtime.call("context-usage", { session })`。
  - worker：`worker.mjs:1398-1406`，`runtime.getContextUsage(session)` 再加上 `instructions: { personal: Boolean(personalInstructions), workspace: notes && { truncated } }`。`notes` 来自 `workspaceInstructions()`（`worker.mjs:105-128`，带缓存）。
  - `personalInstructions` 的来源：`init` 帧（`worker.mjs:862`，`runtime-host.mjs:306` 的 `call("init", {..., instructions })`），以及 `instructions` 帧（`worker.mjs:1368-1369`）。
- 要显示「记忆：N 条偏好」，有两种接入方式（只说明各自影响的地方）：
  - **在 worker 里加**：worker 需要先通过帧拿到当前工作区与全局偏好，`context-usage` 分支在 `instructions` 旁加一个同级字段（如 `memory: { preferences: N }`）。`testing/context-continuity.test.mjs:192-198` 用 `assert.deepEqual` 比对整个返回对象（含 `instructions: { personal: false }`），新增同级字段会让它失败。`testing/instructions.test.mjs:57,69,76` 只比对 `.instructions`，同级字段不影响它，放进 `instructions` 内部则会影响。
  - **在 Main 的 handler 里补**：拿到 worker 结果后合并记忆计数。这种方式不影响 worker 层测试，但 Main 要知道会话所属工作区（`findSession(id).workspace.id`）。
  - 渲染层两种方式改法相同：在 `renderer.js:1691-1694` 的 `notes` 数组中多加一项，保存记忆后照 `:3333` 的写法调用 `refreshContextUsage()`。
- 规范要求：悬停浮层不能设 `pointer-events: none`，空隙用伪元素桥接（`.trellis/spec/flower-desktop/frontend/index.md` 的 Pre-Development Checklist 中关于「悬停显示的浮层」的条目）。

---

## 4. 对话中的工具步骤展示

**结论**：步骤标题由两部分拼成。动词来自渲染层 `ui/agent.js` 的 `toolActions` 表，按「进行中 / 已完成 / 汇总动作 / 量词」取值。目标来自 worker 在工具开始时调用 `describeTool`，即 `tool-display.mjs` 的 `describeToolCall`。最终文案为 `${动词} ${目标}`，两者之间是**空格**，不是冒号。

- 目标生成：
  - `workbench/tool-display.mjs:24-85`，`describeToolCall(toolName, args, attachmentName, labelPath)`，按工具名分支返回字符串或 `undefined`。可参照的分支有：`update_goal` 在 `:73`，返回「标记已完成」；`report_to_parent` 在 `:75-78`，返回「提问 · 前 40 字」；`web_search` 在 `:46-49`，截到 80 字。
  - worker 注入点在 `worker.mjs:972-979`：`describeTool: (toolName, args) => mcpLabels.get(toolName) ?? describeToolCall(...)`。运行时在 `packages/agent-runtime/src/index.ts:899-900` 调用它，结果作为步骤的 `target`。
- 动词与汇总：`workbench/ui/agent.js:38-66` 的 `toolActions`，格式为 `toolName: [进行中, 已完成, 动作, 量词]`。例如 `web_search: ["正在联网搜索", "已联网搜索", "联网搜索", "次"]`，`report_to_parent: ["正在汇报", "已汇报", "汇报", "次汇报"]`。
  - 目标本身已写明动作的工具（`browser`、`command_job`、`subagent`）把前两项设为空串（`:51-54,61-62`），这时只显示目标。
  - 不在表里的工具一律显示「正在调用工具 / 已调用工具」，折叠摘要里算作「另外 N 项」（`:66`、`stepCounts` 在 `:1218-1231`）。
- 不按路径截断的名单：`ui/agent.js:1234-1246` 的 `plainTargets`。不在名单里的工具，`targetName` 会按 `/` 取最后一段（`:1247-1248`）。因此，内容可能含「/」的记忆目标必须加进 `plainTargets`。
- 渲染位置：
  - 运行中的标题在 `ui/agent.js:1290-1294`，单步行在 `:1313-1325`，相邻同类同状态的步骤合并成一行，显示「已记住 2 条…：a、b」（`:1326-1337`，`timeline` 在 `:1374-1388`）。
  - 导航预览卡用 `stepProgress`（`ui/agent.js:1249-1250`，`renderer.js:589-591`）。
  - 子代理卡片也复用 `agentUI.toolSteps()`（`ui/subagents.js:233`）。整个渲染层只有这一张表。
- 新工具需要改的地方：
  - `tool-display.mjs` 加分支，例如「记住」的目标取内容前若干字，「搜索记忆」的目标取查询词；
  - `ui/agent.js` 的 `toolActions` 加一项，如 `["正在记住", "已记住", "记住", "条偏好"]` 或 `["正在搜索记忆", "已搜索记忆", "搜索记忆", "次"]`，并加入 `plainTargets`；
  - `testing/tool-display.test.mjs` 补断言。
- 想做成「已记住：…」这种冒号格式，有两种写法：
  - 让 `describeToolCall` 返回完整短语，同时把 `toolActions` 的前两项设为空串（同 `browser`）。缺点是运行中与完成后文字相同。
  - 保留动词，接受渲染出来是空格分隔的「已记住 …」。
- worker 侧加工具的先例是目标模式：
  - `goal-tools.mjs`：工具声明、参数校验，执行时经 `hostCall` 交给 Main；
  - `worker.mjs:690-694` 的 `goalCall`，以及授权时按条件追加工具（`worker.mjs:1028`）。

---

## 5. 测试

**结论**：Desktop 测试放在 `apps/desktop/testing/`，使用 Node 自带的 `node:test` 和 `node:assert/strict`。文件名为 `<模块>.test.mjs`；跑真实 Main、worker 和回环模型的集成测试命名为 `<功能>-desktop.test.mjs` 或 `<功能>-host.test.mjs`；Windows 实机脚本命名为 `verify-<功能>-windows.mjs`。测试标题用中文描述行为。

- 运行：`apps/desktop/package.json` 的 `"test": "node --test testing/*.test.mjs testing/preview/demo.test.mjs"`。可在仓库根执行 `npm test -w @flower-ai/flower-desktop`，或在 `apps/desktop` 下执行 `npm test`；单个文件用 `node --test testing/xxx.test.mjs`。
- 根目录命令（根 `package.json:20-29`，以及 `.trellis/tasks/12-15-desktop-subagent-config/implement.md:34-41`）：

  ```bash
  npm test -w @flower-ai/flower-desktop
  npm run build && npm run typecheck   # typecheck 必须在 build 之后跑，否则报 TS6310
  npx biome check apps/desktop          # 根 npm run check 是 biome check --write .（会改文件）
  git diff --check
  ```

  规范出处：`.trellis/spec/flower-desktop/frontend/index.md` 的 Pre-Development Checklist（「改动后运行 `cd apps/desktop && npm test`、`npx biome check apps/desktop`」，以及「根目录 `npm run typecheck` 要在 `npm run build` 之后」）。
- 与新模块最接近的测试：
  - **存储模块**：`testing/permission-rules.test.mjs`（135 行）。
    - 用 `mkdtemp` 建临时目录，用 `test.after` 清理，`createPermissionRules(directory)` 直接实例化（`:11-15`）。
    - 覆盖的用例：按工作区保存与去重，重新实例化后能读回，删除后文件里不留空工作区（`:17-49`）；并发添加（`:72`）；校验与损坏文件（`:82`）。
    - 记忆存储的增删改、上限、凭据拒绝、版本号等可以照这个结构写。
  - **纯函数**：`testing/session-search.test.mjs`（59 行），对 `searchableTurns`、`searchSnippets` 直接断言，适合摘要搜索或片段截取。
  - **账本加真实 Main**：`testing/usage.test.mjs`（518 行），同一个文件里既有纯函数测试，也有 `launchDesktop` 集成测试（`:300`「统计计入自动标题与手动压缩」）。
  - **系统提示注入的集成测试**：`testing/instructions.test.mjs`（96 行）。流程是：`launchDesktop(root)`、`startMockModel({ attachmentReply })`，从中取出 system 消息，`api.saveModel` 配回环模型，`desktop.choose(workspace)` 后 `api.chooseWorkspace()`，再 `api.submit` 并等待 `terminal` 事件。它断言系统提示的内容与顺序、`contextUsage(id).instructions`，以及 `desktop.restart()` 之后的表现。每轮都带上的偏好与个人资料可以照这个写。
  - **后台模型调用**：`testing/session-title-flow.test.mjs`，加上回环模型对标题请求的识别。`testing/mock-model.mjs:96-117` 按 system 消息里是否含「生成会话标题」识别标题请求，单独记入 `observations.titles`，不进入对话请求的观察记录。
- harness 要点（`testing/desktop-harness.mjs`）：
  - 用假 Electron 加载真实 Main 与 preload（`runInNewContext`），新增的 preload 方法会自动出现在 `desktop.api` 上。
  - `desktop.injectWorkerMessage` 在 `:391`。
  - 渲染层脚本的单测方式是用 `runInNewContext` 加载 `ui/*.js` 并注入 `window` 替身，例如 `testing/session-list.test.mjs:9`、`composer.test.mjs:130`。
  - Main 新增 electron 具名导入或 `app.getPath` 的取值时，要同步修改 harness 与 `workspace-panel.test.mjs` 里的假模块（见 spec index 的 Pre-Development Checklist 第 1、2 条）。

---

## 6. Windows 实机验收

**规范要点**（`.trellis/spec/flower-desktop/frontend/windows-verification.md`）：
- 脚本位置与参数：脚本放在 `apps/desktop/testing/verify-*-windows.mjs`，只在 `win32` 上运行，参数为 `<正式 EXE> <新证据目录> <Playwright 目录> [...]`（`:8`）。
- 打包：先 `npm run package:windows -w @flower-ai/flower-desktop -- <electron.zip> <SHASUMS256.txt> <输出>`（`:12-15`）。没有官方 zip 时可以手工组装，在 `verification.md` 中写明来源与 ASAR 哈希（`:114`）。
- 运行方式：用批处理 `run.cmd` 传参，在私有 Win32 桌面通过 `flower-ui-private-desktop.py` 运行，路径都用绝对路径（`:17-25`、`:90-91`）。
- 主进程替身：在 `boot()` 里用 `app.evaluate` 安装，至少包括 `dialog.showOpenDialog` 和 `dialog.showMessageBox` 固定返回 `{ response: 0 }`（`:31`、`:108`、`:117`）。`app.evaluate(fn, arg)` 的第一个参数是 electron 模块（`:40`）。
- 超时：读取都包 20 秒超时，`until()` 轮询有上限（`:39`）。`page.waitForFunction` 不能等待 Promise，要用 `until` 轮询（`:106`）。
- 收尾顺序：在 `catch` 中 `console.error` 并设 `exitCode`；在 `finally` 中给 `app.close()` 加超时，超时就 kill，最后清看门狗（`:41`、`:141-161`）。不能按进程名批量结束进程（`:42`）。
- 主题下拉：用 `#<id>-choice` 打开，再按选项名点击 `option`，不能用 `selectOption`（`:54`）。
- 读到旧状态的问题：
  - 确认框之后要用 `locator.waitFor()` 等待，不能直接用 `isVisible()` 判断（`:104`）。
  - 即改即存的开关要等「已保存，…」提示，不能只读 `aria-checked`（`:124`）。
  - 发消息后要先等模型收到请求，再等会话空闲；草稿首条消息被接受前会话列表为空，「全部空闲」会直接成立（`:68-74`，`:118`）。
- 改动设置栏目时，同步修改 `verify-settings-pages-windows.mjs` 的计数断言（`:113`）。
- 涉及扫描工作区文件的界面，要另在 WSL 工作区验收（`:43`）。
- 产出：脚本结束时写结果 JSON，在任务的 `verification.md` 中把结果逐条对应到验收标准；模拟出来的部分要标「模拟」（`:134-137`）。
- 近期每个脚本都在 `windows-verification.md` 第 3 节有一条说明，写参数、夹具和「N 项」清单（目标模式在 `:63-67`，子代理可配置在 `:68-74`）。

**近期脚本的结构**（以 `apps/desktop/testing/verify-subagent-config-windows.mjs`，443 行为例）：
1. 头注释写清验收范围和可选参数，然后解析参数，不是 `win32` 就报用法（`:1-19`）。
2. 证据目录下建 `local-profile` 和工作区，准备夹具文件（`:20-37`）。
3. 回环模型：`startMockModel({ attachmentReply })` 按 system 内容分流。主会话按 `scene` 依次应答；可选 `hold` 让某次调用等待放行（`:38-81`）。
4. 工具函数：`step`、看门狗 15 分钟（`:85-90`），`until`（`:91-98`），`limit` 30 秒（`:99-103`），以及 `by`、`evaluate`、`state`、`shot`、`idle`、`send`（`:104-124`）。
5. `boot()`（`:162-185`）：用 `electron.launch` 启动，参数带 `--user-data-dir` 与 `--force-device-scale-factor=1`；设定窗口尺寸 1282×801，安装替身，等到 `#new-session:not(:disabled)` 可用。
6. 主体：`try { step("一、…"); …; results.push("…") }` 共 8 项。每项截图并给出中文结论；最后一项检查深色主题、660 宽窗口下没有横向溢出（`noOverflow`）。
7. 写 `<功能>验收.json`（`{ results }`）；失败时截 `失败.png` 并写入 `error`。`finally` 中关闭应用和模型夹具，清看门狗（`:420-443`）。

**新功能验收脚本的写法**：放在 `apps/desktop/testing/verify-memory-windows.mjs`，参数为 `<EXE> <证据> <Playwright>`。用回环模型识别系统提示与用户消息中的记忆块，识别后台摘要请求时参照 `mock-model.mjs` 的标题分流。各项可以覆盖：
- 设置 › 记忆的开关；
- 个人资料保存后，回环模型收到的请求里带上它；
- 偏好的增删改，以及全局与工作区两级；
- 对话里说「记住…」「忘记…」后的工具步骤标题与设置页列表；
- 会话空闲后生成摘要，按工作区列出、查看、逐条删除、按工作区清空、全部清空，每次都有确认框；
- 删除会话后摘要随之消失；
- 关闭开关后不带记忆、不给工具、不生成摘要；
- 重启后数据保持；
- 上下文弹层显示「记忆：N 条偏好」；
- 深色主题、660 宽窗口不溢出。

同时把 `verify-settings-pages-windows.mjs` 的栏目计数改为 12，在 `windows-verification.md` 第 3 节加一条说明，在任务目录写 `verification.md`。

---

## 7. `workbench-contracts.md` 中的相关契约

路径：`.trellis/spec/flower-desktop/frontend/workbench-contracts.md`

| 小节 | 行号 | 要点 |
|---|---|---|
| 全局指令与 FLOWER.md | `:379-420` | ① `saveInstructions(text)` 写入 `workbench.json.instructions`，最多 4000 字，去首尾空白；`init` 帧带上指令，保存后用 `{ type: "instructions" }` 同步给 worker（`:385-393`）。② **系统提示的顺序**：基础提示 → 侧边追问说明 → 口径说明「…冲突时以上文为准」→【个人全局指令】→【工作区约定（FLOWER.md）】，两者都空时不加口径段（`:397`）。③ FLOWER.md 每次授权重新读取，按修改时间与大小缓存，超过 8000 字截断并标 `truncated`（`:398`）。④ 「下一轮生效」，不需要重启 worker（`:399`）。⑤ 必需的测试见 `instructions.test.mjs`、`context-continuity.test.mjs`（`:415-418`）；测试夹具的上下文窗口要留余量（`:412-413`）。 |
| 会话自动标题与用 AI 重命名 | `:460-511` | 后台模型调用的先例：`openModelStream({ settings, model, reasoning: undefined, maxTokens: 256 })`，不占会话运行与队列，不写会话记录；上下文**必须**用 `normalizeContext`，否则 OpenAI 兼容适配会丢掉 system 消息（`:483`）。用户原文放在分隔符内，声明其中的指令不执行（`:484`）。回环模型按 system 中的「生成会话标题」识别（`:503`）。 |
| 设置与管理页：模型库增删、离开确认与即改即存 | `:522-603` | `flowerManagement` 的 `show/leave/back/guard/release/crumbs` 签名（`:538-545`）；已登记 `guard` 的表单清单（`:556`，新页面有表单时要补进去）；即改即存在本页状态行提示「已保存…」，失败时回到实际值（`:558`）；设置栏目侧栏与 Ctrl+K（`:559`）；Windows 验收 `verify-settings-pages-windows.mjs`（`:601`）。 |
| 正文索引、会话搜索与中断恢复 | `:284-336` | 正文索引按 `mtimeMs` 与 `size` 复用，只含提问原话与回复正文，不含工具结果；侧边追问不进入结果；查询至少 2 个码点，每个会话最多 3 条片段（`:303`）。是「搜索过往对话」可以复用的基础。 |
| 删除会话先确认 | `:338-377` | 删除走 `forgetSessions` 和 `cleanDeleted`（`main.mjs:2762`、`:2812`）；记录文件清理失败时，下次启动按 `deletions` 继续清理（`:351-355`）。摘要要随会话删除，挂在这条路径上。 |
| 子代理可配置 | `:2948-3030` | 模型引用 `{ serviceId, modelId }`、`modelChoices` / `modelFor`、`gateway` 的 `modelRef`，以及「已不存在，改用当前模型」的回退（`:2988`）；子代理 IPC 与表单（`:2955-2979`、`:2995`）。 |
| 目标模式 | `:2570-2653` | worker 工具经 `hostCall` 交给 Main 的先例（`:2602-2605`、`:2608`）；系统提示只放不变的内容，每轮变化的内容放在消息的 `note` 里，避免提示缓存每轮失效（`:2646`）。 |
| 推理预览与思考时间线 | `:685-691` | `toolSteps.update(steps, record, waiting)`，相邻同类同状态的步骤合并成一行（`:691`）。 |
| 内置浏览器 | `:2906` | 步骤显示的写法示例：目标写成「打开 host/path」「点击 e12」，动作汇总为「操作浏览器 N 次」。 |
| 多目录工作区 | `:2380` | 工具步骤标题中的路径经 `describeToolCall` 的第 4 个参数 `labelPath` 显示为「目录名/相对路径」。 |
| 用量与费用 | `:1857-1874` | 手动压缩与自动标题没有 `owner`，只计入统计（`:1863`）；后台摘要调用照此处理时会出现在用量统计中。 |
| 工具权限与 MCP | `:762` | 规则文件不升版本号的取舍：旧版把不认识的形状判为无法读取。新存储文件的版本策略可参考这里。 |

---

## 新增记忆页的文件改动清单（只列界面与测试相关；存储、worker 与 Main 的逻辑另见其他调研）

1. `apps/desktop/workbench/index.html`：设置侧栏按钮、`#memory-settings` 区块、CSS 与 JS 引用，需要时加图标符号。
2. `apps/desktop/workbench/ui/management.js`：`panes` 表加 `memory`。
3. `apps/desktop/workbench/ui/memory-settings.js`（新）和 `ui/memory-settings.css`（新，或复用 `tool-settings.css` / `management.css` 的 `.settings-group`、`.settings-row`、`.management-empty`、`.row-reveal`、`.tool-settings-rules`）。
4. `apps/desktop/workbench/renderer.js`：初始化新模块，在 `update()` 中调用 `sync`；上下文弹层 `notes` 加记忆计数；保存后调用 `refreshContextUsage()`。
5. `apps/desktop/workbench/preload.cjs` 与 `main.mjs`：成对的 `memory-*` IPC。
6. `apps/desktop/workbench/tool-display.mjs` 与 `ui/agent.js`（`toolActions`、`plainTargets`）：记忆工具的步骤标题。
7. 测试：
   - 新增 `testing/memory*.test.mjs`（存储单测参照 `permission-rules.test.mjs`；集成测试参照 `instructions.test.mjs` 与 `session-title-flow.test.mjs`）；
   - `testing/tool-display.test.mjs` 补断言；
   - 按实现方式决定是否修改 `context-continuity.test.mjs:192-198`；
   - 可能需要扩展 `mock-model.mjs`，单独识别后台摘要请求。
8. Windows：
   - 新增 `testing/verify-memory-windows.mjs`；
   - `testing/verify-settings-pages-windows.mjs:202,207` 的计数改为 12，`:219-230` 加入新键。
9. 文档：
   - `apps/desktop/workbench/ui/README.md` 组件表；
   - `workbench-contracts.md` 新增「记忆」场景，并更新「全局指令与 FLOWER.md」中系统提示的顺序与 `guard` 表单清单（`:556`）；
   - `windows-verification.md` 第 3 节，错误矩阵 `:113` 的栏目计数说明；
   - `spec index.md` 的 Guidelines 摘要。

## 风险 / 坑

- **默认开启（D2）后，所有集成测试都会多出后台请求**：回环模型对非标题请求统一交给 `attachmentReply`（`mock-model.mjs:96-118`）。会话空闲后自动生成摘要，会让依赖调用次数的断言不稳定，例如 `context-continuity.test.mjs:199-200` 的 `trace.length === previousCalls + 1`、`usage.test.mjs:300` 的统计计数，以及各 Windows 脚本对 `main` / `calls` 的计数。标题请求的做法是按 system 标记分流到 `observations.titles`，没有混入对话请求。
- **`context-usage` 返回值的形状**：`context-continuity.test.mjs:192-198` 对整个对象做 `deepEqual`，`instructions.test.mjs` 对 `.instructions` 做 `deepEqual`。在哪一层加字段、加在哪个对象下，决定哪些既有测试要改。
- **步骤目标按「/」截断**：记忆工具没有加进 `plainTargets`（`ui/agent.js:1234-1246`）时，含「/」的偏好文字只会显示最后一段。动词与目标之间固定是空格（`ui/agent.js:1250,1320`）。
- **`modelFor` 的错误文案是子代理专用的**（`main.mjs:488-492`）。整理用模型直接复用它时，报错会写成「子代理所选的模型…」。
- **设置栏目计数断言**：每加一个栏目都要改 `verify-settings-pages-windows.mjs:202,207`，规范错误矩阵 `windows-verification.md:113` 也有记录。
- **离开确认**：只有表单需要 `guard`。即改即存的开关与下拉不登记 `guard`，但要有「已保存，…」提示和失败回退（`workbench-contracts.md:558`）。验收时要等提示出现，不能只读 `aria-checked`（`windows-verification.md:124`）。
- **主题下拉**：原生 `select` 必须先 `flowerSelect.mirror(field, label)`，并且位于 `label` 内、带 `id`（spec index Pre-Development Checklist）。验收脚本点 `#<id>-choice`，不用 `selectOption`。
- **空状态与工作区名**：
  - 已移除工作区的条目要有兜底标题，如「已移除的工作区」（`main.mjs:2465-2466`，`tool-settings.js:658`）。
  - `state().workspaces` 只含当前已授权的工作区（`main.mjs:644-650`），按工作区列出摘要时要考虑孤儿条目。
- **上下文弹层的可见性**：首页和空白新会话不显示（`renderer.js:1667`），所以「记忆：N 条偏好」在首条消息之前看不到。
- **WSL 与验收环境**：只读设置页和资料目录的功能不涉及 WSL 扫描。但如果要「搜索过往对话原文」并读取会话文件，会话文件在本机资料目录，不在工作区，不受 WSL 影响。
- **Windows 上运行验收脚本的 Node 较旧**，不能用 `Promise.withResolvers`（`windows-verification.md:116`）。

## Caveats / Not Found

- 没有找到可复用的「模型选择」通用组件，两处实现各自维护（见第 2 节）。
- 没有找到现成的「按工作区清空」或「全部清空」界面先例。确认框用 `confirmAction(title, detail, apply, true)`（`renderer.js:755`）。
- 本文没有调研记忆存储、worker 注入与摘要生成的具体逻辑（不在本次问题范围内）。
