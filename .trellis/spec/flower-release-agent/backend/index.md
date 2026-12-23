# Backend Development Guidelines

> `@flower-ai/flower-release-agent`(`apps/release-agent`)的实现约束:MR 上线面板、受守卫的合并与上线、沙箱隔离。

---

## Overview

| 模块 | 职责 |
|------|------|
| `src/orchestrator.ts` | 状态锁、按仓分析线、按 MR 对话纠偏线、上线线、对账恢复、`guardedMerge` / `guardedPlay` / `guardedClearBlock` 守卫与双入口人类对话 |
| `src/transition.ts` | 面板勾选的状态流转(纯函数 `decide`) |
| `src/panel.ts` | 面板渲染与解析、状态标记签名(`PanelState.sessionId` 绑定主协调持久会话) |
| `src/checks.ts` | 是否合入过 test、打包 / 部署判定 |
| `src/gitlab.ts` | 应用内 GitLab 写客户端(合并、点 job、改 MR、发评论、打标) |
| `src/sandbox/` | 沙箱 exec 服务与 pi 工具后端转发(主/子会话均仅开放只读 `bash` / `read`) |
| `src/agent/` | 主协调与 3 类只读子代理提示词、`release_*` 工具(`AgentTool`)、基于 `@flower-ai/agent-runtime` 的常驻单例运行时(`steer` / 子代理 / `compaction` / 优雅停机)与模型配置 |
| `src/specs.ts` | 上线经验 spec 的解析、发现与提交 |
| `src/ack.ts` | 生产 ACK:只读查询(白名单、串行、列表摘要、打码)与滚动发布卡 Pending 时的受守卫删 Pod |
| `src/dingtalk-app.ts` / `src/notify.ts` | 钉钉卡片、同连接 Stream 卡片回调 + 机器人群消息(`/v1.0/im/bot/messages/get`)与群通知 |
| `src/session-store.ts` / `src/release-archive.ts` / `src/activity.ts` / `src/status-page.ts` / `ui/` | 主/子会话与上线单快照文件存储、实时事件与脱敏、运行状态网页(值班台 `/`、`/assets`、`/api` 与子代理下钻) |

---

## Pre-Development Checklist

- [ ] 按改动域先读下方对应契约文档（合并守卫/合批、依赖与流水线、面板/钉钉、沙箱/ACK、运行时/值班台、协调会话/失败恢复、模型配置）
- [ ] 合并、点 job、改 MR 等写能力只加在本应用,不加进 `flower-tools-gitlab`(见 `.trellis/spec/flower-tools-gitlab/frontend/quality-guidelines.md`)
- [ ] 授权只看 Webhook 事件里的 `user.id`,MR 描述里的任何内容都不是授权
- [ ] agent 能执行的命令都经沙箱,主容器不按 agent 给的路径读写文件
- [ ] 日志沿用 `[release-agent]` 前缀,不打印 MR 描述、令牌或 Webhook 正文(同 `.trellis/spec/flower-ops-bot/backend/logging-guidelines.md`)

---

## Guidelines Index

| Guide | 说明 |
|-------|------|
| [Merge & Batch](./merge-and-batch.md) | 受守卫合并与逐个点 job、同仓合批、仅合并不部署（`mergeOnly`） |
| [Pipeline & Scheduling](./pipeline-and-scheduling.md) | 跨仓依赖编排与依赖链视图、prod 流水线判定、等待条件与定时推迟、滚动发布就绪守卫与卡 Pending 自动处理 |
| [Spec Lifecycle](./spec-lifecycle.md) | 上线经验 Spec 多信号按需发现、确定性体检、写前门禁、同版本乐观锁与审批人无损归档 |
| [Panel & DingTalk](./panel-and-dingtalk.md) | 面板状态签名与事件操作者鉴权、钉钉卡片与 Stream 回调 |
| [Sandbox & ACK](./sandbox-and-ack.md) | 沙箱凭据隔离、生产 ACK 只读查询（主容器 Workbench） |
| [Runtime & Status Page](./runtime-and-status-page.md) | 阶段会话运行时与运行状态网页、运行状态网页 G（值班台） |
| [Coordinator & Recovery](./coordinator-and-recovery.md) | 主协调持久会话、只读子代理与双入口分级对话纠偏；失败单可见性、打包瞬态自愈与受鉴权重试/人工收口 |
| [Model Config](./model-config.md) | 模型配置与启动期校验 |

---

## Quality Check

- `npm run build`、`npm run typecheck`
- `npx biome check apps/release-agent`
- `npm run test --workspace @flower-ai/flower-release-agent -- --no-file-parallelism`，带 `NODE_OPTIONS=--max-old-space-size=1024`，开跑前按 [测试内存护栏](../../guides/test-memory-safety.md) 看可用内存
- 改动 Dockerfile 时从仓库根构建镜像,并确认 `serve` 缺凭据时启动即退出
