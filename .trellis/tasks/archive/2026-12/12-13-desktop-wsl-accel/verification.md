# 验收记录：WSL 工作区提速与选择

## 候选包

- `wa-candidate-7`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/wa-candidate-7 --version 0.1.13`。
  - ASAR SHA-256 `0713896cb4472fb25296d77ff97fc46d721c45bff3ae264f6f8cfa27aabed29e`，181,103,324 字节。
  - `resources/wsl/flower-wsl-amd64` 1,851,544 字节，`flower-wsl-arm64` 1,835,160 字节。
  - 版本号 0.1.13 仅用于本地验收，含已交付的「/」菜单与钉钉推送。
- 过程候选包 `wa-candidate-1`～`6` 用于逐步实测，见下方「过程」。

- `wa-candidate-8`：Check-All FBK-001 修复后（文件树经助手列出后再核对根目录身份）的最终候选包，同样命令，输出到 `wa-candidate-8`；ASAR SHA-256 `cecf805c7d579ede5274905b39f0f5dc8b495fe7ce0d392eb892efef902b5d65`，181,103,613 字节。

## Check-All 修复重检（FBK-001）

- 修复：`workspace.mjs` 的 `helperEntries` 列出之后再 `checkRoot`，根目录在列出期间被换掉时报「工作区位置已变化，请重新选择」，与逐个访问一致。
- 单测：`wsl-parity.test.mjs` 新增「列出期间根目录被换掉」1 项（去掉这次核对时该项失败）；Desktop 全量 366 项，364 通过、2 跳过、0 失败。
- Windows `verify-wsl-accel-windows.mjs`（`wa-candidate-8`）：
  - `wa13` 全部 6 个阶段通过：「/」394 ms；会话 295、316、373 ms；文件树 81、66、59、63 ms（多一次 UNC 核对，约 +30 ms，仍在 100 ms 内）；搜索 378 ms。
  - 紧前一次 `wa12` 在阶段 1 失败：第 2 个会话 558 ms，其中 `context-usage` 333 ms（其他运行为 135～200 ms）。点开会话的路径没有改动，属 UNC 访问的偶发抖动；点开会话通常 0.26～0.37 秒，偶尔会超过 0.5 秒。

## 本地

- `npm run test -w @flower-ai/flower-desktop`：365 项，363 通过、2 跳过、0 失败。新增：
  - `skills.test.mjs` 工作区技能签名缓存 1 项；
  - `wsl-helper.test.mjs` 6 项（握手与并发、空闲退出与被结束后重启、启动失败原因与 60 秒冷却、握手超时与取消、跨发行版、`wslLocation`）；
  - `wsl-parity.test.mjs` 5 项（搜索与查找、21000 个文件的截断点、@ 补全遍历与文件树与回复路径、路径解析的结果与报错、工作区技能清单，均为逐个访问与经助手 `deepEqual`）。
- `cd apps/desktop/wsl-helper && go vet ./... && go test -race ./...`：通过（9 项）。
- `npm run build`、`npm run typecheck`：退出码 0。
- `npx biome check apps/desktop packages`：无问题。

## Windows

### 新验收 `verify-wsl-accel-windows.mjs`（`wr1-wsl-accel`，`wa-candidate-7`）

用用户资料副本（`session-load-probe\run2\profile`，复制前确认没有自动化计划与推送渠道）与 WSL 工作区 `\\wsl.localhost\ubuntu\root\project\flower`，只读、不发消息。

| 阶段 | 结果 |
| --- | --- |
| 1 耗时 | 首次「/」388 ms 列出 25 个技能；依次点开 3 个会话 269、299、319 ms（原 6～10 秒）；文件树一层 42、34、33、33 ms；右栏全文搜索 329 ms（11 个文件；原 4.8 秒以上） |
| 2 对拍夹具经助手 | `/tmp/wa-wsl-ws`：搜到 8 个文件，GBK、UTF-16 在内，隐藏、`node_modules`、忽略路径、链接与大文件已跳过；回复路径核对拒绝链接 |
| 3 诊断页 | ubuntu「已启用」，助手 0.1.13 · amd64 |
| 4 助手不可用 | 结束助手并移走程序：大仓库搜索照常返回（15.1 秒，用满上限，部分结果，与加速前相同）；对拍夹具 5 组结果与经助手逐项相同；诊断页「不可用」，写明「没有找到 WSL 助手程序…现已退回逐个读取…」 |
| 5 恢复 | 放回程序 61 秒后重新启用：首次搜索 491 ms（含启动），再次 296 ms；诊断页「已启用」 |
| 6 工作区菜单 | 新资料目录（没有工作区）弹出菜单「选择其他文件夹…」「选择 WSL 文件夹…」；WSL 项的对话框从 `\\wsl.localhost\ubuntu\root` 打开，选回后进入草稿 |

- 启动后第一次点开 WSL 会话约 0.72～0.91 秒：含 Main 与 worker 两个助手的启动和技能首次扫描，不计入 0.5 秒阈值。
- 同一脚本在 `wa-candidate-6` 上也完整通过（`wa11`）：「/」378 ms，会话 259、285、335 ms，文件树 32～39 ms，搜索 341 ms。

### 回归（`wa-candidate-7`）

| 脚本 | 结果 |
| --- | --- |
| `verify-workspace-panel-windows.mjs`、`verify-wsl-workspace-windows.mjs`、`verify-automation-plus-windows.mjs` | 通过 |
| `verify-dingtalk-notify-windows.mjs` | 通过（真实测试群又收到 2 条：测试消息与计划结果） |
| `verify-git-sync-windows.mjs`、`verify-local-skills-windows.mjs`、`verify-markdown-windows.mjs`、`verify-native-panels-windows.mjs`、`verify-panel-layout-windows.mjs`、`verify-regenerate-shortcuts-windows.mjs`、`verify-sidebar-sessions-windows.mjs`、`verify-ux-tier3-windows.mjs`、`verify-workbench-automation-windows.mjs` | 通过（第 5 步改为 `chooseFolder` 的脚本） |
| `verify-slash-instant-windows.mjs` | 第一轮失败于阶段 4「进出技能页后没有回到读取状态」：经助手读技能只要一百多毫秒，不再出现占位行。脚本改为在主进程给 `composer-skills` 加 2 秒延迟复现慢读取后通过（`wr2`） |
| `verify-skills-plus-windows.mjs` | 第一轮误用 `dt-candidate-1` 作改动前候选包（已是新技能目录），阶段 1 迁移断言失败；改用 `ap-candidate-2` 后通过（`wr2`） |
| `verify-right-panel-windows.mjs` | 第一轮「等待超时：首条会话」：没有工作区时点发送，装了 WSL 先弹菜单。33 个脚本的发送改用 `clickSend(page)` 后通过（`wr2`） |
| `verify-sidebar-home-windows.mjs`、`verify-first-session-windows.mjs` | 通过（`wr2`，没有工作区时发送经 `clickSend`；已有工作区时的菜单断言不变） |
| `verify-diagnostics-windows.mjs` | 通过（`wr2`，诊断页新增「WSL 加速」一组后 660 像素无横向溢出等原有断言不变） |
| `verify-model-catalog-restart-windows.mjs` | 失败于 125 行：更换 Key 后读取模型列表，推理档位为 `low`，期望 `default`。用改动前的 `dt-candidate-1` 跑同一脚本同样失败（`wr2-model-catalog-pre`），与本任务无关，另行跟进 |
| `verify-attachments-windows.mjs` | 未运行：需要含 PDF、工作簿、Word 文档的测试目录，本机没有现成夹具；本任务只把其中的选工作区与发送换成 `chooseFolder` / `clickSend` |

## 过程

- 只做技能缓存（`wa-candidate-1`）：点开 WSL 会话 `context-usage` 2.6 秒 → 0.38 秒，`history` 5.1 秒 → 0.71 秒。
- 接入助手（`wa-candidate-2`）：`context-usage` 约 0.16 秒；文件树 135～174 ms（两次 `locate` 经 UNC），未达 100 ms。
- `locatePath` 与文件树经助手核对目录身份（`wa-candidate-3`）：文件树 30～50 ms，会话 0.30～0.42 秒；全文搜索 1.46 秒——仓库实际 2108 个可搜索文件、约 22 MB，整批传回约 30 MB。
- 助手按字节筛掉二进制与字面搜索必然不含关键字的文件（`wa-candidate-4`）：传回 0.9 MB，搜索 0.78 秒，其中首次搜索的 Git 文件清单（两次 `wsl.exe`）在正文搜索之后串行。
- 文件清单与正文搜索并行（`wa-candidate-5`）、`ls-files` 不再先读过滤器配置（`wa-candidate-6`）：首次搜索 0.33～0.48 秒，之后约 0.27～0.30 秒。
