# 记忆、偏好与会话摘要（契约与签名）

## Scenario: 记忆：资料与偏好、memory 工具与会话摘要（含自动归纳、本次用到的记忆与整理以前的会话）

### 1. Scope / Trigger

- 触发：改动 `memory.mjs`（存储）、`memory-tools.mjs`（worker 的提示段与工具）、`memory-summary.mjs`（摘要请求、归纳请求与队列）、`memory-used.mjs`（回复末尾标记的过滤）、Main 的 `memoryCall`/`summarizeSession`/`learnFrom`/`backfillCandidates`/`memory-*` 处理器、worker 的 `pushModelEvent` 与 `request-history.mjs` 的 `noteMemoryUsed`、`init`/`memory` 帧，或设置 › 记忆 页与回复下方的「本次用到的记忆」。
- 跨 Main、宿主、worker、渲染层，并新增持久化文件，属于 code-spec 深度。

### 2. Signatures

```js
// Main：<userData>/local-workbench 下
createMemory(directory, { now, log })            // load/close/settings/view/applied/state/setEnabled/setModel/saveProfile/
                                                  // savePreference/deletePreference/clear/recordCall/summary/summaries/putSummary/deleteSummary/removeSessions
                                                  // 伙伴笔记：notes/saveNote/deleteNote/clearNotes/replaceNotes/removePartner（见「伙伴」）
memory.json                                       // { schemaVersion: 1, enabled, since, model?, autoLearn?: false, clearedAt?, profile, global: { next, entries },
                                                  //   workspaces: { [id]: { next, entries, clearedAt?, dismissed? } }, stats }
// 工作区偏好条目 += auto?: { quote, session, at }（自动归纳的引文、来源会话、归纳时间）；dismissed 为删掉的自动归纳的指纹（各 16 位十六进制）
memory.settings()                                 // { enabled, since, model?, autoLearn: boolean, clearedAt: number（没有时为 0）, stats }
memory.learn({ workspaceId, session, inputs, items, startedAt })   // → { added, replaced, dropped: [{ text, reason }], skipped? }
memory.keepPreference({ workspaceId, entry }) / memory.setAutoLearn(boolean)
// memory-summary.mjs
learnMarker = "归纳用户偏好"; learnRequest({ inputs, existing }) / parseLearned(text) / learnPreferences(open, input, signal)
summaryRequest(...) → { context, through, incremental, inputs }   // inputs：这次整理涉及轮次的用户原话
summaryChars(turns)                               // 估算读入字数：每轮原话与回复各截 2000 字，合计封顶 16000
createSummaryQueue(...) → { touch, enqueue(id, options?), discard(match), wake, close }   // run(id, signal, options)
// memory-used.mjs（worker）
createTrailerFilter() → { push(event) → event[], used() → string[] }
usedEntries(view, ids, workspaceId, partnerId?) → [{ entry, text, auto? }]   // 最多 10 条
requestHistory.noteMemoryUsed(session, requestId, { entries?, conversations? })
// 历史行 += memoryUsed?: { entries: [{ entry, text, auto? }], conversations: [{ conversation, title }] }
memory-summaries/<workspaceId>.json               // { schemaVersion: 1, summaries: { [sessionId]: { title, content, through: { requestId, endedAt }, updatedAt } } }
memory-partners.json                              // 伙伴笔记，另存一份（见「伙伴」）；view() 有笔记时多 partners: { [partnerId]: [{ entry, text }] }
createRuntimeHost({ ..., memory, memoryCall })    // init 帧带 memory 视图；case "memory" → hostRequest(frame, "memory-result", memoryCall)
{ type: "memory", view }                          // 每次变更后推给已启动的 worker
// worker → Main（hostCall，字段不能叫 id）
{ kind: "memory", session, requestId, runId, op: "save"|"update"|"forget"|"search"|"read", scope?, entry?, text?, query?, conversation? }
// preload → Main
memoryState() / setMemoryEnabled(on) / setMemoryModel(ref | null) / saveMemoryProfile({ name, role, about })
saveMemoryPreference({ scope, workspaceId?, entry?, text }) / deleteMemoryPreference({ scope, workspaceId?, entry })
deleteMemorySummary(workspaceId, session) / clearMemory({ workspaceId } | { all: true })   // 都返回最新的记忆页数据
setMemoryAutoLearn(on) / keepMemoryPreference({ workspaceId, entry })   // memory-set-auto-learn / memory-keep-preference
startMemoryBackfill() / stopMemoryBackfill()      // memory-start-backfill / memory-stop-backfill，都返回最新的记忆页数据
// 记忆页数据 += autoLearn、clearedAt；工作区条目的 auto 另带 title（来源会话已删除时没有）；
//   backfill: { pending, chars, running?: true, done?, total? }
send({ kind: "memory-changed" })                  // 对话写入、摘要生成后；渲染层重读记忆页并刷新上下文详情
// context-usage 结果（Main 补，不改 worker 返回）
memory?: { profile: boolean, preferences: number }
```

### 3. Contracts

- 存储：
  - 首次加载（文件不存在）缺省开启，并把 `since` 落盘；之后重启 `since` 不变。只整理最后一轮结束晚于 `max(since, clearedAt, 已有摘要的 through.endedAt)` 的会话（不回溯升级前）。
  - 重新打开开关、全部清空时 `since = now`；按工作区清空时记 `clearedAt`。逐条删除的摘要留墓碑（`content: ""`，保留 `through`），该会话有新消息前不重新生成。
  - 编号：`g`/`w` 加本范围自增 `next`，删除后不复用（伙伴笔记为 `p`，见「伙伴」）。条目删光的工作区也持久化 `next`，全部清空保留各工作区的 `next`。
  - 上限：每条偏好 200 字；全局、每个工作区各合计 1200 字；资料：称呼 20、岗位 40、补充 500；按码点计。同范围同内容（折叠空白、忽略大小写）视为重复：工具保存返回已有条目并带 `existing: true`，界面编辑报错。
  - 凭据形态（`sk-`/`ghp_`/`glpat-` 等前缀、`AKIA…`、`Bearer …`、JWT、「密码/密钥/token… = 值」）拒绝存为偏好或资料；摘要输入与输出用 `redact` 打码。
  - 每个工作区最多 200 条有内容的摘要，超出时最旧的转成墓碑；删除会话时在 `cleanDeleted` 里连墓碑一起删。
- 提示词（worker）：
  - `memoryPrompt(view, workspaceId)` 先【个人资料】，再【记住的偏好】：本工作区条目在前、全局在后，带编号，顺序稳定、不带时间（不无谓破坏提示缓存）。
  - 子代理与侧边追问同样带记忆段，与全局指令一致。
  - 授予 `memory` 工具时（开关开启且不是子代理）在主会话说明后加固定一行 `memoryGuide`；伙伴对话换成 `partnerMemoryGuide`、工具多 `partner` 范围，规则见「伙伴」。没有伙伴的会话，视图、提示段与工具定义逐字不变。
- 工具写入：
  - save/update/forget 先在 worker 判定：本轮原话（`requestHistory.spokenInput`，目标续轮与批准计划的合成原话为空）或已送达插话（`record.steers`）含「记住、记下、记一下、别忘了、忘记、忘掉、不用记、remember、forget」之一，且 `evidence` 是该段原文的子串。
  - 侧边追问、自动化（`subagentScopes` 为 `inline`）只能 search/read。
  - Main 再核对：会话在 `workbench.sessions`（侧边追问按 `sideChats`）、`isCurrentRun`、写入时会话不是 `automation`。
  - 写入不弹审批卡，结果把编号、范围与剩余字数回给模型（本轮系统提示不变）。
- 回忆：
  - search 先按摘要（标题与正文须含全部关键词）、再按原文（`indexedTurns` 取最长关键词），合计最多 5 条。
  - read 有摘要给摘要（≤2000 字），否则给最近几轮原文（≤3000 字）。
  - 都限本工作区、不含当前会话（侧边追问不含所属主会话）。
- 摘要：
  - 主会话一轮 `terminal`（无 `parent`、不是 `automation`）后 `touch` 计时 5 分钟。到时复核 `sessionBusy`、`subagentsBusy`、排队、`goal.status !== "active"`，不空闲就跳过，等下一次终态。
  - 启动扫描对 `span.last` 晚于下限的会话直接入队；`summarizeSession` 读正文前先用缓存的 `indexedSession(id).span.last` 短路。
  - 增量：能找到 `through.requestId` 时只带旧摘要与之后的轮次（尾 10000 字）；否则全文取头 6000、尾 10000 字。系统提示含固定标记「生成会话记忆摘要」。
  - 用 `memory.model` 指定的模型（`modelFor` 失败时回落当前模型，记忆页 `modelMissing`）、关推理、`maxTokens` 1200，只接受 `stopReason === "stop"`。
  - 用量不带 owner（只计按天统计），并累加 `stats`。
  - 队列一次一个、60 秒超时，不计入 `pendingWork()`。
  - 写回核对：开始时间早于 `since`/`clearedAt` 或该会话摘要的 `updatedAt` 时丢弃；会话已删除时丢弃。
- 自动归纳：
  - 摘要写回成功后，`autoLearn` 开着、不是整理旧会话、`inputs` 非空时，Main 的 `learnFrom` 用同一个整理模型（关推理、`maxTokens` 600）发一次归纳请求，系统提示含标记「归纳用户偏好」；输入是 `<preferences>`（本工作区与全局偏好，带编号，自动归纳另注）与 `<user_words>`（原话每条截 2000 字、合计 8000 字留最近的、打码）。
  - 回复只接受 `{"preferences": [{ text, quote, replaces? }]}`，`parseLearned` 取合法的前 3 条（`text`、`quote` 非空且不超过 200 字，`replaces` 形如 `w7`）；读不懂时记 `memory-learn-failed`。
  - `memory.learn` 串行核对：整理期间关掉记忆或自动归纳、`since`/`clearedAt`/本工作区 `clearedAt` 晚于开始时间时整批 `skipped: "changed"`；逐条丢弃 `invalid`（内容不合规或像凭据）、`quote`（引文空白规整后不在任一条原话里）、`sensitive`、`duplicate`（与本工作区或全局任一条相同）、`dismissed`、`replaces`（不是本工作区的自动归纳）。
  - 只记到本工作区；`replaces` 原位替换且编号不变，否则用新编号；已有 5 条自动归纳时先删 `auto.at` 最早的一条。
  - 手动偏好的 1200 字与 `left` 只算 `!auto` 的条目。编辑一条自动归纳（记忆页或对话里 update）或 `keepPreference` 后去掉 `auto`，按手动额度校验。删除自动归纳时把内容与引文的指纹加进 `dismissed`（最多 100 个，先进先出）；清空时一并清掉。
  - 口径段依次列本工作区手动、全局、本工作区自动归纳（`- w7（本工作区 · 自动归纳）…`），有自动归纳时说明末尾加「标『自动归纳』的是从用户以前的话里推断的，优先级低于其余条目」；没有自动归纳时口径段逐字不变。视图只下发 `auto: true`，不下发引文。
  - 归纳失败（含与摘要共用的 60 秒超时、写入失败）记 `memory-learn-failed`（`reason`），只有退出时取消不记；结果记 `memory-learned`，压成白名单字段 `outcome`（如 `added 1 replaced 0 dropped quote,duplicate`），不写内容。
- 本次用到的记忆：
  - `memoryGuide`、`partnerMemoryGuide` 末尾各有固定一句，要求按下文记住的偏好（或你的笔记）做了调整时在最后一条回复末尾另起一行写 `<memory-used>编号，空格分隔</memory-used>`。说明里不写「【记住的偏好】」字样：没有偏好时系统提示不能出现这个小标题。
  - worker 的每路模型流（含子代理、手动压缩）都经 `pushModelEvent` 套 `createTrailerFilter`，`model-event` 与 `fail()` 补发的 `error` 都先过滤再 `entry.stream.push`。过滤按内容块扣住可能是标记开头的尾巴（连同前面的空白；标记候选超过 120 字即放出），结束（`text_end`/`done`/`error`）时完整、合格、位于末尾的标记丢弃并记编号，否则补发一条 `text_delta`；`partial`、`text_end.content` 与最终消息的文本块都改为去掉标记的文字，保证各片段之和等于最终正文。
  - 只有顶层会话的请求（`scope.parent` 为空、不是 `purpose: "summary"`）记录：结束事件推给运行时之前，编号经 `usedEntries` 按当时的视图换成条目（g 全局、w 本工作区、p 这位伙伴的笔记，对不上的丢弃）；memory read 成功后记 `{ conversation, title }`（最多 5 个）。`noteMemoryUsed` 直接改已保存的那条原话记录（存盘进行中替换整张表会被旧表覆盖），随终态存盘落盘。
  - 回复下方的折叠行 `.turn-memory` 只在请求结束、`memoryUsed` 有内容时出现；会话行经渲染层 `openSession` 打开，`sessionExists` 为假时停用并写「（已删除）」。主会话、伙伴对话与侧边追问显示；群聊、自动化推送、子代理结果只去掉标记。
- 整理以前的会话：
  - 候选：`workbench.sessions` 里非自动化、`span.last` 晚于 `max(clearedAt, 本工作区 clearedAt)` 且不晚于 `max(since, 本工作区 clearedAt)`、`summaryChars > 0`、没有摘要也没有墓碑（摘要文件读不出按已有跳过）的会话，按 `span.last` 从新到旧。`clearedAt` 本版起由全部清空写入，旧的全部清空无从区分。
  - `memory-start-backfill`（记忆关闭报「记忆已关闭。」、没有模型报「请先配置模型。」）建立只在内存的进度 `{ total, done, queued }`，逐个 `summaries.enqueue(id, { backfill: true })`；`summarizeSession` 收到 `backfill` 时下限改为 `max(clearedAt, 本工作区 clearedAt, 上次摘要到的位置)`，不归纳，`finally` 里进度加一。
  - `memory-stop-backfill`、关掉记忆与清空都调用 `stopBackfill`：`discard` 移出排队中的旧会话项，`total` 改为 `done` 加进行中的那个，进行中的做完为止。同一会话再次入队时合并选项，整理旧会话的标记不被普通入队覆盖。退出后不续做。
- 退出：`will-quit` 先 `summaries.close()`、再 `memory.close()`。之后排队的读写跳过，退出时取消的整理不记账、不写回。harness 退出时 Main 仍在测试进程里运行，不这样做会在测试删除资料目录时写盘（`ENOTEMPTY`）。
- 读取失败：
  - `memory.json` 不存在才写缺省值。内容损坏（`SyntaxError`）先改名为 `memory.json.broken-<时间>`，再按空记忆开始。
  - 读不出或格式未知时，本次按关闭处理且不写盘：修改与摘要写回都拒绝，记忆页显示原因。
  - 摘要文件读不出时抛错，不按空缓存（否则写回会覆盖其余摘要）；记忆页跳过该工作区，`removeSessions` 跳过它，不阻塞会话清理。
