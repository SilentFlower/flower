# Research: 记忆功能在 worker 侧的接入点

- **Query**：系统提示拼装、工具注册与裁剪、本轮原话、子代理提示、压缩与系统提示的关系、worker↔Main 帧协议，以及新增 `memory` 工具/帧怎么挂
- **Scope**：内部（`apps/desktop/workbench/worker.mjs` 及其引用模块、`runtime-host.mjs`、`main.mjs` 相关段落、`packages/agent-runtime/src`）
- **Date**：2026-12-15

## 涉及文件

| 文件 | 作用 |
|---|---|
| `apps/desktop/workbench/worker.mjs` | 系统提示拼装、授权（工具与提示）、帧收发 |
| `apps/desktop/workbench/request-history.mjs` | 桌面原话（`desktopMessages`）存取，`note` 拼进运行时提示 |
| `apps/desktop/workbench/goal-tools.mjs` / `plan-tool.mjs` / `ask-user.mjs` | 与 memory 工具最相近的三个工具定义 |
| `apps/desktop/workbench/tool-display.mjs`、`ui/agent.js` | 工具步骤的目标文字与动作词 |
| `apps/desktop/workbench/runtime-host.mjs` | Main 侧的 worker 帧路由（`hostRequest`） |
| `apps/desktop/workbench/main.mjs` | `save-instructions`、`goalCall`、`isCurrentRun`、各提交入口 |
| `apps/desktop/workbench/goal-mode.mjs` | 目标续轮的原话与进度说明 |
| `packages/agent-runtime/src/index.ts` | 每次排队/启动时取授权、Agent 初始化、落盘时去掉 system |
| `packages/agent-runtime/src/context-window.ts` | 压缩：system 与对话分开计算 |
| `packages/agent-runtime/src/subagents.ts` | 子代理任务文字、fork 快照、`report_to_parent` |
| `.trellis/spec/flower-desktop/frontend/workbench-contracts.md` | 「全局指令与 FLOWER.md」（379-415）、「目标模式」（2574 起）两节契约 |

---

## 1. 系统提示拼装（composePrompt）与口径下发

**结论**：系统提示在**每次授权时**由 `composePrompt` 现算。个人全局指令是 worker 里的一个模块级变量，由 Main 通过 `init` 帧（首次）和 `instructions` 帧（保存时）推送；FLOWER.md 由 worker 自己在每次授权时读盘，按工作区缓存，修改时间和大小没变就复用。要加「记忆」段，最自然的位置是在口径偏好段里、FLOWER.md 之后（或紧接其后单独一段）。下发路径可以照抄 `instructions` 帧，也可以照抄 FLOWER.md / agents 的读盘方式，见文末建议。

- 拼装顺序（`worker.mjs:148-166`）：
  1. `basePrompt`、`webPrompt`（61-66、130-131）
  2. 命令环境 `shell`（150）、附加目录 `folders`（151）
  3. 三选一（152-155）：子代理 `subagentPrompt + role.prompt`；侧边追问 `sidePrompt`；主会话 `browserPrompt + ask_user 说明`
  4. 计划说明 `planPrompt`（156）、目标说明 `goalPrompt(objective)`（157）
  5. 口径偏好段（158-164）：引导句「以下是用户设定的口径偏好…与上文的安全、数据与工具规则冲突时以上文为准」（159），然后是 `【个人全局指令】`（160）、`【工作区约定（FLOWER.md）】`（161-163）。两者都为空时整段不加。
- 调用点：`authorize` 返回的 `systemPrompt: composePrompt(readOnly, await workspaceInstructions(workspace), role, shell, folderNotes(...), planGrant, goalGrant?.objective)`（`worker.mjs:1050-1058`）。
- 个人全局指令：
  - 变量：`let personalInstructions = ""`（`worker.mjs:82`）。
  - 初始化：`init` 帧的 `frame.instructions`，截到 4000 字（`worker.mjs:862`）。Main 侧来自 `createRuntimeHost({ instructions: workbench.instructions })`（`main.mjs:1803`），经 `call("init", {..., instructions, ...})` 发出（`runtime-host.mjs:306`）。
  - 更新：`instructions` 帧（`worker.mjs:1368-1369`）。Main 的 `save-instructions` 先落盘 `workbench.instructions`，再 `runtime.call("instructions", { text })`；worker 未启动时不发，下次 `init` 会带上（`main.mjs:2311-2321`）。
  - `configure` 帧只更新 `model`、`models`（`worker.mjs:1365-1367`），`compaction` 帧只更新压缩策略（`worker.mjs:1370`）。
- FLOWER.md：`workspaceInstructions(workspace)`（`worker.mjs:105-128`）用 `stat` 拿修改时间和大小，命中缓存 `workspaceNotes`（98）就复用；否则 `previewWorkspaceFile` 读取，截到 8000 字（`workspaceNoteLimit`，79），并标记 `truncated`。
- 详情卡口径提示：`context-usage` 帧返回 `instructions: { personal, workspace? }`（`worker.mjs:1398-1406`）；渲染层据此显示「已应用全局指令 / 已读取 FLOWER.md」（`renderer.js:1689-1696`）。
- 规范：`workbench-contracts.md:397-399` 写明了顺序，以及「授权在每次排队与启动前重新计算，保存后无需重启工作进程」。

## 2. 工具注册与按场景裁剪

**结论**：全部工具在 `authorize` 里一次拼好（`worker.mjs:983-1049`）。顺序是：先放基础工具 → 按只读和计划模式过滤 → 再追加按场景给的工具。运行时另外加两类：父会话的 `subagent`，子会话的 `report_to_parent`。memory 工具最像 `goal-tools.mjs`：定义方式是工厂函数接收一个 `call` 回调，worker 发 `goal` 帧，Main 回 `goal-result`。

### 2.1 判定变量（`worker.mjs:875-1049`）

| 变量 | 定义 | 位置 |
|---|---|---|
| `owner` | 子会话取父会话 ID，否则取自己 | 877 |
| `role` | 子会话按 `scope.parent.role` 在角色目录中查找；找不到时整次授权失败 | 882-883 |
| `readOnly` | 侧边追问，或子代理角色 `scope.write=false` | 886 |
| `side` | `readOnlySessions.has(owner)`（只有侧边追问以 `readOnly:true` 登记，`main.mjs:2940`） | 913 |
| `planGrant` | 顶层、非侧边追问，且 `nextPlans.get(owner) === true` | 917 |
| `goalGrant` | 顶层、非侧边追问时取 `nextGoals.get(owner)` | 919 |
| `scopeName` | 顶层会话登记的子代理范围：`full`（普通）/`inline`（自动化，`main.mjs:2034`）/未登记（侧边追问） | 904 |
| `mcp` | 侧边追问或角色 `scope.mcp=false` 时为空；只读时只留标为只读的 MCP 工具 | 906-909 |
| `web` | 每次授权都 `hostCall("web", {op:"config"})` 查一次 | 912 |

### 2.2 基础工具与过滤

- 基础：`workspaceTools`（list_workspace、inspect_excel、analyze_excel、write_report，`workspace.mjs:1171-1227`），`fileTools`（read_text_file、search_files、find_files、edit_file、write_file，`file-tools.mjs:616-827`），以及非侧边追问时的 `commandTools`（`worker.mjs:1019`；run_command、command_job；只读时只给 command_job 的 list/read，`worker.mjs:543-603`）。
- 过滤：只读时去掉 write_report/edit_file/write_file（1021）；计划消息去掉 `planHiddenTools`（edit_file、write_file、write_report、run_command、command_job，`plan-tool.mjs:10`；`worker.mjs:1022`）。

### 2.3 按场景追加（`worker.mjs:1023-1048`）

| 工具 | 条件 |
|---|---|
| `ask_user_question` | 非只读且非子代理（1024-1026） |
| `submit_plan` | `planGrant`（1027） |
| `update_todos` / `update_goal` | `goalGrant`（1028） |
| `read_web_page` / `web_search` | 角色未关联网；侧边追问不给 read；有搜索服务且不是模型自带搜索时才给 search（1030-1035） |
| `browser` | 非子代理且非侧边追问（1037-1042） |
| 本地扩展、`skill` | 每次授权从磁盘读取启用状态（1044-1045） |
| MCP | 见上；计划消息只留只读工具（1046-1048） |
| `subagent`（运行时追加） | 顶层会话且 `grant.subagents` 有角色（`index.ts:881-899`）；`inline` 时没有 background（`worker.mjs:226`）；计划消息只列只读角色（1063） |
| `report_to_parent`（运行时追加） | 子会话（`index.ts:899`、`subagents.ts:906`） |

### 2.4 各场景实际拿到的工具

| 场景 | 拿到的工具 |
|---|---|
| 主会话 | 全部基础工具 + ask_user + web + browser + 扩展/技能 + MCP + subagent(full) |
| 侧边追问 | 只读文件与工作簿工具 + web_search（无 read_web_page）+ 扩展/技能；无命令、ask_user、browser、MCP、subagent；审批一律回 `read`（921） |
| 子代理 | 由角色决定只读或可写、联网、MCP；无 ask_user、browser、plan/goal 工具；有 report_to_parent |
| 计划消息 | 去掉写入与命令；加 submit_plan；MCP 只留只读；browser 用 `locked: planned` 拦住点击和输入（1041）；可派的子代理只有只读角色 |
| 目标轮 | 主会话全部工具 + update_todos/update_goal |
| 自动化运行 | 与主会话相同，subagent 为 inline（无后台）。注意：仍有 ask_user_question（1024 只看只读和子代理） |

### 2.5 最相似的工具：goal-tools.mjs

- 定义：`createGoalTools(call)` 返回 pi AgentTool 数组，每个工具含 `name`、`label`、`description`、`executionMode: "sequential"`、JSON Schema `parameters`（`additionalProperties:false`）和 `execute`（`goal-tools.mjs:61-122`）。
- `execute` 的写法：先 `signal?.throwIfAborted()`，再用纯函数 `checkedTodos` / `checkedFinish` 在 worker 校验参数（31-54），然后 `await call(op, fields, signal)`，最后返回 `{ content:[{type:"text", text}], details:{} }`。`update_goal` 的返回值另带 `terminate:true`（118）。
- 往返流程：
  1. worker `goalCall(session, op, fields, signal)` 取 `running.get(session)` 的 `requestId/runId`，调 `hostCall("goal", {...})`（`worker.mjs:690-694`）。
  2. `hostCall` 生成帧 ID，`send({ kind, id, ...fields })`，把 resolve 回调登记到 `hostCalls`；取消时发 `cancel-host-call`（`worker.mjs:319-337`）。
  3. Host 收到 `case "goal"` 后调 `hostRequest(frame, "goal-result", goalCall)`（`runtime-host.mjs:279-280`）。`hostRequest` 统一把返回值包成 `{result}`、把异常包成 `{error: message}` 回帧（106-120）。
  4. Main 的 `goalCall(frame)`：只认主会话（`workbench.sessions`），再用 `isCurrentRun(frame)` 核对 `activeRequests` 里的 requestId、runId 和 running 状态，然后交给目标驱动（`main.mjs:1442-1449`、`1159-1162`）。
  5. worker 收到 `goal-result` 后按 ID 交回 `hostCalls`（`worker.mjs:1350-1355`）。
- 参数在两边各校验一次（`goal-tools.mjs:2-3` 注释）。
- 其他参照：
  - `plan-tool.mjs:36-59`：纯本地工具，不往返 Main，用 `isPlanRun` 回调做门禁。
  - `ask-user.mjs:57`：走专用的 `question` / `question-decision` 帧，不经 hostCall（`worker.mjs:736-760`、`runtime-host.mjs:264-268`）。
  - `webTools`：一个帧类型 `web`，用 `op` 区分 fetch/render/search/config/browser（`worker.mjs:404-486`、`main.mjs:1384-1435`）。如果 memory 要做 `op: save|update|delete|search|read`，最接近的就是这种「一个帧，多个 op」的写法。

### 2.6 工具步骤在界面上的显示

- 运行时在 `tool_execution_start` 时调宿主的 `describeTool(toolName, args)` 生成步骤目标，截到 120 字后落进 `record.steps[].target`（`index.ts:1030-1032`、`1054-1057`、`1194-1207`）。
- worker 的 `describeTool` 先查 MCP 标签，再交给 `describeToolCall`（`worker.mjs:972-980`）。`describeToolCall` 按工具名分支，例如 `update_todos` 显示「3/7 已完成」，`update_goal` 显示「标记已完成」（`tool-display.mjs:68-73`）。没有专门分支的工具会落到 `display(field(args.path))`（81-83），没有 path 参数时就没有目标文字。
- 渲染层的动作词表是 `toolActions`（`ui/agent.js:37-66`），每项依次为 [进行中, 已完成, 基础动作, 量词]。不在表里的工具一律显示成「正在调用工具 / 已调用工具」（67）。
- 命令和浏览器步骤另外从结果首行取 `note`（`stepWithNote`，`worker.mjs:610-614`）。

## 3. 每轮能否拿到「用户本轮原话」

**结论**：能拿到。用户本轮原话以 `input` 字段存在 `request-history` 的 `desktopMessages[requestId]` 里，跟运行时的提示分开存。工具执行时可以用 `running.get(session).requestId` 查到。但有两个时间点要注意：在**授权（拼系统提示）时**这一轮还没进 `running`；运行时请求里的 `request.input` 已经拼进了 note，不是原话。

- 存取：
  - `submit` 帧把 `{input, file, skill, agent, plan, approve, goal}` 交给 `requestHistory.submit`（`worker.mjs:1456-1470`）。其中 `note` 只拼进运行时提示，不存原话：拼法是 `input.trim() + 附件路径提示 + "\n\n" + note`（`request-history.mjs:62-75`）。
  - 落盘时把原话写成 `desktopMessages[requestId]`（`request-history.mjs:50-57`），读取用 `display(sessionId, record)`（15-30）。现有的同类访问器有 `selectedSkill`、`planned`（91-102）。
  - 侧栏搜索读的也是这份原话（`session-search.mjs:9-18`）。
- 时序：
  - 运行时在 `getGrant()`（`index.ts:815`）之后才提交 `started`（830），worker 收到 `started` 才 `running.set`（`worker.mjs:1074`）。
  - 所以授权时要用「最近提交的标记」，即 `nextPlans` / `nextGoals`（`worker.mjs:56-58`、`1445-1447`）。它的前提是 Main 只在会话空闲时把消息交给运行时（注释 915-916）。
  - 工具 `execute` 阶段 `running` 已有 `requestId`，可以查原话。
- 插话（steer）：原话经 `steer` 帧给 `runtime.steer`（`worker.mjs:1483-1484`），worker 自己不保存。插话送进模型时，运行时把 `{steerId, input, …}` 记到 `record.steers`（`index.ts:1049-1052`），可以通过 `runtime.getSession` 读到。
- 各场景下的原话：

| 场景 | 原话 `input` | 依据 |
|---|---|---|
| 普通 / 排队 / 重新回答 | 用户输入；重新回答时原样再提交 | `main.mjs:4663-4686`、`426`、`4456` |
| 侧边追问 | 用户输入（只读会话） | `main.mjs:3012` |
| 计划消息 | 用户输入，原话带 `plan:true` | `worker.mjs:1462` |
| 批准计划 | 固定串「已批准计划，开始执行」，计划全文在 note 里 | `plan-tool.mjs:8`、`main.mjs:4833`、`worker.mjs:1450` |
| 目标首轮 | 用户输入（同时就是 `goal.objective`） | `main.mjs:4767` |
| 目标续轮 | 固定串「继续目标」，原话带 `goal.continued:true`；进度和清单在 `goalNote` 里，只进提示 | `goal-mode.mjs:5`、`425`、`121-133`、`269-292`、`worker.mjs:1451`、`1463-1465` |
| 「批准并持续执行」 | 目标原文是「执行已批准的计划「标题」：正文」 | `main.mjs:4830` |
| 自动化运行 | 自动化计划里保存的 `run.prompt`（保存时写的，不是本轮现说的） | `main.mjs:976` |
| 子代理 | 模型写的任务，fork 时前面加父对话快照；子会话不关联桌面原话 | `subagents.ts:810-819`、`1020`、`request-history.mjs:45-46` |

- worker 区分自动化会话只能靠 `subagentScopes.get(owner) === "inline"`（`worker.mjs:1380`）。Main 侧有 `session.automation`（`main.mjs:973`、`2034`）。

## 4. 子代理的提示词

**结论**：子代理**带**个人全局指令和 FLOWER.md。

- 子会话也走同一个 `authorize`。`composePrompt` 的口径段不看 `role` 和 `readOnly`，只看 `personalInstructions || notes`（`worker.mjs:158`）。
- FLOWER.md 读的是父会话的工作区（`workspace = sessions.get(owner)`，`worker.mjs:877-878`、`1052`）。
- 子代理段的顺序：`subagentPrompt`（76-77）→ 角色 `role.prompt`（152）→ 计划/目标说明（子会话这里恒为空，因为 917/919 要求顶层）→ 口径段。
- 侧边追问同样附加口径（`workbench-contracts.md:411`）。
- 测试：`testing/instructions.test.mjs:15` 覆盖了主会话和侧边追问；没有找到断言子代理系统提示含口径的测试。

## 5. 上下文窗口 / 压缩与系统提示

**结论**：系统提示**按请求现算**，在一个请求之内固定。它**不落盘、不参与摘要**，但计入占用、影响压缩的触发和切点。改了全局指令后，从**下一个开始运行的请求**起生效：正在运行的这一轮不变，已排队还没开始的那条会用新值。

- 每个请求开始时 `getGrant()` → worker `authorize` → `composePrompt`（`index.ts:815`）。`createNativeExecution` 把 `grant.systemPrompt` 放进 `Agent.initialState`（`index.ts:913`、`1124-1132`）。同一请求的工具循环、插话、子代理结果续跑（`followUp`）都用这同一份。
- 入队时也会授权（`submit` → `withAccess`，`index.ts:375-382`），但只用来核对 workspaceId。读历史、读子代理、查上下文用量也会触发授权（`worker.mjs:880` 注释；`index.ts:572-620`）。
- 落盘：成功后 `snapshot.messages = messages.filter(role !== "system")`（`index.ts:983`）。注释说明是「重新注入当前授权的系统提示与工具」（974）。
- 压缩：
  - `split` 把 system 与对话分开（`context-window.ts:80-85`）。`project` 只对对话套用检查点，system 原样放在最前（119-130）。
  - 判断大小时 system 计入（378-380）；选切点时扣掉 system 的 tokens（388）。
  - 摘要只归纳对话，摘要请求用自己的 `summaryPrompt`（18-19、246）。
  - 所以记忆段越长，压缩触发越早；记忆内容本身不会被写进检查点。
- 手动压缩用 `grant.model / grant.streamFn` 跑 `compactHistory`，同样不含系统提示（`index.ts:480-503`、`context-window.ts:316-331`）。
- 用量估算 `getContextUsage` 用的是**当前**授权的 systemPrompt 和 tools（`index.ts:608-620`、`context-window.ts:291-307`），详情卡数字会随记忆变化。
- 提示缓存：`goalPrompt` 注释写着「同一目标期间原文不变，不破坏提示缓存」（`goal-tools.mjs:17-18`）。系统提示一变，后面整段对话的缓存都失效。
- 另一种注入方式：`withSelectedSkill` 只在**出站副本**里把技能说明附到本轮首条用户消息，不改运行时原话，也不落盘（`worker.mjs:709-734`，注释 728）。

## 6. worker ↔ Main 帧协议

**结论**：帧都带 `protocol: 1`，并且必须有字符串 `id`（`worker.mjs:50-51`、`1329`）。Main→worker 用 `type` 字段，worker→Main 用 `kind` 字段。Main 发命令用 `runtime.call(type, fields)`，默认 20 秒超时，超时就关掉 worker（`runtime-host.mjs:144-158`）；worker 用 `send({kind:"response", id, value|error})` 回复（`worker.mjs:1508`、`1523`）。worker 主动发请求有两种方式：`hostCall`（统一回 `*-result`），或专用帧。

- Main→worker 设置类帧：
  - `init {directory, model, models, instructions, compaction, wsl}`（`runtime-host.mjs:306`；`worker.mjs:858-870`）
  - `configure {model, models}`（`main.mjs:1978`；`worker.mjs:1365`）
  - `instructions {text}`（`main.mjs:2320`；`worker.mjs:1368`）
  - `compaction {auto, threshold}`（`main.mjs:2308`；`worker.mjs:1370`）
  - 会话类：`register {session, workspace, readOnly?, subagents?}`（`main.mjs:2031-2035`、`2940`；`worker.mjs:1375-1381`）、`submit`、`context-usage`、`history` 等
- worker→Main 请求类帧：
  - `model`：worker 的 `streamModel` 发 `{kind:"model", id, context, maxTokens, reasoningOff, session, requestId, owner?, modelRef?, offline?}`（`worker.mjs:627-660`）。Host 的 `modelRequest` 调 gateway，逐个回 `model-event`，最后回 `model-end`，失败时回 `model-failed`（`runtime-host.mjs:160-215`）。`purpose: "summary"` 时关闭推理（`worker.mjs:636`、`647`）。
  - `approval` → `approval-decision`（`worker.mjs:282-310`；`runtime-host.mjs:85-98`）。
  - `question` → `question-decision`（`worker.mjs:736-760`）。
  - hostCall 一族：`mcp-tools`、`mcp-call`、`web`、`goal`、`shell`、`shell-job`，回帧依次为 `*-result`（`runtime-host.mjs:270-287`；worker 收回在 `worker.mjs:1350-1355`）。取消发 `cancel-host-call`（`worker.mjs:324-326`；`runtime-host.mjs:288-289`）。
- 新增 `memory` 请求帧需要改 3 处，照 `goal` 写：
  1. worker：写 `memoryCall(session, op, fields, signal)`，形式同 `goalCall`（`worker.mjs:690-694`），用 `hostCall("memory", {session, requestId, runId, op, ...})`；在结果帧白名单里加上 `"memory-result"`（`worker.mjs:1351`）。
  2. Host：`createRuntimeHost` 的参数解构加 `memoryCall`（`runtime-host.mjs:16-39`），switch 里加 `case "memory": hostRequest(frame, "memory-result", memoryCall)`（照 279-280）。
  3. Main：写 `memoryCall(frame, signal)`，做会话归属检查和 `isCurrentRun` 检查（照 `main.mjs:1442-1449`），并在 `prepare()` 里传进 `createRuntimeHost`（照 `main.mjs:1945`）。
- 如果记忆内容要像全局指令那样推给 worker，再加一个设置帧，例如 `{type:"memory", ...}`：`init` 帧带初值（`runtime-host.mjs:306` + `worker.mjs:862`），保存后 `runtime.call("memory", …)`（照 `main.mjs:2311-2321`），worker 在 `worker.mjs:1368-1370` 一带加分支。

---

## 对记忆功能的接入建议

1. **提示段位置**：在 `composePrompt` 的口径段里接在 FLOWER.md 后面，标题如 `【个人资料】`、`【偏好（全局）】`、`【偏好（本工作区）】`。共用 159 行那句「与上文规则冲突时以上文为准」，判断条件要扩展成 `personalInstructions || notes || memory`。子代理和侧边追问是否带记忆，要在这里显式决定（现在口径段对三者一视同仁）。偏好带编号，方便模型说「更新第 N 条」。
2. **下发路径**（三选一，都有先例）：
   - (a) Main 推送：`init` 帧带初值 + 新 `memory` 设置帧，worker 缓存「资料 + 全局偏好 + 各工作区偏好」，`composePrompt` 按 `workspace.id` 取（同 `instructions`）。
   - (b) worker 读盘：同 FLOWER.md（`worker.mjs:105-128`），或同 `agents.current` 每次授权读 index 文件（`agents.mjs:517-523`；Main 写，worker 读，见 `main.mjs:320`、`worker.mjs:870`）。
   - (c) 授权时 hostCall 去 Main 查，同 `web config`（`worker.mjs:912`）。代价是每次读历史也会多一次往返。
   - 总开关关掉时：不带记忆段，也不给工具。
3. **memory 工具**：照 `goal-tools.mjs` 新建 `memory-tools.mjs`，导出 `createMemoryTool(call)` 和纯校验函数。一个工具用 `op` 枚举（save/update/delete/search/read），由 `memoryCall` 经 `hostCall("memory")` 往返 Main。存储、上限、凭据拒绝、搜索同工作区的摘要和原话，都放在 Main 做（Main 掌握 `workbench.sessions` 与工作区的对应关系，`sessionView` 在 `main.mjs:596-606`，侧栏搜索在 `main.mjs:4888-4900`）。工具在 `worker.mjs:1023-1048` 的 concat 里按开关加入。授予条件要逐场景决定：侧边追问、子代理、计划消息、自动化是否给写操作。
4. **明确意图与证据**：写操作的校验用 `desktopMessages[running.requestId].input`。可以在 `request-history.mjs` 里加一个像 `planned`/`selectedSkill` 那样的访问器，也可以在 Main 侧读会话文件。不要用运行时的 `request.input`，它拼了 note。目标续轮的「继续目标」、批准计划的固定串、自动化的 `run.prompt`、子代理任务，都不应当作「本轮明确说了」。插话原话在 `record.steers` 里。
5. **界面**：`tool-display.mjs` 加一个 `memory` 分支，例如「保存偏好 · 前 40 字」「搜索：关键词」；`ui/agent.js:37-66` 的 `toolActions` 加一行；`context-usage` 的 `instructions` 加 `memory` 标记，`renderer.js:1689-1696` 显示「已带入记忆」。

## 风险 / 坑

- **hostCall 字段不能叫 `id`**：`send({ kind, id, ...fields })`（`worker.mjs:335`）会被字段覆盖，回帧就对不上（规范 `workbench-contracts.md:925`；`command_job` 因此改用 `job` 字段，`worker.mjs:571`）。偏好条目的编号请用 `entry`、`ref` 这类名字。
- **本轮写入、本轮不可见**：系统提示在请求开始时固定，「记住」写入后本轮不会反映到系统提示，从下一轮起才生效。工具结果要把新条目和编号返回给模型。
- **授权调用很频繁**：读历史、子代理列表、上下文用量都会走 `authorize`（`worker.mjs:880`）。读盘或往返要有缓存，失败时按「没有记忆」降级，不能让授权抛错（抛错会被当成无权限，`index.ts:729-735`）。
- **授权时拿不到本轮的 requestId**：只能用 `nextPlans` 式的「最近提交」标记（`worker.mjs:915-916`）。如果记忆段要按本轮原话做选择（比如相关性），需要类似的映射。
- **提示缓存**：每次改偏好都会让该会话后面整段对话的缓存失效。记忆段要稳定排序，不能带时间戳之类每轮都变的内容。
- **压缩**：记忆段计入 system，会提前触发压缩、压缩切点预算（`context-window.ts:378-388`）；小窗口模型上，加上 FLOWER.md 8000 字可能直接超预算（规范 `workbench-contracts.md:412` 的 Incorrect use）。所以要有约 3000 字的硬上限。
- **计划模式和侧边追问的「只读」语义**：现在只读通过隐藏工具和审批回 `read` 实现，memory 写不经审批，需要自己拦（参照 `mcpTool` 在 execute 里检查 `planned()`，`worker.mjs:371-372`）。
- **自动化会话仍有 `ask_user_question`，且没有用户在场**：`run.prompt` 是预存的文字。如果把它当「本轮原话」，每次定时运行都可能重复写入。
- **子会话和侧边追问也是 `sessions/<id>.json`**：直接扫目录会混进去。搜索范围要以 Main 的 `workbench.sessions` 为准，删除会话时一并删摘要（PRD 要求）。
- **`goalCall` 式的 `isCurrentRun` 检查**：子代理的帧带 `subagent`，Main 用 `child ?? session` 匹配（`main.mjs:1159-1162`）。如果允许子代理调 memory，帧里要带 `subagent` 字段并按父会话裁决。

## Caveats / Not Found

- 没有找到断言「子代理系统提示含全局指令或 FLOWER.md」的测试，结论只来自代码阅读（`worker.mjs:158`）。
- 自动化会话里 `ask_user_question` 的实际行为（无人值守时如何处理）没有深究。
