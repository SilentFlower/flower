# 实施计划：Git 拉取、推送与分支切换

## 步骤

1. 启动：Brief 确认后运行 `python3 ./.trellis/scripts/task.py start .trellis/tasks/12-10-desktop-git-sync`，按 `trellis-route` 在当前会话内实现，不派子代理。
2. Git 层（R2、R3、R4、R6、R7）：在 `workspace-git.mjs` 中完成以下改动。
   - `repository()` 加 `{ network }`：放开 `https:http:ssh:git`（Windows 本机与 WSL 前缀两处），超时 5 分钟；`run()` 失败时保留 `stderr`。
   - 新增 `gitSync`、`gitBranches`、`switchGitBranch`、`pullGit`、`gitPushPreview`、`pushGit`、`redact`、`remoteFailure`，按 `design.md` 的命令与前置检查实现。
   - 测试：新增 `testing/workspace-git-sync.test.mjs`。
     - 远程用本机 `git daemon`：先 `listen(0)` 取空闲端口，启动时带 `--export-all --enable=receive-pack`，起来后用 `ls-remote` 轮询到可用；队友克隆负责制造远程新提交。
     - `HOME` 指向临时目录，隔离用户级配置。
     - 覆盖用例：
       - 快进拉取与「已是最新」；
       - 分叉不进入合并状态；
       - 覆盖改动被拒且改动保留；
       - 推送预览（目标、提交标题、首次推送）与推送；
       - `HEAD` 在确认后变化被拒；
       - 远程有新提交时推送被拒（`behind`）；
       - `.git/hooks/pre-push` 与 husky（`core.hooksPath=.husky/_`，有、无 `.husky/pre-push`）的 `hook` 字段，推送后钩子标记文件不存在；
       - 分支清单排序、去重与上限；
       - 切换本地、远程、新建分支；非法名称、同名已存在被拒；切换覆盖改动被拒；
       - LFS（根 `.gitattributes` 含 `filter=lfs`、`.git/lfs` 存在、目标提交才引入）三项操作被拒；
       - 仓库级 `core.sshCommand`、`credential.helper` 被拒，同名项写在临时 `HOME` 的 `.gitconfig` 中不受影响；
       - `file://` 与本地路径远程被拒；`ext::` 地址被协议限制拒绝；
       - 正在合并时被拒；不在分支上时被拒；
       - 取消：用只接受连接、不回应的 TCP 端口作远程，`abort` 后返回 `cancelled`，仓库不变；
       - `redact` 与 `remoteFailure` 的分类表逐行覆盖，`output` 只留最后 20 行。
3. Main 与 preload：
   - `main.mjs`：新增 `workspaceBusy`，注册 `git-sync`、`git-branches`、`git-switch`、`git-pull`、`git-push`、`git-cancel`；推送确认框；联网操作互斥。
   - `preload.cjs`：暴露六个方法。
   - 测试：扩展 `testing/workspace-git-host.test.mjs`，经真实 Main 与 preload 验证：
     - 非当前会话被拒；
     - 工作区有运行中的请求时，拉取、切换被拒，推送照常；
     - 推送确认框的内容，取消时不推送；
     - 第二个联网操作被拒；`git-cancel` 生效。
4. 界面（R1、R4、R5、R6）：
   - `index.html`：新增 `icon-branch`、`icon-pull`、`icon-push` 与 `#git-branch-menu`。
   - `ui/workspace-panel.js`：
     - 仓库按钮只写仓库名，新增分支按钮与菜单；
     - 同步行、进行中与取消、结果、失败说明与「Git 输出」、「打开终端」；
     - 新增 `setWorkspaceBusy(busy)`。
   - `ui/workspace-panel.css`：同步行与分支菜单样式，用墨刻 token；窄于 400px 时按钮只显示图标。
   - `renderer.js`：在 `update(state)` 里算出工作区运行状态并传给面板。
   - 测试：`testing/workspace-panel.test.mjs` 或新文件覆盖：
     - 同步行各状态文案与停用原因；
     - 分支筛选、50 项上限与「新建分支」；
     - `setWorkspaceBusy` 只改停用状态，不重读。
5. 既有漂移脚本（父任务 D1：修漂移穿插在子任务的 Windows 回归中）：
   - `verify-wsl-workspace-windows.mjs:35`（选目录后 `state.draft` 为空）；
   - `verify-panel-layout-windows.mjs:196`（右侧展开时窗口外扩宽度不等于面板宽度）。
   - 这两个脚本都在本任务的回归范围内。先在改动前的候选包上找出原因，只改脚本；若发现是产品缺陷，记录后再与用户确定。
6. Linux 验证：
   - `npm test -w @flower-ai/flower-desktop`
   - 根目录 `npm run build && npm run typecheck`
   - `npx biome check apps/desktop`
   - `git diff --check`
7. Windows 候选包：
   - 用 `npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/gs-candidate-1 --version 0.1.12` 打包。
   - 经私有桌面运行器运行下表脚本，证据前缀用未使用过的 `gs1-*`。
   - 改动前的基线包用 `uc-candidate-4`。
8. 收尾：
   - 写 `verification.md`；
   - Check-All（按 `trellis-route`）→ Update-Spec：在 `workbench-contracts.md` 新增「Git 拉取、推送与分支切换」场景，在 `windows-verification.md` 把修好的两个漂移改为已修复 → Push；
   - 业务提交一个，任务记录提交一个。

## Windows 回归

| 范围 | 脚本 |
| --- | --- |
| 新功能 | 新增 `testing/verify-git-sync-windows.mjs`，覆盖：<br>拉取（快进、已是最新、分叉、覆盖改动被拒）；<br>推送（确认框内容、取消、首次推送设上游、远程领先被拒、husky 钩子不运行）；<br>分支菜单（切换本地与远程分支、新建、非法名称）；<br>运行中停用与结束后自动恢复；LFS 停用；<br>取消；浅色与深色截图；窄窗口。<br>远程由脚本在本机起 `git-daemon.exe`。确认框用 `electronApp.evaluate` 替换 `dialog.showMessageBox`，记录参数后返回预设按钮，与 `verify-workbench-git-windows.mjs` 相同 |
| Git 页既有流程 | `verify-workbench-git-windows.mjs`、`verify-right-panel-windows.mjs`（仓库按钮不再含分支名，断言随之更新） |
| WSL 仓库 | `verify-wsl-workspace-windows.mjs`（同时修 `:35` 漂移） |
| 右栏布局 | `verify-panel-layout-windows.mjs`（同时修 `:196` 漂移）、`verify-workbench-visual-windows.mjs` |
| 整体回归 | `verify-windows.mjs` |

## 回退点

- Git 层只新增函数，并给 `repository()` 加可选参数，不改既有函数的行为。
- 界面改动集中在 Git 页的工具条与内容区，去掉即可恢复原状。
