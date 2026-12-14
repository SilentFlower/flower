# @flower-ai/flower-release-agent

MR 驱动的上线 agent。组员提交指向生产分支的 MR 后，agent 在 MR 描述顶部生成上线面板。作者确认、审批人批准后，agent 自动合并，在最新的生产流水线里点击已批准的上线 job，跟踪部署校验并观察线上情况，结果写回 MR，并通过钉钉群机器人通知。应用目录为 `apps/release-agent`，命令为 `flower-release-agent`。

仓库清单、审批人、成员映射、标签名和功能开关都从配置文件读取，代码里不含任何公司专属内容。

## 工作流程

1. 同一个 Pod 里跑两个容器，通过 `127.0.0.1` 通信，不共享 `/proc`：
   - 主容器 `flower-release-agent serve`：接收 GitLab MR / Note Webhook 与钉钉 Stream（卡片回调 + `@上线助手` 群消息），持有机器人写令牌；常驻单例 `@flower-ai/agent-runtime` 为每张 MR 维护跨阶段持久主协调会话，并按需派发只读子代理（`code_inspector` / `ops_inspector` / `log_analyst`，沿用主模型）；
   - 沙箱容器 `flower-release-agent sandbox`：仅开放只读 `bash` 与 `read`（无写工具），只持有只读凭据。
2. MR 打开或推新提交时，主协调 agent 读取 diff、MR 描述和相关 spec，必要时并行派发只读子代理调研，推荐要上的 job，并写出检查结果、风险和发布后动作。源分支合入过 test 分支、MR 是草稿或有冲突时直接拦截。
3. 作者可以增减 job 后勾选"确认上线"；审批人勾选"批准上线"或"驳回"。团队成员还可在 GitLab MR 评论（`/ra`、`@上线助手`）或钉钉群 `@上线助手` 中与助手对话纠偏（按角色分级：普通成员只读追问，作者/白名单可补充背景、复查但不能自行解除拦截，审批人可豁免非硬规则拦截并放行到待确认/待审批；真实合并与点 job 始终死守审批签字与代码守卫）。
4. 批准后按批准顺序串行执行（同仓合批窗口内批准的多张 MR 自动成批，job 取并集只点一次）：
   - 合并前先全量收敛 `merging` 成员并做双向依赖预检：若某单严格包含其它未合入祖先 MR，祖先在途时自动推迟退出本批、祖先已拦截/未放行时直接拦截，避免偷带未放行提交进 `prod`；仅共享底座提交或重叠路径则作为 `pre-merge` 复查提示；
   - 带批准时的 SHA 按顺序逐个合并；最终仅 1 张 MR 合并时沿用该 MR 自身持久会话，≥2 张 MR 合并时启用独立 `batch` 会话贯通 `pre-deploy`、`observe` 与批次复盘，与单 MR 人类对话严格隔离；
   - 部署前与每次点 job 前对全批成员按 job 粒度（`played` + `playedPipelines`）跨流水线对账并对照 GitLab 核验：局部写中断自动补齐落后成员，遇冲突立即暂停并通知审批人；
   - 等打包完成，在最新且包含全批合并的流水线里按顺序逐个点已批准的 job：前一个按其自身流水线 verify 通过才点下一个，任一失败就停止；
   - 等 verify job 通过，观察一段时间后上报结果。
5. 成功后给 MR 描述里链接的工单打上已上线标签。出现拦截、失败时，agent 会复盘，并可以把经验写进 spec 仓库。

进度记在 MR 面板里签名后的状态标记中。服务重启后从 MR 恢复，不会重复合并或重复点 job。

### 上线前复查

- 探测 Web 页面前，助手用 `release_ack_get` 查询目标命名空间的 `ingresses`，按请求路径、匹配类型和后端 Service 核对**生产域名**。同一服务有多个入口时，助手会参考 Ingress 类名和负载均衡地址报告情况。入口无法核实时，助手会注明证据缺口。仓库清单里的旧域名返回 503 本身不足以判定生产故障。
- 当前状态已获批准，且分析、确认和批准记录都对应当前源提交时，助手将**普通人工验收**、兼容性回归和测试覆盖不足列为已接受的风险，保留发布后复验提醒。审批记录不代表验收通过。生产必需的 DDL、配置和依赖，以及明确的强制验收规则或经核验的审批人暂停要求，仍需逐单核实。
- 合并前拦截会撤销本次批准。审批人豁免后，当前提交已有有效确认且已选 job 时回到待审批，其余情况回到待确认。两种情况都需要重新批准。

## 配置

配置文件默认路径为 `/etc/release-agent/release-agent.json`（`RELEASE_AGENT_CONFIG` 可改），修改后无需重启：

```jsonc
{
	"gitlab": { "url": "https://gitlab.example.com", "botUserId": 0 },
	"projects": [{ "path": "group/repo", "targetBranch": "prod", "testBranch": "test", "deployJobPattern": "^(fc-)?deploy-submit-" }],
	"approvers": [0],
	"members": { "<GitLab 用户 id>": { "name": "姓名", "dingtalkUserId": "钉钉 userId" } },
	"workorders": { "project": "group/workorders", "deployedLabel": "已上线" },
	"specRepo": { "project": "group/release-specs", "branch": "main" },
	"observeMinutes": 10,
	"features": { "execute": false }
}
```

`features.execute=false` 为只读试运行：面板只给分析，不出现确认和批准选项。

主容器环境变量：

| 变量 | 说明 |
| --- | --- |
| `GITLAB_BOT_TOKEN` | 机器人令牌：合并、点 job、改 MR、给工单打标、推送 spec |
| `GITLAB_WEBHOOK_SECRET` | 校验 `X-Gitlab-Token` |
| `RELEASE_STATE_KEY` | 面板状态标记的签名密钥 |
| `DINGTALK_APP_CLIENT_ID` / `DINGTALK_APP_CLIENT_SECRET` | 钉钉企业内部应用：待确认、待审批卡片和全部群通知都由它的机器人发送（配合配置里的 `dingtalkApp`） |
| `DINGTALK_ROBOT_WEBHOOK` / `DINGTALK_ROBOT_SECRET` | 可选：钉钉自定义机器人地址与加签密钥，只在没有配置企业内部应用时用来发群通知；两种至少配一种 |
| `SANDBOX_EXEC_TOKEN` | 调用沙箱服务的共享令牌（两个容器都要配） |
| `LLM_*` | 模型配置，见仓库的 [环境变量样例](../../.env.example) |

沙箱容器环境变量：`SANDBOX_EXEC_TOKEN`、`SANDBOX_WORKSPACE`（默认 `/workspace`）、`GITLAB_URL`、`GITLAB_READ_TOKEN`（只读令牌）、`ALIYUN_OPS_DIR` 以及阿里云只读凭据。

## spec

spec 存放在配置的私有仓库的 `specs/` 下，每条带一段 front matter：

```markdown
---
title: 一句话标题
stages: [analyze, pre-merge, pre-deploy, observe]
projects: [group/repo]
jobs: [deploy-submit-xxx]
paths: [some/dir/**]
keywords: [关键词]
---
触发条件、应该怎么做、原因。
```

主进程按阶段、仓库、job、改动路径和关键词挑出相关条目交给 agent。agent 只能通过 `release_update_spec` 修改 `specs/` 下的文件，由主进程校验后提交。

## 本地验证

```bash
npm run build
npm run test --workspace @flower-ai/flower-release-agent
```

## 构建镜像

从仓库根目录运行：

```bash
docker build -f apps/release-agent/Dockerfile -t flower-release-agent:local .
```

## 运行状态网页

主服务提供只读页面（不加登录，部署时只经内网域名暴露）：

- `/` 值班台：左侧当前上线分「需要处理 / 自动执行」，右侧选中单据的进度（带各环节时间）、拦截或待办说明与「追查原因」、主协调会话及各阶段/对话切片；会话回放左侧按轮与阶段/对话分节显示模型输出、思考、运行中插话与用量，右侧固定显示所选工具调用的参数和结果（打码，最多 4000 字），点击 `subagent` 调用可直接下钻查看只读子代理完整回放；会话历史有 30 天柱状图、筛选与分页；没有进行中的上线时显示最近上线结果。
- 页面源码在 `ui/`（原生 HTML / CSS / JS，打包 Noto Sans SC 子集字体），数据来自 `/api/state`，子代理详情走 `/api/sessions/<id>/subagents/<childId>`，有新事件时经 `/api/stream` 自动刷新；`/ui`、`/timeline` 为旧地址，会跳转到 `/`。（上线后如需启用双入口对话纠偏，需在 GitLab 仓库 Webhook 勾选 Comments 事件，并在钉钉企业内部应用开启机器人 Stream 消息接收。）

会话快照（含 `subagents/` 子代理快照）与上线单快照写在状态目录的 `sessions/`、`releases/` 下，保留 30 天。

## 源码入口

| 路径 | 职责 |
| --- | --- |
| `src/cli.ts` | `serve` / `sandbox` 入口 |
| `src/server.ts` | Webhook、健康检查与运行状态网页路由 |
| `src/orchestrator.ts` | 分析线、上线线、状态锁、对账与守卫 |
| `src/transition.ts` | 面板勾选的状态流转（纯函数） |
| `src/panel.ts` | 面板渲染、解析与状态签名 |
| `src/checks.ts` | 是否合入过 test、流水线判定 |
| `src/gitlab.ts` | 应用内的 GitLab 写客户端 |
| `src/agent/` | 阶段提示词、release_* 工具（`AgentTool`）、基于 `@flower-ai/agent-runtime` 的阶段会话执行器 |
| `src/session-store.ts` / `src/release-archive.ts` | 会话快照与上线单快照的文件存储（`<状态目录>/sessions`、`releases`，保留 30 天） |
| `src/activity.ts` / `src/status-page.ts` | 实时事件与脱敏、运行状态网页的路由与接口（`/`、`/assets`、`/api`） |
| `ui/` | 值班台页面源码、字体 |
| `src/sandbox/` | 沙箱服务与转发客户端 |
| `src/specs.ts` | spec 解析、发现与提交 |
| `src/notify.ts` / `src/dingtalk-app.ts` | 群通知（应用机器人优先，退回自定义机器人）、钉钉卡片与 Stream 回调 |
