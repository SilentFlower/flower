# Research: Flower Desktop 接入点地图（MCP / 权限规则 / 编辑命令工具）

- **Query**: 为「通用 Agent：MCP、四档权限与规则、编辑与命令工具、写前快照与撤销、子代理按角色使用新工具」技术设计梳理 Flower Desktop 现有接入点
- **Scope**: internal（只读调研 `apps/desktop/`、`packages/agent-runtime/`、`.trellis/spec/`）
- **Date**: 2026-12-04
- **说明**: 行号基于分支 `v2`、提交 `084246ae` 时的工作区快照。所有路径相对仓库根目录。

## 1. 工具如何交给运行时

### 1.1 进程拓扑（先看清工具跑在哪）

| 位置 | 说明 |
|---|---|
| `apps/desktop/workbench/runtime-host.mjs:12-31` | Main 用 Electron `utilityProcess.fork` 启动 `worker.mjs`（`serviceName: "Flower Desktop Runtime"`，`stdio: "ignore"`）。 |
| `apps/desktop/workbench/runtime-host.mjs:24-26` | **worker 的环境变量被裁剪为仅 `SystemRoot/windir/TEMP/TMP`**（正则 `/^(systemroot\|windir\|temp\|tmp)$/i`）。没有 `PATH`、`USERPROFILE`、`APPDATA`、代理变量。若命令工具或 MCP stdio 在 worker 内 spawn，需要自行补环境。 |
| `apps/desktop/workbench/runtime-host.mjs:102-115` | Main→worker 的 `call(type, fields, timeoutMs=20000)`，超时即判定 worker 失联并 `close()`+`onExit()`。新增长耗时 IPC（如 MCP 连接、读后台输出）若走 `call` 要注意 20 秒上限。 |
| `apps/desktop/workbench/worker.mjs:15-17` | worker 通过 `process.parentPort.postMessage({protocol:1, ...frame})` 回送，消息用 `kind` 区分；Main→worker 用 `type` 区分（`worker.mjs:599-728`）。 |
| `apps/desktop/workbench/native-panels.mjs:14-49` | 终端面板的 node-pty 在 **Main 进程**内 spawn（不是 worker），且 env 取 Main 的 `process.env` 去掉 `ELECTRON_/NODE_OPTIONS/NODE_PATH/FLOWER_`（`:16-18`）。 |

### 1.2 worker 的 authorize 回调（`apps/desktop/workbench/worker.mjs:359-446`）

- 入口：`createAgentRuntime({ host: "flower-desktop", store, async authorize(scope) {...} })`（`worker.mjs:359-362`）。运行时在**接收请求**和**启动运行**时各调一次 authorize（`packages/agent-runtime/src/types.ts:372-377` 注释），子会话也走同一个回调。
- 归属判定（`worker.mjs:363-369`）：
  - `owner = scope.parent?.sessionId ?? scope.sessionId`：子会话沿父会话取工作区。
  - `role = scope.parent && subagentRoles.get(scope.parent.role)`；角色表 `subagentRoles` 在 `worker.mjs:31-57`，三角色 `scout`（调研）/`reviewer`（核对）/`worker`（执行），只有 `worker.write === true`。
  - `readOnly = readOnlySessions.has(owner) || (scope.parent !== undefined && !role?.write)`（`:367`）——侧边追问会话和非执行角色子代理都是只读。
  - 子会话角色未知时返回 `undefined`（无授权，`:369`）。
- 未配置模型时返回只含 `workspaceId` 与抛错的 `createExecution`（`:371-378`）。
- 正常返回的 grant 字段（`:380-444`）：`workspaceId`、`model`、`streamFn`（套 `withSelectedSkill` 注入技能资料）、`describeTool`、`readAttachments`、`tools`、`systemPrompt`、可选 `subagents`。
- 工具列表构造（`:389-440`）：
  1. `workspaceTools(workspace, authorizeWrite, resolveInput, beginRecord)`（来自 `workspace.mjs`，**名称是 `workspaceTools`，不是 `createWorkspaceTools`**）。
     - `authorizeWrite`：只读时为 `async () => "read"`，否则 `(plan, signal) => approveWrite(scope.sessionId, workspace.id, plan, signal, scope.parent)`（`:390-393`）。
     - `resolveInput`：把 `attachment:<64hex>` 或附件同名解析为会话附件快照，否则返回 `{workspace, path, label: path}`（`:394-418`）。
     - `beginRecord`：进入写工具时绑定账本写入函数；主会话写本请求，子代理通过 `runtime.listSubagents(owner)` 找到派发它的父请求 `record.requestId` 再写（`:419-431`）。
  2. `.filter(({name}) => !readOnly || name !== "write_report")`（`:433`）——只读裁剪只按工具名去掉 `write_report`；`analyze_excel` 仍保留，只读时其 `createOutputs=true` 由 `authorizeWrite` 返回 `"read"` 拒绝。
  3. `.concat(readOnly || scope.parent ? [] : createQuestionTool(...))`（`:434-437`）——提问工具只给可写主会话。
  4. `.concat(await extensions.tools(workspace).catch(() => []))`（`:438-439`）——**本地扩展工具在只读、子代理（含调研/核对）下也全部提供**，不经 authorizeWrite。
- `systemPrompt: composePrompt(readOnly, await workspaceInstructions(workspace), role)`（`:441`）；`composePrompt` 在 `:103-117`，基础提示 `basePrompt` 在 `:23-24`（目前内容以「文档核对、Excel、write_report」为中心），侧边追问提示 `sidePrompt` `:25-26`，子代理通用提示 `subagentPrompt` `:27-28`，角色提示在 `subagentRoles[*].prompt`。
- 子代理开放范围：`subagentScopes`（`:22`，Map<session, "full"\|"inline">）在 `register` 帧中登记（`:640`）；`subagentPolicy(scope)`（`:124-130`）把角色 `name/description` 交给运行时，`full` 允许 `foreground/async/background`，`inline`（自动化）不含 `background`。`:443` 只有父会话（`!scope.parent`）才带 `subagents`。
- 每次 authorize 都重新构造工具数组（扩展启用状态每次重新读取，`:438` 注释），因此新增的 MCP 工具/命令工具同样可以在这里按「本轮」动态装配。

### 1.3 `workspaceTools` 签名与 authorizeWrite（`apps/desktop/workbench/workspace.mjs`）

- 签名 `workspaceTools(workspace, authorizeWrite, resolveInput = ..., beginRecord)`（`workspace.mjs:820-832`），返回 5 个 pi `AgentTool`：`list_workspace`（`:834-850`）、`read_text_file`（`:851-862`，64 KiB 上限 `textLimit` `:13`，扩展名白名单 `toolReadExtensions` `:26`）、`inspect_excel`（`:863-880`）、`analyze_excel`（`:881-898`）、`write_report`（`:899-910`）。
- 工具返回值统一 `text(result)` → `{content:[{type:"text",text}], details:{}}`（`:617-622`）。
- 审批调用点 `requireWriteApproval(authorizeWrite, plan, signal)`（`:631-637`）：返回 `"read"` 抛「当前会话为只读…」，非 `"allow"` 抛「本次写入未经批准…」。
- 写入计划 `plan` 结构（发给 Host 的就是它）：
  - 报告：`{ input: origin?.label ?? input, directory: "Flower-分析-<uuid>", files: reportFiles }`（`:722-723`，`reportFiles = ["核对报告.md"]` `:25`）。
  - 分析：`{ input: origin.label, directory: stamp, files: analysisFiles }`（`:781-782`，`analysisFiles = ["分析报告.md","汇总.xlsx"]` `:23`）。
- 路径与边界：`relativeParts`（`:166-190`）拒绝绝对路径、`..`、Windows 保留名、`:*?"<>|`、控制字符；`locate`（`:199-215`）`realpath` 后要求在根内且非符号链接，否则「拒绝访问工作区外的文件及链接」。`checkRoot`（`:157-164`）每次复核工作区 dev/ino。WSL 共享目录用 `wslKey`（`:112-116`）把 `\\\\wsl.localhost\\<distro>\\...` 规范成 `/<distro>/...` 并按 POSIX 区分大小写比较（`:117-131`）。
- 工作区对象字段：`{ id, root, name, dev, ino }`（`approveWorkspace` `:148-154`）；**没有单独的 distro/WSL 字段**，WSL 判定靠对 `root` 做正则（`workspace-git.mjs:14-15`、`native-panels.mjs:29-31`）。

### 1.4 工具步骤中文标签（`apps/desktop/workbench/tool-display.mjs`）

- `describeToolCall(toolName, args, attachmentName)`（`tool-display.mjs:23-40`）只生成「展示目标」（target），不生成动作名：
  - `subagent` → `describeSubagent`（`:59-65`，如「派出 N 个子代理」）。
  - `list_workspace` → `directory` 或「工作区」（`:32-35`）。
  - `write_report` → `args.input`（`:36`）。
  - 其余工具一律取 `args.path`（`analyze_excel` 再拼 `· sheet`，`:37-39`）。
- worker 在 grant 里通过 `describeTool: (toolName, args) => describeToolCall(toolName, args, id => attachmentNames.get(owner)?.get(id))` 接入（`worker.mjs:387`）。运行时 `toolTarget()` 截到 120 字符并吞掉异常（`packages/agent-runtime/src/index.ts:871-886`），落到 `ToolStep.target`。
- 动作中文名（「查看目录」「读取文件」…）来自渲染层。需在渲染层查 `toolName → 中文` 映射（见第 2 节后续/渲染层文件）；`AgentTool.label` 字段也有中文（`workspace.mjs:836/853/865/883/901`）但运行时 `ToolStep` 不存 label（`types.ts:208-218`）。
- 测试：`apps/desktop/testing/tool-display.test.mjs`。

### 1.5 本地扩展工具（`apps/desktop/workbench/local-extensions.mjs`）

- `createLocalExtensions(directory)`（`:214`），资料文件 `<资料目录>/local-extensions.json`（`:215`），`schemaVersion:1`、按 `workspaceId` 分条目（`:218-236`），写入走 `writeJson` 串行队列（`:238-249`）。
- `tools(workspace)`（`:394-418`）：只返回该工作区 `enabled` 的条目；工具名 `flower_extension_<id>` 或 `flower_skill_<id>`（`toolName()` `:184-186`）；两类动作 `find-lines/count-lines`（`:27-30`）和 Markdown 技能读取，均为**只读**。执行时内部复用 `workspaceTools(workspace, () => "deny")` 的 `read_text_file`（`:269`），并在执行前后用 `token` 复核启用状态（`:292-305`）。
- 返回值带 `details: result`（`:411-414`）。

### 1.6 运行时类型与是否需要改动（`packages/agent-runtime/src/types.ts`）

- `SessionGrant`（`types.ts:127-152`）：公共字段 `workspaceId`、`describeTool?`、`subagents?`；原生执行分支 `model`、`streamFn`、`tools: readonly AgentTool[]`、`readAttachments?`、`systemPrompt?`；或宿主执行分支 `createExecution(context)`。**工具数组完全由宿主给出，运行时不区分工具种类、不做审批**——新增工具（命令、编辑、MCP）只要是 pi `AgentTool` 即可直接放进 `tools`，审批在工具 `execute` 内部向 Host 请求即可，无需改运行时。
- `SessionScope.parent?: SubagentLink`（`:17-24`、`:29-43`）：子会话授权时可拿到 `role/childId/runId/toolCallId`。
- `SubagentPolicy`（`:67-77`）：`roles/modes/fork/models/limits`；运行时不按角色给工具，「提示词与工具由宿主在授权子会话时按角色装配」（`:45-49`）。
- 运行时构造 pi `Agent`：`createNativeExecution`（`packages/agent-runtime/src/index.ts:811-827`），`tools: [...grant.tools, ...extraTools]`，**未设置 `toolExecution` 与 `beforeToolCall`**；pi-agent-core 默认 `toolExecution = "parallel"`（`node_modules/@earendil-works/pi-agent-core/dist/agent.js:147`）。即同一轮多个工具调用会**并行**执行，可能同时发起多张审批。`AgentTool.executionMode?: "sequential"\|"parallel"` 可按工具覆盖（`pi-agent-core/dist/types.d.ts:438-445`）。
- `AgentTool.execute(toolCallId, params, signal?, onUpdate?)`（`pi-agent-core/dist/types.d.ts:435`）支持 `onUpdate` 增量结果，pi 会发 `tool_execution_update` 事件（`types.d.ts:488`）；但**运行时 `recordProgress` 只处理 `tool_execution_start/end`**（`index.ts:722-735`），`RuntimeEvent` 只有 `tool_started` / `tool_result`（`types.ts:347-365`），`ToolStep` 只有 `toolCallId/toolName/target/startedAt/endedAt/isError`（`types.ts:208-218`）。命令「运行中实时输出最后几行」「退出码」「耗时」无法经现有运行时事件下发；需要新增运行时事件类型，或由 worker 旁路 `send({kind: ...})` 给 Main。
- 工具结果文本：`tool_result` 事件带 `text: getToolText(result)`（`index.ts:725-732`、`:923-935`），全文写入 `record.toolResults`（`:751-757`）并落盘；失败/中断请求还会把每条结果前 2048 字放进 `flowerToolReceipt` 消息（`:888-902`）。命令输出若不在工具内截断，会整段进入会话记录。
- 子代理工具由运行时注入（`index.ts:590-609`），子会话不会再拿到 `subagent` 工具。

### 设计含义

1. 新工具（编辑、命令、MCP）都可以只在 worker 的 `authorize` 中装配进 `tools`，运行时类型无需为「更多工具」改动；角色/只读裁剪沿用 `readOnly`、`role.write` 判定点（`worker.mjs:363-369, 433-440`），但目前只按工具名过滤 `write_report`，需改为按工具类别裁剪；本地扩展目前在只读与子代理下不受裁剪。
2. 命令步骤的实时输出、退出码、耗时不在运行时事件/`ToolStep` 里，要么扩展 `packages/agent-runtime`（新增 `tool_execution_update` 转发与步骤字段），要么 worker 旁路发消息给 Main；默认并行工具执行意味着审批与快照要能处理并发。
3. worker 环境变量被裁成 4 个（`runtime-host.mjs:24-26`），在 worker 内 spawn 命令/MCP stdio 需显式补 `PATH` 等；而终端面板在 Main 里 spawn。进程放在哪个进程（worker 或 Main）决定了退出清理与环境继承的做法。

## 2. 审批通道（主 agent 直接核实）

- worker 侧 `approveWrite(session, workspaceId, plan, signal, link)`（`worker.mjs:160-185`）：生成 `id`，把 `finish` 存进 `writes` Map，发 `{kind:"write", id, session, workspaceId, requestId, runId, ...plan, subagent?}`；取消时发 `cancel-write`。Main 回复经 `write-decision` 帧回到 `writes.get(id)`（`worker.mjs:617-618`）。
- runtime-host 转发：`case "write"` → `writeRequest(frame)`，`case "cancel-write"` → abort（`runtime-host.mjs:178-183`）；提问卡走同构的 `question`/`cancel-question`（`:184-189`），模型请求走 `model`/`cancel-model`（`:172-177`）。**新增审批、命令、MCP 调用都可以沿用「worker 发帧 → host 回调 Main → 结果回帧」这一模式。**
- Main 裁决 `authorizeWrite(frame, signal)`（`main.mjs:742-792`）：校验 id/runId/当前运行、`Flower-分析-<uuid>` 目录与固定文件名组；子代理按父会话裁决且审批挂父会话（`:756-760`）；`read`→`"read"`、`auto`→`"allow"`（`:768-769`）；`ask` 时放入 `approvals` Map，`announce()` 推给渲染层，`remind()` 发提醒。由 `host` 创建时传入（`main.mjs:965`）。
- 渲染层：`preload.cjs:14,16` 暴露 `setWriteMode`、`decideWrite`；IPC `decide-write`（`main.mjs:1242-1251`）只接受当前选中会话的审批。审批卡渲染在 `renderer.js:1363-1401`，标题区分子代理来源，同一时刻只展示一张（`next.writeApproval`）。
- 权限档：`writeModes = new Set(["read","ask","auto"])`，`storedWriteMode` 未设置→`auto`、未知值→`read`（`main.mjs:110-111`）；修改走 `set-write-mode`（`main.mjs:1216-1235`），运行中由 `writeModeBusy` 禁用（`main.mjs:331`、`renderer.js:1357-1359`）。草稿有 `draftWriteMode`。自动化计划自带 `writeMode`（`automation.mjs:28-67`，界面默认 `read`，`ui/workbench-automation.js:181`）。撤销与回退也读 `writeMode`（`main.mjs:2111-2192`）。
- 工具步骤中文动作映射在 `ui/agent.js:33` 起（如 `list_workspace: ["正在查看","已查看","查看","个目录"]`）。

### 设计含义

1. 权限引擎放在 Main：权限档、会话允许、工作区规则都由 Main 持有，`authorizeWrite` 泛化为 `authorizeTool`，worker 只提交「类别 + 摘要」。
2. 未知权限档回落为 `read`，降级安装后「完全访问」会话自动变只读，兼容方向安全。
3. 审批卡目前单张展示；并行工具调用会产生多张待批，需要排队展示或把需审批的工具设为顺序执行。

## 3. 设置与密钥存储

- 模型密钥在 Main 用 Electron `safeStorage` 加密保存，`basic_text` 后端视为不可加密（`model-library.mjs:41-42,90-124`）；模型 HTTP 请求由 Main 的 gateway 发出，worker 通过 `model` 帧请求（`runtime-host.mjs:117-123`），**worker 拿不到任何密钥**。更新器也用同样的加密（`desktop-update.mjs:364,406`）。
- 设置页分栏是 `data-setting` 按钮 + 对应面板（`index.html:345-351`）：模型与服务商、外观、全局指令、应用更新。

### 设计含义

1. MCP 客户端放在 Main：密钥、OAuth 令牌不出 Main，与模型密钥一致；HTTP 传输可注入 Electron `net.fetch` 走系统代理。
2. 新增「MCP」「权限规则」两个 `data-setting` 分栏，沿用管理页布局。

## 4. 后台任务面板

- `background-tasks.mjs` 汇总两类行：会话请求（`summarizeBackground` `:22-35`）与后台子代理（`summarizeSubagents` `:75-91`，`kind:"subagent"`）；`mergeSubagents` 把待批映射为 `waiting-write`（`:97-108`）；`recentBackground` 运行中优先、最多 80 条（`:113-125`）。
- 渲染层 `ui/background-tasks.js` 按 `kind` 区分展示，可取消的条目调用 `cancelAutomation` 或 `cancelBackgroundTask`（`:57,88-105`）。

### 设计含义

新增 `kind:"shell"` 行，数据直接来自 Main 的后台命令注册表，复用取消按钮作「停止」，另加最近输出摘录。

## 5. 变更账本与回退

- 账本：`<资料目录>/turn-changes/<session>/<request>/<uuid>.json`，记录 `{workspaceId, receipt}`；`receipt` 固定为 `Flower-分析-<uuid>` 目录下报告或分析两组文件，每个文件带 `sha256` 与 `identity{dev,ino,size,mtimeMs,ctimeMs}`（`turn-changes.mjs:30-45`、`workspace.mjs:948-1000`）。
- 撤销 `undoGeneratedOutputs`：核对整组未变后，把目录整体 `rename` 进工作区内随机恢复目录（不删除），失败或被改动返回 `changed`（`workspace.mjs:1035-1080`）。`inspectGeneratedOutputs` 区分 ready/undone/changed（`:1016-1027`）。
- 撤销与回到此处由 Main 发起，只读会话或工作区有运行中任务时不可撤销（`main.mjs:2111-2192`）。

### 设计含义

账本新增记录类型（编辑现有文件、新建文件），沿用「先核对身份和哈希、原内容留在可恢复位置」的原则；旧记录按原逻辑处理，新记录带 `kind` 区分。

## 6. 生命周期

- 退出：`before-quit` 置位，`will-quit` 中销毁托盘、关闭自动化、`host.close()`、处理更新交接（`main.mjs:2895-2928`）。关闭到托盘不触发退出。
- 终端面板 node-pty 在 Main 中 spawn，换会话或关闭时 `pty.kill()`（`native-panels.mjs:107,310`）。Windows 下 PowerShell 5.1、WSL 经 `wsl.exe --distribution --cd`、其他平台 `/bin/sh -i`（`native-panels.mjs:25-48`）。

### 设计含义

后台命令与 MCP stdio 进程由 Main 持有，在 `will-quit` 统一结束；Windows 需按进程树结束（`taskkill /T /F`），否则 `npx` 等会留下子进程。

## 7. 自动化与侧边追问

- 自动化计划自带 `writeMode`，运行时把会话登记为该档（`main.mjs:621`）；遇到审批与普通会话一样等待。
- 侧边追问以 `readOnly: true` 注册（`main.mjs:1466`），worker 侧 `readOnlySessions` 让其只拿只读工具（`worker.mjs:367,639`）。

## 8. 测试与验收惯例

- 单元/集成测试：`apps/desktop/testing/*.test.mjs`（`node --test`），已有 `turn-changes`、`subagents`、`automation`、`local-extensions`、`tool-display`、`native-panels`、`workbench` 等；`desktop-harness.mjs`、`mock-model.mjs` 提供宿主与回环模型。
- Windows 实机脚本：`verify-*-windows.mjs`，与本任务最相关的是 `verify-write-permission-windows.mjs`、`verify-wsl-workspace-windows.mjs`、`verify-subagents-windows.mjs`、`verify-workbench-automation-windows.mjs`。
- 规范：`.trellis/spec/flower-desktop/frontend/workbench-contracts.md`（主区工具与统一技能扩展目录 `:495-503`、子代理接入 `:506` 起）；运行时子代理 `.trellis/spec/agent-runtime/backend/subagents.md`。
