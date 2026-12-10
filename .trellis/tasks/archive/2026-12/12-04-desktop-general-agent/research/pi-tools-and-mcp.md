# Research: pi 编码工具与 pi-mcp 客户端

- **Date**: 2026-12-04
- **Scope**: 仓库 `node_modules/@earendil-works/pi-coding-agent`、`pi-mcp`（均 1.6.0），Desktop 打包脚本，QoneAgent 只读参照。主 agent 直接核实。

## 1. pi-coding-agent 工具

- 导出 `createReadTool`、`createWriteTool`、`createEditTool`、`createGrepTool`、`createFindTool`、`createLsTool`、`createBashTool`、`createPowerShellTool` 及对应 `*ToolDefinition`（`dist/index.d.ts`）。
- 可替换的底层操作：
  - `ReadOperations{readFile, access, detectImageMimeType?, …}`（`core/tools/read.d.ts:41-51`）
  - `WriteOperations{writeFile, mkdir}`（`write.d.ts:17-22`）
  - `EditOperations{readFile, writeFile, access}`（`edit.d.ts:29-36`）
  - `FindOperations{exists, glob}`（`find.d.ts:27-34`）
  - `BashOperations.exec(command, cwd, {onData, signal, timeout, env})`（`bash.d.ts:35-50`）
- **grep 总是调用本地 ripgrep**，`GrepOperations` 只能替换 `isDirectory`（`grep.d.ts:24-35`）。find 默认调用 fd，但 `glob` 可以替换。
- rg/fd 的获取方式 `ensureTool`（`utils/tools-manager.js:63-75,288-299`）：
  - 查找顺序：先看 `<PI_CODING_AGENT_DIR 或 ~/.pi/agent>/bin`，再看系统 PATH。
  - 都找不到时从 GitHub 下载；设了 `PI_OFFLINE=1` 就跳过下载。
- 包的 `exports` 只开放 `.` 和 `./rpc-entry`。包根 `index.js` 会连带导入 CLI、交互模式、TUI 组件、剪贴板、图片转换、扩展管理等约 35 个模块。依赖里有 `pi-tui`、`photon-node`、`jiti`、`highlight.js` 等。
- Desktop 打包对工作区执行 `npm ci --workspace @flower-ai/flower-desktop --omit=dev --ignore-scripts`，再按需裁剪（`apps/desktop/scripts/package-windows.mjs:99-174`）。新增依赖会把整棵依赖树带进 ASAR。

### 设计含义

1. 不直接依赖 `pi-coding-agent`：
   - 包根导入太重，深层导入又被 `exports` 挡住。
   - grep 需要随包附带或在运行时下载 ripgrep，与 Desktop 的离线可用、按工作区安全检查路径（`workspace.mjs:157-215`）冲突。
2. 文件工具在 `workspace.mjs` 的路径安全层上自行实现。编辑语义参照 pi：`oldText` 必须唯一匹配，一次调用可以包含多处替换，按 CRLF/LF 和 BOM 规范化。
3. 搜索用 Node 实现：逐文件正则；跳过 `.git`、`node_modules` 和根目录 `.gitignore` 列出的路径；跳过二进制和大文件；限制结果数和扫描文件数。查找用 `fs.promises.glob`（Electron 45 自带 Node 22）。性能风险见设计。

## 2. 命令与后台命令

- pi 的 bash 工具只有前台执行，参数是 `command` 和可选 `timeout`，输出截断后另存完整输出文件（`bash.d.ts:7-29`）。没有后台任务能力。
- QoneAgent 另写了 `apps/agent-runtime/src/background-shell.ts`，提供 `shell_job` 的启动、读取、停止、列出四个操作。
- Desktop 的 worker 环境变量只剩 4 个（`runtime-host.mjs:24-26`）；终端面板在 Main 中启动（`native-panels.mjs:14-49`）。

### 设计含义

命令执行器放在 Main，环境沿用终端面板的处理（`native-panels.mjs:16-18`）。前台和后台共用同一个执行器。Windows 下结束进程树用 `taskkill /T /F /PID`。

## 3. pi-mcp

- 独立 MCP 客户端，只依赖 `cross-spawn`。
  - `McpClient` 提供 `connect`、`listTools`、`callTool(name, args, {signal})`、`close`。
  - 工具注解 `annotations.readOnlyHint`（`protocol/types.d.ts:65,79`）。
  - 辅助函数 `toLlmContent`、`createMcpToolName`（`mcp__<server>__<tool>`，不超过 64 字符）、`normalizeMcpInputSchema`、`limitMcpContent`（默认 20KB）。
- `StdioTransport{command, args, cwd, env, inheritEnv, stderr, closeTimeoutMs}`，默认把 `process.env` 与 `env` 合并（`transports/stdio.js:81`）。在 Main 里运行可以拿到完整的 PATH。
- `StreamableHttpTransport{url, headers, fetch, authProvider}`，可以注入 `fetch`（`transports/streamable-http.d.ts:27-33`）。
- `PipeTransport` 可以接外部启动的进程（例如 `wsl.exe`）。不支持旧式 SSE。
- `validateMcpServerConfig(name, entry)` 校验通用 `mcpServers` 条目：
  - stdio：`command`、`args`、`env`、`cwd`。
  - http：`url`、`headers`、`oauth`。
  - 通用：`enabled`、`description`、`timeout`。
  - `${VAR}` 引用和相对路径的解析留给调用方。
- OAuth（`@earendil-works/pi-mcp/oauth`）：
  - `listenForLoopbackSignIn` / `waitForLoopbackSignIn` 处理本机回环登录。
  - `createMcpAuthProvider` 自动刷新令牌，需要登录时抛 `McpOAuthAuthorizationRequiredError`。
  - 状态存储接口只有 `load()` / `save(state)`（`oauth/provider.d.ts:13-16`），可以整体加密保存。
  - 不负责打开浏览器。

### 设计含义

1. MCP 管理器放在 Main。stdio 继承 Main 环境；HTTP 注入 Electron `net.fetch`；OAuth 状态用 `safeStorage` 加密，按服务保存；浏览器用 `shell.openExternal` 打开。
2. 工具名用 `createMcpToolName`，界面显示「服务 · 工具」。结果先 `toLlmContent` 再 `limitMcpContent`。
3. 导入外部配置统一走 `validateMcpServerConfig`。Claude Code、Claude Desktop、Cursor 都用 `mcpServers` 结构，各自的路径和差异在实现时按本机文件核对。
