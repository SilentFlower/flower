# 设计：Goal 目标模式

## 1. 边界

- 目标是会话状态，由 Main 保存和驱动：Main 决定何时自动发出下一轮、何时停；worker 只在目标轮里多给系统提示一段和两个工具，工具调用经 `hostCall` 回到 Main 改状态。
- 运行时（`packages/agent-runtime`）不改：每一轮仍是一条普通请求，续轮就是 Main 在会话空闲时提交的一条「继续目标」消息。
- 计划模式只加一个入口（审阅卡「批准并持续执行」），计划消息的授权、审阅卡推导不变。

## 2. 状态（会话记录，随 `persistChange` 落盘）

```js
// 开关打开、还没发出目标时：
owner.goalDraft = { rounds: 20, tokens?: number }          // 存在即开关打开；与 owner.planMode 互斥
// 目标存在时：
owner.goal = {
  objective: string,               // 目标原文；来自计划卡时为「执行已批准的计划「标题」」加计划全文
  status: "active" | "paused" | "complete" | "blocked" | "limited",
  id: string,                      // 目标标识：结束或换新目标后，旧目标迟到的终态不再改动新目标
  reason?: string,                 // 暂停原因：「你暂停了目标」「你停止了这一轮」「这一轮失败：…」「这一轮被中断」「续轮未能发出：…」「工作进程已关闭」「应用重启后已暂停」「这一轮没有调用工具，可能在等你回复」
  waiting?: true,                  // 因「没有调用工具」暂停：用户发消息即恢复
  summary?: string,                // 模型标完成或卡住时给的依据
  limit: { rounds: number, tokens?: number },
  base: { rounds: number, tokens?: number },  // 开始时的上限，「已到上限」后继续各加一份
  rounds: number,                  // 进行中发出的轮数（含用户消息）
  todos: { text: string, status: "pending" | "active" | "done" }[],
  requests: { [requestId]: number }, // 各轮请求的 tokens（随用量更新），汇总为目标已用
  activeMs: number,                // 各轮 started→terminal 用时之和
  createdAt: number,
  planned?: true,                  // 来自计划卡
}
```

- 读取时校验字段，不合法按无目标处理（旧会话没有这两个字段）。`structuredClone` 前后比较沿用现有 `persistChange`。
- 重启加载：`status === "active"` 改为 `paused`，`reason` 为「应用重启后已暂停」。工作进程退出（`onExit`）同理，原因「工作进程已关闭」。
- 会话删除随记录一起删除；归档不影响目标。

## 3. Main：`goal-mode.mjs`

纯逻辑与驱动，Main 注入宿主能力：

```js
createGoalDriver({ find, persist, submit, idle, usage, notify, announce, now })
  start(owner, objective, limit, { plan })      // 开关发出第一条或「批准并持续执行」时
  control(owner, action, value)                 // "pause" | "resume" | "end" | "limit"
  tool(session, requestId, op, args)            // worker 的 update_todos / update_goal
  marker(owner)                                 // 提交前调用：目标进行中返回本轮标记并记入 requests/rounds
  event(event)                                  // started / tool_started / terminal：计时、计工具调用、判停
  settle(id)                                    // 会话可能空闲时调用：满足条件即提交续轮
  pauseAll(reason)                              // 工作进程退出
```

### 3.1 提交时的标记

`submitRequest` 在交给运行时前调用 `marker(owner)`：

- 目标 `active`：`rounds + 1`，生成 `goal = { round, limit: limit.rounds, wrapUp }` 随提交帧交给 worker；返回的 `requestId` 记入 `requests`。
- 目标 `paused`：带 `goal = { paused: true }`（目标说明与工具照给，不计轮）；若 `waiting`，先转为 `active` 再按上一条计轮。
- 收尾轮：`round === limit.rounds`，或 `tokens >= limit.tokens`（tokens 用 `usage-format` 同口径：输入含缓存读写加输出，子代理计入父请求）。

### 3.2 判停（`terminal` 事件，只看本目标的请求）

| 本轮结果 | 目标变化 |
| --- | --- |
| 本轮调用了 `update_goal` | 已在工具调用时改为 `complete` / `blocked`，不再续 |
| 成功且为收尾轮 | `limited`（总结在本轮回复里，见 8） |
| 成功、没有任何 `tool_started` | `paused`，`waiting: true`，原因「这一轮没有调用工具，可能在等你回复」 |
| 成功、其余 | 仍 `active`，等 `settle` 续轮 |
| `cancelled` | `paused`，「你停止了这一轮」 |
| `failed` / `interrupted` | `paused`，「模型请求失败：<失败说明首句>」或「这一轮被中断」 |

### 3.3 续轮（`settle`）

条件全部满足才提交：目标 `active`；会话不忙（`sessionBusy` 为假：无运行、无压缩）；没有待批准与提问；没有未结束的子代理（`subagentsBusy`）；本机队列为空且未暂停；没有界面正在编辑的排队消息。

- 调用点：主会话请求 `terminal` 之后（排在 `queue.receive` 派发之后，队列有消息时由它先发）、子代理 `terminal` 且父会话空闲、压缩结束、目标「继续」、改上限。
- 提交：`submitRequest(id, { input: "继续目标", goal })`，`note` 为续轮说明（见 4.2）。提交失败按队列的做法暂停目标，原因写失败说明，不反复重试。
- 用户「暂停」只把状态改为 `paused`，当前轮照常做完；`settle` 见到非 `active` 即不续。

### 3.4 提醒

- `noticeTerminal` 先问驱动：本轮属于目标且目标仍 `active` 时不标未读、不提醒。
- 目标停下时（转为 `complete`、`blocked`、`limited`、`paused`）提醒一次：「目标已完成」「目标卡住：<依据首句>」「目标已到上限」「目标已暂停：<原因>」；用户自己点暂停、停止不提醒（与现有「用户主动取消不提醒」一致）；免打扰只标未读。

### 3.5 IPC 与界面状态

- `set-goal-mode(id, on, limit?)`：开关与待发上限；打开时关闭 `planMode`；目标存在时拒绝（「先结束当前目标」）。
- `control-goal(id, action, value?)`：`pause`、`resume`、`end`、`limit`（`{ rounds, tokens? }`，轮数 1–200，tokens 1 万–1 亿或不限）。`resume` 从 `limited` 恢复时各加一份 `base`。
- `submit`：草稿或会话 `goalDraft` 存在时，这条消息以原文为目标调用 `start`，清除 `goalDraft`，再按现有路径提交（会带上第 1 轮标记）。
- `approve-plan(id, requestId, toolCallId, { goal: true })`：现有校验之外要求没有目标；`start` 以计划为目标，再排队批准消息。
- `changePlanMode(owner, true)` 在目标存在或 `goalDraft` 存在时：前者拒绝（「目标进行中不能打开计划模式」），后者清除 `goalDraft`。
- `state.goal`（当前选中会话）：`{ draft?: {rounds, tokens}, goal?: { …目标字段, tokens } }`，tokens 由 `usage.requests(id)` 汇总 `requests`；`announce` 时刷新。

## 4. worker

### 4.1 提交帧与授权

- `submit` 帧带 `goal`（Main 生成）：`nextGoals.set(session, frame.goal)`，与 `nextPlans` 同理——Main 只在会话空闲时交出请求，正要开始的就是最近提交的那条。`requestHistory.submit` 的原话里存 `goal: { round, limit, continue? }`，供历史行显示续轮分隔。
- `authorize`：`goalGrant = !scope.parent && !side && nextGoals.get(owner)`。有 `goalGrant` 时：
  - 系统提示末尾追加 `goalPrompt(objective)`（目标原文与规则；同一目标期间不变，不破坏提示缓存）；
  - 工具追加 `update_todos`、`update_goal`。没有目标的会话工具与提示完全不变。
- 计划卡转目标时，批准消息的 `note` 改为一句「已批准的计划全文见系统提示中的目标」，避免计划全文在上下文中出现两次。

### 4.2 提示原文（定稿以实现为准，长度从紧）

- 系统提示段：「当前是目标模式，目标：\n<objective>\n\n一轮接一轮推进，不用等用户说继续。开始时和每完成一步用 update_todos 更新清单。标完成前逐项对照目标核对证据（改动的文件、运行的命令与结果、测试）；全部达成才用 update_goal 标 complete 并写出依据。缺权限、缺信息或需要用户决定而无法推进时，用 update_goal 标 blocked 并写明缺什么。不要为了结束而降低标准。」
- 续轮说明（`note`，只交给模型）：「继续推进目标。第 k/N 轮，已用 X tokens（上限 Y）。当前清单：\n- [x] …\n- [ ] …」；收尾轮追加：「这是最后一轮：不要开始新的工作，总结已完成的、还差的和建议的下一步。」
- 用户在目标期间发的消息也附同样的状态行（不含「继续推进目标」）。

### 4.3 工具

```js
update_todos({ items: [{ text, status: "pending" | "active" | "done" }] })  // 1–30 项，每项 ≤ 200 字；整份替换
  → hostCall("goal", { op: "todos", session, items }) → "清单已更新（3/7 已完成）"
update_goal({ status: "complete" | "blocked", summary })                    // summary 1–2000 字，必填
  → hostCall("goal", { op: "finish", session, status, summary }) → { terminate: true }，本轮结束
```

- Main 只接受当前运行中、属于该会话目标的请求发来的调用；目标已不在 `active`/`paused` 时报「当前没有进行中的目标。」。
- `tool-display.mjs`：「更新清单（3/7 已完成）」「标记目标已完成」「标记目标卡住」；`ui/agent.js` 的 `toolActions` 加两项。

## 5. 界面

- 工具栏：「计划」旁加「目标」开关（图标 + 文字，`aria-pressed`），目标存在时两个开关都停用并在 `title` 写明原因；「/」菜单加 `goal`「目标模式」。
- 目标条 `ui/goal-bar.js` + `goal-bar.css`，放在排队栏（`#queue`）上方：
  - 待发：「目标模式：发出的下一条消息就是目标 · 最多 20 轮 · 不限 tokens」与「调整上限」。
  - 进行中：状态点、「第 3/20 轮 · 4.1 万 tokens · 6 分」、目标原文（收起时只显示首行，多行或超过 80 字时有「全文」）、「暂停」「调整上限」「结束」、清单展开钮「清单 3/7」。
  - 已暂停 / 已到上限：原因一行，「继续」「结束」；已完成 / 卡住：依据（Markdown，折叠），「关闭」。
  - 「结束」进行中先确认（「结束目标？对话记录会保留。」）。
- 对话：原话带 `goal.continue` 的请求显示为一行分隔「继续目标 · 第 k/N 轮」，不显示气泡与编辑按钮；回复照常。
- 审阅卡：「批准并执行」旁加「批准并持续执行」，会话有目标时停用并说明。

## 6. 兼容与回退

- 新字段都是可选的；旧版本读到 `goal`、`goalDraft` 会忽略（会话记录按已知字段读取），回退后不再续轮。
- 运行时、记账、队列格式不变；`request-history` 原话多一个可选 `goal` 字段，旧版本显示为普通消息。
- 规格：`workbench-contracts.md` 新增「目标模式：开关、续轮、清单与目标条」场景；计划模式场景补「批准并持续执行」；`windows-verification.md` 加目标模式一节。

## 7. 风险

- 模型过早标完成：靠证据要求与清单约束；依据显示在目标条，用户可「继续」或发消息纠正（D1 的代价）。
- tokens 统计含缓存读：长目标的 tokens 增长快，上限按界面同口径计算，提示文字写「与用量统计同口径」。上限是软上限：一轮内不打断，超出后再做一轮收尾。
- 续轮与队列、审批、子代理的竞态：`settle` 统一走 `serializeTaskChange`，条件在提交前再核对一次；集成测试覆盖排队消息、待批准、后台子代理三种等待。
- 上下文夹具：目标段与两个工具只在目标轮出现，`context-continuity` 不受影响；目标轮的提示长度另有单测约束。

## 8. 实现中的调整

- 运行时先开始运行、再回执提交，`started`、`tool_started` 甚至终态都可能早于 `commit(requestId)` 到达（`goal-candidate-1` 实测用时一直是 0 秒）：有进行中或已暂停目标的会话，未登记请求的事件先记在 `early`（最多 50 条），登记时并入；终态也早到时登记即判定，终态提醒已按普通消息发出，不再提醒。
- 「已到上限」不另存依据：最后一轮的总结就是会话里最近的回复，目标条只写「最后一轮已总结做到哪、还差什么」，按钮为「再做 N 轮」（N 为原上限）与「结束」。
- 自动化计划的运行从不带目标（各次运行是新会话，`submitRequest` 时没有目标）；用户之后在该会话里开目标与普通会话相同，不另设限制。
- 目标的系统提示段与计划段同位（「向用户提问」说明之后、口径偏好之前），不在末尾：口径偏好要在最后；同一目标期间原文不变。
- 续轮由 Main 提交、界面没有原话：渲染层在目标轮数增加时重读历史，分隔行随即出现。
- 改上限用目标条上的「调整上限」文字按钮（待发与进行中、已暂停都用它，行内表单），不另设「⋯」菜单；目标原文收起时只显示首行（计划卡转来的目标首行就是「执行已批准的计划「标题」：」），点「全文」展开。
- 开关打开时（只可能剩已结束的旧目标）状态优先给出待发上限，目标条显示待发状态；目标进行中时后台子代理结束不提醒，由续轮收回结果（Check-All CHK-001、CHK-002）。
