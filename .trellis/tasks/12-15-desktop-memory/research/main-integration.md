# Research: 记忆功能在 Main 侧的接入点

- **Query**: 设置持久化、会话生命周期、后台调模型、退出/启动钩子、会话全文搜索、工作区标识——为「记忆」（个人资料、偏好、会话摘要）找 Main 侧接入点
- **Scope**: internal（`apps/desktop/workbench/`，另参照 `packages/agent-runtime/src/types.ts`、`.trellis/spec/flower-desktop/frontend/workbench-contracts.md`）
- **Date**: 2026-12-15

下文路径未注明目录时均指 `apps/desktop/workbench/`。

---

## 1. 设置的持久化

### 结论

- `workbench.instructions` 存在 `<userData>/local-workbench/workbench.json`，和会话列表、工作区、侧边追问、删除登记放在**同一个文件**里。每次 `record()` 都会把整份 `workbench` 重写一遍。
- 现有设置大多**各用一个文件**，由各自模块管理（权限规则、用量、联网、自动化、MCP、子代理等）。按工作区分区的数据也是这样，例如 `permission-rules.json`。
- 记忆数据量会增长（摘要），宜**单独存放**，不要放进 `workbench.json`，也不要放进 `state()`。

### 全局指令的完整链路

| 环节 | 位置 | 说明 |
|---|---|---|
| 资料目录 | `main.mjs:251` | `directory = join(app.getPath("userData"), "local-workbench")`；`userData` 在 `main.mjs:220-229` 设为 `Flower Desktop Open`（QA 通道为 `Flower Desktop Update QA`） |
| 文件 | `main.mjs:259` | `workbenchPath = join(directory, "workbench.json")` |
| 内存初值 | `main.mjs:270-279` | `workbench = { workspaces, deletions, sessions, sideChats, selected, draftWriteMode, instructions: "", compaction }` |
| 读取与校验 | `main.mjs:739`（位于 `loadLocal` 的 `main.mjs:677-807` 内） | 不是字符串就置空，否则 `slice(0, 4000)`。文件读取失败时设置 `workbenchError`（`main.mjs:742-744`），之后所有写操作都会经 `requireWritableWorkbench()`（`main.mjs:1096`）被拒 |
| 何时读取 | `main.mjs:5212` | 页面 `dom-ready` 时才执行 `initialization ??= loadLocal()`。spec 明确写了「在 dom-ready 前就要生效的设置不要放进 workbench.json」（`workbench-contracts.md:1060`，代理设置单独存放就是这个原因） |
| 保存 | `main.mjs:2311-2322`，`handle("save-instructions")` | 在 `serializeTaskChange` 内执行：`requireWritableWorkbench()` → 校验 ≤4000 → `previous = structuredClone(workbench)` → 赋值 `text.trim()` → `persistChange(previous)`（失败时回滚，见 `main.mjs:2652-2663`）→ 如果 worker 已启动，调用 `runtime.call("instructions", { text })` |
| 写盘 | `main.mjs:936-949`，`record()` | 先 `structuredClone(workbench)`，再串行 `writeJson(workbenchPath, snapshot)`，最后 `announce()` |
| 原子写 | `storage.mjs:50-60` | `writeJson` 先写临时文件，再 `rename`（`replaceFile` 在 Windows 上遇 EBUSY 会重试，`storage.mjs:33-44`），文件权限 0600 |
| 下发 worker（首次） | `main.mjs:1803` → `runtime-host.mjs:306` → `worker.mjs:862` | `createRuntimeHost({ instructions })` 后，init 帧带上 `instructions`，worker 存进 `personalInstructions` |
| 下发 worker（保存后） | `main.mjs:2320` → `worker.mjs:1368-1369` | 用 `{ type: "instructions", text }` 帧更新 |
| 进入提示词 | `worker.mjs:148-168`（`composePrompt`）、`worker.mjs:1050` | 每次 `authorize(scope)`（`worker.mjs:875`）都重新拼系统提示，排在「口径偏好」段：先【个人全局指令】，再【工作区约定（FLOWER.md）】 |
| 详情卡口径提示 | `worker.mjs:1398-1405` | `context-usage` 返回 `instructions: { personal, workspace }`。渲染层在 `renderer.js:1690-1696` 显示 |
| 进入 renderer | `main.mjs:635` | `state().instructions`，每次 `announce()` 都整份推送（`main.mjs:673-675`）。渲染层在 `renderer.js:3272` 读取，preload 在 `preload.cjs:25` |
| spec | `workbench-contracts.md:379-418` | 「全局指令与 FLOWER.md」场景 |

### 现有单独存储文件（均在 `<userData>/local-workbench/` 下）

| 文件 | 管理模块 | 形状与写法 |
|---|---|---|
| `window-state.json` | `main.mjs:253` | 建窗前同步读取 |
| `network.json` | `main.mjs:256` | 代理设置，建窗前读取 |
| `model.json` | `main.mjs:260`、`model-library.mjs:157-182` | 模型库，Key 用 safeStorage 加密 |
| `automation.json` | `automation.mjs:70`，路径在 `main.mjs:306` | `{ plans, runs }`，写入经 `mutate` 串行（`automation.mjs:118-128`） |
| `notify-channels.json` | `main.mjs:327` | 推送通道 |
| `web-search.json` | `web-search.mjs:271`，路径在 `main.mjs:333` | `{ provider, keys, model?: { serviceId, modelId } }`，写入经 `pending` 串行 |
| `permission-rules.json` | `permission-rules.mjs:71-167` | `{ schemaVersion: 1, workspaces: { [workspaceId]: rule[] } }`。**按工作区分区的范例**：读取时逐条校验，失败就抛错；写入经 `modify` 串行（`permission-rules.mjs:101-112`）；每个工作区有上限（500）；规则为空的工作区自动删掉 |
| `usage.json` + `sessions/usage/<会话>.json` | `usage-ledger.mjs:59-261` | 统计跨会话保留；每轮用量**按会话分文件**，随会话删除（`cleanDeleted` 调用 `usage.remove`，见 `main.mjs:2834`）。读取失败按空账本处理 |
| `mcp-servers.json`、`mcp-trust.json` | `mcp.mjs:127-128` | trust 按 `workspace.id` 分区（`mcp.mjs:631-634`） |
| `agents/index.json` + `agents/*.md` | `agents.mjs:295-320` | Main 写入，worker 也用 `createAgents({ directory: dirname(sessionsDirectory) })` 读同一目录（`worker.mjs:870`）。这是 **worker 直接读 Main 写的文件**的先例 |
| `skills/`、`local-extensions.json` | `skills.mjs:325`、`local-extensions.mjs:188` | 同上，worker 也会读 |
| `sessions/<id>.json` | worker 的 `request-history.mjs:34-58` | 会话记录，见第 2 节 |
| `sessions/attachment-assets/<id>/`、`sessions/turn-changes/<id>/` | 由 `cleanDeleted` 清理（`main.mjs:2812-2837`） | 按会话分目录，随会话删除 |

---

## 2. 会话生命周期

### 结论

- 侧栏的会话元数据在 `workbench.json.sessions[]`，对话正文在 `sessions/<id>.json`（由 worker 写）。
- 「一轮结束」唯一可靠的信号是 Main 收到的 `onEvent` `type === "terminal"`（`main.mjs:1806-1866`）。
- 「空闲」判定可以直接复用目标模式的 `idle(id)`（`main.mjs:449-452`）。
- 侧边追问和子代理**不在 `workbench.sessions` 中**，只遍历 `workbench.sessions` 就能自然排除。
- 自动化运行**在** `workbench.sessions` 里，带 `automation: true`。目标续轮是同一会话的新请求，`desktopMessages[rid].goal.continued === true`。

### 2.1 会话元数据（`workbench.json.sessions[]`）

字段（`main.mjs:681-733`、`main.mjs:2677-2687`、spec `workbench-contracts.md:1299`）：

- 核心字段：`id`（UUID）、`title`、`workspace: { id, root, name, dev, ino }`、`writeMode`、`createdAt`、`activeAt`
- 可选字段：`pinned`、`archived`、`autoArchived`、`muted`、`titlePending`、`automation`、`planMode`、`goal`、`goalDraft`、`toolAllows`、`queue`、`queuePaused`、`attachments`（仅草稿）
- 加载校验：`id` 必须匹配 uid，`workspace.root`、`workspace.id`、`title` 必须是字符串（`main.mjs:680-686`）

### 2.2 会话记录文件（`sessions/<id>.json`）

- 类型：`SessionSnapshot`（`packages/agent-runtime/src/types.ts:357-371`），外加桌面字段 `desktopMessages`（`request-history.mjs:34-58`）。
- 顶层字段：`version: 1`、`workspaceId`、`lastSequence`、`requests[]`、`messages[]`（模型上下文，压缩后会被检查点替换）、`contextCheckpoint?`、`artifacts`、`operations`、`subagents?`（父会话派出的子代理记录，`link.childId`）、`parent?`（只有子会话才有，`SubagentLink`，见 `types.ts:31-44`）。
- `requests[]`（`RequestRecord`，`types.ts:288-308`）：`requestId`、`workspaceId`、`input`（交给运行时的提示，可能拼了 note）、`status`（`queued|running|cancelling|succeeded|failed|denied|cancelled|interrupted`，见 `types.ts:240-243`）、`text`（回复正文）、`toolResults`、`steps?`、`startedAt?`、`endedAt?`、`steers?`、`failure?`、`userMessageIndex?`、`attachments?`。
- `desktopMessages`：`{ [requestId]: { input（用户原话）, file?, skill?, agent?, plan?, approve?, goal?: { round, limit, continued? } } }`（`request-history.mjs:15-28`、`worker.mjs:1440-1460`）。**用户原话以这里为准**，`requests[].input` 可能带有 note。
- 合成输入：计划批准消息的原话是 `approvedInput = "已批准计划，开始执行"`（`plan-tool.mjs:8`），目标续轮是 `goalInput = "继续目标"`（`goal-mode.mjs:5`）。
- 写入方：只有 worker 写（`request-history.mjs:41-58`，原子替换）。Main 只读，例如 `rename-session-ai`（`main.mjs:4849`）、`open-side-chat`（`main.mjs:2964`）、`subagentIds`（`main.mjs:2744-2756`）。
- 压缩不影响 `requests[].text` 和 `desktopMessages`，所以用 `searchableTurns`（`session-search.mjs:9-19`）得到的「原话 + 回复正文」在压缩后依然完整。

### 2.3 一轮结束的事件

在 `prepare()` → `createRuntimeHost({ onEvent })` 中处理（`main.mjs:1806-1866`）：

- `type === "terminal"`：`activeRequests.delete(requestId)`（`main.mjs:1822`）。`event.status` 取值为 `succeeded|failed|denied|cancelled|interrupted`，失败时带 `event.failure`。
- 子会话事件带 `event.parent`（`main.mjs:1811`），据此可排除子代理。
- 这些动作已挂在终态上：`queue.receive` 派发排队消息（`main.mjs:1834`）、`goals.event`（`main.mjs:1835`）、`settleGoal(parent ?? session)`（`main.mjs:1839`）、`touchSession`（`main.mjs:1843`，只处理主会话）、`noticeTerminal`（`main.mjs:1846-1852`）、自动化 `automation.finish`（`main.mjs:1853-1865`，会先 `bodyIndex.delete(session)` 再重读）。
- 取消：`type === "cancelling"`（`main.mjs:1818-1821`）。
- 手动压缩结束也会调用 `settleGoal(id)`（`main.mjs:4124`）。
- worker 退出：`onExit`（`main.mjs:1892-1911`），所有活动请求清空，`goals.pauseAll`、`queue.pauseAll`。

### 2.4 「空闲」判定

- `sessionBusy(id)`（`main.mjs:1134-1136`）：在压缩中，或在 `activeRequests` 中（含排队、运行、待批准、待回答）。
- `subagentsBusy(id)`（`main.mjs:1143-1145`）：有 `parent === id` 的活动请求。
- 目标模式的 `idle(id)`（`main.mjs:449-452`）：`owner && !sessionBusy && !subagentsBusy && !storedQueue(owner).length && !owner.queuePaused`。这是现成最完整的「空闲」定义。
- 目标进行中（`owner.goal?.status === "active"`）时，会话会被自动续轮，生成摘要应等目标停下。

### 2.5 删除、归档、恢复

| 操作 | 位置 | 行为 |
|---|---|---|
| 删除会话或工作区 | `manage-sidebar` 的 `operation === "delete"`，`main.mjs:2884-2905` | 先 `forgetSessions(members)`（`main.mjs:2762-2775`：移出 `sessions`、`dropSideChat`、清 `bodyIndex`/`interrupted`，把会话 ID 和子会话 ID 推入 `workbench.deletions`），再 `persistChange`，最后 `cleanDeleted()` |
| 清理文件 | `cleanDeleted`，`main.mjs:2812-2837` | 逐个删除 `sessions/<id>.json`、`usage.remove([id])`、附件目录、`turn-changes` 目录，再清空 `deletions` 并 `record()`。**记忆摘要的按会话清理应挂在这里**（中途退出时，下次启动 `main.mjs:753` 会按 `deletions` 继续清理） |
| 自动清理 | `pruneAutomationSessions`，`main.mjs:2777-2810` | 自动化会话被挤出执行记录后，自动归档的会话会被删除，同样走 `forgetSessions` + `cleanDeleted` |
| 归档、取消归档 | `manage-sidebar` 的 `archive`，`main.mjs:2857-2878` | 只改 `archived`/`autoArchived` 标记。归档前要求会话不忙、没有排队、子代理和后台命令。在已归档会话里发消息会自动取消归档（`touchSession`，`main.mjs:2694-2704`） |
| 自动化成功后自动归档 | `archiveAutomation`，`main.mjs:1744-1760` | `archived = true`、`autoArchived = true` |
| 中断恢复 | `resume-interrupted`，`main.mjs:4901-4940` | 启动扫描 `interruptedTurns`（`main.mjs:792-796`）识别中断，按原输入重新排队 |
| 重新回答 | `regenerate-turn`，`main.mjs:4368-4430+` | 调用 `runtime.call("remove-last-turn")`，**会删除最后一轮**，`requests` 变短 |
| 分叉、编辑重发、回退 | `apply-session-revision`，`main.mjs:4261-4330` | 新建会话，**复制保留轮次，`requestId` 不变**（`session-revision.mjs:66` 起，`usage.copy` 按同一批 requestId 复制），标题带「· 分叉」「· 编辑重发」，回退时原会话标题加「· 回退前」 |

### 2.6 各类「非普通会话」的标识

| 类型 | 是否独立会话 | 标识方式 |
|---|---|---|
| 侧边追问 | 是，独立文件 `sessions/<side>.json` | 存在 `workbench.sideChats[] = { id, parent, workspace, turns }`（`main.mjs:704-714`），**不在 `workbench.sessions`**。文件里 `requests`、`desktopMessages` 初始为空，`messages` 复制自主会话（`main.mjs:2970-2984`）。worker 以 `readOnly` 登记（`main.mjs:2938-2942`） |
| 子代理 | 是，`sessions/<childId>.json` | 不在 `workbench.sessions`。文件有 `parent`（SubagentLink）字段；运行事件带 `event.parent`；父会话文件 `subagents[].link.childId` 指向它 |
| 自动化运行 | 是，普通主会话 | `workbench.sessions[].automation === true`（`main.mjs:973`），运行 ID 等于会话 ID（`automation.mjs:299`），成功后常被 `autoArchived` |
| 目标模式续轮 | 否，同一会话的新请求 | `desktopMessages[rid].goal = { round, limit, continued: true }`，原话为「继续目标」。目标状态在 `workbench.sessions[].goal` |
| 计划批准 | 否 | `desktopMessages[rid].approve` 存在，原话为「已批准计划，开始执行」 |
| 草稿 | 不是会话 | 只在内存 `drafts`（`main.mjs:281`），首条消息被接受后经 `promoteDraft` 转为会话（`main.mjs:2706-2712`） |

---

## 3. 后台调模型

### 结论

- 标题生成的链路是「Main 直接 `openModelStream` + 不带 owner 的 `recordUsage`」。只计入统计，不进 worker，也不占会话运行。
- 要按指定「服务商 + 模型」开流，已有两种实现可以照搬：`modelSearch`（`main.mjs:1492-1561`）和 `modelFor`（`main.mjs:486-495`）。
- `purpose` 只写进运行日志，**用量页不区分 purpose**。用量统计按「服务 + 模型 + 币种」汇总。

### 3.1 自动标题链路

- `openTitleStream(context, signal)`（`main.mjs:4602-4618`）：
  - `source = usageSource()` 取当前服务和模型（`main.mjs:477-479`）。
  - 调用 `openModelStream({ settings, model, reasoning: undefined, context, signal, maxTokens: 256, fetcher: networkFetch, purpose: "title", onUsage: (info) => recordUsage({ ...info, ...source }), log })`。
  - 关推理是因为 `reasoning: undefined`。Gemini 无法关闭思考时，网关改用最低档（`gateway.mjs:229-232`）。
- 首条消息命名：
  - `submitFirst` 末尾调用 `suggestFirstTitle`（`main.mjs:4728`）；后续消息遇到 `titlePending` 时调用 `startAutoTitle`（`main.mjs:4793`、`main.mjs:4626-4638`）。
  - `suggestFirstTitle`（`main.mjs:4640-4656`）：`generateTitle(openTitleStream, firstMessageContext(text), AbortSignal.timeout(15000))`。拿到结果后**回到 `serializeTaskChange`**，核对会话仍存在、标题仍是临时标题，然后 `persistChange`。失败时 `.catch(() => {})` 静默。
- 用 AI 重命名（`main.mjs:4844-4872`）：
  - 先在串行区内读 `sessions/<id>.json`，取 `searchableTurns` 并过滤空轮。
  - **生成在串行区外进行**（30 秒超时），完成后再进串行区写回。
- `session-title.mjs`：
  - `titleSystemPrompt`（`:11-13`）把用户内容放进 `<conversation>` 分隔符，声明为数据。
  - `conversationContext`（`:44-56`）：第一轮加最近 8 轮，问各截 300 字、答各截 400 字。
  - `titleContext` 用 `normalizeContext` 把 systemPrompt 转成 system 消息（`:59-64`）。
  - `generateTitle`（`:91-101`）只接受 `stopReason === "stop"` 的结果。

### 3.2 按指定服务商与模型开流

- `modelFor(ref)`（`main.mjs:486-495`）：
  - `findService(library, ref.serviceId)`，核对该服务的 `models` 里有 `ref.modelId`。
  - 组装 `{ ...saved, modelId }`，再 `runtimeSelection(service, catalogFor(service))`。
  - 返回 `{ settings, model, reasoning }`。模型不存在或 Key 不可用时抛错，**报错文案写死为「子代理…」**。
- worker 的模型请求走 `gateway({ modelRef })`（`main.mjs:1912-1944`）：`target = modelRef ? modelFor(modelRef) : { settings, model, reasoning }`，记账用 `usageSource(target.settings, target.model)`。
- `modelSearch(choice, …)`（`main.mjs:1492-1561`）：
  - 自己 `findService` + `runtimeSelection`，报错文案是联网专用的「…请在设置 › 联网 重新选择」。
  - 用 `source = { service: saved.name, model: choice.modelId, currency: currentPrice(service)?.currency }` 记账。
  - 有 owner 时计入轮次，否则只计入统计。
- 设置页「检测」`test-native-search`（`main.mjs:3297-3330`）：用指定服务的当前模型发一次请求，不进会话，只计入统计。
- 选择的持久化：
  - 联网的 `{ serviceId, modelId }` 存在 `web-search.json`，校验函数是 `modelChoice`（`web-search.mjs:21-29`）。
  - 子代理的选择存在 `agents/index.json`（`agents.mjs:160-224`）。
  - 删除服务商或模型（`main.mjs:2196-2210`）时**不会级联清理**这些引用：子代理回落到当前模型（`worker.mjs:893-897`），联网则在使用时报错。

### 3.3 `recordUsage` 与 purpose

- `recordUsage({ sessionId, owner, purpose, usage, outputMs, search, service, model, currency })`（`main.mjs:517-531`）：
  - purpose **只用在失败日志** `log({ category: "usage-failed", purpose })`。
  - `usage.add(...)` 不接收 purpose（`usage-ledger.mjs:115-155`）。
- 统计键是 `[service, model, currency].join("\u0000")`（`usage-ledger.mjs:124`）。用量页 `ui/usage.js:84-95` 只按模型和服务列行，不显示用途。
- `gateway.mjs` 中 purpose 只出现在重试日志和 `onUsage` 回调（`gateway.mjs:241-248`、`gateway.mjs:340`）。取值有 `chat|summary|title|models`。worker 的压缩摘要会传 `purpose: "summary"`（`runtime-host.mjs:184`）。
- 不带 owner 时，用量**只计入按天统计**，不归到任何轮次（spec `workbench-contracts.md:1863`）。

---

## 4. 应用退出、启动的钩子与串行后台任务

### 结论

- 启动：在 `loadLocal()` 末尾，`initialized = true` 之后已经有「后台扫描全部会话」的段落（`main.mjs:788-806`），可以在这里挂「继续未完成的摘要」。
- 退出：`app.on("will-quit")`（`main.mjs:5270-5298`）会置 `exiting = true` 并逐个关闭各模块。
- 最接近「可取消的串行后台队列」的现成实现是 `automation.mjs` 的 `drain()` 加 `close()`。

### 4.1 启动

- 初始化入口：`dom-ready` 时执行 `initialization ??= loadLocal()`（`main.mjs:5212`）。除 `immediateHandlers`（`main.mjs:212`）外，所有 IPC 处理器都先等待 `initialization`（`main.mjs:2014-2024`）。
- `loadLocal` 的执行顺序（`main.mjs:677-807`）：
  1. 读取 `workbench.json`
  2. `loadModelLibrary`
  3. 有删除登记时 `cleanDeleted`（`main.mjs:753`）
  4. `recoverFirstSessions`
  5. `skills.migrate`
  6. `initialized = true`（`main.mjs:780`）
  7. `warmMcp`
  8. `automation.load()`
  9. `automationTimer = setInterval(tick, 10_000).unref()`（`main.mjs:786`）
  10. `announce()`
  11. **后台扫描**（`main.mjs:788-806`）：逐个 `indexedSession(owner.id)`，识别中断并回填时间。不阻塞首次交互。
- 自动化可用条件：`available: () => initialized && Boolean(model) && !exiting && !updateRestarting`（`main.mjs:308`），可直接作为后台摘要的前置条件。

### 4.2 退出

- `before-quit` 只设置 `quitRequested = true`（`main.mjs:5263-5265`）。
- `will-quit`（`main.mjs:5270-5298`）依次执行：`exiting = true`、`clearInterval(automationTimer)`、`automation.close()`（中止所有 `starts` 的 AbortController，见 `automation.mjs:322-325`）、`host?.close()`、`questions.dismiss()`、`mcp.closeAll()`、`shells.closeAll()`。
- 安装更新前会等 `writes`（`main.mjs:5290-5297`）。
- 关窗确认：`pendingWork()`（`main.mjs:575-583`）统计活动请求、压缩、首发、后台命令和排队消息。**后台摘要不应计入这里**，否则会弹出「还有 N 个任务未完成」，还会让 `updateBusy()`（`main.mjs:561-563`）推迟更新。
- 更新重启：`updateRestarting = true`（`main.mjs:4552`），`requireWritableWorkbench` 此后拒绝写入（`main.mjs:1096-1099`）。

### 4.3 现有的串行和后台模式

| 模式 | 位置 | 要点 |
|---|---|---|
| 会话变更串行区 | `serializeTaskChange`，`main.mjs:1101-1106` | 所有会话变更同序执行。**模型等待不要放进来**，标题生成就是在区外生成、区内写回 |
| 文件写入串行 | `permission-rules.mjs:101-112`、`web-search.mjs` 的 `pending`、`agents.mjs:311-320`、`usage-ledger.mjs:107-112` | 用 `writes = next.catch(() => {})` 串起每次读改写 |
| 自动化排空循环 | `automation.mjs:184-224`（`drain`）、`:322-325`（`close`） | `closed` 标记 + `available()` 门槛 + 每项一个 `AbortController`（存在 `starts`）+ `wakeRequested` 防漏唤醒，`close()` 时逐个 abort。由 10 秒 `tick` 和事件唤醒 |
| 自动化变更后的单次清理 | `schedulePrune`，`main.mjs:2777-2785` | 用 `pruneQueued` 去重，排进串行区 |
| 目标续轮 | `goal-mode.mjs:419-436`（`settle`），由终态事件和 `settleGoal` 触发 | 有 `submitting` 集合防重；判空闲用 `idle(id)` |
| 正文索引缓存 | `indexedSession`，`main.mjs:809-829` | 按 `mtimeMs + size` 缓存 `turns`、`tasks`、`subagents`、`span` |

---

## 5. 会话全文搜索

### 结论

- `search-sessions`（`main.mjs:4888-4900`）是一个很薄的循环：遍历 `workbench.sessions`，对每个会话调用 `indexedTurns(id)`（带缓存），再用 `searchSnippets` 取片段。
- 加一个 `owner.workspace.id === workspaceId` 过滤，就能直接给模型工具按工作区搜索复用。

### 细节

- 处理器：
  - `query` 必须是字符串且 ≤180 字，去空白后不足 2 个码点返回 `[]`。
  - 遍历 `workbench.sessions`，包含归档和自动化会话，**不含侧边追问和子会话**。
  - 返回 `{ id, snippets }`，最多 50 个会话。
- `searchableTurns(snapshot)`（`session-search.mjs:9-19`）：返回 `{ requestId, input（优先取 desktopMessages 原话）, text, status }`，不含工具结果。
- `searchSnippets(turns, query, limit = 3)`（`session-search.mjs:27-52`）：
  - 不区分大小写，子串匹配，前后各取约 30 字。
  - 返回 `{ requestId, field: "input"|"text", before, match, after }`。
  - 小写化后长度变化的字段会被跳过。
- 缓存：`bodyIndex`（`main.mjs:416`）按会话 ID 存 `{ mtimeMs, size, turns, tasks, subagents, span }`。删除会话时清除（`main.mjs:2768`）。
- 模型工具的调用路径（照搬目标工具）：
  - worker：`hostCall("goal", …)`（`worker.mjs:319-337`、`:690-693`）
  - runtime-host：`case "goal"` → `hostRequest(frame, "goal-result", goalCall)`（`runtime-host.mjs:279-280`）
  - Main：`goalCall(frame)`（`main.mjs:1442-1451`），在其中用 `isCurrentRun(frame)` 核对
  - worker 收结果：`worker.mjs:1349-1354` 的结果类型白名单
  - 新增「记忆」工具需要在这四处都加一个类型。
- 限制：搜索是全量子串匹配，没有排序（按 `workbench.sessions` 顺序，大致是新建在前，见 `main.mjs:2684` 的 `unshift`），也没有按时间范围筛选。第一次搜索需要逐个读取全部会话文件；文件里含完整 `messages`，可能较大。

---

## 6. 工作区标识与清理

### 结论

- `workspace.id = sha256(JSON.stringify([dev, ino, root]))`，Windows 上 `root` 先转小写（`workspace.mjs:159-165`，`storageKey` 见 `storage.mjs:10-12`）。
- 同一目录重复选择得到同一个 ID。目录被移动、改名或删除后重建（inode 改变）会得到**新 ID**。
- 移除工作区时**不清理**任何按工作区存放的设置（权限规则、MCP 信任、自动化计划都会留下孤儿记录）。

### 细节

- 来源：
  - `approveWorkspace(path)` 先 `realpath`，再 `stat`，然后计算 ID（`workspace.mjs:159-165`）。
  - `checkRoot` 在每次使用时复核 `dev`、`ino` 和路径（`workspace.mjs:168-180`），不一致时报「工作区位置已变化，请重新选择」。
  - 自动化启动时也会核对 `verified.id !== workspace.id`（`main.mjs:969-970`）。
- 附加目录的 ID 同样是 64 位十六进制（`main.mjs:166-182`）。附加目录只登记在 `workbench.workspaces[].folders`，不改变工作区 ID。
- 移除工作区：
  - `manage-sidebar("workspace", id, "delete", count)`（`main.mjs:2884-2900`）会删除其全部会话（走 `forgetSessions` 和 `cleanDeleted`）。
  - 然后 `workbench.workspaces = filter(...)`。
  - 有子代理运行时拒绝执行（`main.mjs:2888-2889`）。
- 不会被清理的按工作区数据：
  - `permission-rules.json` 不清理。规则页列出的孤儿工作区 `title` 为空（`main.mjs:2462-2467`），渲染层显示「已移除的工作区」（`ui/tool-settings.js:658`）。
  - `mcp-trust.json` 不清理（`mcp.mjs:631-634`）。
  - 自动化计划保留 `workspaceId`，显示为「工作区已移除」（`main.mjs:904`、`ui/workbench-automation.js:606`），启动时报错（`main.mjs:960`）。
  - 移除附加目录也明确不清权限规则（注释在 `main.mjs:2631`）。
- 同一目录重新添加后 ID 不变，所以上面这些孤儿数据会**自动重新生效**。

---

## 对记忆功能的接入建议

1. **单独存储**：在 `<userData>/local-workbench/` 下新建记忆存储，比如 `memory.json` 放开关、整理模型、个人资料和全局偏好，`memory/<workspaceId>.json` 放工作区偏好和摘要。
   - 写法照 `permission-rules.mjs`：`schemaVersion` + 读取时逐条校验 + `modify` 串行写 + `writeJson` 原子替换。
   - 不放进 `workbench.json`，理由有二：`record()` 每次都整份重写；`touchSession` 每轮都会写这个文件。
   - 摘要多时考虑按工作区分文件，避免每次写一条摘要都重写全部。
2. **不进 `state()`**：照 `automation-state`、`web-search-settings`、`list-permission-rules` 的做法，单独提供一个 `memory-state` handle。变更时 `send({ kind: "memory-changed" })`，渲染层的对应写法参照 `renderer.js:3780` 对 `automation-changed` 的处理。`state()` 里最多放一个布尔开关。
3. **下发 worker**：
   - 个人资料和偏好走「init 帧 + 变更帧」：照 `instructions` 的链路，`createRuntimeHost` 加参数，`runtime-host.mjs:306` 的 init 帧加字段，`worker.mjs:1364-1370` 加 `memory` 帧。
   - 工作区偏好需要按 workspace 区分，可以在 `authorize` 时按 `workspace.id` 选取。
   - 另一种做法：让 worker 像 `agents.current()` 那样每次授权直接读文件。
   - 在 `composePrompt` 里应像 `planGrant`/`goalGrant` 那样只给主会话（`!scope.parent && !side`），具体取舍待定。
4. **摘要触发**：在 `onEvent` 中满足 `type === "terminal" && !parent && workbench.sessions.some(id)` 时把会话标记为「待摘要」，再用空闲判定（复用 `idle(id)` 的条件，外加 `goal?.status !== "active"`）延迟入队。
   - 排除侧边追问：天然排除，`touchSession` 也只处理 `workbench.sessions` 中的会话。
   - 排除子代理：看 `event.parent`。
   - 自动化会话：看 `owner.automation`，是否排除待定。
5. **摘要队列**：照 `automation.mjs` 的 `drain`/`close` 写一个串行队列。
   - 门槛用 `initialized && model（或所选模型可用） && !exiting && !updateRestarting && 记忆开关`。
   - 每项一个 `AbortController` 并设超时。`will-quit` 时调用 `close()`。
   - 待摘要标记要持久化（或在启动后台扫描时重新计算），启动后可以继续。
   - **不计入 `pendingWork()`**。
6. **「只给升级后有新消息的会话」**：首次加载记忆模块时记一个 `since` 时间戳。只有请求 `endedAt > since`（`types.ts:302`）或在本次运行中收到 terminal 的会话才入队。启动扫描时可复用 `indexedSession().span.last`（`session-times.mjs:7-16`）比较。
7. **增量覆盖**：摘要记录里存 `throughRequestId`（或请求数）和 `updatedAt`。下一次只取这之后的 `searchableTurns`，原话来自 `desktopMessages`。
   - 「继续目标」「已批准计划，开始执行」这类合成原话需要识别出来。
   - 重新回答或回退后，`throughRequestId` 可能已经不存在，此时按全量重做。
8. **调模型**：在 Main 直接 `openModelStream`。
   - 当前模型：用 `settings`/`model`。
   - 指定模型：用 `modelFor`；它的报错文案是「子代理…」，需要另写一份，或像 `modelSearch` 那样自己写校验。
   - 参数：`reasoning: undefined`，`maxTokens` 设小一些，`purpose: "summary"` 或新值（只影响日志），`onUsage: recordUsage({ ...info, ...source })` 不带 owner，只计入统计。
   - 模型等待放在 `serializeTaskChange` 外，写回时再核对会话仍存在、开关和版本号未变。
9. **删除联动**：在 `cleanDeleted` 的循环里（`main.mjs:2828-2834`）按会话 ID 删除摘要。`deletions` 是持久化的，中途退出也能续删。移除工作区时，可以考虑同时清除该工作区的记忆；现有模块都不清理，这是一个产品决定。
10. **模型工具的回忆搜索**：新增 `memory` 类 hostCall，路径是 worker → runtime-host → Main。在 Main 里复用 `indexedTurns` + `searchSnippets`，按 `owner.workspace.id` 过滤；用 `isCurrentRun` 核对当前运行；按 PRD 限制片段数（≤5）。

## 风险/坑

- **`workbench.json` 写放大**：每轮开始和结束都会 `touchSession → record()`，整份重写。把摘要放进去会显著放大 IO，且会随 `state()` 推给渲染层。
- **`modelFor` 文案写死**：报错文案是「子代理所选的模型…」，记忆直接复用会显示错误的提示。
- **删除服务商或模型不级联**（`main.mjs:2196-2210`）：保存的「整理模型」引用可能失效，需要在使用时回落或报错，并在设置页提示。
- **purpose 不进用量页**：后台摘要的花费会混进同一个「服务 + 模型」行，用户无法区分。PRD 若要求「单独显示」，需要改 `usage-ledger` 的统计键或增加字段（会影响 `usage.json` 格式）。
- **工作区 ID 依赖 inode 和路径**：目录移动或重建后，旧记忆变成孤儿，新 ID 下没有记忆。移除工作区不清理数据，同目录重新添加时旧记忆会恢复。这既可以当作特性，也可能是隐私问题。
- **记录文件可能很大**：`sessions/<id>.json` 含完整 `messages`，`readJson` 每次读取整个文件。批量摘要应复用 `indexedSession` 缓存，并限制并发（`backgroundRows` 每批 8 个，见 `main.mjs:848-856`）。
- **分叉会话复制了原 `requestId`**（`apply-session-revision`），可能出现两条内容重叠的摘要。重新回答（`remove-last-turn`）会让「上次摘要到哪一轮」失效。
- **侧边追问的会话文件复制了主会话的 `messages`**，但 `requests` 为空。如果直接扫描 `sessions/` 目录（而不是遍历 `workbench.sessions`），会把侧边追问和子会话一起扫进来。
- **自动化会话会被自动删除**（`pruneAutomationSessions`），对应的摘要要随 `cleanDeleted` 一并删除，否则会留下孤儿。
- **`will-quit` 中 `host.close()` 和 `automation.close()` 都是同步触发**，不会等待正在进行的 `writeJson` 完成。摘要写回要用原子替换，并能容忍「生成了一半就退出」。
- **worker 重启**（`onExit`）不会经过 Main 的模型流，不影响在 Main 里跑的摘要；但开关等配置要能随 init 帧重新下发。
- **系统提示每轮重拼**（`worker.mjs:1050`）：偏好变化会让提示缓存失效。PRD 提到「只发生变化的部分附在用户消息后」是另一种方案，需要改 worker 的 `submit` note 链路（`worker.mjs:1436-1460`），不只是改 `composePrompt`。

## Caveats / Not Found

- 没有找到现成的「会话空闲超过 N 分钟」计时器。现有的「空闲」都是事件驱动（终态、子代理结束、压缩结束），延迟触发需要自己写。
- 没有找到任何「按工作区清理设置」的函数（已在 `mcp.mjs`、`permission-rules.mjs`、`agents.mjs`、`skills.mjs`、`main.mjs` 中 grep 确认）。
- `workbench.json` 没有 schema 版本号字段，「升级后」无法从现有数据判断，需要新增标记。
