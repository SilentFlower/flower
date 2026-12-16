# Brief — release-agent 跨仓依赖编排与依赖链视图

## Goal

- 在保持各仓库独立流水线、同仓合批与故障隔离的前提下，为上线助手增加显式的跨仓前置依赖编排（合并前守卫、事件驱动唤醒、上游异常联动与防环校验）和全链路可视化（分析期声明与面板取消勾选、对话增删改、钉钉联动提示、值班台依赖链视图）。

## Scope

- **面板状态与流转（`panel.ts`、`transition.ts`）**：`PanelState` 新增可选 `dependsOn`、`waitDeps` 与 `resumed.waivedDeps`；面板渲染「前置依赖」勾选区，支持批准前取消勾选移除。
- **Agent 工具与提示词（`tools.ts`、`prompts.ts`、`session.ts`、`activity.ts`）**：`release_report_analysis` 支持上报 `dependsOn`；新增受守卫工具 `release_wait_mr` 与 `release_set_deps`；`analyze` 与 `pre-merge` 注入其它受管仓库活跃 `prod` MR（含同工单标注）。
- **编排器核心（`orchestrator.ts`）**：受管仓库校验与 DFS 防环、`runBatch` 合并前跨仓依赖守卫、`persist()`/`closed` 事件驱动秒级唤醒、`resumeDue()` 零模型核验与上游异常去重告警、`manualResume` 依赖豁免与重启 `reconcile()` 恢复。
- **通知、接口与值班台 UI（`notify.ts`、`status-page.ts`、`ui/assets/*`）**：钉钉确认/审批卡片与群通知透出前置依赖；`/api/state` 与 `ReleaseOverview` 输出 `dependsOn`、`waitDeps`、`workorders`；值班台保留原左侧分组，新增任务卡片依赖标签与详情页「关联发布链」卡片（含跨仓同工单关联跳转）。
- **测试与契约**：补齐 `panel`、`transition`、`orchestrator`、`status-page` 单测并同步 `release-contracts.md`。

## Non-Goals

- 不将不同仓库的 MR 合并为同一个强绑定 `BatchInfo`（避免共享流水线与故障相互传染）。
- 不引入外部数据库，权威状态继续只保存在 MR 面板 HMAC 签名中。
- 不支持依赖未接入 `config.projects` 的外部仓库 MR（仍沿用 `release_wait_until` 命令轮询）。

## Technical Overview

- `analyze` / `pre-merge` 注入其它受管仓活跃 `prod` MR 列表与同工单标注；上游已提 MR 时在分析期写入 `dependsOn`，未提时先记 `warn`、待 `pre-merge` 补挂 `release_wait_mr` 或由人 `@上线助手` 调 `release_set_deps` 补绑。
- 下游获批进入 `runBatch` 时，先经合并前代码守卫校验未被 `resumed.waivedDeps` 豁免的 `dependsOn`；未满足则置为合并前 `deferred`（退出本批、不占 `inflightList`、不阻塞同仓其它单）。
- 任意受管 MR 在 `persist()` 切入 `observing`/`done`/`failed`/`blocked`/`rejected` 或收到 `closed` 事件时，非阻塞触发 `wakeDependents()` 立即唤醒下游队列；`resumeDue()` 零模型复核并决定放行或去重告警。

## Context & Decisions

- **【关键决定】上游默认放行节点为 `deployed`（部署校验全过进入 `observing`/`done` 即唤醒下游），仅高风险单显式指定 `done`**：兼顾生产镜像已就绪与避免每次跨仓多等 10 分钟观察期。
- **【关键决定】上游进入 `failed`/`blocked`/`rejected` 或关闭时，下游保持 `deferred` 暂停（保留审批、不标 `failed`）并立即去重 `@审批人` 与提单人**：上游临时修复重跑后下游自动继续，审批人也可随时通过 `release_resume` 豁免放行或 `release_fail` 终止。
- **【关键决定】面板支持批准前取消勾选移除误判依赖（`pending_approval` 下移除退回 `pending_confirm`），新增/修改/清空统一经评论或钉钉 `@上线助手` 调 `release_set_deps` 完成**：兼顾面板纠偏便捷性与受管仓库/存在性/防环强校验；手写伪造 `ra:dep:` 行一律忽略。
- **【关键决定】值班台保留左侧「需要处理 / 自动执行」分组，通过任务卡片紧凑依赖标签 + 详情页「关联发布链」卡片串联上下游及跨仓同工单 MR**：既保住值班台快速定位待人工介入任务的效率，又清晰呈现跨仓先后链路。
- **【重要限制】所有新增字段向后兼容旧签名状态；跨仓依赖仅覆盖 `config.projects` 内的受管仓库，未接入仓库仍需使用 `release_wait_until`。**

## Risks

- **【交付风险】`orchestrator.ts` 中合并前代码守卫、事件唤醒与 `manualResume` 豁免三者交互紧密**：需在单测中严格覆盖审批人豁免后不重复推迟、上游异常通知去重不刷屏、以及冷启动 `reconcile()` 先预热多仓状态再唤醒的边界条件。

## Acceptance

- `PanelState` 往返签名兼容旧状态；面板可取消勾选移除且伪造标记无效；`release_set_deps` / `release_wait_mr` 校验权限、受管仓库、目标存在性与环依赖。
- 带未满足前置依赖的 MR 在合并前被代码守卫挂起为 `deferred` 且不阻塞同仓其它无依赖 MR；上游进入 `observing`/`done` 时下游秒级唤醒并继续合并上线；上游异常时下游保审批暂停并去重 @人告警，修复后自动唤醒；审批人 `release_resume` 豁免不循环挂起。
- 钉钉卡片/通知与值班台正确展示前置依赖、任务卡片依赖标签、详情页可点击跳转的「关联发布链」卡片与新工具摘要。
- `apps/release-agent` 构建、`tsc --noEmit`、`biome check` 与全部 `vitest` 用例全绿，并同步更新 `release-contracts.md`。

## Next Step

- 激活任务（`task.py start 12-16-release-agent-cross-repo-deps`），按 `implement.md` 从 `panel.ts` 与 `transition.ts` 开始分阶段实现并验证。
