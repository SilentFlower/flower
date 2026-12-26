# 伙伴群聊与轮流发言

## Scenario: 伙伴群聊：群、成员隐藏会话、轮流发言与群聊面板

### 1. Scope / Trigger

- 触发：改动 `group-turns.mjs`、`groups.mjs`、`group-chat.mjs`，Main 的 `groupChat` 接线（`findOwner`、`laneRegistration`、`laneEntries`、`cancelSession`、`retireLanes`、群聊 IPC、`state().groups/group`、审批 prompt 的 `group`/`member`），worker 的【群聊】段（`groupPrompt`、`partnerProfile` 的 `group`、`submit` 的 `group.spoken`）、`request-history.mjs` 的 `spokenInput`、`ask-user.mjs` 的 `owner`，或渲染层 `ui/group-chat.js`、`ui/group-settings.js`、`ui/partner-settings.js` 的群行与「＋」菜单、`agentUI.thread` 的 `actions.view`。
- 跨 Main、worker、渲染层，新增持久化（`workbench.groups`、`groups/<id>.json`）与一类不在会话列表里却会用工具的运行时会话，属于 code-spec 深度。决定见 `.trellis/tasks/archive/2026-12/12-15-desktop-group-chat/prd.md`（D1–D5）。

### 2. Signatures

```js
// group-turns.mjs（纯函数）
roundLimits = { circles: 3, messages: 10 }
mentionsOf(text, [{ partner, name }]) → { all, partners }          // 「@名字」不分大小写、最长匹配；前一字是字母数字（邮箱）不算；「@所有人」
createRound({ members, mentions?, continued? }) → round            // mode: mentioned | all | open
nextSpeaker(round) → { partner, reason: "mentioned"|"all"|"relay"|"open", by? } | undefined   // 结束时 round.end = quiet | limit | stopped
settle(round, partner, { spoke, mentions? }) / stopRound(round)
unseen(messages, seen, partner) → { first, messages: [{ name, text }] }   // seen 不在记录里时 first，取最近 20 条
turnInput({ group, messages, reason, by?, continued?, first? }) → string  // 单条 >4000 截断、合计 >12000 去掉较早的
finalReply(snapshot, requestId) → string | undefined                      // 只认 succeeded，按 userMessageIndex 切本轮最后一条助手正文
silent(text) → boolean                                                    // 去空白、引号、反引号、句末标点后 === NO_REPLY（不分大小写）
// groups.mjs
groupLimits = { groups: 10, minMembers: 2, maxMembers: 6, name: 20, messages: 1000 }
groupFields({ name, members }, exists) → { name, members }
createGroupLogs(directory, { now, log }) → { read, append, update, discard, clear, remove }
groups/<id>.json = { version: 1, messages: [
  { id, kind: "user", text, at, mentions? },
  { id, kind: "member", partner, name, avatar, lane, requestId, at, status: "running"|"spoke"|"failed"|"stopped"|"interrupted", text?, failure? },
  { id, kind: "round", at, end: "quiet"|"limit"|"stopped" } ] }
// workbench.json
groups: [{ id, name, workspace, members: [{ partner, lane, joinedAt, seen?, toolAllows? }], createdAt, activeAt }]
// Main → worker
register 帧（lane）= { session: lane, workspace: withFolders(群工作区), subagents: "full", ...partnerFrame({ partner }), group: { name, members: [{ name, intro }] } }
submit 帧（lane）= { session: lane, input: turnInput(...), group: { spoken? } }
// state
state.groups: [{ id, name, workspaceId, members: [badge], count, lanes, activeAt, busy, awaitingWrite, awaitingAnswer, indicator }]
state.group?: { id, name, workspaceId, workspace, path, members: [{ ...badge, intro, writeMode, lane }], running, revision, speaking?, next?, blocked? }
approval prompt（lane）+= { group, member: { name, writeMode } }；question（lane）+= { member: { name } }
// preload → Main
pickGroupWorkspace() → workspaceId | undefined
saveGroup({ id?, name, members, workspaceId? }) → { id, name, members } / removeGroup(id) / clearGroup(id) / selectGroup(id)
groupHistory(id) → messages（member 带 record：lane 那一轮的历史行）/ sendGroup(id, text) / stopGroup(id) / continueGroup(id)
```

### 3. Contracts

- 伙伴资料读不出（`partners.unavailable()`）时成员都取不到：`state.group.blocked` 与发送、继续讨论的报错都用这个原因，不写「不足 2 位」；`prune` 不动成员。
- 群：常驻，`workbench.groups` 最多 10 个；工作区只在新建时设定（`save-group` 认已登记的工作区或当前草稿的工作区并顺带登记），之后不能换；成员顺序即发言顺序（群设置页按勾选先后）。读盘按结构核对；伙伴目录读入后 `prune`：伙伴已删除的成员移出、工作区已不在侧栏的群删除，它们的 lane 进 `deletions`；伙伴资料读不出时不动成员。`selected` 可以是群 ID，重启后恢复。
- lane：每位成员在每个群一条 UUID 会话，不进 `workbench.sessions`，运行时文件由首次提交写出。`findOwner(id)` 先查会话再查 `groupChat.laneOwner(id)`（`{ id, workspace, writeMode: 伙伴当前档, toolAllows（读写群上的字段：「本群内」全群成员共用，读盘时把旧版记在成员上的并入，清空记录时删除）, partner, name, group }`），`authorizeTool`、`runShell`、`shellJob`、`mcpTools`、`decide-approval` 的「本会话允许」、`memoryCall` 都经它；伙伴页改权限从下一次工具调用生效（等待中的审批不重判）。`workspaceBusy`、`workspaceHasRunning` 计入 lane（渲染层 `workspaceBusy` 计入 `state.groups[].busy`）。worker 对带 `group` 的会话不给 `browser` 工具与浏览器说明；`onReasoning`、`onRetry` 不转发 lane。
- 原话：lane 的 `input` 拼了别人的发言，`spokenInput` 对带 `group` 的请求只返回 `group.spoken`（每位成员本轮第一次被问时为引发本轮的用户原话，之后几圈为空），记忆的「记住」判定只看用户亲口说的。
- 调度（D3、D4）：一个群同一时刻一轮、一位在说。轮到某位：取它 `seen` 之后的消息（`unseen`），`seen` 记为当前最后一条，先追加 `status: "running"` 的占位，再登记并提交；终态读 lane 文件 `finalReply`：取不到或 `silent` 时 `discard` 占位（不留痕），否则写 `spoke` 与正文、按正文里 @ 的其他成员接力；`cancelled` 写 `stopped`，其余写 `failed`（`interrupted` 状态原样）。插话：追加用户消息，点名与原话合并记在本轮的 `pending` 上，标 `superseded` 并 `stopRound`，正在说的说完后按 `pending` 另开一轮（不写结束行）。停止：清掉停止前攒下的 `pending`，`stopRound` 并取消正在说的 lane（提交还没返回时由 `advance` 在返回后取消），结束行 `stopped`；停止之后、被停下的那位结束前发来的消息同样记在 `pending` 上，写完结束行再另开一轮，不与旧轮次交错。`finish` 写结束行期间轮次仍在 `rounds` 里，这期间的新消息也按 `pending` 处理。`advance` 每次 `await` 后核对 `rounds.get(id) === state`，群被清空或删除时撤下占位、不再提交，提交期间作废的 lane 交回 `retire`。继续讨论：开 `continued` 的开放轮。工作进程退出：正在说的标 `interrupted`、写结束行 `stopped`。
- 删除：删群、清空记录、移出成员时 `retireLanes`（含 lane 派出的子代理记录；运行中的进 `retiredSideChats` 并取消，终态后清理）；清空记录换掉全部 lane、清空 `groups/<id>.json`；删伙伴时从所有群移出，正在说的直接记 `stopped` 并排下一位；移除工作区时连同其中的群删除（有群在进行时拒绝），确认文案写明群数。
- 审批与提问：选中群时 `state().approval` 取 `prompt.group ?? prompt.session` 等于选中项的第一项；提问 broker 的 `owner(session)` 把 lane 换成群；卡片「取消任务」对 lane 调 `groupChat.stop`；提醒以群名为标题，点开 `focus-session` 发群 ID，渲染层 `selectGroup`；一轮结束经 `attention.terminal(群 ID)` 标未读并提醒。
- 群聊记录版本：每次写入 `revision` 加一并推送状态，渲染层 `groupPane.sync` 在 `state.group.revision` 变化时重读 `groupHistory`；lane 的运行事件由 `groupPane.receive` 按 `state.groups[].lanes` 认领（不进主时间线），合并进对应请求记录。
- 界面：侧栏「伙伴」分组在伙伴列表与 `#sidebar-partner-extra` 之后放 `#sidebar-group-label`（「群聊」）与 `#sidebar-group-list`（`role="list"`），群行 `.sidebar-group[data-group]`：叠放头像（`flowerPartnerAvatar.stack`，前 3 位）、群名、状态点、人数，「⋯」为群设置 / 清空记录 / 删除群；整组收起时一起隐藏；窄侧栏只显示前 3 个群的叠放头像。`#partner-add` 弹 `#partner-row-menu`：新建伙伴、新建群聊；伙伴行「⋯」为新对话、发起群聊、编辑、删除。选中群时 `workbench[data-group="true"]`，`#group-chat` 代替 `.conversation-body`（整块与 `#group-scroll` 都用 `softScroll`），渲染层的 `session` 按 `""` 处理，「新建会话」改为 `selectSession("")` 回到首页新对话；`#write-approval`、`#ask-user` 移进 `#group-composition`（离开时放回原位）；标题栏 `#title` 为群名、`#title-workspace` 为工作区、`#title-group` 为成员头像与 `#group-settings-open`。时间线是 `agentUI.thread` 的第二个实例，经 `actions.view(id)` 用群聊视图：用户消息（@ 高亮 `.group-mention`）、成员发言（头像是按钮，点了在光标处插入 `@名字 `，已退群或群聊停用时不可点；名字、状态「正在想 / 正在说 / 已停止 / 未完成 / 已中断」、`toolSteps`、正文；`NO_REPLY` 说完前按前缀、说完后按全文不显示）、结束行（最后一行带「继续讨论」）。读完仍没有记录时 `#group-intro` 显示成员与用法（没读完或读失败不当成空群）。输入框 `#group-prompt` 只有文字与「@」补全（`#group-mention-menu`：成员与「所有人」）；点头像、「@」按钮与补全三条路径共用 `mentionGap`，前面紧挨着字母或数字时补一个空格——`mentionsOf` 把这样的 @ 当成邮箱，少了空格就成了没点名，回答中且输入为空时发送键 `#group-send` 为停止键（见 `queue-steer-and-sidechat.md` 发送键三态），有字时照常发送，`#group-turns` 写「正在说：X · 接下来：Y」，不足 2 位时停用并写原因。首页的 `.composition` 版式只作用于 `.conversation-body` 里的输入区。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 群名为空、超 20 字、含控制字符 | 「请填写群名（最多 20 个字）。」 |
| 成员不足 2 位或超过 6 位（去重后） / 成员里有已删除的伙伴 | 「群聊需要 2–6 位伙伴。」/「这位伙伴已删除。」 |
| 已有 10 个群时新建 / 新建没有可用的工作区 | 「最多 10 个群聊，请先删除不用的。」/「请选择工作区。」 |
| 伙伴资料读不出时保存群 | 伙伴目录的原因原文 |
| 群不存在 / 操作的不是当前选中的群 | 「这个群聊已删除。」/「群聊已切换，请在当前群聊操作。」 |
| 群里不足 2 位时发送或继续讨论 | 「群里至少要有 2 位伙伴，请先在群设置里加人。」 |
| 伙伴资料读不出时打开群聊、发送或继续讨论 | `blocked` 与报错均为伙伴目录的原因原文 |
| 消息为空或超 16000 字符 / 没有配置模型 | 「请输入有效的消息，最多 16000 字符。」/「请先配置模型。」 |
| 有进行中的轮次时改成员或继续讨论 | 「伙伴们还在说，请先停止或等待这一轮结束。」 |
| 移除工作区时其中有群在进行 | 「请先停止此工作区里正在进行的群聊。」 |
| `groups/<id>.json` 版本未知 / 内容损坏 | 「群聊记录暂时无法读取，为免覆盖，本次不能修改；重启 Flower 后再试。」，不写盘 / 改名 `.broken-<时间>` 后按空 |
| 成员提交失败（如工作进程报错） | 占位写 `failed` 与原因，排下一位 |

### 5. Scenarios and Examples

- Normal：三位伙伴（审查只读、测试与文档自动编辑）建群；发「@审查 看下登录页」只有审查被问，提示末行「用户点名请你回答。」，系统提示有【伙伴身份】与【群聊】段、没有浏览器说明；发「大家觉得呢」：审查发言，测试 NO_REPLY（不留痕），文档「@测试 你补一下」，测试被接力（「「文档」点名请你接着说。」）后发言；第二圈审查、文档都看到新内容被问，都不说，结束行「伙伴们说完了」。
- Base：测试等审批时用户发「@文档 你来」：测试说完后这一轮剩下的不再问，另开一轮只问文档；成员的占位从开始回答时就在记录里，插话的用户消息排在它后面。
- Base：重启时测试正在等审批：重启后那条为 `interrupted`，`state.group.running` 为 false，不自动继续。
- Incorrect use：群聊面板的输入区沿用 `.composition`，选中群时会话区按首页处理，`.workbench[data-home="true"] .composition` 的上下留白套到群聊上，出审批卡时消息区被挤成 0 高、输入框底部被裁掉。
- Correct handling：首页规则限定为 `.workbench[data-home="true"] .conversation-body .composition`，群聊面板 `overflow: auto` 兜底。
- Incorrect use：停止时 lane 的审批被收回为 deny，运行时在取消生效前又调了一次模型，那一轮正文只有「NO_REPLY」，停止的发言显示「NO_REPLY」。
- Correct handling：说完后的发言正文按 `silent` 同样的口径（全文等于 NO_REPLY）不显示。
- Incorrect use：没有工作区时群设置页的工作区下拉只有「选择文件夹…」一项，选它不触发 `change`，永远选不了文件夹。
- Correct handling：没有工作区时先放「请选择工作区」占位项。
- Incorrect use：停止后马上再发，`send` 见到 `stopped` 直接 `begin`，覆盖了还在等终态的旧轮次；新一位的 `requestId` 还没写入时，旧请求的 cancelled 终态被当成新一位的，新占位误标「已停止」、新请求无人跟踪。
- Correct handling：停止后的新消息记在旧轮次的 `pending` 上，`finish` 写完「这一轮已停止」后再开新一轮。
- Incorrect use：`reload` 读完记录后先 `render()` 再在 `finally` 清掉 `reading`，`#group-status`（「正在读取群聊…」）按「读取中且没有记录」判断；空群（新建或清空过）读完后一直显示，直到别的状态变化触发重绘。
- Correct handling：提示由 `syncStatus()` 统一计算，`render` 与读取结束（含读失败）的 `finally` 都调用。

### 6. Tests Required

- `testing/group-turns.test.mjs`：@ 识别（最长名字、所有人、邮箱）；点名与 @所有人只走一遍；开放接话的多圈、轮到时跳过没有新内容的成员、3 圈上限；接力与 10 条上限；停止；`turnInput` 各原因、第一次、截断；`finalReply` 只取本轮最后一条；`silent`；`unseen`。
- `testing/groups.test.mjs`：字段校验；追加、修改、清空、删除与重启读回；1000 条上限与 running 改 interrupted 并写回；损坏备份、版本未知不写盘、不合规条目丢弃。
- `testing/request-history.test.mjs`：群请求的 `spokenInput` 只返回 `group.spoken`，接力请求为空。
- `testing/group-chat-desktop.test.mjs`（真实 Main、worker 与回环模型）：建群与拒绝、群不进会话列表；点名与提示段；开放接话、NO_REPLY 不留痕、接力与第二圈；只读拒绝写入、写工作区外文件的审批带 `member` 与 `group`、改伙伴权限下一次生效；lane 写笔记进伙伴笔记；插话重排与顺序；停止，以及停止后立刻再发（结束行之后另开一轮、没有残留的 running 占位）；成员在跑时 `git-pull` 被 `workspaceBusy` 拦下；继续讨论；重启后中断；删伙伴移出与不足 2 位；改名加人、清空、删群与 lane 文件清理。另一项：伙伴资料读不出（版本 2 的 `index.json`）时 `state.group.blocked` 为原因原文，发送与继续讨论报同样的原因。再一项：伙伴没有自己的对话、只在群里被点名记了 2 条笔记，重启后 `tidiedAt` 有值、整理请求 1 次（修复前不整理）。
- `testing/partner-group-journey-desktop.test.mjs`（父任务整体验收，一个资料目录走完全程）：伙伴私聊记的笔记在群里只进它自己的提示，群里记的只进它自己的笔记并回到它的私聊，负责人拟计划带自己的笔记，分工产物与交接留在群里，重启后都在；`memoryPrompt` 带上所有伙伴的笔记时这项失败。
- `testing/partner-capabilities-journey-desktop.test.mjs`（父任务「伙伴专属技能、资料、自动化、委派与笔记版本」整体验收，一个资料目录、同一位伙伴按验收顺序走完）：从「代码审查」「测试」模板的字段建两位；代码审查加专属技能与参考资料后执行一项自动化（发往它的模型、带身份、技能正文与 `knowledge`，运行里记 p1）；Flower 交给它查资料（它那边有身份、【委派】、带 p1 的【你的笔记】、`skill` 与 `knowledge`，搜到资料后记 p2，回复交回、往来记录可读）；测试的私聊没有它的技能、资料与笔记，`ask_partner` 只列代码审查；重启后整理合成更短的一条，按 `tidy.version` 恢复后 p1、p2 都回来，版本为 restore、tidy；再重启后技能、资料、计划与运行、往来记录、笔记都在，当天不再整理。被委派的一方不带专属技能与资料时这项失败。
- Windows `verify-group-chat-windows.mjs`：见 `windows-verification.md`。
