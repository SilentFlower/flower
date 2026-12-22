# 界面变量、区域标记、公共样式与主题服务

## Scenario: 皮肤与插件经公开变量和标记定制界面

### 1. Scope / Trigger

- 触发：改动 `ui/tokens.css`、`ui/theme.css` 的变量，`ui/kernel/tokens.js`、`ui/kernel/markers.js` 的清单，任何样式表里的字号、圆角、颜色、动效时长、按钮高度，菜单容器或条目样式，危险操作按钮，或给界面新增区域、部件。
- 为什么要 code-spec：这两份清单是插件与皮肤的公开接口（插件设计 D9，UI 调整第 1a 步），改名或删除会让已有皮肤失效；样式里重新写死数值会让皮肤改不动。决定见 `.trellis/tasks/12-21-desktop-ui-pass/design.md` 第 3.1–3.4 节与第 8 节。

### 2. Signatures

```js
window.flowerTokens   // { "--变量名": "层级 · 用途" }，皮肤只能覆盖这里列出的变量
window.flowerMarkers  // { regions: [...], parts: [...] }，插件样式表经 [data-region]、[data-part] 定位
flowerUI.button(text, click, "quiet danger") // variant 里的 danger 不作类名，写成 data-tone="danger"
```

### 3. Contracts

- 变量分刻度（字号 `--text-2xs…2xl`、圆角 `--radius-s/m/l/xl/full`、控件高度 `--control-s/m/l` 即 24/28/32、`--field-height`、动效 `--motion-*`）、语义（颜色、字体、阴影）、布局（`--layout-sidebar-min/max`、`--layout-thread-width`）与组件（侧栏、标题栏、会话行、输入框、用户消息、按钮、菜单）四类；组件变量缺省引用语义层。深色只在 `ui/theme.css` 覆盖清单内的语义变量。`--titlebar-height`、`--brand-end` 是内部变量，不进清单。
- 样式表不写死颜色、18px 以下字号、4/6/8/12px 与药丸圆角：一律用变量（推理花瓣装饰、PDF 白纸、`code-highlight.css` 与两个独立内嵌页除外）。间距不变量化，疏密靠组件变量（会话行、菜单条目、控件高度）。
- 按钮类控件高度只用三档 `--control-*`；整行、头像、输入框与工具条不套这三档。
- 危险操作只认 `data-tone="danger"`：实心确认按钮是 `.primary[data-tone="danger"]`，其余按钮与菜单项只改文字色。不再新增 `danger-*` 类名。
- 弹出菜单容器一律带 `data-region="menu"`，外框与条目尺寸只由 `components.css` 的统一规则和 `--menu-*` 决定；各菜单只写自己的定位、宽度与条目内部排布。多行条目（如 Git 仓库）可保留更高的最小高度并注明。新菜单若写在 `index.html` 之外（如 `flowerSelect`），生成时设 `dataset.region = "menu"`。
- 标记打在语义对应的元素上：消息带 `data-role="user|assistant"`，输入框按钮与右栏页签带 `data-id`。消息操作按钮直接在消息头里，不另加容器（右对齐依赖兄弟选择器）。
- 品牌：产品名与短名只写在 `ui/kernel/brand.js`（`window.flowerBrand`）与 Main 的 `brand.mjs`，两端一致。系统层面（窗口标题、托盘两项、系统通知、诊断信息、导出与分享图的抬头、版本行）用产品名，界面里的称呼与署名用短名，首页字标是短名的大写图形、读屏读短名。可执行文件名、更新渠道、MCP 客户端名、运行时服务名、Git 记录这些外部认的标识不随品牌变；界面说明里顺带提到短名的句子不改成模板。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 清单里有变量但 `tokens.css` 没定义，或定义了却不在清单与内部名单 | `testing/ui-tokens.test.mjs` 失败 |
| 公开变量没有任何 `var()` 消费点 | 同上（不留空接口） |
| 样式表写死颜色、小字号或常用圆角 | 同上，列出文件、选择器与声明 |
| 静态区域或部件标记从 `index.html` 消失，或生成代码不再打动态标记 | 同上 |
| 动态标记打错节点 | `verify-ui-screens-windows.mjs` 在真实页面上核对会话行、消息、消息头、正文、步骤与思考 |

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
- 首帧：`localStorage["flower.desktop.skin.v1"]` 存当前皮肤快照，`theme-preload.js` 在样式表之前套用变量，`skin-link.js` 紧跟最后一个内置样式表挂皮肤样式表（`blocking="render"`）。皮肤登记完毕后核对快照：没登记就回落 Flower 并清快照（允许一次重绘）；皮肤样式表加载失败、注销当前皮肤同样回落。
- 窗口：页面把解析后的 `--canvas`、`--ink` 与材质按颜色组合去重后发给 Main；Main 改标题栏按钮颜色与窗口底色，并按深浅分组记进 `local-workbench/window-theme.json`，下次创建窗口按记下的模式与当时的系统深浅取一组。先换材质再设底色。
- 原生视图不读 `<html>` 属性变化，只听 `flower-theme`：终端与代码查看器重取 `--code-*`，右栏浏览器重算边界（侧栏换边时尺寸不变、只换位置）。
- 侧栏换边只认 `--layout-sidebar-side: right`，样式写在 `@container style(--layout-sidebar-side: right)` 里、放在被覆盖规则所在文件的末尾；脚本里与面板位置有关的计算按元素自身的边缘算，不假定侧栏在左或面板贴窗口右缘。
- 图标只换精灵里已有的 `<symbol>`；SVG 须声明命名空间与 `viewBox`，只收纯图形元素，拒绝事件属性、`style` 属性与外链。模型厂商图标不在其中。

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
