# Desktop 视觉升级第 1 批验收

## 候选包

- `candidate-5`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/candidate-5 --version 0.1.11`，ASAR SHA-256 `9b99112561361cb3c83e78f65579b779581309399d827a8f0aed8fb3202e0ca2`。版本号 0.1.11 仅用于本地验收。
  - `candidate-2` 用的是带连字的 JetBrains Mono，`=>` 显示成箭头，因此换成无连字版重打 `candidate-3`。
  - `candidate-3` 的外观设置里 7 个预设色排成两行，修色板列数后重打 `candidate-4`（ASAR `4d3a4864…`）。
  - Check-All 的 CHK-001～003（档位芯片展开态、工作区规则说明、规则页验证）修复后重打 `candidate-5`。
- 运行方式：经私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py`；Playwright 取自 `D:\FlowerDesktop-UX-tier1\automation`；脚本副本在 `D:\FlowerSidebar-QA\testing`。
- 用户人工复验使用 `candidate-3`，资料为真实资料的副本 `D:\FlowerSidebar-QA\manual-profile`。

## 验收标准逐条对应

| 验收标准 | Linux 证据 | Windows 证据 |
| --- | --- | --- |
| AC1 墨刻配色、无大阴影、代码用 JetBrains Mono、默认强调色花红 | `theme.test.mjs` 通过（预设与默认值） | `verify-ink-session-windows.mjs`：未改外观时保存的强调色为 `#c8304f`；`verify-windows.mjs` 新配色断言通过：画布 `rgb(243, 243, 241)`、侧栏 `rgb(235, 235, 232)`、卡片 `rgb(251, 251, 250)`、标题栏按钮 `#ececee`、7 个预设一行 |
| AC2 代码块两种主题都是墨色，「文本」与语言名，复制显示「已复制」且内容为原文；导出不变 | `markdown.test.mjs`：无语言块与缩进代码块显示「文本」，复制按钮带图标 | `verify-ink-session-windows.mjs`：两个块底色均为 `rgb(28, 30, 35)`，标题「文本」「js」，字体以 `"JetBrains Mono"` 开头并已加载，剪贴板为目录树原文（截图 `代码块-浅色.png`、`代码块-深色.png`）；`verify-markdown-windows.mjs` 通过，导出 HTML 仍含原高亮配色，复制为图片不带标题栏 |
| AC3 复合命令「本会话内」后同一命令不再询问；「始终」规则进规则页可删；工作区外同一路径不再询问；拒绝规则优先 | `permissions.test.mjs`：全文多一个字不匹配、拒绝前缀与凭据优先、全文规则不作拒绝用、固定位置只放行同一路径、凭据位置不能借固定位置放行；`permission-rules.test.mjs`：新形状保存、读回、去重、删除，拒绝与相对路径被拒；`edit-command-desktop.test.mjs`：复合命令 `remember=command` 且无前缀、本会话内第二次不询问、规则页为空；工作区外写入「始终」后规则为 `{path}`，同一路径不询问、另一路径询问 | `verify-ink-session-windows.mjs`：复合命令选「本会话内」后再次运行无审批卡（截图 `审批卡-复合命令.png`）；多行命令选「始终」后再次运行无审批卡，「设置 → 权限规则」显示「允许 · 完整命令 · Write-Output "甲" …」，悬停文字为全文，按「删除规则：完整命令 …」删除后再次运行出现审批卡（`ink-5`，截图 `权限规则-完整命令.png`） |
| AC4 审批卡：档位、明细、三种范围、前缀选项、规则说明、主按钮文字 | — | 副标题「当前权限「自动编辑」下，命令需要你确认」；复合命令无前缀；选「本会话内」后主按钮「本会话允许」、规则说明「本会话内，这条命令一字不差时自动允许」；简单命令前缀芯片为「node」「node --version」，说明随所选前缀变化（截图 `审批卡-前缀.png`）；工作区内编辑：「本会话内」说明为「本会话内，工作区内的文件改动自动允许；关闭会话后失效。」，「始终」为「此工作区内，文件改动自动允许；保存到「设置 → 权限规则」，可随时删除。」（`ink-5`） |
| AC5 运行中切换；完全访问需确认并放行等待中的命令；只读拒绝；自动编辑下命令继续等待 | `edit-command-desktop.test.mjs`：命令等待中切到自动编辑仍等待，再切完全访问后运行成功；切只读后回复含「只读」；工作区内写入等待中切自动编辑即写入；`subagents.test.mjs`：子代理运行中可改权限 | 菜单写「等你批准的 1 个请求会按新权限重新判断」，菜单打开时档位芯片边框与主按钮同为强调色（`ink-5`）；选完全访问后出现确认区（截图 `权限菜单-确认完全访问.png`），确认后命令运行、提示「已切换到「完全访问」，从下一个操作起生效。」、档位芯片 `data-mode=full`；切只读后回复含「只读」；`verify-write-permission-windows.mjs` 运行中同档切换后审批保留 |
| AC6 卡片内确认写明数量；工作区无新增 `.flower-撤销-*`；打开与复制恢复位置 | `file-tools.test.mjs`：恢复目录在 `<资料目录>/撤销恢复/<YYYYMMDD-HHmmss>-<8 位>`，两个文件同目录、内容正确，工作区无 `.flower-撤销-*`；`turn-changes.test.mjs`：Main 不再弹系统对话框，分析产物组的恢复目录仍在工作区内且不能经 `turnRecovery` 打开；`edit-command-desktop.test.mjs`：`turnRecovery` 打开与复制记录中的目录，工作区路径与未知操作被拒 | 确认文字「撤销本轮的文件变更？将删除 1 个新建的文件，还原 1 个修改过的文件；……」（截图 `撤销-卡片内确认.png`）；恢复目录 `…\profile\local-workbench\撤销恢复\20261208-…`，工作区无新建文件与 `.flower-撤销-*`；「打开恢复位置」调用 `shell.openPath` 为该目录，「复制路径」写入剪贴板；全程无系统对话框（截图 `撤销-恢复位置.png`）；`verify-edit-command-windows.mjs` 中的 WSL 工作区编辑撤销通过 |
| AC7 「已归档（N）」入口与返回；归档提示「撤销」 | — | 归档提示「撤销」后会话恢复未归档；再次归档后底部显示「已归档（1）」，进入后顶部「已归档的会话 · 返回」，行上标「已归档」（截图 `已归档视图.png`），返回后入口恢复；`verify-sidebar-sessions-windows.mjs` 通过 |
| AC8 输入法吞掉按下时 Ctrl+, 仍打开设置，正常按键只打开一次 | `shortcuts.test.mjs`：只有抬起时补发；按下加抬起只触发一次；先松开 Ctrl 不补发；组字不补发；失焦清空记录；macOS 只认 Cmd | `verify-ink-session-windows.mjs`：只派发 `keyup`（Ctrl+,）即打开设置；`verify-regenerate-shortcuts-windows.mjs` 中真实 `Control+,` 仍打开设置。真实搜狗输入法下由用户在 `candidate-3` 上复验 |
| AC9 Linux 与 Windows 回归 | 根 `npm run build && npm run typecheck` 通过；`npx biome check apps/desktop` 无问题；Desktop `npm test` 257 项（255 通过、2 项 Windows 专用跳过） | 见下节 |

## Windows 回归

| 脚本 | 结果 |
| --- | --- |
| `verify-ink-session-windows.mjs`（新） | 通过（`candidate-2` 的 `ink-2`，`candidate-3` 的 `r3`，`candidate-5` 的 `ink-5` 含规则页、规则说明与档位芯片步骤）。`ink-1` 停在脚本自身：实际 `--accent` 会按对比度微调为 `#be2e4b`，改为核对保存的默认值 |
| `verify-write-permission-windows.mjs` | 通过（`candidate-4` 的 `r5`）。修好了以前的既有漂移：`:141` 权限档数改为 4；`:272` 已删除的 `#write-workspace` 改为核对 `#write-approval-live`。按新行为把「运行中切换被拒」改为「同档切换后审批保留」，并按会话标题定位行（列表按最近活动排序后位置会对调）。`setMode` 切到完全访问时点菜单内确认 |
| `verify-edit-command-windows.mjs` | 通过（`r3`）。撤销改为点卡片内「撤销变更」，完全访问点菜单内确认 |
| `verify-mcp-permissions-windows.mjs` | 通过（`r3`） |
| `verify-general-agent-windows.mjs` | 通过（`r3`），撤销与完全访问同上调整 |
| `verify-markdown-windows.mjs` | 通过（`r5`）。断言改为：无语言块标题「文本」；切换主题后高亮颜色不变（代码块始终取深色配色 `rgb(255, 123, 114)`） |
| `verify-sidebar-sessions-windows.mjs` | 通过（`candidate-3` 的 `r4`），归档提示文案改为「已归档「…」。」 |
| `verify-regenerate-shortcuts-windows.mjs` | 通过（`r3`） |
| `verify-ux-tier1-windows.mjs` | 通过（`r3`） |
| `verify-ux-tier2-windows.mjs` | 通过（`r3`） |
| `verify-windows.mjs` | 停在 `:522` 顶栏「后退」，与 `12-07-desktop-reliability-diagnostics/verification.md:41` 记录的既有漂移相同。它之前的新配色、标题栏按钮色、7 个预设一行等断言均已通过（`r5`） |

## 已知限制与观察

- macOS 未实机验证；改动不涉及平台分支。
- 搜狗输入法实际吞掉 Ctrl+, 按下的情形，自动化只能派发 `keyup` 模拟，真实输入法下需用户复验。
- 分析产物文件夹（「生成文件」类请求）的整组撤销，恢复目录仍在工作区内的 `.flower-撤销-*`（Out of Scope）。
- 未精修的界面（设置与管理页、右栏、首页）已随新 token 换色。看过 `r5-main` 的 `主题设置-浅色.png`、`深色工作台.png`，没看到错位或不可读；左下角设置卡片等仍是旧形状，精修留给父任务第 2～4 批。
