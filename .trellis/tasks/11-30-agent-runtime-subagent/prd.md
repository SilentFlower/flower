# agent-runtime 子代理能力

## Goal

让 Flower 共享运行时 `@flower-ai/agent-runtime` 支持由模型派发子代理：模型在一次请求中派出一个或多个子会话，子会话各自用独立上下文完成任务，结果回到父会话继续处理。能力是通用的，不绑定任何业务，角色、提示词和工具由各宿主声明。首个使用方是企业 sidecar `@xhgj/agent-runtime` 的标书整单审核（v25 并行方式），Desktop 次之。

## Background

- pi 上游不内置子代理；社区包（如 `pi-subagents`）是 pi-coding-agent 扩展，要求由 pi 掌管模型、凭据和工具。Flower 的 Desktop 与企业 sidecar 走原生 `Agent`，无法加载且会绕过宿主控制。Cindy、QoneAgent、小仙均自研子代理。详见 [research/subagent-landscape.md](research/subagent-landscape.md)。
- 运行时每个会话一个 `SessionRunner`，会话内串行、会话间可并行（`packages/agent-runtime/src/index.ts:104-117`），已有排队、插话、取消、持久化与重启标记中断（`index.ts:118-127,362-387`），没有父子会话概念（`packages/agent-runtime/src/types.ts`）。
- 企业 sidecar 在另一仓库，引用 npm 发布的 `@flower-ai/agent-runtime@0.2.0`（`xhgj-ai-platform/ai-xhgj-modules/agent-runtime/package.json`）。Java 的工具回调与模型准入按 `runId` 绑定，整单模式下已读与提交账本按单位共享，同一次 HTTP 运行内的子代理可共用账本与准入（`OrdinaryReviewCallbackController.java:26,40`、`OrdinaryReviewTools.java:32`）。
- Flower 以 changeset 发布工作区包，0.2.0 发布记录见提交 `f8502636`。

## Decisions

- D1 实现路线：在运行时内自研子代理，宿主保持各自的执行方式；子会话是同一运行时内的另一个会话，模型、工具、计费仍经宿主 `authorize`。不引入第三方 pi 插件。（2026-11-30 用户确认）
- D2 第一版范围为 C：前台派发、请求内异步、后台常驻，以及插话、追加、续跑等控制一次交付。不含子代理嵌套、声明式工作流和链式编排、Git worktree 隔离。（2026-11-30 用户确认）
- D3 第一版包含带父对话快照（fork），快照有大小上限，由宿主决定是否允许。（2026-11-30 用户确认）
- D4 第一版包含按子代理选模型：未指定时与父会话使用同一模型；指定时由宿主授权决定是否允许及可选范围。（2026-11-30 用户确认）
- D5 任务结构：本任务为父任务，下设运行时与 Desktop 两个子任务；企业 sidecar 接入归企业仓库 `11-14-bid-unit-batch-review-speed` 的 v25 增量，在运行时发版后接入并以本地回放验收。（2026-11-30 用户确认）

## Child Tasks

| 子任务 | 交付 | 依赖 |
|---|---|---|
| [运行时子代理能力](../11-30-subagent-runtime/prd.md) | 运行时内实现 D2–D4 的全部能力，测试宿主覆盖各生命周期，以 changeset 发布新版本收尾 | 无 |
| [Desktop 子代理接入](../11-30-subagent-desktop/prd.md) | worker 为子会话授权并声明角色；界面展示子代理，支持停止、插话、续跑与后台结果回送 | 运行时子任务的宿主接口定稿；Desktop 经工作区链接引用运行时，可在发版前联调 |

## Cross-Child Acceptance

- [ ] 运行时新版本已发布到 npm，企业 sidecar 可按精确版本安装；未启用子代理的宿主（code-reviewer、未接入的旧版 sidecar 调用方式）行为不变。
- [ ] Desktop 在真实工作台中完成一次后台派发：父会话结束后子代理继续运行，用户可查看、插话或停止，结果在下次交流时回到父会话。
- [ ] Desktop 与运行时的测试、类型检查和 Biome 检查全部通过。

## Out of Scope

- 企业 sidecar 与 Java 侧改动（归企业仓库 v25 任务）。
- 子代理再派子代理；声明式工作流、链式编排、Git worktree 隔离。
- 第三方 pi 插件加载（如需评估，另开任务）。
