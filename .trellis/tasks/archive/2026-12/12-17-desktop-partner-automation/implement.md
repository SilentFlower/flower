# Implement — 伙伴执行自动化

## 前置

- 父任务 `12-17-desktop-partner-capabilities` 的子任务三，依赖的技能与资料子任务已完成（`ad281105`）。
- 开工前读：`workbench-contracts.md`「自动化：间隔与 Cron、模板库、自动归档与推送」「伙伴：目录、伙伴对话、模型与笔记」两节；`windows-verification.md` 的 `verify-partners`、`verify-automation-plus` 段；本任务 `design.md`。

## 步骤

- [x] 1. `automation.mjs`：`planInput` 收可选 `partner`（UUID，否则「请选择有效的执行者。」）；`newRun` 复制；`createAutomation` 加 `executor` 回调，在 `savePlan`、`runNow`、`enable(true)` 里调用；新增 `removePartner(partner)`。公共方法补 JSDoc。
- [x] 2. `testing/automation.test.mjs`：字段校验与没有执行者时不带键；执行记录复制执行者；`executor` 的三处调用与暂停不调用；`removePartner` 只暂停它的、返回个数、保留 `partner`。
- [x] 3. Main 与 preload：`requireExecutor`；`launchAutomation` 带伙伴；`save-automation` 校验执行者并按执行者复核技能；`automation-skills` 多一个参数；删除伙伴时暂停计划（日志 `partner-automation-pause-failed`）；`memoryCall` 放行自动化里的伙伴笔记；`partnerChats`、`sidebarPartners` 不算自动化会话，`scheduleTidies` 仍算。
- [x] 4. 新测试 `testing/partner-automation-desktop.test.mjs`（见 design「测试」）；回跑 `automation-plus-host`、`partners-desktop`、`partner-group-journey-desktop`。
- [x] 5. 自动化页：表单「执行」（伙伴列表、已删除的伙伴、换执行者改权限与技能、离开确认快照、提交体、复制）；计划行头像与「<名字>执行」/「执行者已删除」；`openPlan`；`timingText` 移到模块级并挂到已有的 `window.flowerSchedule`。
- [x] 6. 伙伴页：`index.html` 的 `#partner-automations` 骨架；`ui/partner-resources.js` 的「自动化」一节；`ui/partner-settings.js` 转交 `openPlan` 与删除文案；`renderer.js` 传入；CSS（深色与 660 窄窗）。
- [x] 7. Windows：`verify-partners-windows.mjs` 新增「七（三续）」与删除段的检查（见 design）；候选包上跑 `verify-partners`，回跑 `verify-automation-plus`、`verify-workbench-automation`。
- [x] 8. 文档与规范：`workbench-contracts.md` 自动化一节与伙伴一节（签名、契约、错误矩阵、示例、测试）；`windows-verification.md`；`ui/README.md`、`README.Windows.txt` 有自动化或伙伴说明处同步。

## 验证命令

```bash
node --test apps/desktop/testing/automation.test.mjs apps/desktop/testing/automation-schedule.test.mjs
node --test apps/desktop/testing/partner-automation-desktop.test.mjs apps/desktop/testing/automation-plus-host.test.mjs apps/desktop/testing/partners-desktop.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

Windows 候选包：`verify-partners`（含新增段）、`verify-automation-plus`、`verify-workbench-automation`。

## 回退点

- 步骤 1–2 只加可选字段与回调，缺省时账本行为不变；3–4 在 Main 里，不动 worker；5–6 只有界面。各段可单独回退。
- 数据回退：去掉计划与执行记录的 `partner` 即回到 Flower 执行。
