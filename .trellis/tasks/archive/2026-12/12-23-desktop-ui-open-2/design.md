# 技术设计：界面开放二期

## 1. 现有约束与真实锚点

- 插件内核：`ui/kernel/plugins.js` 的 `registry`/`own` 作用域（停用、升级、卸载时逐项 `dispose`），`apiVersion = "1.0"` 与主进程 `plugin-manifest.mjs` 的 `pluginApiVersion`、`apiProblem()` 一致。
- 一期扩展点：
  - `ui/kernel/layout.js`：四边区域、`data-narrow`、`flower-layout` 事件；
  - `ui/kernel/slots.js`：输入框按钮、「+」菜单、`composer.layout(render(parts))`、`.composer-stash`；
  - `ui/kernel/messages.js`：`addAction`/`addBlock`/`layout`，`arrange(kind, host, parts, homes, turn)`，只经 `actions.extensions` 在主会话开启；
  - `ui/kernel/views.js`：`views.replace` 替换首页、标识区、会话行与署名 4 处的内容，外层由内核保留，`render(data)` 每次重建。
- 规范：`ui-plugin-layout.md`、`ui-plugin-messages.md`、`ui-plugin-kernel.md`、`ui-tokens-and-markers.md`、`long-session-rendering.md`、`user-plugins.md`、`plugin-capabilities.md`。
- 输入框：
  - `textarea#prompt` 是唯一的文字来源（发送、草稿、↑ 召回、「@」「/」补全、排队、插话都读它）；
  - `agent.js` `bindComposer` 在 keydown 里处理回车发送与 ↑↓/Esc 召回，不检查 `isTrusted`；
  - `renderer.js` 有约 6 处直接写 `prompt.value`，有的不发 `input` 事件（草稿恢复、清空）；
  - 发送键 `#send` 的 `data-state`（send/queue/stop）、`title`、`disabled` 由 `paintSend` 与 `syncSend` 写。
- 回复正文：
  - `agent.js` `message()` 里首段 `div.message-text[data-part=message-body]` 与每段插话后的回复各有一个 `flowerMarkdown.view`；
  - 流式时每帧 `update(text, done)`，只更新动过的轮次。
- 群聊（`ui/group-chat.js`）：
  - 用 `agentUI.thread(..., { view(id) })` 自建 `userView`/`memberView`/`roundView`；
  - 成员发言是 `article.task.group-member > section.assistant-message > header.assistant-head(avatar, h2, group-handoff-tag, status, copy)`，后面依次是步骤、正文（`flowerMarkdown.view`，不带 `blocks`）、`.group-files`、`.failure`；
  - 状态取 `running`/`spoke`/`failed` 等，写在 `node.dataset.status`。
- 侧边追问（`ui/side-chat.js`）：用同一个 `agentUI.thread`/`message()`，actions 不带 `extensions`，`parent` 为主会话 ID。
- 骨架：
  - `style.css` `.workbench` 是数字行列号网格：侧栏 `1/1/span 2`，标题栏 `1/2`，主区 `2/2`，右栏 `2/3`，设置页 `2/2/3/-1`；
  - 各状态整张改写 `grid-template-columns`：右栏开合、停靠左右、窄窗、扩窗冻结 `data-window-fit`、设置页 `data-management`、侧栏换边 `@container style(--layout-sidebar-side: right)`；
  - 右栏里有 iframe（终端 `native-terminal-frame`、代码 `panel-code-frame`），**移动右栏或其祖先的 DOM 会让 iframe 重新加载**；
  - `workspace-panel.js`：`maximumWidth()` 扣侧栏宽，拖宽按 `side` 算边，`overlay()` 设 inert，停靠按钮与拖动停靠；
  - `native-panels.js` `visibility()` 按 `#native-browser-viewport` 的矩形上报，监听尺寸、`#workbench` 属性与 `flower-layout`；
  - 标题栏 `.chrome-content` 宽 `env(titlebar-area-width) - --sidebar-width - --edge-left`，`app-region: drag`。
- 交互入口：
  - 右键菜单：
    - 通用原生菜单在 `main.mjs` `webContents.on("context-menu")` → `contextMenuItems(params)`，只有可编辑区、选中文字、图片三类；
    - 回复选区由渲染层 `preventDefault` 后经 `show-reply-menu` 弹原生菜单；
    - 工作区文件、正文路径、交付文件经 `showPathMenu` 弹原生菜单并把选择交回；
    - 会话行是渲染层的 HTML 菜单（`openSidebarMenu`）。
  - 快捷键：`ui/shortcuts.js` 的 `table`/`match`（只认 Mod 加单键，拒绝 Alt、Shift）、`tracker` 补发、`render` 生成帮助与设置页清单；`renderer.js` `runShortcut`。
  - 通知：`main.mjs` `showNotice(title, body, activate)`、`remind()` 只在窗口不在前台时发、`muted(id)` 会话免打扰、`focus-session` 消息。
  - 托盘：只在 Windows 安装版，`Menu.buildFromTemplate([打开, 分隔, 退出])`，固定不变。

## 2. 方案对比

### 2.1 替换零件

| 维度 | A：零件外壳保留，插件挂载内容并收状态（推荐） | B：插件交回整块新元素顶替零件 |
| --- | --- | --- |
| 做法 | 外层元素（`#send`、`.composer-field`、正文 div）、ID、事件、状态属性、在编排里的位置都不动。插件内容放进外壳里的容器，内置内容隐藏但照常存在。插件 `mount` 一次，状态变化时 `update` | 插件元素替换零件，内核把状态与动作接到新元素上 |
| 功能 | 发送、草稿、召回、补全、编排、分享勾选、选中工具条都靠外壳与 `#prompt`，不受影响 | 每个按 ID 或类名找零件的地方都要改 |
| 结论 | ✅ 与 `views.replace` 同一思路（外层由内核保留），只是改成挂载加更新，适合流式正文与输入 | ❌ 改动面大，易漏 |

`views.replace` 的 `render(data)` 每次重建，用在流式正文上会逐帧重建、丢选区。所以这一步用挂载加更新的形状，不并进 `views.replace`；4 处静态视图保持原样。

### 2.2 骨架

| 维度 | A：插件交网格模板，内核按命名区域摆放（推荐） | B：像输入框那样把侧栏、主区、右栏元素交给插件挪进自己的版式 |
| --- | --- | --- |
| DOM | 大零件都不移动，只改 `grid-area` 与模板 | 移动右栏会让终端、代码 iframe 重载；每次启停插件都重载 |
| 状态 | 右栏开合、窄窗、冻结、设置页通过轨道变量（`--track-*`）表达，插件模板引用变量就自动跟着变 | 每种状态都要插件自己处理，或内核在插件 DOM 里另写一套 |
| 灵活度 | 任意二维网格，加插件自己的区域元素 | 任意嵌套 |
| 结论 | ✅ | ❌ 因 iframe 重载与状态失准放弃 |

内置版式的数字规则**不改**：插件版式启用时 `#workbench[data-skeleton]` 另有一套 ID 级选择器规则（新文件 `ui/skeleton.css`）。不装插件时没有任何样式变化。

### 2.3 右键菜单

| 维度 | A：内核按目标收集条目，交给现有菜单入口（推荐） | B：渲染层接管全部右键、自画 HTML 菜单 |
| --- | --- | --- |
| 做法 | 渲染层自己弹的菜单（回复选区、路径、会话行）直接带上条目；主进程弹的通用菜单向页面要条目，短超时后弹出 | 所有右键都 `preventDefault` 改成 HTML 菜单 |
| 结论 | ✅ 保持原生菜单的系统外观与剪切、粘贴等原生角色 | ❌ 剪切、复制、粘贴的可用状态拿不到（`editFlags` 只在主进程的事件参数里） |

## 3. 精确契约

### 3.1 第 1 步：替换零件

```js
ctx.composer.replace({ part: "input" | "send", mount(el, api) → { update?(state), focus?(), dispose?() } | void }) → 注销
ctx.messages.replace({ part: "body", mount(el, api) → { update?(state), dispose?() } | void, surfaces? }) → 注销
```

- 公共规则：
  - 外层零件里加 `div.part-replacement[data-part-replacement=<part>]`，外层标 `data-part-replaced`，内置内容由 CSS 隐藏（`[data-part-replaced] > :not(.part-replacement)`）。
  - 同一零件后登记的生效，注销时露出前一层或内置。`mount` 抛错或同步返回 Promise 时撤下容器、露出下一层：输入框零件按插件加载失败回滚，正文只影响该段并告警。`update` 抛错时这一处退回内置并告警，之后不再调用这一层。
  - `async` 的 `mount` 在登记时就拒绝。
  - `api` 冻结、不暴露内置元素。
- `send`：
  - 外壳是 `#send` 按钮，点击、回车、`disabled` 都由按钮自己处理。插件内容里不能放可交互元素（按钮里不能嵌按钮，手册写明）。
  - `update({ state: "send" | "queue" | "stop", label, disabled })`：内核用 MutationObserver 观察 `#send` 的 `data-state`、`title`、`disabled`，变化后合并到同一帧调用。
- `input`：
  - 外壳是 `.composer-field`（`label` 与 `#prompt`）。`#prompt` 改为视觉隐藏但仍可聚焦，仍是唯一的文字来源。
  - `api.text()` 返回当前文字。
  - `api.sync(text, caret)`：写入 `#prompt` 与光标；文字变了才发 `input` 事件（发送键、草稿、「@」「/」补全照常触发），只移光标不发。
  - `api.key(event)`：把插件编辑器的 keydown 原样转成 `#prompt` 上的可取消 `KeyboardEvent`（`key`、`code`、修饰键、`repeat`）。返回 `defaultPrevented`，插件据此阻止自己的默认行为。所以回车发送、Shift+回车、↑↓/Esc 召回、补全列表的方向键与回车都由 Flower 处理。组字中（`isComposing` 或 `keyCode === 229`）直接返回 `false`、不转发。
  - 补全列表与组字的其余事件由内核自动桥接，插件不用调用（写前红队 P1-3）：
    - `compositionstart`/`compositionend` 从插件元素冒泡到替换容器时，在 `#prompt` 上重发，`bindComposer` 与 `completionPicker` 的 `composing` 照常；
    - 焦点离开整个替换容器（`focusout` 且 `relatedTarget` 不在容器内）时，在 `#prompt` 上发 `blur`，补全列表照常关闭；
    - `api.sync` 只移光标时，在 `#prompt` 上发 `flower-caret` 事件。`completionPicker` 加监听，按新光标重查，取代原来靠 ←→/Home/End 的 keyup。
  - `update({ text, caret, placeholder, disabled })`：Flower 自己改了文字时调用，包括召回、选中补全项、引用、发送后清空、`actions.submit`/`appendPrompt`。
    - 实现：在 `#prompt` 实例上拦截 `value` 的写入（委托原型的 getter 与 setter），加上监听不是由 `api.sync` 发出的 `input` 事件，同一帧合并。
    - `placeholder` 与 `disabled` 用 MutationObserver 观察。
  - 切换会话时重新挂载（写前红队 P1-2）：
    - 输入框换主人时（`renderer.js` 恢复草稿处调用内核的 `flowerComposer.rebind()`），旧实例 `dispose`，旧 `api` 作废（调用无效，返回 `false`），新实例拿到新会话的文字。
    - 这样旧编辑器迟到或防抖的 `sync` 写不进另一个会话的草稿。
  - 焦点：Flower 各处的 `prompt.focus()` 照旧。`#prompt` 收到 focus 时转给插件的 `focus()`；没给 `focus()` 时聚焦容器里第一个可聚焦元素。
  - 粘贴与拖放事件从插件元素冒泡到 `#composer`，附件逻辑照常。「@」「/」列表相对 `.composer` 定位，不跟光标。
  - 与输入框编排共存（写前红队 P1-1）：`slots.js` 的 `restore()` 按内置清单重建 `.composer-field` 时，把当前生效的替换容器算进清单末尾，不再被移出页面。发送键的替换容器在按钮内部，不在任何清单里，不受影响。
- `body`：
  - 外壳是每段回复正文的 `div.message-text[data-part=message-body]`：首段，以及每条插话后的一段，每段各挂载一次。
  - `update({ text, done, status, segment })`：在原来调用 `markdown.update` 的位置调用（只有动过的轮次，同样先比较、不变不调）。
  - 内置 Markdown 与替换不抢同一个根节点（写前红队 P1-4）：
    - `flowerMarkdown.view` 增加 `suspend()`/`resume()`；
    - 替换时先 `suspend()`：清空已画内容、保留原文，之后 `update`、路径核对完成后的异步 `refresh`、`flush` 都不碰 DOM，也不改根节点的 `hidden`；
    - 替换期间根节点的显隐由正文控制器按 `text` 是否为空写；
    - 注销时先撤下容器，再 `resume()` 按最新原文补画一次。
  - 消息编排的 `homes()` 不重建正文元素的子节点（一期已如此），替换容器不会被编排收走。
  - `reply` 与 `turn` 信息同回复按钮（`sessionId`、`turnId`、`status`、`surface`）。
  - 替换后，其他插件按语言登记的代码块、正文里的路径链接不再自动生效（由插件自己处理，手册写明）。选中文字工具条、分享勾选、复制原文都按外壳与记录工作，照常。
- `surfaces`：`["main"]`（默认）、`"side"`、`"group"` 的组合，第 2 步起生效，第 1 步先只认 `main`。

### 3.2 第 2 步：群聊与侧边追问

- 回复按钮、代码块、消息编排、正文替换都加可选的 `surfaces`，默认 `["main"]`，所以已有插件行为不变。
- 侧边追问：
  - `side-chat.js` 给 `agentUI.thread` 的 actions 带上 `extensions: { session: () => parent, surface: "side" }`；
  - `message()` 按 `surface` 只取声明了该处的登记；
  - 回复与 `turn` 带 `surface: "side"`，`sessionId` 为主会话 ID。
- 群聊：
  - 成员发言新增编排种类 `member`，零件：`header`、`avatar`、`name`、`handoff`、`status`、`actions`（新增包裹：复制与插件按钮）、`steps`、`body`、`files`、`failure`。
  - 群聊的用户发言仍用 `prompt` 种类，零件只有 `tags`（分工标记）与 `text`，其余为 `undefined`。手册写明按 `turn.surface` 区分。
  - `turn = { surface: "group", groupId, turnId, info() → { text, status, member: { id, name } } }`；回复按钮拿到的 `reply` 同形。
  - 群聊状态值（`running`、`spoke`、`failed`、`stopped`、`interrupted`）原样公开，`when` 的默认值改为「不是 `running`」。
  - 只登记 `member` 而 `surfaces` 没有 `group` 时，登记即抛错。
  - `memberView` 改为与 `message()` 相同的接法：首次 `update` 末尾编排，登记版本变化时经合并通知重排；正文换成可替换的 body；`flowerMarkdown.view` 按 `surface` 传 `blocks`。
  - 群聊代码块的完成状态与补画（写前红队 P1-5）：
    - 改成 `markdown.update(visibleBody, !running)`，不再默认已完成；
    - `memberView` 返回 `flush()`，转交 Markdown 的补画，时间线插入后照常调用；
    - 正文替换的 `text` 与 `info().text` 沿用现有 `NO_REPLY` 隐藏规则。
  - `userView` 同样接入编排（写前红队 P1-6）：首次 `update` 末尾、登记版本变化与注销复原。
    - `parts` 只放存在的 `tags` 与 `text`，不带值为 `undefined` 的键；
    - 用户发言的 `info()` 返回 `{ text }`，`member` 只出现在成员发言里。
    - `roundView` 不变。
  - 登记版本按场景分开（写前红队 P2-10）：只作用于群聊的登记不让主会话与侧边追问的历史回复重画，反之亦然。
  - 群聊与侧边追问的流式更新改用 `thread.update` 已有的 `touched` 参数，只更新动过的轮次。
- 导出、计划卡不变。

### 3.3 第 3 步：骨架与标题栏内容

```js
ctx.layout.arrange({ areas: string[], columns: string, rows: string, regions?: { [name]: (el) → { dispose? } | void } }) → 注销
ctx.layout.titlebar({ render(parts) → Element }) → 注销   // parts：title、update、actions（会话导出与分享），其余是插件自己的元素
```

- 模板：
  - `areas` 写**标题栏下面**的各行；内核在最前面补一行 `titlebar`，横跨全部列，行高 `--titlebar-height`。
  - 区域名：`sidebar`、`main`、`panel`，以及 `regions` 里插件自己的区域（`[a-z][a-z0-9-]{0,31}`，不能与内置重名）。
  - 校验：
    - `main` 与 `panel` 必须出现，且在同一行；
    - `columns` 里必须各有一处 `var(--track-main)` 与 `var(--track-panel)`。否则写死列宽会让收起、冻结与拖宽失效（写前红队 P1-8）；
    - `sidebar` 可以不出现，不出现就隐藏；
    - 每个名字须为矩形（交给 `CSS.supports` 加内核按行列检查）；
    - `columns`、`rows` 须 `CSS.supports` 通过、各 ≤ 500 字；
    - 列数与每行格数一致。
  - 省略侧栏时，设置页暂时用内置网格（写前红队 P1-9）：设置栏目导航和返回按钮都在侧栏里，隐藏就回不去。内核观察 `data-management`，模板没有 `sidebar` 时在设置页期间去掉 `data-skeleton`，离开设置页再加回。
- 轨道变量（内核在 `[data-skeleton]` 下按状态写，插件模板引用它们就跟着状态变）：
  - `--track-sidebar`：侧栏宽，折叠时 52px。
  - `--track-main`：平时 `minmax(310px, 1fr)`，扩窗冻结时 `var(--chat-frozen)`。
  - `--track-panel`：
    - 右栏打开且不窄、不在设置页时为 `minmax(0, var(--panel-column))`；
    - 扩窗冻结时 `minmax(0, 1fr)`；
    - 其余为 `0px`。
  - 宽度上限交给网格本身（写前红队 P1-8，不再另写 `--panel-max`）：
    - 网格先保证主区的最小 310，再把剩余空间分给右栏，最多到 `--panel-column`，最后剩下的给主区；
    - 所以侧栏展开、窗口变窄、插件区域变化时，右栏自动让位，不需要额外的测量时机；
    - 插件版式下 `--panel-column` 的上限只留 `min(62vw, 920px)`。
- 摆放：
  - `#workbench[data-skeleton]` 的 `grid-template-*` 取内核写的变量；
  - 大零件 `grid-area` 用命名区域，选择器带 ID，压过内置数字规则；
  - 设置页放在 `main`（这时右栏轨道为 0）；
  - 插件区域是 `div[data-region="plugin-area"][data-id]`，先在未挂载的容器里 `render`，再挂上；
  - 四边区域照常（内边距）。
- 停靠与拖宽（写前红队 P1-7）：
  - `workspace-panel.js` 的停靠方向收成一处 `currentSide()`：有插件版式时取模板里同一行 `panel` 与 `main` 的先后，否则取用户偏好；
  - 拖宽、键盘调宽、无障碍标签与 `data-panel-side` 都读它，不再各读各的；
  - 插件版式下隐藏停靠按钮，拖动停靠不生效；用户保存的停靠偏好不改，注销后恢复。
  - 宽度偏好仍只有一份：插件版式下拖宽同样记住，用时按当前上限收窄。驳回「插件版式用临时宽度」，因为宽度是用户自己拖出来的偏好，换不换版式都应该留着。
  - 插件版式下 `maximumWidth()` 改成按几何算：右栏宽 + 主区宽 − 310，再与 62% 窗宽、920 取最小。只在右栏并排显示时调用（拖宽、键盘调宽、`aria-valuemax`，都已排除隐藏、窄窗与放大）。内置版式的算法不变。
- 放大与抽屉：
  - 插件版式下，放大覆盖标题栏下方、四边区域以内的整块；`overlay()` 在 covered 时把侧栏和插件区域一并设为 inert。
  - 窄窗抽屉从 `data-panel-side` 一侧滑出；遮罩覆盖同一块。
- 标题栏：
  - 插件版式下 `.chrome-content` 宽 `env(titlebar-area-width) - --edge-left`。
  - `titlebar` 编排沿用 `composer.layout` 的放回原位与隐藏容器规则；版式外壳放在 `.chrome-content` 里。
  - 内核给 `.chrome-content` 里的 `button, a, input, select, [tabindex]` 统一 `app-region: no-drag`。
- 侧栏换边令牌 `--layout-sidebar-side` 在插件版式下不起作用（手册写明）。
- 生效：
  - 后登记的模板生效，注销或校验失败时露出前一个，全部注销后去掉 `data-skeleton`；
  - 每次变化发 `flower-layout`，右栏重排遮罩，浏览器视图重报位置；位置变了尺寸没变时 ResizeObserver 不触发，靠这个事件。

### 3.4 第 4 步：交互入口

- 右键菜单：`ctx.menus.add({ id, title, target, order?, when?(target) → boolean, onClick(target) })`。
  - `target` 取值：`message`、`selection`、`link`、`composer`、`session`、`file`。
  - 目标对象（冻结的普通对象）：
    - message：`{ kind, surface, sessionId|groupId, turnId, role: "user"|"assistant", text }`
    - selection：`{ kind, text, surface?, sessionId?, turnId? }`
    - link：`{ kind, url, text }`
    - composer：`{ kind, text }`
    - session：`{ kind, sessionId }`
    - file：`{ kind, sessionId, path, directory }`
  - 条目上限：每个菜单的插件条目最多 8 条，超出的按 `order` 截掉并告警；标题 ≤ 40 字。`when` 抛错按不显示。插件条目排在内置条目之后，前面加分隔线，标题后标插件名（「标题 · 插件名」）。
  - 渲染层自己弹的菜单：
    - 回复选区（selection）：`show-reply-menu` 多传 `extras: [{ key, label }]`；
    - 路径（file）：`showPathMenu` 同样带 `extras`；
    - 主进程把选择交回 `plugin:<key>`，渲染层按 key 取回目标并调用 `onClick`；
    - 会话行（session）：直接在 HTML 菜单末尾追加。
  - 主进程弹的通用菜单（message、link、composer，以及回复以外的 selection）：
    - 页面把「有哪些目标种类有条目」报给主进程（`plugin-menu-kinds`），没有就照旧，零延迟；
    - 有条目时主进程发 `menu-target { token, x, y, linkURL, selectionText, isEditable }`，渲染层按 `elementFromPoint` 定目标、算 `when`，经 `plugin-menu-items(token, items)` 交回；
    - 链接地址先取 `closest("a[data-markdown-url]")` 的真实地址（回复里的 Markdown 链接 `href` 是 `#`），普通链接才用 `linkURL`（写前红队 P2-11）；
    - 主进程最多等 150 毫秒，超时就只弹内置条目；
    - 点击时发 `plugin-menu { token, key }`。token 只对最近一次菜单有效。
- 快捷键：`ctx.shortcuts.add({ id, key, title, onPress })`。
  - `key` 只能是 `"Mod+Shift+<A-Z>"`：Mod 在 macOS 为 Cmd、其余为 Ctrl，按 `event.code` 匹配。
    - 只给这一种是因为：单修饰键与文字编辑（Ctrl+A/C/V/X/Z/Y）和内置快捷键冲突；Windows 上 Ctrl+Alt 是 AltGr，会吃掉欧洲键盘的字符。
  - 保留键 Z、V、I、U、F（重做、无格式粘贴、开发者工具、Linux 输入 Unicode、微软拼音繁简切换）。
  - 冲突：保留键或已被别的插件占用时，这一条不生效，弹提示「插件 X 的快捷键 Ctrl+Shift+K 与 Y 冲突，未生效」并告警，插件其余照常。先登记的保留。
  - `shortcuts.js` 的 `match` 增加插件条目（Mod+Shift），`tracker` 补发同样适用；对话框打开或焦点在 iframe（终端、代码编辑器）里时不触发。
  - 帮助对话框与「快捷键」设置页增加「插件」分组：标题、按键、插件名，登记变化时重画。
- 系统通知：`ctx.notify({ title?, body, session?, page? }) → Promise<{ shown: boolean, reason?: "focused" | "muted" | "limited" | "unsupported" }>`。
  - 标题 ≤ 64 字、正文 ≤ 200 字。系统通知的标题写成「插件名：标题」，防止冒充 Flower 或别的插件。
  - 窗口在前台时不发系统通知，返回 `focused`，由内核改成页面提示条。
  - `session` 开了免打扰时不发，返回 `muted`。
  - 每个插件每分钟最多 5 条，超出返回 `limited`。
  - 点击：回到工作台；有 `session` 时走 `focus-session`；有 `page` 时只允许打开该插件自己登记的页面，渲染层在发送前校验。
  - 新增 IPC `plugin-notify`，复用 `showNotice`。
- 托盘：`ctx.tray.add({ id, title, order?, onClick })`。
  - 页面把各插件条目整份交给主进程（`plugin-tray`，空列表即清空），主进程重建托盘菜单：打开 / 插件条目（按插件分组，组间分隔）/ 退出。
  - 每插件最多 5 条，标题 ≤ 40 字。点击时先回到工作台，再发 `plugin-tray { id, item }`。
  - 页面重载、崩溃或窗口关闭时清空（写前红队 P2-12）：
    - 主进程合并成一个 `resetPageState()`：恢复内置托盘菜单、清空菜单种类、作废待定的菜单 token、`pageTools.reset()`；
    - 在主文档 `dom-ready`、`render-process-gone`、窗口 `closed` 三处调用。
    - 现有 `pageTools.reset()` 只挂在后两处：页面正常重载后，新页面里没加载成功的插件，旧的页面工具登记会留着。这里一并修掉。
  - 没有托盘的平台登记照常返回，不显示。

### 3.5 第 5 步：冻结接口 1.0

- 新增快照 `plugin-kit/api-1.0.json`：`ctx` 的键、各登记处的方法名、`actions`/`components` 的键、公开标记与布局变量清单。
- 新测试逐项比对：
  - 少了或改名就失败；
  - 多了要求更新快照并把 `apiVersion` 升为 1.1（与主进程 `pluginApiVersion` 同步）。
- 手册「稳定接口」改为「1.0 稳定」，写明版本规则：新增升次版本；改名或删除升主版本，旧名至少保留一个主版本并在控制台告警。skill 同步。
- 清单 `flower` 字段的检查不变。

### 3.6 持久化与迁移

- 无新表、无迁移。
- 插件版式不改用户保存的右栏停靠与宽度偏好。
- 快捷键、托盘、菜单都不持久化，随插件启停。

## 4. 并发、超时与失败回滚

- 所有登记都在插件作用域里，停用、升级、卸载时逐项撤下：替换零件露出内置，骨架去掉 `data-skeleton`，菜单、快捷键、托盘条目撤销。主进程侧（菜单种类、托盘）随页面的整份上报清空。
- 替换零件：
  - `update` 在同一帧合并，不随每次属性变化各调一次；
  - 正文 `update` 与 `markdown.update` 同频；
  - 视图 `dispose`（轮次移出、会话切换）时调用插件的 `dispose`，出错只告警。
- 输入替换期间切换会话：输入框换主人时重新挂载，旧 `api` 作废，迟到的 `sync` 返回 `false`、不写入。同一会话内 Flower 改了文字（召回、补全、引用）后，插件以 `update` 收到的文字为准。
- 右键菜单：
  - 主进程等页面最多 150 毫秒，超时只弹内置条目；
  - token 只认最后一次，迟到的条目与点击都丢弃；
  - 页面崩溃时待定的请求按超时处理。
- 通知：频率计数按插件放在主进程内存里，随进程结束。点击回调里窗口已销毁就忽略（同 `showNotice`）。
- 骨架：
  - 模板校验在登记时同步完成，失败按插件加载失败回滚；
  - 生效与撤下同步改属性与变量，然后发一次 `flower-layout`；
  - 设置页、窄窗、冻结期间切换模板，靠轨道变量与 `data-*` 状态即时得到正确列宽，不需要额外分支。

## 5. 真实行为验证计划

- 单测（测试内存护栏：逐个文件、限堆、短超时、开跑前查可用内存）：
  - `ui-plugins.test.mjs`：
    - 替换：发送键状态跟随；输入替换后的 `sync`/`key`（回车发送、↑ 召回、补全方向键）、组字与失焦桥接、只移光标重查补全、程序改文字触发 `update`、焦点转交、切会话后旧 `api` 作废、与输入框编排先后启停时编辑器仍在页面、注销复原与出错回退；正文逐段挂载、流式只 `update` 不重挂、路径核对迟到不碰替换容器、注销补画；
    - 群聊：`member` 与群聊 `prompt` 编排的零件、历史与流式代码块的完成状态和首次补画、`surfaces` 默认只作用主会话、只作用群聊的登记不让主会话重画；
    - 骨架：模板校验各错误、轨道变量随状态变化、主区不小于 310、停靠方向统一来源、省略侧栏时设置页回到内置网格、注销复原；
    - 菜单：条目收集、`when`、上限截断、token 过期、Markdown 链接取真实地址；
    - 快捷键：匹配、保留键与冲突提示、补发；通知与托盘参数校验。
  - 主进程侧：`context-menu.test.mjs` 合并插件条目；新增菜单与托盘、通知限频、页面重载清空的单测。
  - 快照测试 `plugin-api.test.mjs`。
  - 现有 `markdown`、`thread-render`、长会话相关单测不变。
- Windows（私有 Win32 桌面）：每步一个验收脚本，接手已有的 `verify-plugin-composer/messages/layout-windows.mjs` 思路：
  1. 替换后输入、发送、排队、召回、粘贴、流式正文；
  2. 侧边追问与群聊的按钮、代码块、编排；
  3. 骨架：侧栏放右、顶部导航区域、右栏在左；拖宽、放大、窄窗抽屉、浏览器视图位置、设置页；
  4. 右键菜单各目标、快捷键与设置页清单、通知点击、托盘条目；
  5. 全套回归加 ui-screens、ui-skins 截图对照与长会话。
- 每步写后 `ftl red-team --mode diff`（两轮停损）。示例插件 `plugin-kit/examples/` 各步补一个演示。
