# 计划模式开关与审阅卡

## Scenario: 计划模式：开关、计划消息授权与审阅卡

### 1. Scope / Trigger

- 触发：改动输入框的 `#plan-mode` 与「/plan」、Main 的 `set-plan-mode` / `submit` 的 `options` / `approve-plan` / `retry-request` / `regenerate-turn` / `resume-interrupted`、`session-queue.mjs` 的计划与批准标记、worker 的 `nextPlans` / `planRun` / `subagentPolicy` / `submit` 与 `plan` 帧、`request-history.mjs` 的 `plan` / `approve` / `note`、`plan-tool.mjs`，或 `ui/plan-card.js`。
- 跨层：开关按会话持久化；每条消息的方式在发出时确定，随排队项、worker 帧、桌面原话与历史行传递；计划阶段的只读由授权与执行处两层保证。

### 2. Signatures

```js
// preload（处理器都要求 session 为当前选中会话或草稿）
setPlanMode(session, on)                          // on: boolean
submit(session, input, first, skill, options?)    // options: { plan?: true }，卡片的修改意见用
approvePlan(session, requestId, toolCallId, options?) // options: { goal: true }；→ 运行时请求记录 | { queued: itemId }
// state()
planMode: boolean                                 // 当前会话或草稿
queue.items[i]: { …, plan?: true, approve?: true }
// workbench.json 会话项与排队项（可缺省）
{ planMode?: true, queue?: [{ …, plan?: true, approve?: { requestId, toolCallId } }] }
// Main → worker
{ type: "submit", session, input, …, plan?: true, approve?: { requestId, toolCallId } }
{ type: "plan", session, requestId, toolCallId }  // → { title, plan }，批准前核对
// 桌面原话 desktopMessages[requestId] 与历史行
{ input, …, plan?: true, approve?: { requestId, toolCallId } }
row.plans?: [{ toolCallId, title, body, state: "pending" | "approved" | "superseded" }]
// 模型工具（只在计划消息的授权里）
submit_plan({ title: string(1..60 字), plan: string(1..20000) })
  → { content: [{ type: "text", text: "计划已提交，等待用户审阅。" }], details: {}, terminate: true }
```

### 3. Contracts

- 开关：
  - 新草稿默认关闭；草稿只在内存中，发出第一条后随会话保存。
  - 批准时自动关闭；卡片的修改意见（`options.plan`）在开关已关时重新打开。
  - 本条是否为计划消息 = `options.plan === true || owner.planMode === true`，在 `submit` 时确定。
- 计划消息的授权：
  - 运行时 `schedule()` 先 `getGrant()` 再记 `started`，授权里拿不到请求身份。
  - Main 只在会话空闲时把消息交给运行时，所以 worker 在 `submit` 帧里记 `nextPlans.set(session, plan === true)`，授权据此决定。
  - 计划消息的授权：
    - 去掉 `edit_file`、`write_file`、`write_report`、`run_command`、`command_job` 与服务未标只读的 MCP 工具，另加 `submit_plan`；
    - 子代理只声明只读角色（`subagentPolicy(scope, true)`，运行时据此拒绝 `worker`）；
    - 系统提示不写命令环境，附加目录段不写命令路径，在「向用户提问」说明之后、口径偏好之前加 `planPrompt`。
  - 其他请求的授权与没有计划模式时完全相同。
  - 不要改在 `streamFn` 里按请求投影：运行时按授权中的工具估算上下文窗口，多出的工具会让窗口很紧的会话超限。
- 执行处兜底 `planRun(scope)`：
  - 顶层会话看 `running` 中当前请求是否 `planned`。
  - 子代理先看父会话当前是否在运行计划消息，再看派出它的请求（`listSubagents` 的 `requestId`），找不到时按计划处理。这样拦，是因为 `steer` 与 `follow_up` 不改子代理归属，只有 `resume` 会改。
  - 命中时：
    - `approve` 对非 `read` 返回 `"read"`；
    - `run_command` 报「计划模式下不能运行命令。」；
    - `command_job` 的 `stop` 报「计划模式下不能停止命令。」；
    - 未标只读的 MCP 工具报「计划模式下不能调用这个工具。」。
    - 后三者由 Main 直接裁决、不经 `approve`，所以在 worker 的执行函数里拦。
- 提交与计划卡：
  - `submit_plan` 的结果带 `terminate`，pi 在整批结果都带它时结束本轮，运行时以最后一条不是出错或取消的助手消息判成功。
  - 计划卡由历史推导、不另存：`planCalls` 只取成功请求中参数合法的 `submit_plan`。`approved` 为有排队、运行中或成功的请求的 `approve.toolCallId` 指向它；批准消息失败、取消、中断或被拒时不算。其余计划中最新一份为 `pending`，更早的为 `superseded`。
- 批准：
  - `approve-plan` 先在本机队列查同一 `toolCallId`，再经 worker `plan` 帧核对，然后关闭开关，以 `approve` 标记 `queue.accept(owner, "已批准计划，开始执行", …)`；入队失败时恢复开关。
  - worker 在 `submit` 时再核对一次，把 `approvedNote(plan)` 作为 `note` 交给 `requestHistory.submit`：只拼进模型提示（「已批准计划，开始执行\n\n按下面已批准的计划执行；…【已批准的计划】…【计划结束】」），不存进桌面原话。
- 按原话重发的三处（`retry-request`、`regenerate-turn`、`resume-interrupted`）都沿用原请求的 `plan` / `approve`。
- 排队：
  - 标记不合法的排队项整项丢弃；
  - 两种消息都不能插话；批准消息不能编辑。
- 渲染层：
  - 卡片报错先去掉 `Error invoking remote method '…': Error: ` 前缀；
  - 批准成功后、历史刷新前先按已批准显示；
  - 档位变化时重绘计划卡的「将按{档位}执行」。
  - 「/」菜单内置命令为 8 个：new、compact、model、permission、plan、goal、side、rename。
  - 「批准并持续执行」（`approvePlan(…, { goal: true })`）把计划当目标，见「目标模式」场景。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `set-plan-mode` 的会话不是当前选中会话或草稿，或 `on` 不是布尔值 | 「无效的计划模式选择。」 |
| `submit` 的 `options` 不是对象、含 `plan` 以外的键，或 `plan` 不是 `true` | 「无效的提交选项。」 |
| `approve-plan` 的会话已切换 | 「会话已切换，请在当前会话操作。」 |
| `requestId` 不是 UUID，或 `toolCallId` 为空、超过 256 字 | 「无效的计划。」 |
| 找不到该请求中的这次 `submit_plan` | 「找不到这份计划。」 |
| 之后的成功请求里还有计划 | 「这份计划已被新计划取代。」 |
| 已有排队、运行中或成功的批准指向它（含本机队列） | 「这份计划已批准。」 |
| 非计划消息调用 `submit_plan` | 「只有计划模式下可以提交计划。」 |
| 标题为空或超过 60 字 / 正文为空或超过 20000 字符 | 「计划标题不能为空，最多 60 字。」/「计划正文不能为空，最多 20000 字符。」 |
| 计划消息插话 / 批准消息插话 | 「计划模式的消息会单独运行，无法作为插话发送。」/「批准计划的消息会单独运行，无法作为插话发送。」 |
| 编辑排队的批准消息 | 「批准计划的消息不能编辑。」 |

### 5. Scenarios and Examples

- Normal：
  1. 打开开关发「整理说明」，模型读取后 `submit_plan`，本轮成功结束，历史行 `plans[0].state === "pending"`；
  2. 点「批准并执行」，对话显示「已批准计划，开始执行」，开关关闭，模型收到计划全文，按自动编辑档改文件，卡片变为 `approved`。
- Base：
  - 开关打开时只是提问，模型直接回答，没有 `plans`；
  - 会话忙时批准，返回 `{ queued }`，排队项 `approve: true`，当前任务结束后发出；
  - 重启后卡片仍为 `pending`，可以批准。
- Incorrect：在 `streamFn` 里按请求投影工具（授权照常给全部工具外加 `submit_plan`）。运行时按授权中的工具估算上下文窗口，`context-continuity.test.mjs` 报「当前模型窗口放不下系统工具和本轮材料」。Correct：在授权时按 `nextPlans` 决定，普通请求的授权与改动前完全相同。
- Incorrect：子代理只按派出它的请求判断计划。普通消息派出的后台执行子代理在计划消息运行期间被 `follow_up`，仍按原归属改了文件（Check-All FBK-001）。Correct：先看父会话当前是否在运行计划消息。
- Incorrect：`regenerate-turn` 或 `resume-interrupted` 只按原话与技能重发，计划消息变成普通消息直接执行，批准消息拿不到计划全文。Correct：三处重发都带上 `plan` / `approve`。

### 6. Tests Required

- `testing/plan-tool.test.mjs`：
  - `submit_plan` 只在计划消息中可用、参数校验与 `terminate`；
  - `planCalls` 跳过不合法参数；
  - `planStates` 的三种状态与「先批准再出新计划」；
  - `pendingPlan` 的三种报错；`approvedNote` 全文。
- `testing/request-history.test.mjs`：`plan` / `approve` 随原话保存并带出；`note` 只进模型提示，不进 `desktopMessages`。
- `testing/session-queue.test.mjs`：标记入队、持久化、派发与行内编辑保留；两种消息插话被拒、批准消息编辑被拒；不合法标记整项丢弃。
- `testing/plan-mode-host.test.mjs`（真实 Main、preload、worker、回环模型与 MCP 回声服务）：
  - 开关校验与保存；
  - 完全访问档下计划消息的工具清单与系统提示；派 `worker` 被拒；
  - 计划消息运行期间，更早派出的后台执行子代理改文件、运行命令、调用 `write_note` 都被拦下；
  - 提交后本轮成功且出卡；修改意见重新打开开关、旧卡被取代；重新回答仍为计划消息；重启后保持；
  - 忙时批准排队、重复批准与插话被拒，执行时收到计划全文；
  - 批准后执行的工具与系统提示和开关关闭时逐字相同；
  - 中断的计划消息「全部继续」后仍为计划消息。
- Windows `verify-plan-mode-windows.mjs`：
  - 开关与「/plan」；完全访问档下的只读；
  - 卡片的 Markdown、档位说明、只读提示、「更改」与「复制」；
  - 修改意见与被取代；重启后批准；
  - 排队批准（标「批准计划」、无插话与编辑按钮）与执行中命令的审批；
  - 开关关闭时授权不变；卡内报错没有 IPC 前缀；深色 660 宽。
