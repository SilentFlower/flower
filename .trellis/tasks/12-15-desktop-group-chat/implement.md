# 实施计划：伙伴群聊讨论

前置：子任务 1、1b 已完成（`2164836b`）；设计见 `design.md`，复用依据见 `research/runtime-reuse.md`。

## 步骤

- [x] 1. 调度与取回复：新增 `workbench/group-turns.mjs`（`mentionsOf`、`createRound`、`nextSpeaker`、`settle`、`roundEnd`、`roundLimits`、`finalReply`、`turnInput`），`testing/group-turns.test.mjs` 覆盖点名顺序、@所有人、没 @ 的多圈与跳过、接力、3 圈 / 10 条上限、quiet 结束、插话重排、`NO_REPLY` 判定、最后一条回复切取、提示截断。
- [x] 2. 群存储：新增 `workbench/groups.mjs`（群字段校验与错误文案、10 个上限、成员 2–6、群聊记录 `groups/<id>.json` 读写与 1000 条上限、损坏备份、启动把 running 改 interrupted）；`testing/groups.test.mjs`。
- [x] 3. worker：`register` 的 `group` 进 `sessionProfiles`，`composePrompt` 加【群聊】段；lane 不授予 `browser`；`submit` 接受 `group.spoken`，`request-history.mjs` 存原话、`spokenInput` 对群请求返回 `spoken`。断言没有 `group` 的会话提示词与工具逐字不变。
- [x] 4. Main：`workbench.groups` 读写与启动清理；`laneOwner` 接进 `authorizeTool`、`runShell`、`shellJob`、`mcpTools`、`memoryCall`、`onReasoning`、`onRetry`、`workspaceBusy`、`workspaceHasRunning`、审批与提问（state、`decide-approval`、broker 当前判断、卡片取消）、`remind`、`attention`；群调度（发送、插话、停止、继续讨论、终态取回复、排下一位）；删群、清空、移出成员、删伙伴、移除工作区时的 lane 删除；新 IPC 与 preload；`state().groups/group`。
- [x] 5. 桌面集成测试 `testing/group-chat-desktop.test.mjs`（真实 Main、worker 与回环模型）：建群与拒绝；点名、@所有人、没 @ 多圈与 `NO_REPLY` 不留痕、后说的提示里有前面的回答、接力；上限；插话重排与停止；伙伴固定模型与身份段、群聊段；只读拒绝写入、请求批准出卡（选中群时 `state().approval` 带伙伴名）并放行、改伙伴权限下一次生效；lane 写笔记进伙伴笔记；成员运行时拉取被拦；重启后记录保留、running 变中断；删伙伴移出成员；群不进 `state().sessions`；普通会话的 register 帧与提示不变。
- [x] 6. 侧栏与群设置页：`ui/partner-settings.js` 加群行、「＋」菜单、伙伴「⋯ → 发起群聊」、窄侧栏群头像；新增 `ui/group-settings.js`/`.css` 与 `index.html` 管理页面板（新建、编辑、清空、删除）；`ui/management.js` 注册面板。
- [x] 7. 群聊界面：`agentUI.thread` 加可选 `actions.view`；新增 `ui/group-chat.js`/`.css`（标题栏、群聊时间线视图、轮次结束行与「继续讨论」、「正在说 / 接下来」、事件认领）；`renderer.js` 选中群时切换主区、输入框群模式与「@」成员补全、发送 / 停止、审批卡与提问卡标伙伴名、通知点开群。
- [x] 8. Windows 验收脚本 `testing/verify-group-chat-windows.mjs`（回环模型）：「＋ → 新建群聊」与「发起群聊」、侧栏群行、@ 点名与没 @ 的轮流、`NO_REPLY` 不显示、停止与插话、继续讨论、审批卡带伙伴名、群设置改名加人移人清空删除、重启保留、删伙伴移出、窄侧栏、深色 660 不溢出；回跑 `verify-partners`、`verify-sidebar-home`、`verify-management-pages`。
- [x] 9. 规范：`workbench-contracts.md` 新增「伙伴群聊」一节（6 段），伙伴一节同步「＋」菜单与「发起群聊」，工具权限、记忆、联网、推理预览一节注明 lane；`windows-verification.md` 加群聊条目；`index.md` 摘要。

## 验证

```bash
node --test apps/desktop/testing/group-turns.test.mjs apps/desktop/testing/groups.test.mjs apps/desktop/testing/group-chat-desktop.test.mjs   # 定向
node --test apps/desktop/testing/partners-desktop.test.mjs apps/desktop/testing/queue-side-chat.test.mjs apps/desktop/testing/permission-approval.test.mjs apps/desktop/testing/memory-desktop.test.mjs   # 相邻回归
npm test -w @flower-ai/flower-desktop                                                                                  # 全量
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

- Windows 候选包（版本 0.1.15）在私有桌面跑 `verify-group-chat`、`verify-partners`、`verify-sidebar-home`、`verify-management-pages`，并看截图。

## 风险与回滚点

- 第 4 步改动面最大（`main.mjs` 多个入口）：每接一个入口就在第 5 步的集成测试里加对应断言，避免改漏后 lane 的写入、笔记或审批静默失效。
- 第 7 步改 `agentUI.thread` 只加可选参数，主会话与侧边追问不传，跑 `verify-sidebar-home` 与侧边追问测试确认不受影响。
- 回滚：还原本任务提交；`groups` 与 lane 文件成为无主数据，不影响会话与伙伴。
