# 子代理可配置角色与工作流

## Scenario: 子代理可配置：角色目录、模型、点名、汇报与工作流

### 1. Scope / Trigger

- 触发：改动 `workbench/agents.mjs`，worker 的 `subagentPolicy`/`roleDeclaration`/`modelChoices`/`agentNote`/授权中的角色与 `route`，Main 的 `modelFor`/`modelChoices`/`gateway` 的 `modelRef`、角色 IPC 与提交的 `agent`，`session-queue.mjs` 的 `agent`，或渲染层 `ui/agent-editor.js`、技能页「子代理」筛选、`mentionSource` 的 `agents`、`#composer-agent`、子代理卡片的汇报与等待。
- 原因：角色从写死的三个变成跨 Main、worker、渲染层与运行时的可配置目录，模型请求可按角色另选服务商；运行时侧的汇报与工作流契约见 `.trellis/spec/agent-runtime/backend/subagents.md`。
- 2026-12-15 起（伙伴任务，父任务 D5）Flower 里不再新建、编辑个人与工作区角色，也不从 Claude Code 导入 agent：常驻、可配置的「人」放在伙伴里（见「伙伴」）。内置三个角色只能改模型，提示词只读；0.1.14 留下的个人角色与内置提示词覆盖照常生效，个人角色可停用、删除，覆盖可恢复默认。

### 2. Signatures

```js
// agents.mjs：createAgents({ directory /* <资料>/local-workbench */ })，Main 与 worker 各一份
list(workspace?) → { agents: PublicAgent[], runtime }   detail(workspace?, ref) → PublicAgent & { prompt, defaultPrompt?, location }
effective(workspace?, { readOnly? }) → [{ name, label, description, prompt, scope, model?, place }]   // 生效且启用，最多 30 个
update(workspace?, ref, { model: { serviceId, modelId } | null, resetPrompt?: boolean })   // 只收内置角色
setEnabled(workspace?, ref, enabled) / remove(workspace?, ref /* 只限个人角色 */) / setRuntime(input)
current(workspace?) → { roles /* 同 effective */, runtime }   // 一次读 index.json，worker 每次授权用
parseAgent(markdown) / toolScope(tools, disallowed?) / agentRuntime(value)
builtinAgents /* scout 调研、reviewer 核对、worker 执行 */   defaultAgentRuntime = { maxConcurrent: 4, timeoutMinutes: 30, background: true }
// 已删除：create、copyToPersonal、syncFrom、syncState、toolsText；skill-sources.mjs 的 agentPreview 与 agent 文件扫描
// PublicAgent：{ kind: "agent", ref: "<place>:<file 或 name>", name, label, description, place: "builtin"|"personal"|"project",
//   enabled, scope, model?: { serviceId, modelId, missing?: true /* Main 补 */ }, promptOverridden?, shadowedBy?, origin?: { source }, error? }
// preload
listAgents(id?) / agentDetail(id?, ref) / composerAgents(id) → [{ name, label, description, write }]
updateAgent(id?, ref, { model, resetPrompt? }) / enableAgent(id?, ref, enabled)
removeAgent(id?, ref) / setAgentRuntime({ maxConcurrent, timeoutMinutes, background })
submit(session, input, first, skill, { plan?, agent?: name })   // claudeSkillPreview / importClaudeSkills 只处理技能
// Main ↔ worker
init / configure 帧另带 models: [{ serviceId, modelId, model /* pi 描述，不含 Key */ }]
worker → Main "model" 帧另带 modelRef?: { serviceId, modelId }、offline?: true；runtime-host 透传给 gateway
submit 帧另带 agent?: name；请求记录与 history 行带 agent: { name, label }；排队项带 agent: name
```

### 3. Contracts

- 存储：`<资料>/local-workbench/agents/index.json` 为 `{ version: 1, personal: [{ file: "<UUID>.md", origin? }], settings: { [key]: { enabled?: false, model?, prompt? } }, runtime? }`；key 为 `builtin:<name>`、`personal:<file>`、`project:<workspaceId>:<file>`。个人角色文件与 Claude Code 格式相同，模型、启停与内置提示词覆盖只记在 `settings`，不写进文件。
- 解析：YAML 头取 `name`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`，≤64）、`description`（折叠空白，≤1024）、`tools`、`disallowedTools`（逗号分隔或列表），正文去首尾空白为提示词（≤16000）；其余字段不认、原样保留。`toolScope`：没写 `tools` 为全部；`Edit`/`Write`/`MultiEdit`/`NotebookEdit`/`Bash` 任一为可写，`WebFetch`/`WebSearch` 为联网，`mcp__` 前缀为 MCP；`disallowedTools` 列了某类中的任一工具则整类关闭。
- 编辑：Flower 不写任何角色文件。`update` 只收内置角色，`{ model }` 改 `settings[builtin:<name>].model`（`null` 删掉），`resetPrompt: true` 删掉提示词覆盖；多传的 `prompt` 等字段忽略。个人角色可 `setEnabled`、`remove`（删文件与设置），工作区角色只能 `setEnabled`。`validIndex` 仍接受 `origin`，0.1.14 同步来的个人角色照常加载并显示「同步自 …」。
- 工作区扫描：`.claude/agents/*.md`（普通文件、不以「.」开头、按名排序最多 50 个），WSL 工作区经助手一次 `list` 取名称与 `[修改时间, 大小]`、一次 `read`，签名 `[目录, 文件名, 各文件戳]` 不变时复用。WSL 对拍测试保证助手与逐个访问结果一致。
- 合并：工作区 → 个人 → 内置，同名先到先得；停用、无法读取的不参与；被覆盖的带 `shadowedBy: "workspace" | "personal"`。`effective` 只取前 30 个；`readOnly` 只留 `scope.write` 为假的。
- 授权（worker）：每次授权（含读历史、读子代理列表、读上下文用量）用 `agents.current(workspace)` 一次读出角色与运行策略，读失败按没有角色、缺省策略处理。顶层会话的 `subagents` 为 `{ roles: roles.map(roleDeclaration), modes, fork: true, limits: { maxConcurrent, timeoutSeconds: timeoutMinutes*60 }, report: true, workflow: true, thinking: ["off", "low", "medium", "high"] }`；`modes` 在 full 且允许后台时含 `background`，自动化 inline 只有前台与请求内异步；计划消息只给只读角色。`roleDeclaration`：内置说明原样，其余截 300 字并附「（只读，不修改文件、不运行命令）」或「（可以修改文件、运行命令，经用户审批）」。缺省运行策略与此前运行时缺省相同，没有自定义角色时模型看到的角色与工具不变。
- 模型：Main 的 `modelChoices()` 为模型库每个服务商的每个模型调 `modelFor` 得到描述，Key 无法解密等不可用的不列出，`configure`、`init` 时下发。子会话授权按角色 `model` 在 `models` 里找，找到则 `grant.model` 用它并在 `model` 帧带 `modelRef`，否则用当前模型（管理页标「已不存在，改用当前模型」）。`gateway` 有 `modelRef` 时 `modelFor` 取服务与模型，`usageSource(service, model)` 按实际记账；`offline`（角色关掉联网）时不带服务商自带搜索。主代理派发时选的档位：授权时 `route.thinking = scope.parent.thinking`，子会话自己的对话请求在 `model` 帧带 `thinking`（摘要请求不带），`runtime-host` 只放行 `reasoningLevels` 里的名字，`gateway` 用 `runtimeSelection(…, thinking)` 或 `modelFor(ref, thinking)` 就近取档（见 `reasoning-effort.md`）；卡片行带 `thinking` 显示「思考 高」。主会话不带 `modelRef`、`thinking`，路径不变。
- 点名：Main 的 `submit` 只收 `options.agent`（≤64 的字符串），按当前工作区 `effective` 找到才接受，计划消息点可写角色报错；队列与重试、继续中断、重新回答沿用。worker 发出时再核对一次，记 `agent: { name, label }`，并在本条消息后附 `agentNote`（「【用户指定子代理】本条消息请派「label」子代理（角色 name）完成：…【指定结束】」，经 `note` 只交给模型）。带点名的排队项不能插话。
- 汇报：子会话的 `report_to_parent` 由运行时提供；渲染层 `receiveSubagent` 在它的 `tool_result` 时 `scheduleSubagents(parent)`，卡片按 `reports` 显示「汇报」「提问」行，排队且有未结束前置的显示「等待前置步骤」。
- 计划模式与标签：点名标签是可写角色时，`renderDraftSkill` 在计划开关打开后移除它并提示「计划模式下只能点名只读的子代理，已移除「@…」。」；Main 与 worker 的拒绝保留作兜底。
- 界面：「技能与扩展」页类型筛选加「子代理」（内置显示中文名），该筛选下显示运行策略（同时运行 1–4、单批超时 10/30/60/120 分钟、允许后台，即改即存）；导入菜单没有「新建子代理…」，「从 Claude Code 同步」只列技能（`claudeSkillSources` 不扫 `~/.claude/agents`）。详情可停用、「用于本次对话」（点名）；「⋯」菜单内置角色有「编辑」，个人角色只有「删除」，工作区角色没有菜单。内置角色的表单只有模型下拉与只读的提示词（`#agent-prompt` `readonly`，说明在 `#agent-prompt-hint`）；有覆盖时显示「恢复默认提示词」，点后提示词换成缺省、说明为「保存后改回默认提示词，从下一条消息起生效。」，保存时带 `resetPrompt: true`。「@」的子代理列表经 `listCache` 按工作区缓存，进出管理页清空。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 文件无 YAML 头 / 头部无效 / name 或 description 不是文字 | 「子代理文件须以 YAML 头部声明 name 和 description，并包含提示词正文。」/「子代理文件的 YAML 头部无效。」/「子代理文件须声明文字类型的 name 和 description。」，条目带 `error`，不交给模型 |
| 名称不规范 / 说明为空或超长 / 正文为空 / 正文超 16000 | 「子代理名称只能用小写英文、数字和连字符，最多 64 个字符。」等，条目带 `error` |
| `tools` 不是文字或文字列表 | 「子代理文件的 tools 须为逗号分隔的文字或文字列表。」 |
| `update` 个人或工作区角色 | 「个人与工作区子代理不能在 Flower 里编辑，可以停用或删除。」 |
| `update` 的模型无效 / `resetPrompt` 不是布尔 | 「请选择有效的模型。」/「请选择是否恢复默认提示词。」 |
| 删除工作区或内置角色 | 「工作区 .claude/agents 与内置子代理不能在 Flower 里删除，可以停用。」 |
| 运行策略越界 | 「同时运行的子代理须为 1 到 4 个。」/「单批超时只能选 10、30、60 或 120 分钟。」/「请选择是否允许后台运行。」 |
| 点名的角色不存在或已停用 | Main：「所点名的子代理未启用或已失效，请重新选择。」；worker 发出时同句 |
| 计划消息点名可写角色 | 「计划模式下只能点名只读的子代理。」 |
| 重新回答时原点名角色已停用 | 「这一轮点名的子代理已停用或删除，无法按原样重新回答。」，不移除原轮 |
| 子代理所选模型在 Main 里已不存在 | `gateway` 抛「子代理所选的模型已不存在，请在子代理设置中重新选择。」（worker 侧已回退时不会走到） |

### 5. Scenarios and Examples

- Normal：内置「核对」改用「快速服务 · fast-model」，主代理派出它；子请求发到快速服务，系统提示含角色提示词；它的提问在主代理下一步前送到，卡片显示「提问 …」，用量页按 fast-model 记账。工作区 `<workspace>/.claude/agents/code-reviewer.md`（`tools: Read, Grep, Glob`）派出时工具没有写入、命令与联网。
- Base：0.1.14 用「新建子代理」建的个人角色与「执行」的提示词覆盖，升级后照常生效；个人角色只能停用、删除，「执行」可恢复默认提示词。
- Base：没有任何自定义、没改设置时，策略的角色、方式、上限与此前一致（既有子代理与计划、目标测试不改即通过）。
- Base：工作区 `<workspace>/.claude/agents/doc-writer.md` 不经导入即列为「工作区子代理」；同名时覆盖个人角色。
- Incorrect use：在 `formFields` 校验失败前就同步抛错（`update(workspace, ref, input) { const fields = formFields(input) … }` 写在 `modify` 外），IPC 与测试拿到的不是被拒绝的 Promise。
- Correct handling：校验放进 `modify` 的回调里，或方法写成 `async`（`async setEnabled(...)`、`async setRuntime(...)`）。
- Incorrect use：`validIndex` 用单行文字的 `boundedText`（拒绝 `\p{Cc}`）校验 `settings.prompt`，而表单允许多行；保存多行的内置提示词覆盖后整份 `index.json` 被判无效，管理页与「@」报错，worker 授权退成没有角色（Check-All CHK-001）。
- Correct handling：表单保存与读取记录共用 `validPrompt`（多行，去首尾空白后非空，≤16000，不含 `\0`）；`agents.test.mjs` 写入并读回多行覆盖。
- Incorrect use：气泡上的角色标签复用 `.user-message-mode`，`verify-plan-mode-windows.mjs` 按该类定位唯一的「计划」标签，匹配到两个而失败。
- Correct handling：角色标签用独立的 `.user-message-agent`，样式并入同一条规则。
- Incorrect use：验收脚本在草稿首条消息后用「会话全部空闲」判断结束，会话列表为空时 `every` 直接为真，断言在请求开始前就执行。
- Correct handling：先等模型夹具收到这轮请求，再等至少一个会话且全部空闲（`verify-subagent-config-windows.mjs` 的 `send`）。

### 6. Tests Required

- `testing/agents.test.mjs`：解析与 `toolScope`、校验报错；按 0.1.14 格式写入的个人角色（含 `origin`）与模型照常加载；合并与覆盖、停用、`effective` 的 `readOnly`、没有工作区；内置角色改模型、已有提示词覆盖保留、`resetPrompt` 恢复默认、多传 `prompt` 不改写；个人与工作区角色 `update` 被拒；工作区文件签名变化后重读、Flower 不改写文件；运行策略校验；`claudeSkillSources` 不列 `~/.claude/agents`。
- `testing/wsl-parity.test.mjs`：工作区子代理清单经助手与逐个访问相同（隐藏、链接、非 .md、无效文件）。
- `testing/composer.test.mjs`：「@」子代理排在文件前并分组、计划模式只列只读、选中走点名、没有角色时文件不加分组。
- `testing/subagent-config-desktop.test.mjs`（真实 Main、worker 与两个回环模型）：工作区角色的工具范围与汇报送达、卡片行，`update` 工作区角色被拒；内置角色改模型后走所选模型、用量按模型；点名说明与 history 的 `agent`、计划模式与不存在角色的报错；工作流前置结果；同时运行 1 个与关后台。
- Windows `verify-subagent-config-windows.mjs`：见 `windows-verification.md`。

---
