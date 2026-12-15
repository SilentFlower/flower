# Desktop 路线图第三节：中等改动

## Goal

路线图第二节和视觉升级都已随 0.1.11 发布。本节接着补齐对照盘点中第三节的「中等改动」，再加上右栏留下的 Git 拉取与推送，让 Flower 作为通用桌面 Agent 在用量可见、自动化、技能、服务商兼容和长任务能力上补齐短板。

## Background

- 路线图来源：2026-12-04 与 Cindy、QoneAgent 的对照盘点《Flower 和 Cindy、QoneAgent 比还缺什么》第三节「中等改动」。第二节已由 `12-07-desktop-roadmap-s2` 交付；第四节（Agent 操控浏览器、SSH、图像视频语音、IM 机器人、多语言、远程控制、商业化）当时的结论是不跟或缓做，本节不纳入。
- 2026-12-10 按代码核对，第三节各项都还没有开始：

| 项目 | 现状 |
| --- | --- |
| 用量与费用 | 模型单价写死为 0（`apps/desktop/workbench/model-settings.mjs:95`），费用一直是 0；界面上没有 token、费用、速度或统计页 |
| 自动化增强 | 计划只有每天、每周两种频率（`automation.mjs:38`）；没有 Cron、每 N 分钟、模板库或 Webhook 推送 |
| 技能体系升级 | 只能导入单个 Markdown 技能或 JSON 扩展（`local-extensions.mjs:196-204`）；没有目录型技能、「/」斜杠菜单、创建技能；MCP 已能从 Claude Code 等应用导入（`main.mjs:1777`），技能不能 |
| 多协议服务商 | 模型描述写死为 `openai-completions`（`model-settings.mjs:88`），只支持 OpenAI Chat Completions |
| 文件面板 | 右栏文件只读（Monaco 只读查看，`12-09-desktop-right-panel` D2）；没有新建、改名、编辑、全文搜索；一个任务只挂一个工作区目录 |
| 记忆、Goal 目标模式、计划模式与计划审阅卡、子代理可配置 | 都没有；子代理是固定角色（`worker.mjs:160`），不能嵌套 |

- 右栏留下的事项：Git 拉取、推送、分支切换（`12-09-desktop-right-panel` D3「以后单独立任务」），目前只能在终端里执行。
- 待修的漂移验收脚本：`verify-ux-tier3-windows.mjs:379`（已修，`12-10-desktop-skills-plus`）、`verify-wsl-workspace-windows.mjs:35`（已修，`12-10-desktop-git-sync`）、`verify-panel-layout-windows.mjs:196`（未复现，环境相关）（`.trellis/spec/flower-desktop/frontend/windows-verification.md` 错误矩阵）。每次回归都要在旧候选包上跑基线来排除它们。

## Decisions

- D1 范围、分组与推进方式（2026-12-10 用户确认）：
  - 第三节全部纳入，另加 Git 拉取与推送。按下表分三组，一次推进一个子任务；子任务轮到时再建，建之前先按代码核对并与用户确定该项的产品取舍。
  - 第一组边界清楚、改动小：用量与费用、Git 拉取与推送、自动化增强。
  - 第二组是通用 Agent 的核心能力：技能体系升级、多协议服务商。
  - 第三组每项都要先讨论清楚行为再动手：记忆、Goal 目标模式、计划模式、子代理可配置。
  - 修漂移脚本不涉及产品决定，穿插在任一子任务的 Windows 回归中完成。
  - Mermaid 维持路线图第二节的暂缓决定（`12-07-desktop-roadmap-s2` D1、D2）。

## Child Tasks

| 组 | 子任务 | 交付 | 状态 |
| --- | --- | --- | --- |
| 1 | [用量与费用](../12-10-desktop-usage-cost/prd.md) | 每轮 token、费用、速度；按模型和时间段的统计页 | 已交付（`0882b6b3`） |
| 1 | [Git 拉取与推送](../12-10-desktop-git-sync/prd.md) | 右栏 Git 页的拉取、推送与分支切换 | 已交付（`fbb5878d`）；顺带修好 `verify-wsl-workspace-windows.mjs:35`，`verify-panel-layout-windows.mjs:196` 未复现 |
| 1 | [自动化增强](../12-10-desktop-automation-plus/prd.md) | Cron 与每 N 分钟触发、模板库、完成后推送企业微信或飞书 Webhook | 已交付（`dfeb6817`） |
| 2 | [技能体系升级](../12-10-desktop-skills-plus/prd.md) | 目录型技能（可带脚本）、「/」斜杠菜单、创建技能、从 Claude Code 同步技能 | 已交付（`2015d51e`）；顺带修好 `verify-ux-tier3-windows.mjs:379` |
| 2 | [多协议服务商](../12-11-desktop-multi-protocol/prd.md) | Anthropic、Gemini、OpenAI Responses | 已交付（`6f21a6e3`） |
| 2 | [文件面板增强](../12-11-desktop-file-panel-plus/prd.md) | 新建、改名、编辑、全文搜索 | 已交付（`0d2ee115`）；macOS 废纸篓留待发版前人工验收 |
| 2 | [多目录工作区](../12-11-desktop-multi-root/prd.md) | 一个任务挂多个目录 | 已交付（`b7e382e0`）；附加目录挂在工作区上，macOS 留待发版前人工验收 |
| 3 | [记忆](../12-15-desktop-memory/prd.md) | 按工作区的偏好、摘要、个人资料，可查看和重置 | 已交付（`54141259`）；首版只记用户明确说「记住」的偏好，不自动归纳；会话摘要按需搜索与读取，不进每轮提示词 |
| 3 | [Goal 目标模式](../12-14-desktop-goal-mode/prd.md) | 按轮数或预算持续执行，可暂停和恢复 | 已交付（`ad149f68`）；计划卡新增「批准并持续执行」 |
| 3 | [计划模式](../12-11-desktop-plan-mode/prd.md) | 计划模式与计划审阅卡 | 已交付（`2d8c5b20`）；计划阶段只能派调研与核对子代理，执行时的进度清单留给 Goal 目标模式，macOS 留待发版前人工验收 |
| 3 | [子代理可配置](../12-15-desktop-subagent-config/prd.md) | 自定义角色、模型、并发上限 | 已交付（`216b772a`）；另含输入框「@」点名、中途汇报与工作流编排，仍不能嵌套 |

## Cross-Child Acceptance

- [x] 每个子任务完成后，Desktop 全量测试、根目录构建与类型检查、Biome 检查通过，并在 Windows 候选包上完成新验收脚本与工作台主流程回归；回归中的既有失败在改动前的候选包上复现并记录基线。
  - 证据：各子任务 `verification.md`。
    - Desktop 全量测试按交付顺序依次为 283、291、307、317、325、332、338、346、409、416、439 项，除 2 项 Windows 专用跳过外全部通过；构建、类型检查与 Biome 均通过。
    - 每个子任务都在自己的 Windows 候选包上跑了新验收脚本与回归。
  - 既有失败：`verify-model-catalog-restart-windows.mjs:124` 在改动前的 `sk-candidate-3` 上同样失败并记录基线（多协议服务商）；它与 `verify-attachments` 两个过时脚本已在 `541c8e61` 修复。
- [x] 三个漂移脚本修好后，在当时的候选包上退出码为 0，并从 `windows-verification.md` 错误矩阵中改为已修复。
  - `verify-wsl-workspace-windows.mjs:35`：已修复（`12-10-desktop-git-sync`，`gs-candidate-2` 上退出码 0）。
  - `verify-ux-tier3-windows.mjs:379`：已修复（`12-10-desktop-skills-plus`）。
  - 调整：`verify-panel-layout-windows.mjs:196` 未改脚本，在 `uc-candidate-4` 与 `gs-candidate-2` 上都通过，判为运行环境问题（显示缩放），不是断言过期；错误矩阵记为环境相关并写明核对方法，没有标为已修复。
- [x] 全部子任务完成后，本 PRD 逐项标注已交付、调整或暂缓的理由：11 个子任务均已交付，见上方「Child Tasks」状态列；文件面板、多目录工作区、计划模式的 macOS 人工验收留待发版前。

## Out of Scope

- 路线图第四节各项。
- Mermaid 渲染。
