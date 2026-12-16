# 设计：群聊负责人分工

## 边界

- 在子任务 2 的群聊上加「安排分工」：负责人拟计划、用户调整、逐步交接执行。群聊讨论（点名、轮流、插话、停止）、伙伴私聊、计划模式、目标模式、子代理的行为与请求不变。
- 改动直接落在群的工作区（D3），不做 worktree、合并与丢弃。
- 依据：子任务 2 的 `design.md` 与规范「伙伴群聊」；计划模式的只读机制（规范「计划模式」，`plan-tool.mjs`、worker 的 `nextPlans` / `planRun`）。

## 数据

- `workbench.groups[]` 加 `leader?: <伙伴 ID>`：负责人，不在成员里或缺省时取第一位成员（`groupFields` 校验，群设置页可选）。
- 群聊记录新增一种条目（`groups.mjs` 的 `storedMessage` 认它）：

```js
{ id, kind: "plan", at,
  leader,                     // 拟计划的伙伴 ID
  request,                    // 「安排分工」那条用户消息的正文（重拟沿用）
  summary,                    // 负责人的一句话概述（≤200 字）
  steps: [{ partner, name, avatar /* 成员移出后卡上仍能显示 */, task /* ≤300 字 */,
            status: "pending"|"running"|"done"|"failed"|"skipped"|"stopped"|"interrupted",
            message? /* 这一步交接的成员发言 ID */, failure? /* 成员已不在群里等 */ }],   // 1–6 步
  status: "draft"|"running"|"paused"|"done"|"stopped"|"revised"|"cancelled",
  notes,                      // 修改意见与拟计划、执行中用户补充的话，带给之后每一步
  dirty? }                    // 拟好时工作区未提交的改动数（git 项目且大于 0 时）
```

- 成员发言条目加可选 `division: true`（负责人拟计划的占位）、`step: { plan, index }`（交接）与 `files: [路径]`（这一步改过的文件：lane 会话文件里本轮成功的 `write_file` / `edit_file` 的 `path`，以及 `write_report` / `analyze_excel` 回执的 `artifacts`；子代理与命令改的不在其中）。
- 用户消息条目加可选 `division: "request"|"revision"|"note"`（安排分工、修改意见、补充），界面据此在气泡上方标注。
- 启动读回：`status: "running"` 与 `"paused"` 的计划改为 `stopped`，其中 `running` 的步骤改为 `interrupted`（与成员发言的 running → interrupted 同一处）。

## 拟计划（D1、R2）

- 入口：`groupChat.divide(id, text)`（IPC `divide-group`）。没有进行中的轮次、没有草稿时，追加用户消息（`division: "request"`），把它交给负责人的 lane：

```js
submit 帧 = { session: 负责人 lane, input: divisionInput({ group, messages /* 负责人上次之后的群消息 */, first, request, members, revision? }), plan: true, group: { spoken: 原话, division: true } }
```

- worker：带 `group.division` 的提交只对群 lane 接受，记进 `nextDivisions`，同时按计划消息存（`plan: true`），所以 `planGrant` 的只读限制、`planRun` 的执行处兜底照常生效；授权时把 `submit_plan` 换成 `propose_division`，把 `planPrompt` 换成分工说明（只读调研后用 `propose_division` 提交；不需要分工就直接回答）。

```js
propose_division({ summary: string(≤200), steps: [{ member: string /* 群里的伙伴名字 */, task: string(≤300) }] /* 1–6 */ }) → terminate
```

  - 工具参数的 `member` 为成员名字的 enum，运行时先校验，不认识的名字报错让模型改（`checkedDivision` 另按名字核对一次）；提交后整批结果带 `terminate`，本轮结束。
- Main：负责人 lane 终态后读会话文件，`divisionPlan(snapshot, requestId)`（`group-turns.mjs`，纯函数）取本轮 `propose_division` 的参数：
  - 取到：撤下负责人「正在拟计划」的占位，追加 `kind: "plan"`（`draft`），名字换成伙伴 ID；git 项目用 `gitChanges` 的 `total` 记 `dirty`。
  - 没取到（负责人直接回答）：按普通发言处理（`finalReply`，NO_REPLY 不留痕）。
  - 失败或取消：占位写 `failed` / `stopped`。
- 修改意见（R3）：没有轮次且有 `draft` 计划时 `sendGroup` 改走重拟：旧计划标 `revised`，追加用户消息，交给负责人时附上旧计划与这条意见（`divisionInput` 的 `revision`），新计划的 `notes` 为旧 `notes` 加这条意见。有草稿时「安排分工」停用（Main 报错），另起任务先取消草稿。
- 拟计划占用群的「轮次」（`rounds` 里 `kind: "division"`），期间不能开讨论，用户发的话记为补充（进新计划的 `notes`）；`stopGroup` 停下它。
- 用户操作（发言、安排分工、调整、取消、开始、处理失败）按群串行（`serial`），先用 `claim` 同步占住轮次再做异步准备，失败交还；提交成员统一经 `speak`（追加占位、提交、每次 await 后核对轮次）。

## 开始前调整（D2、R3）

- `editGroupPlan(id, planId, steps)`：只对 `draft` 计划，`steps` 为 `[{ partner, task }]`，1–6 步、成员在群里、说明 1–300 字；只能换人、改说明、删步（步数不增，顺序不变）。
- `cancelGroupPlan(id, planId)`：`draft` → `cancelled`。

## 执行（D2、D3、R4）

- `startGroupPlan(id, planId)`：只对 `draft`；没有进行中的轮次；计划 → `running`，在 `rounds` 里记 `kind: "plan"`。之后逐步：
  - 这一步 → `running`，在群聊记录追加成员占位（`step`），提交到这位成员的 lane：

```js
input = stepInput({ group, request, summary, steps, index, handoffs: [{ index, name, text, files }], notes: [执行中用户补充的话] })
```

    写明「你负责第 N 步：<task>；在群的工作区直接改；做完用几句话写交接：做了什么、改了哪些文件、下一位要注意什么」。
  - 终态：成功取 `finalReply` 作交接正文（不按 NO_REPLY 撤下），`files` 取本轮改过的文件，步骤 → `done`，接着下一步；全部完成计划 → `done`，写结束行 `kind: "round", end: "plan-done"`。
  - 失败（模型请求失败、运行时中断，或这一步的成员已不在群里）：步骤 → `failed`，计划 → `paused`，停下（轮次保留，侧栏不算忙）；`resolveGroupPlan(id, planId, "retry"|"skip"|"stop")`：重试把这一步复位为 `pending` 再做，跳过记 `skipped` 继续下一步，停止计划 → `stopped`。被拒的写入只是工具报错，模型说完即按成功交接。
  - `stopGroup`：取消正在做的这一步（→ `stopped`），计划 → `stopped`，结束行 `stopped`。
  - 执行中（含暂停）`sendGroup` 只追加用户消息并记进计划的 `notes`，不另开讨论。
  - 提醒：拟好 `plan-ready`「分工计划已拟好」、暂停 `plan-paused`「分工有一步失败」、完成 `plan-done`「分工完成」。
- 结束行 `end` 新增 `plan-done`（「分工完成」）。

## 渲染层

- 群聊输入框旁加 `#group-divide`「安排分工」：把输入框文字交给 `divideGroup`；有进行中的轮次、有草稿、不能发言、没有文字时停用（标题写原因）。有 `draft` 计划时输入框提示「写修改意见，负责人会重拟计划…」，拟计划或执行中为「补充的话会带给分工里之后的每一步…」；`#group-turns` 写拟计划、执行中或暂停的状态。
- 群聊时间线新增计划卡视图（`kind: "plan"`）：标题「分工计划 · <负责人> 拟 · N 步」、概述、未提交改动的提醒；每步：序号、成员头像与名字、只读标记、说明、状态。
  - `draft`：每步成员名即「换人」的主题下拉、「改」（原处编辑，Enter 保存、Esc 取消、失焦保存）、「删」（只剩一步时停用）；底部「取消」「开始」。
  - `running`：每步状态，底部「停止」；`paused`：失败的那步下「重试这一步」「跳过」「停止」；`revised` / `cancelled` 收起为一行灰字。
- 交接发言：成员发言头部加「第 N 步交接」（没做完的只写「第 N 步」），正文下列出改过的文件（文件名小标签）；负责人拟计划时状态为「正在拟计划」，执行中的成员为「正在做」。用户消息上方标「安排分工 / 修改意见 / 补充」。
- 群设置页加「负责人」下拉（成员中选）。

## 兼容与回滚

- 新字段都可选；旧版读到 `kind: "plan"` 的条目会丢弃（`storedMessage` 不认），不影响其余记录。
- 回滚：还原本任务提交。

## 风险

- 只读调研靠计划模式的现有限制；负责人模型不调用 `propose_division` 时只会得到普通回答，不出卡，用户可以再点一次。
- 成员只读时被分到要写文件的一步会失败，停在「重试 / 跳过 / 停止」；卡上提前标「只读」提醒用户换人。
