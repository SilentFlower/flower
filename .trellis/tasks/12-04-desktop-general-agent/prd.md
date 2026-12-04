# Flower Desktop 通用 Agent：MCP、权限规则与编辑命令工具

## Goal

Flower Desktop 从「文档核对、交付报告」扩展为通用桌面 Agent。模型可以调用用户接入的 MCP 工具，在工作区内编辑文件、执行命令。用户通过四档权限和按工作区保存的规则，决定哪些操作自动放行、哪些先询问、哪些一律拒绝。

推进顺序（2026-12-04 用户确认）：先做 MCP 与权限规则，再做编辑与命令工具。

## Background

- 对照来源：[Cindy/QoneAgent 差距盘点](../11-24-flower-v2-desktop-ux/research/cindy-qone-ux-gap.md)，以及 2026-12-04 的重新盘点。Cindy 与 Qone 都有命令执行、通用编辑、联网和 MCP，Flower 都没有。
- 现有 Agent 工具只有 `list_workspace`、`read_text_file`、`inspect_excel`、`analyze_excel`、`write_report`（`apps/desktop/workbench/workspace.mjs:835-900`），外加结构化提问、子代理派发和本地扩展（`worker.mjs:433-438`）。
- 现有权限是会话级三档 `read` / `ask` / `auto`，界面名为「只读 / 请求批准 / 帮我批准」（`index.html:639-645`）。未设置的旧会话按 `auto` 处理（`main.mjs:110-111`）。
- 写入审批只认报告与分析两组固定文件名（`main.mjs:761-768`），审批卡文案是「允许生成文件？…仅限本次生成」（`index.html:215-223`）。没有可持久保存的规则。
- 本轮变更账本只认 `Flower-分析-*` 目录下新建的产物，撤销依据是原路径此前不存在（`turn-changes.mjs:30-45`）。
- 工作区支持 Windows 本机目录和 WSL 共享目录。Git 与终端面板已经通过 `wsl.exe --distribution <发行版> --cd <Linux 路径>` 进入 WSL（`workspace-git.mjs:14-16`、`native-panels.mjs:29-32`）。
- 现成依赖（仓库 `node_modules` 中已有 1.6.0，Desktop 尚未直接依赖）：
  - `@earendil-works/pi-mcp`：独立 MCP 客户端，支持 stdio、Streamable HTTP、OAuth 回环登录，可校验 `mcpServers` 配置，不支持旧式 SSE。
  - `@earendil-works/pi-coding-agent`：导出 read、write、edit、grep、find、ls、bash、PowerShell 工具工厂，底层操作可以替换。
- Qone 的参照（`/root/project/QoneAgent/apps/agent-runtime/src/permissions.ts`）：
  - 工具默认决策：读、搜索允许；编辑、写入、命令询问。
  - `.ssh`、`.aws`、`.gnupg` 一律拒绝。
  - 显式拒绝优先于模式。显式允许不能越过工作区写入边界。
- 调研：[Flower 接入点](research/flower-integration-points.md)、[pi 工具与 MCP](research/pi-tools-and-mcp.md)。
- 现成依赖的取舍：`pi-mcp` 直接采用；`pi-coding-agent` 不引入，文件工具在 Flower 现有路径安全层上实现（原因见 pi 工具与 MCP 调研第 1 节）。

## Decisions

- D1 权限分四档（2026-12-04 用户确认）。旧会话仍按「自动编辑」处理，升级后不会自动执行命令。
  - 只读：只能读取和搜索；编辑、命令、MCP 工具不可用。
  - 请求批准：编辑、命令、MCP 工具每次询问。审批卡可选「仅本次 / 本会话允许 / 始终允许」。
  - 自动编辑：工作区内编辑自动放行；命令和 MCP 工具仍然询问，已有允许规则的除外。
  - 完全访问（新增）：全部自动放行，包括命令和工作区外写入。
- D2「始终允许」规则按工作区保存，只在该工作区生效（2026-12-04 用户确认）。命令按前缀记，允许 `npm test` 不等于允许所有命令；MCP 按单个工具记。设置页可查看和删除。
- D3 MCP 首版范围（2026-12-04 用户确认）：
  - 基础部分：设置页新增「MCP」，全局维护服务列表；可粘贴 `mcpServers` JSON 或填表添加；传输支持 stdio 和 Streamable HTTP；可启停，显示连接状态和工具列表；工具调用按 D1、D2 审批。
  - OAuth 登录：远程服务通过浏览器登录，凭据由 Flower 保存。
  - 联网搜索预设：Exa、Tavily、Brave 等模板，用户只需填 Key。
  - 一键导入 Claude Code、Cursor 等本机已有的 MCP 配置。
  - 读取工作区 `.mcp.json`：首次使用该工作区的配置前需用户确认信任。仓库可能自带任意启动命令，未确认前不启动。
- D4 命令工具首版支持后台长命令（2026-12-04 用户确认）。开发服务器、watch 等命令可挂到后台；模型可读取输出、停止命令；右栏「后台任务」面板可查看和停止；退出应用时一并结束。前台命令有超时并可取消。
- D5 编辑工具改动现有文件可撤销（2026-12-04 用户确认）：
  - 编辑和写入工具改动现有文件前先保存原内容快照。
  - 「本轮变更」卡片和「回到此处」都能恢复原内容。
  - 用户之后手动改过的文件跳过恢复并提示，沿用现有保护手动修改的规则。
  - 命令造成的改动不进账本，变更卡注明这一点。
  - 快照按会话保存，删除会话时清理。
- D6 子代理按角色使用新工具（2026-12-04 用户确认）：
  - 调研、核对角色：读取、搜索，以及服务自己标为只读（`readOnlyHint`）的 MCP 工具。
  - 执行角色：编辑、命令和全部 MCP 工具，按父会话的权限档和规则审批，审批卡显示在父会话，沿用现有子代理写入审批。
  - 角色说明从「分析报告」扩展到通用任务。
- D7 第三档界面名由「帮我批准」改为「自动编辑」（2026-12-04 用户确认）。原名字面像「全部替我批准」，加入命令和 MCP 后会和「完全访问」混淆。内部取值仍为 `auto`，存储不变。说明文案：「工作区内编辑自动批准，命令和 MCP 仍会询问」。

## Child Tasks

| 子任务 | 交付 | 依赖 |
|---|---|---|
| [MCP 与权限规则](../12-04-desktop-mcp-permissions/prd.md) | 四档权限与规则引擎、通用审批卡、规则管理页；MCP 服务管理、OAuth、预设、导入、`.mcp.json` 信任与工具接入 | 无 |
| [编辑与命令工具](../12-04-desktop-edit-command-tools/prd.md) | 工作区读取、搜索、编辑、写入工具；前台与后台命令；写前快照与撤销；子代理角色扩展 | MCP 与权限规则子任务的权限引擎和审批卡 |

## Cross-Child Requirements

以下默认规则由规划方提出，在 Brief 中请用户复核：

- 凭据目录（`.ssh`、`.aws`、`.gnupg` 等）在任何档位都拒绝读写，包括完全访问。
- 工作区外的读取和写入，除完全访问外都先询问。
- 权限是审批关口，不是系统沙箱：命令一旦获批，它能做的事不受 Flower 限制。完全访问档和命令审批卡要写明这一点。
- 「本会话允许」随会话保存，只在该会话生效；「始终允许」按 D2 保存到工作区。
- 运行中不能改权限档，沿用现有「任务结束后可更改本会话权限」。
- 自动化任务和侧边追问沿用现有权限行为：自动化遇到审批时等待；侧边追问保持只读。

## Cross-Child Acceptance

- [ ] 升级后，旧会话的权限档仍为「自动编辑」，命令和 MCP 工具调用仍会询问。
- [ ] 在 Windows 实机上，同一个工作区里依次完成：
  - 接入一个 stdio MCP 和一个 HTTP MCP，模型成功调用两者的工具。
  - 编辑一个已有文件，再从变更卡撤销，恢复原内容。
  - 用 PowerShell 跑一次前台命令，再在后台启动一个本地 HTTP 服务；读取它的输出，然后从右栏停止。
- [ ] 在「请求批准」档下对命令选择「始终允许」后，同一工作区里同前缀的命令不再询问，另一个工作区仍会询问。
- [ ] WSL 工作区中命令在 Linux 侧执行，编辑和撤销同样生效。
- [ ] 退出应用后，没有残留的后台命令或 MCP stdio 进程。
- [ ] Desktop 全仓测试、类型检查与 Biome 检查通过。

## Out of Scope

- SSH 远程执行、Agent 操控内置浏览器、媒体生成（2026-12-04 差距盘点中列为大改动，不跟进）。
- 多协议模型服务商（Anthropic、Gemini、Responses）、Goal 模式、记忆、计划模式另行立项。
- MCP 工具的延迟加载（tool_search）和 MCP 资源、提示词、采样能力。
- 企业分支 `v2-company` 是否启用这些能力，在合入企业分支时另行决定。
