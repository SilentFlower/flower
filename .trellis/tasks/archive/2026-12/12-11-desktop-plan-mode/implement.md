# 实施计划：计划模式

## 顺序

1. 先验证运行时前提：在回环模型测试里让一个工具返回 `terminate: true`，确认本轮记为成功、正文为空、下一轮用户消息正常接上。不成立时改为不终止，由计划段要求模型提交后只回一句话，并在 design 里记下。
2. `workbench/plan-tool.mjs`：`createPlanTool(isPlanRun)`，参数校验与返回值见 design「提交计划工具」。
3. `request-history.mjs`：
   - 桌面原话保存 `plan` / `approve`，`display` 带出；
   - `submit` 增加可选 `note`，只拼进交给运行时的提示；
   - 新增 `mode(sessionId, requestId)`。
4. `worker.mjs`：
   - `submit` 帧接收 `plan` / `approve`，批准时查计划、核对并生成 `note`；新增 `plan` 帧；
   - `planRun(scope)`；`approve`、`run_command`、`command_job` 的 `stop`、`mcpTool.execute` 的兜底；
   - 授权加 `submit_plan`（仅顶层普通会话）；
   - `submit` 帧记下 `nextPlans`，授权按它给出计划消息的工具与系统提示（原计划在 `streamFn` 投影，因上下文窗口估算改在授权时决定，见 design）；
   - `historyRows` 带出 `plan`、`approve`、`plans`。
5. `session-queue.mjs`：
   - 排队项的 `plan` / `approve`：`storedQueue` 校验、`accept` 接收、派发时交给 `host.submit`；
   - 状态项给出 `mode`；
   - `steer` 拒绝计划消息与批准消息。
6. Main：
   - `planMode` 的读取校验与持久化（会话项、草稿、`submitFirst` 带入）、`state().planMode`；
   - `set-plan-mode`、`submit` 的 `options`、`approve-plan`；`retry-request` 沿用标记；
   - preload 三处。
7. 渲染层：
   - `index.html` 的 `#plan-mode` 按钮与图标；
   - `renderer.js`：开关、占位文字、「/plan」，向 `agentUI` 传入批准与修改的回调；
   - `ui/plan-card.js`（新）；`ui/agent.js`：用户气泡的「计划」标记、`submit_plan` 工具名、在回复后渲染计划卡、排队栏的标记与插话按钮；
   - `tool-display.mjs` 的 `submit_plan` 描述；
   - 样式：`style.css` 或对应的 ui 样式文件，深色与窄窗；
   - `ui/README.md`。
8. 测试：
   - `testing/plan-tool.test.mjs`（新）：
     - 参数校验（空标题、超长、正文超长）；
     - 非计划请求报错；
     - 返回 `terminate`。
   - `testing/request-history.test.mjs`：`plan` / `approve` 的保存与带出，`note` 只进提示、不进原话。
   - `testing/session-queue.test.mjs`：
     - 标记的入队、持久化与派发；
     - 不合法标记被丢弃；
     - 两种消息插话被拒，原因文字正确；
     - 行内编辑保留标记。
   - `testing/plan-mode-host.test.mjs`（新，真实 Main、preload、worker 与回环模型）：
     - 开关的切换、持久化、草稿带入、重启保持，「无效的计划模式选择。」；
     - 计划请求的工具清单与系统提示；开关关闭时清单与提示和改动前逐字相同；
     - 完全访问档下计划请求调用 `edit_file`，文件不变、无审批；
     - 计划请求派出的执行子代理写入被拒；
     - 服务未标只读的 MCP 工具被拒，标只读的可用；
     - 提交计划后本轮成功结束，历史行 `plans` 为 `pending`；只是提问时没有 `plans`；
     - 批准：开关关闭，原话显示「已批准计划，开始执行」，模型收到计划全文，自动编辑档写入成功；会话忙时排队；
     - 重复批准报「这份计划已批准。」；
     - 修改意见带 `plan` 选项并重新打开开关；新计划使旧卡为 `superseded`，批准旧卡报「这份计划已被新计划取代。」；
     - 重启后批准最新卡生效；
     - 「重新回答」移除批准消息后卡片回到 `pending`；
     - 重启后「全部继续」中断的计划消息仍按计划模式运行（重试与重新回答走同一种沿用方式）。
   - 渲染层（开关的 `aria-pressed`、「/plan」、计划卡三种状态与按钮、只读档提示、排队栏标记）：本仓的卡片组件没有 DOM 单测，与变更卡、子代理卡相同，由 Windows 验收脚本覆盖。
   - 回归：既有 `subagents`、`ask-user`、`permission-approval`、`queue-side-chat`、`request-history`、`session-queue` 等测试不改动即通过。
   - Windows `testing/verify-plan-mode-windows.mjs`（新）：
     - AC1–AC5 走一遍完整流程：打开开关、出计划、提修改意见、批准、执行，重启后批准；
     - 完全访问档下的只读兜底；
     - 只读档提示；
     - 深色与 660 像素窄窗截图。
9. 文档：任务 `verification.md`；Update-Spec 阶段评估 `workbench-contracts.md` 新场景。

## 验证命令

```bash
cd apps/desktop && npm test
npx biome check apps/desktop
npm run build && npm run typecheck   # 根目录，先 build 再 typecheck
git diff --check
```

- Windows：
  - 打包候选包，私有桌面运行 `verify-plan-mode-windows.mjs`。
  - 回归：
    - `verify-windows.mjs`、`verify-write-permission-windows.mjs`；
    - `verify-subagents-windows.mjs`；
    - `verify-ux-tier1-windows.mjs`、`verify-ux-tier2-windows.mjs`（排队与插话、侧边追问）；
    - `verify-ux-tier3-windows.mjs`（向用户提问）；
    - `verify-skills-plus-windows.mjs`（「/」菜单；第四个参数是技能体系升级前的 `ap-candidate-2`）；
    - `verify-mcp-permissions-windows.mjs`；
    - `verify-workbench-visual-windows.mjs`。
- 证据前缀先 `ls -d` 确认未用过；本任务用 `pm` 开头。

## 风险与回退点

- 第 1 步的运行时前提决定提交计划后是否需要模型再回一句话，先验证。
- 第 4 步的投影：开关关闭时模型看到的工具与提示必须逐字不变，用宿主测试比对改动前后的请求上下文。
- 第 4 步的兜底：子代理查父请求的方式与 `ledgerRequest` 相同；拿不到父请求时按计划请求处理（只读），宁可多拒。
- 第 5 步的排队：插话拒绝只针对带标记的消息，普通消息的插话路径不变，由既有 `session-queue`、`queue-side-chat` 测试保证。
