# Desktop 子代理接入 · 实施计划

## 前置

- 读取 `implement.jsonl` 所列规范；运行时 0.3.0 产物已在 `packages/agent-runtime/dist`，若本地缺失先执行 `npm run build -w @flower-ai/agent-runtime`。
- 基线：`npm test -w @flower-ai/flower-desktop` 通过，记录用例数。

## 步骤

1. **worker 授权与策略**（`workbench/worker.mjs`）
   - `register` 接收 `subagents`；父会话授权追加策略（design §2.1）。
   - 子会话按 `owner` 解析工作区、只读、附件与存储来源；角色工具与提示（§2.2）。
   - `approveWrite` 帧带 `subagent`；本轮变更按父请求记账（§2.3）。
   - 抽出 `historyRows`，新增 `subagents`、`subagent-history`、`subagent-control` 命令与 `subagentResults`（§2.4–2.5）。
   - 回滚点：本步可单独提交，Host 未传 `subagents` 时行为不变。
2. **Host 归属与约束**（`workbench/main.mjs`）
   - `register` 传 `subagents`（普通 `"full"`、自动化 `"inline"`、侧边追问不传）。
   - `onEvent` 处理带 `parent` 的事件、`subagentParents`、提醒（§3.1）。
   - `subagentsBusy` 接入修订、改权限、移除工作区、撤销与侧栏状态点。
   - `authorizeWrite` 子代理路由与审批提示来源（§3.2）。
   - IPC 与 preload（§3.3）；删除父会话时停止并清理子会话（§3.4）。
3. **后台任务行**（`workbench/background-tasks.mjs`、`ui/background-tasks.js`）：子代理行汇总、合并与点击跳转。
4. **界面**（`ui/subagents.js`、`ui/subagents.css`、`ui/agent.js`、`renderer.js`、`index.html`）：卡片、右栏记录、回复头标签、事件路由、审批区来源说明（§4）。
5. **测试**
   - `testing/subagents.test.mjs`（真实 Main、worker 与回环模型）：AC1–AC7 的数据与权限契约，含角色工具清单、侧边追问无工具、自动化拒绝后台、指定模型被拒、审批路由与账本归属、带入标签、控制动作、重启中断与续跑、删除清理、修订被拒、发新消息不受影响。
   - `testing/automation.test.mjs`（现有 `summarizeBackground` / `mergeBackground` 用例所在）补子代理行；`subagentResults` 解析固定运行时送达格式。
   - 源码浏览器截图：卡片、右栏记录、标签在深浅主题与 660 像素下的状态。
6. **Windows 候选验收**：新增 `testing/verify-subagents-windows.mjs`，在隔离 Windows 桌面与独立资料目录中以回环模型完成 AC1–AC5，留存截图与记录到 `verification.md`。
7. **文档**：`ui/README.md` 增补子代理组件行；Phase 3 在 `workbench-contracts.md` 增加「子代理接入」场景。

## 验证命令

```bash
npm test -w @flower-ai/flower-desktop
npm run typecheck
npx biome check apps/desktop
npm test            # 根全量，必要时限制并发复跑，记录 Windows 专用用例跳过数
```

Windows 候选按 `.trellis/spec/flower-desktop/frontend/windows-verification.md` 打包与验收（`npm run package:windows -w @flower-ai/flower-desktop`，随后运行 `verify-subagents-windows.mjs`）。

## 风险文件

- `workbench/main.mjs`：`onEvent`、`authorizeWrite`、`sessionBusy` 周边是首发、队列、自动化共用路径，改动后必须跑 `first-session`、`queue-side-chat`、`automation`、`turn-changes`、`conversation-tier3` 相关用例。
- `workbench/worker.mjs` 授权回调：确认侧边追问与未登记策略的会话工具清单不变。

## Check 前自查

- 未派发子代理的会话：`dual-host` 与 Desktop 现有事件序列用例不变。
- 子会话 ID 不出现在侧栏、搜索、中断会话列表。
- 每条拒绝路径都有界面可见的原因文案。
