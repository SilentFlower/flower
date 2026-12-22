# 技术方案设计：Desktop UI 调整（定制底座 + 体验改进）

> 决定见 `prd.md` D1–D5；上位设计见 `.trellis/tasks/archive/2026-12/12-21-desktop-plugin-design/design.md`（3.0 小内核 + 内置插件、3.3 界面定制四层、第 6 节第 1 阶段）。本文件只管渲染层与少量 Main 窗口同步；插件包加载、`flower-ext`、Main 扩展、策略不在本任务。

## 1. 现有约束与真实锚点

路径相对 `apps/desktop/workbench/`。

- 加载：`index.html` 同步 `ui/theme-preload.js` → 27 个样式表（`ui/tokens.css`、`ui/components.css`、`style.css`、`ui/theme.css` 及各模块 css）→ `defer` 经典脚本（`ui/foundation.js` … `renderer.js` 最后）。CSP `style-src 'self'`、`script-src 'self'`，不许内联 `<style>`/`<script>`，`setProperty` 允许。
- 状态与通信：`renderer.js`（4016 行）持有全部状态，`update()` 逐个调各模块 `sync(next)`，`ui.subscribe` 按 `kind` 的 if-else 分发推送；没有事件总线。`window.flower`（`preload.cjs`）是约 245 个方法的扁平桥。模块是 `window.createXxx(host, deps)` 工厂（deps 手工拼：`showMenu`、`menuNavigation`、`confirm`、`choose`、`toast`、`openSession`…）或 `window.flowerXxx` 单例。
- `index.html` 就是注册表：设置导航 `#sidebar-settings`（12 个静态按钮）、`ui/management.js` 的 `panes`（16 键，含自动化、技能与扩展、伙伴、群聊 4 个整页）与 `guard`（`Map<页键, 判断函数[]>`）；右栏 `ui/workspace-panel.js` 的 `tabs`（6 个，按钮静态在 html）、`setMode`、`load()` 按 `mode` 字符串分支；侧栏 `.sidebar-workflows` 静态；输入框按钮静态（群聊另一套），收起靠 `style.css` 的 `@container composer-tools` 三级断点；「+」菜单静态；首页 `#empty`、`#home-suggestions` 静态；约 20 个弹层壳、99 处静态 `settings-row`；图标是 67 个 `<symbol id="icon-*">` 精灵，`flowerUI.icon(name)` 引用，`currentColor` 描边。
- 样式：变量约 45 个（`ui/tokens.css`，深色在 `ui/theme.css` `:root[data-scheme="dark"]` 覆盖 19 个），间距只有 `--space-2/3` 且未被引用；字面字号约 245 处、字面圆角约 100 处、按钮高度约 10 档；菜单 7 套以上（`.tier3-menu` 约 16 个空壳、`#workspace-menu`、`.composer-add-menu`、`#sidebar-options`、`.model-picker`、`.write-mode-picker`、`.theme-select-menu`），只有 `showMenu`/`menuNavigation` 两个公共函数；危险样式 4 套。`@keyframes` 13 个，transition 时长散写，`prefers-reduced-motion` 逐文件约 25 处。
- 主题：`theme-preload.js` 读 `localStorage["flower.desktop.appearance.v1"]`，把 `data-scheme` 与 `--accent` 等以内联样式写在 `<html>`（压过任何样式表），对比度按固定底色计算。Main `createWindow` 的 `backgroundColor` 按系统深浅取，只有 `setTitlebarTheme` → `setTitleBarOverlay` 同步标题栏。终端配色写死在 `ui/native-panels.js`，Monaco 兜底色在 `ui/code-viewer.js`；右栏浏览器是 Main 的 WebContentsView，压在 DOM 之上，有弹层时移开。
- 规范与测试约束：`contracts/queue-steer-and-sidechat.md`（入队、取消、插话语义）、`contracts/thinking-preview.md`（`thoughts` 结构与「已处理 N 秒 · …」摘要，`verify-ux-tier1-windows.mjs` 正则断言）、`contracts/regenerate-and-shortcuts.md`（`table` 动作枚举、Alt/Shift 不命中）、`contracts/sidebar-home-and-workspaces.md`（`carryPrompt`、首页）、`contracts/settings-and-management.md`、`pre-dev-checklist.md`（不跟随时不逐帧写 `scrollTop`）；`verify-windows.mjs` 断言窗口标题「Flower Desktop」与发送按钮 title。测试：`node --test testing/*.test.mjs`；`testing/desktop-harness.mjs` 用假 Electron 跑真实 Main 与 preload（没有真实 DOM 与布局）；依赖里已有 `linkedom` 可做 DOM 单测；真实界面只在 Windows 候选包脚本里验。Electron 45。

## 2. 方案对比

| 维度 | A：分四步渐进（采用） | B：一次重写为插件模块 | C：只做样式统一 |
| --- | --- | --- | --- |
| 思路 | ①样式底座与主题服务 → ②渲染层内核与注册表，入口与容器由注册表生成，页面内容先由薄适配器把现有 DOM 挂进去 → ③体验项 → ④示例皮肤验收 | 删掉 `index.html` 的静态页面，所有页面改为插件模块自建 DOM | 只收口变量、菜单、按钮 |
| 优点 | 每步可单独验收、回退；外观与行为基本不变 | 一步到位，内置插件真正只用公开接口 | 最小 |
| 风险 | 第 ② 步后页面内部仍是旧模块（经适配器接入），「只用公开接口」先守住插件目录，旧模块逐步迁入 | 数千行回归，内测时间拖穿 | 违背 D1，插件无处登记 |
| 结论 | ✅ | ❌ | ❌ |

## 3. 精确契约

### 3.1 变量（第 ① 步）

- 三层，统一定义在 `ui/tokens.css`（深色覆盖仍在 `ui/theme.css`）：
  - 基础刻度：`--text-xs…2xl`（沿用）、`--space-1…8`（4px 栅格）、`--radius-s/m/l/full`（`--radius` 改名 `--radius-m`，引用一次改完，不留别名）、`--control-s/m/l`（按钮与输入框高度 24/32/38）、`--motion-fast/normal/slow`（120/180/260ms）与 `--ease`。
  - 语义（沿用现名，不加前缀以免全量改名）：`--canvas`、`--sidebar`、`--surface`、`--wash`、`--hover`、`--ink`、`--muted`、`--line`、`--edge`、`--accent*`、`--good*`、`--danger*`、`--warn*`、`--focus`、`--code-*`、`--shadow*`；新增 `--terminal-*`（16 色 + 前景/背景/选区）。
  - 组件专用：`--sidebar-bg`、`--composer-bg/radius/border`、`--message-user-bg/radius`、`--menu-bg/radius/shadow`、`--button-radius`、`--tab-*`、`--settings-row-*`、`--titlebar-*` 等，缺省引用语义层。
  - 布局：`--layout-sidebar-side`（`left|right`，经 `grid-template-areas`）、`--layout-sidebar-width`、`--layout-thread-width`（现 914px）、`--layout-density`（`1` 为现状，`0.85` 紧凑），由 `.workbench` grid 与主要容器读取。侧栏换边不只是 CSS：管理页布局（`ui/management.css`）、右栏左右停靠与放大（`ui/workspace-panel.css`）、拖宽计算（`ui/workspace-panel.js` 现按 `innerWidth - clientX`）都按 `sidebarSide` 计算；主题服务在布局变量变化后发 `theme` 事件，`ui/native-panels.js` 据此显式刷新浏览器视图边界（尺寸不变、只换位置时 `ResizeObserver` 不会触发）。
- 机械收口：字面字号就近映射到 `--text-*`（12.5→12、11.5→12、13.5→13、10.5→11、9→11）；字面圆角映射到 `--radius-*`（999px、99px、50% → `--radius-full`）；按钮高度收为三档；transition 与动画时长改用 `--motion-*`；`@media (prefers-reduced-motion: reduce) { :root { --motion-*: 0ms } }` 一处生效，逐文件的旧查询保留（不改动画名与行为）。
- 公开变量清单 `ui/kernel/tokens.json`（名字、层、说明）是插件接口；`testing/ui-tokens.test.mjs` 检查清单里每个变量在 `tokens.css` 有定义、内置皮肤覆盖的变量都在清单里、样式表不再出现清单外的十六进制颜色（`code-highlight.css` 与 `--terminal-*` 默认值除外）。

### 3.2 皮肤与主题服务（第 ①、② 步）

- 皮肤 `{ id, name, tokens: { light: {}, dark: {} }, css?: string, icons?: { [name]: svg }, window?: { material?: "mica"|"acrylic", wallpaper?: string } }`；只接受清单内变量名，其余忽略并记入插件告警。内置皮肤「Flower」= 现状（覆盖为空）。
- 优先级：样式表默认值 < 皮肤变量（主题服务以 `setProperty` 写到 `<html>`）< 用户在外观里明确改过的强调色、成功色、危险色。外观记录升到 `flower.desktop.appearance.v2`，颜色改为 `overrides: { accent?, success?, danger? }`，只有用户在外观页改动的颜色才写入；从 v1 迁移时，等于旧默认值的颜色视为未改（现有保存会把默认颜色一并写入）。对比度校正改为按当前皮肤解析后的 `--surface`/`--canvas` 计算，`--good-tint`/`--danger-tint` 随之重算。
- 首帧：`localStorage["flower.desktop.skin.v1"]` 存 `{ id, tokens, css, window }` 快照；`theme-preload.js` 首帧前应用变量；新增同步脚本 `ui/skin-link.js` 放在最后一个样式表之后，有 `css` 时插入 `<link rel="stylesheet" blocking="render">`，保证皮肤样式表在首帧前生效且排在内置样式之后。插件在后续 `defer` 阶段才激活，首帧只按快照套用；激活完成后若快照的皮肤没有登记（插件被停用或卸载），回落「Flower」并清快照（这种失败情形允许一次重绘）。皮肤样式表 `onerror` 时移除该链接与已写变量，回落「Flower」。
- 窗口：`setTitlebarTheme` 的参数由 `"light"|"dark"` 改为 `{ scheme, background, symbol }`（`preload.cjs` 与 Main `titlebar-theme` 同步改）；`theme-preload.js` 按实际颜色组合去重（不再按 `scheme` 去重，否则同为深色的两款皮肤切换时窗口底色残留）。Main `setBackgroundColor` 并写 `userData/window-theme.json`：`{ mode, light: { background, symbol }, dark: { background, symbol } }`；下次 `createWindow` 时 `mode` 为跟随系统则按 `nativeTheme` 取对应一组，否则取强制的一组（去掉强选深浅与系统相反时的底色闪烁，也不在系统切换深浅后误用上次底色）。`window.material` 经新增 IPC `setWindowMaterial` 调 `setBackgroundMaterial`（仅 win32 且系统支持，否则忽略），切回没有材质的皮肤时显式设回 `none`；皮肤负责把 `--canvas`、`--sidebar` 设成带透明度的值。`wallpaper` 写到 `--app-wallpaper`（`[data-region="app"]` 的背景），只能是本机文件或包内资源（CSP 不放开远程）。
- 原生与隔离视图：主题服务发出 `theme` 事件（带解析后的变量值）；`ui/native-panels.js` 用 `--terminal-*` 重设 xterm 配色，`ui/code-viewer.js` 用 `--code-*` 与语义色重设 Monaco 主题；右栏浏览器网页、系统菜单与系统对话框不受皮肤影响（写进限制）。
- 图标：皮肤 `icons` 与 `ctx.icons.replace` 替换精灵里对应 `<symbol>` 的内容；SVG 用 `DOMParser("image/svg+xml")` 解析，拒绝 `<script>`、`<style>`、`<foreignObject>`、`on*` 属性、外链 `href`，要求 `viewBox`；停用即恢复原内容。模型厂商图标（`ui/models/*.svg`）不在替换范围。

### 3.3 区域与部件标记（第 ① 步）

- `data-region`：`app`（`.workbench`）、`titlebar`、`sidebar`、`sidebar-nav`、`session-list`、`main`、`thread`、`composer`、`panel`、`panel-tabs`、`settings-nav`、`settings`、`page`、`dialog`、`menu`、`toast`、`overlay`、`home`。
- `data-part`（可带 `data-id`、`data-role`、`data-state`）：`session-row`、`session-title`、`message`（`data-role="user|assistant"`）、`message-header`、`message-actions`、`message-body`、`thinking`、`step-list`、`composer-input`、`composer-button`（`data-id`）、`send-button`（`data-state="send|queue|stop"`）、`panel-tab`（`data-id`）、`settings-group`、`settings-row`、`menu-item`（`data-tone="danger"`）、`home-title`、`home-suggestion`、`toast-item`。
- 清单 `ui/kernel/markers.json`。静态标记由 `testing/ui-markers.test.mjs` 用 `linkedom` 解析 `index.html` 检查；动态标记（会话行、消息、步骤等）由生成函数的单测与 Windows 脚本 `verify-ui-pass-windows.mjs` 逐项 `querySelector` 检查。

### 3.4 公共部件（第 ① 步，第 ② 步经 `ctx.components` 公开）

- 菜单：一套 `.menu`/`.menu-item` 样式（读 `--menu-*`）与生成函数 `flowerUI.menu(items, { anchor, align })`（条目 `{ id, label, icon?, tone?, disabled?, checked?, onSelect }` 或分隔线），内部复用 `showMenu`、`menuNavigation`。7 套菜单的外观改用这套样式；`.tier3-menu` 空壳与 `#workspace-menu`、`#sidebar-options` 改用生成函数；模型选择器、权限选择器保留各自内部布局，只换外层表面样式。原生 `popovertarget` 的「+」菜单改为生成函数（第 ② 步随输入框注册表）。
- 按钮：`.button` 三档 `data-size="s|m|l"`；危险统一为 `data-tone="danger"`（实心与 quiet 两种外观），一次迁移全部使用点并删掉 `danger-item`、`danger-action`、`destructive`，同步改 `verify-settings-pages-windows.mjs` 的类名断言。
- 确认框、三选框、提示条：沿用 `openConfirm`、`chooseAction`、`flowerToast`，对外包装为 `ctx.components.confirm/choose/toast`。公共菜单与对话框一律用原生 `popover` 与 `dialog`，以便进入现有的浏览器视图遮挡判断（`:popover-open`、`dialog[open]`）；插件自建的普通 DOM 浮层不进入，属悬浮层限制。
- 设置行：`flowerUI.settingsGroup(title)`、`flowerUI.settingsRow({ label, hint, control })`，新代码用它；静态的 99 处不在本任务改写。

### 3.5 渲染层插件内核（第 ② 步）

- `ui/kernel/plugins.js` → `window.flowerPlugins`：
  - `define({ id, name, basic?, order?, apply(ctx) })`：内置插件在 `ui/plugins/<id>/plugin.js` 里调用，`define` 是元数据的唯一来源；`flower-plugin.json` 等插件第 2 阶段 Main 侧加载器出现时再给内置插件补上（届时由清单生成脚本标签与元数据），本任务不维护两份。
  - 激活：`renderer.js` 建好内核动作后、首个 `update()` 前，按 `order` 依次 `apply(ctx)`；单个插件抛错只跳过它并记告警（设置「插件」页标红），其余照常。
  - `ctx`：`id`；`on(event, fn)`（事件总线：`state`、`push`、`theme`、`session`、`navigate`，由 `update()`、`ui.subscribe` 与内核动作统一发出）；`state()`；`host`（`window.flower` 桥，受信插件才有，第 2 阶段起企业扩展同样拿到）；`actions`（内核动作：`openSession`、`newSession`、`openSettings(id)`、`openPanel(id, context)`、`openPage(id)`、`submit(text)`、`cancelRun(sessionId, runId)`）；`components`（3.4）；`storage`（`localStorage` 前缀 `flower.plugin.<id>.`）；各注册表（3.6）；`theme`、`icons`。
  - 作用域清理：`ctx` 上的登记、监听、计时器都记在插件作用域里，停用时逆序释放并通知注册表重绘。
- 守卫：`testing/ui-plugins.test.mjs` 检查 `ui/plugins/*/` 只通过 `ctx` 访问内核（禁止引用 `window.flower`、`flowerManagement`、`agentUI` 等内核全局与 `renderer.js` 内部函数名），且每个 `plugin.js` 在 `index.html` 有对应 `<script>`。插件目录外的旧模块（`tool-settings.js` 等）本任务不迁，由插件的薄适配器调用，后续逐个迁入目录。

### 3.6 注册表与内置插件（第 ② 步）

| 注册表 | 登记项 | 现有代码的去向 |
| --- | --- | --- |
| `ctx.settings.add` | `{ id, title, icon, group: "main"\|"system", order, mount(el) → { dirty?(), dispose?() } }` | `#sidebar-settings` 导航与 `panes`/`names` 改由登记生成；12 个设置页各一个内置插件，`mount` 把现有页面元素移入容器。离开守卫沿用 `ui/management.js` 现有语义：同一页的多个 `dirty` 判断聚合（如伙伴页的两套）、`release(step)`、`back()` 与失败复位不变 |
| `ctx.pages.add` | `{ id, title, mount(el) → { dirty?(), leave?(), dispose?() } }` | 自动化、技能与扩展、伙伴、群聊 4 个整页 |
| `ctx.sidebar.add` | `{ id, title, icon, order, page?: id, onClick? }` | `.sidebar-workflows` 的全部入口；指向整页的用 `page`，不另设一套 |
| `ctx.panel.add` | `{ id, title, icon, order, mount(el) → { show(context), hide(), release?() → Promise<boolean> } }`（`release` 沿用文件编辑器现有的保存、放弃、取消与保存失败处理） | `tabs`、`setMode`、`load()` 的 `mode` 分支改为按登记分派；文件、Git、终端、浏览器、任务、追问各一个内置插件；子代理与委派两个伪页签保持现状（作为 `context` 打开任务页签） |
| `ctx.composer.addButton` / `addMenuItem` | `{ id, title, icon, side: "start"\|"end", order, collapse: 1\|2\|3, render?(el) \| onClick }`；「+」菜单条目 `{ id, label, icon, onSelect }` | 主会话输入框按钮与「+」菜单；`collapse` 对应现有三级容器断点；群聊输入框本任务不改 |
| `ctx.views.replace` | `home`、`empty`、`session-row`、`message-header`；替换函数拿到与内置实现相同的数据，返回内容元素，外层元素、事件与标记由内核保留 | 首页（3.7 的建议与连接卡片做成内置 `home` 视图）、会话行内容、消息头内容 |
| `ctx.overlay.add` | `{ id, render(el) }`，挂到 `[data-region="overlay"]` | 新增；盖不住右栏浏览器（原生视图在 DOM 之上） |
| `ctx.theme.register` / `ctx.icons.replace` | 3.2 | 内置「Flower」皮肤与第 ④ 步的示例皮肤 |

- 登记项拥有自己的全部入口：控件初始化、状态同步（登记项的 `sync(state)`，由内核在 `update()` 时调用，取代 `renderer.js` 直接写静态节点）、快捷动作与外部打开入口。外部入口（如 Agent 打开网页、转追问、打开文件、推送 `kind` 处理）一律经 `ctx.actions.openPanel/openSettings/openPage`，目标未启用时返回 `false` 并不执行原动作。
- 停用：设置新增「插件」页，列出内置插件与开关，停用状态存 `localStorage["flower.desktop.plugins.v1"]`（企业策略 `builtins` 在插件第 3 阶段由 Main 下发并覆盖）。停用流程：正在显示的先走离开守卫（设置与整页走 `release(step)`，页签走 `release()`），确认为真后才注销、销毁并写入停用状态；取消或保存失败则不停用。
- 本任务的基础插件（不可停用）：背后有仍在运行的能力、停用界面会让能力在看不见处继续工作的，以及默认页——模型与服务商、外观、插件三个设置页，文件（默认页签）、浏览器、任务、追问页签，自动化、技能与扩展、伙伴、群聊四个整页。可停用：Git、终端页签，用量、全局指令、记忆、联网、MCP、权限规则、推送渠道、应用更新、诊断、快捷键设置页，输入框的计划、目标、联网、权限按钮。等插件第 2 阶段内置工具组也成为插件后，浏览器等才可连同能力一起停用。

### 3.7 体验项（第 ③ 步）

- 发送键兼停止：回车提交与按钮停止分开——`bindComposer` 的回车只做发送与入队，输入为空时回车不做任何事，永远不会触发停止。按钮的 `data-state`：当前会话有可取消的运行（与回复头部「取消任务」同一条件，有实际 `requestId`/`runId`；上下文压缩不算）且输入为空 → `stop`，点击调 `ui.cancel(session, id, runId)`；输入有内容 → 按现有 `syncSend` 判断（会话忙或队列非空，含取消后暂停的队列）为 `queue`，否则 `send`。回复头部「取消任务」保留。群聊：`group.running` 且输入为空时按钮为停止（调 `host.stopGroup`），有内容时保持现有讨论插话与分工补充语义（`group-chat.mjs` 现有分流）。入队、取消与插话语义不变。
- 思考与步骤：思考时长只作本次运行的展示数据——渲染层按 `requestId` 与段序号记录每段起止，终态 `reloadHistory()` 用历史覆盖内存记录时按同一键合并回去；不持久化、不改 worker 与 `thoughts` 结构，重启或重读旧会话时显示「思考」不带秒数（`thinking-preview.md` 补一句说明）。思考结束后折叠为一行「思考 N 秒」，点开看全文。步骤列表运行中标题后显示实时计时（每秒只刷新计时文本）；运行中展开区只显示最近 5 步（仅展示裁剪），计数、合并与思考插入位置仍用全量步骤；结束后摘要「已处理 N 秒 · …」格式不变。
- 草稿：`localStorage["flower.desktop.drafts.v1"]`，身份四类——正式会话 `session:<id>`；首页与尚未发送的新会话（Main 里临时会话的随机 ID 重启后不再存在）统一记在 `home`，重启后出现在新会话输入框；群聊 `group:<id>`。输入 400ms 防抖写入；切换时立即保存原会话的快照并取消其待写任务；发送成功或删除会话时取消对应待写任务，并且只在「提交时的身份与文字版本」与当前一致时才清除（群聊异步发送完成时不清掉用户已切去的另一个群的输入）；单条 20000 字、最多 200 条，超出删最旧；`carryPrompt` 迁移规则不变。附件仍由 Main 按现有生命周期持久化，技能与点名子代理不进草稿。
- 长对话：本任务改为先测量。现状是切换会话时销毁并重建全部轮次、只按像素恢复位置，且滚动容器关闭了 `overflow-anchor`，直接上 `content-visibility` 会让恢复位置与向上阅读跳动。第 ③ 步用 200 轮的合成会话在 Windows 上量切换耗时与滚动帧率，超过 300ms 或明显掉帧时另立任务做（届时按「首个可见轮次 + 轮内偏移」恢复位置），未超过则不动。
- 首页：内置 `home` 视图从 20 条建议池里随机取 4 条，悬停出现「换一批」「不再显示」（存 `localStorage["flower.desktop.home.v1"]`，外观页可恢复）；点击仍是追加到输入框。没有可用模型（`state.model` 为空或 `modelSettings.keyUnavailable`）时，建议区上方显示「连接模型服务」卡片，按钮走 `openModelSettings`。
- 消息操作一致：助手消息的操作按钮改为悬停或聚焦时显示，最后一条与运行中的消息常显；用户消息不变。调整只用透明度与 `visibility`，不改 DOM 顺序（右对齐依赖兄弟选择器）。
- Ctrl+1～9：用平台修饰键（Windows 为 Ctrl、macOS 为 Cmd，与 `ui/shortcuts.js` 现有约定一致），编号提示与切换动作用同一个键；按侧栏**可见会话行**的顺序（含分组、折叠、筛选后的结果）切到第 N 个，切换复用 `goToConversation()`；按住 500ms 在可见行上显示序号。沿用现有输入法组合中、重复按键、弹窗打开、`inert` 时不触发的规则。`flowerShortcuts.table` 新增动作 `switch-session-<n>`，帮助与设置清单同步；右栏浏览器与终端获得焦点时按键不进入页面，不触发。
- 品牌与文案：品牌集中到 `ui/kernel/brand.js`（`product: "Flower Desktop"`、`name: "Flower"`）——系统层面（窗口标题、托盘提示、通知标题、安装包）用产品名，界面里称呼与回复署名用短名，首页字标作为图形保留并改读短名；Main 侧经同一默认值。提示语规则：完整句子以「。」结尾，按钮、标签、短状态不加句号；收口已知的不一致处。

## 4. 并发、超时与失败

- 插件激活与挂载：每个 `apply`/`mount` 包 try/catch，失败的插件不登记任何东西（已登记的回滚），容器显示「此页面未能加载」；不影响其他插件与内核。
- 停用中的页面：先走离开守卫（可能弹确认或保存），结果为假（取消、保存失败）则不停用；`dispose` 抛错只记告警。
- 主题：快照解析失败、皮肤缺失 → 回落「Flower」并清快照；`setWindowMaterial` 失败忽略；图标 SVG 校验失败只跳过该图标。
- 计时器：步骤计时每会话一个 1 秒计时器，运行结束、切换会话或视图销毁时清除。
- 草稿写入：防抖合并；`localStorage` 写失败（配额）时删最旧条目重试一次，仍失败则只留内存并在控制台告警。
- 原生视图：注册表新增的弹层、悬浮层沿用现有遮挡判断（弹层打开时移开浏览器视图）；悬浮层不触发移开（否则会一直挡住浏览器），因此悬浮层在浏览器区域不可见。

## 5. 验证计划

- 单测（`node --test`，`linkedom`）：插件内核（激活顺序、抛错隔离、作用域释放、停用重绘）、各注册表（排序、移除、`dirty` 守卫）、主题服务（层叠优先级、对比度按皮肤底色、快照回落）、SVG 校验、变量清单与标记清单守卫、草稿存储（防抖、上限、清理）、可见会话行编号、发送键状态计算。
- 桌面测试（假 Electron）：`setTitlebarTheme` 携带底色写入 `window-theme.json`、下次创建窗口读取；`setWindowMaterial` 非 win32 忽略；`thoughts` 带 `ms` 的透传与旧记录兼容。
- Windows 候选包：新增 `verify-ui-pass-windows.mjs`——标记逐项存在；临时测试插件（只在测试开关下加载）动态加设置页、页签、侧栏入口、工具栏按钮、悬浮层并移除，替换首页与会话行；停用与启用内置页签；三款测试皮肤换色、换布局、换图标、首帧不闪（启动截图对比）、切回恢复；发送键三态、思考折叠与计时、草稿重启后仍在、Ctrl+数字切换；并更新受影响的旧脚本（`verify-windows.mjs` 发送 title、`verify-ux-tier1-windows.mjs`、`verify-sidebar-home-windows.mjs`、`verify-regenerate-shortcuts-windows.mjs`、`verify-settings-pages-windows.mjs` 的 12 个栏目与危险类断言）。全量旧 Windows 脚本回归。
- 各步必须独立验收的回归点：① 一款最小测试皮肤验变量、布局（含侧栏换边时浏览器视图位置）、图标、冷启动（强制深浅与系统相反、同为深色的两款皮肤互切、退出期间系统切换深浅、快照失效）与恢复；② 停用后状态推送不报错、外部入口不再打开已停用页签、文件页签修改后停用时取消与保存失败、浏览器遮挡、重新启用后不重复监听；③ 空输入回车不停止、取消后暂停的队列、新会话草稿重启后在首页、群聊异步发送期间切群、终态历史覆盖后思考秒数仍在、长对话测量数据。
- 「外观基本不变」：第 ① 步前后各截一组固定页面（首页、会话、设置各页、右栏各页签，浅色与深色），逐张人工对比，差异列表随提交说明。
- 每步写后红队 `--mode diff`；规范在第 ②、③ 步收尾时更新（新增 `contracts/ui-kernel-and-skins.md`，修改 `thinking-preview.md`、`regenerate-and-shortcuts.md`、`sidebar-home-and-workspaces.md`、`settings-and-management.md`）。

## 6. 分步与提交

1. **样式底座与主题服务**：变量三层与布局变量、机械收口、菜单与按钮与危险样式统一、标记、主题服务（内置皮肤、快照、首帧、窗口底色、终端与 Monaco 同步、图标替换）、公开清单与守卫。外观基本不变。
2. **渲染层内核与注册表**：插件内核、事件总线、`ctx`、9 个注册表、内置插件目录与适配器、「插件」设置页、守卫测试。外观与行为不变。
3. **体验项**：3.7 全部。
4. **示例皮肤验收**：DeepSeek Desktop 风、Claude Desktop 风、紧凑高密度三款，只用前三层；缺口回补到第 ①～② 步的接口后定稿清单。参照材料届时决定（官方 npm Web 界面或用户截图）。

每步：单测 + 桌面测试 + Windows 候选包验收 + 写后红队，单独提交推送。

## 7. 写前红队修订记录（2026-12-22，第 1 轮）

全部采纳：空输入回车会触发停止（回车与按钮停止分开、停止条件同回复头部、压缩不算、暂停队列仍入队、群聊保留插话分流）；停用后旧路径仍直写静态节点与打开已停用功能（登记项拥有初始化、状态同步与外部入口，动作经 `ctx.actions` 判可用，背后有运行能力的页签与整页本任务列为基础插件）；页签离开守卫断裂（页签 `release()→Promise<boolean>`，管理页沿用聚合 `dirty` 与 `release(step)`，确认为真才停用）；侧栏换边缺布局计算与浏览器视图刷新（相关计算按 `sidebarSide`，`theme` 事件后显式刷新边界；公共弹层用原生 `popover`/`dialog`）；思考时长无持久来源（限定为本次运行展示数据，终态合并保留，不改 worker）；临时会话草稿身份与写入竞态（四类身份、取消待写、按提交版本清除）；`content-visibility` 破坏滚动恢复（改为先测量）；主题优先级缺旧配置迁移与同色系窗口同步（外观 v2 显式 `overrides`、v1 默认值视为未改、按颜色组合去重、`window-theme.json` 分深浅存）。P2：快捷键用平台修饰键与现有规则；删去 `flower-plugin.json` 双份元数据与 `legacy.json`、侧栏入口合并为一套；危险样式一次迁移不留别名。

## 8. 实现调整记录

### 第 ① 步拆为 1a（样式收口）与 1b（主题服务）

- 1a 已做：刻度变量（`--text-2xs…2xl`、`--space-*`、`--radius-s/m/l/xl/full`、`--control-s/m/l` 即 24/28/32、`--field-height` 38、`--motion-*`、`--ease`）、布局变量（`--layout-sidebar-min/max`、`--layout-thread-width`）与组件变量（侧栏、标题栏、会话行、输入框、用户消息、按钮、菜单）；字面字号、圆角、动效时长机械替换（字号 230 处、圆角 43 处、时长 28 处，偏差不超过 1px 与 30ms）；按钮类控件高度收为三档（94 处，行、头像、输入框不动）；危险样式统一为 `data-tone="danger"`（`flowerUI.button` 的 variant 里写 `danger` 即转成该属性）；菜单外观统一为 `[data-region="menu"]` + `--menu-*`（20 个静态菜单与 `flowerSelect` 生成的菜单）；区域与部件标记；公开清单 `ui/kernel/tokens.js`、`ui/kernel/markers.js`（用 JS 而非 JSON：1b 的主题服务要在页面里读，`file:` 下取 JSON 受限）；守卫测试 `testing/ui-tokens.test.mjs`；截图对照脚本 `testing/verify-ui-screens-windows.mjs`。
- 与 3.1–3.4 的差异：
  - 间距不做全量替换（1318 处字面值，大量 5/7/9px 不在 4px 栅格上，全量取整会让界面整体变样）；疏密改由组件变量承担（会话行、菜单条目、控件高度等），删去 `--layout-density`。
  - `--layout-sidebar-side`（侧栏换边）移到 1b：它要改拖宽计算、停靠、放大与浏览器视图边界，并依赖主题服务的 `theme` 事件。
  - 菜单生成函数 `flowerUI.menu` 移到第 ② 步随 `ctx.components` 一起做；1a 只统一外观。
  - 标记清单去掉 `message-actions`（操作按钮直接在消息头里，加容器会破坏右对齐的兄弟选择器）与 `menu-item`（用 `[data-region="menu"] .button` 定位），增加 `turn`（一轮）与 `home-suggestions`。

### 1b（主题服务）实现与 3.2 的差异

- 窗口：一个 IPC `setWindowTheme({ mode, scheme, skin, background, symbol, material })` 取代 `setTitlebarTheme` 与单列的 `setWindowMaterial`。`background`、`symbol` 取解析后的 `--canvas`、`--ink`（与原内置配色同源）；`mode` 记已保存的模式，预览中途的模式不写。`window-theme.json` 放在 `local-workbench/`，内容 `{ mode, skin, material, light?, dark? }`，换皮肤即丢掉另一深浅的旧颜色。材质只在 Windows 11 22H2（内部版本 22621）起生效，开着材质时窗口底色全透明；先换材质再设底色（去掉材质时 Electron 会把底色重置为白色，实机验到）。
- 墙纸改为变量 `--app-wallpaper`（可按深浅分别给），`window` 只剩 `material`。
- 不新增 `--terminal-*`：终端与 Monaco 本来就读 `--code-bg/--code-ink/--code-line/--code-muted/--accent`，代码区与终端按深色底设计（高亮与 16 色固定）。要做浅色代码区需连高亮色一起开放，等第 ④ 步示例皮肤确有需要再加。
- `theme` 事件落为 `window` 上的 `flower-theme`，每次重绘与皮肤样式表加载完各发一次；`native-panels.js`（终端配色、浏览器视图边界）与 `workspace-panel.js`（代码查看器）由监听 `<html>` 属性改为监听它。
- 外观 v2 对外仍是平铺接口（`saved`、`apply`、`save` 用三种颜色的实际取值），内部存 `overrides`：与皮肤种子色相同视为没改过，但已存的改动原样保留；「恢复默认」走新增的 `reset()`。种子色取皮肤浅色一组的颜色，没有再取深色一组，再没有用 Flower 默认；皮肤只给了一种深浅的颜色时，另一深浅用种子色按可读性校正。皮肤的非十六进制颜色原样使用，派生色由皮肤负责。成功色、危险色的浅底只在用户改过时重算，Flower 默认外观不变（截图对照差异 ≤0.06%）。可读性参照取皮肤 `--hover/--sidebar/--canvas/--surface` 中对比最弱的一个，皮肤没给时沿用原固定底色。
- 皮肤 `css` 是样式表地址；`ui/kernel/tokens.js` 改为在 `theme-preload.js` 之前同步加载（首帧就要按清单过滤变量），`ui/skin-link.js` 只调用 `flowerTheme.mountStyles()`。快照核对（`settle`）在 1b 放在 `DOMContentLoaded`（只有内置皮肤）；第 ② 步改由插件内核在插件激活后调用。
- 侧栏换边：`@container style(--layout-sidebar-side: right)` 分别写在 `style.css`、`workspace-panel.css`、`management.css` 末尾（覆盖各自文件里的原规则）。标题栏占满第一行、侧栏从第二行开始，避开 Windows 右上角的系统按钮；右栏停靠左右仍相对聊天区，放大时让出侧栏；拖宽改按面板自身边缘计算，不再假定面板贴窗口右缘。守卫测试把 `style(--x:` 也算作消费点。
- 图标校验用元素白名单（svg、g、path 等纯图形元素），拒绝事件属性、`style` 属性与非 `#` 开头的链接，要求声明 SVG 命名空间与 `viewBox`；图标根元素的绘制属性搬到替换后的 `<g>` 上。
- 外观页暂不加皮肤选择（内置只有 Flower），第 ④ 步随示例皮肤一起加。

### 第 ② 步拆为 2a（内核与设置、整页、侧栏入口）、2b（右栏页签）、2c（输入框、视图替换、悬浮层）

- 2a 已做：`ui/kernel/plugins.js`（`define`、`registry`、`activate`、`setEnabled`、`list`、`emit`），`renderer.js` 在首个状态推送前激活；`management.js` 提供 `settings`、`pages`、`sidebar` 三个登记入口，设置导航与侧栏工具入口由登记生成（`index.html` 只留容器）；17 个内置插件（12 个设置页、4 个整页其中自动化与技能带侧栏入口、新增「插件」页）；停用状态 `flower.desktop.plugins.v1`；守卫与内核测试 `testing/ui-plugins.test.mjs`，实机 `testing/verify-ui-plugins-windows.mjs`。
- 与 3.5–3.6 的差异：
  - `mount(el)` 可交回 `{ element }` 沿用页面里已有的静态页面（内置页面），不把旧结构搬进新容器；进出页面仍用页面上的 `managemententer`/`managementleave` 事件，不另设钩子。
  - 停用内置设置页、整页：撤掉入口与登记，页面隐藏但元素留在原处。旧模块仍按 ID 写入自己的页面，不会因元素不在而报错；登记项自带 `sync(state)` 取代直写静态节点，等页面逐个迁入插件目录时再做。
  - 设置导航按钮沿用 `settings-<id>` 的 ID；页面里已有同名元素（模型列表 `settings-models`）时不设 ID，以 `data-setting` 定位。
  - `ctx` 在 2a 有：`id`、`state()`、`host`、`actions`（`openSession`、`newSession`、`openSettings`、`openPage`）、`components`（`element`、`button`、`icon`、`toggle`、`confirm`、`choose`、`toast`）、`storage`、`on`、`theme.register`、`plugins`（列出与启用、停用，供「插件」页用）与三个登记入口。`openPanel` 随 2b，`submit`、`cancelRun`、`ctx.icons.replace`、`composer`、`views`、`overlay` 随 2c。
  - 事件：`state`（每次 `update()` 末尾）、`session`（选中会话变化）、`push`（每条推送）、`theme`（`flower-theme`）、`navigate`（管理页切换）、`plugins`（插件列表变化）。`apply` 只支持同步。
  - 守卫测试禁止内置插件引用 `window.flower*`（`flowerPlugins` 除外）、`flowerUI` 等内核全局与 `management.`、`goToConversation` 等 `renderer.js` 内部名，并检查载入顺序在登记入口之后、`renderer.js` 之前。
- 2b 已做：`workspace-panel.js` 提供 `panel` 登记入口，页签栏由登记生成（`index.html` 只留容器，页签 ID 仍为 `panel-<id>`）；文件、Git、终端、浏览器、任务、追问各一个内置插件（`ui/plugins/panel-*`），Git 与终端可停用；`ctx.actions.openPanel(id, context)`。与 3.6 的差异：
  - 内置页签以 `builtin: true` 登记（只认这六个 id），内容仍由右栏模块按 `mode` 渲染，不拆成六个独立实现；插件页签有自己的容器，`mount(el) → { show(context), hide(), release?(), dispose?() }`。
  - 切走插件页签前先问它的 `release()`；停用正在显示的页签时，插件页签过自己的 `release()`，内置页签过文件编辑的离开确认，之后回到文件页签。
  - 停用终端页签即结束正在运行的终端，不让它在看不见处继续运行。子代理与委派两个伪页签保持原样（归在任务页签下），它们的 id 不许插件占用。
- 2c 已做：`ui/kernel/slots.js` 提供 `composer`（`addButton`、`addMenuItem`）与 `overlay`（`add`）两个登记入口，`index.html` 新增 `[data-region="overlay"]`；内核登记入口支持一个名字下多个方法；`ctx.icons.replace(name, svg)`（主题服务的插件图标层，盖在皮肤图标之上）；内核动作 `submit(text)`、`cancelRun(sessionId, requestId, runId)`。与 3.6 的差异（2026-12-22 用户拍板）：
  - 输入框的计划、目标、联网、权限四个按钮先不做成可停用：它们背后的模式按会话或全局保存，只藏按钮会出现「看不见但还开着」（如完全访问）；停用后的模式语义与插件第 3 阶段的企业策略（锁定内置功能）一起定。内置输入框按钮仍是静态结构，插件按钮只带图标，起始一侧排在内置按钮之后、末尾一侧排在上下文与模型之前，不设 `collapse` 档位。
  - `ctx.views.replace` 挪到第 ③ 步：首页建议区要做成内置 `home` 视图，是视图替换的第一个使用者；会话行与消息头的替换牵涉大量原地更新，与之一起做。
  - 悬浮层铺满窗口但不拦点击，插件内容自己定位并接收点击；盖不住右栏里的原生浏览器视图。

### 第 ③ 步拆为 3a（发送键与草稿）、3b（思考与步骤、消息操作）、3c（视图替换与首页）、3d（会话行与消息头的视图替换）、3e（Ctrl+数字）、3f（品牌与提示语标点）、3g（长对话测量）

- 3a 已做：`agentUI.sendState`/`paintSend` 由主会话与群聊共用，`bindComposer` 的回车在输入为空时什么也不做；主会话的停止条件为 `cancellableRun()`（排队或运行中、不是正在等回答的那一轮），`renderRequests` 末尾同步发送键，运行开始、结束时停止状态随之变化。草稿存储 `ui/drafts.js`（`window.flowerDrafts`：`get`、`schedule`、`save`、`flush`、`revision`、`clear`），关窗（`pagehide`）时写入全部待写。与 3.7 的差异：
  - 群聊去掉单独的 `#group-stop`，停止并入发送键（进行中且输入为空时），与主会话一致；有字时仍是插话或分工补充。
  - 草稿身份改为：首页 `home`，正式会话与未发送的新会话都用 `session:<id>`（新会话条目带 `fresh`，转为正式会话时 `adopt`），群聊 `group:<id>`。3.7 原写的「首页与新会话共用 `home`」会让两个新会话互相覆盖、发出一个清掉另一个（写后红队 P0），且首发期间打的字在转正后仍记在首页。启动时把上次留下的 `fresh` 条目与 `home` 合成一条（取最近写的）。
  - 重启带回的首页文字在首页与本次新开的新会话里都显示（有工作区时「新会话」是 Main 的临时会话，且 Main 初始化前会先推一次空会话状态，不能按「第一个打开的」交出），直到用户在其中一处编辑或发出，之后只归那一处，别处没动过的副本去掉。
  - 提交时先把文字记在本会话名下，不在提交开始时删掉（受理前退出不丢）；发送成功后改为与该会话输入框现在的文字一致。3.7 原写的「按提交时的版本清除」在发送期间粘贴同样文字时版本不前进，会误删（写后红队第 2 轮），已去掉版本号。
  - 切换会话时写入全部待写的修改，不按身份逐个写；会话删除、新会话丢弃时清掉草稿，重启期间被删的靠 200 条上限淘汰，不在启动时按列表清理（列表可能不全）。
  - 群聊发送完成时已切去别的群，不再重读原群（会顶掉那个群正在进行的历史读取）。
- 3b 已做：思考时长记在 `record.thoughts[i].ms`（从这一段第一句推理到收起），另存 `thoughtTimes`（按请求，最多 500 个），终态重读历史时按段序号并回；思考行标题「思考 N 秒」。`toolSteps` 运行中标题后 `.step-clock` 每秒刷新、只列最近 5 行；助手消息的复制、修订、重新回答在旧轮次上悬停或聚焦这条回复时显示。与 3.7 的差异：
  - 时长不挂在会话时间线上：后台会话结束后时间线会被 `pruneTimelines` 清掉，回来重读历史时就没了，所以另存一张按请求的表。
  - 计时与裁剪写在共用的 `toolSteps` 里，主会话、群聊、子代理卡片与伙伴往来一致；裁掉的行用一行「前面还有 N 项，结束后可查看全部」交代。3.7 写的「每会话一个计时器」改为全部步骤列表共用一个：藏起的群聊、右栏节点仍在页面里且可能收不到终态，逐个计时会一直空转（写后红队），共用计时器只刷新显示中的，移出页面或藏起即注销，重新显示时由视图重绘再登记（群聊进群、右栏重新显示都会重绘，管理页返回会话时渲染层补一次 `renderRequests`）。
  - 消息操作只用透明度（不用 `visibility`）：隐藏时仍可用键盘聚焦，聚焦即显示；只作用于主会话时间线，常显条件为最后一轮。
- 3c 已做：`ui/kernel/views.js` 提供 `views` 登记入口（`ctx.views.replace({ view, render })`，视图位 `home`、`empty`），内置插件 `ui/plugins/home`（建议池 20 条），内核动作 `appendPrompt`。与 3.6、3.7 的差异：
  - 登记入口只收一个参数，按现有登记入口的写法用 `{ view, render }`，不用 `replace(name, render)`。
  - 「不再显示」直接停用 `home` 插件（提示里可撤销，「插件」页重新启用即恢复），不另存 `flower.desktop.home.v1`，外观页不加恢复入口：插件存储按插件分开，外观页读不到；停用记录已有现成的跨重启保存与重新启用入口。
  - `empty` 视图位替换的是 `#empty` 的内容，内置的头像、字标、伙伴介绍、自定义标题元素留在原处只是不显示（伙伴设置与主题仍按 ID 写入）。
  - 会话行与消息头的替换挪到 3d，Ctrl+数字与品牌文案挪到 3e，长对话测量为 3f。
- 3d 已做：`views` 登记入口加逐项视图 `session-row`、`message-header`（`flowerViews.fill`、`version`、`watch`）；会话行由 `sessionList` 在数据或版本变化时填充，消息头的头像与名字包进 `.message-author`（`display: contents`）作为替换范围。与 3.6 的差异：
  - 消息头只替换署名（头像与名字），状态、用量与操作按钮仍由内核渲染：它们带事件与可用性判断，整块交给插件会丢掉取消、重答等操作。
  - 会话行替换的是行按钮里的内容，行按钮、点选、选项菜单、置顶图钉与读屏名字（`aria-label`）由内核保留。
- 3e 已做：Ctrl+1～9（macOS 为 Cmd）切到侧栏第 N 个看得见的会话行，按住修饰键 500ms 显示序号。与 3.7 的差异：
  - `table` 不逐个列 `switch-session-1`～`9`，只加一行 `switch-session`（帮助与设置清单显示「Ctrl 1…9」）；`match` 对数字键直接返回 `switch-session-<n>`。数字键按物理键位认，AZERTY 等布局不按 Shift 时键值不是数字。
  - 切换不直接调 `goToConversation`，而是点击那一行（行的点击就是 `goToConversation`），连带沿用 `inert`、禁用时不执行的规则；行内容被插件替换时照样可用。
  - 品牌与提示语标点挪到 3f，长对话测量为 3g。
- 3f 已做：`ui/kernel/brand.js` 与 Main 的 `brand.mjs`，显示用的品牌名都读它们（窗口标题、托盘、系统通知、诊断、导出抬头、分享图、版本行、消息署名、委派署名、执行者选项、首页字标）；托盘「退出」改为产品名，与「打开」一致，更新页的提示随之改。另修调研里列出的两处：技能与点名子代理标签的移除按钮从字符「×」换成图标 `icon-close`；右栏拖宽手柄的 `aria-valuemin/max` 初值改为与代码一致的 320/920。与 3.7 的差异：
  - 提示语标点逐条扫过：提示条、反馈文字与按钮已一致（完整句子以「。」结尾，按钮、标签不加句号），没有改动。Main 里不带句号的错误说明多是交给模型的工具回执，不在这次统一范围内。
  - 界面说明里顺带提到短名的句子（如「命令不受 Flower 限制」）不改成模板：它们本来就用短名，企业改品牌时另行处理。
- 3g 已测：`apps/desktop/testing/verify-long-session-windows.mjs` 在真实界面里跑满 200 轮（回复含标题、列表、代码块与表格，50 轮各读一次文件、33 轮有思考），候选 3f-1、Windows 私有桌面、75Hz：
  - 页面 30959 个元素，时间线高约 10 万像素，JS 堆 25 MB。
  - 每轮从发送到完成（中位数）：前 20 轮 175ms，中间 542ms，最后 1069ms，随轮数线性变慢。
  - 切换：切到长会话（时间线在内存）中位数 435ms、最长任务 316ms；逐出后再打开 430ms；重启后首次打开 585ms；切到短会话 168ms（拆掉长会话的节点也要时间）。切回后回到离开时的位置。
  - 滚动：从底部逐帧滚到顶部 74.8 帧/秒，只有 1 帧超过 33ms，不需要处理。
  - 第 200 轮流式输出：9.9 帧/秒，60 片里 38 帧超过 50ms，最长任务 145ms，明显掉帧。
  - CPU 剖析：流式输出期间 `thread.update` 自身耗时占采样一半左右，主要是它在 DOM 变化前后读 `scrollHeight`/`scrollTop`，每个分片都把整条时间线同步重排一遍；切换时约 300ms 在 `renderRequests → thread.update` 重建 200 条视图，Markdown 渲染只占约 30ms。
  - 结论：切换超过 300ms、流式输出明显掉帧，按 3.7 另立任务处理（方向：屏幕外的轮次跳过排版、流式更新只动变化的那一轮并避免强制重排、切换时不整页重建；位置恢复按「首个可见轮次 + 轮内偏移」）。本任务不改时间线渲染。
  - 测量途中发现网关一次请求最多 500 条消息，超出按上下文超长处理（已写进 `agent-runtime/backend/context-compaction.md`），所以流式输出放在第 200 轮（发出时 497 条）。

### 第 ④ 步：示例皮肤（2026-12-22 设计）

参照材料：
- DeepSeek Harness Desktop：从官方页面 deepseek.com/harness 下载 Windows 安装包，签名为 Hangzhou DeepSeek Artificial Intelligence Co., Ltd.（EV）。在私有桌面上截了 22 张图：首页、菜单、插件页、自动化页、会话页（用户允许用其账号发 2 条测试消息，截完归档），浅色与模拟深色各一套；另导出了圆角、字体与代码高亮变量。截图只留在本机 `D:\FlowerQA-Ref`，不进仓库。
- Claude Desktop：官方下载被人机验证拦下，且要登录才能看到界面，用户选择凭了解做近似风格。

做法：
- 一个内置插件 `ui/plugins/skins/`（可停用），经 `ctx.theme.register` 登记三款皮肤。每款皮肤包含浅色与深色两套 `tokens`，外加一份皮肤样式表 `skins/<id>.css`。需要换署名时用 `ctx.views.replace`，需要换图标时用 `ctx.icons.replace`。
- 只用前三层：公开变量、只按 `data-region`/`data-part` 等公开标记选元素的皮肤样式表、替换类扩展点。守卫测试检查皮肤样式表的选择器只用公开标记与元素名，不用内部类名，变量都在公开清单里。
- 外观页加「皮肤」选择，列出 `flowerTheme.skins`，选中即调用 `flowerTheme.use`。用户改过的强调色仍按现有层叠规则盖在皮肤之上。
- 皮肤名用中性名字，界面上不出现第三方品牌名与标志（字标、鲸鱼等图形不复制）。设计文档里注明参照对象。

三款要点：
- 参照 DeepSeek Harness（暂名「清朗」）：
  - 侧栏为浅灰底，会话区为白色并在左上角留大圆角，像一块卡片。
  - 「新会话」是整行描边按钮。
  - 用户消息为浅蓝气泡（圆角约 16px），时间与复制放在气泡下方。
  - 回复不显示署名；顶部一行是「已完成，用时 N 秒」，下面一条分隔线。
  - 复制、点赞等操作放在回复下方。
  - 浅色代码块，表格只有横线。
  - 输入框为大圆角白底、带轻阴影，强调色是蓝色。
- 参照 Claude Desktop（暂名「暖纸」）：
  - 暖米色底，侧栏颜色稍深；深色为暖深灰。
  - 回复正文用衬线字体，界面文字用无衬线。
  - 强调色为陶土橙。
  - 用户消息为浅米色气泡；输入框白底、大圆角、细边框。
  - 操作放在回复下方，不显示署名。
- 紧凑高密度（暂名「紧凑」）：
  - 字号整体小 1 级，控件、会话行、菜单条目都变矮，圆角变小。
  - 消息栏更宽，间距更紧；颜色沿用 Flower。

预计的接口缺口与补法（实现时逐项确认，补齐后定稿清单）：
- 代码高亮色：现在固定按深色代码块设计，浅色代码块做不出来。开放一组 `--code-*` 高亮变量，例如关键字、字符串、数字、注释、函数名。Flower 默认值保持现状。
- 回复下方的操作栏与署名：如果皮肤样式表靠公开标记调不动顺序和显隐，就给消息头、操作、正文加 `data-part` 标记，或者提供可替换的视图。
- 会话区卡片化（左上角大圆角、与侧栏之间留缝）：要用 `data-region` 的标记加布局变量来实现，缺什么补什么。
- 每补一项都要有消费点和守卫，并更新 `ui-tokens-and-markers.md`。

验收：
- 在 Windows 候选包上，用本机模型准备一段会话（标题、列表、代码块、表格、工具步骤），三款皮肤各截浅色、深色两套：首页、会话页、菜单、设置页。与参照截图并排人工对照，文字说明「哪些做到、哪些做不到以及原因」。
- 测试：
  - 守卫：皮肤只用公开变量与标记。
  - 单测：外观页的皮肤选择、切换与回落。
  - Windows：首帧不闪、两款深色皮肤互切、停用插件后回落 Flower。
  - Flower 外观不变由截图对照保证。
- 每补一处接口缺口就是一次跨层契约变更；写后红队按 `--mode diff` 走。

#### ④ 实现记录（2026-12-22）

实际补的接口（每项都有消费点、守卫与规范条目，见 `ui-tokens-and-markers.md`）：
- 代码区深浅 `--code-scheme`（dark/light），没有按颜色逐个开放高亮变量。代码块与外观预览的 `color-scheme` 取它，`code-highlight.css` 已有的浅色一组（GitHub 浅色，对比度核对过）直接可用；终端 16 色与源码查看器（Monaco 基底与语法色）同样按它取深色或浅色一组。只用一个变量，皮肤就不必成套维护十几种高亮色，也不会出现代码块浅、终端深的情况。
- 回复操作位置 `--layout-message-actions`（top/bottom）：写法与侧栏换边相同，样式放在 `@container style()` 里。
  - 消息头不成盒，署名与状态留在第一行。
  - 取消、重试、重新回答、修订、复制按 DOM 顺序排列，与键盘顺序一致，连同用量放到回复末尾，并总是另起一行；插话气泡仍收窄靠右。
  - 用量明细向上浮出，上方放不下时向下。
  - 只改排列，DOM 与读屏顺序不变。
- 三个标记：`message-author`（署名，皮肤可隐藏）、`message-status`（状态，皮肤可加分隔线）、`new-session`（新建会话按钮）；插话后的每段回复也补上 `message-body`。
- 组件变量调不动的两处：新建会话按钮的内核样式用的是 ID 选择器，皮肤压不过，改成类名；会话行上下 4px 内边距把行高撑在 29px，`--session-row-height` 调不到更矮，改成 2px（Flower 行高 32px 不变）。
- 外观页加「皮肤」单选组。「恢复默认」仍只清颜色改动，不换皮肤。

清朗与参照对照（DeepSeek Harness 截图在 `D:\FlowerQA-Ref\shots`）：
- 做到了：浅灰侧栏与白色会话卡片（左上角圆角、无分隔线）、描边的新建会话按钮、浅蓝大圆角提问气泡、回复不署名且状态下有分隔线、操作在回复末尾、浅色代码块与相近的高亮色、只有横线的通栏表格、大圆角带轻阴影的输入框、蓝色强调与白字、消息栏约 760px。
- 没做到：
  - 提问下方的时间与复制：Flower 不显示提问时间，提问的复制按钮没有公开标记，仍是悬停时出现在气泡左侧。
  - 状态是「已完成」并带成功色，不是「已完成，用时 N 秒」：用时在步骤行里，状态文字属于内容，不归皮肤管。
  - 点赞、点踩、分享：Flower 没有这些功能。
  - 字标与图形：按约束不复制。
- 首页仍是 FLOWER 字标加建议卡片，参照首页是图形加一句标语。

暖纸（凭对 Claude Desktop 的了解做近似）：
- 米色纸面、侧栏稍深，陶土橙强调色配白字。
- 回复正文、标题与首页字标用衬线；中文衬线依次取 Noto Serif SC、宋体（macOS 取 Songti SC）。
- 浅色代码块，操作在回复末尾，不署名。
- 曾踩的坑：只装了 Heavy 字重的思源宋体会被选中，整段正文变粗（验收机上就是这样），所以字体栈只列常见的整套字重字体。

紧凑：只用刻度与组件变量。字号小一级，控件、会话行（26px）、菜单条目变矮，圆角变小，消息栏 1040px，颜色仍是 Flower。

写后红队（Codex，两轮）：
- 第 1 轮 3 项 P1、2 项 P2，全部采纳并修复：
  - 换肤时主题服务同步派发重绘，单选框被重建，键盘焦点丢失。改成只在清单变化时重建，当前皮肤变化只改勾选。
  - 样式表加载失败回落后，颜色草稿仍是旧皮肤的强调色，离页会补存成用户改动。改成当前皮肤一变就把颜色草稿换成新皮肤下的取值。
  - 底部布局下插话气泡失去靠右；插话送达而正文未到时，操作会挤进气泡那一行。
  - 守卫漏掉无引号或单引号属性，以及 `var( --x)` 带空白的写法。
  - 首轮短回复时用量明细可能被顶部裁掉。
  - 两项 P2 的修法：守卫抽成 `violations()` 并补反例测试；用量悬停时量出上方空间，放不下就向下浮出。
- 第 2 轮 PASS，另提 2 项 P2，均已修：
  - 回落后清掉「已换成…」提示；
  - 验收补上「向下浮出」分支：翻看较早一轮、用量行贴近会话区顶部时向下，实测通过。

收尾回归（sk-6）又查出一处：
- 外观页关着时草稿可能已过期，例如别处把深浅改成了深色。这时别处换皮肤，草稿会被拿去预览，整个界面改回浅色，窗口记录也写错。
- 改成只在外观页显示时同步草稿，补了单测，修复后为候选 sk-7。

验证（候选 sk-3 至 sk-7，私有桌面；最终候选 sk-7）：
- `verify-ui-skins-windows.mjs` 通过，覆盖：
  - 外观页点选皮肤；
  - 插话送达而正文未到时的排布，用量明细向上或向下浮出时都不被裁切；
  - 清朗的卡片、标记与排布、浅色高亮与源码查看器；
  - 深色时代码区回到深色高亮；
  - 两款深色皮肤互切；
  - 暖纸的衬线与强调色；
  - 紧凑的刻度；
  - 首帧按快照套用；
  - 停用插件立即回落，重启时快照里的皮肤没登记也回落。
- 截图：`verify-ui-screens-windows.mjs` 无皮肤一套、三款皮肤各一套，全部通过。
- Flower 自身与 ls-5（等于上一提交）逐张比较：会话、菜单、右栏、各设置页差异为 0。有差异的几张都有原因：
  - 外观页新增「皮肤」一行，插件页多了一个插件；
  - 首页建议每次随机，模型页的端口与诊断页的时间每次运行都不同。
- 单测：全量 628 项，626 过、2 项只在 Windows 上跑而跳过。
