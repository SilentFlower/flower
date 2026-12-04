# 验收记录：Desktop 工作区编辑与命令工具

## 自动化验证（Linux，2026-12-04）

- `cd apps/desktop && npm test`：最终连续 3 次运行，每次 205 项，203 通过，0 失败，2 项 Windows 专用测试在 Linux 上跳过（见文末「Check-All 修复与重检」）。新增测试：
  - `file-tools.test.mjs`：
    - 读取：行号分页、二进制拒绝、GB18030 只读、凭据位置拒绝、工作区外读取（含链接）需要批准。
    - 搜索与查找：正则加上下文、跳过 .git、node_modules、.gitignore 列出的路径与二进制文件。
    - 编辑：唯一匹配、多处替换、CRLF 与 BOM 保留、审批摘要（LCS）、拒绝与只读不改文件、审批期间被改动时不写入。
    - 账本：逐字节撤销、手动修改后跳过、保留最早快照、超过 10 MiB 不可撤销、按单个文件撤销、写入失败不留记录。
  - `shell-runner.test.mjs`：
    - 三平台的启动参数；输出、退出码与首尾截断，按字节位置读取完整输出。
    - 超时与取消结束整个进程树。
    - 后台命令的增量读取、会话隔离、每会话 8 条上限、停止与删除会话收尾。
    - 命令留下后台进程时，前台命令仍按时返回。
    - 退出应用时同步结束命令，忽略 SIGTERM 的进程也会结束。
  - `edit-command-desktop.test.mjs`（真实 Main、worker 与回环模型）：
    - 请求批准档：编辑审批与逐字节撤销。
    - 自动编辑档：编辑不询问；命令询问，始终允许 `npm test` 后同一工作区不再询问，另一工作区仍询问。
    - 后台服务：模型读取输出，右栏可见并停止，删除会话后进程结束。
    - 执行子代理的命令审批显示在父会话。
  - 补充到既有测试：
    - `subagents.test.mjs`：按角色的工具集（D6），侧边追问只读。
    - `tool-display.test.mjs`：新工具的展示目标。
- 既有测试的调整：
  - `context-continuity.test.mjs`：模型窗口由 4096 调到 6144。工具定义计入系统消息，约 1800 token，原窗口放不下。
  - `workbench.test.mjs`：越界读取改为核对审批请求。
  - `workspace-panel.test.mjs`：64 KiB 上限改用扩展读取 `readWorkspaceText` 核对。
- `npx biome check apps/desktop`、根目录 `npm run build` 与 `npm run typecheck` 通过。

## Windows 实机验收

- 候选包：`D:\FlowerEdit-QA.9c3c1e9b\candidate-3\Flower Desktop.exe`（Check-All 修复后）
  - 由 `npm run package:windows` 生成，Electron 45.3.2 官方 zip。
  - `resources/app.asar` 的 SHA-256：`c38eb709adbbf3abdd6a306dd106a9bfd6b3817f85485d71300575edf91b9f39`。
  - 代码基于 `c5d41750` 加本任务的未提交改动。
- 脚本：`apps/desktop/testing/verify-edit-command-windows.mjs`。
  - 在私有 Win32 桌面运行，使用隔离资料目录和回环模型。
  - WSL 工作区为 `\\wsl.localhost\ubuntu\tmp\flower-edit-wsl-97330e`。
- 证据：`D:\FlowerEdit-QA.9c3c1e9b\evidence-5\`，包括 `编辑命令验收.json`、`dialogs.log` 与 6 张截图。日志为 `run-5.log`，13 项全部通过，退出码 0。运行结束后核对过，没有残留的 node 进程。
  - 修复前的候选包 candidate-2 在 evidence-4 中通过 12 项。
- 实时输出：`live-1\实时输出.png`，由 `testing/diag-live.mjs` 生成，只放在 D 盘 QA 目录，不入库。运行中的命令在步骤下依次显示「进度 1」至「进度 3」，命令结束后输出区收起。

| PRD 验收项 | 结果 |
|---|---|
| 请求批准档编辑现有文件时，审批卡显示改动摘要；撤销后逐字节一致 | 通过：审批卡显示「+2 −1 行」和预览；在变更卡上对单个文件撤销 |
| 编辑后手动修改，撤销时跳过并保留 | 通过：显示「已变化 · 已保留」 |
| 自动编辑档：编辑不询问，命令询问；始终允许 `npm test` 后同前缀不再询问 | 通过：用前缀下拉选择，审批卡注明命令获批后不受 Flower 限制 |
| PowerShell 前台命令的输出与退出码 | 通过：中文输出，`cmd /c exit 3` 得到退出码 3，步骤显示退出码 |
| 超时与取消结束整个进程树 | 通过：powershell.exe 之下的 node 都已结束 |
| WSL 工作区的命令与编辑 | 通过：`uname` 输出 Linux、中文正常、退出码 4；编辑后撤销恢复原内容 |
| 后台启动本地 HTTP 服务，模型读取输出并访问 | 通过：从右栏可以看到并停止 |
| 关闭到托盘时后台命令继续运行；删除会话或退出应用后不残留 | 通过 |
| 执行子代理编辑并跑测试，审批显示在父会话；调研子代理没有编辑与命令工具 | 通过 |
| 「回到此处」恢复其后被编辑的文件 | 通过 |
| 命令运行中，步骤下显示实时输出的最后几行（R8） | 通过：见 `live-1` |
| 搜索在打包后的应用中可用，病态正则在时间上限内结束 | 通过：`(a+)+$` 15 秒后返回「搜索超时」，工作进程不被阻塞 |
| 只有后台命令未完成时退出，确认框写明后台命令会被结束 | 通过：`dialogs.log` |
| 浅色与 660 像素深色 | 通过：见截图 |

### 实机发现并修复的问题

- 退出应用时后台命令会残留（evidence-3 与诊断 `diag-2`、`diag-3`）。
  - 原因：Windows 上 libuv 把子进程放进一个随主进程关闭而结束的作业对象。主进程一退出，命令外壳和异步启动的 taskkill 都被结束，但外壳派生的 node 进程会脱离作业对象，因而残留。
  - 残留进程还占住 Playwright 的管道，使 `app.close()` 超时。
  - 修复：`closeAll()` 在退出前同步执行 `taskkill /T /F`；POSIX 先发 SIGTERM，等待最多 0.5 秒后发 SIGKILL。修复后 evidence-4 通过。
- 窄窗口下右栏覆盖会话区，验收脚本在切换工作区前要先收起右栏。这是脚本问题，产品行为不变。

## 搜索性能（实施步骤 9）

| 场景 | 环境 | 耗时 | 说明 |
|---|---|---|---|
| Flower 仓库（2063 个文件，跳过 node_modules）搜索 `TODO` | WSL ext4 | 1.7 秒 | 58 处匹配 |
| Flower 仓库按名称查找 `*.test.mjs` | WSL ext4 | 0.2 秒 | |
| `node_modules`（2.7 万个文件），没有匹配的模式 | WSL ext4 | 7.0 秒 | 扫满 2 万个条目后注明结果不完整 |
| 合成目录（2.5 万个文件）全量搜索 | Windows NTFS | 8.1 秒 | 扫满 2 万个条目后注明结果不完整 |
| 同一目录，限定一个子目录搜索 | Windows NTFS | 0.1 秒 | |

结论：常见仓库的搜索在 2 秒以内。超大目录在 15 秒上限内停止，并提示缩小范围。暂不改用 ripgrep。

## 未在实机覆盖的项

- macOS 的 `/bin/zsh -lc` 启动方式只在 Linux 上用 `/bin/sh` 分支验证。macOS 实机列为上线后验证：在正式版中让模型运行一次 `node --version`，应输出版本号。
- 应用崩溃或被强制结束时，命令派生的子进程可能残留。只有正常退出才会同步结束进程树，见上文的作业对象问题。

## Check-All 修复与重检

- FBK-001：病态正则会阻塞 worker。逐行匹配改到 `worker_threads` 的独立线程中执行，到达时间上限或收到取消信号时结束该线程。
  - `file-tools.test.mjs`：时间上限设为 1 秒时返回「搜索超时」；取消后 3 秒内结束。
  - Windows evidence-5：15 秒后返回「搜索超时」。
- CHK-001：命令执行器创建时清理上次运行留下的 `command-output`，新日志在清理完成后才创建。由 `shell-runner.test.mjs` 覆盖。
- CHK-002：只有后台命令未完成时，关闭确认写「关闭后运行中的后台命令会被结束。」；同时还有会话任务时，在原文案后补上这一句。
  - `edit-command-desktop.test.mjs` 用 `requestClose()` 核对。
  - Windows evidence-5 的 `dialogs.log` 核对。
- 重检发现：`mcp-oauth.test.mjs` 的登录用例在整套并发时有 3 次超时（30 秒）。单独运行时稳定通过（每次约 0.8 秒）。
  - 原因：`mcp.mjs` 的 `signIn` 先打开浏览器，再读取 state、登记等待回调。
  - 回调早于登记到达时，`OAuthCallbackServer` 会以 400 拒绝，登录一直等到超时。
- CHK-003（OAuth 登录的回调时序）：`signIn` 先取 state、登记 `waitForCallback`，再打开浏览器；打开浏览器的过程同样受取消与超时约束。
  - 新增用例「回调在打开浏览器返回之前送达」：旧实现失败，新实现通过。
  - Desktop 全量测试连续 3 次，205 项中 OAuth 用例均通过。
- 第 2 次全量运行中，`subagents.test.mjs:347` 偶发失败（CHK-004）。原因是运行时在子会话终态事件之后才写父会话的子代理记录，测试紧接着读取，读到旧值。这是测试的时序问题，已修复：测试改为等待记录写入（第 348、250 行一带两处）后再核对。修复后 Desktop 全量测试连续 3 次，205 项中 203 通过、0 失败、2 项跳过。
