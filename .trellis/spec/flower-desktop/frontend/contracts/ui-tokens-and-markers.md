# 界面变量、区域标记与公共样式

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
- 视觉回归：`testing/verify-ui-screens-windows.mjs <EXE> <新证据目录> <Playwright>` 在改动前后的两个候选包上各跑一次（改动前的版本从标签用 `git worktree` 打包；正式发行包不能被 Playwright 启动），逐张比较差异占比并人工查看较大的几张。
