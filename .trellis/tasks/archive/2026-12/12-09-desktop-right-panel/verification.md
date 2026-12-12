# Desktop 视觉升级第 3 批验收（右栏）

## 候选包

- `b3-candidate-6`（Check-All 修复后）：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/b3-candidate-6 --version 0.1.12`，ASAR SHA-256 `7fd724e18c7dbf63f1c5302bcb3daaef70eac62a7813c31ac7c6e99062f89e2d`。版本号 0.1.12 仅用于本地验收。相对 `b3-candidate-5` 只改了「默认程序」的拦截名单与 macOS 应用目录的拦截，另补了脚本断言；新脚本与 `verify-subagents-windows.mjs` 在它上面重跑（`q3-panel`、`q3-subagents`）。
- `b3-candidate-5`：ASAR SHA-256 `348f365c189338604ec122056d420ff47b76983df7477cda97936c33f40b649a`，下表其余回归在它上面运行。
- 体积：ASAR 由 164,987,389 增至 180,581,657 字节（+15.6 MB），安装目录 +15.6 MB。增量来自 `monaco-editor` 的 `min/vs`；语言包只留 zh-cn，`dompurify`、`@vscode/diff` 已内含于压缩构建，不进安装包（`scripts/monaco-runtime.mjs`）。
- 过程中的候选包：
  - `b3-candidate-2`：新脚本发现文件行的选择器与「加入对话」按钮共用 `data-path`，脚本与代码中的选择器限定到 `.panel-file-row`。
  - `b3-candidate-3`：截图发现三处：
    - 终端底部黑条；
    - 差异标题的「工作区更改」被文件名挤到右端；
    - 浏览器错误说明过窄。

    回归发现两处：
    - 文件与 Git 工具条固定在顶部后与调宽手柄同为 `z-index: 1`，面板左缘上段按不住手柄（`verify-workspace-panel-windows.mjs:234`）；
    - 自动化运行行改用提示词作主文字后，按计划名查找的两个脚本失败，改为自动化运行以计划名为主文字。
  - `b3-candidate-4`：只含调宽手柄与终端主题监听（补 `data-scheme`）两处修复，未单独验收。
  - `b3-candidate-5`：Check-All 发现 4 项验收标准缺少脚本断言、「默认程序」漏拦 `.py` 等类型，修复后打 `b3-candidate-6`。
- 运行方式：私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py`；Playwright 取自 `D:\FlowerDesktop-UX-tier1\automation`；脚本副本在 `D:\FlowerSidebar-QA\testing`；Git 夹具用 `C:\Program Files\Git\cmd\git.exe`。
- 回归基线：改动前在 `b2-candidate-10` 上跑 5 个右栏脚本全部通过（`D:\FlowerSidebar-QA\b3base-*`）。

## 终端底部黑条

原因是 `@xterm/xterm/css/xterm.css` 把 `.xterm .xterm-viewport` 涂成 `#000`：画布按整行排版，容器高度除不尽行高时，最后一行下面露出视口的黑色。`ui/native-terminal.css` 把视口设为透明，透出随主题设置的墨色底；新脚本断言视口背景为 `rgba(0, 0, 0, 0)`。

## 验收标准逐条对应

证据目录前缀为 `D:\FlowerSidebar-QA\`。除特别注明外，以下证据均来自新脚本 `verify-right-panel-windows.mjs` 在 `b3-candidate-6` 上的运行（`q3-panel`，12 步全部通过）。

| 验收标准 | Windows 证据 |
| --- | --- |
| 页签常驻、窄面板只留图标、子代理记录时「任务」选中 | 没有 `#panel-more-tools` 等旧元素；五个页签可见，选中项字重 600 并带短线；调到 320px 后页签文字隐藏、图标显示且各有 `aria-label`（截图 `窄面板页签.png`）。子代理记录时 `#panel-tasks` 为按下、`#panel-files` 仍可见：`verify-subagents-windows.mjs` 打开「生成核对报告」的记录后断言（`q3-subagents`，截图 `05-右栏子代理记录.png`） |
| 工具条、方角按钮 | 刷新按钮圆角 6px；任务页无 `.background-heading`；终端无「终端已打开」 |
| 文件树 | 以下几项依次通过（截图 `文件树.png`、`文件-深色.png`）：<br>• 展开「数据 › 原始」「周报」后预览 `项目周报.md` 再返回，展开状态、滚动位置不变，焦点回到原行；<br>• ← 折叠、→ 展开、→ 进入子项、← 回到上级；<br>• 「全部折叠」后没有展开项；<br>• 表格与源码图标同色（单色）；<br>• Markdown 预览外框宽度为 0。<br>切到逐级浏览后重启：视图按钮仍为「改为树形浏览」，「数据」行为「进入目录：数据」且不可原地展开（截图 `重启后逐级浏览.png`）。逐级浏览的目录分页、返回与预览：`verify-workspace-panel-windows.mjs` 先切换再走原流程，通过（`q2-files`） |
| Monaco | 以下几项依次通过（截图 `Monaco查找.png`）：<br>• `report.js` 的语言为 `javascript`，有行号，编辑器底色 `rgb(28, 30, 35)`（`--code-bg`）；深色主题下 `甲/深色.js` 的底色为 `rgb(14, 15, 17)`（截图 `Monaco-深色.png`）；<br>• Ctrl+F 的查找框占位为「查找」；<br>• 换行开关使 `wordWrap` 为 `on`；<br>• 约 153 KiB 的 `长文件.js` 显示到结尾；<br>• 1.1 MiB 的 `超大.js` 提示「仅预览文件开头的 1 MiB。」并给出「用编辑器打开」；<br>• 全程主文档 `securitypolicyviolation` 为空。<br>`verify-workspace-panel-windows.mjs` 另核对 `样式.css`、`示例.html` 的语言与内容 |
| 打开方式 | 以下几项依次通过：<br>• 用伪造的 `LOCALAPPDATA` 检测到 VS Code，菜单为「VS Code / 默认程序 / 在资源管理器中显示 / 复制路径」；<br>• 选 VS Code 后以 `--goto <路径>:<行>` 启动，环境变量不含 `ELECTRON_*`，主按钮随之显示「VS Code」；<br>• 目录列表处打开的是工作区文件夹；<br>• `启动.ps1` 的「默认程序」停用；<br>• 「在资源管理器中显示」调用 `shell.showItemInFolder`；<br>• 文件行右键菜单为「用 VS Code 打开 / 用默认程序打开（停用）/ — / 在资源管理器中显示 / 复制路径」。<br>拒绝越界路径、未知编辑器、可执行文件与 macOS 应用目录的默认程序：见 Linux 单测 |
| Git 列表与提交 | 以下几项依次通过（截图 `Git列表.png`、`Git-深色.png`）：<br>• 分支旁「领先 1 · 落后 1」，提示写明 `origin/main`；<br>• `交付/第二轮/客户反馈/汇总表.csv` 的目录与文件名分开显示；<br>• 状态为「修改」「新增」「删除」，没有无名的「?」行；<br>• 暂存按钮平时透明、悬停出现；<br>• 页顶写说明后 Ctrl+Enter 提交，确认框首行为「仓库：项目资料」，提交后按钮停用。<br>`verify-workbench-git-windows.mjs` 另核对：工作区外暂存被拒、取消确认不提交、确认后提交内容，以及 660px 窄窗（`q1-git`） |
| Monaco 差异 | 截图 `Git差异.png`：合并显示，「工作区更改」紧跟文件名；放大面板后切换左右对照，原文一侧宽度大于 100px（截图 `Git差异-左右对照.png`）。`verify-management-windows.mjs` 核对工作区、暂存区、未跟踪三种差异两侧全文（`q1-management`）；`verify-panel-layout-windows.mjs` 核对停靠前后同一内嵌页、改后文本不变（`q1-layout`） |
| 子模块与独立仓库 | 以下几项依次通过：<br>• 「子模块与其他仓库」列出 `libs/core`（子模块、有新提交）与 `tools/scripts`（独立仓库、1 项变更）；<br>• 切到 `tools/scripts` 暂存并提交，确认框写「仓库：tools/scripts」，只在该仓库产生提交；<br>• 仓库菜单列 3 项，可回到工作区仓库；<br>• 非仓库工作区「多个仓库」自动选第一个仓库，菜单为「甲」「分组/乙」 |
| 终端 | 以下几项依次通过（截图 `终端.png`）：<br>• 每 0.7 秒输出一行的命令，切到文件页 2.5 秒再回来，仍在运行且 1–6 行连续；<br>• 收起再打开右栏后内容仍在；<br>• 换会话后是新终端；<br>• 背景 `rgb(28, 30, 35)`，字体 JetBrains Mono 已加载；<br>• 有中断、结束按钮，视口透明。<br>`verify-native-panels-windows.mjs` 另核对：Ctrl+C 中断后继续执行；收起右栏后终端仍在；点「结束」后清理 iframe、出现「重新打开」（`q1-panels`）。<br>`verify-regenerate-shortcuts-windows.mjs` 核对：焦点在终端时 Ctrl+B、Ctrl+K 不生效（`q2-regenerate`） |
| 浏览器 | 没有 `#native-browser-go`；空白页说明「输入网址后按回车打开」；`file://` 地址时网页区域居中显示「无法打开这个地址」（截图 `浏览器错误.png`）；打开挂起的本机网页时进度线 `data-loading="true"` 且已画出，网页返回后收起。`verify-native-panels-windows.mjs` 回车打开、前进后退刷新、分区隔离不变（`q1-panels`）；`verify-management-pages-windows.mjs` 管理页切换时原生视图收放（`q2-pages`） |
| 任务 | 以下几项依次通过（截图 `任务.png`、`任务-深色.png`）：<br>• 「进行中」组在前；<br>• 运行中行状态位为 `running`，主文字为提问；<br>• 悬停出现取消按钮；<br>• 结束后归入「已结束」。<br>`verify-edit-command-windows.mjs`、`verify-general-agent-windows.mjs` 核对后台命令行：「命令 · node server.mjs …」、运行中状态位、按「停止命令」后为「已停止」（`q2-edit`、`q2-agent`）。<br>`verify-subagents-windows.mjs` 核对后台子代理行与记录（`q2-subagents`）。<br>`verify-workbench-automation-windows.mjs`、`verify-management-pages-windows.mjs` 按计划名打开自动化运行（`q2-automation`、`q2-pages`） |
| 侧边追问 | 页头只有「⋯」，菜单为「重新开始」「关闭并删除」；`verify-ux-tier2-windows.mjs` 经菜单关闭并确认（`q1-tier2`） |
| 深浅主题与窄窗 | 深色截图：`文件-深色.png`、`Monaco-深色.png`、`Git-深色.png`、`任务-深色.png`、`窄窗-深色.png`。660 宽窗口 `scrollWidth === innerWidth` |

## Linux

- `cd apps/desktop && npm test`：266 项，264 通过，2 项 Windows 专用跳过。新增与改动的单测：
  - `testing/workspace-git-repos.test.mjs`：
    - 子模块（含 `moved`）与独立仓库的清单；文件列表不含以 `/` 结尾的项；
    - 子仓库内暂存、差异、提交只改该仓库；
    - 仓库参数越界、链接、非仓库根、非字符串被拒；
    - 非仓库工作区有界查找（跳过隐藏目录与 `node_modules`，超过 3 层不找）；
    - 领先落后解析；差异超过 1 MiB 与二进制。
  - `testing/open-with.test.mjs`：
    - Windows 固定位置与 JetBrains 版本目录（较新优先）、macOS 应用目录；
    - `--goto` 与 `--line` 参数，目录不带行号；
    - 「默认程序」停用的扩展名，含 `.py` `.pyw` `.pyz`、`.msc` `.inf` `.appref-ms` 等；目录只拦 `.app` `.pkg` `.mpkg`，`three.js` 文件夹照常打开；
    - 启动时去掉 `ELECTRON_*` 等变量、不经 shell、独立进程。
  - `testing/workspace-panel.test.mjs`：
    - `gitDifference` 改为断言两侧全文；
    - 真实 preload 下 `openWith` 拒绝非当前会话、越界路径、未知编辑器，以及 `启动.ps1`、`build.py`、`计算器.app` 目录的默认程序；
    - `copyWorkspacePath(".")` 复制工作区路径。
- `npx biome check apps/desktop`：退出码 0。
- 根 `npm run build`、`npm run typecheck`：通过。
- 打包裁剪：对 `node_modules/monaco-editor/min` 运行 `pruneMonaco`，语言包只剩 `zh-cn.js`、`zh-cn.d.ts`，worker 文件逐个核对存在。

## Windows 回归

| 脚本 | 结果 |
| --- | --- |
| `verify-right-panel-windows.mjs`（新） | 通过（`b3-candidate-6` 上为 `q3-panel`，含补上的重启后逐级浏览、深色 Monaco 底色、进度线断言；`b3-candidate-5`、`b3-candidate-3` 上为 `q2-panel`、`q1-panel`，同样通过） |
| `verify-workspace-panel-windows.mjs` | 通过（`q2-files`）。先切到逐级浏览再走原流程；Markdown 不再截断；源码改为读 Monaco 模型。`b3-candidate-3` 上失败于调宽手柄被工具条遮住，已修 |
| `verify-workbench-git-windows.mjs` | 通过（`q1-git`）。提交改走页顶提交框，确认框增加仓库行 |
| `verify-panel-layout-windows.mjs` | 通过（`q1-layout`）。差异改为核对内嵌页与 Monaco 模型；工具胶囊改为页签按下状态 |
| `verify-subagents-windows.mjs` | 通过（`b3-candidate-6` 上为 `q3-subagents`，`b3-candidate-5` 上为 `q2-subagents`）。后台子代理行的运行中改为状态位；打开记录后「任务」为选中 |
| `verify-native-panels-windows.mjs` | 通过（`q1-panels`）。收起右栏后终端保留，「结束」才清理 |
| `verify-management-windows.mjs` | 通过（`q1-management`）。差异改为核对 Monaco 两侧全文；未跟踪状态为「新增」 |
| `verify-ux-tier1-windows.mjs` | 通过（`q1-tier1`）。文件图标改为断言单色 |
| `verify-ux-tier2-windows.mjs` | 通过（`q1-tier2`）。侧边追问经「⋯」关闭 |
| `verify-edit-command-windows.mjs`、`verify-general-agent-windows.mjs` | 通过（`q2-edit`、`q2-agent`）。任务页签直达；停止按钮按名称「停止命令…」查找 |
| `verify-regenerate-shortcuts-windows.mjs` | 通过（`q2-regenerate`）。`:379` 原断言「搜索框隐藏」是第 2 批搜索框常驻后过期的断言（第 2 批未运行该脚本），改为断言焦点不在搜索框、筛选行未展开 |
| `verify-management-pages-windows.mjs`、`verify-workbench-automation-windows.mjs` | 通过（`q2-pages`、`q2-automation`）。自动化运行行以计划名为主文字 |
| `verify-workbench-visual-windows.mjs` | 通过（`q1-visual`）。改为核对常驻页签 |
| `verify-sidebar-home-windows.mjs`、`verify-sidebar-sessions-windows.mjs`、`verify-windows.mjs` | 通过（`q1-home`、`q1-sessions`、`q1-main`） |
| `verify-attachments-windows.mjs` | 未运行：需要预先准备含报价 PDF、预算工作簿与说明文档的目录，本机没有该夹具（第 2 批同样未运行）。本批只影响其中的「返回」按钮，树形与逐级浏览下返回行为一致 |

`q1-*` 为 `b3-candidate-3` 上的运行，`q2-*` 为 `b3-candidate-5` 上的重跑。两包之间只差以下改动，`q1` 通过的脚本不依赖这些改动：
- 调宽手柄层级；
- 终端主题监听；
- 自动化运行行的主文字；
- `verify-regenerate-shortcuts` 的断言。

## 已知限制

- 打开方式的 Windows 验收用伪造的安装目录与 `spawn` 替身，没有真正启动编辑器；真实 VS Code、IDEA 能否打开，留给用户在候选包上复验。
- 焦点在 Monaco 查看页或终端里时，Ctrl+J 等全局快捷键交给它们处理，需要先点回主界面（与原终端一致）。
- 源码直接启动（未打包）时，内嵌页从 `../../node_modules` 找不到 Monaco，会退回纯文本预览；正式包不受影响（同终端的 xterm）。
- Monaco 使用官方已标为弃用的 AMD 构建，版本固定 0.58.0；将来移除时需改用 ESM 构建并引入打包步骤。
