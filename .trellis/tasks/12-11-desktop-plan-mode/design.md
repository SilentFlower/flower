# 设计：计划模式

## 数据与标记

- 开关按会话保存：`workbench.sessions[i].planMode?: true`、草稿 `drafts.get(id).planMode`，关闭时删除字段。新草稿默认关闭，不继承上一个会话。草稿发出第一条后，`submitFirst` 把草稿的 `planMode` 带进新会话项。
- `state()` 增加 `planMode: boolean`（当前选中会话或草稿），与 `writeMode` 并列。
- 每条消息的方式在发出时确定，之后不随开关变化：
  - 计划消息：`plan: true`；
  - 批准消息：`approve: { requestId, toolCallId }`，指向被批准的计划所在请求与「提交计划」调用。
- 这两个标记沿消息走完全程：
  - Main 排队项 `queue[i].plan` / `queue[i].approve`（`storedQueue` 校验类型，不合法的丢弃标记）；
  - worker `submit` 帧；
  - `request-history` 的桌面原话 `desktopMessages[requestId].plan` / `.approve`，`display` 原样带出；
  - 历史行 `rows[i].plan` / `rows[i].approve`。
- 按原话重发的三处都沿用原请求的 `plan` / `approve`：`retry-request`（重试）、`regenerate-turn`（重新回答）、`resume-interrupted`（启动后「全部继续」）。
  - 重新回答批准消息时，这一轮先被移除，计划回到待批准，再次核对并附上计划全文。

## 模型侧（worker）

### 提交计划工具

- 新模块 `workbench/plan-tool.mjs`，导出 `createPlanTool(isPlanRun)`：
  - 名称 `submit_plan`，界面名「提交计划」，`executionMode: "sequential"`。
  - 参数 `{ title: string(1..60), plan: string(1..20000) }`，`plan` 为 Markdown。
  - 执行时先按 `isPlanRun()` 核对当前请求是计划消息，否则报「只有计划模式下可以提交计划。」。
  - 成功返回 `{ content: [{ type: "text", text: "计划已提交，等待用户审阅。" }], details: {}, terminate: true }`。pi 在整批工具结果都带 `terminate` 时结束本轮；运行时以最后一条消息不是出错或取消的助手消息判定成功（`agent-runtime/src/index.ts:676-681`），本轮记为成功，正文可以为空。
- 只在计划消息的授权里提供（见下节）：子代理、侧边追问和普通请求都没有这个工具。

### 计划消息的授权

授权（`authorize`）在请求开始前取得（运行时 `schedule()` 先 `getGrant()` 再记 `started`），参数里没有请求身份。做法：

- Main 只在会话空闲时把消息交给运行时，同一会话同一时刻最多一条活动请求（「本机排队消息与插话」），所以正要开始的就是最近提交的那条。
- worker 在 `submit` 帧里记下 `nextPlans.set(session, plan === true)`。授权时，顶层、非侧边追问的会话若 `nextPlans` 为真，就给出计划消息的授权：
  - 工具去掉 `edit_file`、`write_file`、`write_report`、`run_command`、`command_job`，以及服务未标只读的 MCP 工具，另加 `submit_plan`；
  - 系统提示不写命令环境，附加目录段不写命令中的写法；在「向用户提问」说明之后、口径偏好之前加计划段，冲突时以计划段为准。
- 其他请求的授权与没有计划模式时完全相同，不带 `submit_plan`。
- 最初的方案是在 `streamFn` 里按请求投影，但运行时按授权中的工具估算上下文窗口。多出的 `submit_plan` 会让窗口很紧的会话超限（`context-continuity.test.mjs` 曾因此失败），所以改在授权时决定。
- 计划段文字：「当前是计划模式：先只读调研，不修改文件、不运行命令。弄清任务后用 submit_plan 提交一份 Markdown 计划，写明目标、步骤、涉及的文件、风险与待确认点；提交后本轮结束，等用户审阅。用户只是提问、不需要改动时直接回答，不提交计划。可派调研或核对子代理，不能派执行子代理。」
- 子代理声明 `subagentPolicy(scope, plan)`：计划消息只声明只读角色（调研、核对），运行时据此生成可选角色并拒绝 `worker`（Check-All CHK-001）。

### 只读的兜底

授权与请求一一对应依赖上面的前提；子代理沿用父会话的角色工具。所以在执行处按实际请求再拦一次：

- `planRun(scope)`：判断这次调用属于计划请求。
  - 顶层会话：看 `running.get(sessionId)` 的请求在 `request-history` 中是否标了 `plan`。
  - 子代理：父会话当前正在运行计划消息时一律按计划处理；否则经 `runtime.listSubagents(owner)` 找到派出它的父请求（与 `ledgerRequest` 同法），看该请求是否标了 `plan`，找不到时按计划请求处理。
    - 先看父会话当前请求，是因为模型的 `steer`、`follow_up` 只向运行中的子代理送消息，不改变它的归属（只有 `resume` 会改）。不这样拦，计划消息就能让更早派出的后台执行子代理改文件或运行命令（Check-All FBK-001）。
    - 代价：计划消息运行期间，这类后台执行子代理的写入与命令也会被拒。
- 拦截点：
  - `approve`：计划请求中非 `read` 类别一律返回 `"read"`，与权限档无关。写入与报告产物走这里，按只读拒绝，不弹审批。
  - `run_command`、`command_job` 的 `stop`、服务未标只读的 MCP 工具：它们由 Main 直接裁决、不经 `approve`，在 worker 的执行函数里拦下。
  - 报错文字分别是「计划模式下不能运行命令。」「计划模式下不能停止命令。」「计划模式下不能调用这个工具。」。

### 批准消息

- worker 新增帧 `plan`（`{ session, requestId, toolCallId }`），返回 `{ title, plan }` 或报错。Main 批准前先调用一次，尽早报错；`submit` 时再核对一次，排队期间的变化以发出时为准。
- 查找方法：
  - 在会话快照里找到该请求（须成功）；
  - 用 `turnMessages` 切出本轮消息，找到 id 为 `toolCallId`、名称为 `submit_plan` 的调用，取其参数。
- 核对与报错：

| 情况 | 报错 |
| --- | --- |
| 找不到请求或调用 | 「找不到这份计划。」 |
| 之后的成功请求里还有 `submit_plan` 调用 | 「这份计划已被新计划取代。」 |
| 已有请求的 `approve` 指向同一个 `toolCallId` | 「这份计划已批准。」 |

- 送给模型的输入：「已批准计划，开始执行。按下面已批准的计划执行；与实际情况不符时先说明再调整。\n\n【已批准的计划】\n# 标题\n\n正文\n【计划结束】」。
  - 对话里显示的原话是「已批准计划，开始执行」：`request-history.submit` 增加可选 `note`，只拼进交给运行时的提示，不存进桌面原话。
  - 计划全文因此进入本轮的用户消息，以后压缩也会把它当作执行依据，不依赖更早的工具调用。

### 历史行里的计划卡

`historyRows` 为每个成功请求找出本轮的 `submit_plan` 调用，生成：

```js
plans: [{ toolCallId, title, body, state: "pending" | "approved" | "superseded" }]
```

- `approved`：有排队、运行中或成功的请求，其 `approve.toolCallId` 指向它。批准消息失败、取消、中断或被拒时不算：卡片回到 `pending`，可以「重试」那条消息或再次批准。
- `superseded`：不是全会话最新的一份计划，且未被批准。
- `pending`：最新一份，且未被批准。
- 「重新回答」「回到此处」移除了批准消息时，计划卡回到 `pending`，由历史重新推导，不另存状态。

## Main

- `set-plan-mode(session, on)`：
  - 在 `serializeTaskChange` 内执行，`requireWritableWorkbench`；
  - 只接受当前选中的会话或草稿，`on` 必须是布尔值，否则报「无效的计划模式选择。」；
  - 写盘失败时回滚并 `announce`。
- `submit(id, text, firstOnly, skill, options)`：
  - 新增可选 `options = { plan?: true }`，供卡片上的「提修改意见」使用，其余字段报「无效的提交选项。」。
  - 本条是否为计划消息 = `options.plan === true || owner.planMode === true`。
  - 带 `options.plan` 而开关已关时，重新打开开关（R5）。
  - 计划标记随 `queue.accept` / `submitFirst` 传下去。
- `approve-plan(session, requestId, toolCallId)`：
  - 两个 ID 校验格式，不合法报「无效的计划。」；
  - 先经 worker 的 `plan` 帧核对；
  - 关闭开关并写盘，再以 `approve` 标记 `queue.accept(owner, "已批准计划，开始执行", [], undefined, { approve })`，入队失败时恢复开关；
  - 会话忙时照常排队。
- 排队消息：
  - 排队项字段不合法时整项丢弃，与现有 `skill`、`attachments` 的校验相同；
  - `state().queue.items[i]` 增加 `plan?: true`、`approve?: true`；
  - `steerQueueItem` 对这两种消息报错，沿用选用技能的消息的说法：「计划模式的消息会单独运行，无法作为插话发送。」「批准计划的消息会单独运行，无法作为插话发送。」。它们必须单独成为一轮，才能按自己的方式运行。
  - 行内编辑保留标记；批准消息不能编辑（「批准计划的消息不能编辑。」），原话固定，计划全文在发出时附上。
  - `approve-plan` 先在本机队列里查重：同一份计划已有排队的批准消息时报「这份计划已批准。」，因为它还没进历史。
- 自动化执行与侧边追问不经过 `submit`，没有计划标记，行为不变。
- preload 增加 `setPlanMode(session, on)`、`approvePlan(session, requestId, toolCallId)`；`submit` 增加第五个参数。

## 渲染层

- 输入框工具栏：
  - 权限按钮右侧加 `#plan-mode` 切换按钮，带 `aria-pressed`，文字「计划」，图标为清单；
  - 工作台未就绪或没有选中的会话或草稿时停用；打开时按钮高亮；
  - 输入框占位文字不变：外观设置可以自定义占位文字，二者会互相覆盖。状态由按钮高亮表示。
- 「/」菜单加 `plan`「计划模式」，执行即切换开关。
- 时间线：
  - 计划消息的用户气泡旁标「计划」。
  - 「提交计划」步骤沿用工具步骤样式；`ui/agent.js` 的工具名表加 `submit_plan: ["正在提交计划", "已提交计划", "提交", "份计划"]`，`tool-display.mjs` 给出标题作为 target。
- 计划审阅卡：新文件 `ui/plan-card.js`，由 `agent.js` 在该轮回复之后渲染，内容来自历史行 `plans`。运行中不显示，终态后随历史刷新出现。
  - 头部：「计划」标签、标题，折叠按钮（默认展开最新一张，旧卡默认折叠）。
  - 正文：沿用对话的 Markdown 渲染（含代码高亮）。
  - `pending` 的底部：
    - 执行档位说明「将按{档位名}执行」，旁边「更改」按钮打开权限菜单；只读档时另起一行「只读档下执行时不能修改文件」；
    - 按钮「批准并执行」（主按钮）、「提修改意见」、「复制」。
    - 「提修改意见」在卡内展开多行输入框，有「发送」「取消」；发送调用 `submit(session, text, false, undefined, { plan: true })`，成功后收起。
  - `approved` / `superseded`：底部只显示「已批准」或「已被新计划取代」，保留「复制」。
  - 按钮操作失败用卡内提示条显示 Main 的错误说明，先去掉 `Error invoking remote method '…': Error: ` 前缀，与变更卡相同（Check-All CHK-002）。
- 排队栏：计划消息标「计划」，批准消息标「批准计划」，两者不显示插话按钮；批准消息不显示编辑按钮。
- 批准成功后、历史刷新前，卡片先按「已批准」显示，避免重复点击；历史刷新后以历史为准。

## 兼容与回退

- 旧会话没有 `planMode`、历史里没有 `plan` / `approve` / `submit_plan`：开关关闭、没有卡片，与现在相同。
- 开关关闭时授权与现在完全相同（没有 `submit_plan`），模型看到的工具与系统提示逐字不变；既有测试不改动即通过。
- 降级到旧版本：旧版忽略新字段，排队中的计划消息会按普通消息发出。这只发生在降级时，可以接受。
- 回退：去掉开关与卡片即可，数据字段对旧逻辑无害。

## 取舍

- **审阅不在工具里等待用户。** `ask_user_question` 那样的等待会被切换会话、重启撤销。计划卡来自会话记录，批准是一条新消息，所以能在任何时候批准。
- **工具清单在授权时按最近提交的消息决定，执行处按实际请求兜底。** 只靠提示不够，只靠执行处拒绝又会让模型反复尝试，所以两者都做。改在授权时决定，是为了不改变普通请求的上下文窗口估算。
- **批准消息带计划全文。** 执行依据不依赖更早的工具调用参数，压缩后仍然完整。
- **计划消息与批准消息不能插话。** 插话会把它们并进另一种方式的运行，计划可能被直接执行，批准则拿不到计划全文。
