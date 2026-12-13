# 父任务收尾验收：墨刻旧样式收口

## 候选包

- `vu-candidate-1`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/vu-candidate-1 --version 0.1.12`
  - ASAR SHA-256 `16f0095ae1f6fd8ff0d1e3ead0eb106c95179f45580f6bb576af950b73a36602`，180,672,596 字节，比 `b4-candidate-4` 多 131 字节；
  - 版本号 0.1.12 仅用于本地验收；
  - 相对 `b4-candidate-4` 只有本次 11 个 CSS 文件的改动。
- 运行方式：
  - 私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py`；
  - Playwright 取自 `D:\FlowerDesktop-UX-tier1\automation`；
  - 脚本副本在 `D:\FlowerSidebar-QA\testing`，与仓库一致；
  - 批处理 `D:\FlowerSidebar-QA\vu-regress.cmd`，证据前缀 `vu1-*`。
- **测试环境变化**：今天私有桌面的显示缩放是 150%。
  - 不带 `--force-device-scale-factor=1` 的脚本，截图是 1923×1203；上一批同一脚本是 1282×801（`b4x1-local-skills`、`b4f1-model-suite`）。
  - 这会让依赖原生窗口尺寸的断言失败，见下节。

## 改动核对

- 按 `design.md` 改了 35 处，覆盖全部 38 项，其余 3 项是保持不变的图标字形：
  - 圆角 20 处；
  - 字号 8 处；
  - 阴影 6 处，其中 `.panel-pdf-page canvas` 的两层阴影改为一层细线；
  - 11 个弹出操作菜单共用的 `.tier3-menu` 改用浮层阴影 1 处。
- 残留扫描：`style.css` 与 `ui/*.css` 去掉 `tokens.css`、`code-highlight.css` 后，扫描阶梯外字号、圆角和写死阴影，结果剩 22 处。
  - 19 处由第 2～4 批写入：`85ef479f` 2 处，`b9a574aa` 17 处，都是样式稿数值；
  - 另外 3 处是保持不变的图标字形：`components.css:884` 10px、`subagents.css:154` 9px、`theme.css:48` 23px；
  - 改版前遗留的写死阴影已全部清掉。
- 测试中唯一的圆角断言是 `verify-windows.mjs:261`。它核对的是首页输入卡 `--composer-radius`，本次没有改动。

## Linux

- `npm test -w @flower-ai/flower-desktop`：276 项，274 通过，2 项 Windows 专用跳过。
- 根目录 `npm run build && npm run typecheck` 通过。
- `npx biome check apps/desktop`：222 个文件无问题。
- `git diff --check` 通过。

## Windows 回归（`vu-candidate-1`）

| 脚本 | 结果 | 证据目录 |
| --- | --- | --- |
| `verify-settings-pages-windows.mjs` | 通过 | `vu1-settings-pages` |
| `verify-management-pages-windows.mjs` | 通过 | `vu1-management-pages` |
| `verify-mcp-permissions-windows.mjs` | 通过 | `vu1-mcp-permissions` |
| `verify-model-suite-windows.mjs` | 通过 | `vu1-model-suite` |
| `verify-local-skills-windows.mjs` | 通过 | `vu1-local-skills` |
| `verify-workbench-automation-windows.mjs` | 通过 | `vu1-workbench-automation` |
| `verify-markdown-windows.mjs` | 通过 | `vu1-markdown` |
| `verify-regenerate-shortcuts-windows.mjs` | 通过 | `vu1-regenerate-shortcuts` |
| `verify-subagents-windows.mjs` | 通过 | `vu1-subagents` |
| `verify-workbench-visual-windows.mjs` | 通过 | `vu1-workbench-visual` |
| `verify-ink-session-windows.mjs` | 通过 | `vu1-ink-session` |
| `verify-workspace-panel-windows.mjs` | 通过 | `vu1-workspace-panel` |
| `verify-windows.mjs` | 通过 | `vu1-main` |
| `verify-ux-tier3-windows.mjs` | 停在第 379 行「非 Git 工作区撤销」，是已记录的既有漂移（`12-09-desktop-settings-pages/verification.md`）。之前的菜单、多选、结构化提问、回到此处等步骤都通过 | `vu1-ux-tier3` |
| `verify-model-presets-windows.mjs` | 失败于 `:53`：首次启动后等 `innerWidth === 1282 && innerHeight === 801` 超时。150% 缩放下 801 不是整数物理像素，窗口内高度到不了 801。改动前的 `b4-candidate-4` 上同样失败（`vu1base-model-presets`），属于环境问题 | `vu1-model-presets` |
| `verify-panel-layout-windows.mjs` | 失败于 `:196`：打开右栏后原生窗口宽度的增量与面板宽度不符。150% 缩放下屏幕放不下向右扩出的窗口。改动前的 `b4-candidate-4` 上同样失败（`vu1base-panel-layout`），属于环境问题 | `vu1-panel-layout` |

两个环境失败脚本覆盖的改动处，补充核对如下：

- 模型档位按钮：由 `verify-model-suite-windows.mjs` 覆盖，已通过。
- 窄窗口抽屉：由 `verify-workspace-panel-windows.mjs` 的「窄窗预览」截图覆盖。
- 拖放区与拖动卡：用临时截图脚本补拍，见下节。

## 截图核对

下表按 `design.md` 的顺序逐处列出核对用的截图，都没有发现错位、遮挡或换行变化。「—」表示该主题没有截图。

只核对一种主题的，都是不随主题变化的取值：

- 深色主题（`ui/theme.css:1` 的 `:root[data-scheme="dark"]`）只重定义颜色与 `--shadow-float`，不重定义 `--radius*`、`--text-*`，所以圆角、字号在两种主题下相同；
- 去掉阴影的几处同样与主题无关；
- 改用 `--shadow-float` 的（深色下阴影更重），两种主题都核对了。

| # | 改动处 | 浅色 | 深色 |
| --- | --- | --- | --- |
| 1 | `.effort-rail` 999px（胶囊形，外观不变） | `vu1-model-suite/推理强度.png` | — |
| 2 | `#effort-range` 999px（胶囊形，外观不变） | 同上 | — |
| 3 | `.file-chip` 6px | 同上（附件芯片） | — |
| 4 | `.button.chip-remove` 4px | 同上 | — |
| 5 | `.document-icon` 6px | `vu2-shots/会话菜单-light.png` | `vu1-main/交付物.png` |
| 6 | `.tier3-menu` 8px | `vu2-shots/服务商菜单-light.png`、`会话菜单-light.png` | `vu2-shots/模型菜单-dark.png`、`会话菜单-dark.png` |
| 7 | `.tier3-select-message` 6px | — | `vu1-ux-tier3/单条消息勾选-660深色.png` |
| 8 | `.conversation-selection` 8px | — | 同上 |
| 9 | `.management-surface` 8px | `vu1-settings-pages/06-模型与服务商.png`、`vu2-shots/推理档位按钮-light.png` | `vu2-shots/推理档位按钮-dark.png` |
| 10 | `.management-empty-mark`、`.package-mark` 8px | `vu1-management-pages/目录-未选工作区.png`、`vu2-shots/MCP工作区块-light.png` | `vu1-settings-pages/09b-MCP-列表.png` |
| 11 | `.automation-examples .directory-row` 8px | `vu1-management-pages/自动化-起点-1282.png` | — |
| 12 | `.management-badge` 6px | `vu1-local-skills/已安装周报技能.png` | `vu1-settings-pages/12-格式与示例.png`（对话框后面的列表） |
| 13 | `#extension-result-panel` 8px | `vu1-management-pages/扩展-单主动作.png` | — |
| 14 | `.model-policy` 8px | `vu2-shots/推理档位按钮-light.png` | `vu1-main/模型设置.png`、`vu2-shots/推理档位按钮-dark.png` |
| 15 | `.button.model-level` 6px | `vu2-shots/推理档位按钮-light.png` | `vu2-shots/推理档位按钮-dark.png` |
| 16 | `.theme-preview-states li` 999px（胶囊形，外观不变） | — | `vu1-settings-pages/07-外观-深色.png` |
| 17 | `.tool-settings-block` 8px | `vu2-shots/MCP工作区块-light.png` | `vu1-mcp-permissions/mcp-660-深色.png` |
| 18 | `.composer-skill` 6px | `vu2-shots/输入区技能标-light.png` | `vu2-shots/输入区技能标-dark.png` |
| 19 | `.panel-drop-zone` 8px | `vu1-shots/拖放区与拖动卡-light.png` | `vu1-shots/拖放区与拖动卡-dark.png` |
| 20 | `.panel-drag-ghost` 8px | 同上 | 同上 |
| 21 | 确认框标题 16px（实测 `16px`） | `vu1-shots/确认框-light.png` | `vu1-shots/确认框-dark.png` |
| 22 | `.ask-user-question legend` 14px | — | `vu1-ux-tier3/结构化提问-660深色.png` |
| 23 | `.tier3-heading h2` 16px | `vu1-regenerate-shortcuts/快捷键帮助.png` | `vu1-settings-pages/12-格式与示例.png`、`vu1-ux-tier3/回退预览-660深色.png` |
| 24 | `.settings-editor > h3` 14px | — | `vu1-main/模型设置.png`（「服务连接」「模型配置」） |
| 25 | `.management-empty h3` 14px | `vu1-management-pages/目录-未选工作区.png` | — |
| 26 | `.subagent-view-title` 14px | `vu1-subagents/05-右栏子代理记录.png` | — |
| 27 | 右栏 Markdown 预览 h1 20px | `vu1-workspace-panel/报告预览.png` | `vu1-workspace-panel/窄窗预览.png` |
| 28 | 右栏 Markdown 预览 h2 16px | 同上 | 同上 |
| 29 | `#effort-avatar` 去掉阴影 | `vu1-model-suite/推理强度.png` | — |
| 30 | `.model-policy` 选中项改用 `--shadow`（无阴影） | `vu2-shots/推理档位按钮-light.png` | `vu1-main/模型设置.png` |
| 31 | PDF 页面只留 1px 细线 | `vu1-workspace-panel/PDF放大阅读.png` | — |
| 32 | 窄窗口右栏抽屉改用 `--shadow-float` | `vu3-shots/窄窗抽屉-light.png` | `vu3-shots/窄窗抽屉-dark.png`、`vu1-workspace-panel/窄窗预览.png` |
| 33 | 窄窗口左侧抽屉改用 `--shadow-float` | — | — |
| 34 | `.panel-drop-zone span` 去掉阴影 | `vu1-shots/拖放区与拖动卡-light.png` | `vu1-shots/拖放区与拖动卡-dark.png` |
| 35 | `.tier3-menu` 改用 `--shadow-float` | 同第 6 行 | 同第 6 行 |

- 实测计算样式：
  - 会话「⋯」菜单：圆角 `8px`，阴影 `rgba(0, 0, 0, 0.12) 0px 12px 32px 0px`；
  - 输入区技能标：圆角 `6px`；
  - 窄窗口右栏抽屉：浅色阴影 `rgba(0, 0, 0, 0.12) 0px 12px 32px 0px`，深色阴影 `rgba(0, 0, 0, 0.45) 0px 12px 32px 0px`。
- 第 33 行没有截图：这条规则只在面板停靠左侧且窗口不超过 980px 时生效，与第 32 行同为 `var(--shadow-float)`。
- 补拍用的临时脚本都在 `D:\FlowerSidebar-QA\testing-vu\`，不进仓库，也不是回归脚本。它们都带 `--force-device-scale-factor=1` 启动 `vu-candidate-1`，页面无报错。
  - `vu-shots.mjs` → `vu1-shots`：按 `ui/workspace-panel.js` 的 `startDrag` 结构挂上拖放区与拖动卡，再打开确认框。
  - `vu-shots2.mjs` → `vu2-shots`：资料目录是 `vu1-settings-pages`、`vu1-ux-tier3` 的副本，不改动原证据。
    - 真实点击打开服务商「⋯」、模型「⋯」、会话「⋯」菜单；
    - 在模型编辑中选「手动」，显示档位按钮；
    - 输入区技能标与 MCP 工作区块按 `renderer.js`、`ui/tool-settings.js` 的结构填入示例内容（夹具）。夹具里「信任并启用」按钮没有按「已信任」隐藏，与圆角核对无关。
    - 首次运行时会话行选择器写错，停在会话部分，设置部分的 8 张截图已生成；修正后只重跑会话部分（`vu2shotsb.log`）。
  - `vu-shots3.mjs` → `vu3-shots`：900×760 窗口打开右栏，截窄窗抽屉。
- 同目录的 `verify-panel-layout-windows.mjs` 临时副本把断言改为「记录后继续」，想借它拍拖动截图。结果在前面的窗口扩展步骤就超时，没有用上（`vu1soft-panel-layout`）。

## 已知限制

- 150% 缩放导致的两个脚本失败已经在改动前的候选包上复现。要在 100% 缩放下重跑这两个脚本，需要先把私有桌面的显示缩放调回 100%。
- macOS 未实机验证；本次改动只涉及 CSS 取值，不涉及平台分支。
