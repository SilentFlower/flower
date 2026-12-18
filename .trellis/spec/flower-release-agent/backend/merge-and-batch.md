# 合并守卫、同仓合批与仅合并模式

## Scenario: 受守卫的合并与逐个点 job

### 1. Scope / Trigger

- Trigger:agent 可以合并 prod MR、点击上线 job,属于生产写操作;守卫必须写在工具里,不能只靠提示词。

### 2. Signatures

```typescript
// src/gitlab.ts(主容器,机器人 Maintainer 令牌)
mergeMergeRequest(project: string, iid: number, sha: string): Promise<string>; // PUT /merge_requests/:iid/merge {sha}
playJob(project: string, jobId: number): Promise<Job>;                        // POST /jobs/:id/play

// src/orchestrator.ts(私有,经 release_merge / release_play_jobs 工具调用)
guardedMerge(project, iid): Promise<string>;
guardedPlay(project, iids: number[]): Promise<string>; // 批内成员按合并顺序;每次只点下一个
```

### 3. Contracts

- `release_merge` 不变量:`state.status === "queued"`、`state.approved` 存在且 `approved.userId` 在 `config.approvers`、MR `opened`、`mr.sha === approved.sha`;合并请求带 `approved.sha`。
- `release_play_jobs` 不变量:
  - 批内每个成员 `state.status === "deploying"` 且有 `mergeCommitSha`,任一成员读不到有效状态即拒绝;
  - 只在 `ref=targetBranch` 最新一条流水线点,该流水线 sha 必须是每个成员 `mergeCommitSha` 本身或其后代(沙箱 `git merge-base --is-ancestor`,逐个核对);
  - 按 `batch.jobs`(旧状态没有批次时用 `jobs.selected`)顺序只点下一个未点的 job;每个 job 必须属于某个成员批准时锁定的 `jobs.selected`;上一个 job 的 verify 未 `success` 时拒绝;
  - 只对 `manual` 状态调用 `playJob`;每点一个立即把 `played[name] = jobId`、`pipelineId` 写回批内每个成员的面板。
- agent 只触发第一个 job;后续 job 由 `stepDeploy` 在前一个 verify 通过后调用同一个 `guardedPlay`。
- GitLab 写请求不自动重试;网络异常后回读 MR / job 状态再决定。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 批准后 HEAD 变化,或合并返回 409 | 退回 `pending_confirm`,清空 `confirmed` / `approved` |
| 合并返回其它错误且回读未合并 | `blocked`,通知提单人 |
| 合并请求网络异常但回读已合并 | 记录 `mergeCommitSha`,进入 `deploying` |
| 最新流水线不包含本次合并 | 拒绝点 job;打包等待超时后 `failed` |
| 上一个 job verify 未通过时再次调用 `release_play_jobs` | 抛错,不点击 |
| 任一 job 的 submit 或 verify `failed`/`canceled` | 停止,诊断后 `failed`,结果里列出未点击的 job |

### 5. Scenarios and Examples

- Normal:选中 `deploy-submit-a`、`deploy-submit-b` → 点 a → a 的 `deploy-verify-a` success → 点 b → b verify success → `observing`。
- Base/boundary:重启时 `played` 已有 a、`pipelineId` 已记录 → 只等 a 的 verify,再点 b;不会重复合并或重复点 a。
- Incorrect use:在 `flower-tools-gitlab` 里加 `gitlab_merge_mr` 工具,或一次循环点完全部 job。
- Correct handling:写能力放在 `src/gitlab.ts` + `orchestrator.ts` 守卫里;逐个点击,失败即停。

### 6. Tests Required

- `__tests__/orchestrator.test.ts`:完整一单只点已选 job;两个 job 逐个上线;第一个 verify 失败时第二个未点击且结果含“未点击的 job”;批准后 HEAD 变化不合并;最新流水线不包含合并时 `plays` 为空;重启后 `merges`、`plays` 均为空。

---

## Scenario: 同仓合批

### 1. Scope / Trigger

- Trigger:同一仓库多个已批准 MR 合成一批上线,改变上线状态机、队列并发和面板持久化字段(PRD R14)。

### 2. Signatures

```typescript
// src/config.ts
batchWindowMinutes: number; // 默认 3;0 表示不等待;负数在加载期报错

// src/panel.ts(PanelState 新增,随签名状态持久化)
batch?: { id: string; members: number[]; jobs?: string[] };

// src/orchestrator.ts
runProject(project): Promise<void>;                 // 每个仓库一条 SerialQueue,按批串行
runBatch(project, members: number[]): Promise<void>; // 逐个合并 → 整批 stepDeploy / stepObserve
analysisFacts(mr: MergeRequest, state: PanelState): string[]; // 按单提供签名审批与检查事实
export function mergeJobOrder(lists: string[][]): string[];

// src/notify.ts
buildBatchMessage(kind: "done" | "failed", project, mrs: MessageContext[], detail, at): RobotMessage;
```

### 3. Contracts

- 成批:仓库内 `queued` 成员中最晚的 `approved.at + batchWindowMinutes` 到点后成批,成员按 `approved.at` 排序;未到点在本仓库上线线里 `sleep` 剩余时间后重新判断。
- 进行中的批(成员处于 `merging` / `deploying` / `observing`,或带 `mergeCommitSha` 的 `deferred`)优先跑完,期间不开新批;例外(核心解死锁):当全部在途成员同属单一批次、均处于合并后 `deferred` 且尚未点任何 job(`played` 为空、`pipelineId` 为空)时,允许吸收同仓新批准的 `queued` MR 合并并并入该批(`batch.members` 追加、`jobs` 重算并集并立即唤醒 `pre-deploy` 跑最新流水线),若无新单成功合并则原推迟批保持不动;已点过任一 job 时严守不吸收。
- `pre-deploy` 提示词区分两类配置下发方式:不随本次发布 job 自动 apply 的外部资源(如独立 ConfigMap、生产 DDL)必须在点 job 前到线上核实已生效;随发布 job 一并 apply 的 Deployment 清单改动(如合并提交已补齐的 `env`)只需核对最新合并提交与目标流水线已包含即可放行点 job,发布后再经 ACK 复核新副本生效。同时区分可核实真前置与只读沙箱不可直验的复用型外部权限/连通性:若本单无缺失新增 DDL 或独立配置,ACK 已确认复用的外部服务或存储基础配置存在且未关闭(可查 DMS/SLS 历史记录侧面佐证),且无负面证据与审批人暂停要求,则不得仅因无法直接证明外部接口远端授权、动态外部域名连通或已有 OSS 桶子前缀细粒度策略而推迟、等待、拦截或报失败,记入 `risks`/`postActions` 放行。
- 人工逃生阀与审批人恢复放行:审批人对话(`actorRole === "approver"`)在 `queued` / `deploying` / `deferred` 且已批准状态下额外注册 `release_fail`(经 `manualAbort` 执行)与 `release_reorder_jobs`(经 `guardedReorderJobs` 执行),可手动终止当前单/整批自动上线、清掉 `deferUntil`/`wait`/`recovery` 并立即唤醒同仓上线线释放队列(非审批人不可调用)。`deferred` 状态且已批准时注册 `release_resume`(经 `manualResume` 执行),将审批人恢复/豁免说明写入签名字段 `PanelState.resumed`(仅 `queued`/`merging`/`deploying` 保留,离开执行态由 `stamp` 自动清空)并通过 `analysisFacts` 透传给下一轮 `pre-merge`/`pre-deploy`,后续复查须遵守经核验审批人的放行决定,不得以同一非硬前置理由重复推迟。
- 发布顺序自愈(`release_reorder_jobs`):`pre-deploy` 阶段及审批人对话(`queued`/`deploying`/`deferred` 且已批准)开放 `release_reorder_jobs`,经 `guardedReorderJobs` 代码守卫校验——目标列表必须与当前已批准 job 集合完全一致(零增减、零重复)且已点击 job 保持在最前原位置(只重排未点 job),通过后原子更新 `batch.jobs` 与各成员 `jobs.selected` 相对顺序;`stepDeploy` 在 `pre-deploy` 返回后刷新 `jobs = batchJobs(after)`,`runBatch` 在集合未变化时保留已重排的 `batch.jobs`,使 `pre-deploy` 发现签批顺序违背组件依赖(如后端排在网关前)时可在同一轮自愈重排并直接 `release_play_jobs`,不再死等推迟或误导去只读值班台重签。
- 同会话串行防竞态:`Orchestrator` 通过 `sessionLaneOf(sessionId)` 串行化同一主会话的 `executeStageRun` 与人类对话(`handleHumanTurn` 在 `steer` 检查之后进入 `sessionLaneOf`,等在途 `pre-merge`/`pre-deploy`/`analyze` 写完最终状态后再读最新 MR 状态、注册 `release_resume`/`release_clear_block` 等工具并构造提示词),避免并发读到旧 `deploying` 状态漏注册恢复工具或覆盖 `activeTurns`。
- 拦截标准写在 `SYSTEM_PROMPT`(优先于 spec 里的「不放行」写法):只有数据损坏或丢失、生产在用功能不可用、因本 MR 改动直接引入或放宽校验导致按生产当前配置会泄露服务端密钥/内部令牌/他人凭据或越权或把敏感内容发给用户、源分支混入 test 提交或不能合并才 `release_block` / `level=block`;存量全站鉴权/网络/配置现状(如全局模拟登录开关、NodePort 边界、既有网关信任头等)只要本 MR 按现网统一鉴权与边界规范接入,不得仅因新增了可调接口就判为加重并拦截,记入 `warn` / `risks` / `postActions` 建议另提安全或运维单治理;存量公共链路行为同样不转嫁给业务 MR(本 MR 未修改的公共框架或上下游既有行为,如通用批次结果接口默认回显调用方入参、既有管理端/代理透传、既有轨迹落库等,以及调用方自身传入的临时签名下载地址经既有入参字段原样回显或代码注释/评审建议的额外脱敏加固,均不属于凭据泄露硬拦截,记入 `warn` / `risks` / `postActions`);前置条件缺失用 `release_defer`;其余写 warn、risks、postActions。私有 spec `general/block-policy.md` 给细则。
- 合并阶段对每个 `queued` 成员单独走原 `stepMerge`(test 检查、HEAD 守卫、pre-merge 阶段);拦截、退回、推迟、失败的成员清掉 `batch` 并从其余成员的 `batch.members` 移除。
- 全部合并后 `batch.jobs = mergeJobOrder(各成员 jobs.selected)`;`pipelineId`、`played`、`observeSince`、`deferUntil`、`status`、`result` 通过 `updateBatch` 写到每个成员。
- `done` / `failed` 多成员时只发一条 `buildBatchMessage`:成功 @全部提单人 + 审批人并附各成员发布后动作,失败只 @审批人;通知键写进每个成员 `notified`。失败只复盘一次。
- pre-merge 事实包含本单分析结论;批次阶段(pre-deploy、observe、诊断)事实包含全批每个成员的非 ok 检查项、风险、发布后动作,并附其它成员描述(`PromptInput.others`)。
- `analysisFacts` 仅在 `PAST_APPROVAL.has(state.status)`（`queued`、`merging`、`deploying`、`observing`、`deferred`、`done`、`failed`）且 `mr.sha` 非空、与 `state.analyzedSha`、`state.confirmed?.sha` 和 `state.approved?.sha` 全部一致时输出签名审批事实。已选 job 为空时显示「无」。实际合并和点 job 仍由原有守卫控制。
- 普通人工验收与兼容回归建议写入 `risks` 和 `postActions`。合并前和上线前提示将同一提交已获批准的普通风险视为已接受，保留复验提醒。批准不等于验收通过。三种等待工具的 `reason` 均要求结论前置、一句话写清核心卡点（不塞已通过项、SHA、流水线号或免责声明），具体待办与放行条件放可选 `recovery`。
- spec 仓库的 `sync` / `load` / `commitSpec` 经 `specLane` 串行,多条上线线并发时不会同时操作同一个 clone。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 批内某成员批准后 HEAD 变化 | 该成员退回 `pending_confirm` 并退出本批,其余成员照常 |
| 旧版面板在待确认、待审批、已拦截或已驳回时仍带 `approved` | 对话保留检查和风险，省略签名审批事实 |
| 已批准的提交只有待验描述、旧验收警告或缺少评论 | 复查时保留提示，禁止仅据此推迟、等待、拦截或报失败 |
| 生产必需的 DDL、配置、强制规则或经核验的审批人暂停要求仍待满足 | 逐单核实，必要时推迟。签名审批不豁免这些条件 |
| 批次开始执行后才批准的 MR | 不进入本批,本批结束后按窗口进入下一批 |
| 合并阶段中途重启 | 按 `batch.members` 恢复:已合并的不重复合并,仍 `queued` 的继续合并 |
| 点 job 阶段中途重启 | 已在 `played` 的 job 不重复点,继续点下一个 |
| 批内任一 job submit / verify 失败 | 整批停止,成员全部 `failed`,诊断相同,一条失败通知 |
| `batch.jobs` 含有任何成员都没批准的 job | `guardedPlay` 拒绝点击 |
| 成员 job 顺序冲突(`[a,b]` 与 `[b,a]`) | 丢弃成环约束,以先批准的为准 → `[a,b]` |

### 5. Scenarios and Examples

- Normal:`!2 [a]`、`!3 [a,b]` 在窗口内先后批准 → 合并 2、3 → `batch.jobs=[a,b]` → 点 a、b 各一次 → 两单 `done`,面板显示「同批上线:!2、!3」,群里一条汇总。
- Base/boundary:`batchWindowMinutes=0` 时批准即成批;单成员批与改造前的一单流程等价,面板不显示同批行。
- Incorrect use:每个 MR 各自走完整流程(同一组件重复打包、重复发布),或只用最后一个成员的合并提交判断流水线是否可点。
- Correct handling:按仓库成批,job 取并集只点一次;流水线逐个核对全批合并提交。
- 旧检查中同时有 PDF 真机验收建议和必需的生产 DDL 时，把两个 `warn` 都当成等待条件会卡住复查。正确做法是保留 PDF 复验提醒，并单独核实生产表结构。

### 6. Tests Required

- `__tests__/orchestrator.test.ts`「同仓合批(AC12)」:同批合并顺序与 `plays` 只含并集各一次、汇总通知一条、工单分别打标;HEAD 变化成员退出;下一批;窗口 `sleeps[0]` 等于剩余时间;两个仓库并行(一个卡在合并闸门时另一个 `done`);两阶段重启不重复合并 / 点击;整批失败只一条通知一次复盘;pre-merge 与 pre-deploy 提示含各成员 `分析检查` / `风险`。
- `mergeJobOrder`:保持先后关系、冲突以先批准为准、空列表。
- `__tests__/orchestrator.test.ts` 验证推迟到期、单 MR 和多 MR 的审批事实、空 job 列表、空 SHA、四处 SHA 失配与旧面板残留批准。验收建议与必需 DDL 并存时仍可因缺列推迟整批。
- `__tests__/panel.test.ts`:多成员显示同批行且 `batch` 往返签名不变,单成员不显示。
- `__tests__/misc.test.ts`:`batchWindowMinutes` 默认 3、允许 0、负数报错。

---

## Scenario: 仅合并不部署（mergeOnly）

### 1. Scope / Trigger

- Trigger: 纯 SQL 维护脚本、文档、注释或离线工具等无需触发任何服务 deploy job 的 prod MR；不能把“无需部署”与“分析失败/误漏选 job”混为一谈，也不能让提单人或审批人因 `jobs.selected` 为空而卡死在确认/批准阶段。

### 2. Signatures

```typescript
// src/panel.ts
PanelState.mergeOnly?: boolean;          // 缺省表示否;与 jobs.selected.length > 0 互斥
PanelTicks.mergeOnly: boolean | undefined; // 行尾键 `<!-- ra:merge-only -->`

// src/agent/tools.ts
AnalysisReport.mergeOnly?: boolean | undefined;

// src/orchestrator.ts
ReleaseOverview.mergeOnly?: boolean | undefined;
```

### 3. Contracts

- **显式区分而非静默放行空列表**：仅当 `state.jobs.selected.length > 0 || Boolean(state.mergeOnly)` 时，确认上线（`confirm`）和批准上线（`approve`）才放行；分析失败或未勾选任何项仍按原规则拒绝。
- **面板互斥切换**：`ra:merge-only` 权限与时机同调整 job（作者/白名单，`pending_confirm`/`pending_approval`，待审批阶段切换须退回待确认并清掉 `"approval"` 通知键）。从有 job 单勾选 `ra:merge-only` 自动清空已选 job；从 `mergeOnly` 直接勾选具体 job 自动退出 `mergeOnly`；同一次编辑既勾选 `ra:merge-only` 又新增具体 job 时整体拒绝。
- **分析上报强校验**：`release_report_analysis` 中 `mergeOnly=true` 与任一 `job.recommended=true` 同时出现时抛错；非拦截且仓库有可选 job 时，若 `mergeOnly` 不为 `true` 且 `selected` 为空，抛错要求模型显式传 `mergeOnly=true` 或至少推荐一个 job。对话重上报切到 `mergeOnly=true` 时清空旧 `jobs.selected`，绝不静默沿用旧选择。
- **合批隔离与合并后直达完成**：`runProject` 从 `queued` 按 `Boolean(state.mergeOnly)` 取连续前缀成批，避免仅合并不部署单与正常服务部署单混批。合并前仍走全部硬规则、祖先预检、跨仓前置依赖与 `pre-merge` 守卫（非 `analyze` 阶段对 `mergeOnly` 单向 `routeSpecs` 传空 `jobs` 避免注入无关部署 spec）。合并后在 `runBatch` 中仅当 `reconciled.status === "deploying" && jobs.length === 0 && merged.every(m => m.state.mergeOnly)` 时，跳过打包等待、`pre-deploy`、点 job、verify 与线上观察，直接进入 `done`、发通知（带 `postActions` 提醒）、**照常给关联工单打「已上线」标**，并唤醒跨仓下游单；崩溃重启后也能从 `deploying` 幂等收敛到 `done`。
- **钉钉与值班台**：卡片 `amount` 与群通知 `job:` 行显示 `仅合并不部署`；值班台对 `mergeOnly` 单展示 4 步进度（分析 → 确认 → 审批 → 合并）并在详情/历史标出 `仅合并不部署`。

### 4. Tests Required

- `__tests__/panel.test.ts`：`ra:merge-only` 渲染/解析/签名往返、同批横幅与旧面板兼容。
- `__tests__/transition.test.ts`：单向互斥切换、同次冲突拒绝、确认/批准/直接批准放行、取消后空选拦截、待审批回退与越权拒绝。
- `__tests__/orchestrator.test.ts`「仅合并不部署(mergeOnly)」：分析冲突与静默空选校验、钉钉确认/审批卡片点同意端到端直达 `done` 且照常打标、崩溃重启幂等收敛、与普通部署单合批隔离、对话切 `mergeOnly` 不回弹旧 job 及 `guardedClearBlock` 保留确认。
- `__tests__/status-page.test.ts`：`/api/state` 透出 `mergeOnly`。
