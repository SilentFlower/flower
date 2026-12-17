# 实施计划：父任务整体验收

前置：四个子任务都已完成并关闭（笔记版本 `0cbd4028`、技能与资料 `ad281105`、自动化 `974c09e2`、委派 `bcb1287f`）。本任务没有功能开发，只做跨子任务的集成验收与收尾。基线 `0cb9196a` 是四个子任务之前的最后一个提交；它之后到现在，除 `apps/desktop` 与无关的 `apps/release-agent` 外没有代码改动（`packages/` 未变）。

## 步骤

- [x] 1. 集成测试 `apps/desktop/testing/partner-capabilities-journey-desktop.test.mjs`（真实 Main、worker 与两个回环模型，一个资料目录，按验收的顺序走完）：
  - 按「代码审查」（只读，选快速服务的模型）与「测试」（自动编辑）两个模板的字段新建两位伙伴。
  - 给代码审查加一个专属技能和一份参考资料（Markdown，含可搜索的关键词）。
  - 自动化：执行者是代码审查、选用这个专属技能，立即执行。请求发往快速服务，带它的身份、技能正文与「查阅参考资料」；运行中它记一条笔记。
  - 委派：Flower 普通对话里用「交给伙伴」把一件查资料的事交给代码审查。它那边的请求带它的身份、【委派】说明、自动化里记的那条笔记、`skill` 清单里的专属技能与「查阅参考资料」；它搜到资料里的关键词并记一条笔记，回复交回 Flower，Flower 接着答完。「测试」的私聊没有代码审查的技能、资料和笔记。
  - 撤销整理：重启触发整理（合并掉一条），伙伴笔记显示整理结果；按整理前那一版恢复后，自动化与委派里记的笔记都回来，版本历史有「恢复前」「整理前」。
  - 重启后：专属技能、参考资料、自动化计划与运行记录、往来记录、笔记都在。
  - 反证：临时让被委派的一方不带伙伴的专属技能与参考资料，这项测试必须失败；恢复后无改动（只在本地临时改，不提交）。
- [x] 2. 「没有伙伴时与之前逐字相同」：用基线 `0cb9196a` 的 git worktree（复用现有依赖）和当前提交，各用同一个本地脚本在没有伙伴的新资料目录里跑：Flower 普通对话的首个请求、Flower 执行的自动化、子代理，逐字节比较发给模型的系统提示与工具定义。脚本不提交，命令与结果写进 `verification.md`。出现差异先查来源：若是这四个子任务改了没有伙伴时的行为，按缺陷在本任务里修复。
- [x] 2b. 验收中发现的缺陷（跨子任务）：只在往来里记过笔记的伙伴从不参与每天的笔记整理。`scheduleTidies` 只看 `entry.partner` 的会话，往来记录不在会话列表里；自动化子任务已定「运行里可能写了笔记，照常参与整理判断」，委派没有接上。修复：
  - `touchSession` 对往来记录改记发起对话 `delegates` 里那一项的 `activeAt` 并即时保存；`storedDelegates` 读盘保留 `activeAt`；`scheduleTidies` 一并计入。
  - `partner-delegation-desktop.test.mjs` 新增一项：伙伴没有自己的对话、只在往来里记 2 条笔记，重启后整理。修复前失败（活动时间没有保存；去掉这条断言后为「往来里记的笔记没有整理」），修复后通过。
  - 同步 `workbench-contracts.md`：会话时间一节的 `touchSession`、伙伴一节的 `scheduleTidies` 两处、委派一节的 `delegates` 签名与测试。
- [x] 3. 本地：Desktop 全量测试、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop`、`git diff --check`。
- [x] 4. Windows：
  - `verify-partners-windows.mjs` 在「七（四续）」后补一小段：Flower 把一件查资料的事交给「代码审查」（有专属技能、参考资料并执行过自动化的那位），它那边的请求发往快速服务，带身份、【委派】说明、专属技能与「查阅参考资料」；回复里的往来卡片「已回复」。
  - 用当前提交打候选包 `pc-candidate-1`。在私有桌面依次跑 9 个脚本：`verify-partners`、`verify-memory`、`verify-local-skills`、`verify-skills-plus`（基线 `ap-candidate-2`）、`verify-automation-plus`、`verify-workbench-automation`、`verify-subagents`、`verify-group-chat`、`verify-sidebar-home`，并看截图。
  - 失败时先查根因：产品问题按缺陷修复（超出验收范围的另行规划）；脚本或环境问题写明原因。
- [x] 5. 父任务 `verification.md`：整体验收三条逐条对应证据；`windows-verification.md` 的 `verify-partners` 段补上新增的一小段；规范如需补充，按 Update-Spec 处理。

## 验证

```bash
node --test apps/desktop/testing/partner-capabilities-journey-desktop.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

- 基线对比：三处请求的系统提示与工具定义逐字节相同。
- Windows：`pc-candidate-1` 上第 4 步的 9 个脚本全部通过。

## 回滚

- 只新增测试、验收脚本里的一小段和父任务记录；回滚即还原本任务的提交。
