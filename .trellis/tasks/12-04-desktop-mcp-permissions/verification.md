# 验收记录：Desktop MCP 接入与工具权限规则

## 自动化验证（Linux，2026-12-04）

- `cd apps/desktop && npm test`：最终结果见本文件末尾「最终复验」。新增的测试文件：
  - `permissions.test.mjs`：裁决顺序、凭据位置、复合命令、前缀。
  - `permission-rules.test.mjs`：按工作区持久化；文件损坏时抛错。
  - `permission-approval.test.mjs`：真实 Main、worker 与回环模型下的四档、本会话与始终允许、拒绝规则、规则文件损坏时降级为询问。
  - `mcp.test.mjs`：stdio、密钥加密、失败原因、`.mcp.json` 信任、导入与改名、密钥无法解密。
  - `mcp-oauth.test.mjs`：本地模拟授权服务器下的登录、令牌刷新、退出登录、取消登录；登录请求经过注入的 fetch。
  - `mcp-desktop.test.mjs`：真实 Main、worker 下的 MCP 审批、始终允许、调研子代理只拿只读工具、服务断开、只读档。
- `npx biome check apps/desktop`、根目录 `npm run build` 与 `npm run typecheck` 通过。

## Windows 实机验收

- 候选包：`D:\FlowerMcp-QA.2a9d9bc7\candidate-2\Flower Desktop.exe`
  - 由 `npm run package:windows` 生成；Electron 45.3.2 官方 zip，已用 SHASUMS256 校验。
  - `resources/app.asar` 的 SHA-256：`8ff739df40c9cd07848855ef0f8e4c8bd8968b24a5efc4d36133dcfe07ad1020`。
  - 代码基于 `084246ae` 加本任务的未提交改动。
- 脚本：`apps/desktop/testing/verify-mcp-permissions-windows.mjs`。
  - 通过 `flower-ui-private-desktop.py` 在私有 Win32 桌面运行，使用隔离资料目录和回环模型。
  - MCP 服务是 `testing/fixtures/mcp-echo-server.mjs`，经 `.cmd` 包装启动。
- 证据：`D:\FlowerMcp-QA.2a9d9bc7\evidence-3\`，包括 `MCP权限验收.json` 与四张截图，日志为 `run-3.log`，退出码 0。

| PRD 验收项 | 结果 |
|---|---|
| 工作区 `.mcp.json` 确认信任前不启动任何进程，会话中有提示 | 通过：未生成进程号文件 |
| 四档权限，键盘可选 | 通过：只读 / 请求批准 / 自动编辑 / 完全访问 |
| 资料目录里看不到 MCP 密钥明文 | 通过：`mcp-servers.json` 不含环境变量值（DPAPI 加密） |
| Windows 下 `.cmd` 启动的 stdio 服务可以连接 | 通过：列出 echo、write_note 两个工具 |
| 自动编辑档下 MCP 调用询问；「始终允许」后同一工作区不再询问 | 通过：授权范围用键盘选择，用 Enter 批准 |
| 在规则页删除规则后恢复询问 | 通过：删除后，工作区服务的首次调用再次询问 |
| 信任 `.mcp.json` 后工作区服务可用 | 通过 |
| 浅色宽窗与 660 像素深色 | 通过：见截图 |
| 退出应用后没有残留的 MCP stdio 进程 | 通过：cmd.exe 之下的两个 node 子进程都已结束 |

## 未在实机覆盖的项

- 联网搜索预设需要真实的 Exa、Tavily 或 Brave Key，列为上线后验证：用户提供 Key 后，在正式版中执行一次联网搜索。
- OAuth 登录在 Linux 上用本地模拟授权服务器验证。Windows 下的浏览器登录与系统代理需要真实的远程服务，同样列为上线后验证。
- 拒绝规则在完全访问下仍生效、HTTP 服务、导入，由 Linux 端到端与单元测试覆盖。

## 最终复验（Check-All 修复后）

- `cd apps/desktop && npm test`：184 项，182 通过，0 失败，2 项 Windows 专用测试在 Linux 上跳过。
- `npx biome check apps/desktop` 通过；根目录 `npm run typecheck` 通过。
- Windows 验收脚本在 `evidence-3` 运行后只做过 Biome 格式化，行为不变；D 盘副本已同步为格式化后的版本。
