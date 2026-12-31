# 界面变量、区域标记、公共样式与主题服务

## Scenario: 皮肤与插件经公开变量和标记定制界面

### 1. Scope / Trigger

- 触发：改动 `ui/tokens.css`、`ui/theme.css` 的变量，`ui/kernel/tokens.js`、`ui/kernel/markers.js` 的清单，任何样式表里的字号、圆角、颜色、动效时长、按钮高度，菜单容器或条目样式，危险操作按钮，或给界面新增区域、部件。
- 为什么要 code-spec：这两份清单是插件与皮肤的公开接口（插件设计 D9，UI 调整第 1a 步），改名或删除会让已有皮肤失效；样式里重新写死数值会让皮肤改不动。决定见 `.trellis/tasks/archive/2026-12/12-21-desktop-ui-pass/design.md` 第 3.1–3.4 节与第 8 节。

### 2. Signatures

```js
window.flowerTokens   // { "--变量名": "层级 · 用途" }，皮肤只能覆盖这里列出的变量
window.flowerMarkers  // { regions: [...], parts: [...] }，插件样式表经 [data-region]、[data-part] 定位
flowerUI.button(text, click, "quiet danger") // variant 里的 danger 不作类名，写成 data-tone="danger"
```

### 3. Contracts

- 变量分刻度（字号 `--text-2xs…2xl`、圆角 `--radius-s/m/l/xl/full`、控件高度 `--control-s/m/l` 即 24/28/32、`--field-height`、动效 `--motion-*`）、语义（颜色、字体、阴影）、布局（`--layout-sidebar-min/max`、`--layout-thread-width`、`--layout-home-width`、`--layout-message-actions`）与组件（侧栏、标题栏、会话行、输入框、用户消息、按钮、菜单）四类；组件变量缺省引用语义层。深色只在 `ui/theme.css` 覆盖清单内的语义变量。`--titlebar-height`、`--brand-end` 是内部变量，不进清单。
- 代码区深浅 `--code-scheme`（默认 `dark`）：代码块与外观预览的 `color-scheme` 取它，`code-highlight.css` 的 `light-dark()` 随之取色；终端 16 色（`native-panels.js`）与源码查看器（`code-viewer.js` 的 Monaco 基底与语法色）也按它取深色或浅色一组。新增读 `--code-*` 的原生视图要一并按它取色。皮肤把 `--code-bg` 改浅时必须同时设 `light`。
- 布局开关变量（`--layout-sidebar-side`、`--layout-message-actions`）的样式只写在 `@container style(--变量: 值)` 里，放在被覆盖规则所在文件的末尾。`--layout-message-actions: bottom` 让消息头不成盒（`display: contents`），回复操作按 DOM 顺序（与键盘顺序一致）连同用量排到回复末尾，并总是另起一行。用量明细向上浮出（向下会把最后一轮的滚动区撑出空白），悬停或聚焦时 `agent.js` 量到滚动区顶部放不下就标 `data-below` 改向下。只改排列，DOM 与读屏顺序不变；插件编排过的回复（`.message-arranged`）不套用。
- 组件变量要真能调动：内边距不能把变量撑住（会话行上下只留 2px，行高由 `--session-row-height` 决定）；打了公开标记的元素，内核样式不用 ID 选择器，否则皮肤样式表压不过。
- 样式表不写死颜色、18px 以下字号、4/6/8/12px 与药丸圆角：一律用变量（推理花瓣装饰、PDF 白纸、`code-highlight.css` 与两个独立内嵌页除外）。间距不变量化，疏密靠组件变量（会话行、菜单条目、控件高度）。
- 按钮类控件高度只用三档 `--control-*`；整行、头像、输入框与工具条不套这三档。
- 入场动效统一在 `components.css` 末尾（弹窗与遮罩、带 `[popover]` 的菜单与选择框、`.management-pane`、`#workspace-panel` 的子元素）：只改透明度与缩放、关闭立即消失（原生视图按元素位置定位并在弹层关闭时立即恢复）；新增弹层沿用，不另写位移进出。
- 危险操作只认 `data-tone="danger"`：实心确认按钮是 `.primary[data-tone="danger"]`，其余按钮与菜单项只改文字色。不再新增 `danger-*` 类名。
- 弹出菜单容器一律带 `data-region="menu"`，外框与条目尺寸只由 `components.css` 的统一规则和 `--menu-*` 决定；各菜单只写自己的定位、宽度与条目内部排布。多行条目（如 Git 仓库）可保留更高的最小高度并注明。新菜单若写在 `index.html` 之外（如 `flowerSelect`），生成时设 `dataset.region = "menu"`。
- 标记打在语义对应的元素上：当前项（会话行、模型）带 `aria-current="true"`、侧栏折叠看 app 区域的 `data-sidebar`，皮肤可用（1.3，`plugin-kit/lint.mjs` 的公开属性）；侧栏顶部一排是 `sidebar-top`，底部是 `sidebar-footer`、企业版员工行 `sidebar-user`（`sidebar-user-mark`、`sidebar-user-name`）；模型与推理强度弹窗是 `model-picker` 区域，滑杆的 `effort-label/track/rail/fill/stops/knob` 是部件，飘动的花瓣是可替换图标 `effort-petal`（填充图形）；消息带 `data-role="user|assistant"`，轮次带 `data-status`（回复状态），输入框按钮与右栏页签带 `data-id`。消息操作按钮在消息头的按钮组 `message-buttons` 里（`display: contents`，右对齐依赖组内兄弟选择器），插件的回复按钮插在内置按钮之前，标 `message-action`；正文组 `message-content`、步骤组 `message-steps` 同样不参与排版；插件渲染的代码块外壳是 `message-block`。署名外壳是 `message-author`、状态是 `message-status`，插话后的每段回复也是 `message-body`，中途说的一条进展是 `message-progress`（1.18，字号与行距要和 `message-body` 一起设）。
- 上下文详情卡是 `context` 区域（部件 `context-amount/bar/items/foot`）；设置页的面板、单选卡与列表筛选是 `settings-panel`、`settings-choice`、`settings-tabs`（1.4）。
- 各页的骨架由 `management.js` 的 `addPage` 统一打 `page-body`（`data-id` 为页 id）、`page-header`、`page-crumbs`（首层为空，可用 `:empty` 区分），表单 `settings-form`、行首图标 `list-mark`、空状态 `empty-state` 由各页自己打；群聊是 `group` 区域，输入框是独立的 `group-composer`，不复用 `composer`——内置皮肤给 `composer` 写了阴影与留白，复用会改掉群聊的样子（1.9）。
- 品牌：产品名、短名与助手头像只写在 `ui/kernel/brand.js`（`window.flowerBrand`）与 Main 的 `brand.mjs`，两端一致；企业版按策略 `product.name`/`shortName`/`avatar` 换（头像字节经 `flower:policy` 交来、页面转 blob 地址）。系统层面（窗口标题、托盘两项、系统通知、诊断信息、导出与分享图的抬头、版本行）用产品名，界面里的称呼、署名与 AI 的自我介绍（worker 的 `basePromptOf`，名字随 `init` 帧）用短名，首页字标是短名的大写图形、读屏读短名。页面静态文案里称呼助手处包成 `<span data-brand-name>`、吉祥物图片带 `data-brand-avatar`，由 `renderer.js` 启动时填；脚本与页面不写死 `Flower`（`brand.test.mjs` 守住）。Main 里给员工看的提示用通用说法（「重启应用后再试」「随应用提供」），模型可见的通用说明不带品牌。可执行文件名、更新渠道、MCP 客户端名、运行时服务名、Git 记录、工作区里的 `Flower-分析-…` 目录这些外部认的标识不随品牌变。内置皮肤在外观页叫「默认」，策略给了 `appearance.skin` 时叫「经典」（它不再是默认的）。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 清单里有变量但 `tokens.css` 没定义，或定义了却不在清单与内部名单 | `testing/ui-tokens.test.mjs` 失败 |
| 公开变量没有任何 `var()` 消费点 | 同上（不留空接口） |
| 样式表写死颜色、小字号或常用圆角 | 同上，列出文件、选择器与声明 |
| 静态区域或部件标记从 `index.html` 消失，或生成代码不再打动态标记 | 同上 |
| 动态标记打错节点 | `verify-ui-screens-windows.mjs` 在真实页面上核对会话行、消息、消息头、正文、步骤与思考 |
| 皮肤样式表用了类名、ID、非公开属性或清单外的标记与变量 | `testing/skins.test.mjs` 失败 |

### 5. Good / Base / Bad Cases

- Good：新组件的颜色引用语义变量，想让皮肤单独改它时加组件变量并写进清单，同时有消费点。
- Base：界面微调只动数值时，先看能否改变量的缺省值。
- Bad：为了「更像设计稿」在某个选择器里写 `font-size: 12.5px` 或 `#fafafa`；给菜单单独加 `padding`、`border` 盖掉统一规则；用 `.danger-item` 之类的新类名。

### 6. Tests Required

- `testing/ui-tokens.test.mjs`：清单一致、每个变量有消费点、无写死值、标记存在。
- `testing/brand.test.mjs`：两端品牌一致、界面脚本不写死产品名、托盘两项用产品名。
- 视觉回归：`testing/verify-ui-screens-windows.mjs <EXE> <新证据目录> <Playwright>` 在改动前后的两个候选包上各跑一次（改动前的版本从标签用 `git worktree` 打包；正式发行包不能被 Playwright 启动），逐张比较差异占比并人工查看较大的几张。

## Scenario: 主题服务套用皮肤并同步窗口

### 1. Scope / Trigger

- 触发：改动 `ui/theme-preload.js`、`ui/skin-link.js`、外观页、`window-theme` IPC（`main.mjs`、`window-state.mjs`、`preload.cjs`）、`--layout-sidebar-side` 的样式块，或任何需要跟着换色、换位置的原生视图（终端、代码查看器、右栏浏览器）。
- 为什么要 code-spec：皮肤从首帧前就生效，跨页面、Main 与原生视图；层叠顺序与回落规则一旦走样，用户改的颜色会丢、窗口会闪底色或停在已停用的皮肤上。决定见任务 `design.md` 第 3.2 节与第 8 节「1b」。

### 2. Signatures

```js
flowerTheme.register({ id, name?, tokens?: { light?, dark? }, css?: "样式表地址", icons?: { 图标名: "<svg…>" }, window?: { material?: "mica"|"acrylic" } }) // → 注销函数
flowerTheme.use(id); flowerTheme.skin; flowerTheme.skins
flowerTheme.saved / apply(平铺外观) / save(平铺外观) / reset() / defaults   // 平铺：{ mode, accent, success, danger, title, prompt }
window.addEventListener("flower-theme", …)  // 每次重绘与皮肤样式表加载完后
flower.setWindowTheme({ mode, scheme, skin, background: "#rrggbb", symbol: "#rrggbb", material: "none"|"mica"|"acrylic" })
```

### 3. Contracts

- 层叠：样式表默认值 < 皮肤变量（行内写在 `<html>`）< 用户在外观页改过的强调色、成功色、危险色。皮肤只认公开清单里的变量；强调色、成功色、危险色总由主题服务写在行内，皮肤样式表里改它们无效，要改须放进 `tokens`。
- 外观记录 `flower.desktop.appearance.v2` 存 `overrides`；与当前皮肤种子色相同的颜色不算改动，已存的改动原样保留；旧的 v1 只读不删。
- 首帧：`localStorage["flower.desktop.skin.v1"]` 存当前皮肤快照，`theme-preload.js` 在样式表之前套用变量，`skin-link.js` 紧跟最后一个内置样式表挂皮肤样式表（`blocking="render"`）。外部插件加载完（含失败与安全启动）后由 `ui/kernel/external.js` 调 `settle()` 核对快照：没登记就回落 Flower 并清快照（允许一次重绘）；安全启动时首帧不套带 `external` 标记的快照、也不清它（见 [用户插件](./user-plugins.md)）；皮肤样式表加载失败、注销当前皮肤同样回落。
- 企业版启动：页面里写死的是开源版首页，扩展加载完才换成企业的。`theme-preload.js` 见到 `policy.brand` 就写 `data-starting`，`gate.css` 据此只显示底色；随包扩展加载完、关卡也开放后由 `external.js` 的 `reveal()` 一次露出来，脚本出错时 10 秒后照样露出。用透明不用隐藏，否则输入框拿不到焦点。等待说明过 0.8 秒才显示。
- 窗口：页面把解析后的 `--canvas`、`--ink` 与材质按颜色组合去重后发给 Main；Main 改标题栏按钮颜色与窗口底色，并按深浅分组记进 `local-workbench/window-theme.json`，下次创建窗口按记下的模式与当时的系统深浅取一组。先换材质再设底色。
- 原生视图不读 `<html>` 属性变化，只听 `flower-theme`：终端与代码查看器重取 `--code-*`，右栏浏览器重算边界（侧栏换边时尺寸不变、只换位置）。
- 侧栏换边只认 `--layout-sidebar-side: right`，样式写在 `@container style(--layout-sidebar-side: right)` 里、放在被覆盖规则所在文件的末尾；脚本里与面板位置有关的计算按元素自身的边缘算，不假定侧栏在左或面板贴窗口右缘。
- 图标只换精灵里已有的 `<symbol>`；SVG 须声明命名空间与 `viewBox`，只收纯图形元素，拒绝事件属性、`style` 属性与外链。模型厂商图标不在其中。
- 皮肤样式表只按 `data-region`、`data-part`、`data-role`、`data-id` 与元素名选元素，深浅差异用 `:root[data-scheme="dark"]`；要盖过内置规则靠加长公开标记的选择器，不用内部类名。皮肤自己写数值不受「不写死」规则约束。
- 外观页「皮肤」列出 `flowerTheme.skins`，点选即 `use`。`use` 会同步重绘并派发 `flower-theme`，所以单选框只在皮肤清单变化时重建，当前皮肤变化只改勾选（键盘在组内切换不丢焦点）；外观页开着时当前皮肤变化（含样式表加载失败、停用插件回落），三种颜色的草稿换成新皮肤下的取值并清掉换肤提示，离开时不会把旧皮肤的颜色补存成改动；页面关着时只改勾选，不拿可能过期的草稿去预览（否则会把别处改过的深浅改回去）。「恢复默认」只清颜色改动，不换皮肤。
- 内置示例皮肤在 `ui/plugins/skins/`（可停用）：清朗、暖纸、紧凑，用作接口的回归样本；界面上不出现第三方名称与标志。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 皮肤 id 不合规或重复、`use` 未登记的 id | 抛错，当前皮肤不变 |
| 皮肤变量不在公开清单 | 忽略并在控制台告警 |
| 图标校验不通过 | 只跳过该图标并告警 |
| 快照损坏、快照里的皮肤没登记、样式表加载失败、注销当前皮肤 | 回落 Flower、清快照、恢复图标 |
| `setWindowTheme` 字段不合规 | Main 抛「无效的窗口外观」 |
| 系统不支持材质（Windows 11 22H2 以前或非 Windows） | 忽略材质，窗口底色保持实色 |

### 5. Tests Required

- `testing/theme.test.mjs`：迁移、层叠、种子色与改动保留、对比度参照、快照首帧与回落、窗口外观去重、图标校验与恢复。
- `testing/window-state.test.mjs`、`testing/window-theme-desktop.test.mjs`：窗口外观校验、分组记录与下次创建窗口取值。
- `testing/verify-ui-theme-windows.mjs`：测试皮肤经初始化脚本登记，实机验变量与样式表、首帧、窗口底色、图标、侧栏在右时的右栏停靠、拖宽、放大、浏览器视图位置、设置页与窄窗、两款深色皮肤互切、回落。Flower 外观不变由 `verify-ui-screens-windows.mjs` 前后对照。
- `testing/skins.test.mjs`：示例皮肤的变量与样式表只用公开接口、无第三方名称，外观页皮肤选项的切换、注销与回落。
- `testing/verify-ui-skins-windows.mjs`：外观页选皮肤、三款皮肤在真实页面上的排布与配色（含源码查看器跟随代码区深浅）、两款深色互切、首帧、停用插件与重启回落。改了公开变量或标记时，用 `verify-ui-screens-windows.mjs <EXE> <目录> <Playwright> <皮肤 id>` 把三款整套截图看一遍。
