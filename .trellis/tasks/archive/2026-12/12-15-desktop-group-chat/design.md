# 设计：伙伴群聊讨论

## 边界

- 新增「群」与群聊；伙伴、私聊、普通会话、子代理、计划与目标模式的行为与请求不变（规范「伙伴」：没有伙伴的会话 `register` 帧、提示词、工具定义逐字不变）。
- 群聊不进 `workbench.sessions`：不出现在会话列表、全局搜索、中断横幅、会话摘要、伙伴的对话搜索里（D1、R5）。
- 负责人分工、计划卡、worktree 属于子任务 3，本任务不预留。
- 依据：`research/runtime-reuse.md`（下称「调研」）的 A–I 节与「对 lane 方案的结论」。

## 总体结构

```
渲染层 群聊界面 ──send/stop/continue──▶ Main 群调度（group-turns.mjs 排顺序）
                                          │ 轮到某位：register(lane, 伙伴+群) → submit(lane, 群消息)
                                          ▼
                                     worker / agent-runtime：lane 就是一条普通的运行时会话
                                          │ 事件（不过滤会话，原样转发）
                                          ▼
Main onEvent ── terminal ──▶ 读 lane 会话文件取最后一条回复 → 写群聊记录 → 排下一位
```

- **lane**：每位成员在每个群一条隐藏会话（UUID），在群的工作区、带它的伙伴身份与模型。运行时会话文件由核心首次提交时自动写出（调研 A1），不用预建。
- 群聊记录由 Main 保存；成员之间不互相调用，后说的经提示看到前面的回答（照 Cindy，父任务调研第 1 节）。

## 存储

- `workbench.json` 新增 `groups`（与 `sideChats` 同样随 `record()` 整份写，删除走 `deletions`）：

```js
groups: [{
  id,                       // UUID
  name,                     // 1–20 字，单行
  workspace,                // 建群时的工作区，之后不能换（D2）
  members: [{ partner, lane, joinedAt }],   // 2–6 位，顺序即发言顺序
  createdAt, activeAt,
}]
// 最多 10 个群
```

- 群聊记录另存 `local-workbench/groups/<id>.json`（串行写、失败回滚；损坏改名 `.broken-<时间>` 后按空），只保留最近 1000 条：

```js
{ version: 1, messages: [
  { id, kind: "user", text, at, mentions?: { all?: true, partners?: [id] } },
  { id, kind: "member", partner, name, avatar, lane, requestId, at,
    status: "running" | "spoke" | "failed" | "stopped" | "interrupted",
    text?,            // 最后一条回复正文（贴给其他成员、成员移出后显示用）
    failure? },
  { id, kind: "round", at, end: "quiet" | "limit" | "stopped" },
] }
```

- 没话说（`NO_REPLY`）的发言不写进记录（R4「不在群里留痕」）；它的 lane 里仍有这一轮，下次提示从它上次被问之后算起。
- 启动读回：`status: "running"` 的改为 `interrupted`（R4、AC8）；成员的伙伴已不存在的移出并登记其 lane 删除；群的工作区已不在侧栏的删除整个群。
- 删除：删群、清空记录、移出成员时把相关 lane 登记 `deletions`，正在运行的先取消、终态后再登记一次（照侧边追问的 `retiredSideChats`，调研 C）；`cleanDeleted` 清会话文件、用量、附件、变更账本。删工作区连同其中的群一起删，确认文案写明群数。删伙伴时从所有群移出（R1）。

## 调度（`group-turns.mjs`，纯函数，可单测）

```js
mentionsOf(text, members) → { all: boolean, partners: string[] }   // 「@名字」按出现顺序，「@所有人」；名字按 fold 比较、取最长匹配
createRound({ members, mentions, continued }) → round
nextSpeaker(round) → { partner, reason: "mentioned" | "all" | "relay" | "open" } | undefined
settle(round, partner, { spoke, mentions }) → void            // mentions 为它回复里 @ 的其他成员
roundEnd(round) → "quiet" | "limit" | undefined
roundLimits = { circles: 3, messages: 10 }
```

- 点名（D3）：用户 @ 了某几位 → 只排这几位（点名顺序）；@所有人 → 全员按成员顺序；都只走一遍。
- 没 @：按成员顺序一圈；这一圈有人发言就再来一圈；一圈没人发言结束为 `quiet`；累计 3 圈或 10 条发言结束为 `limit`。后一圈里，自上次被问之后没有别人新发言的成员跳过（避免对着自己的话再问一遍）。
- 接力：某位回复里 @ 了其他成员，被 @ 的排到下一位（已在队列中的提前），计入 10 条上限；成员 @ 所有人不算。
- 插话（D4）：本轮进行中用户又发消息 → 记进群聊、标 `round.superseded`；正在说的这位终态后丢弃本轮剩余，按这期间所有新用户消息合起来的点名开新一轮。
- 停止（D4）：取消正在说的这位的运行（`cancelRun` / `cancel-queued`），它的消息标 `stopped`，本轮结束为 `stopped`，插话的标记一并清除。
- 继续讨论：开一轮没 @ 的新圈（`continued`），提示写明「用户请大家接着讨论」。
- 一个群同一时刻只有一轮、只有一位在说；不同的群可以同时进行。

## 每一轮的请求

- 轮到某位：`register` 帧 = 普通伙伴字段（`workspace`、`subagents: "full"`、`...partnerFrame`）+ `group: { name, members: [{ name, intro }] }`；然后 `submit`：

```js
{ session: lane, input: <拼好的群消息>, group: { spoken?: <这期间用户亲口说的话> } }
```

- `input`（照 Cindy `buildMemberTurnPrompt`）：

```
（群「<群名>」里自你上次发言以来的消息）
用户：……
代码审查：……
——
<用户点名请你回答。| 用户 @所有人，请你回答。| 「代码审查」点名请你接着说。| 用户请大家接着讨论。| 没有人点名你：有要补充、纠正或回应的再说，没有就只回复 NO_REPLY。>
```

  - 其他成员只贴最后一条回复正文；第一次发言（新建、新加入、清空记录后）带最近的群聊记录。单条超 4000 字、合计超 12000 字时截掉较早的部分并注明「（较早的消息已略）」。
- worker：
  - `register` 带 `group` 时记进 `sessionProfiles`，`composePrompt` 在【伙伴身份】之后加【群聊】段：群名、成员名单与简介、消息格式、「你的回复会原样贴到群里；需要某位伙伴接手时写 @名字；没被点名又没有要补充的只回复 NO_REPLY」。没有 `group` 的会话提示词逐字不变。
  - lane 不提供 `browser`（右栏浏览器只跟着当前会话）；计划、目标工具本来就不会授予。
  - `submit` 的 `group.spoken` 只对带 `group` 登记的会话接受，存进桌面原话；`spokenInput` 对群请求返回 `spoken`（用户在群里亲口说的才算「记住」类意图，其他伙伴的话不算，调研 G 的风险）。
- 取回复：lane 终态后 Main 读 `<sessions>/<lane>.json`，按该请求的 `userMessageIndex` 切出本轮消息，取最后一条助手消息的文字（`finalReply(snapshot, requestId)`，放在 `group-turns.mjs` 旁的纯函数里单测）。去掉首尾空白、引号、反引号与句末标点后等于 `NO_REPLY`（不分大小写）即为没话说。失败、取消没有 messages（调研 E）：失败写 `failure`、取消写 `stopped`，都不算发言。

## Main：lane 当作会话的入口（调研「必须改」1–9）

- `laneOwner(id)` → `{ id, workspace, writeMode: 伙伴当前的 writeMode, toolAllows, partner, group }`；伙伴已删除时为空。下列入口先查会话、再查 lane：
  - `authorizeTool`、`runShell`、`shellJob`、`mcpTools`、`callMcp`、`webCall` 的裁决（权限按伙伴**当前**的档，D2）；「本会话允许」写进 lane 的 `toolAllows`（随 `groups` 保存）。
  - `memoryCall`：lane 按伙伴对话处理（笔记、偏好、search/read 的规则同伙伴对话；search/read 仍只看 `workbench.sessions`，群聊内容不被搜到）。
  - `onReasoning`、`onRetry` 第一版不转发 lane 的帧：群聊里成员的状态只写「正在想 / 正在说」，不显示推理预览与重试倒计时。
  - `workspaceBusy`、`workspaceHasRunning` 计入 lane（成员在跑时不能拉取、切分支、撤销）。
  - 审批与提问：`state().approval/approvalCount`、提问 broker 的「当前」判断、`decide-approval`、卡片「取消任务」都把「lane 属于选中的群」视为当前会话；审批 prompt 带 `member: { name }`，卡片标题写明是哪位伙伴。
  - `remind`：标题用群名，点通知打开这个群；`attention` 按群 ID 记回答中、等审批、未读。
- 选中：`workbench.selected` 可以是群 ID（`select-group`）；`state()` 加 `group`（选中时的群视图：成员、本轮状态「正在说 / 接下来」、能否发送及原因），`groups`（侧栏摘要：`id, name, members: [badge], count, activeAt, indicator`）。选中群时 `drafts`、`sessions` 查不到，现有按选中会话取值的字段照常为空。
- 新增 IPC（preload）：

```js
listGroups() / saveGroup({ id?, name, workspaceId?, members: [partnerId] }) → 群摘要
removeGroup(id) / clearGroup(id)
selectGroup(id)
groupHistory(id) → { messages }     // member 消息合并 lane 历史行（步骤、正文、状态）；lane 已删的只有记录里的 text
sendGroup(id, text) / stopGroup(id) / continueGroup(id)
send({ kind: "groups-changed" })
```

## 渲染层

- 侧栏（`ui/partner-settings.js` 的分组内）：
  - 伙伴列表之后加 `#sidebar-group-list`（`role="list"`），群行 `.sidebar-group[data-group]`：叠放的前 3 位成员头像、群名、人数、状态点；点了 `selectGroup`；「⋯」：群设置、清空记录、删除群。按 `activeAt` 降序，最多 10 个全部显示；整组收起时一起隐藏。
  - 「＋」改为菜单：新建伙伴、新建群聊；伙伴行「⋯」加「发起群聊」（预选这位）。
  - 窄侧栏：伙伴头像之后显示前 3 个群的叠放头像，`title` 为群名。
- 群设置页（管理页 `group-settings`，与伙伴页同样的离开确认）：群名、工作区（新建时可选，编辑时只读）、成员（伙伴头像多选，2–6）、保存；编辑时另有清空记录、删除群（先确认）。
- 群聊界面：沿用主区布局。
  - 标题栏：群名、工作区、成员头像、「群设置」按钮。
  - 时间线：再建一个 `agentUI.thread` 实例（侧边追问先例）；`thread` 增加可选的 `actions.view(id)`，群聊用自己的视图：用户消息为右侧气泡（「@名字」高亮），成员消息为伙伴头像、名字、状态、`toolSteps` 折叠步骤、Markdown 正文、失败原因与复制按钮；轮次结束行「伙伴们说完了」/「已到这一轮的上限（3 圈或 10 条）」/「已停止」，最后一行带「继续讨论」。`message()` 本身不改，主会话渲染不受影响。
  - 实时：渲染层按 `state().group` 的 lane 认领事件（照 `sideChat.receive`），只交给群聊时间线。
  - 输入框：群模式只保留文字与「@」补全（成员与「所有人」），隐藏附件、技能、模型、推理档、权限档、计划、目标；占位「在群里说点什么，@ 点名某位伙伴…」；本轮进行中显示「停止」、仍可发送；上方一行「正在说：X · 接下来：Y、Z」。不足 2 位时停用并写明原因。
  - 审批卡、提问卡沿用现有位置，标题前写伙伴名。

## 兼容与回滚

- 新增字段都可选：旧版读到带 `groups` 的 `workbench.json` 会忽略它（lane 会话文件不在 sessions 里，旧版启动不认）；没有群时 `state()` 只多 `groups: []`。
- 回滚：还原本任务提交；`groups` 与 lane 文件成为无主数据，不影响会话与伙伴。

## 风险

- lane 不在 `workbench.sessions`，入口改漏就会出现「写入一律被拒」「笔记写不进」「审批卡不出现」：桌面集成测试逐项覆盖（只读拒绝、请求批准出卡并放行、笔记写入、拉取被拦）。
- 成员每轮都带新消息，lane 上下文增长靠现有自动压缩；没 @ 时每圈每位都会被问一次（D3 已接受的费用）。
- `register` 的 `workspace` 一经绑定不能改（与 D2 一致）；`readOnly`、`subagents` 在 worker 里只增不删，lane 登记不得误带 `readOnly`。
