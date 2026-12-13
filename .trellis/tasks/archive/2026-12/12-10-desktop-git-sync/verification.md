# 验证记录：Git 拉取、推送与分支切换

## 候选包

- `gs-candidate-2`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/gs-candidate-2 --version 0.1.12`。
  - ASAR SHA-256 `cafdf1f8eb7fda8bede5cf5ec03d52ff56c5858d79dc4fa7e3b798456a78ac77`，180,762,005 字节，比改动前的 `uc-candidate-4`（`be4f0632…`，180,716,028 字节）多约 46 KB。
  - 版本号 0.1.12 仅用于本地验收。
- `gs-candidate-1`：取消落在联网之前的仓库检查里时，界面显示原始的 AbortError（「Error invoking remote method 'flower:git-pull': AbortError…」）。改为在 `gitNetworkRun` 统一返回「已取消。」，并补了 Linux 用例后打成 `gs-candidate-2`。

## Linux

- `npm test -w @flower-ai/flower-desktop`：291 项，289 通过，2 项 Windows 专用跳过。
  - 新增 `testing/workspace-git-sync.test.mjs` 7 项，用本机 `git daemon` 做远程（`testing/git-daemon.mjs`）：
    - 同步状态；
    - 拉取：快进、已是最新、分叉、覆盖改动；
    - 推送：确认计划、确认后有新提交、远程领先、首次推送设上游、钩子不运行；
    - husky 与 `core.hooksPath` 的钩子识别；
    - 分支清单与切换；
    - 停用：LFS、仓库级程序配置、本机目录远程、`ext::` 协议、正在合并；
    - 取消与失败分类。
  - `testing/workspace-git-host.test.mjs` 新增 1 项，经真实 Main 与 preload 验证：
    - 推送确认框内容与取消；
    - Agent 运行时拉取、切换被拒，推送照常；
    - 联网操作互斥，取消（含落在仓库检查里的取消）；
    - 只能操作当前会话。
- 根目录 `npm run build && npm run typecheck`：通过。
- `npx biome check apps/desktop`：通过。
- `git diff --check`：通过。

## Windows（私有桌面，`gs-candidate-2`）

新验收脚本 `verify-git-sync-windows.mjs`：通过（`D:\FlowerSidebar-QA\gs4-git-sync`，结论在 `Git同步验收.json`）。远程由脚本在本机起的 `git-daemon.exe` 提供。

| 验收标准 | 结论 | 证据 |
| --- | --- | --- |
| 拉取 | 快进显示「已拉取 1 个提交，更新了 1 个文件。」，再拉取「已是最新。」；会被覆盖的未提交改动被拒，改动保留；分叉时仓库停在原提交、没有 `MERGE_HEAD`，「打开终端」切到终端页签 | `01-拉取完成-浅色.png`、`02-分叉提示.png` |
| 推送 | 确认框为「将 1 个提交推送到 origin/main」，详情列出仓库、远程地址、提交标题与「不会运行仓库的推送前检查（.husky/pre-push）。」；取消不推送；确认后远程更新，husky 钩子没有运行；远程领先时提示先拉取，可展开 Git 输出 | `03-推送被拒与Git输出.png` |
| 分支菜单 | 列出本地 main 与远程 origin/release；切到 origin/release 后本地 release 跟踪它；「bad name」提示名称不合法；输入 feature/qa 按 Enter 新建并切换，同步行显示「还没有上游」与「推送到 origin」，推送后设为上游；会覆盖未跟踪文件的切换被拒 | `04-分支菜单-浅色.png` |
| Agent 运行中 | 拉取停用，原因写在同步行；推送可用；分支菜单除当前分支外都停用；运行结束后不刷新即恢复 | `05-运行中停用.png` |
| 停用原因 | 仓库级 `core.sshCommand` 与 `.git/lfs` 分别停用拉取和推送并写明原因；远程仓库不存在时提示「远程找不到这个仓库，或你没有访问权限。」，可展开 Git 输出 | `06-LFS停用.png` |
| 进行中与取消 | 显示「正在拉取…」与「取消」，分支按钮停用；取消后显示「已取消。」，可再次拉取 | `07-正在拉取.png` |
| 深色与窄窗 | 深色下同步行与分支菜单可读；660 像素窄窗没有横向溢出，分支菜单在窗口内 | `08-同步行-深色.png`、`09-分支菜单-深色.png`、`10-窄窗同步行.png`、`11-窄窗分支菜单.png` |

脚本环境说明：

- Git for Windows 向 `git-daemon.exe` 推送时，边带通道会死锁：`receive-pack` 与 `pack-objects` 互相等待，首轮 `gs1` 卡在队友推送。
- 脚本给测试仓库设 `sendpack.sideband=false` 后正常，这只是本机测试远程的问题。
- 每条 Git 命令另设 60 秒上限，避免同步调用挡住看门狗。

### 回归（`gs5-*`，补跑 `gs6-*`、`gs7-*`）

| 脚本 | 结果 | 说明 |
| --- | --- | --- |
| `verify-git-sync-windows.mjs` | 通过 | `gs4-git-sync`，见上表 |
| `verify-workbench-git-windows.mjs` | 通过 | 暂存、页顶提交与确认框不变；工作区是仓库子目录时同步行照常显示 |
| `verify-right-panel-windows.mjs` | 通过 | 领先落后从工具条移到同步行，断言改为 `.git-sync-counts`；仓库按钮不再含分支名 |
| `verify-wsl-workspace-windows.mjs` | 修复后通过（`gs7-wsl`） | 见下文「漂移脚本」 |
| `verify-panel-layout-windows.mjs` | 通过 | 见下文「漂移脚本」 |
| `verify-workbench-visual-windows.mjs` | 补跑通过（`gs6-workbench-visual`） | 首轮 `:47`（自动化表单按 Esc 放弃后立即断言计划列表可见）失败一次，与 `12-10-desktop-usage-cost` 记录的偶发时序相同 |
| `verify-windows.mjs` | 通过 | |

## 漂移脚本（父任务 D1）

`verify-wsl-workspace-windows.mjs`（以前在 `:35` 失败）：

- 原因有三处，修复后在 `gs-candidate-2` 上退出码为 0（`gs7-wsl`，`result.json` 中 `git: true`）。
  1. WSL 测试目录 `/tmp/sh-build/wsl-ws` 已不存在（/tmp 下的内容不保留）。本次重建：
     - 目录由 WSL 内的 `git daemon`（`127.0.0.1:19418`）提供远程；
     - 内含 `项目说明.md`；
     - 本地领先 1 个提交。
  2. `page.waitForFunction(() => window.flower.state().then(...))` 不会等待：判断函数返回的 Promise 本身为真，所以立即返回。
     - 选 WSL 目录要约 300 毫秒才有草稿，紧接着读状态时 `draft` 为空，即 `:35` 的报错。
     - 用调试脚本逐次读状态确认，草稿在点击后第二次读取（约 300 毫秒）才出现。
     - 改为自行轮询。
  3. 前一处修好后，脚本在重启后点「预览文件：项目说明.md」超时。
     - 自 `12-09-desktop-right-panel` 起，文件页缺省为树形，文件行是 `treeitem`，不是 `button`。
     - 改为按 `.panel-file-row[data-path]` 定位。
- 改动前的 `uc-candidate-4` 用旧脚本仍在 `:35` 失败（`gs0-wsl-base`），确认是脚本问题。
- 脚本新增：工作区是带上游的 Git 仓库时，经 `wsl.exe` 拉取（已是最新）与推送（领先 1 个提交，推送后为 0）。WSL 内 Git 走 `wsl.exe --exec /usr/bin/env … GIT_ALLOW_PROTOCOL=https:http:ssh:git /usr/bin/git`。

`verify-panel-layout-windows.mjs`（以前在 `:196` 失败）：

- 这次改动前的 `uc-candidate-4`（`gs0-layout-base`）与 `gs-candidate-2`（`gs5-panel-layout`）上都通过，未改脚本。
- `:196` 比较的是窗口外扩宽度与面板宽度。2026-12-08 曾在改动前的候选包上失败；`12-10-desktop-usage-cost` 的实施计划把它记为私有桌面 150% 缩放下的环境失败。这次在同一私有桌面上两个候选包都通过，没有复现，不是脚本断言过期。

## Check-All 修复后（`gs-candidate-3`）

- 候选包：ASAR SHA-256 `afc641a52a03adf0a42469db51aea6d5111fdbba8ee6c0503ea1003dc316338d`，180,763,353 字节。
- FBK-001：
  - 仓库级 `gpg.program`、`gpg.<格式>.program` 加入停用的程序键。
  - Linux 用例构造带 `gpgsig` 的上游提交，并在仓库级配置 `merge.verifySignatures=true` 与 `gpg.program`：拉取被拒，签名程序没有运行。
  - 同名项写在用户级配置时不受影响。
- CHK-001：拉取或推送结束时，若已切到别的仓库或会话，刷新那里的按钮与分支菜单。
- CHK-002：分支菜单中，完全同名的分支（本地名、远程完整名或远程短名）排在组首，Enter 优先选它；输入远程完整名时不出「新建分支」。
- CHK-003：没有 origin、远程不止一个、分支又没有上游时，提示「这个分支没有上游，仓库有多个远程。请在终端里推送一次并设上游（git push -u <远程> <分支>）。」，不出推送按钮。
- Linux：全量 291 项，289 通过，2 项 Windows 专用跳过；Biome 与 `git diff --check` 通过。

| 脚本 | 结果 | 说明 |
| --- | --- | --- |
| `verify-git-sync-windows.mjs` | 通过（`gs8-git-sync`） | 新增断言：<br>阶段 3：有更新的 `main-old` 时，输入 `main` 按 Enter 仍切到 `main`；输入 `origin/hotfix` 只列这一项、不出新建。<br>阶段 5：多个远程且没有上游时的说明，没有推送、拉取按钮。<br>阶段 6：拉取进行中切到「子仓库」，那里的按钮停用；取消后不刷新即恢复；回到原仓库显示「已取消。」 |
| `verify-workbench-git-windows.mjs` | 通过（`gs9-workbench-git`） | |
| `verify-right-panel-windows.mjs` | 通过（`gs9-panel`） | |
| `verify-wsl-workspace-windows.mjs` | 通过（`gs9-wsl`） | 经 `wsl.exe` 拉取与推送，`git: true` |
