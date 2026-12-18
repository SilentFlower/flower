# 实施计划：群聊负责人分工

前置：子任务 2 已完成（`6f5883bd`）；设计见 `design.md`。

## 步骤

- [x] 1. 纯函数（`group-turns.mjs`）：`divisionInput`（任务、成员与权限、修改意见与旧计划）、`divisionPlan(snapshot, requestId)`（取本轮 `propose_division` 参数）、`stepInput`（原始任务、整份计划、前面交接与文件、用户补充、截断）、`stepFiles(snapshot, requestId)`；单测。
- [x] 2. 存储（`groups.mjs`）：`storedMessage` 认 `kind: "plan"` 与成员发言的 `step` / `files`，读回时 running 计划改 stopped、running 步骤改 interrupted；`groupFields` 认 `leader`；单测。
- [x] 3. worker：`submit` 的 `group.division` 进 `nextDivisions`；`propose_division` 工具（按成员名字核对、terminate）；分工说明替换计划说明；没有 `division` 的计划消息与普通群聊请求不变；单测或在集成测试里断言工具与提示。
- [x] 4. Main（`group-chat.mjs` 与接线）：负责人 `leader`；`divide`、修改意见重拟、拟计划占用轮次与停止；终态取计划或按普通发言；`editGroupPlan`、`cancelGroupPlan`、`startGroupPlan`、`resolveGroupPlan`；逐步执行、交接与文件、执行中用户补充、失败暂停、停止、全部完成；`dirty` 计数；新 IPC 与 preload；`state().group` 加 `leader` 与当前计划状态。
- [x] 5. 集成测试 `testing/group-division-desktop.test.mjs`（真实 Main、worker 与回环模型）：负责人设置与移出后回落；拟计划只读（写入被拒）与 `propose_division` 成卡、不需要分工时直接回答；改人改说明删步与校验；修改意见重拟；取消；开始后按序执行、后一步提示带前面交接与文件与用户补充、完成；失败暂停后重试、跳过、停止；执行中停止；重启后 stopped / interrupted；`dirty` 提醒；群聊讨论回归。
- [x] 6. 渲染层：`#group-divide` 与输入框提示；计划卡视图（草稿的换人、改、删、取消、开始；执行中状态与停止；暂停的重试、跳过、停止；已重拟与已取消收起）；交接发言的「第 N 步交接」与文件标签；群设置页「负责人」；样式与深色、窄窗。
- [x] 7. Windows 验收 `testing/verify-group-division-windows.mjs`（回环模型）：群设置选负责人；「安排分工」出卡、未提交改动提醒、只读标记；换人、改说明、删步；修改意见重拟；开始后逐步交接（第 N 步交接、文件标签）、完成；失败时重试与跳过；停止；重启后状态；深色 660 不溢出；回跑 `verify-group-chat`。
- [x] 8. 规范：`workbench-contracts.md` 的「伙伴群聊」一节补分工（或另起一节），`windows-verification.md` 加分工条目，`index.md` 摘要。

## 验证

```bash
node --test apps/desktop/testing/group-turns.test.mjs apps/desktop/testing/groups.test.mjs apps/desktop/testing/group-division-desktop.test.mjs apps/desktop/testing/group-chat-desktop.test.mjs   # 定向
node --test apps/desktop/testing/plan-mode-host.test.mjs apps/desktop/testing/plan-tool.test.mjs apps/desktop/testing/partners-desktop.test.mjs   # 相邻回归
npm test -w @flower-ai/flower-desktop                                                                            # 全量
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

- Windows 候选包（版本 0.1.15）在私有桌面跑 `verify-group-division`、`verify-group-chat`、`verify-partners`，并看截图。

## 风险与回滚点

- 第 3 步改 worker 的计划授权：没有 `division` 的计划消息必须逐字不变，跑 `plan-mode-host` 与 `plan-tool` 测试确认。
- 第 4 步复用子任务 2 的轮次互斥：拟计划与执行都占用 `rounds`，确认讨论、停止、插话的现有测试不变。
- 回滚：还原本任务提交。
