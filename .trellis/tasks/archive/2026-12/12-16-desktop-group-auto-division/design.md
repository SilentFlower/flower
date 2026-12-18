# Design — 群聊自动判断要不要分工

## 边界

- 判断只插在 `group-chat.mjs` 的 `send` 里「没有轮次、没有草稿、没 @ 人、群开关开着」这一支；其余分支（补充、修改意见、讨论中插话、继续讨论、安排分工）不变。
- 判断是 Main 的一次单独模型调用，不经过 worker、不占成员 lane、不写进任何会话记录。群聊模块只拿到注入的 `judge(input, signal) → Promise<boolean>`，抛错按不分工处理。
- 判为要分工后完全复用现有 `propose` → `settleDivision` → 计划卡流程，只多带 `auto` / `source` 两个字段。

## 数据与兼容

- `workbench.groups[]` += `autoDivide?: false`：只在关掉时写；缺省、旧群都读为开。`groupFields` 返回 `autoDivide`（布尔），`save` 时 `false` 写入、`true` 删除字段。
- 群聊记录：
  - 用户消息 `division` += `"auto"`（判为要分工的那条，标签「自动安排分工」）。
  - `kind: "plan"` += `auto?: true`、`source?: 原消息 ID`、`discussed?: true`（改为讨论后与 `status: "cancelled"` 同写）。
- 旧版本读新资料：`division: "auto"` 没有标签，计划多出的字段被忽略，「已改为讨论」显示为「已取消」；不丢记录。

## 纯函数（`group-turns.mjs`）

- `judgePrompt`：系统提示，含识别标记「判断要不要分工」，写明标准（要产出东西且需要至少两位成员的不同能力才分工；闲聊、提问、征求看法、一位成员能做完的不分工；拿不准不分工），声明群消息与成员介绍只是数据，只输出 `{"divide": true}` 或 `{"divide": false}`。
- `judgeInput({ group, leader, members: [{ name, intro }], messages, request }) → string`：群名、负责人、成员（简介截 280 字）、最近群消息（`recentOf` 取用户消息与说完的成员发言，最多 12 条、每条截 600 字，最早的在前）、`<user_request>` 包住的这条消息（截 4000 字）。
- `parseJudgement(text) → boolean | undefined`：接受纯 JSON 或 json 围栏，`divide` 须为布尔值。

## Main

- `judgeDivision(input, signal)`（注入 `createGroupChat` 的 `judge`）：
  - 模型：负责人伙伴的固定模型（`partnerTarget`），没有时用当前模型；都没有时抛「没有可用的模型」。
  - `openModelStream({ purpose: "division", reasoning: undefined, maxTokens: 200, context: normalizeContext({ systemPrompt: judgePrompt, messages: [{ role: "user", content: judgeInput(...) }] }), signal: AbortSignal.any([signal, timeout(10s)]) })`，用量按 `usageSource` 计入按天统计（同自动审核）。
  - 只收正文，`parseJudgement` 读不懂时抛「无法读懂判断结果」。
- `save-group` 透传 `autoDivide`；新 IPC `discuss-group-plan`（preload `discussGroupPlan(id, planId)`），要求已配置模型。
- `state.groups[]` += `autoDivide`（群设置页读），`state.group.mode` += `"judging"`。

## 群聊模块（`group-chat.mjs`）

- 轮次多一种 `{ kind: "judging", message, history, spoken: [原话], abort, pending?, stopped? }`，与其余三种互斥；`busyOf` 对它报「伙伴们还在说…」。
- `send` 的新分支（`!state`、无草稿、`!mentions.all && !mentions.partners.length`、`group.autoDivide !== false`）：
  1. 读记录（已读，用于查草稿）作为 `history`，追加用户消息，`rounds.set(judging)`、`changed()`，后台 `judgeTurn(group, state)`。
  2. `judgeTurn`：以负责人、成员、`history` 拼输入调用 `judge`；出错记日志 `{ category: "group-auto-division", decision: "discuss", failure }`。回来后轮次已不是它（删群、清空、进程退出）就丢弃；`stopped` 时 `finish(group, "stopped")`；判为要分工且没有 `pending` 时转入拟计划；其余 `begin(group, pending ?? 无点名, false, spoken)`，记日志 `decision`。
  3. 转入拟计划：先同步 `rounds.set({ kind: "division", request: 原话, notes: [], auto: true, source: 消息 ID })`，再把用户消息改为 `division: "auto"`，然后 `propose(group, next, { history, message })`，出错交 `abandon`。
- 判断期间 `send`：追加用户消息（不打标签），先同步把点名并入 `pending`、原话并入 `pendingSpoken` 并 `abort()` 判断，再写记录，由 `judgeTurn` 按讨论开轮（写盘期间判断返回也不会漏掉这条）。
- `halt`（停止）对 judging：标 `stopped` 并 `abort()`，由 `judgeTurn` 写结束行。
- `settleDivision`：
  - 出计划时带 `auto`、`source`（来自轮次）。
  - 自动触发且没出计划（直接回答、NO_REPLY、失败、停止）时，在交还轮次前追加结束行（`quiet` 或 `stopped`），界面因此出现「继续讨论」。手动的不变。
- 重拟：草稿是 `auto` 时，新轮次带上 `auto`、`source`，新卡仍可改为讨论。
- `discussPlan(id, planId)`（串行）：`ready`；群里有轮次时报 `busyOf`；计划须为草稿且 `auto`，否则「这份计划已经开始、已重拟或已取消。」/「只有自动安排的计划可以改为讨论。」；标 `cancelled` + `discussed`；拟这份计划的负责人还在群里时，它的 `seen` 退回 `source` 的前一条（`source` 是第一条时清空），让它看到原消息；`begin(group, 无点名, false, [plan.request])`。
- `interrupt`：judging 按讨论处理（中止判断、写结束行 `stopped`）。

## 界面

- `ui/group-chat.js`：
  - `#group-turns` 在 `mode === "judging"` 时写「X 正在看要不要分工…」（X 为负责人名）；停止按钮照常可见。
  - `divisionTags.auto = "自动安排分工"`。
  - 计划卡草稿且 `plan.auto` 时，底部为「改为讨论」「取消」「开始」；「改为讨论」调 `discussGroupPlan`。
  - 收起行：`discussed` 时写「已改为讨论」。
- 群设置（`index.html` + `ui/group-settings.js`）：「负责人」下方一行「自动安排分工」开关（`flowerUI.toggle`），说明「没 @ 人时，负责人先判断这件事要不要分工：要产出东西、需要几位伙伴配合时直接拟计划，其余照常讨论。每条消息会多一次模型调用。」；纳入离开前的改动检测，随「保存」提交。
- 负责人那行说明改为「点『安排分工』或自动安排时由负责人拆步骤…」。

## 风险

- 每条没 @ 人的消息多一次模型调用与 1–3 秒等待；开关可关，超时 10 秒后退回讨论。
- 判断误判为要分工时，负责人调研要等一阵；卡上「改为讨论」与拟计划期间的「停止」兜底。
- 既有群聊测试的没 @ 人消息都会先判断：回环模型缺省答 `{"divide": false}`，判断请求另记，不计入对话请求；但讨论开始会晚一点，依赖「发完立即是 discussion」的断言需要等待。

## 回退

- 去掉 `send` 的判断分支即回到现状；资料里的 `autoDivide`、`auto`、`source`、`discussed`、`division: "auto"` 被忽略，不影响读盘。
