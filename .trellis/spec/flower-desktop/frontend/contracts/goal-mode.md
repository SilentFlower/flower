# 目标模式续轮与清单

## Scenario: 目标模式：开关、续轮、清单与目标条

### 1. Scope / Trigger

- 触发：改动输入框的 `#goal-mode` 与「/goal」、`#goal-bar`（`ui/goal-bar.js`）、Main 的 `set-goal-mode` / `control-goal` / `approve-plan` 的 `options.goal` / `submitRequest` 与 `submitFirst` 的目标标记、`goal-mode.mjs` 的驱动、worker 的 `nextGoals` / `submittedGoal` / `goalCall`、`goal-tools.mjs`、`runtime-host.mjs` 的 `goal` 帧，或 `request-history.mjs` 的 `goal` 原话字段。
- 跨层：目标随会话记录保存；每一轮仍是一条普通请求，续轮是 Main 在会话空闲时提交的「继续目标」；目标标记随提交帧、桌面原话与历史行传递；模型经两个工具回到 Main 改状态。运行时不改。

### 2. Signatures

```js
// preload（处理器都要求 session 为当前选中会话或草稿）
setGoalMode(session, on, limit?)                 // limit: { tokens?: 10000..100000000 }，{} 为不限；不设轮数上限
controlGoal(session, action, value?)             // action: "pause" | "resume" | "end" | "limit"；limit 时 value 同上
approvePlan(session, requestId, toolCallId, { goal: true })
// state()
goal?: { draft: { tokens? } }                    // 开关打开、还没发出目标；此时只可能剩已结束的旧目标，优先给 draft
     | { goal: { objective, status, rounds /* 已做轮数 */, limit, base, tokens, activeMs, todos, runningSince?, planned?, summary?, reason?, waiting? } }
// workbench.json 会话项（可缺省）
{ goalDraft?: { tokens? }, goal?: { id, objective, status, limit: { tokens? }, base: { tokens? }, rounds, todos, requests: { [requestId]: tokens }, activeMs, createdAt, planned?, summary?, reason?, waiting? } }
// Main → worker
{ type: "submit", …, goal?: { objective, planned?, round?, wrapUp?, continued? }, goalNote?: string }
// worker → Main（runtime-host 转 goalCall，回 goal-result）
{ kind: "goal", session, requestId, runId, op: "todos", items } | { …, op: "finish", status, summary }
// 桌面原话 desktopMessages[requestId] 与历史行
{ input, …, goal?: { round, continued? } }          // 0.1.14 之前的行另带 limit（轮数上限），读取时忽略
// 模型工具（只在主会话的目标轮）
update_todos({ items: [{ text: 1..200 字, status: "pending" | "active" | "done" }] })   // 1..30 项，整份替换
update_goal({ status: "complete" | "blocked", summary: 1..2000 })                     // 结果带 terminate
```

### 3. Contracts

- 状态：`active`（进行中）、`paused`（已暂停）、`complete`、`blocked`、`limited`（预算用完）。进行中与已暂停为「未结束」：此时「目标」「计划」两个开关都停用，`set-goal-mode` 打开报「请先结束当前目标。」，`set-plan-mode` 打开报「目标进行中不能打开计划模式，请先结束目标。」，`submitRequest` 遇到 `plan` 标记报「目标进行中不能发送计划消息，请先结束目标。」（计划消息以提交计划结束，下一轮续轮会把计划直接执行，绕过审阅）。
- 开关：`goalDraft` 存在即开关打开，与 `planMode` 互斥（打开一个删去另一个）；草稿只在内存，发出第一条后随会话保存。`submit` 时 `goalDraft` 存在：`goals.start(owner, text)` 以原话为目标，删去 `goalDraft`，再按原路径提交；提交或入队失败时恢复开关与旧目标。
- 提交标记：`submitRequest` 与 `submitFirst` 交出请求前调用 `goals.marker(owner, continued)`：
  - `active`：本轮为第 `rounds + 1` 轮，帧带 `goal: { objective, round, wrapUp?, continued? }` 与 `goalNote`（「目标进度：第 k 轮，已用 X tokens（预算 Y）。」，没有预算时不写括号；当前清单；收尾轮另加「tokens 预算已用完，这是最后一轮：…」）；提交后 `commit(requestId)` 计轮并登记。
  - `paused`：帧只带 `{ objective, planned? }`，不计轮；因没调用工具而暂停（`waiting`）时用户发消息先恢复为 `active` 再计轮，续轮不恢复。
  - 收尾轮：只在设了预算且已用 tokens（输入含缓存读写加输出，与用量统计同口径，子代理计入父请求）`>= limit.tokens` 时。预算是软上限，一轮之内不打断。轮数不设上限（2026-12-15 按 Codex 改，`12-15-desktop-goal-budget`）：不设预算时一直续到模型标完成或卡住、某轮没调用工具、某轮失败或被停止、应用退出或用户暂停。
- 上限与迁移：`goalLimit` 只接受普通对象、只有可选的 `tokens` 键（1 万–1 亿的整数），缺省 `defaultGoalLimit = {}`；IPC 传 `rounds` 一律拒绝。读取会话记录（`storedGoalDraft`、`restoredGoal`）时先去掉 `goalDraft`、`goal.limit`、`goal.base` 中旧的 `rounds` 再校验：`{ rounds: 20 }` 读成 `{}`，`{ rounds, tokens }` 保留 `tokens`，`tokens` 非法时整条按没有处理；旧的 `limited` 目标保留状态。
- worker：`submit` 帧里 `nextGoals.set(session, submittedGoal(frame.goal))`，授权时 `goalGrant = 主会话且非侧边追问 && nextGoals.get(owner)`：系统提示在计划段的位置追加 `goalPrompt(objective)`（同一目标期间不变），工具追加 `update_todos`、`update_goal`；子代理与侧边追问没有。`goalNote` 与批准消息的说明一起拼进 `note`（只进模型提示，不存原话）；目标来自计划卡（`planned`）时批准消息的说明换成 `goalApprovedNote` 一句，计划全文只在目标里出现一次。原话存 `goal: { round, continued? }`。
- 判停（`goals.event` 的终态）：本轮标了 `complete` / `blocked` → 不再续；成功且为收尾轮 → `limited`；成功但整轮没有 `tool_started` → `paused` + `waiting`；成功 → 仍 `active`；`cancelled` → `paused`「你停止了这一轮」；`failed` / `denied` → `paused`「这一轮失败：<首句>」；`interrupted` → `paused`「这一轮被中断」。目标已结束或换了新目标（`goal.id` 不同）时按普通消息处理。
- 早到事件：运行时先开始运行再回执提交，`started`、`tool_started`、终态都可能早于 `commit`。有未结束目标的会话，未登记请求的事件先记在 `early`（最多 50 条），登记时并入；终态也早到时登记即判定。
- 续轮（`goals.settle(id)`，经 `serializeTaskChange`）：目标 `active`、会话不忙（`sessionBusy` 含运行与压缩；待批准与提问都在运行中的请求里）、没有未结束的子代理、本机队列为空且未暂停时，`submitRequest(id, { input: "继续目标", continued: true })`。调用点：主会话终态（排在 `queue.receive` 派发之后）、子代理终态、压缩结束、`control-goal`。提交失败时暂停「续轮未能发出：…」并提醒。工作进程退出（`onExit`）时 `pauseAll("工作进程已关闭")`；重启读取时 `active` 转为 `paused`「应用重启后已暂停」。
- 提醒：`noticeTerminal(session, event, goal)`：目标仍进行中的一轮 `{ quiet: true }` 不标未读不提醒；目标停下时按 `{ status, text }` 提醒一次（「目标已完成」「目标卡住：…」「目标预算已用完」「目标已暂停：…」）；用户自己停止（`cancelled`）不提醒；免打扰只标未读。目标进行中时后台子代理结束（`noticeSubagent`）也不提醒，结果由续轮收回。
- 操作：`pause` 只停续轮，当前轮做完；`resume` 从 `paused` 或 `limited` 恢复，`limited` 时 tokens 预算加一份 `base.tokens`（最多 1 亿），`base` 没有 tokens（升级前按轮数用完的目标）时 `limit` 改为 `{}`、不再设限；`limit` 同时改 `limit` 与 `base`；`end` 删去目标，记录与对话保留。
- 记账：`recordUsage` 拿到本轮累计用量后 `goals.usage(session, requestId, totals)` 更新 `requests[requestId]`，只推送界面，本轮结束随目标写盘。用时为各轮 `started` 到终态之和，进行中的一轮由界面按 `runningSince` 计入。
- 计划卡：`approve-plan` 带 `{ goal: true }` 时，现有校验之外要求没有未结束的目标，`goals.start(owner, "执行已批准的计划「标题」：\n\n正文", { planned: true })` 后照常排队批准消息；入队失败恢复旧目标。
- 渲染层：目标条在排队栏上方；进度为「已用[ / 预算] tokens · 用时」，不显示轮数；待发为「发出的下一条消息就是目标 · 不限 tokens」或「· tokens 预算 N 万」；「调整预算」的表单只有「tokens 预算 [ ] 万」一栏，留空为不限，提示「留空为不限；与用量统计同口径，一轮之内不打断」；`limited` 状态名「预算用完」，说明「最后一轮已总结做到哪、还差什么；可以再给一份预算接着做。」，显示「再给 N tokens」（没有原预算时为「继续」）与「结束」，`complete` / `blocked` 显示依据（Markdown）与「关闭」；结束前确认；原话带 `goal.continued` 的一轮显示为分隔行「继续目标 · 第 k 轮」、不显示气泡；目标轮数增加时重读历史（续轮由 Main 提交，界面没有原话）。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `set-goal-mode` 的会话不是当前选中会话或草稿，或 `on` 不是布尔值 | 「无效的目标模式选择。」 |
| 上限不是普通对象、有 `tokens` 以外的键（含旧的 `rounds`）、tokens 不是 1 万–1 亿的整数 | 「无效的目标上限。」 |
| 有未结束的目标时打开目标开关 / 开始新目标 / 计划卡转目标 | 「请先结束当前目标。」 |
| 有未结束的目标时打开计划开关 / 发送计划消息 | 「目标进行中不能打开计划模式，请先结束目标。」/「目标进行中不能发送计划消息，请先结束目标。」 |
| `approve-plan` 的 `options` 不是 `{ goal: true }` | 「无效的批准选项。」 |
| `control-goal` 的会话已切换 / 没有目标 / 未知操作 | 「会话已切换，请在当前会话操作。」/「当前没有目标。」/「无效的目标操作。」 |
| 暂停不在进行中的目标 / 继续已完成或卡住的目标 | 「目标不在进行中。」/「目标已结束，不能继续。」 |
| 续轮提交时目标已不在进行中 | 「目标已不在进行中。」（`submitRequest` 拒绝，不提交） |
| 目标工具来自子会话或已结束的运行 | 「只有主会话可以使用目标工具。」/「当前运行已结束。」 |
| 目标未结束以外调用目标工具 | 「当前没有进行中的目标。」 |
| 清单为空或超过 30 项 / 项为空或超过 200 字 / 状态不合法 | 「清单要有 1 到 30 项。」/「清单每项不能为空，最多 200 字。」/「清单项的状态只能是 pending、active 或 done。」 |
| 结束标记不是 complete、blocked / 依据为空或超过 2000 字符 | 「目标只能标为 complete 或 blocked。」/「依据不能为空，最多 2000 字符。」 |
| 读取时目标字段不合法 | 按没有目标处理 |

### 5. Scenarios and Examples

- Normal：打开开关发「核对两张报价表」，第 1 轮更新清单，空闲后自动续出第 2、3 轮（分隔行「继续目标 · 第 2 轮」，目标条「3 万 tokens · N 秒」），第 3 轮 `update_goal complete`，目标条显示已完成与依据，系统通知只有一次「目标已完成」。
- Base：
  - 自动编辑下第 1 轮待审批（单测跑命令、Windows 写工作区外的文件），期间 `rounds` 仍为 1，允许后接着做；
  - tokens 预算 1 万：第 1 轮两次请求共 1 万，第 2 轮的说明带「已用 10000 tokens（预算 10000）」与「tokens 预算已用完，这是最后一轮」，结束为「预算用完」、进度「1.5 万 / 1 万 tokens」；「再给 1 万 tokens」后预算为 2 万；
  - 升级：0.1.13 留下的 `goalDraft: { rounds: 20 }` 读成 `{}`；按轮数停在 `limited` 的目标显示「继续」，继续后不限；
  - 某轮只回文字：暂停等回复，用户回复「用 A」即恢复并计为下一轮；
  - 计划卡「批准并持续执行」：系统提示带计划全文，批准消息只附一句。
- Incorrect：只在 `commit` 时登记一轮，事件按登记表查。Windows 候选包 1 上 `started` 早于回执，用时一直是 0；工具调用若也早到，会把有工具的一轮当成「没调用工具」而暂停。Correct：未登记请求的事件先记在 `early`，登记时并入，终态早到时登记即判定。
- Incorrect：`view` 只要有目标就返回目标。目标完成后不点「关闭」直接打开开关，开关显示没打开、再点也关不掉，发出的消息却开了新目标（Check-All CHK-001）。Correct：`goalDraft` 存在时先返回 `{ draft }`。
- Incorrect：以轮数为主设缺省上限（原 D2，缺省 20 轮）。用户分不清「轮」是对话来回还是自动续跑，长任务做到第 20 轮就停，而真正的花费看 tokens。Correct：与 Codex 一样不设轮数上限，只留可选的 tokens 预算；防空转靠「一轮没调用工具就暂停」。
- Incorrect：把每轮进度写进系统提示。进度每轮都变，提示缓存每轮失效。Correct：系统提示只放不变的目标原文与规则，进度随消息的 `note` 交给模型。

### 6. Tests Required

- `testing/goal-mode.test.mjs`：上限校验与读取（`{}` 合法、`rounds` 与非法 tokens 被拒、`active` 转 `paused`）；升级（旧 `rounds` 去掉、tokens 保留、按轮数用完的目标继续后不限、`storedGoalDraft`）；开关与开始、第 1 轮标记与说明（不带 `limit`）；续轮只在空闲时提交、中间轮 `quiet`；不设预算时连续 25 轮不收尾；tokens 预算收尾、「目标预算已用完」、`resume` 加一份；等回复与回复后恢复、停止、失败、用户暂停；完成与卡住的提醒、清单替换；结束后迟到终态、续轮提交失败、`pauseAll`；早到的开始、工具调用与终态。
- `testing/goal-tools.test.mjs`：参数校验、交给 Main 的字段、`update_goal` 的 `terminate`、取消、目标说明长度。
- `testing/goal-mode-desktop.test.mjs`（真实 Main、Host、worker 与回环模型，每次对话请求报 5000 tokens）：开关与计划互斥、缺省待发 `{}`；三轮做到完成（系统提示、第 1 轮与续轮的说明、历史行的 `goal: { round, continued? }`、只提醒一次）；侧边追问与目标轮派出的子代理没有目标工具；等审批（自动编辑下的命令）、传 `rounds` 被拒、tokens 预算 1 万收尾、「继续」后预算 2 万、等回复、开关锁住、回复后恢复；计划卡转目标的提示与批准说明；重启后已暂停且清单保留。
- Windows `verify-goal-mode-windows.mjs`：开关与「/goal」、「调整预算」只有一栏且留空为不限；自动续轮的分隔行「第 k 轮」、进度「3 万 tokens · N 秒」、依据与清单、只提醒一次；等审批（写工作区外的文件）、tokens 预算 1 万用完为「预算用完」与「再给 1 万 tokens」、等回复与开关停用、回复后恢复；暂停与停止；重启后已暂停；计划卡转目标；深色 660 宽不溢出。
