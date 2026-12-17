# Implement — 伙伴之间当场委派

## 前置

- 父任务 `12-17-desktop-partner-capabilities` 的子任务四（最后一个），依赖的技能与资料（`ad281105`）、伙伴执行自动化（`974c09e2`）已完成。
- 开工前读：`workbench-contracts.md`「伙伴：目录、伙伴对话、模型与笔记」「伙伴群聊」「子代理接入」「工具权限与 MCP」中审批与 `findOwner` 部分；`agent-runtime/backend/subagents.md`（对照子代理的账本与用量归属）；`windows-verification.md` 的 `verify-partners` 段；本任务 `design.md`。

## 步骤

- [x] 1. `partner-delegation.mjs`：限额常量、`createDelegationTool`、`delegatedPrompt`、帧字段核对；`testing/partner-delegation.test.mjs`。公共函数补 JSDoc。
- [x] 2. worker：register 帧的 `delegates` / `delegated` 进 `sessionProfiles`；`authorize` 挂载条件、thread 去掉提问与浏览器、【委派】段、账本与用量归属；`submit` 存 `delegated`；`request-history.mjs` 的 `spokenInput` 与 `display`；`stepWithNote`；回帧白名单。
- [x] 3. Main：`delegates` 读盘与保存、`delegateFrame`、`delegateRegistration`、`delegateOwner` 接入 `findOwner`/`memoryCall`；`delegateCall`（次数、等待、终态暂存、取消、退出）；事件转发带 `delegate`；审批 `via`/`member`、`shownIn`、`decide-approval`、`remind`、`cancel`；`workspaceBusy`；`forgetSessions` 清理；`remove-partner` 停止；IPC `delegation-history`、`stop-delegation` 与 preload；`runtime-host.mjs` 的 `delegate`。
- [x] 4. 新测试 `testing/partner-delegation-desktop.test.mjs`（见 design「测试」）；回跑 `subagents`、`group-chat-desktop`、`partners-desktop`、`partner-automation-desktop`、`request-history`、`tool-display`。
- [x] 5. 渲染层：`tool-display.mjs` 与 `toolActions`；`ui/partner-delegation.js`（卡片与右栏视图）与样式（深色、660 窄窗）；`ui/agent.js` 回复挂卡片与等待说明；`ui/workspace-panel.js` 模式 `delegate`；`renderer.js` 事件、推理、审批取消；`index.html` 引入脚本与右栏容器。
- [x] 6. Windows：`verify-partners-windows.mjs` 新增委派段（Flower 交给伙伴、卡片、审批卡在发起对话、查看过程、停止、深色窄窗；「本会话允许」由桌面测试覆盖）；候选包上跑 `verify-partners`，回跑 `verify-subagents`、`verify-group-chat`。
- [x] 7. 文档与规范：`workbench-contracts.md` 新增「伙伴之间当场委派」一节（签名、契约、错误矩阵、示例、测试），伙伴一节的 register 帧签名指向它（群聊、子代理接入、工具权限各节的原有描述仍然准确，未改）；`index.md`；`windows-verification.md`；`ui/README.md`、`README.Windows.txt` 的伙伴说明。

## 验证命令

```bash
node --test apps/desktop/testing/partner-delegation.test.mjs apps/desktop/testing/partner-delegation-desktop.test.mjs
node --test apps/desktop/testing/subagents.test.mjs apps/desktop/testing/group-chat-desktop.test.mjs apps/desktop/testing/partners-desktop.test.mjs apps/desktop/testing/partner-automation-desktop.test.mjs apps/desktop/testing/request-history.test.mjs apps/desktop/testing/tool-display.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

Windows 候选包：`verify-partners`（含新增段）、`verify-subagents`、`verify-group-chat`。

## 回退点

- 步骤 1–2 只在 register 帧带名单时生效，Main 不发名单就与之前相同；3 的 `delegates` 是可选字段；5 只有界面。各段可单独回退。
- 数据回退：去掉会话的 `delegates` 即不再显示往来；thread 文件无害，可随会话删除清理。
