# 验收记录：目标模式只留 tokens 预算

## 本地

- 改写与新增的测试：
  - `goal-mode.test.mjs`：
    - 上限校验：`{}`、`{ tokens }` 合法；含 `rounds`、tokens 越界或非整数、其他键、数组、`null`、`undefined` 都报「无效的目标上限。」。
    - 新增「升级」：旧 `limited` 目标 `{ rounds: 20 }` 读成 `{}` 并保持 `limited`；带 tokens 的保留预算；tokens 非法时整条按没有处理；`storedGoalDraft` 迁移；按轮数用完的旧目标继续后为 `active`、不限。
    - 新增「不限轮数」：不设预算时连续 25 轮都没有收尾，状态仍为 `active`。
    - 「tokens 预算」：到预算后下一轮收尾，说明带「已用 10500 tokens（预算 10000）」与「tokens 预算已用完，这是最后一轮」，提醒「目标预算已用完」，继续后预算为 2 万。
    - 第 1 轮标记不带 `limit`，说明「目标进度：第 1 轮，已用 0 tokens（预算 50000）。」；续轮说明「继续推进目标。\n目标进度：第 2 轮，已用 0 tokens。」；`control("limit", { rounds })` 被拒。
  - `goal-mode-desktop.test.mjs`：
    - 回环模型每次对话请求报 5000 tokens；
    - 缺省待发为 `{ draft: {} }`；
    - 历史行 `goal` 为 `{ round }` / `{ round, continued }`；
    - 第二段改为 tokens 预算 1 万：传 `rounds` 被拒；第 2 轮收尾时说明为「已用 10000 tokens（预算 10000）」；继续后预算 2 万；第 4 轮又到预算而收尾。
- 结果：
  - 目标模式定向测试通过（单测 10 项、桌面端 1 项）。
  - Desktop 全量 448 项：
    - 第一次运行 445 通过、2 跳过、1 失败：`wsl-helper.test.mjs`「启动失败按退出码给出原因，60 秒内不再启动」，与本任务无关；单独连跑 3 次都通过。
    - 重跑结果：446 通过、2 跳过、0 失败。
  - `npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop` 无问题；`git diff --check` 通过。

## Windows

### `goal-candidate-5`

- 包信息：0.1.14，ASAR SHA-256 `6454b8d7b17cd5ad6e401e2f6d3d0fce99bf546141c89be74b254271c4b5cf94`，186,849,296 字节。
- `verify-goal-mode-windows.mjs` 的改写：
  - 回环模型每次对话请求报 5000 tokens；
  - 「调整预算」只有一栏，留空即不限；
  - 续轮分隔行为「继续目标 · 第 k 轮」，进度为「3 万 tokens · N 秒」；
  - 第三段改为 tokens 预算 1 万：「预算用完」、进度「1.5 万 / 1 万 tokens」、「再给 1 万 tokens」，并新增截图 `03b-预算用完`。
- 结果（`gb1-*`，私有桌面）：
  - `verify-goal-mode`：7 项全部通过。
  - `verify-plan-mode`：10 项全部通过，包括「批准并持续执行」。
