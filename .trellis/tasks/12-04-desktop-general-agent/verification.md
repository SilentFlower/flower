# 验收记录：Flower Desktop 通用 Agent（父任务）

两个子任务都已完成并推送：

- [MCP 与权限规则](../12-04-desktop-mcp-permissions/verification.md)：`2801514b`
- [编辑与命令工具](../12-04-desktop-edit-command-tools/verification.md)：`04df692f`

本文件记录跨子任务验收和最终集成复核。

## Windows 实机集成验收（2026-12-04）

- 候选包：`D:\FlowerEdit-QA.9c3c1e9b\candidate-4\Flower Desktop.exe`
  - 由 `npm run package:windows` 基于 `3eb3e72f` 生成（两个子任务的全部代码），Electron 45.3.2 官方 zip。
  - `resources/app.asar` 的 SHA-256：`b849e5d6b3174b5cc5ee12bfeb62c60b44e8c4ebef68e76f71fc7d3c3d8da988`。
- 脚本：`apps/desktop/testing/verify-general-agent-windows.mjs`。
  - 在私有 Win32 桌面运行，使用隔离资料目录和回环模型，全程使用同一个工作区。
  - stdio MCP 是 `fixtures/mcp-echo-server.mjs`，经 `.cmd` 包装启动。
  - HTTP MCP 是 `fixtures/mcp-oauth-server.mjs`：本地模拟的 OAuth 授权服务器加 Streamable HTTP 服务。系统浏览器由 Main 中的 `shell.openExternal` 替身代替，替身跟随跳转并送回授权码。
- 证据：`D:\FlowerEdit-QA.9c3c1e9b\integration-1\`，包括 `集成验收.json`、`dialogs.log` 与截图。日志为 `integration-1.log`，6 项全部通过，退出码 0。运行结束后核对过，没有残留的 node 进程。

## 跨子任务验收

| 验收项 | 结果 | 证据 |
|---|---|---|
| 升级后旧会话仍为「自动编辑」，命令和 MCP 工具调用仍会询问 | 通过 | `permission-approval.test.mjs`：未设置权限档的会话（升级前的旧会话都没有这个字段）按自动编辑处理，`write_report` 的行为与升级前一致。两个子任务的 Windows 验收中，自动编辑档的 MCP（MCP 子任务 evidence-3）和命令（编辑命令子任务 evidence-5）都会询问 |
| Windows 同一工作区依次完成：stdio 与 HTTP 两个 MCP、编辑撤销、PowerShell 前台命令、后台服务读取与停止 | 通过 | integration-1 前 4 项。HTTP MCP 在打包后的应用中经 `net.fetch` 完成 OAuth 登录并调用 `whoami`；echo 工具与远程工具都经审批卡调用成功 |
| 请求批准档对命令选「始终允许」后同前缀不再询问，另一个工作区仍会询问 | 通过 | integration-1 第 5 项（`npm test`） |
| WSL 工作区命令在 Linux 侧执行，编辑和撤销生效 | 通过 | 编辑命令子任务 evidence-5：`uname` 输出 Linux、退出码 4，编辑后撤销恢复原内容 |
| 退出应用后没有残留的后台命令或 MCP stdio 进程 | 通过 | integration-1 第 6 项：后台服务与 echo 服务的 node 进程都已结束；关闭确认写明后台命令会被结束 |
| Desktop 全量测试、类型检查与 Biome 检查通过 | 通过 | Desktop `npm test` 连续 3 次，每次 205 项中 203 通过、0 失败、2 项 Windows 专用测试跳过；`npx biome check apps/desktop`、根目录 `npm run build` 与 `npm run typecheck` 通过 |

## 上线后验证

- macOS 的命令启动方式（`$SHELL -lc`）：在正式版中让模型运行一次 `node --version`，应得到版本号。
- 真实远程 MCP 服务的 OAuth 登录（系统浏览器、系统代理）与联网搜索预设（需要真实 Key）：集成验收用本地模拟授权服务器覆盖了打包后的登录流程，真实服务仍需在正式版中验证。
