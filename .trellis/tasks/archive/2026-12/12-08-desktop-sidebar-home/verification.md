# Desktop 视觉升级第 2 批验收（侧栏、工作区分组与首页）

## 候选包

- `b2-candidate-5`（Check-All 修复后）：同一打包命令，ASAR SHA-256 `ec560cd478c6689afcf87af7e8c274d856283d08efdf7ccf6e9762dbfc92abb7`。只在 `b2-candidate-4` 基础上修了两处：
  - CHK-001：折叠组的读屏名称补上会话数（`ui/agent.js` 的 `showGroup`）；
  - CHK-002：`workspaceLocation` 注释示例。

  在本包上重跑 `verify-sidebar-home-windows.mjs`，通过（`h5-home`），新增断言：「合同」折叠后组头 `aria-label` 为「合同，<路径>，待批准，2 个会话」。其余回归证据来自 `b2-candidate-4`：两包之间只差上述读屏名称追加与一行注释，经核对没有脚本精确比对组头 `aria-label`。
- `b2-candidate-4`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/b2-candidate-4 --version 0.1.12`，ASAR SHA-256 `906741c3966ea0880429ea1cb9ba28aff928d2bffd3aa15e4cd2248a057bebab`。版本号 0.1.12 仅用于本地验收。
  - `b2-candidate-1`：新脚本发现折叠组点击后焦点留在组头，`:focus-within` 让「+」「⋯」一直遮住会话数，改为只在悬停或键盘聚焦（`:focus-visible`）时让位。
  - `b2-candidate-2`：截图发现工作区菜单路径截掉的是末尾（同名「资料」分不清）、菜单向左伸进侧栏，改为省略开头、与标签左对齐。
  - `b2-candidate-3`：回归中 `verify-sidebar-sessions-windows.mjs` 右键会话没出菜单，原因是搜索框聚焦时展开的筛选行在按下指针时收起，列表上移，Windows 在抬起时才判定右键与单击的落点。改为侧栏内点击先保留筛选行，点到侧栏以外或键盘离开时再收起。
- 运行方式：私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py`；Playwright 取自 `D:\FlowerDesktop-UX-tier1\automation`；脚本副本在 `D:\FlowerSidebar-QA\testing`。

## 验收标准逐条对应

证据目录前缀为 `D:\FlowerSidebar-QA\`。本节的 Windows 证据均来自新脚本 `verify-sidebar-home-windows.mjs` 在 `b2-candidate-4` 上的运行（`r2-home`），下表只写各标准对应的检查内容。

| 验收标准 | Windows 证据 |
| --- | --- |
| 侧栏顺序，无「选择工作区」「工具」「Flower 首页」 | 已删元素计数为 0。新建会话、搜索框、自动化、技能与扩展、会话 \| 工作区、设置的纵坐标递增（截图 `侧栏会话-浅色.png`） |
| 顶栏「工作区 / 标题」，`#title` 只有会话名 | `#title-workspace` 为「订单分析」，`#title` 的 `innerText` 为「整理第三季度报表」（截图 `顶栏工作区名.png`）；`verify-title-windows.mjs` 原断言未改，仍通过 |
| 搜索常驻：Ctrl+K、筛选、Esc 与清除、点会话区不清空 | 以下几项依次通过（截图 `搜索筛选.png`）：<br>• Ctrl+K 后焦点在 `#session-search`，筛选行展开；<br>• 「待批准」只列「编辑文件 notes」，标签 `aria-pressed=true`；<br>• 工作区选「订单分析」后显示「没有匹配的会话」，再点「全部」只列该工作区两条；<br>• 点输入框后筛选行与清除按钮仍在；<br>• Esc 恢复完整 7 条，再点输入框筛选行收起 |
| 行首状态位与标题对齐 | 运行中为 `data-indicator=running`；待批准点为 `rgb(156, 90, 7)`（`--warn`），行尾保留「待批准」；空闲行状态位 `visibility: hidden`，标题横坐标与有状态的行一致；长任务结束后为 `done` |
| 工作区分组 | 以下几项依次通过（截图 `工作区分组-浅色.png`、`工作区分组-深色.png`）：<br>• 「订单分析」无路径，两个「资料」分别为「…\项目甲」「…\项目乙」；<br>• 组内无竖线（`0px`），组名与首行标题横坐标差 ≤ 1；<br>• 「市场调研」归档唯一会话后显示「暂无会话 · 新建会话」，点击进入该目录草稿；<br>• 悬停「订单分析」组头出现「在「订单分析」新建会话」并可新建；<br>• 「合同」折叠后显示「待批准」与「2」；<br>• 重启后仍是工作区视图、「合同」仍折叠 |
| 设置行与窄侧栏 | 设置行无边框、6px 圆角、36px 高、齿轮隐藏、版本号 `0.1.12`；窄侧栏显示自动化、技能与扩展与设置图标，新建会话隐藏（截图 `窄侧栏.png`） |
| 首页工作区标签与切换带文字 | 首启标签为「选择工作区」（`data-empty`）。草稿里经「选择其他文件夹…」从「订单分析」换到「合同」后，输入框仍为「合同条款比对」，标签为「合同」，侧栏仍只有 1 条会话（截图 `工作区菜单.png`） |
| 未选工作区时发送一次即发出 | 首启没有工作区时：<br>• 按发送直接打开目录对话框，取消后文字保留、0 条会话；<br>• 选定后只按一次即发出，共 1 条会话、对话框 2 次。<br>已有工作区时，在不带工作区的首页按发送：<br>• 展开菜单并注明「选好工作区后接着发送这条消息」（截图 `发送时选工作区.png`）；<br>• Esc 关闭不发送；<br>• 选「订单分析」后直接发出，只多 1 条会话，不打开对话框 |
| 建议卡片 | 4 张，前两张同一行、第三张在下一行，各有说明；点击只填入、0 条会话（截图 `首页-未选工作区.png`）；`verify-windows.mjs` 在 660 宽窗口下无横向滚动 |
| 字标 | 字体为 `"HarmonyOS Sans SC"`（已加载），`transform: none`；`verify-windows.mjs` 中外观预览字标文字不变 |
| 深浅主题 | 截图 `侧栏会话-深色.png`、`工作区分组-深色.png`、`首页-深色.png`、`首页-浅色.png` |

## Linux

- `cd apps/desktop && npm test`：258 项，256 通过，2 项 Windows 专用跳过。新增 `session-list.test.mjs`「工作区组头只给同名工作区补区分路径」：
  - 唯一名返回空串；
  - 同名时逐级补到「…\项目甲\阶段」；
  - POSIX 路径为「…/a」「…/srv」。
- `npx biome check apps/desktop`：无问题。
- 根 `npm run build`、`npm run typecheck`：通过。

## Windows 回归（`b2-candidate-4`）

| 脚本 | 结果 |
| --- | --- |
| `verify-sidebar-home-windows.mjs`（新） | 通过（`r2-home`） |
| `verify-windows.mjs` | 通过（`r2-main`）。按新行为改写：<br>• 「选定目录后接着发送并进入模型设置」；<br>• 后退导航不再依赖「Flower 首页」，改为在草稿间前进后退，并用新建会话检查截断；<br>• 后退跳过打开过的外观设置页；<br>• `#desktop-version` 只写版本号。<br>本段以前停在已知漂移行（旧 522 行），这次整段执行通过 |
| `verify-sidebar-sessions-windows.mjs` | 通过（`r2-sessions`）。改为分段按钮切换视图、搜索框常驻、「已归档」用筛选标签 |
| `verify-sidebar-windows.mjs` | 通过（`r3-sidebar-long-evidence-directory-for-shared-prefix-check`）。改为分段按钮；重启后断言 A 组保持折叠，组头 `data-current=true`。该脚本要求证据目录足够长（共同前缀超过 140 个字符），沿用原前提 |
| `verify-ux-tier1-windows.mjs`、`verify-ux-tier2-windows.mjs`、`verify-title-windows.mjs` | 通过（`r2-tier1`、`r2-tier2`、`r2-title`）。去掉「选目录后再按一次发送」 |
| `verify-first-session-windows.mjs` | 通过（`r2-first`）。选定目录后关掉自动进入的模型设置，再添加附件 |
| `verify-offline-windows.mjs` | 通过（`r2-offline`）。版本号断言更新；默认强调色断言更新为第 1 批的 `#c8304f`（第 1 批遗留的过期断言） |
| `verify-management-windows.mjs` | 通过（`r4-management`，WSL 仓库为 `\\wsl.localhost\ubuntu\tmp\sh-build\wsl-repo`）。选目录改走 `chooseWorkspace()` |
| `verify-workbench-automation-windows.mjs`、`verify-management-pages-windows.mjs`、`verify-local-skills-windows.mjs`、`verify-native-panels-windows.mjs`、`verify-workbench-visual-windows.mjs` | 通过（`r6-automation`、`r6-pages`、`r6-skills`、`r6-panels`、`r6-visual`；`b2-candidate-3` 上同样通过）。工具改为平铺，去掉「工具」折叠步骤 |
| `verify-wsl-workspace-windows.mjs` | 失败于 `:35`（选目录后状态里没有草稿）。**既有漂移**：用 `git show HEAD:` 的旧脚本在第 1 批 `candidate-5` 上跑同样失败（`r5-wsl-base`） |

只改了就绪等待选择器、未单独运行的脚本：
- `verify-attachments-windows.mjs`、`verify-subagents-windows.mjs`；
- `verify-panel-layout-windows.mjs`、`verify-workspace-panel-windows.mjs`、`verify-workbench-git-windows.mjs`。

这些脚本的就绪等待由 `#workspace:not(:disabled)` 改为 `#new-session:not(:disabled)`：工作区标签只在首页显示，重启回到已有会话时不可见。

## 已知限制

- 在首页或未发送的草稿里切换工作区只带走输入框文字，附件留在原草稿；菜单在草稿带附件时提示「附件不会带到新工作区」（Brief 已列明）。
- 访问记录会记下打开过的设置页，后退时可能先回到设置页（原有行为，本批未改）。
