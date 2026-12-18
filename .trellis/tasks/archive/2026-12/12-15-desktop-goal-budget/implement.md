# 执行计划

1. [x] `goal-mode.mjs`：
   - `defaultGoalLimit = {}`；`goalLimit` 只认 `tokens`；
   - `storedLimit` 去掉旧 `rounds`；
   - `marker` 的收尾判断与帧；
   - `judge` 的提醒文字；
   - `control("resume")` 只加 tokens；
   - `goalNote` 的进度与收尾文字；
   - 更新 JSDoc。
2. [x] `worker.mjs` 的 `submittedGoal` 与历史行去掉 `limit`；`ui/agent.js` 分隔行改为「第 k 轮」。
3. [x] `ui/goal-bar.js`：状态名、进度、待发说明、「调整预算」表单、`limited` 的按钮与说明。
4. [x] 测试：
   - `goal-mode.test.mjs`：上限校验（`rounds` 被拒、`{}` 合法）、旧记录迁移、不限预算连续 25 轮不收尾、预算收尾与「再给」、说明文字；
   - `goal-mode-desktop.test.mjs`：缺省不限、预算收尾、分隔行与历史行；
   - 其他引用轮数文案的测试同步。
5. [x] 定向测试 → Desktop 全量测试、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop`、`git diff --check`。
6. [x] Windows：`verify-goal-mode-windows.mjs` 改文案与上限步骤；打包候选包，跑 `verify-goal-mode`，并回归 `verify-plan-mode`（「批准并持续执行」）。
7. [x] `apps/desktop/release-notes/0.1.14.txt` 的目标模式段改为不限轮数、可设 tokens 预算。
8. [x] 规范：`workbench-contracts.md`「目标模式」一节的签名、形状、收尾、迁移、文案、错误矩阵、场景与测试。

验证命令：
- `node --test apps/desktop/testing/goal-mode.test.mjs apps/desktop/testing/goal-mode-desktop.test.mjs apps/desktop/testing/goal-tools.test.mjs`
- `npm test -w @flower-ai/flower-desktop`
- `npm run build && npm run typecheck`
- `npx biome check apps/desktop`
- `git diff --check`

回滚点：`goal-mode.mjs` 的上限函数与 `goalNote`，以及 `ui/goal-bar.js`、`ui/agent.js` 的文案。
