# 插件的界面编排：四边区域、输入框与消息版式

## Scenario: 插件定义窗口布局、主会话输入框与消息的版式，零件仍由 Flower 提供

### 1. Scope / Trigger

- 触发：改动 `ui/kernel/layout.js`、`ui/kernel/slots.js` 的输入框编排、`ui/kernel/messages.js` 的消息编排与 `agent.js` `message()` 的零件分组、`#composer` 的结构与 `renderer.js` 的 `fitComposerToolbar`、`#workbench` 网格与各状态的样式（`style.css`、`ui/workspace-panel.css`、`ui/management.css`）、右栏的窄窗判定与宽度计算（`ui/workspace-panel.js`）、内置浏览器视图位置上报（`ui/native-panels.js`）。
- 为什么要 code-spec：插件区域与内置网格、右栏抽屉与放大、窗口扩宽、原生浏览器视图同时作用于窗口几何，任一处没扣除区域就会互相压住；设计见任务 `12-22-desktop-plugin-ui-open` 的 `design.md`。

### 2. Signatures

```js
ctx.layout.addRegion({ id, edge: "left" | "right" | "top" | "bottom", size, order?, render(el) → { dispose? } | void }) → 注销函数
// 内核：flowerLayout.edges() → { left, right, top, bottom }（像素）；flowerLayout.narrow() → boolean
// 事件：window 上的 flower-layout（区域厚度或窄窗变化）；#workbench[data-narrow]；--edge-left/right/top/bottom（内部变量）
ctx.composer.layout({ render(parts) → Element }) → 注销函数
// parts：input、attachments、chips、toolbar、start、end、add、workspace、permission、plan、goal、web、context、model、send（Flower 的元素）
// 事件：#composer 上的 flower-composer-layout（编排变化后，renderer.js 重算工具栏宽度）
ctx.messages.layout({ prompt?(parts, turn) → Element, reply?(parts, turn) → Element }) → 注销函数
// 回复 parts：header、author、status、usage、actions、steps、content、plan、failure、details、deliverables、changes（先外后内）
// 提问 parts：tags、text、files、copy、select；turn：{ sessionId, turnId, info() → { text, status, input } }
// 内核：flowerMessages.layouts.{ any(), version(), arrange(kind, host, parts, homes, turn) }；轮次 data-status 公开
```

### 3. Contracts

- 网格不动：`#workbench` 按四边厚度留内边距（`padding: 0 右 下 左`），区域固定定位在留出的位置。左边占满窗口高度；右边从标题栏下方开始，标题栏用负外边距伸到右边区域上方（右上角是 Windows 系统按钮，标题栏要占满顶边）；上边在标题栏下方，横跨主区与右栏（侧栏在右时横跨侧栏左边），主区、右栏、设置页用上外边距让出；下边在窗口底部、左右区域之间。
- 厚度：左右每条最多 160、上下最多 120 像素，同一边多块按 `order` 并排、厚度相加。区域先在未挂载的容器里 `render`，成功才挂上并计入厚度；注销先撤下并复原厚度，插件自己的 `dispose` 抛错不影响复原。
- 固定定位的内置层都要扣除区域：放大的右栏、窄窗抽屉与遮罩（遮罩从标题栏下方整片变暗，盖住上边区域）、`--panel-column` 的上限、`maximumWidth()`、标题栏拖动区宽度。新增固定定位的工作台层同样要扣。
- 窄窗：右栏改为抽屉的判定是「窗口宽 − 左右区域厚度 ≤ 980」，由 `layout.js` 写 `#workbench[data-narrow]`（窗口 resize 与区域变化时更新），样式与 `workspace-panel.js` 都看它，不再用 `max-width: 980px` 媒体查询（媒体查询量整窗，加了左右区域会在放不下时仍按宽窗排）。
- 区域厚度或窄窗变化时发 `flower-layout`：右栏只在窄窗真的变了时重排遮罩与焦点；`native-panels.js` 重报浏览器视图位置（右边区域收起时右栏只平移、尺寸不变，ResizeObserver 不触发）。浏览器视图的属性监听另含 `data-sidebar` 与 `data-narrow`。
- 不做：标题栏换位置、插件区域拖拽调厚度。重排侧栏、主区、右栏与标题栏内容见 `ui-plugin-skeleton.md`（骨架下上边区域横跨整个宽度）。
- 输入框编排（`slots.js`）：零件是 Flower 的元素，插件只移动；版式外壳 `.composer-layout` 放在 `#composer` 里（`display: contents`），所以附件拖放与粘贴（事件挂在 `#composer`）、`.composer textarea` 的自动高度、「@」「/」列表（相对 `.composer` 定位，始终是 `#composer` 的第一个子元素，不是零件）都照常。输入区与技能标签各有一层 `display: contents` 的包裹（`.composer-field`、`.composer-chips`），只为成组移动。
- 没放的零件：按钮进 `#composer` 里的隐藏容器 `.composer-stash`，元素与 ID 都在、状态照常更新、功能照常（按 ID 取元素的逻辑都不受影响）；附件与技能标签不能隐藏，没放时留在版式前面（待发送的内容要看得见）。零件被挪到 `#composer` 之外也按没放处理收回。
- 生效顺序：每次变化先放回内置的父子关系与顺序（再按 `renderButtons` 重排插件按钮），再从最后登记的往前试，第一个渲染成功的生效；抛错的先撤掉它放的东西再试下一个。新登记的渲染失败时撤掉它并按插件加载失败处理。工具栏选择器不要求是 `#composer` 的直接子元素，`fitComposerToolbar` 只计入仍在两组里的按钮，编排变化后重新登记观察并重算。只作用于主会话输入框。

- 消息编排（`messages.js` 的 `arrange`，`agent.js` 的 `paintLayout`）：内核保留轮次、提问容器与回复容器（标记、分享勾选、选中文字工具条的 `closest(".assistant-message")` 靠它们），插件版式放进容器里的外壳 `.message-layout`，没放的零件进容器里的 `.message-stash`（父零件已在里面的不再拆出），回复容器标 `.message-arranged`。成组零件的包裹（`message-tags`、`message-buttons`、`message-content`、`message-steps`、`message-failure`、`message-details`）都是 `display: contents`，内置版式与没包裹时一致；插话行、它之后的步骤框与回复段按 `after()` 插在正文组里、进展在最后，插件按钮仍 `cancel.before()`。
- 时机：首次在视图首次 `update()` 末尾（有记录、插入页面之前；刚发出的一轮 Main 事件先于受理结果到达，这时记录的 `input` 还是空的，手册写明版式不依赖内容），之后只在编排登记版本变化时（经合并通知重画已挂载轮次，移出页面的在下次 `update` 补）；流式逐帧只比一次版本。从没编排过且没有编排的轮次不动 DOM（不装插件时零开销）。放回内置结构用 `homes()`：按当前插件按钮与插话段重建各层，插件塞进零件里的东西一并清掉。
- 去结构依赖：消息头的 `h2`/`.flower` 挂到署名（群聊没有署名外壳，仍认 `.assistant-head`）；悬停显隐与插件按钮靠右挂到按钮组；`--layout-message-actions: bottom` 只作用于没编排的回复，组内子项同样整行；分享高亮的 `:has()` 不要求直接子元素（分享片段之间不嵌套）。编排没放 `select` 时勾选框带着勾选进隐藏容器：`conversation-actions.js` 的 `choices()` 不计入会话里外层被隐藏的勾选框（导出、计数、首次聚焦），高亮也不认 `.message-stash` 里的。
- 须同步：`async` 函数登记即抛错；同步函数返回 Promise 时该编排作废（`broken`），Promise 结束后推进版本统一重排，把异步部分挪走的零件收回。某轮抛错只影响这一轮（告警写插件与轮次）。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| `id` 不合规或重名、`edge` 不是四边之一、`size` 不是范围内整数、缺 `render` | 登记抛错，按插件加载失败回滚 |
| `render` 抛错 | 不挂载、不计厚度，按插件加载失败回滚 |
| 插件的 `dispose` 抛错 | 区域照样撤下、厚度复原，错误记告警 |
| 停用、升级、卸载插件 | 区域撤下，布局与加区域前一致 |
| 输入框编排的 `render` 抛错或没返回元素 | 撤掉它放的零件，露出前一个编排或内置版式；新登记时按插件加载失败处理 |
| 输入框编排停用、升级、卸载 | 零件按内置顺序放回，插件按钮位置不变 |
| 消息编排没给 `prompt`/`reply`、不是函数或是 `async` 函数 | 登记抛错，按插件加载失败回滚 |
| 消息编排某轮抛错、没返回元素 | 告警，这一轮撤掉它放的东西，用前一个编排或内置版式；其他轮次照常 |
| 消息编排返回 Promise | 告警，该编排不再使用，Promise 结束后全部轮次重排 |

### 5. Tests

- 单测：`ui-plugins.test.mjs`（四边位置标记与顺序、厚度变量、扣边后的窄窗判定、先渲染后挂载、清理出错仍复原、参数与渲染出错回滚；输入框编排的零件位置、隐藏容器、附件留在默认位置、多个编排先后接管与出错回退、逆序注销后的内置结构与插件按钮顺序；消息编排的零件位置与隐藏容器、首次编排在插入前且拿到记录、流式与插话不重排、某轮出错回退与残留清理、注销后与侧边追问逐层一致、异步编排作废后收回、隐藏的分享勾选不计入导出）。
- Windows：`verify-plugin-layout-windows.mjs`（四边位置、标题栏伸到右边、侧栏与主区让出、右栏拖到最宽的上限、放大、扣边后的窄窗抽屉与遮罩、侧栏在右时的上边区域、浏览器视图随区域平移、停用后复原，浅色深色截图），`verify-plugin-composer-windows.mjs`（编排后的零件位置、「@」「/」、粘贴变附件、回车发送、运行中排队、↑ 召回、模型菜单、停用后复原与工具栏重算），`verify-plugin-messages-windows.mjs`（编排后的流式、插话、步骤、失败重试、修订与重新回答、分享勾选高亮、选中文字工具条、某轮出错回退、停用复原，浅色深色截图），加 ui-screens、ui-skins 截图对照与长会话。
