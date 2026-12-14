# 设计：Desktop 子代理可配置

## 1. 边界

| 层 | 本项改动 |
| --- | --- |
| `packages/agent-runtime` | 子代理策略加两个可选开关：`report`（子会话的汇报工具与送达）、`workflow`（批次内 `id`/`after` 依赖调度）。不开时行为与事件序列不变。 |
| `workbench/agents.mjs`（新） | 角色目录：内置、个人、工作区三处来源，Claude Code 格式读写，Flower 侧设置（启停、模型、内置提示词覆盖）与运行策略。Main 与 worker 各一个实例，同技能。 |
| `workbench/agent-sources.mjs`（新）或扩展 `skill-sources.mjs` | 扫描 Claude Code 的 `~/.claude/agents/*.md` 与插件 `agents/`（含 WSL）。优先复用 `skill-sources.mjs` 的发行版与主目录发现，只加 `agents` 目录扫描。 |
| `main.mjs`、`runtime-host.mjs`、`gateway` 接线 | 模型目录下发 worker；`model` 帧可带 `modelRef`，Main 按服务商与模型另开模型流、按实际模型记账；角色管理 IPC；提交带 `agent` 时校验。 |
| `worker.mjs` | 子代理策略与授权改为读角色目录；按角色给工具、提示词与模型；点名说明；开启 `report`、`workflow`。 |
| 渲染层 | 「技能与扩展」页「子代理」筛选、角色表单、运行策略；「@」角色分组与输入框标签；子代理卡片显示角色名、模型、汇报与等待前置。 |

不改：权限档与审批流程、变更账本归属、计划模式与目标模式的规则、侧边追问。

## 2. 角色目录（`agents.mjs`）

### 2.1 存储

```
<资料>/local-workbench/agents/
  index.json
  <UUID>.md            # 个人角色，Claude Code 格式
```

```js
// index.json
{
	version: 1,
	personal: [{ file: "<UUID>.md", token: "<UUID>", origin?: { source, path } }],
	// key：builtin:<name>、personal:<file>、project:<workspaceId>:<file>
	settings: { [key]: { enabled?: false, model?: { serviceId, modelId }, prompt?: string /* 仅内置 */ } },
	runtime: { maxConcurrent: 1..4 /* 缺省 4 */, timeoutMinutes: 10 | 30 | 60 | 120 /* 缺省 30 */, background: boolean /* 缺省 true */ },
}
```

- 个人角色文件名用 UUID，改名不动文件；`name` 每次从文件读。
- 工作区角色：`<root>/.claude/agents/*.md` 实时读，最多 50 个文件、每个 ≤ 256 KiB、UTF-8 普通文件（链接不读）。按 `workspace.id` 缓存，签名同技能（目录、排序后的文件名、各文件 `[修改时间, 大小]`；WSL 经助手取签名）。
- 内置：`scout`、`reviewer`、`worker` 的说明、提示词、可写在代码里，显示名调研、核对、执行。

### 2.2 解析与写回

- 读：YAML 头 `name`（规范名：小写英文、数字、连字符，≤64）、`description`（≤1024，非空）、`tools`（逗号分隔字符串或数组，可缺）、`disallowedTools`（可缺）；正文为提示词（非空，≤16000 字）。其余字段忽略。
- 工具范围换算（D5）：

```js
const writeTools = ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"];
scope = tools === undefined
	? { write: true, web: true, mcp: true }
	: { write: tools.some((t) => writeTools.includes(t)), web: tools.some((t) => t === "WebFetch" || t === "WebSearch"), mcp: tools.some((t) => t.startsWith("mcp__")) };
if (disallowed.some((t) => writeTools.includes(t))) scope.write = false;
```

- 写（新建、编辑）：保留原文件里不认识的 YAML 字段，只更新 `name`、`description`、`tools` 与正文；`tools` 按范围写 `Read, Grep, Glob` [+ `Edit, Write, Bash`] [+ `WebFetch, WebSearch`] [+ `mcp__*`]。工作区文件写前 `checkRoot`，建好 `.claude/agents` 后用 `workspaceDirectory` 核对，先写临时文件再改名。

### 2.3 合并

- 顺序：工作区 → 个人 → 内置，同名先到先得；停用与无法读取的不参与。被覆盖的带 `shadowedBy`。
- `PublicAgent`：`{ ref, name, label /* 内置为中文名，其余同 name */, description, place: "builtin" | "personal" | "project", enabled, scope: { write, web, mcp }, model?: { serviceId, modelId, missing?: true }, prompt? /* detail 才带 */, promptOverridden?, shadowedBy?, origin?, error? }`。
- `ref` 为 `<place>:<file 或 name>`，界面与 IPC 按 `ref` 指定；模型与授权按 `name` 取生效条目。
- `effective(workspace, { readOnly? })`：生效且启用的角色，按名称排序，最多 30 个（超出的不交给模型，管理页提示）；`readOnly` 时只留只读角色（计划消息）。
- 令牌：同技能，个人为 UUID（编辑与启停时更换），工作区为 `sha256("project:<workspaceId>:<file>")` 前 32 位，内置为 `sha256("builtin:<name>")` 前 32 位。点名记录保存 `{ name, token }`，提交时复核。

### 2.4 运行策略

`runtime` 换成运行时策略：`limits: { maxConcurrent, timeoutSeconds: timeoutMinutes * 60 }`，`modes` 去掉 `background`（关时）。运行时只接受调低，`maxConcurrent` 上限 4 与运行时缺省一致。

## 3. 模型

### 3.1 下发

- Main 在现有 `configure` 帧上加 `models`：模型库里每个服务商的每个模型，键为 `serviceId/modelId`，值为 `runtimeSelection({ ...service, modelId })` 得到的非敏感描述与推理档位（不含 Key、地址）。模型库变化时与现在一样重发 `configure`。
- worker 在子会话授权时：角色设了模型且 `models` 里有 → 用该描述；没有 → 用当前模型，并在子代理记录上标 `modelFallback`（卡片显示「所选模型已不存在，改用当前模型」）。

### 3.2 发请求

- `streamModel` 的 `model` 帧加 `modelRef`（子会话且不是当前模型时）。
- `runtime-host` 透传；Main 的 `gateway` 收到 `modelRef` 时按 `findService(library, serviceId)` 取服务、换成该模型，`openModelStream({ settings, model, reasoning })`；自带搜索按该服务判断。
- 记账：`usageSource` 改为按本次实际服务与模型生成，`recordUsage` 不变（子会话仍计入父请求）。
- 模型库在运行中不能改（`requireModelChange`），所以一次运行内引用稳定。

## 4. worker

- `subagentPolicy(scope, plan, workspace)`：`roles` 取 `agents.effective(workspace, { readOnly: plan })` 的 `{ name, description }`（内置描述沿用现在的中文说明）；`limits`、`modes` 来自运行策略；`fork: true`；`report: true`；`workflow: true`。
- 授权（`scope.parent`）：按 `scope.parent.role` 找生效角色，找不到按无权限处理（同现在）。
  - `readOnly = 会话只读 || !role.scope.write`；`web` 为假时不给 `read_web_page`、`web_search`；`mcp` 为假时不给 MCP 工具（只读角色仍只给标为只读的）。
  - 提示词：`subagentPrompt` + 角色提示词（内置有覆盖时用覆盖）。
  - 模型：见 3.1。
- 点名：提交帧带 `agent: { name, token }` 时，worker 在本轮首条用户消息后附「【用户指定子代理】本条消息请派「<name>」子代理完成：把用户的要求整理成完整任务交给它，必要时附上需要的上下文；不要自己完成。【指定结束】」，只改出站副本，与技能注入同一位置。
- 授权时复核点名：角色已不存在、已停用或计划消息点了可写角色时，提交被拒（Main 先校验，见 5）。

## 5. Main 与 IPC

```js
// preload
listAgents(id?) → { agents, runtime, notice? }      agentDetail(id?, ref)
createAgent(id?, "personal" | "workspace", input)   updateAgent(id?, ref, input)
enableAgent(id?, ref, enabled)   removeAgent(id?, ref)   copyAgentToPersonal(id, ref)   resetAgentPrompt(ref)
setAgentRuntime(input)   claudeAgentPreview()   importClaudeAgents(keys /* ≤200 */)
composerAgents(id)                                  // 「@」用：生效且启用，计划草稿只给只读
// input：{ name, description, prompt, scope: { write, web, mcp }, model?: { serviceId, modelId } | null }
```

- 提交（`submit`、排队、重发、编辑重发）：`agent` 只收 `{ name }`，Main 按当前工作区解析生效角色并补 `token`；计划消息只能点只读角色；侧边追问不收。请求记录保存 `agent: { name, label }`，历史与原话显示用。
- 进出管理页的 `managementchange` 同时清掉「@」角色缓存。

## 6. 运行时（`packages/agent-runtime/src/subagents.ts`）

### 6.1 中途汇报（`policy.report === true`）

- 子会话授权时运行时追加工具 `report_to_parent`：`{ message: string ≤ 4000, kind?: "progress" | "question" }`，每个子代理每次运行最多 20 次，超出返回错误。
- 记录：`SubagentRecord.reports?: { id, kind, text, at, delivered: boolean }[]`（最多保留 50 条），随父快照提交。不新增事件种类：汇报工具调用本身产生带 `parent` 的 `tool_started`/`tool_result` 事件；渲染层 `receiveSubagent`（`renderer.js:2262`）现在对工具事件只重绘，改为 `report_to_parent` 的 `tool_result` 时也 `scheduleSubagents(parent)` 重新读取列表。
- 送达：
  - 父请求正在运行：经父执行体的 `steer` 送入一条 `flowerSubagentReport` 消息（与 `flowerSubagentResult` 同样只给模型，`context-window` 同样处理），在父会话下一次调用模型前生效；送入即标 `delivered`。
  - 父会话空闲：下次请求开头与未送达结果一起，放在同一条回送消息里，请求成功提交后标 `delivered`。
- 回执：送入时返回「已送达主代理」，否则「已记录，主代理下次处理时会看到」。

### 6.2 工作流（`policy.workflow === true`）

- `tasks[]` 每项可带 `id`（≤32，字母数字与连字符）与 `after: string[]`（同批 `id`）。校验：`id` 唯一、引用存在、无环、只在 `tasks` 里用，否则整批拒绝，不创建子会话。
- 调度：没有 `after` 的先排队（受同时运行上限）；某步的前置全部成功后才开始，任务正文后附「【前置步骤结果】」与各前置的结果（每段沿用 `maxResultChars`，合计不超过 `maxTotalResultChars`）。任一前置以非成功结束时，该步直接记为 `failed`，原因「前置步骤「<标题>」未完成，未运行」，并继续传给依赖它的步骤。
- 记录：`SubagentRecord.after?: string[]`、`stepId?`；排队中且有未完成前置的，界面显示「等待前置步骤」。
- 超时：整批一个 `timeoutSeconds`，从派发起算。前台方式等整批结束；`async`、`background` 同现在。
- 重启：未开始的步骤与其他排队子代理一样标 `interrupted`；续跑时按当时已有的前置结果重新组装，前置不是成功则拒绝并说明。

### 6.3 兼容

- 两个开关缺省关闭，企业 sidecar 不传就不变；`dual-host` 事件序列不变。
- 规格 `.trellis/spec/agent-runtime/backend/subagents.md` 同步签名、契约、错误矩阵与测试。

## 7. 渲染层

- 「技能与扩展」页：
  - 类型筛选加「子代理」；行显示名称（内置为中文名）、说明首行、来源（内置、个人、工作区）、范围（只读或可写 · 联网 · MCP）、模型（跟随主会话或「服务商 · 模型」，缺失时标出）、启停；被覆盖的标「被工作区覆盖」等。
  - 「新建」菜单加「新建子代理」；表单（`ui/agent-editor.js`，沿用 `skill-editor` 的结构与样式）：名称、说明、提示词、模型下拉、工具范围（只读、可写单选，联网、MCP 复选）、存放位置（个人、当前工作区）。内置角色的表单只开提示词与模型，带「恢复默认」。
  - 「从 Claude Code 导入」预览同时列技能与子代理，按类型分组。
  - 筛选为「子代理」时页尾显示「运行策略」：同时运行（1–4）、单批超时（10、30、60、120 分钟）、允许后台运行（开关），保存即生效。
- 输入框：
  - `mentionSource` 扩成两组：「子代理」在前（按名称、说明包含匹配，缓存与读取方式同「/」菜单的技能，不挡文件结果），「文件」在后。
  - 选中角色显示 `#composer-agent` 标签（同 `#composer-skill`），可移除；计划开关打开时只留只读角色并移除不符的标签；侧边追问不列。
  - 用户消息气泡与排队项显示「@ <名称>」。
- 子代理卡片（`ui/subagents.js`）：角色名改为从目录取（内置仍是中文名），模型不同时显示模型；`reports` 列为「汇报」行（提问标「提问」）；排队且有未完成前置的显示「等待前置步骤」。

## 8. 测试与验收

- 运行时：`test/subagents.test.ts` 补汇报（运行中送达、空闲时随下次请求、次数上限、不开时没有工具）与工作流（依赖顺序、并行、前置失败、环与重复 `id` 拒绝、结果拼接上限、重启续跑）。`dual-host` 不改即通过。
- Desktop 单测：`agents.test.mjs`（解析与换算、写回保留未知字段、合并与覆盖、缓存签名、令牌、运行策略换算、名称与长度校验）；模型引用与记账；点名校验。
- 集成：`subagent-config-desktop.test.mjs`（真实 Main、Host、worker 与回环模型：两个服务商模型、自定义角色派出后走所选模型并记账、只读与可写、点名、汇报、工作流、运行策略）。
- Windows：`verify-subagent-config-windows.mjs` 覆盖 AC1–AC8 的界面路径与 WSL 工作区；回归见 `implement.md`。

## 9. 风险与回退

- 跨层面广（运行时、Main、worker、渲染层）。按 `implement.md` 顺序分步提交前先各自跑测试；运行时改动以开关隔离，出问题可只关 Desktop 侧开关回退。
- 工作区 `.claude/agents` 来自仓库，提示词属于不可信数据：只作为子代理的系统提示的一部分，不放宽任何权限；可写仍按父会话权限档审批。
- 角色多时工具说明变长：每个角色说明截到 300 字、最多 30 个。

## 10. 实现中的调整

- **汇报的送达方式**：不用用户插话通道（那会作为用户消息显示在对话里），在执行体上加可选的 `inject`，原生执行为 `agent.steer`，送入带 `reports` 的 `flowerSubagentResult` 消息，只给模型看。运行结束时按收敛后的消息标记已送达，收尾时没进上下文的下次请求开头再送。回执统一为「已发给主代理，继续你的任务；最终结果仍写在最后的回复里。」，不表示已进上下文。
- **工作流的计时**：所有步骤在派发时一起 `start`，有前置的在协程里先等前置的 `idle` 再取并发位。这样超时从派发起算，整批共用一个超时，不另写计时。
- **点名说明**：沿用现有的 `note`（与批准计划、目标进度同一条路，附在本条消息后只交给模型），没有另做出站副本注入。
- **不用令牌**：点名按名称在 Main 提交时与 worker 发出时各核对一次，不另存令牌。
- **「恢复默认」**：不设单独的接口，把缺省提示词填回表单，保存时与缺省相同即删除覆盖。
- **模型回退**：不在子代理记录上另存回退标记；所选模型不在模型库里时，worker 改用当前模型，管理页在该角色上标「已不存在，改用当前模型」。子代理卡片不显示模型。
- **`disallowedTools`**：列了联网或 MCP 类工具时同样整类关闭，与写入类一致，宁可少给。
- **Main 侧的点名报错**：区分「所点名的子代理未启用或已失效」与「计划模式下只能点名只读的子代理」，不存在的角色不报成计划模式。
- **`listCache`**：「/」菜单读技能的按工作区缓存抽成 `agentUI` 内的 `listCache`，「@」读子代理共用，既有「/」测试不改即通过。
