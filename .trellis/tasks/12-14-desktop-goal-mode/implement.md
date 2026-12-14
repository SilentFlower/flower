# 实施计划：Goal 目标模式

## 步骤

1. 状态与驱动（Main）
   - 新增 `workbench/goal-mode.mjs`：`goalDraft` / `goal` 字段校验、`createGoalDriver`（`start`、`control`、`tool`、`marker`、`event`、`settle`、`pauseAll`）、续轮与收尾说明、清单校验、tokens 汇总（与 `usage-format` 同口径）。
   - 单测 `testing/goal-mode.test.mjs`：标记与计轮、收尾轮（轮数与 tokens 两种）、判停表（2 节 3.2 各行）、`settle` 各等待条件、`resume` 从 `limited` 各加一份、`waiting` 暂停后用户消息恢复、重启与 `pauseAll` 转暂停、非法字段按无目标处理。
2. Main 接线
   - 会话加载时 `active` → `paused`；`onExit` 调 `pauseAll`。
   - `submitRequest` 调 `marker`，把 `goal` 与 `note` 交给运行时提交帧。
   - 事件处理：`started`、`tool_started`、`terminal` 交给驱动；`terminal` 在 `queue.receive` 之后 `settle`；子代理终态且父会话空闲、压缩结束时 `settle`。
   - `noticeTerminal` 先问驱动是否静默；目标停下时按 3.4 提醒。
   - IPC：`set-goal-mode`、`control-goal`；`submit` 在 `goalDraft` 存在时 `start`；`approve-plan` 增加 `{ goal: true }`；`changePlanMode` 与目标互斥；`state.goal`；`preload.cjs` 暴露两个新入口。
   - host call `goal`（`runtime-host.mjs` 转发，Main 核对请求归属后调 `driver.tool`）。
3. worker 与工具
   - `submit` 帧的 `goal` → `nextGoals`；`requestHistory` 原话存 `goal`，`display` 带出。
   - `authorize`：`goalGrant` 时追加 `goalPrompt` 与 `update_todos`、`update_goal`（新文件 `goal-tools.mjs`，形如 `plan-tool.mjs`）；计划转目标时批准消息用短 `note`。
   - `tool-display.mjs`、`ui/agent.js` 的步骤文字。
   - 单测 `testing/goal-tools.test.mjs`：参数校验、`terminate`、提示长度上限。
4. 界面
   - `index.html` 工具栏「目标」开关与目标条容器；`renderer.js` 的 `slashCommands` 加 `goal`、开关互斥与停用原因、续轮分隔行；新增 `ui/goal-bar.js`、`ui/goal-bar.css`（待发、进行中、已暂停、已到上限、已完成、卡住；改上限菜单；清单展开；结束前确认）。
   - `ui/plan-card.js` 加「批准并持续执行」。
5. 集成测试 `testing/goal-mode-desktop.test.mjs`（真实 Main、Host、worker，模拟模型）
   - 开关发出目标 → 模型连做三轮（每轮调工具、更新清单）→ 第 3 轮 `update_goal complete` → 不再续，目标条已完成与依据，只提醒一次。
   - 轮数上限 2：第 2 轮收到收尾说明，结束为 `limited`；`resume` 后上限为 4 接着做。
   - tokens 上限：模拟用量超过后再做一轮收尾。
   - 停止按钮 → 暂停；「继续」接着做；模型失败 → 暂停并带原因。
   - 一轮没有工具调用 → 暂停（等回复）；用户回复后恢复。
   - 目标进行中排队一条用户消息 → 先发它（算一轮、提示带状态行），之后续轮。
   - 请求批准档：待批准期间不续轮，批准后接着做；只读档改不了文件。
   - 后台子代理未结束时不续轮，结束后续轮。
   - 子代理与侧边追问没有目标工具；没有目标的会话工具清单与系统提示不变。
   - 计划卡「批准并持续执行」：开始目标、批准消息 `note` 为短句、系统提示含计划全文；已有目标时拒绝。
   - 重启后目标为已暂停、清单仍在。
6. 规格：`workbench-contracts.md` 新增「目标模式：开关、续轮、清单与目标条」场景（6 节）并补计划模式「批准并持续执行」；`windows-verification.md` 加目标模式；`index.md` 索引。
7. 验证
   - `npm run test -w @flower-ai/flower-desktop`、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop packages`、`git diff --check`。
   - 打包候选包（`package:windows … --version 0.1.14`）。
   - 新验收 `testing/verify-goal-mode-windows.mjs`（模拟模型驱动）：开关与「/goal」、待发上限调整、自动续轮与分隔行、清单展开、完成与依据、上限与继续、暂停与停止、重启后已暂停、计划卡转目标、只提醒一次、深色与 660 宽截图。
   - 回归：`verify-plan-mode`、`verify-ux-tier3`（「/」菜单）、`verify-subagents`、`verify-write-permission`、`verify-settings-pages`、`verify-right-panel`；用量统计页核对目标各轮 tokens。既有失败在 `browser-candidate-4` 上跑基线排除（已知 `verify-management-pages`）。
8. Check-All → Update-Spec → Push；0.1.14 发版另行确认。

## 回退点

- 第 1–3 步：`goal-mode.mjs`、`goal-tools.mjs` 为新增；Main 与 worker 的接线都以「会话有目标」为前提，撤回接线即回到无目标行为，已存的 `goal` 字段被忽略。
- 第 4 步：界面入口可单独撤回（隐藏开关与目标条）。

## 高风险文件

- `workbench/main.mjs`（提交、事件处理、提醒、计划批准）、`workbench/worker.mjs`（授权与工具组装）、`workbench/session-queue.mjs`（只读调用，不改格式）、`workbench/renderer.js`（输入框与对话渲染）。
