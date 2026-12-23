# 技术设计：界面开放（布局、输入框、消息版式）

## 1. 现有约束与真实锚点

- 插件内核：`ui/kernel/plugins.js` 的 `registry`/`own` 作用域；已有扩展点 `ui/kernel/slots.js`（输入框按钮、「+」菜单、悬浮层）、`ui/kernel/views.js`（逐项视图与 `watch`）、`ui/kernel/messages.js`（回复按钮、代码块，只在主会话 `extensions` 开启）。规范：`ui-plugin-kernel.md`、`ui-plugin-messages.md`、`ui-tokens-and-markers.md`、`long-session-rendering.md`。
- 布局（`style.css` `.workbench` 约 1006 行）：`display: grid`，两列 `var(--sidebar-width) minmax(0,1fr)`、两行 `var(--titlebar-height) minmax(0,1fr)`，各区按数字行列号定位（侧栏 `1/1/span 2`、标题栏 `1/2`、主区 `2/2`、右栏 `2/3`、设置页 `2/2/3/-1`）。状态写在 `#workbench` 的 `data-sidebar`、`data-panel`、`data-panel-side`、`data-window-fit`、`data-panel-dragging`、`data-management` 上，`ui/workspace-panel.css`、`ui/management.css` 与侧栏换边（`@container style(--layout-sidebar-side: right)`）各自重写列数与位置。
  - JS 依赖：`workspace-panel.js` 的 `maximumWidth()`（`innerWidth - 侧栏宽 - 310`）、拖拽与键盘调宽（按停靠侧）、`changeLayout()` 冻结聊天列并请主进程扩宽窗口、`overlay()`；最大化与窄窗抽屉用 `position: fixed` 加以 `--titlebar-height`/`--sidebar-width` 写的 inset；`--panel-column` 的上限 `100vw - --sidebar-width - 310px`；标题栏拖动区宽 `env(titlebar-area-width) - --sidebar-width`；Windows 系统按钮由主进程 `titleBarOverlay` 固定在右上角、高 45。
  - 内置浏览器原生视图：`ui/native-panels.js` 的 `visibility()` 上报 `#native-browser-viewport` 的矩形，`refreshLayout()` 只在尺寸变化、窗口 resize、四个 `#workbench` 属性变化与 `flower-theme` 事件时重报；只改位置不改尺寸的布局变化必须另行触发。
- 输入框（`index.html` 约 376–407）：`#composer.composer` 内依次是 `#mention-list`、`#attachment`、`#composer-skill`、`#composer-agent`、`label`、`textarea#prompt`、`.composer-toolbar`（`.composer-start`：`#composer-add`、`#workspace`、`#write-mode-open`、`#plan-mode`、`#goal-mode`、`#web-mode-open`；`.composer-end`：`#context-meter`、`#model-picker-open`、`#send`）。
  - 结构依赖：附件拖放与粘贴挂在 `#composer` 上靠冒泡（`attachments.js` `bind`）；`.composer textarea` 给自动高度；`#mention-list` 绝对定位于 `.composer`；`renderer.js` 载入时取 `#composer > .composer-toolbar` 并把宽度变量写在工具栏上（`fitComposerToolbar`），文字逐级收起靠工具栏的容器查询；`#composer:has(#workspace:not([hidden]))`；`slots.js` 载入时缓存 `.composer-start`/`.composer-end`。其余逻辑都按 ID 取元素（键盘、补全、发送、草稿、状态同步），不受位置影响。
- 消息（`ui/agent.js` `message()`）：轮次 `article.task[data-part=turn]` 里依次是两条压缩分隔、目标分隔、提问 `div.user-message`、回复 `section.assistant-message`、压缩分隔。回复里是消息头（署名、状态、用量、插件按钮、取消、重试、编辑、重新回答、修订、复制）、子代理带入结果、步骤、子代理卡、委派卡、正文（首段与插话后各段按 `after()` 依次插入，思考在最后一段之后）、计划卡、失败说明与压缩按钮、联网搜索、记忆、交付、本轮改动。
  - 结构依赖很少：CSS 里依赖祖先的只有 `.assistant-head h2`、`.assistant-head .flower`、回复操作悬停显隐、底部操作排布（`.assistant-message > *`、`.assistant-message > .steer-message`、`.assistant-head > …`）；JS 里只有选中文字工具条 `closest(".assistant-message")`。长会话规范要求轮次节点保留 `content-visibility`、流式只更新动过的轮次、写入前先比较。

## 2. 方案对比

| 维度 | 方案 A：只开放样式（公开每个零件的标记，插件用 CSS 重排） | 方案 B：插件编排零件（Flower 交出零件元素，插件放进自己的版式） |
| --- | --- | --- |
| 能做到 | 改顺序、隐藏、网格排布；同一格里放不下多个零件，不能加包裹元素，布局全靠 CSS 技巧 | 任意嵌套与包裹、加自己的元素、零件可选放 |
| 改动 | 只补标记与样式契约 | 每块加一个编排入口、零件分组容器、恢复内置版式的逻辑；修掉少量结构依赖 |
| 风险 | 低；但企业版要的卡片式回复、底部操作区、自定义输入框做不出或很脆 | 中；靠「零件留在宿主容器内」「不放的零件隐藏但在」守住功能 |
| 结论 | ❌ 达不到「开放」的目标 | ✅ 采用；样式层面的公开标记一并补上 |

布局另比较过「外包一层框架」与「插件自定义整张网格」：前者让标题栏不再在顶上、和 Windows 系统按钮冲突；后者要把每种状态（右栏开合、停靠侧、侧栏换边、设置页、窄窗、扩宽冻结）都交给插件写，作者负担大且 JS 的宽度计算会失准。采用「四边加区域」：内置网格外圈固定加四条边，厚度默认 0。

## 3. 精确契约

### 3.1 布局：`ctx.layout.addRegion({ id, edge, size, order?, render(el) })`

- `edge`：`left`、`right`、`top`、`bottom`；`size`：整数像素（左右 1–160，够放应用栏；上下 1–120），即该区域在这条边上的厚度；同一边多个区域按 `order` 排列，厚度相加。`render(el)` 往空容器里放内容，可返回 `{ dispose? }`。先在未挂载的容器里 `render`，成功后才挂上并计入厚度；注销时先撤下并复原厚度与布局，插件自己的 `dispose` 抛错也不影响复原（写前红队 P1-6）。
- 位置：左边占满窗口高度（窗口左上角没有系统按钮）；右边从标题栏下方开始（右上角是 Windows 系统按钮，标题栏照旧伸到最右）；上边在标题栏下方，横跨主区与右栏（侧栏照旧从顶到底）；下边在窗口底部，横跨侧栏、主区与右栏。
- 实现：`.workbench` 网格改成命名网格线，外圈固定多两列两行（`--edge-left`、`--edge-right`、`--edge-top`、`--edge-bottom`，内部变量，默认 0，由内核按登记的厚度写到 `#workbench`）；现有各区与各状态的数字行列号改用命名线（只改定位方式，不改状态逻辑）。
- 可用宽度统一扣边（写前红队 P1-1）：右栏的窄窗判定不再用 `matchMedia("(max-width: 980px)")` 与同名媒体查询，改由内核按「窗口宽 − 左右边厚度」计算并写 `#workbench[data-narrow]`（窗口 resize 与区域登记、注销时更新），`workspace-panel.js` 的 `overlay()`、扩宽窗口、禁止拖表头与 `workspace-panel.css` 里抽屉相关的媒体查询都改看它；最大化右栏、窄窗抽屉与遮罩的 `inset`、抽屉宽度、`--panel-column` 上限、`maximumWidth()`、标题栏拖动区宽度都扣除对应边；`changeLayout()` 扩宽窗口时冻结的列序带上边。区域登记或注销后发 `flower-layout` 事件，`native-panels.js` 收到后重报浏览器视图位置。
- 区域元素：`div[data-region="plugin"][data-id=<id>][data-edge=<edge>]`，内容由插件负责；`id` 规则同其他登记项，全局不重名。设置页打开时区域照常显示。
- 不做：隐藏内置侧栏或右栏、标题栏换位置、插件区域拖拽调厚度（要变厚度就注销再登记）。

### 3.2 输入框：`ctx.composer.layout({ render(parts) })`

- `parts`（都是 Flower 的元素，插件只移动、不重建）：`input`（新增包裹：`label` 与 `textarea#prompt`，默认 `display: contents`）、`attachments`（`#attachment`）、`chips`（新增包裹：技能与子代理标签，默认 `display: contents`）、`toolbar`（整条工具栏）、`start`、`end`（两组按钮，含插件按钮）与单个按钮 `add`、`workspace`、`permission`、`plan`、`goal`、`web`、`model`、`send`，以及 `context`（整个 `#context-meter`：用量圆环、详情卡与压缩入口，不拆开，写前红队 P1-3）。
- `render(parts)` 返回一个元素，内核把它放进 `#composer`，替换除 `#mention-list` 外的默认子元素；零件因此始终在 `#composer` 里，附件拖放与粘贴、`.composer textarea` 的自动高度、「@」「/」补全的定位都照常。
- 没放进去的零件：按钮类移进 `#composer` 里一个隐藏容器，元素与 ID 都在，状态照常更新，功能照常（如没放发送键，回车仍发送）。`attachments` 与 `chips` 不能隐藏（写前红队 P1-4：长文本粘贴、截图、@ 选文件都会变成待发送的附件，看不见就会带着错文件发出去）：插件没放时内核把它们留在 `#composer` 顶部的默认位置。
- 工具栏自适应（写前红队 P1-2）：主工具栏选择器改为不要求是 `#composer` 的直接子元素；`fitComposerToolbar` 按按钮当前实际所在的组计算（移出工具栏的按钮不再计入），编排生效与恢复后重新登记观察对象并重算一次。单个按钮被挪出工具栏后不参与文字逐级收起（容器查询只在工具栏里生效），手册写明。
- 生效顺序（写前红队 P1-6）：每次编排变化（登记、注销、出错）都先把全部零件放回内置的父子关系与顺序（再按 `slots.js` 的 `renderButtons` 重排插件按钮），再从最后登记的编排往前试，第一个 `render` 不抛错的生效；抛错的那次先撤掉它放的东西、恢复内置结构再试下一个。输入框的编排变化同步完成。
- 只作用于主会话输入框；群聊输入框不变。`slots.js` 保留载入时的 `.composer-start`/`.composer-end` 引用（零件移动后引用仍有效，写前红队 P2-8），编排与插件按钮在同一模块里维护。

### 3.3 消息：`ctx.messages.layout({ prompt?(parts, turn), reply?(parts, turn) })`

- 只在主会话（`extensions`）生效。内核保留轮次节点、分隔条、提问容器 `div.user-message[data-part=message][data-role=user]` 与回复容器 `section.assistant-message[data-part=message][data-role=assistant]`（标记、选中文字工具条、分享勾选都靠它们），插件编排的是两个容器的**内容**；轮次内提问与回复的相对位置用 CSS（`[data-part="turn"]`）改。
- 回复 `parts`：`header`（整个消息头）、`author`、`status`、`usage`、`actions`（新增包裹：全部操作按钮含插件按钮，默认 `display: contents`）、`content`（新增包裹：首段正文、插话与各段回复、思考）、`steps`（新增包裹：子代理带入结果、步骤、子代理卡、委派卡）、`plan`、`failure`（新增包裹：失败说明与压缩按钮）、`details`（新增包裹：联网搜索与记忆）、`deliverables`、`changes`。提问 `parts`：`text`、`files`、`tags`（计划与点名标签）、`copy`、`select`（分享勾选）。
- `turn`：`{ sessionId, turnId, info() }`，`info()` 返回 `{ text, status, input }` 的最新值。首次编排放在视图首次 `update()` 拿到请求记录之后、轮次插入页面之前（写前红队 P1-5：创建视图时还没有记录）；之后只在编排登记版本变化时重排（不随流式逐帧调用，`touched` 增量更新路径不变），内核照常原地更新零件。轮次状态写在轮次节点的 `data-status` 上并公开，插件按状态变样式用 CSS。
- 没放的零件进各自容器里的隐藏容器，照常更新；生效顺序与输入框相同（先放回内置结构，再从最后登记的往前试，抛错的撤掉再试下一个，都不行就是内置版式并告警）。登记变化经合并通知在本轮同步代码之后统一重排已挂载的轮次（与回复扩展相同），之后新建的轮次直接用当前编排。新增包裹在内置版式里是 `display: contents`，外观不变；随之把依赖子元素关系的几条样式改成不依赖（底部操作排布、`.assistant-head h2`/`.flower` 改挂到署名、插件按钮靠右规则改到按钮组内、分享勾选高亮的 `:has(> .tier3-select-message …)` 改为不要求直接子元素，写前红队 P2-7）。
- 群聊、侧边追问、导出、计划卡不变。

### 3.4 标记与清单

- 新部件：`message-buttons`（回复操作按钮组）、`message-content`、`message-steps`；新区域 `plugin`（插件区域）。`data-status` 加入公开属性（取值同回复状态），`lint.mjs` 认得。手册「能做什么」「稳定接口」各补一节，`list markers` 输出新标记，skill 验收表加三类。
- 无持久化状态变更、无迁移。

## 4. 并发、失败与回滚

- 编排登记与注销都在作用域里，停用、升级、卸载自动撤下。多插件同时登记同一块编排：后登记的生效，注销或出错后露出前一个（与视图替换一致）；每次切换前先恢复内置结构，后一个编排拿到的零件总是完整的（如工具栏里仍有发送键、消息头里仍有操作按钮）。
- 生效时机：区域与输入框编排在登记、注销时同步生效；消息编排经合并通知在同一轮同步代码之后生效（停用插件时，旧编排的元素最多多留到本轮结束，不跨帧）。
- `render` 抛错：输入框与消息按上面的顺序退回下一层或内置版式（消息只影响该轮）；零件始终在同一宿主容器内，抛错时已移动的零件由「放回原位」统一收回（先清空插件容器再按记录顺序放回）。
- 区域：`render` 抛错时不挂载、不计厚度，按登记失败处理（插件加载失败、回滚已登记项）。区域厚度只在登记与注销时变化，变化后同步更新 `data-narrow` 与重报浏览器视图位置。
- 性能：消息编排每轮只在创建与登记变化时调用；登记变化重排全部已挂载轮次一次（与回复扩展同样合并通知）。输入框与布局与流式无关。

## 5. 真实行为验证计划

- 单测（linkedom 真实节点）：
  - 布局：登记四边区域后 `#workbench` 的边厚度变量、区域元素位置标记、注销复原（含插件 `dispose` 抛错）、`flower-layout` 事件；`data-narrow` 按扣边后的宽度判定；`maximumWidth()` 扣除左右边。
  - 输入框：编排后零件在插件容器里且仍在 `#composer` 内、没放的按钮在隐藏容器、没放的附件与标签留在默认位置、`#mention-list` 不动；两个插件先后接管、逆序注销、移动部分零件后抛错，每次拿到的零件都完整、最后按原顺序放回且插件按钮位置正确；工具栏整条嵌套与模型按钮移出后宽度重算；群聊输入框不受影响。
  - 消息：真实消息视图上编排回复与提问、首次编排时 `turn.info()` 已是真实记录、流式与插话分段仍写进正文包裹、没放的零件隐藏但更新、两个编排先后接管与抛错回退、注销放回、分享勾选高亮、侧边追问不受影响、`render` 不随逐帧更新调用。
  - 现有 ui-plugins、ui-tokens、markdown、thread-render、long-session 相关单测不变。
- Windows：每步一个验收脚本（区域位置与右栏拖拽、最大化窗口加两侧区域、侧栏换边、窄窗抽屉、扩宽窗口、浏览器视图位置；输入框编排后 @、「/」、拖放附件、粘贴图片、回车与排队；消息编排后流式、插话、步骤、重试、分享勾选、选中工具条），加 ui-screens 截图对照（未启用插件时与现在一致）、ui-skins、长会话 200 轮。
- 每步写后 `ftl red-team --mode diff`（两轮停损）。

## 6. 分步实现

1. 布局：命名网格线与四边、`ctx.layout.addRegion`、各状态与宽度计算扣除边、浏览器视图重报；示例插件加一个顶部公告条。
2. 输入框：`input`/`chips` 包裹、`ctx.composer.layout`、放回原位、`slots.js` 现取插入点；示例插件加一个输入框编排的开关演示（设置页里切换）。
3. 消息：回复与提问包裹、`ctx.messages.layout`、公开 `data-status`、样式去结构依赖；示例插件加卡片式回复编排（设置页里切换）。

## 7. 写前红队修订记录（第 1 轮，全部采纳）

- P1 四边区域使右栏窄窗判定与宽度上限失准 → 窄窗改由内核按扣边后的可用宽度写 `data-narrow`，抽屉、最大化、上限、拖拽都扣边；左右区域厚度上限收到 160。
- P1 工具栏嵌套与单按钮移出后自适应失效 → 选择器不再要求直接子元素，按按钮实际所在组计算并在编排变化后重算。
- P1 `context` 拆散详情卡 → `context` 为整个用量块。
- P1 隐藏附件造成看不见的附件提交 → 附件与技能标签不能隐藏，没放时留在默认位置。
- P1 消息首次编排拿不到记录 → 首次编排放到首次 `update()` 之后、插入页面之前。
- P1 多插件切换与出错回退顺序不明 → 每次先恢复内置结构再按层尝试；区域先 `render` 后挂载，注销复原不受插件清理出错影响；写明各块的生效时机。
- P2 分享勾选高亮依赖直接子元素 → 一并改掉。P2 [BLOAT] `slots.js` 重新查询 → 删除，保留原引用。

## 8. 第 1 步实现记录（四边区域，2026-12-23）

- 落点：新内核模块 `ui/kernel/layout.js`（`ctx.layout.addRegion`、`flowerLayout.edges()/narrow()`、`#workbench[data-narrow]`、`flower-layout` 事件，在 `plugins.js` 之后载入）；`style.css`（四边厚度变量与内边距、标题栏负外边距、主区上外边距、区域容器定位，侧栏在右时上边区域的覆盖写在基础规则之后）；`ui/workspace-panel.css`（`--panel-column` 上限、放大、窄窗抽屉与遮罩扣边，三处 `max-width: 980px` 媒体查询改为 `[data-narrow]`，窄窗下可见右栏统一带阴影）；`ui/management.css`（设置页上外边距）；`ui/workspace-panel.js`（`narrow()` 读属性、只在窄窗真的变化时重排遮罩、`maximumWidth()` 扣边）；`ui/native-panels.js`（`flower-layout` 时重报浏览器视图，属性监听加 `data-sidebar`、`data-narrow`，去掉从未写入的 `data-panel-size`）；标记清单加区域 `plugin`；示例插件加可关闭的顶部公告条；手册、两份 skill、规范 `ui-plugin-layout.md`。
- 与设计的差异：没有把网格改成命名网格线，改为 `#workbench` 按四边厚度留内边距、区域固定定位在内边距里（各状态的数字行列号一条不动，回归面小很多）；遮罩从标题栏下方整片变暗（盖住上边区域），与原来一致，不在侧栏上留一条没变暗的。
- 写后红队：第 1 轮 P1 × 1（异步 `render` 失败被当成加载成功、留空白）、P2 × 3（同边增删让其他区域失焦、无插件时窄窗放大右栏丢了阴影、验收没覆盖普通窗口扩宽）全部采纳；第 2 轮 PASS，另提 P2（部分扩宽时验收误报）已改为按实际扩宽量计算。新测试做过去掉修复即失败的反证。
- 验证：全量单测 665 项 663 过、2 项 Windows 跳过；Windows 候选 ui-2 全套回归（回复扩展、开发模式、插件、ui-plugins、ui-screens 截图对照除首页随机建议与 Git 面板加载时机外为 0～0.01%、ui-skins、ui-pass、侧栏首页、ux 两档、群聊、换肤、长会话 200 轮流式 67.9 帧/秒、切换 319 毫秒）通过；ui-3 复跑四边区域验收（含普通窗口扩宽 515 像素路径）、回复扩展、ui-plugins、ui-screens 通过。

## 9. 第 2 步实现记录（输入框编排，2026-12-23）

- 落点：`ui/kernel/slots.js` 新增 `ctx.composer.layout`（零件表、内置位置清单、`restore` 按清单 `replaceChildren` 重建各层后 `renderButtons`、`arrange` 先放回再从最后登记的往前试、没放的按钮进 `.composer-stash`、附件与标签留在版式前、编排前后还回焦点、`flower-composer-layout` 事件、新登记失败按加载失败）；`index.html` 给输入区与技能标签加 `.composer-field`、`.composer-chips` 包裹（`display: contents`）；`style.css` 工具栏选择器去掉直接子元素要求、上下文详情卡 `data-flip` 向右展开；`renderer.js` 工具栏只计入仍在两组里的按钮并在编排变化后重新观察重算、工作区按钮不可见时菜单贴着输入框、量左侧空间决定详情卡方向；示例插件「输入框按钮放到上面」开关；手册、两份 skill、规范 `ui-plugin-layout.md` 输入框一节。
- 与设计的差异：无（零件表、生效顺序、附件与标签不隐藏都按 3.2）。补了设计没写到的：异步 `render` 的处理（见红队）、编排切换时焦点还原、工作区菜单与详情卡在零件挪位后的定位。
- 写后红队：第 1 轮 P1 × 3（注销或出错后残留插件塞进零件的内容、异步 `render` 回滚后仍挪走输入区、上下文挪到左侧后详情卡被裁）、P2 × 3（工作区菜单定位到隐藏按钮、编排切换失焦、工具栏重算验收假通过）全部采纳；第 2 轮复核其余通过，新提 P1（普通函数包着异步辅助函数仍能在回滚后挪走零件）已修：返回 Promise 的编排标记失效、不再调用，Promise 结束时按当前有效编排再放一次；按两轮停损收口。新测试做过去掉修复即失败的反证。
- 验证：全量单测 666 项 664 过、2 项 Windows 跳过（中途一次全量里会话时间与网关用量两项在负载下超时，单独连跑均过，均在主进程、本步未改）；Windows 候选 ui-4/ui-5 全套回归（四边区域、回复扩展、开发模式、插件、ui-plugins、ui-screens、ui-skins、ui-pass、侧栏首页、ux 两档、群聊、换肤、长会话 200 轮流式 63～69.5 帧/秒、切换 306～332 毫秒）通过；含最后修复的 ui-6 复跑输入框编排（「@」选文件与粘贴长文本变附件且可见、「/」、回车、排队、↑ 召回、模型菜单、上下文详情卡完整、开发重载不丢焦点与文字、停用复原与工具栏重算）、回复扩展（含示例编排开关）、ui-plugins、ui-screens（输入框相关截图 0%）、ux-tier1 通过。

## 10. 第 3 步实现记录（消息编排，2026-12-23）

- 落点：`ui/kernel/messages.js` 新增 `ctx.messages.layout`（`prompt`/`reply` 可选其一，`async` 登记即抛错）与 `flowerMessages.layouts.{any, version, arrange}`：`arrange` 先按 `homes()` 放回内置结构（含当前插件按钮与插话段，插件塞进零件的东西一并清掉），再从最后登记的往前试，版式放进容器里的 `.message-layout`，没放的零件进 `.message-stash`（父零件已在里面的不拆出），回复容器标 `.message-arranged`，编排前后还回焦点；`ui/agent.js` `message()` 把标签、操作按钮、正文（含插话段与思考）、步骤（含子代理与伙伴卡片）、失败说明、搜索与记忆各包一层 `display: contents`，内置结构由同一份 `homes()` 搭出，`paintLayout` 在 `update()` 末尾与登记变化时按版本重排，从没编排过且没有编排时不动 DOM；`components.css` 的 `h2`/`.flower` 挂到署名（群聊仍认消息头）、悬停显隐与插件按钮靠右挂到按钮组、「操作在回复末尾」只作用于没编排的回复且组内子项同样整行；`conversation-actions` 分享高亮与 `choices()` 不认隐藏容器里的勾选框；标记加 `message-buttons`、`message-content`、`message-steps`，`data-status` 进公开属性；示例插件「卡片式回复」开关（按 `data-status` 给失败的卡片描红边）；手册、两份 skill、规范 `ui-plugin-layout.md`、`ui-plugin-messages.md`、`ui-tokens-and-markers.md`。
- 与设计的差异：首次编排时刚发出的一轮记录还不全（Main 的事件先于受理结果到达，`input` 为空），没有为此等待或重排，手册写明版式不依赖内容、按状态变样式用 `data-status`；零件对象按先外后内排列，让没放的消息头带着署名等整体隐藏。
- 写后红队：第 1 轮 P1 × 2（编排没放分享勾选框时，已勾上的提问带着勾选进隐藏容器仍计入导出；示例新增开关后回复扩展验收的设置行数没改）、P2 × 1（skill 把某轮出错写成直接回到内置版式）全部采纳：`conversation-actions.js` 的 `choices()` 不计入会话里外层被隐藏的勾选框，补单测；验收改为四行并切一次卡片式回复；skill 改为回到前一个编排或内置版式。第 2 轮 PASS，另提 P2（隐藏容器里的勾选仍高亮）已改高亮规则。新测试做过去掉修复即失败的反证（异步编排不作废时无限重排、卡死）。
- 验证：全量单测 667 项 663 过、2 项 Windows 跳过，全量负载下 wsl-helper 与 partners-desktop 各一项偶发失败、单独连跑均过（都不加载消息视图）；Windows 候选 ui-7 全套回归（消息编排、输入框编排、四边区域、开发模式、插件、ui-plugins、ui-screens、ui-skins、ui-pass、侧栏首页、ux 两档、群聊、换肤、长会话、计划模式、子代理、伙伴）通过，回复扩展只因设置行数失败（即红队第 1 轮 P1）；usage、markdown 两项在上一步候选 ui-6 上以相同断言失败，与本步无关，未处理。含红队修复的 ui-8 复跑消息编排、回复扩展（含卡片式回复）、ui-plugins、ui-screens（会话截图 0%）、ui-skins、ui-pass、ux-tier2、长会话 200 轮（流式 72.5 帧/秒、切换 270 毫秒）通过。
