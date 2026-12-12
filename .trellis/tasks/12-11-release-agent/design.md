# 上线助手 agent 技术设计

## 1. 总体结构

```
GitLab（3 个业务仓 Webhook：MR 事件）        钉钉群机器人 Webhook（预备组）
        │                                            ▲
        ▼                                            │
┌──────────────── k3s Pod（单副本，Recreate）───────────────────────┐
│ 主容器 agent：flower-release-agent serve                          │
│  · HTTP：POST /hooks/gitlab、GET /healthz                          │
│  · 交互队列（串行）：面板勾选鉴权、分析                            │
│  · 上线队列（每仓库一条，按批串行）：合批 → 合并 → 点 job → 观察 │
│  · 对账器：定时扫描 prod MR 和进行中的上线                        │
│  · pi 会话：分阶段运行，挂载受守卫的 release_* 工具               │
│  · 持有写凭据：机器人 Maintainer 令牌、机器人加签密钥、模型密钥   │
│        │  bash/read/write/edit 全部转发 ↓（localhost + 共享令牌）   │
│ 沙箱容器 sandbox：flower-release-agent sandbox                    │
│  · 执行 agent 的命令；git / glab / python3 / aliyun-ops 脚本       │
│  · 只有只读凭据：GitLab Reporter 令牌、阿里云只读 AK              │
│  · /workspace（PVC）：业务仓 clone                                 │
└──────────────────────────────────────────────────────────────────┘
私有仓库（公司 GitLab）：config/、specs/、deploy/k8s/、sandbox 镜像扩展、主容器镜像扩展（aliyun-ops + Workbench，见 6.3）
```

- **代码位置**：`apps/release-agent`，包名 `@flower-ai/flower-release-agent`，bin 为 `flower-release-agent`，带 `serve` 和 `sandbox` 两个子命令。
  - 标记为 `private: true`，一期不发布 npm，以镜像形式部署。
  - 开源代码里不出现公司仓库、成员、地址，这些都来自配置（PRD R15）。
- **依赖复用**：
  - `@earendil-works/pi-coding-agent` 的会话 SDK，用法照 `apps/code-reviewer/src/review-execution.ts:139` 的 `createAgentSessionRuntime`；
  - `@flower-ai/flower-providers` 注册模型；
  - `@flower-ai/flower-tools-gitlab` 只用它导出的类型和只读能力，按规范不加写工具；
  - 写 GitLab 的 client 放在本应用 `src/gitlab/` 内。
- **HTTP 服务**：只用 Node 内置 `http`，路由手写，与 `apps/ops-bot/src/server.ts` 风格一致。

## 2. 为什么是"确定性外壳 + 分阶段 agent"

| 环节 | 谁来做 | 理由 |
| --- | --- | --- |
| 面板勾选是谁做的、能不能受理 | 主进程代码 | 授权必须来自 Webhook 事件里的真实操作者，不能交给模型判断 |
| 是否合入过 test、是否可合并 | 主进程代码（在沙箱里跑 git） | 规则确定，结果要稳定 |
| 推荐 job、风险、发布后动作、按 spec 推迟 | agent | 需要读 diff、「发布范围」和 spec 来判断 |
| 合并、点 job | agent 调用受守卫的工具 | agent 决定时机，工具只校验不变量 |
| 等打包、等 deploy-verify | 主进程轮询 | 一等就是几分钟，不必让模型空转 |
| 线上观察、失败诊断、复盘写 spec | agent | 需要组合 aliyun-ops 查询和日志 |

agent 每个阶段都是一次短会话：阶段的输入由主进程从 MR 状态拼出来，输出通过工具写回。进度都记在 MR 上，服务重启后从 MR 恢复，不依赖会话本身。

## 3. 安全边界

1. **凭据隔离**：写凭据只放在主容器的环境变量里。agent 的 bash、read、write、edit 都通过 pi 的 `operations` 接口（`BashOperations` / `ReadOperations` 等）转发到沙箱容器执行。同一 Pod 的两个容器不共享 `/proc`，所以 agent 读不到主容器的环境变量。
2. **守卫写在工具里**：
   - `release_merge`：状态必须是"已批准"，且有审批人的真实批准事件；用批准时记下的 SHA 调合并接口（`PUT /merge_requests/:iid/merge?sha=`）。HEAD 变化时 GitLab 会拒绝合并，工具把 MR 退回待确认。
   - `release_play_jobs`：只接受已批准列表里的 job 名，按列表顺序逐个点击：每次只点下一个，上一个 job 的 verify 通过前不点下一个，任一失败就停止（AC7）。只在该仓库最新一条 prod 流水线里点，而且这条流水线必须包含本次的合并提交；只点状态为 `manual` 的 job，点过的逐个记账，不会重复点。agent 只触发第一个，后续由主进程在前一个 verify 通过后用同一个守卫点击。
3. **配置 agent 改不了**：审批人、仓库清单、功能开关放在 ConfigMap 里，只挂载到主容器，修改后主进程自动重读（R13）。spec 只能通过 `release_update_spec` 由主进程写入私有仓库，路径限定在 `specs/` 下。
4. **沙箱凭据的权限**：沙箱里的 GitLab 令牌是 Reporter 角色，不能合并、不能改 MR 描述。阿里云按本人决定使用带变更权限的 AK（PRD R13 已记录风险接受），用 `ALIYUN_ACK_WRITE_NAMESPACES=release-agent-no-write` 让 aliyun-ops 自带的写命令一律被拒绝；直接调用云 API 的路径只能靠提示词约束。拿到只读 RAM AK 后替换 Secret 即可，无需改代码。

## 4. MR 面板与状态

### 4.1 面板格式

参照 workorders 的正文面板，放在 MR 描述最前面，作者原有内容放在面板下面并保持不变：

```markdown
<!-- release-agent:panel:start:v1 -->
> **上线状态：🟠 待审批** · 提单人：组员甲
> ✅ 12-11 10:02 · 作者已确认，等待审批

**发布的 job**（批准前作者或白名单成员可增减）
- [x] deploy-submit-knowledge：改动集中在 knowledge 模块，「发布范围」写明
- [ ] deploy-submit-web

**上线前检查**
- ✅ 未合入 test 分支
- ✅ 可合并
- ⚠️ 改动了 application-prod.yml，确认配置已就绪

**发布后动作**：服务发布后单独发起服务合同补缺批次

- [x] ✅ 确认上线（MR 作者）
- [ ] 🟢 批准上线（审批人）
- [ ] ⛔ 驳回（审批人，理由写在评论里）
- [ ] 🔁 重新检查（审批人，按当前提交重新分析；只在已拦截、已驳回时出现）
<!-- release-agent:state:v1:<base64 JSON> -->
<!-- release-agent:panel:end:v1 -->
```

### 4.2 状态标记（base64 JSON，schema v1）

```ts
interface PanelState {
	v: 1;
	status: "pending_confirm" | "pending_approval" | "queued" | "merging" | "deploying" | "observing"
		| "done" | "failed" | "blocked" | "rejected" | "deferred";
	analyzedSha: string;             // 分析时的 HEAD
	jobs: { all: string[]; selected: string[] };
	confirmed?: { userId: number; at: string; sha: string };
	approved?: { userId: number; at: string; sha: string; eventUuid: string };
	mergeCommitSha?: string;
	batch?: { id: string; members: number[]; jobs?: string[] }; // 合批信息,见 5.7
	pipelineId?: number;             // 实际点 job 的那条父流水线
	played?: Record<string, number>; // job 名 → job id
	notified?: string[];             // 已发送的通知键
	result?: string;                 // 最近一次操作结果行
	sequence: number;
}
```

标记写在正文里，所以只作为进度记录，**不作为授权依据**。授权只看 Webhook 事件的 `user.id`，以及事件前后两份描述的勾选差异（`changes.description.previous/current`）。

标记格式为 `<base64 JSON>.<HMAC-SHA256>`，签名密钥 `RELEASE_STATE_KEY` 只在主容器。组员可以编辑 MR 描述，如果有人改了标记，比如伪造 `approved`，签名校验会失败，这份状态按"无状态"处理：处理事件时回退到改动前那一版的有效标记；重启恢复时重新分析。这样服务重启后，也不会把伪造的批准放进上线队列。

### 4.3 状态流转

```
MR 打开/更新 → 分析 → pending_confirm ──作者或白名单成员确认──▶ pending_approval ──审批人批准──▶ queued
                          └──────────── 审批人直接批准(同时记确认和批准)────────────▶ queued
       ▲             │ 硬检查不过 → blocked（修复后推新提交会重新分析）
       │             │
  推新提交 / 作者在确认后改 job 勾选：回到 pending_confirm（已批准、尚未合并的也一样）
queued ──合批窗口到期──▶ 本批逐个 merging ──▶ 全部合并后整批 deploying → observing → done
任一步失败 → failed（不自动回滚）　 agent 按 spec 推迟 → deferred（到点重新入队）
审批人驳回 → rejected
blocked / rejected ──审批人勾「重新检查」──▶ 按当前提交重新分析 → pending_confirm 或 blocked（R23）
```

- 非授权勾选：不改状态，按当前状态重绘面板（复位），结果行写明原因。
- 机器人自己的编辑事件直接丢弃（`user.id == botUserId`）。重复投递按 `X-Gitlab-Event-UUID` 去重。
- 服务停机期间的勾选不会补发事件，需要重新勾一次。这和 workorders 的做法一致。

### 4.4 标签

每种状态一个标签，名称可配置，默认值：`🟡 上线-待确认`、`🟠 上线-待审批`、`🔵 上线-进行中`、`✅ 上线-已完成`、`❌ 上线-失败`、`⛔ 上线-已拦截`、`⚪ 上线-已驳回`。主进程启动时，在配置的仓库里补齐缺少的标签（机器人有 Maintainer 权限）。每次状态变化只保留一个上线标签。

## 5. 关键规则

### 5.1 是否合入过 test（硬检查，R7）

在沙箱 clone 里执行：

```
C = git rev-list origin/<prod>..<源分支 HEAD>
T = git rev-list --first-parent origin/<test> ^origin/<prod>
```

如果 C 和 T 有交集，就判定为合入过 test，面板列出这些提交。

**为什么可靠**：三个仓库的 `merge_method` 都是 `merge`，合入 test 都会产生合并提交。test 第一父链上的提交都是在 test 分支上产生的；功能分支一旦 `git merge test`，或者从 test 拉出来，就一定会包含其中的提交。反过来，功能分支自己的提交合入 test 后只在第二父链上，不会误判。

### 5.2 选哪条流水线（R9）

- 只点该仓库最新一条 prod 流水线（`ref=prod`、按 id 倒序取第一条）。点之前用 `git merge-base --is-ancestor <mergeCommitSha> <pipeline.sha>` 确认它包含本批最后一个合并提交（prod 只会前进，包含最后一个就包含全批）。
- 等待期间如果 prod 上有了更新的流水线，就切到新的那条。
- 子流水线通过 `GET /pipelines/:id/bridges` 拿到 `downstream_pipeline`，再在 `deploy-submit` 阶段找 job。
- job 列表规则可配置，默认是 `^(fc-)?deploy-submit-`。这样新 MR 的可选 job 不用手工维护，直接取最近一条 prod 子流水线的 job 名。

### 5.3 等待与超时

每个仓库一条上线队列，同一仓库同一时间只有一批在跑，不同仓库互不等待。主进程每 30 秒轮询一次。

| 阶段 | 完成条件 | 默认超时 |
| --- | --- | --- |
| 打包 | 当前要点的 `deploy-submit-*` 进入 `manual`；合并后父流水线先跑 plan，子流水线还没生成时按等待处理 | 30 分钟 |
| 部署 | 最近点的 job 对应的 verify job 成功后，才点下一个。verify job 名就是把 submit job 名里的 `deploy-submit-` 换成 `deploy-verify-`，FC 也适用（已核实 `fc-deploy-submit-fc-dataplane` → `fc-deploy-verify-fc-dataplane`） | 每个 job 20 分钟 |

超时或失败都转 `failed`。agent 会读 job 日志生成诊断。

### 5.4 观察（R10）

`deploy-verify` 通过后进入观察期，默认 10 分钟，可配置。agent 在沙箱里用 aliyun-ops 检查：

- 相关 Deployment 的 Pod 有没有重启、是否全部 Ready；
- SLS 错误日志和上线前同样时长的窗口相比有没有明显上升。

组件和 ACK 集群/命名空间/Deployment/SLS logstore 的对应关系，由 spec 提供。

### 5.5 工单打标（R11）

上线成功后，主进程用正则从 MR 描述里找 workorders 项目的工单链接（`/-/work_items/<iid>` 或 `/-/issues/<iid>`），给这些工单加上配置的标签（默认 `₆🚀 已上线`）。重复添加是幂等的；机器人在 workorders 项目上需要 Reporter 权限。

### 5.6 通知（R5、R11）

通过钉钉自定义机器人 Webhook 加签名发到预备组，用 `at.atUserIds` 精确 @。**R22 起改为 release-agent 应用机器人发送**：`POST /v1.0/robot/groupMessages/send`，`msgKey=sampleMarkdown`，`msgParam={title,text}`，`robotCode` 与 `openConversationId` 复用 `config.dingtalkApp`，accessToken 与卡片共用缓存；该接口不支持 @，所以按本人决定分流：`deferred` / `blocked` / `rejected` / `failed`（消息标 `actionable`）改用机器人发送互动卡片普通版接口 `POST /v1.0/im/v1.0/robot/interactiveCards/send` 发钉钉内置的 `StandardCard`（`cardData` 为 JSON 字符串：标题 + 一个 markdown 元素，只展示、无按钮；`sendOptions.atUserListJson` 真正 @，最多 30 人），不用导入模板；其余键发文字；卡片发送失败时退回文字。`Notifier` 接口不变，只换实现；未配置应用时仍可退回 webhook。GitLab 用户和钉钉 userId 的映射来自配置，结构与 workorders `config/sync.json` 的 `users` 相同。

| 通知键 | 时机 | @ 谁 |
| --- | --- | --- |
| `approval` | 作者确认后（确认人本身是审批人时不发） | 审批人 |
| `rejected` | 审批人驳回后 | 提单人 |
| `done` | 上线成功 | 提单人 + 审批人，附发布后动作 |
| `failed` | 失败或超时 | 审批人，附诊断 |
| `blocked` | 硬检查不过 | 提单人 |
| `spec` | spec 有变更 | 审批人，附变更摘要和提交链接 |

发送后把通知键写进 `notified`。机器人 Webhook 本身不去重，所以如果刚发完就崩溃，最坏情况是重复一条消息，这个可以接受。合批时 `done` / `failed` 每批只发一条汇总，@全批提单人和审批人，通知键写进每个成员的 `notified`。

### 5.7 合批（R14）

- **队列**：上线队列按仓库拆开，每个仓库一条串行队列；交互队列和分析队列保持全局一条。
- **成批**：批准后状态为 `queued`。仓库队列在「该仓库 queued 成员里最晚的 `approved.at` + `batchWindowMinutes`」到点后成批；没到点就在本仓库的上线线里等剩余时间，再重新判断（等待期间不影响其它仓库）。成批时按 `approved.at` 排序，给每个成员写入相同的 `batch.id`（首个成员 iid + 成批时间）和 `batch.members`。
- **逐个合并**：按成员顺序对每个仍为 `queued` 的成员执行原单 MR 流程：硬检查 → pre-merge 阶段 → `guardedMerge`。合并成功的成员进入 `deploying` 并记下自己的 `mergeCommitSha`，等其它成员。拦截、HEAD 变化退回待确认、推迟的成员清掉 `batch`，从其余成员的 `batch.members` 中移除。全部成员都退出时本批结束。
- **job 顺序**：全部合并后，把各成员 `jobs.selected` 合成 `batch.jobs`，写到每个成员。合成规则：按成员批准顺序，把每个成员列表里相邻两项当作先后约束；与已有约束冲突（成环）的约束丢弃，即先批准的优先；没有约束的按首次出现的顺序。例：`[chat, web]` + `[web]` → `[chat, web]`；`[admin, gateway, web]` + `[chat, web]` → `[admin, gateway, chat, web]`。
- **点 job 与观察**：以批为单位运行现有的 `stepDeploy` / `stepObserve`。流水线要包含最后一个成员的合并提交；`pipelineId`、`played`、`observeSince`、`deferUntil` 每次更新都写到全部成员，所以任一成员都能用于恢复。pre-deploy 和 observe 会话的上下文包含全批 MR 的分析、改动路径、风险和发布后动作。
- **结束**：成功时每个成员 `done`，面板列出同批 MR，各自的工单分别打标；失败时每个成员 `failed`，诊断相同，retro 只跑一次（上下文含全批）。
- **面板**：有 `batch` 时在状态行下加一行「同批上线：!a、!b · 发布顺序：x → y」。
- **重启恢复**：对账按仓库收集进行中的成员。有成员处于 `merging` / `deploying` / `observing`，或带 `mergeCommitSha` 的 `deferred`，就按它的 `batch.id` 恢复整批：同批里仍是 `queued` 的继续合并，已合并的不重复合并，已点的 job 不重复点。没有进行中的批时，`queued` 成员按窗口重新成批。
- **配置**：`batchWindowMinutes`（默认 3，`0` 表示不等待），随配置热加载。

### 5.8 钉钉卡片（R19、R20）

- **发送**：主进程用企业内部应用的 Client ID / Secret 换取 accessToken（缓存到过期前一分钟），调用 `POST /v1.0/card/instances/createAndDeliver`：`openSpaceId = dtv1.card//IM_GROUP.<群 openConversationId>`、`callbackType = STREAM`、`imGroupOpenDeliverModel = { robotCode, atUserIds }`、`cardData.cardParamMap` 全部是字符串。模板用钉钉官方「审批模板」导入到本应用：变量 `title`、`type`、`amount`、`reason`、`createTime`、`status`、`lastMessage`，按钮回传参数 `action = agree | reject`，`status` 置为 `agree` / `reject` 后卡片显示已同意 / 已拒绝。
- **卡片与 MR 的对应**：`outTrackId = ra-<仓库路径 sha1 前 8 位>-<iid>-<confirm|approval>-<发卡时的 sequence>`，回调时据此找回仓库和 MR（配置里仓库顺序变化也不影响）。发卡后状态里记 `card = { outTrackId, kind }`；点击的卡片不是状态里当前这张，就按失效处理。
- **双向同步**：写回面板前，状态离开卡片对应的阶段（`pending_confirm` / `pending_approval`），或重新分析换了 `analyzedSha`，就把卡片更新为最终状态（已确认、已批准、已驳回、已作废）并清空 `card`。所以无论在卡片还是在 GitLab 面板操作，群里的卡片都会同步。
- **回调**：Stream 连接 `POST /v1.0/gateway/connections/open` 订阅 `CALLBACK /v1.0/card/instances/callback`，按返回的 endpoint + ticket 建 WebSocket；`SYSTEM ping` 原样回、`disconnect` 后重连；`CALLBACK` 解析 `data.userId`、`data.outTrackId` 和 `content.cardPrivateData.params.action`，60 秒内回执。
- **鉴权复用面板规则**：钉钉 userId 按 `config.members` 反查 GitLab 用户 id，查不到直接拒绝；然后在当前 MR 描述里把对应勾选框打勾，生成与 Webhook 相同的事件交给 `decide`，所以确认 / 批准 / 驳回的权限、HEAD 校验、通知和入队与勾面板完全一致。被拒绝时不更新卡片，在群里 @点击人说明原因。
- **@提单人**：`pending_confirm` 首次写入（分析完成）时通知键 `confirm`；推迟时通知键 `deferred`。配置了应用时待确认、待审批用卡片，其余消息仍走群机器人 Webhook。
- **配置**：`config.dingtalkApp = { robotCode, cardTemplateId, openConversationId }`；凭据 `DINGTALK_APP_CLIENT_ID`、`DINGTALK_APP_CLIENT_SECRET` 只在主容器。同一个 Client ID 只能有一个 Stream 连接，与单副本 + Recreate 一致。

## 6. agent 阶段与工具

| 阶段 | 触发 | 可用的 release_* 工具 | 产出 |
| --- | --- | --- | --- |
| analyze | MR 打开或推新提交 | `release_report_analysis` | 推荐 job 及依据、检查项、风险、发布后动作 |
| pre-merge | 批内轮到该 MR | `release_merge`、`release_defer`、`release_block` | 合并，或推迟/拦截（只影响该 MR，它退出本批） |
| pre-deploy | 本批全部合并且第一个 job 打包完成 | `release_play_jobs`、`release_defer`、`release_fail` | 点第一个 job（推迟或终止作用于整批） |
| observe | 本批 deploy-verify 全部通过 | `release_report_result` | 成功，或失败加诊断（整批） |
| retro | 出现驳回、失败、拦截、作者事后补充 | `release_update_spec` | spec 变更，并通知审批人 |

滚动发布卡 Pending 的自动处理（PRD R18、AC17，A15）不经过模型，由主进程在 `waitForDeploy` 轮询时执行：

- **登记**：配置 `rolloutRecovery: [{ project, job, namespace, deployment, pendingMinutes }]`，目前只登记 `xhgj-ai-platform` 的 `deploy-submit-workflow` → `xhgj-ai/ai-xhgj-workflow`，`pendingMinutes=2`。只有正在等校验的 job 命中登记项才处理。
- **读取**：每次轮询经 `ack.ts` 的 `rolloutSnapshot` 读 Deployment 副本数和该命名空间的 Pod 摘要（与 `release_ack_get` 同一通道、同一串行队列），只看属主是 `ReplicaSet/<deployment>-<hash>` 的 Pod（hash 不含连字符，`ai-xhgj-workflow-v3` 的 Pod 不算）。镜像 tag 含实际点 job 的流水线提交前 8 位的是新 Pod（流水线找不到时退回本批最后一个合并提交），否则是旧 Pod。
- **判定**（纯函数 `planRolloutRecovery`）：新 Pod 处于 Pending 且已超过 `pendingMinutes`（按 Pod 创建时间），旧 Pod 中有 Running 的；上一次删除时 Pending 的新 Pod 已经 Running（或还没删过）；本次发布累计删除数小于副本数减一（单副本从不删）；没有正在删除的旧 Pod。全部满足才删，每次只删创建最早的旧 Pod。
- **删除**：aliyun-ops `ack.py` 新增 `delete-pod` 子命令（只走 Workbench），经 Workbench 执行 `kubectl delete pod --wait=false`。脚本里再校验一遍：必须配置 `ALIYUN_ACK_WRITE_NAMESPACES` 且命名空间在内（主容器设为 `xhgj-ai`，沙箱仍是不存在的命名空间；其它写命令白名单为空时不限，删 Pod 不行）、Pod 沿 ReplicaSet 的 ownerReferences 属于该 Deployment、Pod 是旧版本、同一 Deployment 有超过给定分钟数的 Pending 新 Pod。任一不满足就拒绝。agent 没有任何删除入口，沙箱也没有 Workbench。
- **记录**：先把删除写进面板状态 `rollout = { deployment, deleted: [{ pod, pending, at }] }` 再删——进程在两步之间中断时宁可少删，不会因漏记多删；重启后据此续判。面板常驻一行「🔁 时间 新 Pod … 一直 Pending，已自动删除旧 Pod …」（结果行很快会被后续进度覆盖），群里通知审批人。读取失败只记日志（避免每次轮询改一次 MR 描述），删除失败写结果行且不再重试；两者都不中断部署校验，由原有超时兜底。

等待与定时（PRD R17，A14）：pre-merge 与 pre-deploy 阶段可用 `release_wait_until({ command, intervalMinutes, timeoutMinutes, reason })` 和 `release_defer_until({ at, reason })`。

- 不新增状态：沿用 `deferred`，状态里多一个可选的 `wait = { command, intervalMinutes, deadline, reason }`，面板状态显示「⏳ 等待条件」。标签、对账恢复、合批语义（合并前只影响该 MR，合并后作用于整批）、推迟通知都与推迟一致；
- 首次检查在一个间隔之后（agent 登记时刚确认过不满足）。到点后主进程在沙箱用 `bash -c` 执行 `command`（单次 120 秒），退出码 0 即恢复到 `queued` / `deploying` 并重新执行当前步骤；
- 未满足时下次检查时间只记在内存，不改 MR 描述（每次改描述 GitLab 都会记一条「修改了描述」）；重启后按面板里的 `deferUntil` 立即检查一次，再按间隔继续；
- 过了 `deadline` 仍不满足转 `failed` 并通知审批人，结果行带检查命令最后的输出；
- `release_defer_until` 的 `at` 必须是合法时间、晚于现在、不超过 72 小时；不合法时工具报错，由模型修正；
- 命令只在沙箱执行，所以只能做只读检查；工具说明要求凭据用环境变量引用，因为命令会记在面板里。

- 所有阶段都能用 pi 内置的 bash、read、write、edit，全部在沙箱里执行。
- 每个阶段只注册该阶段需要的 release_* 工具。
- 会话的系统提示里注入：阶段说明、MR 摘要、面板状态、`specs/index.md`，以及发现器命中的 spec 正文（有长度上限）。

### 6.1 spec 与发现器（R12）

- **私有仓库结构**：`specs/index.md` 加 `specs/**/*.md`。每个文件带一段 front matter：

  ```yaml
  title: toolbox 底座过期需先重发底座
  stages: [pre-deploy]
  projects: [digital-ai-projects/xhgj-ai-sprite]
  jobs: [deploy-submit-toolbox]
  paths: ["toolbox/**"]
  keywords: [底座, digest]
  ```

- **发现器**：在主进程里用纯代码匹配，不调模型。依次比对阶段、仓库、改动路径（glob）、已选 job 和 MR 描述关键词，返回得分最高的若干条。思路参考 `.trellis/scripts/spec_router.py`。
- **自更新**：`release_update_spec({ path, content, reason })` 只接受 `specs/` 下的 `.md`，并校验 front matter 能解析。主进程在自己的私有仓库 clone 里提交、推送，然后发 `spec` 通知。
- **手动维护**：本人直接在私有仓库里改。每个阶段开始前主进程会 `git pull`，所以改完马上生效。
- **初始 spec**（实现阶段核实后写入）：
  - 配置开关走 `application-prod.yml`；
  - FC 改动要单独更新 prod 的 FC；
  - toolbox 上线前检查有没有超过 900s 的任务；
  - toolbox 底座摘要校验标黄时先重发底座；
  - 各组件对应的 ACK 和 SLS 信息。

### 6.2 aliyun-ops

aliyun-ops 脚本和说明文档放进沙箱镜像的固定路径。沙箱镜像在私有仓库里基于 flower 的通用沙箱镜像扩展，这样公司的 skill 不进开源仓库。observe 阶段的提示里写明这个路径，agent 先读 `SKILL.md`，再调用对应脚本。

### 6.3 生产 ACK 只读查询（R21）

- 生产 ACK 只有内网 APIServer（无公网端点），k3s 只能经 Workbench 在 ACK Worker 上执行 kubectl。Workbench 能在节点上执行任意命令，不能交给沙箱里由模型驱动的 bash。
- 主容器镜像在私有仓库里另建：基础镜像 + aliyun-ops + Workbench 二进制 + CredentialsCmd 脚本（从环境变量输出 AK）；入口脚本把 profile 模板复制到 `$HOME/.workbench`。主容器 Secret 增加阿里云 AK。
- `ack.ts` 按配置 `ack = { script, cluster, namespaces }` 执行 `ack.py get --via-workbench`：校验命名空间、资源类型（不含 secrets）、资源名；子进程只带 `ALIYUN_*` 等必要环境变量；输出里凭据类值按键名、配置文本中的 `键: 值` / `键=值` 和字符串里嵌着的 JSON（如 last-applied 注解）打码；超时用 SIGINT 中断，让 ack.py 先清理两端的临时 KubeConfig。`release_ack_get` 在所有阶段注册。
- DMS、SLS 仍在沙箱里用 aliyun-ops 只读脚本查（不需要节点执行能力）。
- 已知缺口：沙箱与主容器目前共用一把 AK，它有 ECS 远程执行权限，沙箱理论上可以绕过 CLI 直接调云 API。根治需要给沙箱换一把只有 DMS 只读、ACK 描述、SLS 只读权限的 AK（本人在 RAM 操作）。

### 6.4 会话运行时与运行状态网页（A19）

本人 2026-12-11 决定：agent 阶段会话改用 `@flower-ai/agent-runtime`，不再用 pi-coding-agent 的 `createAgentSessionFromServices` + `SessionManager.inMemory`；运行状态网页直接读运行时落盘的会话快照和事件，不另写一套活动日志。

- **原生授权**（与 desktop 相同，不走 code-reviewer 的 `createExecution`）：`createAgentRuntime({ host: "flower-release-agent", store, authorize })`，主体 `{ kind: "service", id: "release-agent" }`。授权返回 `workspaceId`（仓库路径）、`model`（`buildHavefunModel(LLM_PROVIDER, LLM_MODEL)`）、`streamFn`（pi-ai `streamSimple`，带 `LLM_API_KEY`、`X-App-Source: release-agent` 与推理强度）、`systemPrompt`（`SYSTEM_PROMPT`）、`tools`、`describeTool`。
- **工具**：运行时原生授权只接受 pi-agent-core 的 `AgentTool`（`execute(toolCallId, params, signal?, onUpdate?)`）；现在用的是 pi-coding-agent 扩展层的 `ToolDefinition`（`execute` 多一个必填的扩展上下文 `ctx`，平时由 coding-agent 会话的 ExtensionRunner 包装成 `AgentTool`），去掉 coding-agent 会话后没有这层包装。所以只做形态适配、不改行为：bash / read / write / edit 从 `createBashToolDefinition` 等换成同包的 `createBashTool` 等（同一份实现、同样的 `cwd` + `operations` 参数，仍转发到沙箱，凭据隔离不变）；`release_*` 的 `execute` 本来就不用 `ctx`，只把 `defineTool({...})` 换成直接声明 `AgentTool`，工具名、参数、描述和处理函数不变。`describeTool` 给出展示目标：bash 为打码截断后的命令，`release_ack_get` 为命名空间 / 资源 / 名字，其余为空。
- **会话粒度**：每次阶段运行一个运行时实例和一个新会话（`<仓库短哈希>-<iid>-<阶段>-<北京时间>-<随机>`），与现在一样各阶段互不带上下文，行为不变；实例随运行结束释放，常驻服务内存不随会话数增长（不依赖运行时 0.4.0 的空闲会话驱逐，共用一个实例时仍会常驻最多 256 个带完整消息的空闲会话）。网页按 MR 归组。`submit` 后等 `terminal` 事件；阶段超时用 `cancelRunning` 取消。
- **系统提示**：只用 `SYSTEM_PROMPT`。pi-coding-agent 会话原来会拼一段默认提示（身份句、按工具 `promptGuidelines` 生成的规则、cwd）；核对后沙箱工具自带的规则只有「可查看 PI_* 环境变量」一条（已关闭 `exposeSessionEnvironment`，拼进去反而误导），其余是通用规则，不再拼接。自动压缩关闭：阶段会话很短，超窗说明输出异常，直接失败更容易发现。
- **存储**：`SessionStore` 写主容器状态目录 `sessions/<sessionId>.json`（内容为本服务登记的 meta + 运行时快照；临时文件 + rename 原子替换）；列表先按文件名筛仓库哈希和 iid、按时间排序，只解析要返回的文件；超过 30 天的会话文件启动时和每天清理一次。
- **部署**：镜像加入 `packages/agent-runtime`；私有仓库 `deploy.sh` 改为 `git archive HEAD` 导出 release-agent 与依赖包构建，共享包里其它会话的未提交改动不进镜像也不挡发布，release-agent 自己的路径有未提交改动时仍拒绝发布。
- **网页**：现有 HTTP 服务加 `GET /ui`（单页，原生 JS）、`/ui/api/overview`（各仓库进行中的上线：状态、结果行、推迟 / 等待条件、批次、自动删 Pod 记录）、`/ui/api/sessions?project=&iid=`（会话列表：阶段、起止、状态、步骤数）、`/ui/api/sessions/<id>`（请求记录：工具步骤、结果摘要、结论正文）、`/ui/api/stream`（SSE：运行时事件 + 面板结果行变化）。ingress 增加 `/ui` 前缀路径，只在内网域名、不加登录。
- **脱敏**：不展示 MR 描述原文、令牌、Webhook 正文；`release_*` 工具结果原样展示；bash 与 `release_ack_get` 的结果只展示经 `maskSensitive` 打码、截断到 500 字符的摘要。

### 6.5 运行状态网页 G（A26）

本人 2026-12-12 选定 Codex 设计稿 G（G1 值班台 + G2 时间线），设计用到的数据全补，字体打包 Noto Sans SC。

- **前端**：设计稿源码（原生 HTML / CSS / JS）放 `apps/release-agent/ui/`，随镜像发布；`sample.js` 换成 `data.js`：启动时取 `/api/state` 组装成设计稿使用的数据结构，会话详情点开时再取 `/api/sessions/<id>`，订阅 `/api/stream` 后防抖重取（运行中的会话同时重取详情）；输入框有焦点或对话框打开时推迟重绘。设计稿里样例专用的写法（固定关键词着色、「生产配置缺项」文案、演示入口）改为通用写法。
- **路由**：`/` → `ui/index.html`，`/timeline` → `ui/timeline.html`，`/assets/*` → `ui/assets/`（只允许已知扩展名、禁止 `..`），`/ui*` 仍 302 到 `/`；`/api/overview`、`/api/sessions`、`/api/stream` 保留。ingress 增加 `/timeline` 精确、`/assets` 前缀。
- **`/api/state`**（5 秒缓存）：`{ now, projects: [{ path, name }], releases, sessions }`。`releases` = 概览里的单（`active` 为未结束）+ 30 天快照里不在概览的单（`active=false`）；`sessions` = 30 天内会话摘要 `{ sessionId, project, iid, stage, startedAt, endedAt, status: running|done|failed, failure, model, turnCount, steps, calls: [{ id, name, turn, index, isError, done, ms, hint }] }`，已结束会话的摘要按会话 ID 缓存。时间一律毫秒。
- **补的数据**：面板状态新增 `since`（状态变化时由 persist 写当前时间）、`mergedAt`（守卫合并成功时写）、`evidence`（`{ sessionId, toolCallId }`）。evidence 用 `AsyncLocalStorage`：`runAgentStage` 把 `release_report_analysis` / `release_merge` / `release_play_jobs` / `release_block` / `release_fail` / `release_report_result` / `release_defer*` / `release_wait_until`(执行期间可能写出拦截、失败、推迟的工具)的执行包在 `{ sessionId, toolCallId }` 上下文里（会话 ID 由执行器 `onBegin` 回传），persist 在该上下文里写面板时记下；分析阶段会话结束后才写回，改用 `runAgentStage` 返回的最后一次调用（拦截项来自 agent 上报时才记）；状态离开拦截 / 失败 / 推迟时清掉。审批人名单取配置 `approvers` 对应的成员名。`next`（下一步说明）由服务按状态生成。
- **30 天快照**：`<状态目录>/releases/<仓库短哈希>-<iid>.json`，persist 和概览时写，与会话一起每天清理超过 30 天的。
- **每轮时间**：会话详情增加 `turns: [{ startedAt, endedAt }]`：开始取该轮模型消息的时间戳，结束取该轮第一个工具开始（工具结果时间减耗时），没有工具的轮次取下一条消息或请求结束时间。
- **字体**：Noto Sans SC 可变字体按 GB2312 字表加 ASCII 与常用标点子集化成 woff2，Noto Sans Mono 子集化 ASCII；随附 OFL 许可。

## 7. 配置与凭据

ConfigMap 里的 `release-agent.json`，只挂到主容器：

```jsonc
{
	"gitlab": { "url": "https://gitlab.example.com", "botUserId": 0 },
	"projects": [{ "path": "group/repo", "targetBranch": "prod", "testBranch": "test", "deployJobPattern": "^(fc-)?deploy-submit-" }],
	"approvers": [0],
	"members": { "<gitlabUserId>": { "name": "…", "dingtalkUserId": "…" } },
	"workorders": { "project": "group/workorders", "deployedLabel": "₆🚀 已上线" },
	"specRepo": { "project": "group/release-agent-private", "branch": "main" },
	"observeMinutes": 10,
	"features": { "execute": false },
	"labels": {}
}
```

| Secret | 放在哪个容器 | 用途 |
| --- | --- | --- |
| `GITLAB_BOT_TOKEN` | 主容器 | Maintainer：合并、点 job、改 MR 描述和标签、给工单打标、推 spec |
| `GITLAB_WEBHOOK_SECRET` | 主容器 | 校验 `X-Gitlab-Token` |
| `RELEASE_STATE_KEY` | 主容器 | 给面板状态标记签名 |
| `DINGTALK_ROBOT_WEBHOOK` / `DINGTALK_ROBOT_SECRET` | 主容器 | 群机器人 |
| 模型提供方密钥 | 主容器 | 与 code-reviewer 一致，由 flower-providers 读取 |
| `SANDBOX_EXEC_TOKEN` | 两个容器 | 主容器调用沙箱 exec 服务的认证 |
| `GITLAB_READ_TOKEN` | 沙箱 | Reporter：clone、读 MR、读 job 日志 |
| 阿里云只读 AK | 沙箱 | aliyun-ops 只读查询 |

## 8. 灰度与回退

1. **只读试运行**（`features.execute=false`）：只分析、写面板、打标签，不发群通知；草稿 MR 跳过分析。面板上不出现批准选项，而是提示"当前为试运行，请按原流程找本人上线"。先在真实 prod MR 上看几天推荐准不准。
2. **开启执行**：改 ConfigMap 里的 `execute=true`，主进程自动重读。第一单本人在场盯着。
3. **回退**：
   - 把 `execute` 改回 false，已在执行的那一单跑完当前步骤后停下；
   - 停掉 Deployment，可以随时回到人工流程；
   - 面板和标签留在 MR 上，不影响 GitLab 的正常使用。

## 9. 兼容性与取舍

- **不改 devops-infra 模板和它的群通知**。agent 只点 job、读结果，和人工点 job 的效果完全一样。
- **为什么不用 GitLab 原生 Approve 按钮**：社区版没有必需审批规则，而且面板勾选与 workorders 的交互习惯一致。
- **为什么不用 dws**：通知走群机器人，没有轮转令牌要维护（PRD R5）。
- **为什么 MR 状态用轮询**：Webhook 只订阅 MR 事件，流水线进度靠轮询。每个仓库同一时间只有一批需要轮询，比再订阅流水线和 job 事件更简单。
- **为什么同仓合批而不是一单一单**：组员常在同一晚提多个 MR，改动往往落在同一个组件（如 web）。逐单上线会让同一组件重复打包、重复发布、重复观察，两单就要一小时左右。合批后每个组件只发一次，代价是单个 MR 也要多等一个窗口，失败时整批都标失败、需要人工判断是哪个 MR 引起的。
- **为什么暂不接 Observer**：审计记录已经落在 MR 面板和私有仓库的提交历史里，Observer 遥测放到后续再做。
