# Implement — 群聊自动判断要不要分工

## 步骤

- [x] 1. `group-turns.mjs`：`judgePrompt`、`judgeInput`、`parseJudgement`；`testing/group-turns.test.mjs` 补用例（成员简介截断、最近 12 条且只含用户与说完的发言、`<user_request>` 与数据声明、JSON / 围栏 / 非布尔 / 乱码）。
- [x] 2. `groups.mjs` 的 `groupFields` 返回 `autoDivide`；`group-chat.mjs` 的 `storedGroup`、`save`、`summaries` 读写 `autoDivide`；`testing/groups.test.mjs` 补用例。
- [x] 3. `group-chat.mjs`：judging 轮次、`send` 分支、`judgeTurn`、判断期间插话、`halt`、`interrupt`、`busyOf`；`settleDivision` 带 `auto`/`source`、自动触发没出计划时写结束行；重拟沿用 `auto`；`discussPlan`。
- [x] 4. Main：`judgeDivision`（负责人模型、10 秒、关闭推理、用量统计）注入 `judge`；`save-group` 透传 `autoDivide`；`discuss-group-plan` IPC 与 preload；`state.groups[].autoDivide`。
- [x] 5. `testing/mock-model.mjs`：系统提示含「判断要不要分工」的请求记在 `observations.divides`，`divideReply(body, model)` 应答，缺省 `{"divide": false}`。
- [x] 6. 界面：`ui/group-chat.js` 的判断中文字、`auto` 标签、计划卡「改为讨论」与「已改为讨论」；群设置开关与说明、负责人说明（`index.html`、`ui/group-settings.js`、必要的 CSS）。
- [x] 7. 集成测试 `testing/group-auto-division-desktop.test.mjs`（真实 Main、worker 与回环模型）：判为要分工出卡（标签、`auto`、改为讨论按钮所需字段）、改为讨论后开放接话且负责人提示含原消息、计划 `cancelled` + `discussed`；判为不分工 / 读不懂 / 401 / 超时都讨论；@ 某位、@所有人、开关关、有草稿时不请求判断；判断期间插话两条一起讨论；判断期间停止写结束行；自动触发时负责人直接回答后有结束行；自动草稿重拟后仍是 `auto`；开关重启后保留、旧群读为开。
- [x] 8. 回归：`group-chat-desktop`、`group-division-desktop`、`partner-group-journey-desktop`、`group-turns`、`groups`，再跑全量 `npm test -w @flower-ai/flower-desktop`。
- [x] 9. Windows：`verify-group-division-windows.mjs` 加一段（群设置开关缺省开；没 @ 的消息判为要分工 → 标签「自动安排分工」、卡上「改为讨论」，点后卡「已改为讨论」、伙伴接话；关掉开关后不判断）；回跑 `verify-group-chat`、`verify-group-division`。
- [x] 10. 文档与规范：`workbench/ui/README.md`（若描述群聊分工）、`README.Windows.txt`（若提到安排分工）；`workbench-contracts.md` 的群聊分工场景补自动判断契约，`windows-verification.md` 更新。

## 验证命令

```bash
node --test apps/desktop/testing/group-turns.test.mjs apps/desktop/testing/groups.test.mjs
node --test apps/desktop/testing/group-auto-division-desktop.test.mjs
node --test apps/desktop/testing/group-chat-desktop.test.mjs apps/desktop/testing/group-division-desktop.test.mjs apps/desktop/testing/partner-group-journey-desktop.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

## 回退点

- 步骤 3 的 `send` 判断分支是唯一入口；去掉即回到手动分工，其余字段读盘时被忽略。
