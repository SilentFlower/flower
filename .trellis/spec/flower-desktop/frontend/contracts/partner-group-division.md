# 伙伴群聊分工：负责人、计划卡与交接（契约与签名）

## Scenario: 伙伴群聊分工：负责人、计划卡与逐步交接

### 1. Scope / Trigger

- 触发：改动 `group-turns.mjs` 的分工函数（`divisionInput`、`divisionPlan`、`stepInput`、`stepFiles`、`checkedDivision`、`createDivisionTool`、`divisionPrompt`），`groups.mjs` 的 `kind: "plan"` 条目与读回，`group-chat.mjs` 的 `leader`、`divide`、`editPlan`、`cancelPlan`、`startPlan`、`resolvePlan` 与 `rounds` 的 `division` / `plan` 两种轮次，worker 的 `nextDivisions` 与授权里的 `divisionGrant`，Main 的分工 IPC 与 lane 提交帧的 `plan` / `group.division`，或渲染层的计划卡、`#group-divide`、群设置页 `#group-leader`。
- 在群聊之上新增一类只读的计划消息、一种持久化条目与 5 个 IPC，跨 Main、worker、渲染层，属于 code-spec 深度。决定见 `.trellis/tasks/archive/2026-12/12-15-desktop-group-division/prd.md`（D1–D3）。
- 自动安排分工（`.trellis/tasks/archive/2026-12/12-16-desktop-group-auto-division/prd.md` D1–D4）：改动 `group-turns.mjs` 的 `judgePrompt`、`judgeInput`、`parseJudgement`，`group-chat.mjs` 的 `judging` 轮次、`judgeTurn`、`endDivision`、`discussPlan` 与群的 `autoDivide`，Main 的 `judgeDivision` 与 `discuss-group-plan`，或群设置 `#group-auto-divide-slot` 时同样适用。

### 2. Signatures

```js
// group-turns.mjs（纯函数）
divisionToolName = "propose_division"; divisionLimits = { steps: 6, summary: 200, task: 300 }; divisionPrompt: string
checkedDivision(args, names?) → { summary, steps: [{ member, task }] }   // names 给出时 member 须为群成员名（不分大小写、可带 @，换成原名）
createDivisionTool(isPlanRun, names) → pi 工具                         // parameters.steps.items.member 为 enum: names；执行后 terminate
divisionPlan(snapshot, requestId) → { summary, steps } | undefined      // 本轮最后一次 isError 不为真的 propose_division，只按结构核对
stepFiles(snapshot, requestId) → string[]                               // 成功的 write_file / edit_file 的 path，write_report / analyze_excel 回执的 artifacts，去重
divisionInput({ group, messages, first?, request, members: [{ name, intro, writeMode }], revision?: { summary, steps: [{ name, task }], feedback } }) → string
judgePrompt: string                                                      // 含识别标记「判断要不要分工」，只输出 {"divide": true|false}
judgeInput({ group, leader, members: [{ name, intro }], messages: 群聊记录, request }) → string
  // 成员简介截 280 字；messages 只取用户消息与说完的成员发言，最近 12 条、每条截 600 字；request 包在 <user_request> 里
parseJudgement(text) → boolean | undefined                              // 纯 JSON 或 json 围栏，divide 须为布尔值
stepInput({ group, request, summary, steps: [{ name, task, status }], index, handoffs: [{ index, name, text, files }], notes }) → string
// groups.mjs
groupFields({ name, members, leader?, autoDivide? }, exists) → { name, members, leader?, autoDivide?: false }
  // leader 不是成员时不返回（即第一位）；autoDivide 只在 false 时返回，不是布尔值时抛「无效的自动安排分工设置。」
update(id, messageId, patch | (entry) => patch)                                  // 函数在串行写入里按当前内容计算，抛错则不改
groups/<id>.json messages +=
  { id, kind: "plan", at, leader, request, summary, notes: string[], dirty?,
    steps: [{ partner, name, avatar, task, status: "pending"|"running"|"done"|"failed"|"skipped"|"stopped"|"interrupted", message?, failure? }],
    status: "draft"|"running"|"paused"|"done"|"stopped"|"revised"|"cancelled" }
  plan 条目 += { auto?: true（自动安排的）, source?: 原消息 ID, discussed?: true（改为讨论，与 status: "cancelled" 同写） }
  member 条目 += { division?: true（负责人拟计划的占位）, step?: { plan, index }, files?: string[] }
  user 条目 += { division?: "request"|"auto"|"revision"|"note" }
  round 条目 end += "plan-done"
// workbench.json
groups[] += { leader?: 伙伴 ID, autoDivide?: false }   // 只记关掉的，缺省与旧群为开
// Main → worker（负责人 lane）
submit 帧 = { session: lane, input: divisionInput(...), plan: true, group: { spoken: 原话, division: true } }
// state
state.groups[] += { leader, autoDivide: boolean }；busy 不含失败暂停的计划
state.group += { leader, mode?: "discussion"|"judging"|"division"|"plan", paused? }   // next 只在讨论时有
// createGroupChat 依赖 += judge(input + { partner: 负责人伙伴 ID }, signal) → Promise<boolean>，出错、超时抛错
// Main：judgeDivision 用负责人伙伴的固定模型（partnerTarget），没有时用当前模型；openModelStream({ purpose: "division",
//   reasoning: undefined, maxTokens: 200, signal: AbortSignal.any([signal, timeout(10s)]) })，用量按 usageSource 记入按天统计
// preload → Main
saveGroup({ ..., leader?, autoDivide? }) → { id, name, members, leader, autoDivide }
divideGroup(id, text) / editGroupPlan(id, planId, [{ partner, task }]) / cancelGroupPlan(id, planId)
discussGroupPlan(id, planId)   // 改为讨论，要求已配置模型
startGroupPlan(id, planId) / resolveGroupPlan(id, planId, "retry"|"skip"|"stop")
```

### 3. Contracts

- 负责人：`leaderOf(group)` 为设定且仍在群里的成员，否则第一位成员；`save` 时 `leader` 不在新成员里就删掉；删伙伴不改 `leader` 字段，取用时回到第一位。
- 轮次互斥：`rounds` 里每个群至多一项，`kind` 为 `discussion`（原群聊轮次）、`division`（`{ request, notes, speaking?, stopped? }`）或 `plan`（`{ plan, index?, speaking?, stopped?, paused? }`）。`claim` 先同步占住轮次再做异步准备，失败交还；用户操作（`send`、`divide`、`editPlan`、`cancelPlan`、`startPlan`、`resolvePlan`）按群经 `serial` 串行。提交统一走 `speak`：追加成员占位（`marks` 带 `division` 或 `step`）、提交、每次 `await` 后核对轮次，返回 `{ status: "sent"|"void"|"failed", message }`。
- 拟计划（D1）：`divide` 在没有轮次、没有草稿时追加 `division: "request"` 的用户消息，把负责人上次之后的群消息（`unseen`，不含这次任务）、任务、成员名单与权限（只读写明「只读：不能改文件、不能运行命令」）交给负责人的 lane，`seen` 记为这次任务。worker：`nextDivisions` 只在群 lane（`sessionProfiles` 有 `group`）的计划消息且 `group.division === true` 时为真；授权时 `divisionGrant` 把 `submit_plan` 换成 `createDivisionTool(planned, 成员名)`、`planPrompt` 换成 `divisionPrompt`，只读工具、`planRun` 兜底与只读子代理与计划消息完全相同；没有 `division` 的计划消息与普通群聊请求的工具和提示逐字不变。成员名由运行时按 enum 先校验，不对时错误交回模型改。终态：`divisionPlan` 取到且至少一步的成员名能对上当前成员时撤下占位、追加 `draft` 计划（`notes` 为拟计划期间的补充，Git 项目且 `gitChanges(withFolders(workspace)).total > 0` 时记 `dirty`），`finished(group, "plan-ready")`；取不到按普通发言（`finalReply`，`silent` 不留痕）；取消写 `stopped`，失败写 `failed`。拟计划没有结束行。
- 修改意见（R3）：没有轮次且有草稿时 `send` 改走重拟：草稿标 `revised`，追加 `division: "revision"` 的用户消息，新轮次的 `request` 沿用原任务、`notes` 为旧 `notes` 加这条意见，`divisionInput` 带 `revision`。有草稿时 `divide` 报错，要另起任务先取消。
- 调整（D2）：`editPlan` 只对 `draft`；`steps` 1 步起、不多于原步数，每步的伙伴须在群里、说明 1–300 字，名字与头像按当前成员重写，状态复位为 `pending`。`cancelPlan` 把 `draft` 标 `cancelled`。
- 执行（D2、D3、R4）：`startPlan` 只对 `draft` 且各步伙伴都在群里，计划标 `running` 后 `proceed`：取第一个 `pending` 的步骤，标 `running`，前面 `done` 的步骤取其交接发言的正文与 `files`，`stepInput` 提交给这一步成员的 lane（普通请求，按伙伴当前权限，`seen` 记为当前最后一条）。终态：成功时发言写 `spoke`、正文为 `finalReply`（空时「（没有写交接）」，不按 `NO_REPLY` 撤下）、`files` 为 `stepFiles`，步骤标 `done` 并记 `message`，接着下一步；全部完成计划标 `done`，结束行 `plan-done`。取消时步骤 `stopped`、计划 `stopped`、结束行 `stopped`。失败或运行时中断时步骤 `failed`，计划 `paused`（轮次保留、`state.groups[].busy` 为 false），`finished(group, "plan-paused")`；这一步成员已不在群里时步骤 `failed` 并写 `failure`。`resolvePlan`：`retry` 把这步复位为 `pending` 再执行，`skip` 标 `skipped` 继续，`stop` 停下计划。
- 补充：拟计划或执行（含暂停）中 `send` 只追加 `division: "note"` 的用户消息，并记进轮次或计划的 `notes`，不另开讨论；之后每一步的提示都带全部 `notes`（修改意见在前）。
- 停止：`stopGroup` 对拟计划与执行中都取消正在说的 lane（提交还没返回时由 `speak` 在返回后取消）；暂停中的计划直接 `closePlan(stopped)`。删伙伴正在说时按 `cancelled` 终态处理（`settleOn`）。
- 后台出错：`proceed`、`propose`、`settleOn` 的分工分支、暂停时停止的 `closePlan` 出错（如群聊记录写盘失败）都交给 `abandon`：轮次仍是这一个时取消正在说的 lane 并尽量把占位标 `failed`，计划尽量 `closePlan(stopped)`、拟计划 `closeDivision`；收尾再出错也从 `rounds` 移除并 `changed()`，群不会一直显示进行中。`speak` 提交成功后写记录出错时先 `cancel` 这条 lane，不让没人跟踪的请求在后台接着跑。
- 持久与恢复（R5）：`storedMessage` 按结构认 `plan` 条目（`steps` 至少一步，`notes` 补成数组）；第一次读到群时 `running` 与 `paused` 的计划改 `stopped`、其中 `running` 的步骤改 `interrupted` 并写回。工作进程退出时 `interrupt` 同样处理执行中的计划并写结束行 `stopped`；拟计划只把占位标 `interrupted`。
- 自动安排分工（12-16 D1–D4）：
  - 触发：`send` 在没有轮次、没有草稿、消息没有 @ 某位也没有 @所有人、`group.autoDivide !== false` 时，先读记录作为 `history`，再经 `claim` 占住 `{ kind: "judging", message, history, spoken: [原话], abort }`，追加不带标签的用户消息，后台 `judgeTurn`。其余分支（补充、修改意见、讨论中插话、继续讨论、安排分工）不判断。
  - `judgeTurn`：以负责人、成员（名字与简介）、`history` 与原话调用 `judge`；出错记 `failure`（被中止的不算）。返回后轮次已不是它就丢弃；`stopped` 时 `finish(group, "stopped")`；判为要分工且期间没有新消息时先同步 `rounds.set({ kind: "division", request: 原话, notes: [], auto: true, source: 消息 ID })`，再把用户消息改为 `division: "auto"` 并 `propose`（出错交 `abandon`）；其余 `begin(group, pending, false, [...spoken, ...pendingSpoken])`。日志 `{ category: "group-auto-division", decision: "divide"|"discuss", failure?, superseded? }`，不提示用户。
  - 判断期间：`send` 先同步把点名并入 `pending`、原话并入 `pendingSpoken` 并 `abort()`，再追加不带标签的用户消息（讨论读记录时等排队中的写入，第一位成员看得到它）；`halt` 标 `stopped` 并 `abort()`；`interrupt` 中止判断并写结束行 `stopped`；`busyOf` 报讨论中的文字；`view` 的 `mode` 为 `judging`。
  - 出卡：自动安排的轮次在 `settleDivision` 追加计划时带 `auto`、`source`；有草稿时的修改意见沿用草稿的 `auto`、`source`。没出计划（直接回答、NO_REPLY、失败、停止、提交失败）时由 `endDivision` 追加结束行（`quiet` 或 `stopped`），因此有「继续讨论」；手动安排分工的仍没有结束行。
  - `discussPlan`（串行）：`ready`；有轮次时报 `busyOf`；计划须为 `draft` 且 `auto`；标 `cancelled` + `discussed`；拟计划的负责人还在群里时把它的 `seen` 退回 `source` 的前一条（`source` 是第一条时删掉 `seen`），让它的提示带上原消息；没有轮次时 `begin(group, undefined, false, [plan.request])`（开放接话）。
  - 群设置：`#group-auto-divide-slot` 放 `flowerUI.toggle("自动安排分工", true)`，按群的 `autoDivide` 显示，纳入 `fields()` 的离开前改动检测，随「保存」以布尔值提交。
  - 界面：`#group-turns` 在 `judging` 时写「X 正在看要不要分工…」（X 为负责人）；`.group-user-tag` 的 `auto` 为「自动安排分工」；`auto` 草稿的卡底为「改为讨论」「取消」「开始」（「改为讨论」在群里有轮次或不能发言时停用）；`discussed` 的卡收起，meta 为「已改为讨论」。
- 提醒：`finished` 的 `end` 另有 `plan-ready`「分工计划已拟好」、`plan-paused`「分工有一步失败」、`plan-done`「分工完成」。
- 界面：`#group-divide`「安排分工」在 `#group-stop` 前，把输入框文字交给 `divideGroup`；群里有轮次、有草稿、没有文字或不能发言时停用，`title` 写原因，可用时写「交给负责人「X」拆成几步…」。有草稿时输入框提示「写修改意见，负责人会重拟计划…」，拟计划或执行中为「补充的话会带给分工里之后的每一步…」；`#group-turns` 写「X 正在拟计划…」「分工进行中：X 正在做」或「分工暂停：在计划卡上选择重试、跳过或停止」。用户消息上方 `.group-user-tag` 标「安排分工 / 修改意见 / 补充」。计划卡 `.group-plan-card[data-status]`：头部负责人头像、「分工计划」与 `.group-plan-meta`（「X 拟 · N 步」「进行中 · 第 i / N 步」「暂停 · 第 i 步失败」「已完成 · N 步」「已停止」「已重拟」「已取消」）；`dirty` 时 `.group-plan-warning`；每步序号、头像、成员名（草稿时为主题下拉 `#group-plan-<计划 ID>-<序号>`，即换人）、只读成员标 `.group-plan-readonly`、说明（草稿「改」原处编辑，Enter 保存、Esc 取消、失焦保存）、草稿的「改」「删」（只剩一步时停用）或状态；底部草稿为「取消」「开始」，执行中「停止」，暂停时「重试这一步」「跳过」「停止」；已重拟、已取消收起为一行。交接发言头部 `.group-handoff-tag` 为「第 N 步交接」（没做完的只写「第 N 步」），正文下 `.group-files` 列出文件名。群设置页 `#group-leader`（主题下拉）在成员下方，选项为已勾选的成员。
