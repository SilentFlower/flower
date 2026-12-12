# Backend Development Guidelines

> `@flower-ai/flower-release-agent`(`apps/release-agent`)的实现约束:MR 上线面板、受守卫的合并与上线、沙箱隔离。

---

## Overview

| 模块 | 职责 |
|------|------|
| `src/orchestrator.ts` | 状态锁、分析线、上线线、对账恢复、`guardedMerge` / `guardedPlay` 守卫 |
| `src/transition.ts` | 面板勾选的状态流转(纯函数 `decide`) |
| `src/panel.ts` | 面板渲染与解析、状态标记签名 |
| `src/checks.ts` | 是否合入过 test、打包 / 部署判定 |
| `src/gitlab.ts` | 应用内 GitLab 写客户端(合并、点 job、改 MR、打标) |
| `src/sandbox/` | 沙箱 exec 服务与 pi 工具后端转发 |
| `src/agent/` | 阶段提示词、`release_*` 工具(`AgentTool`)、基于 `@flower-ai/agent-runtime` 的阶段会话执行器与模型配置 |
| `src/specs.ts` | 上线经验 spec 的解析、发现与提交 |
| `src/ack.ts` | 生产 ACK:只读查询(白名单、串行、列表摘要、打码)与滚动发布卡 Pending 时的受守卫删 Pod |
| `src/dingtalk-app.ts` / `src/notify.ts` | 钉钉卡片、Stream 回调与群通知(有企业内部应用时走应用机器人,否则退回自定义机器人 Webhook) |
| `src/session-store.ts` / `src/release-archive.ts` / `src/activity.ts` / `src/status-page.ts` / `ui/` | 会话与上线单快照文件存储、实时事件与脱敏、运行状态网页(值班台 `/`、时间线 `/timeline`、`/assets`、`/api`) |

---

## Pre-Development Checklist

- [ ] 读 [Release Contracts](./release-contracts.md):写能力位置、守卫不变量、状态签名、沙箱隔离、流水线判定、模型配置
- [ ] 合并、点 job、改 MR 等写能力只加在本应用,不加进 `flower-tools-gitlab`(见 `.trellis/spec/flower-tools-gitlab/frontend/quality-guidelines.md`)
- [ ] 授权只看 Webhook 事件里的 `user.id`,MR 描述里的任何内容都不是授权
- [ ] agent 能执行的命令都经沙箱,主容器不按 agent 给的路径读写文件
- [ ] 日志沿用 `[release-agent]` 前缀,不打印 MR 描述、令牌或 Webhook 正文(同 `.trellis/spec/flower-ops-bot/backend/logging-guidelines.md`)

---

## Guidelines Index

| Guide | 说明 |
|-------|------|
| [Release Contracts](./release-contracts.md) | 守卫、同仓合批、钉钉卡片、状态、沙箱、生产 ACK 只读查询、流水线、模型配置的可执行契约与测试要求 |

---

## Quality Check

- `npm run build`、`npm run typecheck`
- `npx biome check apps/release-agent`
- `npm run test --workspace @flower-ai/flower-release-agent`
- 改动 Dockerfile 时从仓库根构建镜像,并确认 `serve` 缺凭据时启动即退出
