---
applies_to: [apps/desktop/workbench/ui/kernel/layout.js, apps/desktop/workbench/ui/skeleton.css]
---
# 插件的整体骨架与标题栏编排

## Scenario: 插件用网格模板重排侧栏、主区、右栏与自己的区域，重排标题栏里的内容

### 1. Scope / Trigger

- 触发：改动以下任一处。
  - 内核与样式：`ui/kernel/layout.js` 的 `arrange`/`titlebar`/`skeleton()`、`ui/skeleton.css`；
  - 内置网格：`style.css`、`ui/workspace-panel.css`、`ui/management.css` 里 `#workbench` 及各状态的网格规则；
  - 右栏逻辑：`ui/workspace-panel.js` 的 `panelSide()`、`maximumWidth()`、`overlay()`、拖动停靠；
  - 标题栏：`index.html` 的 `.chrome-content`/`.chrome-title`。
- 为什么要 code-spec：
  - 右栏里有终端与代码编辑器的 iframe，大零件一移动 DOM 就重新加载，所以骨架只能改模板与 `grid-area`。
  - 右栏开合、窄窗抽屉、放大、扩窗冻结、设置页与原生浏览器视图都依赖骨架的实际几何。
- 设计见任务 `12-23-desktop-ui-open-2` 的 `design.md` 3.3。

### 2. Signatures

```js
ctx.layout.arrange({ areas: string[], columns: string, rows: string, regions?: { [name]: (el) → { dispose? } | void } }) → 注销函数
ctx.layout.titlebar({ render(parts) → Element }) → 注销函数   // parts：title（.chrome-title）、update、actions
// 内核：flowerLayout.skeleton() → { side: "left" | "right", sidebar: boolean } | undefined；事件 flower-layout
// #workbench[data-skeleton=<插件 id>][data-skeleton-sidebar="none"?]，变量 --skeleton-areas/columns/rows（行内）
// 轨道：--track-sidebar、--track-main、--track-panel（ui/skeleton.css 按状态写）；插件区域 .skeleton-region[data-region="plugin"][data-area]
```

### 3. Contracts

- 内置网格不动：
  - 没有骨架时 `ui/skeleton.css` 一条都不生效。
  - 有骨架时规则挂在 `#workbench[data-skeleton]` 下，选择器带 ID，压过内置各状态（右栏开合、停靠、窄窗、冻结、设置页、侧栏换边容器查询）的数字行列号规则。
  - 新增内置的网格状态时，要同时考虑骨架下的写法。
- 模板：
  - `areas` 是标题栏以下的各行；内核在最前面补「整行 titlebar」与「整行 .（上边区域让出的高度 `--edge-top`）」两行，`grid-template-rows` 同样补 `--titlebar-height` 与 `--edge-top`。
  - 校验在登记时同步完成，失败按插件加载失败回滚：
    - 1–8 行，每行格数相同，最多 8 格；
    - 区域名只能是 sidebar、main、panel 与 regions 里声明的，每个区域是矩形；
    - main 与 panel 必有、且在同一行；
    - regions 里的名字都要放进 areas，不能与内置同名；
    - columns 与 rows 不超过 500 字，并通过 `CSS.supports`；
    - columns 按顶层空白拆成轨道（去掉线名），不许 `repeat()`，轨道数等于每行格数；
    - main、panel 各独占一列，这一列的轨道正好是 `var(--track-main)`、`var(--track-panel)`，且这两个变量不出现在别的列。
  - 为什么要按列核对而不只数变量：轨道写在别的列上时，右栏收起（`--track-panel` 为 0）会把主区压成 0 宽，或右栏的宽度给了侧栏。
- 轨道变量（`ui/skeleton.css`）：
  - `--track-main` 为 `minmax(310px, 1fr)`，冻结时为 `var(--chat-frozen)`。
  - `--track-panel` 平时为 0；右栏打开、不窄、不在设置页、不在扩窗冻结时为 `minmax(0, var(--panel-column))`；冻结时为 `minmax(0, 1fr)`。打开规则要排除 `data-window-fit`：它的选择器比冻结规则多一个属性，不排除会盖掉冻结。
  - 网格先保证主区 310，剩余空间再给右栏（最多到 `--panel-column`），所以右栏上限不用另行测量；`--panel-column` 的上限只留 `min(62vw, 920px)`。
- 摆放：
  - 侧栏、标题栏、主区、设置页、右栏的 `grid-area` 都用区域名，主区、右栏与设置页的 `margin-block-start` 清零（由第二行让出）；设置页落在 main。
  - 插件区域先在未挂载的容器里渲染（须同步），骨架生效时才挂到 `#workbench` 末尾，`grid-area` 写在行内；注销时先撤下再调插件的 `dispose`。
- 窄窗：骨架下除「窗口宽 − 左右区域 ≤ 980」外，右栏打开时还看「再减去主区、右栏以外各列的实际宽度（读算好的 `gridTemplateColumns`）是否不足 310 + 320」，不足也改抽屉；否则插件多加的列会把右栏挤到比最小宽度还窄，调宽手柄的最小值大于最大值。`data-sidebar` 变化与换皮肤（`flower-theme`，侧栏宽随皮肤变）同样重新判定：换肤多在设置页里，回来时骨架没变，`applySkeleton()` 不会重算。
- 停靠与右栏：
  - `workspace-panel.js` 的 `panelSide()`：有骨架时取模板里同一行 panel 与 main 的先后，否则取用户偏好。拖宽、键盘调宽、无障碍名称与 `data-panel-side` 都读它。
  - 骨架下停靠按钮隐藏、拖动停靠不生效，用户偏好不改；宽度偏好照旧共用一份。
  - `maximumWidth()` 在骨架下按几何算：右栏宽 + 主区宽 − 310，再与 62% 窗宽、920 取最小；只在并排时调用。
  - 放大盖住标题栏与上边区域以下、四边区域以内的整块；`overlay()` 在被盖住时把侧栏与插件区域设为 inert。窄窗抽屉从 `data-panel-side` 一侧滑出。
- 设置页：
  - 骨架没放侧栏时，内核观察 `data-management`，设置页期间去掉 `data-skeleton` 回到内置网格；否则设置栏目导航与返回按钮都在隐藏的侧栏里，用户回不去。
  - 放了侧栏的骨架在设置页照常。
- 生效与事件：后登记的生效，注销后露出前一个。每次变化写属性与变量后发 `flower-layout`：
  - 右栏重新判定停靠方向，并按当前是否被盖住同步侧栏与插件区域的 inert（换骨架会重新挂区域，不能按插件 ID 判断跳过）；只有窄窗真的变了才把焦点移进右栏；
  - `native-panels.js` 按视口的新位置重报原生浏览器视图（只平移、尺寸不变时 ResizeObserver 不触发，靠这个事件）。
- 标题栏：
  - 骨架下 `.chrome-content` 宽为 `env(titlebar-area-width) − 左边区域`，上边区域横跨整个宽度。
  - 编排规则同输入框编排：先放回内置顺序（`.chrome-title`、更新提示、导出与分享），从最后登记的往前试；没放的进 `.chrome-stash`；插件版式外壳 `.chrome-layout` 不参与排版。
  - 外壳里的可交互元素 `app-region: no-drag`。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 模板不合规（见 3）、区域渲染抛错或返回 Promise | 登记抛错，按插件加载失败回滚，生效的骨架不变 |
| 区域的 `dispose` 抛错 | 骨架照样撤下，告警 |
| 标题栏编排 `render` 抛错、没返回元素或是 async | 撤掉它放的零件，露出前一个或内置；新登记时按插件加载失败处理 |
| 没放侧栏的骨架进设置页 | 暂时回到内置网格，离开设置页再套用 |
| 插件停用、升级、卸载 | 去掉 `data-skeleton` 与变量，插件区域撤下，右栏回到用户的停靠偏好 |

### 5. Tests

- 单测：`ui-plugins.test.mjs` 的「骨架与标题栏编排」。
  - 骨架：区域变量与两行补位、停靠方向；区域先渲染后挂载、随骨架挂上与撤下；没放侧栏的骨架在设置页让位；其余列变宽（换肤）后改抽屉、变回再并排；各类模板错误（含轨道与列对不上、列数不符、`repeat()`、主区跨两列）。
  - 标题栏：零件进插件版式与隐藏容器，出错收回，注销放回内置顺序。
- Windows：`verify-plugin-skeleton-windows.mjs`，覆盖：
  - 布局：标题栏占满顶边、上边区域与插件导航的位置、侧栏在右；
  - 标题栏里插件按钮 no-drag 且可点；
  - 右栏：在左并排、停靠按钮隐藏、键盘 `Home` 调到最小后拖宽、停在几何上限（主区留 310）、放大位置与 inert、左侧抽屉与遮罩；
  - 设置页在主区；浏览器视图重合，开着时换成右栏尺寸不变只平移的骨架再撤回都重报（只有 `flower-layout` 这条路径），停用后随右栏换边重报；
  - 停用复原；浅色、深色截图。
- 内置布局不变：`verify-panel-layout-windows.mjs`、`verify-plugin-layout-windows.mjs`、ui-screens、ui-skins。
