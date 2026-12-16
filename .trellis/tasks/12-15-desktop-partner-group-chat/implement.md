# 实施计划：父任务整体验收

前置：四个子任务都已完成并关闭（子任务 1 `dc4d10e0`、1b `2164836b`、2 `6f5883bd`、3 `65405ce2`）。本任务没有功能开发，只做跨子任务的集成验收与收尾。

## 步骤

- [x] 1. 集成测试 `apps/desktop/testing/partner-group-journey-desktop.test.mjs`（真实 Main、worker 与回环模型，一个资料目录走完全程）：
  - 伙伴 A（只读）、B（自动编辑）；A 在私聊里用 memory 记一条笔记。
  - 建群 [A, B]，@所有人：A 在群里的系统提示有【你的笔记】和那条笔记，B 的没有；B 在群里记一条笔记，只进 B 的笔记。
  - 负责人 B 安排一步分工（B 写文件）并开始：文件写入工作区，交接发言带文件名，结束行「分工完成」。
  - 重启：两位的笔记、私聊会话、群聊记录与计划卡都在。
  - 反证：临时让 `memoryPrompt` 带上所有伙伴的笔记，这个测试要失败；恢复后通过（只在本地临时改，不提交）。
- [x] 2. 本地：Desktop 全量测试、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop`、`git diff --check`。
- [x] 3. Windows：用当前提交打候选包 `pa-candidate-1`（版本 0.1.15），私有桌面依次跑 `verify-partners`、`verify-sidebar-home`、`verify-group-chat`、`verify-group-division`（带 Git 路径）、`verify-subagents`、`verify-subagent-config`、`verify-plan-mode`、`verify-goal-mode`、`verify-memory`，并看截图。失败时先查根因：产品问题按缺陷修复（超出验收范围的另行规划），脚本或环境问题记明原因。
- [x] 4. 父任务 `verification.md`：整体验收三条与 R1–R3 逐条对应证据；规范如需补充按 Update-Spec 处理。

## 验证

```bash
node --test apps/desktop/testing/partner-group-journey-desktop.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

- Windows：`pa-candidate-1` 上第 3 步的 9 个脚本全部通过。

## 回滚

- 只新增测试与父任务记录，回滚即还原本任务提交。
