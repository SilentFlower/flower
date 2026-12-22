# 插件的界面编排：四边区域、输入框与消息版式

## Scenario: 插件定义窗口布局、主会话输入框与消息的版式，零件仍由 Flower 提供

### 1. Scope / Trigger

- 触发：改动 `ui/kernel/layout.js`、`#workbench` 网格与各状态的样式（`style.css`、`ui/workspace-panel.css`、`ui/management.css`）、右栏的窄窗判定与宽度计算（`ui/workspace-panel.js`）、内置浏览器视图位置上报（`ui/native-panels.js`）。
- 为什么要 code-spec：插件区域与内置网格、右栏抽屉与放大、窗口扩宽、原生浏览器视图同时作用于窗口几何，任一处没扣除区域就会互相压住；设计见任务 `12-22-desktop-plugin-ui-open` 的 `design.md`。

### 2. Signatures

```js
ctx.layout.addRegion({ id, edge: "left" | "right" | "top" | "bottom", size, order?, render(el) → { dispose? } | void }) → 注销函数
// 内核：flowerLayout.edges() → { left, right, top, bottom }（像素）；flowerLayout.narrow() → boolean
// 事件：window 上的 flower-layout（区域厚度或窄窗变化）；#workbench[data-narrow]；--edge-left/right/top/bottom（内部变量）
```

### 3. Contracts

- 网格不动：`#workbench` 按四边厚度留内边距（`padding: 0 右 下 左`），区域固定定位在留出的位置。左边占满窗口高度；右边从标题栏下方开始，标题栏用负外边距伸到右边区域上方（右上角是 Windows 系统按钮，标题栏要占满顶边）；上边在标题栏下方，横跨主区与右栏（侧栏在右时横跨侧栏左边），主区、右栏、设置页用上外边距让出；下边在窗口底部、左右区域之间。
- 厚度：左右每条最多 160、上下最多 120 像素，同一边多块按 `order` 并排、厚度相加。区域先在未挂载的容器里 `render`，成功才挂上并计入厚度；注销先撤下并复原厚度，插件自己的 `dispose` 抛错不影响复原。
- 固定定位的内置层都要扣除区域：放大的右栏、窄窗抽屉与遮罩（遮罩从标题栏下方整片变暗，盖住上边区域）、`--panel-column` 的上限、`maximumWidth()`、标题栏拖动区宽度。新增固定定位的工作台层同样要扣。
- 窄窗：右栏改为抽屉的判定是「窗口宽 − 左右区域厚度 ≤ 980」，由 `layout.js` 写 `#workbench[data-narrow]`（窗口 resize 与区域变化时更新），样式与 `workspace-panel.js` 都看它，不再用 `max-width: 980px` 媒体查询（媒体查询量整窗，加了左右区域会在放不下时仍按宽窗排）。
- 区域厚度或窄窗变化时发 `flower-layout`：右栏只在窄窗真的变了时重排遮罩与焦点；`native-panels.js` 重报浏览器视图位置（右边区域收起时右栏只平移、尺寸不变，ResizeObserver 不触发）。浏览器视图的属性监听另含 `data-sidebar` 与 `data-narrow`。
- 不做：隐藏内置侧栏或右栏、拆开内置区域重排、标题栏换位置、插件区域拖拽调厚度。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| `id` 不合规或重名、`edge` 不是四边之一、`size` 不是范围内整数、缺 `render` | 登记抛错，按插件加载失败回滚 |
| `render` 抛错 | 不挂载、不计厚度，按插件加载失败回滚 |
| 插件的 `dispose` 抛错 | 区域照样撤下、厚度复原，错误记告警 |
| 停用、升级、卸载插件 | 区域撤下，布局与加区域前一致 |

### 5. Tests

- 单测：`ui-plugins.test.mjs`（四边位置标记与顺序、厚度变量、扣边后的窄窗判定、先渲染后挂载、清理出错仍复原、参数与渲染出错回滚）。
- Windows：`verify-plugin-layout-windows.mjs`（四边位置、标题栏伸到右边、侧栏与主区让出、右栏拖到最宽的上限、放大、扣边后的窄窗抽屉与遮罩、侧栏在右时的上边区域、浏览器视图随区域平移、停用后复原，浅色深色截图），加 ui-screens 截图对照与长会话。
