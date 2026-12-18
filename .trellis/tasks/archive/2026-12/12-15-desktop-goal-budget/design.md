# 设计：目标模式只留 tokens 预算

## 1. 边界

- 上限的形状、校验、迁移与收尾判断都在 `goal-mode.mjs`。Main 只透传，IPC 的名字与参数位置不变（`setGoalMode(session, on, limit?)`、`controlGoal(session, "limit", limit)`）。
- 显示改在 `ui/goal-bar.js`（目标条）与 `ui/agent.js`（续轮分隔行）。worker 的 `submittedGoal` 去掉对 `limit` 的要求。
- 「一轮」的含义、续轮时机、暂停与提醒规则都不变。

## 2. 数据形状

```js
// 上限：只有可选的 tokens 预算，{} 为不限
limit: { tokens?: 10_000..100_000_000 }
defaultGoalLimit = Object.freeze({})

// 会话记录（形状不变，limit/base 换成新形状）
{ goalDraft?: { tokens? }, goal?: { …, limit: { tokens? }, base: { tokens? }, rounds /* 已做轮数，仍保留 */ } }

// 提交帧与历史行
frame.goal = { objective, planned?, round?, wrapUp?, continued? }   // 去掉 limit
history.goal = { round, continued? }                                // 旧行可能还带 limit，读取时忽略
```

- `goalLimit(value)`：必须是普通对象，只允许 `tokens` 键；`tokens` 缺省或为 1 万–1 亿的整数。否则抛「无效的目标上限。」。`undefined` 也抛，`storedLimit` 据此返回空。
- `storedLimit(value)`（读盘专用）：对象里有 `rounds` 时先去掉再校验。旧值 `{ rounds: 20 }` 读成 `{}`，`{ rounds: 5, tokens: 500000 }` 读成 `{ tokens: 500000 }`。IPC 入口仍用 `goalLimit`，传 `rounds` 会被拒。

## 3. 收尾与继续

- `marker`：`wrapUp = goal.limit.tokens !== undefined && goalTokens(goal) >= goal.limit.tokens`。帧带 `round`，不再带 `limit`。
- `judge`：收尾轮成功结束时状态为 `limited`，提醒「目标预算已用完」。
- `control("resume")` 从 `limited` 继续：`base.tokens` 存在时 `limit.tokens = min(1亿, limit.tokens + base.tokens)`；不存在（旧的按轮数到上限的目标）时 `limit = {}`，之后不限。
- `control("limit", value)`：`limit` 与 `base` 都设为 `goalLimit(value)`，与现在相同。

## 4. 模型说明

`goalNote`：

- 进度：`目标进度：第 ${round} 轮，已用 ${tokens} tokens${cap}。`，有预算时 `cap = （预算 ${limit.tokens}）`，没有时为空。
- 收尾轮：`tokens 预算已用完，这是最后一轮：不要开始新的工作，总结已完成的、还差的和建议的下一步。`

## 5. 界面

- `ui/goal-bar.js`：
  - 状态名：`limited` 为「预算用完」；
  - 进度：`${used}${cap} tokens · ${duration}`，`cap = " / " + 预算`；
  - 待发：`发出的下一条消息就是目标 · 不限 tokens`，有预算时为 `· tokens 预算 N 万`；
  - 「调整上限」改为「调整预算」，表单只留 tokens 一栏（万），留空为不限，提示为「留空为不限；与用量统计同口径，一轮之内不打断」；
  - `limited` 的继续按钮：有 `base.tokens` 时为「再给 N tokens」，没有时为「继续」；说明为「最后一轮已总结做到哪、还差什么；可以再给一份预算接着做。」。
- `ui/agent.js`：分隔行 `继续目标 · 第 ${round} 轮`。
- worker `submittedGoal`：`counted = Number.isInteger(value.round) && value.round > 0`，记录 `{ round, continued? }`。

## 6. 兼容与风险

- 旧版写下的会话记录在新版读取时去掉轮数；新版写下的 `{}` / `{ tokens }`，降级到旧版时校验失败、按没有目标或开关关闭处理。只影响「从 0.1.14 回退到 0.1.13」，稳定频道不会降级。
- 不设预算时，目标会一直续下去，直到模型标完成或卡住、某一轮没调用工具、某一轮失败或被停止、应用退出，或用户暂停。这与 Codex 相同；目标条实时显示已用 tokens 与用时。

## 7. 回滚

改动集中在 `goal-mode.mjs` 的上限函数、`goalNote`、`marker`、`control`，以及两处界面文案。回退后，新写下的 `{}` 上限在旧代码里读不出，会按没有目标处理，不会报错或损坏会话。
