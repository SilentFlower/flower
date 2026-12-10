# 执行计划：Desktop 工作区编辑与命令工具

设计见 [design.md](design.md)。**前置条件**：[MCP 与权限规则](../12-04-desktop-mcp-permissions/implement.md) 的检查点 A（权限引擎、`approval` 通道、通用审批卡）已经提交。

## 步骤

### A. 文件工具

1. 新增 `apps/desktop/workbench/file-tools.mjs`：
   - 实现 `search_files`、`find_files`、`edit_file`、`write_file`。
   - 扩展 `read_text_file`，支持分页、二进制检测、去掉扩展名白名单。
   - 路径解析复用 `workspace.mjs` 的安全层，按需导出 `relativeParts`、`locate`、`checkRoot`。
   - 写入前调用 `requestApproval`（`category: "write"`）。

   测试 `testing/file-tools.test.mjs` 覆盖：唯一匹配和多处替换、CRLF 与 BOM 保留、工作区外路径、符号链接拒绝、凭据目录拒绝、搜索上限与 `.gitignore`、二进制跳过、glob 查找。
2. 变更账本：
   - `turn-changes.mjs` 增加 `files/` 记录、快照、`inspect` 与 `undo`。
   - worker 的 `beginRecord` 写入新记录。
   - Main 的撤销和回到此处 IPC（`main.mjs:2105-2235` 一带）合并新旧记录。

   测试在 `testing/turn-changes.test.mjs` 中补充：
   - 编辑后撤销，结果逐字节一致。
   - 手动修改后跳过。
   - 同一请求多次编辑只保留最早的快照。
   - 超过 10 MiB 标记为不可撤销。
   - 新建文件撤销后移入恢复目录。
   - 删除会话后清理快照。
3. `worker.mjs`：
   - 装配新工具，设置 `executionMode`，按 D6 区分子代理角色的工具集。
   - 改写系统提示和角色说明。
   - 更新 `tool-display.mjs`、`ui/agent.js` 的动作表。

**检查点 B**：`npm test --workspace @flower-ai/flower-desktop` 通过后，经用户确认提交一次。

### B. 命令执行

4. 新增 `shell-runner.mjs`（Main）：
   - 实现三平台的启动方式和环境清理。
   - 前台超时、取消，结束进程树。
   - 输出日志、内存缓冲和首尾截断。
   - 后台注册表，每会话上限 8 个。
   - `stopSession(session)` 与 `closeAll()`。

   测试 `testing/shell-runner.test.mjs` 在 Linux 上跑 `/bin/sh` 分支，覆盖：超时、取消后子进程不残留、截断、后台读取游标、停止、会话隔离。Windows 分支由 `process.platform` 守卫，在实机验证。
5. 通道：
   - worker 增加 `run_command`、`command_job`，发送 `shell`、`shell-job`、`cancel-shell` 帧，`runtime-host.mjs` 转发。
   - Main 先用权限引擎裁决（`category: "command"`），再调用执行器。
   - 推送 `tool-output` 旁路事件，限流 4 次每秒；渲染层在工具步骤中显示实时输出、退出码和耗时。
6. 后台任务面板：
   - `background-tasks.mjs` 合并 `kind: "shell"` 行。
   - `ui/background-tasks.js` 显示最近输出，提供停止和打开会话。
   - 删除会话、`will-quit` 时调用 `stopSession` 和 `closeAll`。
   - 关闭确认计入运行中的后台命令。

### C. 验证

7. 自动化验证：
   - `npm test --workspace @flower-ai/flower-desktop`
   - `npm run typecheck`
   - `npx biome check apps/desktop`
   - `git diff --check`
8. Windows 实机：新增 `testing/verify-edit-command-windows.mjs`，用隔离资料目录、回环模型和合成工作区完成 PRD 验收：
   - 编辑、撤销和手动修改保护。
   - PowerShell 和 WSL 的前台命令，超时和取消。
   - 后台启动一个本地 HTTP 服务，读取输出，从右栏停止。
   - 删除会话或退出后用 `tasklist` 核对没有残留进程；关闭到托盘时进程继续运行。
   - 执行子代理编辑并跑测试；调研子代理调用编辑被拒绝。
   - 回到此处恢复。
   - 浅色与 660 像素深色截图。
9. 搜索性能：在一个约 5 万文件的仓库（例如安装依赖后的 Flower 仓库）中测 `search_files` 的耗时，记录到验收文件，作为是否改用 ripgrep 的依据。

## 风险与回滚点

- 检查点 B 之后，命令部分出问题可以单独回退步骤 B。
- 账本新记录放在 `files/` 子目录，回退代码不影响旧记录。
- Windows 进程树结束、PowerShell 编码和 WSL 路径，以实机结果为准。
