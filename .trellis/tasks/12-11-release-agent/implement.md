# 上线助手 agent 执行计划

分两个阶段：

- **阶段 A**：在 flower `v2` 写通用应用代码，全部用假对象做单元测试，本地就能验证，不碰任何外部系统。
- **阶段 B**：准备私有仓库并接入真实环境。每一步都有外部副作用（建仓库、令牌、Webhook、部署、合并 prod），**逐步向本人确认后再执行**。

## 阶段 A：flower 应用代码（`apps/release-agent`）

每个模块都配同名的 `__tests__/*.test.ts`，用 vitest，和 code-reviewer 一致。

- [x] **A1 脚手架**
  - `package.json`：`@flower-ai/flower-release-agent`，`private: true`，`type: module`，bin 为 `flower-release-agent`，scripts 有 build、dev、start、test。
  - `tsconfig.json` 参照 ops-bot；根 `tsconfig.json` 增加 references。
  - 应用 README，根 README 的应用表加一行。
- [x] **A2 `config.ts`**
  - 读取并校验 `release-agent.json`：先按 `unknown` 处理再逐字段窄化，不用 `as` 直接断言。
  - 监听文件变化后重读，变化在下一个处理周期生效。
  - 读取必需的环境变量，缺失时启动失败。
- [x] **A3 `gitlab/client.ts`（应用内的写客户端）**
  - 能力：读写 MR（描述、标签）、带 sha 合并、查 prod 流水线、bridges、子流水线 job、play job、读 job 日志、补齐标签、给 issue 加标签。
  - 响应一律先当 `unknown` 再窄化；GitLab 地址从配置透传，不硬编码。
- [x] **A4 `panel/`**
  - 面板渲染和解析、状态标记的编解码、两份描述之间的勾选差异。
  - 作者内容保持原样：面板外的字节不变。
- [x] **A5 `transition.ts`（纯函数）**
  - 输入：事件、旧状态、配置；输出：新状态、要执行的副作用、结果行。
  - 测试覆盖：非作者确认、非审批人批准或驳回、确认后改 job 勾选、批准后改 job、推新提交重置状态、机器人自身事件、重复的 `X-Gitlab-Event-UUID`、只读试运行模式。
- [x] **A6 `sandbox/`**
  - `sandbox` 子命令：一个 HTTP exec 服务，接口有 exec、readFile、writeFile、mkdir、access；用令牌认证，路径限制在工作区内。
  - 主进程侧实现 pi 的 `BashOperations`、`ReadOperations`、`WriteOperations`、`EditOperations`，全部转发到沙箱。
- [x] **A7 `checks/`**
  - 是否合入过 test：design 5.1 的交集规则。
  - 选流水线：design 5.2 的"最新且包含合并提交"规则。
  - 解析 git 输出要用真实样例做固定输入的测试。
- [x] **A8 `notify/dingtalk.ts`**：加签名、`at.atUserIds`、通知键去重。
- [x] **A9 `specs/`**
  - front matter 解析、发现器打分。
  - `release_update_spec` 的路径校验，以及在主进程 clone 里提交、推送。git 操作用临时仓库测试。
- [x] **A10 `agent/`**
  - 按阶段创建 pi 会话（参照 `apps/code-reviewer/src/review-execution.ts:139`）、阶段提示词、各阶段的 release_* 工具。
  - **守卫测试**：未批准时合并被拒；SHA 不一致时合并被拒并回到待确认；不在已批准列表里的 job 被拒；旧流水线被拒；已经点过的 job 跳过。
- [x] **A11 `server.ts` 与 `orchestrator.ts`**
  - Webhook 校验 `X-Gitlab-Token`、先应答再入队；交互队列和上线队列；对账器；30 秒轮询；超时处理；`/healthz`。
  - **编排测试**：用假的 GitLab 和假 agent 跑通一单完整流程；模拟中途重启后能恢复，而且不重复合并、不重复点 job。
- [x] **A12 工单打标**：工单链接正则和打标调用。
- [x] **A13 镜像**：`apps/release-agent/Dockerfile` 一个镜像跑两个容器（`serve` / `sandbox` 子命令），带 bash、git、python3、curl，以仓库根目录为构建上下文。公司的沙箱镜像在私有仓库里基于它扩展 aliyun-ops（见 B2）。

- [x] **A16 同仓合批**（PRD R14、AC12，B6 开执行前完成，先于 A14 做，A14 的等待状态按批设计）：
  - `config.ts`：`batchWindowMinutes`（默认 3）。`panel.ts`：状态加 `batch`，面板渲染同批行。
  - `orchestrator.ts`：上线队列按仓库拆分；成批、逐个合并、成员退出、job 顺序合成（design 5.7）；`stepDeploy` / `stepObserve` / 结束 / 通知 / retro 按批运行，进度写到全部成员；对账按批恢复。
  - 编排测试：两单同批 web 只点一次、汇总通知一条；窗口外批准进下一批；批内一单 HEAD 变化退回待确认另一单照常；两个仓库并行；合并阶段和点 job 阶段中途重启都能续上且不重复合并、不重复点；整批失败；job 顺序合成（含冲突）。

- [x] **A17 群里 @提单人与钉钉卡片按钮**（PRD R19、R20、AC13、AC14）：
  - `dingtalk-app.ts`：accessToken 缓存、`createAndDeliver` 发卡、Stream 长连接（订阅卡片回调、ping 回执、断线重连）。
  - `orchestrator.ts`：`confirm` / `deferred` 通知；待确认、待审批改发卡片；卡片回调按成员映射找 GitLab 用户，在面板上打勾后复用 `decide`；过期和无权限的点击 @点击人说明。
  - `config.ts`：`dingtalkApp`；`cli.ts`：凭据齐全时启动 Stream 连接。
  - 测试：`outTrackId` 往返；作者点同意进入待审批并发审批卡片；无权限点击状态不变；过期卡片无效；审批卡片同意触发上线、拒绝驳回；推迟 @提单人；Stream 帧处理（ping 回执、回调回执）。
  - 私有仓库：`apply-secrets.sh` 已增加应用凭据；导入卡片模板（已把官方「审批模板」改好字段标签放到本人桌面）后配置 `dingtalkApp`，再部署。

- [x] **A14 等待与定时工具**（PRD R17）：`agent/tools.ts` 增加 `release_wait_until` 和 `release_defer_until`（合并前、点 job 前注册）；`orchestrator.ts` 沿用 `deferred` 状态加 `wait` 字段（不新增状态），到点在沙箱检查、未满足的下次检查时间只记内存、超时转失败；`panel.ts` 显示「⏳ 等待条件」。编排测试：未满足不改面板、满足后继续、重启恢复、超时失败、点 job 前整批等待、推迟到指定时间（含不合法时间报错）。

- [x] **A18 生产 ACK 只读查询放在主容器**（PRD R21、AC15）：
  - flower：`ack.ts`（白名单、Workbench 执行、打码、截断）；`config.ts` 的 `ack`；`release_ack_get` 在所有阶段注册；提示词要求查 ACK 用该工具；`ack.test.ts` 与编排注册测试。
  - 私有仓库：`Dockerfile.agent`（基础镜像 + aliyun-ops + Workbench + CredentialsCmd）、`deploy/agent/` 入口与 profile 模板；`deploy.sh` 构建主容器镜像；`apply-secrets.sh` 给主容器加 AK；配置 `ack`。
  - 部署后：先跑 `apply-secrets.sh` 再 `deploy.sh`；在主容器里查一次 `xhgj-sprite` Deployment；确认沙箱没有 `workbench`。

- [x] **A15 滚动发布卡 Pending 自动处理**（PRD R18、AC17；方案见 design 第 6 节；已实现，flower 判定 6 项与编排 4 项测试、ack.py 单测 11 项）：
  - 私有仓库：`ack.py` 新增 `delete-pod`（命名空间写白名单、属于该 Deployment、旧版本、存在超时 Pending 新 Pod 四重校验，经 Workbench `kubectl delete pod --wait=false`）及其单测；部署清单给主容器设 `ALIYUN_ACK_WRITE_NAMESPACES=xhgj-ai`；配置 `rolloutRecovery`；`platform/workflow-pending.md` 改为"服务自动处理，agent 只在诊断里引用面板记录"。
  - flower：`config.ts` 的 `rolloutRecovery`；`ack.ts` 增加 Pod 列表读取与 `deletePod`；`orchestrator.ts` 在 `waitForDeploy` 每次轮询时判定并删除，状态 `rollout` 记录已删 Pod；`panel.ts` 结果行；通知审批人。
  - 测试：Pending 超时删最早的旧 Pod；新 Pod Running 前不删第二个；累计删除不超过副本数减一；未登记的 job 或 Deployment 不处理；没有 Pending 不处理；读取或删除失败不影响部署校验；重启后按 `rollout` 续判不重复删。
  - 上线后验证：下一次 workflow 发布时观察；没有 Pending 时只确认"不做任何处理"。

- [x] **A22 拦截标准**（PRD R24、AC19）：
  - flower：`agent/prompts.ts` 系统提示加入拦截标准（优先于 spec），合并前任务与 `release_block`、`release_report_analysis` 的说明改为只对严重问题拦截。
  - 私有仓库：新增 `general/block-policy.md`；`sprite/chat-stream-timeout-budget.md`（agent 复盘写的）放行判断改按拦截标准；索引登记。
  - 部署后验证：下一张含非严重问题的 MR 不再被拦截，风险里写明问题。

- [x] **A21 审批人重新检查**（PRD R23、AC18）：
  - `panel.ts`：`RECHECK_STATUSES`、`ra:recheck` 解析与渲染（一次性动作，总是未勾选）。
  - `transition.ts`：审批人在已拦截、已驳回且未合并时勾选 → `analyze` 带 `recheck`；非审批人、其它状态拒绝。
  - `orchestrator.ts`：`recheckRequested` 标记；`analyze` 写回时同一提交的已驳回在重新检查时被覆盖。
  - 测试：状态流转 5 个、编排 2 个。部署等 !1595 上线结束后进行。

- [ ] **A23 观察阶段误判修复**（PRD R25、AC20；!1595 部署成功却因 ACK 查询偶发超时被判失败后追加，本批最先做）：
  - `ack.ts`：查询串行执行（同一时间只跑一个 ack.py，避免 agent 并发查询时 Workbench 在同一台 Worker 上排队超时）；不带 name 的列表查询返回精简摘要（Pod：阶段、就绪、重启、镜像 tag、创建时间、属主、等待原因；Deployment：副本、就绪、更新、可用、镜像 tag、条件；ReplicaSet：副本、就绪、属主、镜像 tag；ConfigMap：只列键名；Service：类型、端口），不再截断出不完整的 JSON；带 name 时仍返回完整资源。
  - `agent/prompts.ts` 观察阶段：只有拿到服务异常的证据（Pod 起不来或反复重启、错误日志明显上升、核心接口报错）才 ok=false；观察通道查询失败、证据不全但部署校验已通过且已有证据无异常时 ok=true，在 summary 写明哪些没核实。
  - `ack.ts`：`name` 为空字符串按没传处理（!1595 观察时 Pod 列表就是因为模型传了空 name 被资源名校验拒掉）。
  - 私有仓库：`general/observe-ack-sls.md` 去掉"ACK 证据缺失用 ok=false 上报"和"预检失败用 release_defer 暂缓"两条旧写法（!1595 正是照它判了失败）。
  - 测试：并发查询串行执行；列表摘要字段；空资源名按列表处理；单个资源仍是完整 JSON。
  - !1595 处置：本人补查 ACK 两个 Deployment 1/1 Ready、镜像为合并提交 31296a03、Pod Running 重启 0，部署实际成功；工单补标与 MR 更正评论待本人确认后执行。

- [x] **A20 群通知统一走应用机器人**（PRD R22、AC16；本人 2026-12-11 决定与 A14、A15、A19 同批实施）。改前只有待确认、待审批卡片走应用机器人，其余文字通知走已失效的自定义机器人 webhook，线上发不出去。分两步：
  - **A20-1 文字通知全部切到应用机器人**（已部署 003ded4b-d4b18b69）：`dingtalk-app.ts` 的 `sendGroupMarkdown`（`groupMessages/send`、`sampleMarkdown`）与 `createAppNotifier`（`@userId` 整段换 `@名字`）；`notify.ts` 的 `selectNotifier`（有应用用应用，否则退回 webhook，都没有启动报错）；webhook 凭据改为可选。测试：请求体、前缀 id、退回 webhook、未配置与接口报错。
  - **A20-2 需要处理的通知改发卡片并 @**：不再准备自定义「通知卡片」模板，改用钉钉内置 `StandardCard`（机器人发送互动卡片普通版接口，`atUserListJson` 真正 @），本人无需导入或配置；`buildMessage` / `buildBatchMessage` 给 `deferred` / `blocked` / `rejected` / `failed` 标 `actionable`，应用通知器对它们发卡片，失败退回文字。测试：卡片请求体（StandardCard、cardData、atUserListJson、去掉重复标题行）、失败退回文字、非 actionable 或无 @ 时发文字、四类消息的标记。
  - 待确认、待审批卡片渲染空白的问题与 A20-2 无关（那是自定义审批模板），仍待本人确认模板是否发布。

- [x] **A19 会话改用 agent-runtime + 运行状态网页**（本人 2026-12-11 提出；同日决定改用 `@flower-ai/agent-runtime`，不再用 pi-coding-agent 会话 + `SessionManager.inMemory`；访问方式为内网域名 `release-agent.k3s.xhgjdev.com/ui` 不加登录；方案见 design 6.4）：
  - `agent/session.ts`：`createRuntimeStageRunner`（原生授权：`buildHavefunModel` + 按协议的 `createModelStream`、沙箱四个 pi 工具 + `release_*`、`describeToolCall`、关闭自动压缩），每次运行一个运行时实例；`StageRun` 增加 `session` 归属。`agent/tools.ts` 的 `release_*` 直接声明 `AgentTool`（`tool()` 擦除泛型）。删除不再需要的 `bindToWorkspace`。
  - `session-store.ts`（文件存储、按文件名筛选、30 天清理）、`activity.ts`（事件汇总与脱敏）、`status-page.ts` + `status-page-html.ts`（`/ui` 页面与接口、SSE）；`orchestrator.ts` 的 `overview()` 与面板结果行事件；`server.ts` / `cli.ts` 接线。
  - 镜像加入 `packages/agent-runtime`；私有仓库 `deploy.sh` 改为从 flower HEAD 导出构建，ingress 增加 `/ui`。
  - 验证：vitest 180/180（新增执行器端到端 3、网页与存储 8、概览 1，沙箱测试改为覆盖 pi 工具经沙箱执行）；按已提交版运行时试构建镜像通过；按 spec 用真实模型 + 本机沙箱服务跑集成验证，agent 执行 `pwd` 得到工作区路径并经自定义工具上报，工具步骤与事件均记录。
  - 上线后验证：打开 `https://release-agent.k3s.xhgjdev.com/ui`，下一张 MR 分析时实时动态出现工具步骤，会话详情可查看。

- [x] **A24 卡片美观度与标题栏常量**（本人 2026-12-12 提出）：待确认、待审批卡片空白的原因是配置里的模板 ID 指向另一个模板，已改为已发布的 `abdc0805`（私有仓库 318804e）并用单聊测试卡片验证显示正常。美化：
  - 模板 v2（`C:\Users\SilentFlower\Desktop\上线bot卡片模板-v2.json`，由当前模板改编辑器数据生成）：标题栏「审批」→「上线助手」加粗、「智能财务」→ 阶段标签 `${type}`、隐藏审批图标；原「阶段：」行改为灰色小字 `${hint}`；说明去掉标签；底部为提单人与时间；整张卡片点击打开 `${mrUrl}`，最下方另加始终显示的「查看 MR」按钮（处理完按钮区变灰后仍可点；本人 2026-12-12 同意加）。
  - flower `orchestrator.ts`：`type` 改短标签，新增 `hint`、`mrUrl`，`cardReason` 摘要加最多 4 条要点，`cardOutcome` 返回短标签加提示；测试同步。
  - 上线：本人在卡片平台用 v2 建了新模板 `845eabda-6602-4d7c-a3cb-0a659da8d213.schema`（「查看 MR」按钮的叉号图标已去掉），配置同步更新，与代码一起部署；部署前已用新模板向本人单聊投放 v2 测试卡片（投放成功）。上线后验证：下一张 MR 的待确认、待审批卡片按 v2 显示，点卡片或「查看 MR」打开 MR。

- [x] **A25 运行状态网页改版**（本人 2026-12-12 提出：现在的页面太简陋、要直接用根域名、要能像 TUI 一样进会话看模型调用、历史会话也要能看）：
  - 路由：页面挂在 `/`，接口挂在 `/api/*`，`/ui` 跳转到 `/`；ingress 改为 `/` 精确匹配 + `/api` 前缀 + `/ui` 前缀 + `/hooks/gitlab`，`/healthz` 仍不对外。
  - 页面重做：深色控制台风格（跟随系统浅色），左侧各仓库上线、中间会话列表、右侧 TUI 式会话详情、底部实时动态；运行中的会话自动刷新。
  - 会话详情改为完整对话（`/api/sessions/<id>` 增加 `systemPrompt` 与 `transcript`）：系统提示与阶段提示默认折叠；阶段提示去掉 MR 描述原文（本人选定，原文在 GitLab）；模型正文、工具调用参数全量（打码）；工具结果打码后最多 4000 字；每轮模型给出模型名、token 用量、结束原因与时间。
  - 历史会话：会话列表按天分组，可按仓库、MR 号、阶段筛选，「加载更早的会话」分页翻看 30 天内的全部会话（`/api/sessions` 增加 `stage`、`offset`、`limit` 与 `hasMore`）。A19 之前的会话当时只在内存里，无法找回。
  - MR 描述去除按最后一个「## 相关 spec」标题截断：测试发现组员在描述里写这个标题时，按第一个截会漏出后半段描述；代价是 spec 索引一并隐藏。
  - 测试：新路由与跳转、`/healthz` 不被页面接管、对话里 MR 描述被去掉（含伪造标题）、参数与结果打码、结果截断、用量字段、分页与阶段筛选；本地用样例数据起服务并截图核对版式（深色 / 浅色、长结果折叠、失败调用标红）。

- [x] **A26 运行状态网页按设计稿 G 重做**（PRD R26、AC21；design 6.5；本人 2026-12-12 在 A–I 与三版简约稿中选定 Codex 的 G）：
  - 后端：面板状态 `since` / `mergedAt` / `evidence`；执行器 `onBegin`；30 天 MR 快照存储；概览补审批人、各时刻、分析结果、evidence、`next`；`/api/state` 与会话摘要缓存；会话详情 `turns`；静态资源路由。
  - 前端：设计稿源码移入 `ui/`，`data.js` 接真实接口与实时刷新，通用化样例专用写法，G1 / G2 互链，CSP 放开同源请求；字体子集化。
  - 部署：Dockerfile 带上 `ui/`；私有仓库 ingress 加 `/timeline`、`/assets`。
  - 测试：静态路由与路径穿越、`/api/state` 结构与摘要、`since` / `mergedAt` / `evidence` 写入与清除、快照存储与清理、`turns` 计算；本地起服务灌样例数据截图核对 G1 / G2 各画面。
  - 结果：191 项测试通过；本地样例服务经 Chrome 调试协议截图核对值班台、会话回放、会话历史、空闲页、时间线、逐轮回放、失败回放、手机尺寸，强制刷新后重绘无报错。自查时补上分析 / 合并 / 点 job 引起的拦截依据、模型给出的工具名与作者名转义、快照存储测试、改版前面板没有状态时间时的回退。

### 阶段 A 验证命令

```bash
npm run build
npm run typecheck
npm run check
npm run test --workspace @flower-ai/flower-release-agent
```

**验收覆盖**：AC2、AC3、AC4、AC5、AC8、AC11 的判定逻辑由 A5、A7、A10、A11 的单元测试覆盖；AC1、AC6、AC7、AC9 的组装由 A11 的编排测试覆盖。真实效果到阶段 B 再确认。

### 阶段 A 回滚点

全部是新增目录，只改了根 `tsconfig.json` 的 references 和 README 的应用表。回滚就是删掉 `apps/release-agent` 并撤销这两处改动。

## 阶段 B：私有仓库与上线接入（每步先确认）

- [ ] **B1 本人准备的前置条件**（凭据统一存放在本机 `~/.config/release-agent/secrets.env`，权限 0600，不进仓库）：
  1. ✅ GitLab 机器人身份：本人不是实例管理员，改用 `digital-ai-projects` 群组访问令牌「上线机器人」（bot 用户 id 67，Maintainer，`api`，2027-12-10 到期）。群组令牌对整个群组生效，所以在 workorders 和后续私有仓库上也是 Maintainer，权限比设计时的 Reporter / Developer 宽。
  2. ✅ 只读令牌：群组访问令牌「上线机器人-只读」（bot 用户 id 68，Reporter，`read_api` + `read_repository`，2027-12-10 到期）。`RELEASE_STATE_KEY`、`GITLAB_WEBHOOK_SECRET`、`SANDBOX_EXEC_TOKEN` 已随机生成。
  3. ✅ 钉钉自定义机器人：本人在客户端创建（加签），Webhook 与密钥已写入凭据文件。dws 只能建企业应用机器人，经本人确认保持自定义 Webhook 方案。
  4. ✅ 阿里云 AK：aliyun-ops 现有 AK 没有 RAM 权限（`ram:ListUsers` 返回 403），建不了只读子账号。经本人决定，沙箱使用本人的 AK（带变更权限，风险已接受，见 R13）；`ALIYUN_ACK_WRITE_NAMESPACES` 指向不存在的命名空间，让 aliyun-ops 的写命令一律被拒绝。
- [x] **B2 新建私有仓库** `digital-ai-projects/xhgj-release-agent`（初始提交 `589f0c8`）：
  - `config/release-agent.json`：三个业务仓、审批人 id 4、8 名成员的钉钉 userId（含新成员赖凡）、工单打标；`execute=false`。
  - `specs/` 初始 5 条：发布范围、生产配置开关、FC 上线、toolbox 底座重发、toolbox 超长任务。900s 长任务的查法还没确认，暂时写成提醒审批人；组件对应的 ACK 和 SLS 信息，等阿里云只读 AK 到位后再补。
  - `deploy/k8s/`：双容器同 Pod（沙箱独占 longhorn 20Gi 工作区），cert-manager 证书，Ingress 只暴露 `/hooks/gitlab`（`release-agent.k3s.xhgjdev.com`，泛域名已能解析）。
  - `Dockerfile.sandbox` + `skills/aliyun-ops`，`scripts/` 下有 deploy、apply-config、apply-secrets 三个脚本。
  - main 分支保护改为 Maintainer 可推送（机器人提交 spec 需要），禁止强推。
- [x] **B3 构建并推送镜像到 Harbor**，在集群里创建 Secret（不进仓库），apply 部署清单，确认 `/healthz` 正常。在沙箱容器里执行 `env`、`cat /proc/1/environ`，确认拿不到写凭据（AC10）。
  - 首次部署发现沙箱就绪探针打 Pod IP 失败（沙箱只监听 127.0.0.1），改为容器内 exec 检测；发现 pi 会话 cwd 不在沙箱工作区导致 agent 执行命令被拒（HTTP 400），flower `b14a128d` 修复。
  - 重新部署 `596596bb-e46bd2ea` 后，删掉 sprite !1595、!1449 上的旧面板触发对账重新分析；新面板基于实际 diff（列出改动文件数、冲突文件和迁移依赖）。
- [x] **B4 配置项目 Webhook**：在三个业务仓上添加 MR 事件 Webhook，指向 Ingress 地址，带上 Secret token。
  - 用本人 glab 创建：sprite #185、platform #186、document-management #187，只开 MR 事件，开启 SSL 校验。GitLab 测试事件三个都返回 200，ingress 日志确认到达新 Pod。
- [ ] **B5 只读试运行**（`execute=false`）：观察几天真实 prod MR 的面板。重点看推荐 job 和「发布范围」是否一致、test 检查有没有误判。这一步确认 AC1、AC2、AC4。
- [ ] **B6 开启执行**（`execute=true`）：先确认开关改完无需重启就生效（AC11）。第一单本人在场。确认 AC3、AC5、AC6、AC7（可以挑一个影响小的组件）、AC8（上线中途重启 Pod）、AC9、AC12（找一晚有两单同仓的）。

### 阶段 B 回滚点

- 把 `execute` 改回 false，退回只读试运行；
- `kubectl scale deploy/release-agent --replicas=0`，回到人工流程；
- 删除三个仓库的 Webhook。

已经合并、已经上线的变更按现有人工流程处理，agent 不做自动回滚。

## 收尾

- 新增 `.trellis/spec/flower-release-agent/`：记录面板、守卫和沙箱的约束，以及与 `flower-tools-gitlab` 写工具禁令的关系。
- 阶段 A 完成、检查通过后，按 trellis-push 提交 flower 的改动；阶段 B 的产物提交到私有仓库。
