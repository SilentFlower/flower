# 设计：Desktop MCP 接入与工具权限规则

需求见 [prd.md](prd.md)，父任务决策见 [父任务 prd](../12-04-desktop-general-agent/prd.md)，证据见父任务 `research/flower-integration-points.md` 与 `research/pi-tools-and-mcp.md`。

## 1. 边界与进程归属

| 组件 | 位置 | 理由 |
|---|---|---|
| 权限引擎 `permissions.mjs`（纯函数） | Main 调用 | 权限档、会话允许和工作区规则都由 Main 持有（`main.mjs:110-111,742-792`） |
| 规则存储 `permission-rules.mjs` | Main | 与会话存储同处，规则页由 Main 提供 IPC |
| MCP 管理器 `mcp.mjs` | Main | 密钥和 OAuth 令牌不出 Main，与模型密钥一致（`model-library.mjs:41-124`）。stdio 继承 Main 完整环境；HTTP 注入 Electron `net.fetch` 走系统代理；`will-quit` 统一关闭 |
| MCP 工具代理、审批请求 | worker | 工具只能在 worker 交给运行时（`worker.mjs:389-440`） |
| 运行时 `@flower-ai/agent-runtime` | 不改 | 宿主自带工具和审批，运行时只接收 `AgentTool[]`（`types.ts:127-152`）。不需要发新版本 |

本子任务采用 `@earendil-works/pi-mcp@1.6.0`（精确版本，加入 Desktop dependencies）。

## 2. 权限引擎

### 2.1 档位

- `writeModes` 增加 `full`（`main.mjs:110`）。`storedWriteMode` 规则不变：未设置为 `auto`，未知值为 `read`。降级安装后，「完全访问」会话自动变成只读，兼容方向是安全的。
- 自动化计划的权限选项同步增加 `full`（`automation.mjs:43` 的 `permissions` 集合与 `ui/workbench-automation.js`）。

### 2.2 请求与裁决

worker 提交的审批请求（取代现有 `write` 帧）：

```js
{ kind: "approval", id, session, requestId, runId, workspaceId, subagent?,
  category: "read" | "write" | "command" | "mcp",
  tool,              // 工具名
  paths?: string[],  // 绝对路径，读/写类
  files?, directory?, input?, // write_report 原有字段
  command?, cwd?,    // 命令类（编辑与命令子任务使用）
  server?, mcpTool?, readOnlyHint?, args? // MCP 类，args 只作展示摘要
  summary }          // 审批卡的人读摘要
```

纯函数 `evaluate({ mode, request, rules, sessionAllows, workspaceRoot })` 返回 `{ decision: "allow" | "ask" | "deny" | "read", reason }`，顺序如下：

1. 凭据目录：路径或命令文本命中以下位置时拒绝：
   - 任意位置的 `.ssh`、`.aws`、`.gnupg`、`.azure`、`.kube` 目录。
   - 用户主目录下的 `.docker/config.json`、`.git-credentials`、`.npmrc`。项目内的 `.npmrc` 不受限。

   名单写成常量。命令文本按 Qone 的路径正则匹配（`QoneAgent/apps/agent-runtime/src/permissions.ts` 的 `DENY_PREFIXES` 与 `DENY_PATH_TEXT`）。
2. 工作区拒绝规则命中时拒绝。
3. 档位为 `read` 时，写、命令、MCP 返回 `read`（工具报错为「当前会话为只读」）。
4. 工作区外的读写：除 `full` 外询问，允许规则不能放宽这一条。
5. 会话允许或工作区允许规则命中时放行。
6. 按下表的默认值裁决：

| 档位 | 工作区内读 | 工作区内写 | 命令 | MCP |
|---|---|---|---|---|
| read | allow | read | read | read |
| ask | allow | ask | ask | ask |
| auto | allow | allow | ask | ask |
| full | allow | allow | allow | allow |

`write_report` 和分析产物走 `category: "write"`。Main 仍保留原有的目录和文件名校验（`main.mjs:742-768`），裁决结果与升级前一致：只读拒绝，请求批准询问，自动编辑和完全访问放行。本地扩展工具只读，不走审批。

### 2.3 规则

- 存储在 `<资料目录>/permission-rules.json`：

  ```js
  { schemaVersion: 1,
    workspaces: { [workspaceId]: [ { id, category, match, decision: "allow" | "deny", createdAt } ] } }
  ```

- `match` 按类别：
  - 命令：`{ prefix: string[] }`。
  - MCP：`{ server, tool }`。
  - 写入：`{ scope: "workspace" }`，即在请求批准档放行工作区内写入。
- 命令前缀：
  - 按空白和引号切分；默认取前两个词，只有一个词时取一个。审批卡上可以改成更短或更长的前缀。
  - 命令含 `;`、`&&`、`||`、`|`、`` ` ``、`$(`、重定向或换行时，允许规则一律不匹配，仍然询问。拒绝规则对任一分段的前缀都生效。这样可以防止 `npm test; rm -rf …` 借允许规则放行。
- 会话允许保存在会话条目的 `toolAllows` 字段，结构与规则相同，随会话持久化。分叉、编辑重发产生的新会话不继承。
- 写入串行队列沿用 `storage.mjs` 的 `writeJson`。

### 2.4 审批卡与通道

- worker 新增 `requestApproval(scope, request, signal)`，替换 `approveWrite`（`worker.mjs:160-185`）。帧名改为 `approval` / `cancel-approval`，回帧为 `approval-decision`。runtime-host 照 `write` 的处理方式转发（`runtime-host.mjs:178-183`）。
- Main 的 `authorizeWrite` 泛化为 `authorizeTool(frame, signal)`：
  - 先 `evaluate`，结果为 `ask` 时才进入 `approvals` Map。
  - 子代理审批挂在父会话，沿用 `main.mjs:756-760`。
  - `announce`、`remind`、取消、`dismissApprovals` 不变。
- IPC：`decide-write` 改为 `decide-tool(id, { choice: "once" | "session" | "always" | "deny", prefix? })`。选 `session` 或 `always` 时，先写入允许项再放行。
- 渲染层（`renderer.js:1363-1401`）：
  - 按 `category` 渲染卡片内容：写入列文件；命令显示命令全文、工作目录和可编辑前缀；MCP 显示服务、工具和参数摘要（截断到 2 KiB）。
  - 同一会话有多项待批时，展示第一项并标注「还有 N 项待批准」。
  - 需审批的工具设置 `executionMode: "sequential"`（pi-agent-core 支持按工具设置，`types.d.ts:438-445`），减少并发审批。
- 后台任务状态 `waiting-write` 改名为 `waiting-approval`（`background-tasks.mjs:97-108` 及渲染层文案），渲染层同时识别旧值。

## 3. MCP

### 3.1 配置与密钥

`<资料目录>/mcp-servers.json`：

```js
{ schemaVersion: 1,
  servers: [ { id, name, transport: "stdio" | "http", enabled,
               command?, args?, cwd?, url?,
               source: "manual" | "preset:<id>" | "import:<app>",
               secret?: "<safeStorage 加密的 {env, headers}>",
               oauth?: "<safeStorage 加密的 McpOAuthState>" } ] }
```

- 加密不可用（`basic_text` 后端）时不允许保存含密钥的服务，提示与模型密钥相同。
- 界面只回显密钥的键名，值显示为「已保存」。
- 校验统一调用 `validateMcpServerConfig`。名称限 `[A-Za-z0-9_-]{1,32}`，全局唯一。

### 3.2 工作区 `.mcp.json`

- authorize 时读取工作区根目录下的 `.mcp.json`，计算 sha256。
- 信任记录在 `<资料目录>/mcp-trust.json`，结构为 `{ [workspaceId]: { sha256, trustedAt } }`。哈希不一致视为未信任。
- 未信任时，工作区的服务不启动，在 MCP 页和会话输入框上方提示，用户可以查看内容并选择信任。
- 工作区服务的名称加 `ws-` 前缀，与全局服务区分。
- WSL 工作区的 stdio 命令通过 `wsl.exe --distribution <发行版> --cd <Linux 路径> -- <command> <args…>` 启动。

### 3.3 连接与工具

- 连接按需进行：authorize 时，worker 发 `mcp-tools { id, session, workspaceId }`，Main 并行连接尚未连接的启用服务，总等待上限 10 秒。超时的服务本轮不提供工具，后台继续连接。已连接服务的工具列表缓存起来，收到 `notifications/tools/list_changed` 时刷新。
- 返回给 worker 的描述：`[{ server, tool, toolName, description, inputSchema, readOnlyHint }]`。`toolName` 用 `createMcpToolName`，`inputSchema` 用 `normalizeMcpInputSchema` 处理。
- Main 按会话档位过滤：只读档返回空列表。worker 再按 D6 过滤：只读角色子代理只保留 `readOnlyHint === true` 的工具；侧边追问不提供 MCP。
- 调用：worker 中工具的 `execute` 发 `mcp-call { id, session, requestId, runId, workspaceId, toolCallId, server, tool, args, subagent? }`。Main 先裁决（`category: "mcp"`），获准后 `callTool(…, { signal })`，结果经 `toLlmContent` 和 `limitMcpContent` 处理后回帧。MCP 返回的错误通过 `isError` 交给模型。
- 关闭：`will-quit` 调用 `mcp.closeAll()`。Windows 上 stdio 进程关闭超时后，用 `taskkill /T /F /PID` 结束进程树（`npx` 会派生子进程）。
- 状态枚举：`disabled | connecting | connected | failed | needs-login`。失败原因取 stderr 末尾 2 KiB，加上错误信息。

### 3.4 OAuth

- 连接时抛 `McpOAuthAuthorizationRequiredError`，状态记为 `needs-login`。
- IPC `mcp-sign-in(serverId)`：
  1. `listenForLoopbackSignIn` 启动回环回调。
  2. `startMcpSignIn` 生成授权地址，`shell.openExternal` 打开浏览器。
  3. 等待回调，最长 5 分钟，可以取消。
  4. `completeMcpSignIn` 完成后重连。
- 存储接口 `load/save` 映射到 `servers[].oauth` 的加密字段。`mcp-sign-out` 清除该字段。
- 连接时用 `createMcpAuthProvider` 自动刷新令牌。

### 3.5 预设与导入

- `mcp-presets.mjs` 静态列出 Exa、Tavily、Brave：名称、传输方式、URL 或命令、需要的 Key 名及放置位置（请求头或环境变量）。具体端点和包名在实现时核实官方文档，npx 包固定精确版本。
- `mcp-import.mjs` 读取本机配置：
  - Claude Code：`~/.claude.json` 顶层的 `mcpServers`。
  - Claude Desktop：Windows `%APPDATA%\Claude\claude_desktop_config.json`；macOS `~/Library/Application Support/Claude/claude_desktop_config.json`。
  - Cursor：`~/.cursor/mcp.json`。

  读取后逐条校验，列成预览供勾选。重名时可以改名或跳过。环境变量和请求头作为密钥加密保存。`${VAR}` 引用保持原样，连接时从 Main 环境展开。

### 3.6 界面

- 设置新增「MCP」和「权限规则」两个 `data-setting` 分栏（`index.html:345-351`），沿用管理页布局与 `workbench-contracts.md` 的管理页约定。
- MCP 页：
  - 服务列表：名称、来源、状态、启停开关。
  - 详情：工具列表、错误、登录或退出登录、编辑、删除。
  - 添加：粘贴 JSON、填表、预设、导入四个入口。
  - 当前工作区 `.mcp.json` 的信任区块。
- 规则页：工作区下拉（默认当前工作区），规则列表（类别、匹配、决定、时间），删除，添加拒绝规则。
- 权限选择器四项：只读 / 请求批准 / 自动编辑（原「帮我批准」，取值 `auto`）/ 完全访问。「自动编辑」的说明为「工作区内编辑自动批准，命令和 MCP 仍会询问」；「完全访问」的说明写明「命令获批后不受 Flower 限制」。
- 工具步骤：`tool-display.mjs` 对 MCP 工具名显示「服务 · 工具」；`ui/agent.js:33` 的动作表增加通用 MCP 动作「调用」。

## 4. 兼容与回滚

- 新数据文件相互独立；降级后这些文件被忽略，「完全访问」会话回落为只读。
- 旧会话没有 `toolAllows` 字段，按空处理。
- `write_report` 行为不变，由第 2.2 节的默认表保证，并有测试覆盖。
- 运行时不改。回滚只需回退 Desktop 代码。

## 5. 取舍

- 按需连接加 10 秒上限：避免启动时拉起全部进程，代价是新会话首轮可能缺少慢服务的工具。MCP 页会显示连接中。
- 不做 tool_search：工具多时上下文占用变大。MCP 页在已启用工具总数超过 40 时提示精简。
- 审批改为顺序执行：同一轮里多个写入或调用会依次询问，牺牲一点并发，换来审批卡和快照不冲突。

## 6. 实现记录（与上文的差异）

- **工具清单不等待连接**：运行时读取历史、估算上下文用量、列出子代理时也会调用 authorize（`packages/agent-runtime/src/index.ts:362-370`），在 authorize 中等待连接会拖慢这些读取。
  - Main 的 `mcpTools` 改为只返回已连接的服务，同时在后台发起连接。
  - 打开会话、切换会话和启动时，在后台预先连接（`warmMcp`）。
  - 首轮仍未连上的服务本轮不提供工具，与 §5 的取舍一致。
  - worker 不缓存清单：权限档在 Main 修改，缓存会在切到只读后短暂暴露工具。
- **IPC 名称**：`decide-tool` 实现为 `decide-approval(id, choice, prefixLength)`；状态字段为 `approval` 与 `approvalCount`。命令前缀只接受词数，由 Main 从命令中截取。
- **规则页范围**：工作区在会话收到第一条消息后才登记，规则页只能为已登记的工作区添加拒绝规则。允许规则只能来自审批卡。
- **搜索预设**：参照 QoneAgent 已验证的包名，固定版本：
  - `exa-mcp-server@3.5.1`，Key 为 `EXA_API_KEY`。
  - `tavily-mcp@0.2.22`，Key 为 `TAVILY_API_KEY`。
  - `@brave/brave-search-mcp-server@2.2.0 --transport stdio`，Key 为 `BRAVE_API_KEY`。

  三者都是 stdio 方式，Key 走环境变量。
- **OAuth 只用于全局 HTTP 服务**。工作区 `.mcp.json` 里的 HTTP 服务只支持请求头鉴权。
- **代理范围**：正式应用中，MCP 的 HTTP 请求、令牌刷新和浏览器登录都走 Electron `net.fetch`，跟随系统代理。
  - 令牌刷新使用传输层的 fetch。
  - `pi-mcp` 的 `startMcpSignIn` 写死了全局 fetch，所以登录改用 `McpOAuthProvider` + `OAuthCallbackServer` + `authorizeMcp`，并注入 fetch。
  - 没有替换全局 fetch，模型请求的网络路径不受影响。
  - 「已登录」以持有访问令牌为准；登录开始时就会保存客户端注册信息，不能据此判断。
- **进程树**：stdio 服务关闭时由 `pi-mcp` 结束进程树（Windows 用 `taskkill /T /F`，POSIX 按进程组），Flower 不再另行处理。
- **主题下拉**：新增 `flowerSelect.mirror(field, label)`，把表单里的原生 select 换成主题下拉。MCP 页、规则页和审批卡的前缀下拉都使用它。自动化页原有的内联写法未改。
