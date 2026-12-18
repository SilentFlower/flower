<!-- TRELLIS:START -->
# Flower Trellis 项目协作说明

本项目使用 **Flower Trellis 1.0**（`ftl`）。核心协作资产位于 `.trellis/`：

- `.trellis/workflow.md` — 三尺度按需工作流与动前 3~5 行意图对齐轻护栏
- `.trellis/spec/` — 按分层维护的活规范与专项 SOP（可运行 `ftl spec find "<关键词>"` 路由查找、`ftl spec lint` 检测死路径、断链与体积膨胀）
- `.trellis/tasks/` — 跨天或整版本任务目录（按需通过 `ftl task` 管理）
- `.trellis/agents/red-team.md` — 物理只读技术红队角色卡（`ftl red-team`）
- **内置 Plan Mode 禁令**：严禁主动调用宿主自带的内置 Plan Mode（`EnterPlanMode` / `ExitPlanMode`）替代本框架工作流（仅用户显式要求时例外）；普通改动在对话做 3~5 行意图预告，复杂/高风险技术方案与实现计划走 `ftl-design`，有原始需求文档/整版本拆包走 `ftl-prd`。

14 个核心 `ftl-*` Skill 按需懒加载，位于 `.claude/skills/` 与 `.agents/skills/`。
本区块由 Flower Trellis 托管维护；区块之外的项目自定义指令在 `ftl update` 升级时将完整保留。
<!-- TRELLIS:END -->
