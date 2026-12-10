# 执行计划：Desktop MCP 接入与工具权限规则

设计见 [design.md](design.md)。每一步完成后跑对应的定向测试，最后整体验证。

## 步骤

### A. 权限引擎（先做，编辑与命令子任务依赖这部分）

1. 新增 `apps/desktop/workbench/permissions.mjs`：
   - 档位常量、类别默认表、凭据目录判定、命令分词与前缀、复合命令识别、`evaluate()`。
   - 测试 `testing/permissions.test.mjs` 覆盖：默认表、凭据目录、工作区外、拒绝规则优先、允许规则不放宽工作区外、复合命令不匹配允许规则、前缀切分（引号、PowerShell 语法）。
2. 新增 `permission-rules.mjs`：
   - 读写 `permission-rules.json`，提供按工作区的增删查、`toolAllows` 合并。
   - 测试覆盖持久化、并发写、损坏文件回落为空。
3. `main.mjs`：
   - `writeModes` 增加 `full`。
   - `authorizeWrite` 泛化为 `authorizeTool`，接 `evaluate`；`decide-write` 改为 `decide-tool`。
   - 会话条目增加 `toolAllows`，分叉和编辑重发时不复制。
   - 规则页 IPC：`list-permission-rules`、`delete-permission-rule`、`add-permission-rule`。

   `preload.cjs` 同步。`automation.mjs` 的 `permissions` 增加 `full`。
4. `worker.mjs`：
   - `approveWrite` 换成 `requestApproval`，帧名为 `approval` / `cancel-approval` / `approval-decision`。
   - `workspaceTools` 的 `authorizeWrite` 调用改走新通道，`category: "write"`。

   `runtime-host.mjs` 同步转发。
5. 渲染层：
   - 权限选择器加第四档（`index.html:637-646`、`renderer.js:1344-1360`）。
   - 审批卡通用化，支持排队提示和四个选项（`index.html:213-230`、`renderer.js:1363-1401`）。
   - 后台任务 `waiting-approval` 状态（`background-tasks.mjs`、`ui/background-tasks.js`）。
   - 自动化权限下拉加「完全访问」。
6. 回归：`testing/workbench.test.mjs`、`subagents.test.mjs`、`automation.test.mjs` 中涉及 `write_report` 和审批的用例按新通道更新；新增用例证明四档下 `write_report` 的行为与升级前一致。

**检查点 A**：`npm test --workspace @flower-ai/flower-desktop` 通过后，经用户确认提交一次（权限引擎与审批卡），作为回滚点。

### B. MCP 管理器

7. `apps/desktop/package.json` 加入 `"@earendil-works/pi-mcp": "1.6.0"`，执行 `npm install` 更新锁文件。
8. 新增 `mcp.mjs`（Main）：
   - 配置读写与 `safeStorage` 加密，`validateMcpServerConfig` 校验。
   - 按需连接（打开会话时预先连接，授权只取已连接的服务，见 design §6）、工具缓存、`list_changed` 刷新。
   - `callTool` 与结果截断，状态枚举，`closeAll`。
   - Windows 进程树结束。
   - WSL 工作区服务经 `wsl.exe` 启动。

   测试 `testing/mcp.test.mjs` 用 `pi-mcp/testing` 的内存传输，加上一个本地 stdio 测试服务（写在 `testing/fixtures/` 下的小 Node 脚本），覆盖：连接、超时、失败原因、工具列表、调用、错误、关闭后无残留进程、密钥加密后不出现明文。
9. `.mcp.json` 信任（`mcp-trust.json`）：哈希不一致视为未信任，未信任不启动。补测试。
10. OAuth：`mcp-sign-in`、`mcp-sign-out`。测试用本地模拟授权服务器跑通完整流程，令牌加密存储，刷新后可调用。
11. `mcp-presets.mjs`（Exa、Tavily、Brave；实现时核实官方端点和包名，固定版本）与 `mcp-import.mjs`（三个来源）。导入测试用临时 HOME 下的样例配置。
12. Main IPC：`list-mcp-servers`、`save-mcp-server`、`delete-mcp-server`、`toggle-mcp-server`、`import-mcp-preview`、`import-mcp`、`trust-workspace-mcp`、`mcp-sign-in`、`mcp-sign-out`。worker 帧：`mcp-tools`、`mcp-call`、`cancel-mcp-call`。`will-quit` 调用 `mcp.closeAll()`。
13. `worker.mjs` 的 authorize：
    - 请求 `mcp-tools`，构造 `AgentTool`（`executionMode: "sequential"`，`execute` 时发 `mcp-call`）。
    - 按 D6 过滤，侧边追问不提供 MCP。
    - `tool-display.mjs` 与 `ui/agent.js` 增加 MCP 展示。

### C. 界面

14. 设置页新增「MCP」「权限规则」分栏（`index.html:345-351` 及管理页脚本），完成 MCP 列表、详情、添加四入口、导入预览、信任区块和规则页。会话输入框上方显示工作区 `.mcp.json` 提示。样式沿用 `management.css` 和语义 token。
15. 文案和交互对照 `.trellis/spec/flower-desktop/frontend/workbench-contracts.md` 的管理页约定。完成后在 spec 中追加「工具权限与 MCP」场景（由 Phase 3 的 update-spec 执行）。

### D. 验证

16. 自动化验证：
    - `npm test --workspace @flower-ai/flower-desktop`
    - `npm run typecheck`
    - `npx biome check apps/desktop`
    - `git diff --check`
17. Windows 实机：新增 `testing/verify-mcp-permissions-windows.mjs`，用隔离资料目录和回环模型（`mock-model.mjs`）完成 PRD 验收各项。重点：
    - `npx` 启动的 stdio 服务。
    - HTTP 服务加模拟 OAuth。
    - 四档与三种允许选项。
    - 拒绝规则在完全访问下仍生效。
    - `.mcp.json` 信任。
    - 退出后用 `tasklist` 确认没有残留进程。
    - 浅色与 660 像素深色截图。

    联网搜索预设需要真实 Key，由用户提供后补测；没有 Key 时记录为待补验收项。

## 风险与回滚点

- 检查点 A 之后，MCP 部分出问题可以单独回退步骤 B、C，不影响权限引擎。
- 并发写 `permission-rules.json` 和会话存储，复用 `storage.mjs` 的串行队列。
- `pi-mcp` 的 Windows stdio 行为（`.cmd` 解析、进程树）以实机为准。

## 启动前检查

- 本子任务先启动；编辑与命令子任务等检查点 A 提交后再开始实现。
