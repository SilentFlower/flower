# 输入框工具栏布局

> 从 [联网](./web-access.md) 拆出：工具栏随宽度逐级收起，发送按钮始终在工具栏内。

## Scenario: 主输入框工具栏在窄窗、右栏并排时不重叠

### 1. Scope / Trigger

- 触发：改动 `#composer > .composer-toolbar` 的样式、工具栏里增减按钮，或 `renderer.js` 的 `fitComposerToolbar()`。
- 按工具栏自身宽度逐级收起，窄窗下「联网」与发送按钮不重叠（2026-12-16 用户选定）。

### 2. Contracts

- `#composer > .composer-toolbar` 为 `container: composer-tools / inline-size; display: flex; flex-wrap: wrap`；`.composer-start` 为 `flex: none`；`.composer-end` 为 `flex: 1 1 0; min-width: var(--composer-end-min, min-content)`，靠右。
- 分级只按 `@container composer-tools` 查询，不按 `.conversation-body` 或视口：工具栏 < 680 时「计划」「目标」「联网」文字按 `.sr-only` 写法隐藏、只留图标，按钮名称不变；首页（`#composer:has(#workspace:not([hidden]))`）< 520、会话页 < 480 时 `#workspace-label` 与 `#write-mode-name` 为 `display: none`，只留图标与箭头，名称由 `aria-label` 给出、悬停有 `title`。
- `renderer.js` 的 `fitComposerToolbar()` 在工具栏上写两个变量：`--composer-end-min` 为右侧可见子项宽度与 `column-gap` 之和，减去 `#model` 当前宽度，加上 `min(#model.scrollWidth, 3em)`；`--composer-start-rest` 为左侧可见子项宽度与间距之和减去 `#workspace` 宽度，再加工具栏的 `column-gap`。`ResizeObserver` 观察 `.composer-start`、右侧各子项与 `#model`，回调用 `requestAnimationFrame` 合并到下一帧（免得在尺寸回调里改布局触发循环提示）。两个值只取决于内容，与各自分到的宽度无关，所以不会来回切换。
- 工作区标签限宽 `min(220px, 25cqi, calc(100cqi - var(--composer-end-min, 0px) - var(--composer-start-rest, 0px)))`：最多占四分之一给模型名留位置，也不超过剩下的宽度，工作区名再长首页第一级也不换行。
- 结果：右侧放不下最小宽度时整组换到下一行靠右；发送按钮始终在工具栏内，同一行时左右不重叠；`#model` 仍为 `nowrap` 加省略号，至少留 3 个字左右（全名更短时按全名）。
- 错误做法：按 `.conversation-body` 宽度推算工具栏状态（首页内边距随视口变化，右栏并排时偏差大）；给右侧写死像素最小宽度（真实应用里上下文百分比、服务商图标与档位文字让右侧更宽，模型名被挤到只剩一两个字母）；用 `min-content` 兜底（Chromium 把 `nowrap` 的整段模型名算进最小内容宽度，右侧过早换行）。正确做法是上面的容器分级加按内容实测的 `--composer-end-min`。
- `container-type: inline-size` 在 Chromium 143 下不产生层叠上下文：工具栏内的上下文详情浮层（`z-index: 20`）仍盖住回到底部按钮，不要为此给工具栏加 `z-index`；锚点弹层（权限、联网、模型、添加）在容器内定位不变。
- 群聊输入框（同样匹配 `.composer-toolbar:has(> .composer-start)`）保持 grid `auto minmax(0, 1fr)`；侧边追问的工具栏没有左右分区，保持 `minmax(0, 1fr) auto`。
