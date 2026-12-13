# 设计：墨刻旧样式收口（父任务收尾 R1）

## 范围与依据

- 对象：`apps/desktop/workbench/` 下 `style.css` 与 `ui/*.css` 中改版前遗留的写死圆角、字号和阴影，共 37 处；另加 `.tier3-menu` 的阴影，合计 38 处。
- 「改版前遗留」的判定：按 `git blame`，该行最后一次修改早于第 1 批（`ef7edb54`，2026-12-08），出自 `914597ac`、`23d8df66`、`2801514b`、`2cfa547d`、`6d6a769d`。
- 由第 2～4 批写入的阶梯外数值是照用户选定的样式稿写的，不在本次范围。例如 `12.5px` 字号、首页建议卡的 10px/7px 圆角、迷你工作台的 11.5px/10.5px。
- token 取自 `ui/tokens.css`：
  - 字号 `--text-xs` 11、`--text-s` 12、`--text-m` 13、`--text-l` 14、`--text-xl` 16、`--text-2xl` 20；
  - 圆角 `--radius-s` 4、`--radius` 6、`--radius-l` 8；
  - 阴影 `--shadow: none`，浮层用 `--shadow-float`。
- 规范：`.trellis/spec/flower-desktop/frontend/index.md`。卡片与输入框 `--shadow: none`，只有悬浮在内容上的菜单、弹窗与提示用 `--shadow-float`。

## 对齐规则

- 字号与圆角取最近的阶梯值，与两档等距时取较小的一档。墨刻偏克制，比如 15px 取 14px，18px 取 16px，7px 取 6px。
  - 圆角超过 8px 的一律取 `--radius-l`。
  - 圆角不小于元素高度一半的，实际是胶囊形，改用代码里已有的写法 `999px`，外观不变。
- 写死阴影的处理分三种：
  - 卡片和控件去掉；
  - 悬浮在内容上的抽屉和菜单改用 `--shadow-float`；
  - 预览中的纸张只留 1px 细线。
- 图标里的字形尺寸不按文字阶梯处理，保持原值。它们是图标的一部分，改了会撑大或挤压图标：
  - 失败标记的「!」9px；
  - 文件类型标 10px；
  - 设置关闭按钮「×」23px。
- 只改这一行的值，不动同一选择器的其他属性，也不改 HTML 和 JS。

## 逐处对照

行号为 `v2`（`513fe337`）的位置，路径相对 `apps/desktop/workbench/`。

### 圆角（20 处）

| 位置 | 选择器 | 现值 → 新值 | 说明 |
| --- | --- | --- | --- |
| `style.css:284` | `.effort-rail` | 15px → 999px | 高 28px，胶囊形，外观不变 |
| `style.css:420` | `#effort-range` | 20px → 999px | 高 38px，胶囊形，外观不变 |
| `ui/components.css:269` | `.file-chip` | 7px → `var(--radius)` | 附件芯片 |
| `ui/components.css:306` | `.button.chip-remove` | 5px → `var(--radius-s)` | 芯片内 22px 的删除按钮 |
| `ui/components.css:882` | `.document-icon` | 7px → `var(--radius)` | 交付文件的类型标 |
| `ui/conversation-actions.css:26` | `.tier3-menu` | 12px → `var(--radius-l)` | 弹出操作菜单，用在 11 处（`index.html:779-781,791-794,797-798,946,951`：会话「⋯」、服务商与模型「⋯」、MCP 与技能「⋯」、右栏「打开方式」等），与 `#workspace-menu` 一致 |
| `ui/conversation-actions.css:63` | `.tier3-select-message` | 7px → `var(--radius)` | 多选模式的「选择」按钮 |
| `ui/conversation-actions.css:90` | `.conversation-selection` | 10px → `var(--radius-l)` | 多选条 |
| `ui/management.css:313` | `.management-surface` | 12px → `var(--radius-l)` | 管理页卡片 |
| `ui/management.css:411` | `.management-empty-mark, .package-mark` | 9px → `var(--radius-l)` | 34px 图标框 |
| `ui/management.css:594` | `.automation-examples .directory-row` | 12px → `var(--radius-l)` | 自动化示例卡 |
| `ui/management.css:657` | `.management-badge` | 7px → `var(--radius)` | 徽标 |
| `ui/management.css:751` | `#extension-result-panel` | 9px → `var(--radius-l)` | 扩展试运行结果 |
| `ui/model-editor.css:239` | `.model-policy` | 9px → `var(--radius-l)` | 模型档位分段容器 |
| `ui/model-editor.css:308` | `.button.model-level` | 7px → `var(--radius)` | 档位按钮 |
| `ui/theme.css:386` | `.theme-preview-states li` | 12px → 999px | 约 20px 高的状态标，胶囊形，外观不变 |
| `ui/tool-settings.css:16` | `.tool-settings-block` | 12px → `var(--radius-l)` | 工具设置块 |
| `ui/workbench-automation.css:261` | `.composer-skill` | 7px → `var(--radius)` | 输入区技能标 |
| `ui/workspace-panel.css:980` | `.panel-drop-zone` | 10px → `var(--radius-l)` | 拖放区 |
| `ui/workspace-panel.css:1010` | `.panel-drag-ghost` | 10px → `var(--radius-l)` | 拖动时的跟随卡 |

### 字号（11 处：改 8 处，保持 3 处）

| 位置 | 选择器 | 现值 → 新值 | 说明 |
| --- | --- | --- | --- |
| `style.css:2343` | `#sidebar-dialog h2, #confirm-dialog h2` | 17px → `var(--text-xl)` | 小确认框标题 |
| `ui/ask-user.css:62` | `.ask-user-question legend` | 15px → `var(--text-l)` | 与其他卡片标题同为 14px |
| `ui/components.css:884` | `.document-icon` | 10px，保持 | 图标字形 |
| `ui/conversation-actions.css:118` | `.tier3-heading h2` | 18px → `var(--text-xl)` | 快捷键、格式与示例、更新说明、版本对话框标题 |
| `ui/management.css:323` | `.settings-editor > h3` | 15px → `var(--text-l)` | 与 `.tool-settings-block h3` 一致 |
| `ui/management.css:393` | `.management-empty h3` | 15px → `var(--text-l)` | 空状态标题 |
| `ui/subagents.css:154` | `.subagent-mark` 失败「!」 | 9px，保持 | 图标字形 |
| `ui/subagents.css:355` | `.subagent-view-title` | 15px → `var(--text-l)` | 子代理详情标题 |
| `ui/theme.css:48` | `.settings-heading .settings-close` | 23px，保持 | 「×」字形 |
| `ui/workspace-panel.css:636` | `#panel-content .markdown-reply h1` | 22px → `var(--text-2xl)` | 右栏 Markdown 预览 |
| `ui/workspace-panel.css:640` | `#panel-content .markdown-reply h2` | 17px → `var(--text-xl)` | 同上 |

### 阴影（6 处，另加 1 处）

| 位置 | 选择器 | 现值 → 新值 | 说明 |
| --- | --- | --- | --- |
| `style.css:409` | `#effort-avatar` | 删除阴影 | 已有 2px `--surface` 描边区分底色 |
| `ui/model-editor.css:255` | `.model-policy input:checked + span` | → `var(--shadow)` | 与 `.settings-segmented` 选中项一致 |
| `ui/workspace-panel.css:381` | `.panel-pdf-page canvas` | 只留 `0 0 0 1px var(--line)` | PDF 页面只用细线 |
| `ui/workspace-panel.css:402` | 窄窗口（≤980px）右栏抽屉 | → `var(--shadow-float)` | 悬浮在会话之上 |
| `ui/workspace-panel.css:938` | 窄窗口左侧抽屉 | → `var(--shadow-float)` | 同上 |
| `ui/workspace-panel.css:997` | `.panel-drop-zone span` | 删除阴影 | 拖放区内的提示 |
| `ui/conversation-actions.css:29`（另加） | `.tier3-menu` | `var(--shadow)` → `var(--shadow-float)` | 弹出菜单统一用浮层阴影 |

## 不改的写死值

- 颜色：
  - `code-highlight.css` 的高亮配色；
  - `workspace-panel.css` 的 Git 识别色 `--tone-*`；
  - 滚动条、图片查看器与右栏遮罩的半透明底；
  - 档位滑条的花瓣装饰；
  - `code-viewer.css` 的 Monaco 回退底色。

  这些都是语义色或装饰色，深浅两种主题已分别取值。
- 1px、2px 圆角：进度条、细线指示器等，比最小档 4px 还小，是有意为之。
- 第 2～4 批写入的阶梯外数值（见「范围与依据」）。

## 风险与回退

- 纯样式改动，不涉及 DOM、事件或数据。视觉差异在 1～4px 之间。
- 最容易出问题的是 3 处标题字号：从 17、18、22px 缩到 16、16、20px，可能改变换行。截图回归时重点看快捷键对话框、确认框和右栏 Markdown 预览。
- 回退：还原本次 CSS 提交即可。
