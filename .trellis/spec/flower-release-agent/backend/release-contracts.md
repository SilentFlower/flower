# Release Contracts

> 上线 agent 的可执行契约。改动合并、点 job、面板、沙箱或模型配置时先读本文件。

---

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

## Scenario: 面板状态签名与事件操作者鉴权

### 1. Scope / Trigger

- Trigger:状态写在组员可编辑的 MR 描述里,必须防止伪造批准。

### 2. Signatures

```typescript
encodeState(state: PanelState, key: string): string;          // `<base64url JSON>.<base64url HMAC-SHA256>`
decodeState(token: string, key: string): PanelState | undefined; // 签名不符或结构异常返回 undefined
readState(description: string, key: string): PanelState | undefined;
decide(state: PanelState | undefined, event: PanelEvent, context: DecideContext): Decision;
```

### 3. Contracts

- 标记:`<!-- release-agent:state:v1:<token> -->`,位于 `<!-- release-agent:panel:start:v1 -->` 与 `...:end:v1 -->` 之间;面板外的作者内容按原样保留(`extractPanel` / `replacePanel` 往返不变)。
- 勾选框行尾键:`<!-- ra:confirm -->`、`<!-- ra:approve -->`、`<!-- ra:reject -->`、`<!-- ra:recheck -->`、`<!-- ra:job:<name> -->`;只认键,不认可见文字。
- job 发布顺序:`release_report_analysis` 的 `jobs` 数组顺序即单 MR 的点击部署顺序(前一个 verify 通过才点下一个),编排层提取 `selected` 时去重保序;面板标题带 `<!-- ra:jobs:ordered -->` 标记,先按 `selected` 顺序渲染已选 job、再渲染未选 job,多于 1 个已选 job 时显式展示 `发布顺序:a → b`,阶段提示(`已选 job(按点击顺序)`)、审批事实、钉钉卡片、群通知与值班台统一使用 `→` 体现顺序。`transition.decide` 调整 job 时保留原顺序(不再按 `jobs.all` 字典序重写),新版面板支持作者/白名单调整行序(`pending_approval` 下调序退回 `pending_confirm`),旧版不含标记的面板仅在勾选变化时保序追加而不误判无关操作。
- 重新检查:`RECHECK_STATUSES = {blocked, rejected}` 且没有 `mergeCommitSha` 时才渲染 `ra:recheck`,并且总是渲染为未勾选(一次性动作);`blocked` 时允许 MR 作者、白名单成员与审批人勾选,`rejected` 时仅允许审批人勾选。`decide` 对审批人的勾选返回 `{kind: "analyze", result, recheck: true}`,对 `blocked` 状态作者/白名单的勾选返回 `{kind: "analyze", result, force: true}`(不带 `recheck`,避免分析期间审批人驳回时被覆盖);编排层把 `force` / `recheck` 分别记进 `forceAnalysis` / `recheckRequested` 后排分析。`analyze` 写回时,同一 `analyzedSha` 的 `rejected` 只有带 `recheck` 才被新分析覆盖(`blocked` 本来就会被覆盖)。推迟不在内:到点会自动重新检查,手动重查会与它并发。
- 勾选差异以本服务最近写入的状态为基准(缓存 → 改动前描述里的有效标记 → 当前描述),不以事件前描述为基准。
- 授权:确认 / 改 job 只认 `event.actorId === mr.authorId` 或 `config.confirmers` 里的人;批准 / 驳回 / `rejected` 状态重新检查只认 `config.approvers`;`blocked` 状态重新检查认 MR 作者、`config.confirmers` 与 `config.approvers`;机器人自身事件(`config.gitlab.botUserId`)直接丢弃;`X-Gitlab-Event-UUID` 去重。
- 合并前 `block()` 清除 `approved` 和批次信息。`guardedClearBlock()` 豁免时也清除旧面板残留的 `approved`。确认对应当前 SHA 且已选 job 时保留 `confirmed` 并转到 `pending_approval`，否则清除确认并转到 `pending_confirm`。豁免后须重新批准。
- 签名密钥 `RELEASE_STATE_KEY` 只在主容器。
- `persist` 写回前重新读取 MR 描述与标签,只替换面板部分;配置了 `statusUrl` 时,面板首行附带 `· [查看值班台](<statusUrl>/#mr/<短仓库名>_<iid>)`,未配置时不附带。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 既不是作者也不在 `config.confirmers` 里的人确认或改 job | 复位,结果行写原因;审批人不在白名单里同样被拒 |
| 白名单成员替作者确认 | `pending_approval`,`confirmed.userId` 记该成员;该成员同时是审批人时不发 `approval` 通知 |
| 审批人在 `pending_confirm` 直接勾批准 | 至少一个 job 且 `analyzedSha === headSha` 时直接 `queued`,`confirmed` 与 `approved` 都记审批人;`analyzedSha` 不等于 HEAD 时拒绝,等重新分析 |
| 非审批人批准 / 驳回 | 复位,结果行写原因 |
| `blocked` 时无关成员勾重新检查 | 复位,结果行写「只有 MR 作者、白名单成员或审批人可以重新检查」 |
| `rejected` 时非审批人勾重新检查 | 复位,结果行写「已驳回状态只有审批人可以重新检查」 |
| 不在 `blocked` / `rejected` 或已合并时伪造重新检查勾选 | 复位,结果行写「当前状态不能重新检查」 |
| 作者 / 白名单在 `blocked`、或审批人在 `blocked` / `rejected` 勾重新检查 | 结果行写「🔁 <角色>要求重新检查,正在按当前提交重新分析」,按当前提交重新分析;无拦截项时回到 `pending_confirm`(确认、批准清空) |
| 一次事件改了多项操作 | 整体拒绝 |
| 确认后改 job | 回到 `pending_confirm` |
| 状态标记被改动(签名失败) | 用基准状态重绘;重启后无有效标记时重新分析 |
| `features.execute=false` | 面板不渲染操作勾选框,任何勾选被拒绝;`persist` 不发群通知(只写面板和标签) |
| MR 为草稿 | `analyze` 直接返回,不写面板;转为正式 MR 后由定时对账补做分析 |

### 5. Scenarios and Examples

- Normal:作者勾 confirm → `pending_approval` 并 @审批人;审批人勾 approve → `queued`,记录 `approved.sha = mr.sha`。
- Base/boundary:作者与审批人是同一人时,两步都允许;`confirmers`(默认空)里的人可以替作者调整 job 和确认,批准仍只认审批人。
- 已批准的 MR 在合并前被拦截时，单 MR 复盘只接收拦截原因。合批复盘和人类对话通过 `analysisFacts` 按当前状态取审批事实。保留旧批准会让面板上的「批准上线」仍被勾选，导致再次勾选无法产生新事件。
- Boundary:合并前被 agent 拦截、外部条件或 spec 规则已更新时,作者、白名单成员或审批人勾重新检查 → 重新分析 → 无拦截项时回到待确认(审批人也可直接批准),不需要提单人推空提交;已驳回时仍仅审批人可原地重新检查。
- Incorrect use:读取描述里的 `approved` 字段就入队上线。
- Correct handling:只有真实批准事件产生 `enqueueRelease`;恢复时只信签名有效的标记。

### 6. Tests Required

- `__tests__/panel.test.ts`:伪造标记解码为 undefined;作者内容往返不变;只读试运行无操作勾选框。
- `__tests__/orchestrator.test.ts` 覆盖 `queued → blocked → release_clear_block → pending_approval`，断言复盘和对话省略签名审批、批准框复位、重新批准产生新事件且仅合并和部署一次。旧确认失效时作者可重新确认。
- `__tests__/transition.test.ts`:重新检查只在 `blocked` / `rejected` 且未合并时渲染且文案区分角色,审批人勾选返回带 `recheck` 的 analyze,`blocked` 时作者与白名单勾选返回带 `force` 的 analyze(无关成员被拒),`rejected` 时非审批人被拒,排队中的伪造勾选被拒;新提交返回「检测到新提交,正在重新分析」;既不是作者也不在白名单的确认和改 job 被拒、审批人不在白名单时代确认被拒、白名单审批人替作者确认且 `notify` 为空、白名单成员可改 job、非审批人批准被拒、多项操作拒绝、确认后改 job 回退、HEAD 变化不批准。
- `__tests__/orchestrator.test.ts`:用错误密钥伪造 `queued` 后 `merges` 为空;通知期间作者补充的描述被保留;「重新检查」已拦截时无关成员被拒、作者与审批人重查后回到 `pending_confirm` 且面板不再有重新检查,已驳回时作者被拒、审批人重查后同一提交的新分析覆盖驳回;对话 `release_recheck` 在 `blocked` 放行作者重跑、在 `rejected` 拒绝作者;提示词包含存量全局问题及存量公共链路回显/透传、调用方自传签名地址回显不转嫁拦截规则。

---

## Scenario: 沙箱凭据隔离

### 1. Scope / Trigger

- Trigger:agent 读取组员可控的 MR 内容并能执行命令;写凭据不能被命令读到。

### 2. Signatures

```typescript
startSandboxServer(options: { token: string; workspace: string; port: number; host?: string }): Promise<Server>;
createSandbox(baseUrl: string, token: string): Sandbox; // operations: bash / read / write / edit
```

HTTP(`Authorization: Bearer <SANDBOX_EXEC_TOKEN>`):`POST /exec {command, cwd, timeoutSeconds}`、`POST /fs/read|write|mkdir|access {path,...}`、`GET /healthz`。

### 3. Contracts

- 同一 Pod 两个容器,同一应用入口:`flower-release-agent serve`(写凭据)与 `flower-release-agent sandbox`(只读凭据),经 `127.0.0.1:4820` 通信,不共享 `/proc`。私有部署在基础镜像上各自叠加工具:沙箱叠加 aliyun-ops 只读脚本,主容器另加 Workbench(见下一节)。
- 阶段会话(见「阶段会话运行时与运行状态网页」)的工具是 pi 内置实现的 `AgentTool` 形态:`createBashTool` / `createReadTool` / `createWriteTool` / `createEditTool`,`cwd` 为沙箱工作区,`operations` 为 `createSandbox(...).operations`(bash 关闭 `exposeSessionEnvironment`),经 `tool(...)` 擦除泛型后与 `release_*` 一起交给运行时;没有其它工具,也不加载扩展、技能、模板或上下文文件。
- 超时约定与 pi 一致:`timeout` 单位为秒,超时抛 `timeout:<秒>`,中止抛 `aborted`。
- pi 的 bash 工具按 `ctx?.cwd || cwd` 取工作目录;运行时原生授权没有扩展上下文(`ctx` 为空),所以工具定义的 `cwd` 就是沙箱工作区,不需要再做会话目录映射(改造前用 pi-coding-agent 会话时必须映射,那时会话 cwd 是主容器目录)。
- spec 只经 `release_update_spec` 由主进程校验后提交;审批人等配置在只挂主容器的 ConfigMap。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 令牌不对 | 401 `unauthorized` |
| 命令 `cwd` 不在工作区 | 400 `bad_request` |
| 文件路径不在工作区 | 403 `path_outside_workspace` |
| 文件不存在 | 404,客户端还原为 `code=ENOENT` 的错误 |
| 命令超时 | 进程组 SIGKILL,客户端抛 `timeout:<秒>` |

### 5. Scenarios and Examples

- Normal:agent `bash` 执行 `git -C <repo> diff --stat ...`,命令在沙箱容器运行。
- Incorrect use:在主容器里只用 `spawnHook` 替换环境变量后执行 agent 命令——同 uid 仍能读 `/proc/1/environ`。
- Incorrect use:工具 `cwd` 用主容器目录(如改造前的 pi 会话 cwd)——bash 带着主容器路径转发,沙箱返回 400,agent 拿不到 diff(B3 部署时实际出现过)。
- Correct handling:命令和文件操作全部转发到沙箱容器。

### 6. Tests Required

- `__tests__/sandbox.test.ts`:错误令牌 401;超时抛 `timeout:1` 且保留已有输出;工作区外路径被拒;文件往返;`createBashTool` / `createWriteTool` / `createReadTool` 以工作区为 cwd 经真实沙箱服务执行,`pwd` 为工作区、文件落在工作区。
- 改动会话或工具后端时,用 `createRuntimeStageRunner` + 本机沙箱服务 + 真实模型跑一次集成验证:让 agent 用 bash 执行 `pwd` 并经 `release_report_result` 上报,输出应为工作区路径(单元测试用脚本化模型,覆盖不到真实模型按工具描述调用的行为)。
- 部署后:在沙箱容器执行 `env`、`cat /proc/1/environ` 拿不到 `GITLAB_BOT_TOKEN` / `DINGTALK_ROBOT_SECRET`。

---

## Scenario: 生产 ACK 只读查询(主容器 Workbench)

### 1. Scope / Trigger

- Trigger:生产 ACK 只有内网 APIServer,k3s 访问不到,只能经 Workbench 在 ACK Worker 上执行 kubectl;Workbench 能在生产节点上执行任意命令,不能交给沙箱里由模型驱动的命令。

### 2. Signatures

```typescript
// config.ts:未配置时不注册工具
interface AckConfig { script: string; cluster: string; namespaces: string[] }
// ack.ts
createAckReader(config: () => AckConfig | undefined, run?: CommandRunner): AckReader;
interface AckReader {
  get(query: { namespace: string; resource: string; name?: string }): Promise<string>;
  secretCheck(query: SecretCheckQuery): Promise<string>;
  rolloutSnapshot(namespace: string, deployment: string): Promise<{ replicas: number; pods: PodSummary[] }>; // 见「滚动发布卡 Pending 自动处理」
  deletePod(deletion: PodDeletion): Promise<void>;
}
summarizePod(item: unknown): PodSummary; // { name, phase, ready: "就绪/总数", restarts, images, createdAt, deleting, owner, reasons }
maskSensitive(value: unknown): unknown;
runCommand: CommandRunner; // 默认执行器:execFile + killSignal SIGINT
// agent/tools.ts:
//   StageHandlers.ackGet         → 工具 release_ack_get {namespace, resource, name?}
//   StageHandlers.ackSecretCheck → 工具 release_secret_check {left: SecretRef, right?: SecretRef}
//   SecretRef = { namespace, name, key, jsonPath?: string[] }(资源名用 name 而非 secret,避免值班台/SSE 被 maskSensitive 误打码)
```

执行:`python3 <script> get --cluster <cluster> --namespace <ns> --resource <r> [--name <n>] --format json --keep-status --via-workbench --workbench-timeout 90` 或 `python3 <script> secret-check --cluster <cluster> --left-namespace <ns> --left-secret <name> --left-key=<k> [--left-json-path=<seg> ...] [--right-...] --via-workbench --workbench-timeout 90`(key 与 jsonPath 用 `--flag=val` 传参以兼容 `-` 开头合法键名),`execFile` 不经 shell,超时 240 秒,超时用 `SIGINT` 中断。

### 3. Contracts

- `release_ack_get` 与 `release_secret_check` 在所有阶段注册,条件是 `deps.ack` 与 `config.ack` 同时存在;两者在编排层均视为只读处理函数(不置 `mutated`),并透传给 `ops_inspector` / `log_analyst` 只读子代理(不授予 `code_inspector`);配置热重读后白名单立即生效。
- 工具说明与读取器共用 `ACK_RESOURCES`，仅允许 `pods`、`deployments`、`replicasets`、`configmaps`、`secrets`、`services`、`ingresses`。命名空间必须在 `config.ack.namespaces`，资源名必须是 DNS 子域名。
- 子进程环境只传 `PATH`、`HOME`、`LANG`、`LC_ALL`、`TZ` 和 `ALIYUN_*`,不带 GitLab、钉钉等其它凭据。
- 输出先经 `maskSensitive`,凭据词为 pass / pwd / secret / token / credential / private / access_key / api_key / signature(不区分大小写):
  - env 项 `{name, value}` 中 name 含凭据词时 value 打码;以键名为键的字符串值(如 ConfigMap `data`)同样按键名打码;
  - 其它字符串值里的 `键: 值` / `键=值`(挂成文件的 YAML、properties、JDBC 参数、`-Dkey=value`)键含凭据词时值打码,值取引号内或到行尾、`,`、`;`、`&` 为止;
  - **纯环境变量占位符免打码**:在上述普通凭据赋值场景中,当值(去除外层空白与配对单/双引号后)严格匹配 `${NAME}`、`${NAME:}`、`${NAME:-}` 或 `$(NAME)` 且无非空默认值时原样保留,方便交叉核对 ConfigMap → Deployment `env` → `secretKeyRef` 引用链并区分硬编码字面量;带非空默认值(`${VAR:x}`)、混合拼接、裸 `$VAR` 或带尾注值一律继续打码为 `***`;Kubernetes `Secret` 先经 `sanitizeSecret` 收口为 `<REDACTED>` / `<EMPTY>`,绝不放行占位符;
  - 以 `{` / `[` 开头且能解析的字符串(如 `kubectl.kubernetes.io/last-applied-configuration` 注解,ack.py 不会去掉它)解析后递归打码;
  - 键只从词首匹配(`(?<![\w.-])`),证书、base64 等长串保持线性耗时;`valueFrom` 引用及已脱敏占位符 `<REDACTED>` / `<EMPTY>` 原样保留。
- 串行:同一个读取器同一时间只跑一个 ack.py(`get`、`secretCheck`、`rolloutSnapshot`、`deletePod` 共用同一 Promise 链,前一个失败不影响后一个)。每次查询都要经 Workbench 在同一台 Worker 上上传 KubeConfig、执行、清理,agent 一轮里并发发起多个查询时会排队超过 90 秒。
- 除 Ingress 和 Secret 外，带 `name` 返回完整资源。不带 `name` 的列表返回 `{namespace, resource, note, items}` 摘要:pods 用 `summarizePod`(未就绪原因取 status=False 的条件与容器 waiting/terminated 原因,每条 300 字);deployments 为 `{name, replicas, ready, updated, available, images, conditions: ["类型=状态(原因)"]}`;replicasets 为 `{name, replicas, ready, owner, revision, images}`;configmaps 只给 `{name, keys}`;secrets 列表只给 `{name, type?, keys}`(排序后的顶层键名);services 为 `{name, type, ports: ["端口/协议->目标端口"]}`。镜像去掉仓库地址只留 `名字:tag`。ack.py 列表输出是数组,也兼容 `{items: []}`。
- `secrets` 点查由 `ack.py` 与主容器 `sanitizeSecret` 双重脱敏:剔除 `kubectl.kubernetes.io/last-applied-configuration` 注解，普通键非空返回 `<REDACTED>`、空值返回 `<EMPTY>`，JSON 对象型键(如 `credentials.json`，排除 `.dockerconfigjson`/`tls.*`/`release` 等不透明键)在宿主进程内解码并保留嵌套键名，所有叶子值强制收口为 `<REDACTED>` 或 `<EMPTY>`，严禁任何明文密钥进入模型上下文、会话快照或无登录值班台。
- `release_secret_check({left, right?})` 仅接受白名单命名空间内非不透明 Secret 键引用(支持 1~6 级 `jsonPath` 数组定位 JSON 对象字段),绝不接受明文字面量参数:`ack.py secret-check` 在单次 Workbench/直连会话内去重拉取目标 Secret,在进程内存中完成解码、长度与空白/换行检测及常量时间 `hmac.compare_digest` 比对(`equal` 与去首尾空白 `trimmedEqual`,任一侧缺失或为空时 `comparable: false, equal: null` 以防空值误判隔离);主容器 `sanitizeSecretCheckResult` 仅按封闭白名单字段(布尔/非负整数/枚举 + 已校验引用)重建 JSON 输出,`activity.ts` 同时将 `release_secret_check` 纳入外部结果脱敏摘要边界。
- `release_ack_get({namespace: "prod", resource: "ingresses", name: "portal"})` 与列表每项均返回 `{name, ingressClassName?, hasLoadBalancerAddress, routes: [{host, path?, pathType?, service, port?}]}`。从 `spec.rules[].http.paths[]` 逐条关联规则域名与 `backend.service`。端口优先取去除首尾空白后的非空 `port.name`，其次取数字 `port.number`，两者都无效时省略。
- 类名取非空的 `spec.ingressClassName`。仅当 `status.loadBalancer.ingress[]` 有非空 `ip` 或 `hostname` 时，`hasLoadBalancerAddress` 为真。摘要排除实际负载均衡地址、注解、TLS 配置和证书引用。按请求路径和匹配类型核对目标 Service，多入口时用类名及地址报告情况辅助区分。这两个字段不能单独判定公网可达或入口废弃。
- **发版前**核实私有仓库随镜像分发的 `ack.py get --help` 支持 `--resource ingresses`。使用主容器实际运行身份和 ACK 临时 KubeConfig，在目标命名空间分别核验 RBAC 对 `ingresses.networking.k8s.io` 的 `get` 与 `list` 权限。用已知 Ingress 点查和列表比对摘要，验证 `--keep-status` 生效。
- 打码后文本超过 60000 字符截断并标注「已截断」(列表已是摘要,实际只会发生在单个大资源上)。
- 超时用 `SIGINT`:Python 抛 KeyboardInterrupt 并执行 finally,ack.py 才会删掉上传到 Worker 和留在本地的临时 KubeConfig(带客户端私钥,30 分钟有效);默认 SIGTERM 会直接退出、跳过清理。execFile 超时后先关掉子进程输出管道,清理阶段的输出收不到。
- 私有部署:主容器镜像 = 基础镜像 + aliyun-ops + Workbench 二进制 + CredentialsCmd 脚本(从 `ALIYUN_ACCESS_KEY_ID/SECRET` 环境变量输出 AK);入口脚本每次启动把 profile 模板复制到 `$HOME/.workbench/config.json`。沙箱镜像不含 Workbench。
- 提示词要求查 ACK 一律用 `release_ack_get`;spec 里写的 `ack.py get` 换成同样的命名空间、资源类型和资源名调用该工具。
- 观察阶段(PRD R25):只有拿到服务异常证据(新 Pod 起不来或反复重启、错误日志明显上升、核心接口报错)才 `ok=false`;ACK / SLS 查询失败、证据不全但部署校验已通过且已有证据无异常时 `ok=true`,summary 写明未核实项。提示词写明这条优先于 spec 的其它写法,`release_report_result` 的描述同步。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 未配置 `ack` | 不注册工具;直接调用读取器抛 `未配置生产 ACK 查询` |
| 命名空间不在白名单 | 抛错并列出可查命名空间,不执行命令 |
| 资源类型不在允许列表(如 `nodes`) | 抛错,不执行命令 |
| 资源名含空格、分号等 | 抛 `资源名不合法`,不执行命令 |
| 资源名为空字符串或全空白 | 按没传处理,返回命名空间列表摘要(模型列命名空间时常这样传) |
| Ingress 缺失域名、使用通配域名或没有后端 Service | 略过该路由。查不到唯一适用的入口时注明「入口未核实」 |
| `port: {name: "", number: 80}` 且未报告地址 | 摘要为 `port: 80`、`hasLoadBalancerAddress: false`，保留路由 |
| ack.py 非零退出 | 抛 `ACK 查询失败:<stderr/stdout 末尾 800 字>` |
| 超过 240 秒 | 发 SIGINT 等 ack.py 清理后退出,抛 `ACK 查询失败:超过 240 秒,已中断;…` |
| 输出不是 JSON | 抛 `ACK 查询没有返回合法 JSON` |
| 多个查询同时调用 | 依次执行;某个失败只影响它自己 |
| `release_secret_check` 传入不透明键(`.dockerconfigjson`/`tls.*`/`release`)或越界命名空间/非法键/超深 `jsonPath` | 抛错拒绝,不执行 `ack.py` |
| `release_secret_check` 任一侧 Secret/键缺失或为空/纯空白 | 返回结构化 `status` 且 `comparison.comparable=false, equal=null`,避免空值误判为「已独立隔离」 |
| `release_secret_check` 上游返回多余字段或非法状态枚举 | 主容器按封闭白名单字段重建丢弃未知字段;核心结构或枚举异常时抛 `ACK 密钥校验返回格式异常` |

### 5. Scenarios and Examples

- Normal:pre-merge 核实 chat 超时配置,agent 调 `release_ack_get {namespace: "xhgj-sprite", resource: "configmaps", name: "xiaoxian-runtime-env"}`,拿到打码后的 ConfigMap。
- Normal:核对服务间共享密钥一致性或 ESC/IQS 独立凭据隔离,agent 调 `release_secret_check {left: {namespace: "xhgj-sprite", name: "xiaoxian-knowledge-iqs", key: "hmac-secret"}, right: {namespace: "xhgj-sprite", name: "xiaoxian-knowledge-iqs", key: "esc-hmac-secret"}}`,零明文拿到字节长度、首尾空白/换行标记与 `equal`/`trimmedEqual`。
- 仓库清单的旧域名返回 503 时，先查线上 Ingress。旧域名的响应或入口未核实均不足以单独判定故障、推迟或拦截。
- Incorrect use:把 Workbench 装进沙箱镜像让 agent 在 bash 里跑 `ack.py --via-workbench`——agent 可以直接 `workbench exec` 在生产节点上执行任意命令。
- Incorrect use:沙箱里直接跑 `ack.py get`(不带 Workbench)——连内网 APIServer 超时,agent 只能推迟(2026-12-11 !1595 实际出现过)。
- Incorrect use:只按键名打码——挂成文件的配置和 last-applied 注解里的密码会原样进入模型上下文。
- Incorrect use:在 `release_secret_check` 工具入参或返回 JSON 里把 Secret 资源名字段命名为 `secret`——`status-page.ts` 与 `activity.ts` 会再过一遍 `maskSensitive`,导致所有值班台和 SSE 里的目标名称都被误打码成 `***`；必须命名为 `name`。
- Incorrect use:分项传参 `["--left-key", key]` 调 `ack.py secret-check`——以 `-` 开头的合法 K8s 键或 JSON 键会被 Python `argparse` 误判为选项而报退出码 2；必须使用 `--left-key=<k>` / `--left-json-path=<seg>`。
- Incorrect use:用默认 SIGTERM 中断超时的 ack.py——临时 KubeConfig 留在生产 Worker 的 `/tmp`。
- Incorrect use:列表原样返回再按 60000 字符截断——2026-12-11 !1595 观察阶段 `xhgj-sprite` 的 Pod 列表 72KB,截断成不完整 JSON;加上并发查询在 Worker 上排队超时,agent 拿不到 ACK 证据,按旧 spec 判了失败,实际 Deployment 1/1 Ready、Pod 无重启。
- Correct handling:Workbench 只在主容器,agent 只能经白名单工具读取;列表给摘要、查询串行,证据不全时如实写明而不判失败。

### 6. Tests Required

- `__tests__/ack.test.ts`:参数拼装与子进程环境裁剪(不含 `GITLAB_BOT_TOKEN`);越出白名单的命名空间 / 资源类型 / 资源名直接拒绝且不执行命令;未配置拒绝;空字符串资源名按列表处理;非 JSON 报错;单个资源超长截断;三个并发查询峰值为 1 且第一个失败不影响后两个;Pod 列表摘要(Pending 的调度原因、删除中、属主、镜像 tag)、Deployment 摘要(副本与条件)、ConfigMap 只给键名且值不出现、Secret 列表只给名称/类型/顶层键名且点查保留嵌套 JSON 键名与 `<REDACTED>`/`<EMPTY>` 同时剔除 `last-applied-configuration` 注解并兜底打码任何未脱敏叶子值;env 与 ConfigMap 打码且保留 `valueFrom` 与纯 `${VAR}`/`${VAR:}`/`${VAR:-}`/`$(VAR)` 占位符,同时对非空默认值、混合串、裸 `$VAR` 与字面量继续打码 `***`,且 Secret 资源值不放行占位符;挂成文件的配置(YAML、properties、JDBC、`-D`)逐处打码、普通行保留;last-applied 注解里的 JSON 递归打码;30 万字符长串 2 秒内完成;`secretCheck` 参数拼装(含重复 `jsonPath`)、越界/不透明键/非法路径拒绝、与 `get` 共用串行队列峰值 1、严格字段白名单重建过滤未知字段与伪造明文;`runCommand` 超时后子进程收到 SIGINT 并完成清理(用标记文件断言);配置解析与缺 `ack.namespaces` 报错。
- `__tests__/orchestrator.test.ts` 与 `__tests__/runtime-runner.test.ts`:未配置 `ack` 时不注册 `release_ack_get` 与 `release_secret_check`;配置后主会话与 `ops_inspector` / `log_analyst` 均注册并转发至主容器读取器,`code_inspector` 不注册;提示词核对入口查验与零明文密钥校验指引。
- `__tests__/status-page.test.ts`:覆盖 `release_secret_check` 的脱敏结果摘要与目标格式化展示。
- `xhgj-release-agent/skills/aliyun-ops/tests/test_secret_check.py`:覆盖等值/不等值、尾随换行(`equal=false, trimmedEqual=true`)、单侧检查、JSON 嵌套路径(含带点号键名)、404/`NotFound`、空值不可比、同 Secret 去重拉取、不透明键拒绝与零明文断言。
- `__tests__/ack.test.ts` 覆盖 Ingress 点查、两种列表形态、多域名与多后端、无确定入口、空白端口名、类名与地址报告标志、地址和超长注解排除及白名单校验。`__tests__/orchestrator.test.ts` 核对各角色的入口查验提示和工具说明。
- 部署后:主容器里 `release_ack_get` 能查到 `xhgj-sprite` 的 Deployment;沙箱容器里没有 `workbench` 命令。

---

## Scenario: 阶段会话运行时与运行状态网页

### 1. Scope / Trigger

- Trigger:A19(本人 2026-12-11 决定)阶段会话从 pi-coding-agent 会话 + `SessionManager.inMemory` 改为共享运行时 `@flower-ai/agent-runtime` 的原生授权;会话快照落盘并在 `/ui` 只读展示,跨运行时协议、存储、HTTP 与部署。

### 2. Signatures

```typescript
// agent/session.ts
interface StageRun { prompt: string; tools: AgentTool[]; timeoutMs: number; session: { project: string; iid: number; stage: string }; onBegin?: (sessionId: string) => void }
createRuntimeStageRunner(options: { sandbox; workspaceDir; store: FileSessionStore; activity?: ActivityHub; llm?: { model; streamFn }; now? }): StageRunner;
createModelStream(reasoning?: ThinkingLevel): RuntimeModelStream; // 按 model.api 调 pi-ai 各协议 streamSimple
// agent/tools.ts
tool<T>(definition: AgentTool<T>): AgentTool; createReleaseTools(handlers): AgentTool[];
// session-store.ts
sessionIdOf(project, iid, stage, at): string; // <sha1(仓库)[0..8]>-<iid>-<阶段>-<北京时间 yyyyMMddHHmmss>-<4 位随机 hex>
class FileSessionStore implements SessionStore { begin(meta); load; save; read(id); list(filter?, limit = 50); ids(); prune(maxAgeMs, now?) }
// activity.ts
summarizeToolResult(toolName, text[]): string; describeToolCall(toolName, args): string | undefined;
class ActivityHub { publishRuntime(meta, event); publishPanel(change); recent(); subscribe(listener) }
// orchestrator.ts
overview(): Promise<Array<{ project; releases: ReleaseOverview[] }>>; deps.activity?: Pick<ActivityHub, "publishPanel">
// status-page.ts / server.ts
createStatusPage(sources): (req, res) => Promise<boolean>; createReleaseServer({ webhookSecret, target, statusPage? })
```

HTTP(只读,内网域名,不加登录;A25 起页面在根路径,A26 起页面换成值班台,见下一节):`GET /`、`GET /api/overview`、`GET /api/sessions?project=&iid=&stage=&offset=&limit=`(`{ hasMore, sessions }`)、`GET /api/sessions/<id>`(`{ meta, systemPrompt, requests, transcript, toolDurations }`)、`GET /api/stream`(SSE);`/ui` 及其子路径、`/timeline` 302 到 `/`。

```typescript
// status-page.ts
buildTranscript(messages: readonly AgentMessage[]): TranscriptEntry[]; // prompt / assistant / tool / other
// agent/prompts.ts
redactMrDescriptions(prompt: string): string;
```

### 3. Contracts

- 原生授权:`createAgentRuntime({ host: "flower-release-agent", store, authorize })`,主体 `{ kind: "service", id: "release-agent" }`;授权给 `workspaceId = 仓库路径`、`model = buildHavefunModel(LLM_PROVIDER, LLM_MODEL)`、`streamFn = createModelStream(推理强度)`(显式 `apiKey = LLM_API_KEY`、`X-App-Source: release-agent`;`off` 时不传 reasoning;Gemini 的 `xhigh` 降为 `high`)、`tools = 沙箱四个工具 + 本阶段 release_*`、`systemPrompt = SYSTEM_PROMPT`(不拼 pi 默认系统提示,工具自带规则只有 `PI_*` 环境变量一条,已关闭)、`describeTool = describeToolCall`、`compaction = { auto: false }`(阶段会话很短,超窗说明输出异常)。
- 每次阶段运行一个运行时实例和一个新会话(各阶段不共享上下文,与改造前一致);实例随运行结束释放,常驻服务内存不随会话数增长。`submit` 后等 `terminal`;超时先 `cancelRunning`(已开始)或 `cancelQueued`,抛 `阶段会话超过 N 秒,已取消`;非 `succeeded` 抛 `阶段会话结束,状态 <status>:<失败说明>`;编排层照旧记日志并按"agent 未给出结论"处理。
- 存储:`<RELEASE_AGENT_STATE_DIR>/sessions/<sessionId>.json` 内容 `{ meta, snapshot }`,先写 `.<pid>.tmp` 再 rename,权限 0600;`begin` 登记的 meta 在首次保存时落盘,未登记保存抛 `会话 … 未登记`;会话 ID 只允许 `[A-Za-z0-9._-]`,读非法 ID 返回 undefined;`list(filter: { project?, iid?, stage? }, limit, offset)` 先按文件名筛仓库哈希、iid、阶段并按时间倒序取那一页再解析;启动时和每 24 小时删除修改时间超过 30 天的 `.json` / `.tmp`。
- 事件:`publishRuntime` 丢掉 `text_delta`,`tool_result.text` 换成 `[summarizeToolResult(...)]`;编排层 `persist` 在状态或结果行变化时 `publishPanel`;内存保留最近 500 条,订阅者抛错不影响其它订阅者。
- 脱敏(本人 2026-12-12 选定会话详情的展示边界):实时事件里 `release_*`(除 `release_ack_get`)结果原样截断到 2000 字,bash、读文件、`release_ack_get` 等打码后截断到 500 字;会话详情是 TUI 式完整对话:`systemPrompt` 原样,阶段提示经 `redactMrDescriptions` 从 MR 描述标题删到最后一个 `\n## 相关 spec`(描述里伪造的标题不生效,spec 索引随之隐藏),模型正文、推理(非空时)、工具参数经 `maskSensitive` 全量(正文上限 2 万字),工具结果打码后截断到 4000 字并标 `truncated`,每轮给模型名、`usage.input/output/cacheRead`、`stopReason`、`errorMessage`;概览不含 MR 描述和等待检查命令(只给原因与最晚时间);bash 展示目标为打码后的单行命令。
- 接口:概览缓存 15 秒;会话列表每页 50 条(上限 200),多取一条判断 `hasMore`;SSE 先补发 `recent()`,再推新事件,每 25 秒发 `: ping` 心跳并带 `X-Accel-Buffering: no`;非 GET 返回 405,`/api` 下未知路径 404。页面与静态资源见「运行状态网页 G」。
- 依赖:`@flower-ai/agent-runtime` 与工作区版本一致(当前 0.4.0,版本不一致时 npm 不会链接工作区包),另直接依赖 `@earendil-works/pi-agent-core` / `pi-ai` 1.6.0。
- 部署:镜像加入 `packages/agent-runtime`;私有仓库 `deploy.sh` 用 `git archive HEAD` 导出 release-agent 与依赖包构建(共享包里其它会话的未提交改动不会进镜像),release-agent 自己的路径有未提交改动时拒绝发布;ingress 开放 `/`(精确)、`/assets`(前缀)、`/api`(前缀)、`/ui`(前缀,跳转)、`/timeline`(旧地址跳转,可随 ingress 移除)与 `/hooks/gitlab`,`/healthz` 不对外。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 模型流报错 | 会话 `failed`,执行器抛错,编排层按未给结论处理 |
| 阶段超时 | 取消运行,会话 `cancelled`,执行器抛 `已取消` |
| 会话文件不存在 / ID 非法 | `GET /api/sessions/<id>` 404 |
| 写请求访问页面或 `/api` | 405 |
| 访问旧地址 `/ui*` | 302 到 `/` |
| SSE 客户端断开 | 取消订阅、停心跳 |
| 清理会话文件失败 | 只记日志 |

### 5. Scenarios and Examples

- Normal:观察阶段 agent 调 bash 查 SLS、调 `release_ack_get`、最后 `release_report_result`;实时动态依次出现「⏺ bash 命令」「⎿ bash 摘要」「结束 · 完成」;会话详情按轮展示「◆ 模型 ↑输入 ↓输出」、正文、「⏺ 工具(参数)」与「⎿ 结果」(长结果可展开)。
- Base/boundary:服务重启后实时动态清空,历史会话仍可在列表和详情里看到。
- Incorrect use:网页直接展示请求记录的 `input` 或不截断的工具结果——会把 MR 描述和大段生产查询数据暴露在不登录的页面上。
- Incorrect use:按第一个 `## 相关 spec` 截掉 MR 描述——组员在描述里写这个标题,后半段描述就会显示出来(测试实际发现)。
- Incorrect use:整个服务共用一个运行时实例——运行时会在内存里保留空闲会话(0.4.0 起默认最多 256 个,带完整消息),常驻服务白占内存;各阶段会话本来就互不复用。
- Correct handling:每次运行一个实例;详情去掉 MR 描述、打码并截断工具结果。

### 6. Tests Required

- `__tests__/runtime-runner.test.ts`:脚本化模型依次调 bash(经沙箱、cwd 为工作区)和 `release_report_result`(处理函数收到参数),快照带两步落盘、无临时文件、结论正文、bash 目标打码,实时事件含 started / tool_started / tool_result / terminal 且无 text_delta;模型失败抛 `状态 failed`;超时抛 `已取消`、快照为 `cancelled`。
- `__tests__/status-page.test.ts`:存储往返、未登记拒绝、非法 ID、按 MR 筛选与倒序、limit、30 天清理;摘要与展示目标打码;事件汇总丢正文、容量、订阅者隔离;根路径页面与 `/ui` 跳转、`/healthz` 和 `/hooks/gitlab` 交回其它路由、概览缓存、会话列表分页(`hasMore`、offset)与阶段筛选、会话详情(真实阶段提示含同批 MR 与描述里伪造的标题时描述原文和令牌、密码都不出现,用量与参数打码,结果截断到 4000 字)、其它角色与图片片段、404 / 405、SSE 补发与推送;`redactMrDescriptions` 无描述时原样。
- `__tests__/orchestrator.test.ts`:概览只给等待原因和最晚时间、不含检查命令;面板结果行变化推送。
- 集成:见「沙箱凭据隔离」的真实模型验证。上线后:打开 `https://release-agent.k3s.xhgjdev.com/`,下一张 MR 分析时实时动态出现工具步骤,会话详情可按轮查看模型调用。

---

## Scenario: 运行状态网页 G(值班台)

### 1. Scope / Trigger

- Trigger:A26(本人 2026-12-12 选定 Codex 设计稿 G1 值班台,去除时间线页,设计用到的数据全补,字体打包 Noto Sans SC)。跨面板状态 schema、编排层、文件存储、HTTP 与前端。

### 2. Signatures

```typescript
// panel.ts PanelState 新增(都是可选,旧状态照常解析)
since?: string;      // 进入当前状态的时间
mergedAt?: string;   // 守卫合并成功(或发现已被手工合并、恢复时确认已合并)的时间
evidence?: { sessionId: string; toolCallId: string }; // 拦截 / 失败 / 推迟的依据
// orchestrator.ts
interface ReleaseOverview { …; since?; confirmedAt?; approvedAt?; mergedAt?; observeSince?; approvers: string[]; analysis?: { summary; checks; risks; postActions }; evidence?; next: string }
nextStep(state, { author, approvers, project, observeMinutes }): string;
deps.archive?: Pick<FileReleaseArchive, "save">;
// release-archive.ts
class FileReleaseArchive { save(project, release, at?); list(maxAgeMs, now?): ArchivedRelease[]; prune(maxAgeMs, now?) }
// status-page.ts
summarizeSession(meta, snapshot): SessionSummary; turnTimes(snapshot): Array<{ startedAt; endedAt }>;
StatusSources { …; store: Pick<FileSessionStore, "list" | "read" | "ids">; archive?; uiDir? }
```

HTTP:`GET /` → `ui/index.html`(值班台),`GET /timeline` / `GET /ui*` → 302 `/`,`GET /assets/<path>` → `ui/assets/<path>`,`GET /api/state`;会话详情加 `summary` 与 `turns`。

### 3. Contracts

- `/api/state`(5 秒缓存,一次请求只取一次当前时间):`{ now, projects: string[], queue, releases, sessions }`。`releases` = 概览的单(`current: true`)+ 30 天快照里不在概览的单(`current: false`),同一 MR 以概览为准;`sessions` = 会话 ID 倒序、遇到超过 30 天的即停的摘要 `{ sessionId, project, iid, stage, startedAt, endedAt?, status: running|done|failed, failure?, model, turnCount, steps, calls: [{ id, name, turn, index, isError, done, ms?, hint }] }`;请求状态 queued / running / cancelling 为 running,succeeded 为 done,其余为 failed;已结束会话的摘要按 ID 缓存,文件被清理后丢弃。`hint` 取参数里 path / command / 命名空间加资源加名字 / name / reason / summary / at / jobs 的第一项,打码后截断到 120 字。
- 每轮时间 `turns`:开始取模型消息时间戳;结束取该轮工具里最早的 `step.startedAt`,没有工具取下一条消息时间戳或请求结束时间,不早于开始。
- `since`:persist 写回时,状态与写回前不同就记当前时间,相同则沿用。`evidence`:`runAgentStage` 把 `release_report_analysis` / `release_merge` / `release_play_jobs` / `release_block` / `release_fail` / `release_report_result` / `release_defer` / `release_defer_until` / `release_wait_until`(执行期间可能写出拦截、失败、推迟的工具)的执行包在 `AsyncLocalStorage` 的 `{ sessionId, toolCallId }` 里(会话 ID 来自执行器 `onBegin`),persist 写出 blocked / failed / deferred 时取该上下文(没有时沿用旧值);状态是其它值时清掉。分析阶段在会话结束后才组装状态写回,`runAgentStage` 返回最后一次上述调用,拦截项来自 agent 上报时用它作依据(合入过 test 等硬检查的拦截不带依据)。
- 上线单快照:`<状态目录>/releases/<仓库短哈希>-<iid>.json` = `{ project, updatedAt, release }`,persist 写回后与概览时写入,内容与上次相同不重写,写失败只记日志;清理与会话同周期(30 天)。
- 下一步说明 `next`:待确认「请<作者>在 GitLab MR 面板或钉钉卡片中确认分析结果。」;待审批「<审批人>可在 GitLab MR 面板或钉钉卡片中批准或驳回。」;已拦截提示推新提交或由作者、白名单成员、审批人在面板勾「重新检查」;推迟写等待条件与最晚时间或重新检查时间;观察写观察结束时刻;其余按状态给一句。审批人名单取配置 `approvers` 对应的成员名。值班台在单据处于重新分析中(会话运行在 `analyze` 阶段或面板结果行提示「正在…重新分析」且最近会话未失败)时以蓝色进行中样式展示,不再把进行中文案放进红色拦截框;确属已拦截且非重查中时直接展示 `block` 拦截原因。
- 静态资源:扩展名只允许 `.js` `.css` `.svg` `.woff2` `.txt`,每段路径只能是 `[A-Za-z0-9_-][A-Za-z0-9._-]*`;页面 `Cache-Control: no-store`,资源 `no-cache` 加内容哈希 ETag,`If-None-Match` 命中回 304;文件在进程内缓存(运行期间不变);目录缺省为编译产物上一级的 `ui/`,镜像需带上 `apps/release-agent/ui`。
- 前端:`data.js` 首次取到 `/api/state` 后才依次加载 `icons.js`、`view.js` 与 `app.js`;会话详情点开时才取;订阅 `/api/stream` 防抖 1.5 秒重取,另外每 30 秒重取;正在看的会话一并重取详情;输入框有焦点或对话框打开时推迟重绘。CSP:`default-src 'self'`、`connect-src 'self'`,不允许内联脚本。字体为 Noto Sans SC(GB2312 子集,字重 400–700)与 Noto Sans Mono 子集,OFL 许可随附,子集外的字回退到系统字体。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| `/assets` 下扩展名不在白名单、段以点开头、编码绕过 | 404 |
| 路径含 `..` | 规范化后不在 `/assets` 下,交回其它路由 |
| 资源未变化 | 304 |
| 构建 `/api/state` 失败 | 本次请求报错,不缓存失败结果 |
| 会话有、上线单没有(快照功能上线前的会话) | 前端补一个只有 MR 号、状态「未记录」的上线单 |
| 首次取数据失败 | 页面显示原因与「重试」链接 |

### 5. Scenarios and Examples

- Normal:审批人在合并前检查时 `release_block`;值班台「需要处理」第一条是它,进度停在「合并」,「追查原因」打开那次会话并选中 `release_block` 调用。
- Base/boundary:三个仓库都没有进行中的单时,值班台显示最近上线结果(来自 30 天快照与观察会话)。
- Incorrect use:页面脚本在数据到达前初始化——脚本里解构出的数组和当前时间都是空的,页面空白或报错。
- Correct handling:`data.js` 先取数据再加载页面脚本;刷新时数组原地替换,当前时间、筛选结果按需重算。
- Incorrect use:依据只按 MR 记在内存的全局变量里——分析线与上线线并行时会串到别的 MR。
- Correct handling:用 `AsyncLocalStorage` 随工具调用传递。

### 6. Tests Required

- `__tests__/status-page.test.ts`:值班台页面标题与 `no-store`、`/ui` 与 `/timeline` 旧地址 302 跳转到 `/`;资源类型、ETag 与 304、白名单外与穿越路径不下发;`/api/state` 合并概览与快照(概览为准)、会话摘要字段、不含令牌、5 秒缓存;会话详情 `turns`;`summarizeSession` 的 running / failed、结果状态、耗时、参数摘要打码截断;`turnTimes` 两种结束取法。
- `__tests__/orchestrator.test.ts`:`since` 随状态变化、`mergedAt`、快照内容(审批人、下一步说明、分析结果)与不重复写;`release_block` 记下 `{ sessionId, toolCallId }`,概览带出依据与下一步说明,重新检查回到待确认后清掉;分析带拦截项时依据记在 `release_report_analysis` 上。
- `__tests__/status-page.test.ts`(快照存储):同一 MR 覆盖写、保留期过滤与倒序、坏文件跳过、过期清理、目录不存在时为空。
- 前端:本地用样例数据起服务,经 Chrome 调试协议截图核对值班台、会话回放、会话历史、空闲页、手机尺寸,并触发一次刷新确认重绘不报错。上线后:打开根域名,下一张 MR 分析时页面自动出现新会话。

---

## Scenario: 等待条件与定时推迟

### 1. Scope / Trigger

- Trigger:PRD R17 给合并前、点 job 前阶段增加两个结论工具,改变推迟状态的字段和恢复逻辑(持久化状态 + 沙箱命令执行)。

### 2. Signatures

```typescript
// agent/tools.ts 的 StageHandlers，在 pre-merge、pre-deploy 和有权限的审批人对话中注册
defer?(minutes: number, reason: string, recovery?: string): Promise<string>; // 工具 release_defer
deferUntil?(input: { at: string; reason: string; recovery?: string | undefined }): Promise<string>; // 工具 release_defer_until
waitUntil?(input: { command: string; intervalMinutes: number; timeoutMinutes: number; reason: string; recovery?: string | undefined }): Promise<string>; // 工具 release_wait_until
// panel.ts
interface WaitCondition { command: string; intervalMinutes: number; deadline: string; reason: string }
PanelState.wait?: WaitCondition;
PanelState.recovery?: string; // 推迟期间的可选恢复条件/待办,离开 deferred 状态时清空
shortTime(at: string): string; // 北京时间 MM-DD HH:mm,resultLine 复用
```

### 3. Contracts

- 不新增状态:沿用 `deferred`,有 `wait` 时面板状态显示「⏳ 等待条件」;标签、对账恢复、合批语义(合并前只影响该 MR,合并后整批)与推迟一致,登记时发 `deferred` 通知。
- `pre-merge` 和 `pre-deploy` 共用 `WAIT_RULE`。必要条件有只读检查命令时用 `release_wait_until`，有指定时间时用 `release_defer_until`，其余用 `release_defer`。`reason` 只写一句话核心卡点（结论前置、20~60 字），具体待办或放行条件填在可选 `recovery`（压平换行、与 `reason` 重复时省略）；面板渲染为结果行下方单独一行 `> 恢复条件:...`，钉钉通知拆成两条要点，值班台诊断框分层展示并在存在 `evidence` 时直达推迟工具调用，离开 `deferred` 状态时由 `stamp` 自动清空。已合并且确实无法继续时才用 `release_fail`。
- `release_wait_until`:`command` trim 后非空、≤2000 字符;`intervalMinutes` 取整夹到 1~60;`timeoutMinutes` 取整夹到 [interval, 1440];`deferUntil = now + interval`(登记时刚确认过不满足),`deadline = now + timeout`。
- 到点(`dueAt`)后在沙箱 `exec(command, workspaceDir, 120)`;退出码 0 → 恢复为 `queued` / `deploying`,清 `wait`、`deferUntil` 与 `deferred` 通知键,结果行「▶️ 等待条件已满足」;非 0 且未过 `deadline` → 下次检查时间 `now + interval` 只记在内存 `nextWaitCheck`(不改 MR 描述,GitLab 每次改描述都会记一条系统备注);过了 `deadline` → `fail`,原因含退出码(超时写「超时」)和输出末尾 300 字。
- `dueAt = max(deferUntil, nextWaitCheck)`(有 `wait` 时);重启后内存丢失 → 按 `deferUntil` 立即检查一次。合并后的整批推迟按 `batch.members` 只检查、恢复一次。
- `release_defer_until`:`at` 必须可解析、晚于现在、不超过 72 小时;结果行「⏸️ 推迟到 MM-DD HH:mm:原因」,没有 `wait`,到点直接恢复。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| `at` 不可解析 | 抛 `at 不是合法时间,请用带时区的 ISO 8601,…`,模型修正后重调 |
| `at` 不晚于现在 / 超过 72 小时 | 抛 `at 必须晚于当前时间` / `最多推迟到 72 小时以后` |
| `command` 为空或超长 | 抛错,状态不变 |
| 检查命令非 0、未到最晚时间 | 状态与面板不变,内存记下次检查时间 |
| 检查命令非 0、已过最晚时间 | 上线失败,通知审批人,不合并 / 不点 job |
| 沙箱 exec 抛错 | 按退出码 -1 处理 |

### 5. Scenarios and Examples

- Normal:合并前发现长任务在跑,agent 调 `release_wait_until { command: "python3 … dms.py query …", intervalMinutes: 5, timeoutMinutes: 60 }`,5 分钟后命令退出 0,重新执行合并前阶段。
- Base/boundary:等待中服务重启,新进程对账时立即检查一次,不满足再按间隔检查。
- Incorrect use:每次检查都把下次检查时间写回面板——MR 活动里每隔几分钟刷一条「修改了描述」。
- Correct handling:下次检查时间只放内存,面板只记登记时确定的 `wait`。

### 6. Tests Required

- `__tests__/orchestrator.test.ts`「等待与定时(R17)」:未满足按间隔再查且面板不变、满足后合并上线、新实例从面板恢复并立即检查;超过最晚时间失败并 @审批人、不合并;点 job 前登记后整批推迟、不重复合并、满足后点 job;`release_defer_until` 三种非法时间各自报错、到点前不执行、到点后上线。

---

## Scenario: 滚动发布卡 Pending 自动处理

### 1. Scope / Trigger

- Trigger:PRD R18 在主容器开放唯一的生产写操作(删 Pod),跨 flower 编排、ack.ts、私有仓库 ack.py 与部署清单。

### 2. Signatures

```typescript
// config.ts(release-agent.json,缺省 [])
interface RolloutRecoveryConfig { project: string; job: string; namespace: string; deployment: string; pendingMinutes: number /* 缺省 2,须为正整数 */ }
// ack.ts
interface PodSummary { name; phase; ready: "就绪/总数"; restarts; images; createdAt; deleting; owner?: "ReplicaSet/<名>"; reasons }
interface PodDeletion { namespace; deployment; pod; marker; pendingMinutes }
// panel.ts
interface RolloutRecord { deployment: string; deleted: Array<{ pod: string; pending: string; at: string }> }
PanelState.rollout?: RolloutRecord;
// orchestrator.ts(纯函数)
planRolloutRecovery(input: { deployment; replicas; pods: PodSummary[]; marker; pendingMinutes; deleted; now }): { pod: string; pending: string } | undefined;
```

```bash
# 私有仓库 aliyun-ops(只走 Workbench,默认预览,--yes 执行)
ack.py delete-pod --cluster C --namespace NS --deployment D --pod P --new-image-marker <7~40 位十六进制> [--pending-minutes 2] [--yes] [--workbench-timeout 90]
```

### 3. Contracts

- 触发:`waitForDeploy` 等的 job 命中 `config.rolloutRecovery`(同仓库、同 job)且配置了 `ack` 时,每次轮询在判定 verify 未结束后调用 `recoverRollout`。`marker` = 实际点 job 的流水线提交前 8 位(在 `listPipelines` 里按 `pipelineId` 找;找不到退回本批最后一个合并提交)。
- `rolloutSnapshot`:经同一串行队列先 `get deployments <name>` 取 `spec.replicas`(缺省 1),再列命名空间 Pod 并 `summarizePod`;命名空间须在 `config.ack.namespaces`。
- `planRolloutRecovery` 全部满足才返回:只看属主匹配 `^ReplicaSet/<deployment>-[a-z0-9]+$` 的 Pod(`xxx-v3` 不算);镜像含 `marker` 为新 Pod;有新 Pod `Pending` 且未删除、创建超过 `pendingMinutes`;有 `Running` 未删除的旧 Pod;没有正在删除的旧 Pod;`deleted.length < replicas - 1`(单副本从不删);上一条记录的 `pending` Pod 已是 `Running`。删创建最早的旧 Pod,`pending` 取创建最早的卡住新 Pod。
- 先记账再删:`updateBatch` 写入 `rollout`(deployment 不同则从空开始)与结果行「🔁 新 Pod X Pending 超过 N 分钟,已自动删除旧 Pod Y」,再 `deletePod`(`ack.py delete-pod … --yes --workbench-timeout 90`);成功后以文字通知审批人(`buildMessage("rollout")`,不标 actionable)。面板常驻每条记录一行「> 🔁 MM-DD HH:mm 新 Pod X 一直 Pending,已自动删除旧 Pod Y」。
- `ack.py delete-pod`:必须配置 `ALIYUN_ACK_WRITE_NAMESPACES` 且命名空间在内(其它写命令白名单为空时不限,删 Pod 不行);按 Deployment `matchLabels` 列 Pod 与 ReplicaSet,`plan_pod_deletion` 校验 Pod 沿 ReplicaSet 的 ownerReferences 属于该 Deployment、未在删除、镜像不含 marker、存在 Pending 超时的新 Pod;通过后 `kubectl delete pod --wait=false`。
- 部署:主容器 `ALIYUN_ACK_WRITE_NAMESPACES=xhgj-ai`,沙箱为不存在的 `release-agent-no-write` 且没有 Workbench;agent 没有任何删除入口。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| job 未登记 / 未配置 `ack` | 不读现场、不删 |
| 读取现场失败 | 只记日志,继续等 verify(不改描述) |
| 判定不满足 | 不做任何处理 |
| `deletePod` 失败(含 ack.py 四重校验拒绝) | 保留记账、不再重试,结果行「⚠️ … 自动删除旧 Pod Y 失败:原因;继续等部署校验,超时按失败处理」,不发通知 |

---

## Scenario: 主协调持久会话、只读子代理与双入口分级对话纠偏

### 1. Scope / Trigger

- Trigger:单张 MR 跨阶段（`analyze` / `pre-merge` / `pre-deploy` / `observe` / `retro` / `chat`）复用同一持久主会话、按需派发只读子代理隔离重度调研、并支持通过 GitLab MR 评论（`Note Hook`）与钉钉群 `@上线助手`（Stream 机器人消息）分级对话纠偏。

### 2. Signatures

```typescript
// src/agent/session.ts
export interface ReleaseRuntime {
	run: StageRunner;
	steer(sessionId: string, input: string): Promise<boolean>;
	isActive(sessionId: string): boolean;
	shutdown(graceMs?: number): Promise<void>;
}
export function createReleaseRuntime(options: ...): ReleaseRuntime;

// src/panel.ts
PanelState.sessionId?: string;
PanelState.playedPipelines?: Record<string, number>;

// src/checks.ts
prepareRepo(sandbox: Sandbox, ref: RepoRef, mrIid?: number | number[]): Promise<void>;
listUniqueCommits(sandbox: Sandbox, ref: RepoRef, sha: string): Promise<string[]>;
isUnmergedAncestor(sandbox: Sandbox, ref: RepoRef, ancestorSha: string, descendantSha: string): Promise<boolean>;

// src/session-store.ts
recordRequest(sessionId: string, requestId: string, requestMeta: RequestMeta, batch?: number[] | { batchId?: string; batchIids?: number[] }): void;
findBatchSession(project: string, batchId: string, batchIids: number[]): Promise<SessionFile | undefined>;
readSubagent(parentSessionId: string, childId: string): Promise<SubagentSessionFile | undefined>;
stat(sessionId: string): Promise<number | undefined>;

// src/dingtalk-app.ts
export const BOT_MESSAGE_TOPIC = "/v1.0/im/bot/messages/get";
export interface BotMessage { messageId; senderStaffId; senderNick; conversationId; conversationType; text; robotCode?; }

// src/events.ts
parseNoteEvent(payload: unknown): NoteEvent | undefined;
extractCommandMention(body: string, botUsername?: string): string | undefined;
parseMrReference(text: string): MrReference | undefined;

// src/orchestrator.ts
reconcileBatchMembers(members: BatchMember[], jobs: string[]): BatchReconcileResult;
onNoteEvent(payload: unknown, uuid: string): Promise<void>;
onBotMessage(message: BotMessage): Promise<void>;
shutdown(graceMs?: number): Promise<void>;
```

### 3. Contracts

- **常驻单例与子代理边界**：
  - 进程内单一 `createAgentRuntime`（`sessionCache: { maxIdleSessions: 64, idleTtlMs: 30min }`），主会话与子代理统一开启 `compaction: { auto: true, threshold: 0.5 }`，同一 `sessionId` 在运行时入口按序串行；
  - 主会话沙箱仅保留只读 `bash` 与 `read`（彻底移除 `write` / `edit`）；
  - 主会话开放 3 个只读子代理角色（`code_inspector`、`ops_inspector`、`log_analyst`），沿用主模型（不新增子模型配置），仅开放 `foreground` / `async` 模式且 `fork: false`；子会话按角色授最小权限（`code_inspector` 仅 `bash`/`read`，`ops_inspector`/`log_analyst` 额外开放 `release_ack_get`），**严禁授予任何状态写工具**且不能再派子代理；
  - 子会话快照落盘在 `<sessionsDir>/subagents/<childId>.json`，`readSubagent(parentId, childId)` 强校验 `meta.parent.sessionId === parentId`；`prune()` 同步清理超 30 天的子会话文件。
- **跨阶段持久会话、多 MR 独立合批会话与可靠性**：
  - 首次 `analyze` 创建 `<hash>-<iid>-release-<ts>-<rand>` 写入 `PanelState.sessionId`，后续单 MR 阶段与人类对话续跑同一会话；
  - 多 MR 合批合并收敛规则：`runBatch` 先对全部 `merging` 成员执行 `recoverMerge`，再执行合并前双向依赖预检与按批准顺序逐个合并；最终已合并成员为 0 时直接退出，为 1 时继续沿用该 MR 自身 `release` 会话（不建 `batch` 会话），**仅当 ≥2 个已合并成员时**复用常驻运行时创建独立 `batch` 会话（`<hash>-<iids[0]>-batch-<ts>-<rand>`）贯通 `pre-deploy` → `observe` → 批次 `retro`，重启后按完整 `(project, batchId, batchIids)` 三元组在 `FileSessionStore.findBatchSession` 精确找回（磁盘缺失时干净新建）；
  - **合并前双向依赖预检与未合入祖先强守卫**：在首个 `stepMerge` 前扫描本仓全部 `opened` 未合并 MR（按 `approved.sha ?? mr.sha`），预检拉取列表或 `isUnmergedAncestor` 异常时 **fail-closed 自动推迟 2 分钟重检**（绝不吞错放行）；若某 queued MR 严格包含其它未合入祖先 MR（`isUnmergedAncestor`），保留批准顺序不重排，按祖先状态分流——祖先仍在途（`queued`/`merging`/`deploying`/`observing`/`deferred`）则 `defer` 退出本批，祖先已停等待人工处理（`blocked`/`rejected`/`failed`/`pending_*`/未分析）则直接 `block`（防止无限推迟刷屏或偷带未放行提交进 `prod`）；仅共享未合入提交（互不为祖先）或重叠改动路径仅作为 `pre-merge` 复查提示，不硬拦截；
  - **逐 job 跨流水线对账与冲突暂停**：`PanelState` 保留 `played` 并新增可选 `playedPipelines?: Record<string, number>`（旧版无该字段的多 job 状态仅将标量 `pipelineId` 归属最后已点 job，平滑升级不误杀）；部署前与 `guardedPlay` 内均对全部合并成员执行 `reconcileBatchMembers` + GitLab `childJobs` 实查核验，按各 job 自身记录的流水线检查 verify 避免新流水线导致重复点 job；局部写中断无冲突时补齐落后成员（终态补齐不重复发通知/不重复观察，`done` 终态顺带幂等补打关联工单标签），若出现不同非空 `batchId`、同 job 不同 `jobId`/不同 `pipelineId`、`done`/`failed` 冲突、`deferred`/`deploying` 状态分裂或 GitLab 核验不匹配，立即暂停/标失败并通知审批人；`runProject` 遇到同批部分 `deferred` 与非 `deferred` 分裂时直接交给 `runBatch` 收敛，杜绝 0ms 定时器空转；
  - **对话与值班台隔离**：MR 人类对话始终留在各自 `release` 会话中，仅在所属多 MR 合批时注入只读合批进度摘要，绝不把单 MR 私有对话灌入 `batch` 会话；值班台对 `stage === "batch"` 会话按 `(projectPath, batchId, mrIid)` 完整三元组关联到全部成员供「追查原因」跳转，普通单 MR 会话严格按 `(projectPath, mrIid)` 隔离；
  - 分析线按仓库路径隔离（`analysisLanes`），A 仓不阻塞 B 仓；阶段无副作用遇瞬态模型/网络异常自动重试 1 次（已发生任何写/外呼副作用绝不重试）；`SIGINT`/`SIGTERM` 停新入口后调用 `orchestrator.shutdown(25_000)` 等待在途会话收尾落盘。
- **双入口分级对话纠偏**：
  - 身份仅信任 GitLab Webhook `user.id` 与钉钉 Stream `senderStaffId`（经 `config.members` 映射）；钉钉群消息先立刻回执 200 OK 再异步处理，群聊只放行 `config.dingtalkApp.openConversationId`；
  - GitLab 仅响应非系统 MR 评论且显式包含 `/ra`、`/release-agent`、`@上线助手`、`@release-agent` 或 `@<botUsername>`，忽略机器人自身；
  - 分级工具边界：`member` 仅 `release_reply`；`author`/`confirmer` 仅只读追问、补充分析、`blocked` 状态触发完整重跑（`release_recheck`，同提交 `rejected` 仍由代码守卫拒绝）与新提交复查（**代码守卫仍禁止在同一 SHA 上借 `release_report_analysis` 直接解除 `blocked` 状态**）；`approver` 额外可调用 `release_clear_block`（豁免非硬拦截）、`rejected` 状态 `release_recheck`、`release_resume`、`release_defer*`、`release_wait_until`、`release_update_spec`；**任何角色在对话轮次均绝不注入 `release_merge` 与 `release_play_jobs`**；
  - `guardedClearBlock` 硬守卫：复核 MR 为 `opened`、非草稿、`mr.sha === state.analyzedSha`、未合入 `test` 分支、无合并冲突，任一硬规则失败即拒；通过后把原 `block` 项降级为带 `[审批人 <姓名> 已豁免]` 的 `warn` 并流转到 `pending_confirm` / `pending_approval`；
  - 运行中 `steer` 插话：仅允许向 `analyze`/`observe`/`retro`（作者/白名单/审批人）或同级/低级 `chat` 轮次插话，**绝不向 `pre-merge` / `pre-deploy` 轮次插话**。
- **值班台可观测**：
  - `status-page.ts` 按文件 `mtimeMs` + `ActivityHub` 运行事件实时失效持久会话摘要缓存；新增 `GET /api/sessions/<id>/subagents/<childId>` 只读接口，同样执行归属校验、`redactMrDescriptions`、`maskSensitive` 与 4000 字工具结果截断。

### 4. Tests Required

- `__tests__/runtime-runner.test.ts`：常驻单例跨阶段续跑、收掉 `write`/`edit`、派发只读子代理（工具边界与沿用主模型）、子会话落盘与归属校验、运行中 `steer`、超时/落盘故障兜底与 `shutdown`；
- `__tests__/orchestrator.test.ts`：单 MR 跨阶段复用 `PanelState.sessionId`、按仓并发分析、无副作用瞬态重试（有副作用不重试）、GitLab/钉钉双入口路由与分级权限、`guardedClearBlock` 硬规则拒豁免、安全 `steer` 边界；
- `__tests__/status-page.test.ts`：持久会话追加阶段后 `/api/state` 缓存实时失效、阶段切片摘要、`GET /api/sessions/<id>/subagents/<childId>` 归属校验与打码截断、`prune` 清理过期子会话；
- `__tests__/misc.test.ts` & `__tests__/dingtalk-app.test.ts`：`Note Hook` 解析与 HTTP 分发、唤醒词与 MR 引用解析、钉钉同连接订阅 `BOT_MESSAGE_TOPIC` 与即时回执。
| 进程在记账后、删除前中断 | 重启后按记录判定为已删,宁可少删 |
| ack.py:未配置写白名单 / 命名空间不在内 / 标记非十六进制 / 分钟数 < 1 | 抛 AckError,不执行 |

### 5. Scenarios and Examples

- Normal:上线 workflow,新 Pod `new-1` 调度不上 2 分钟,删除最早的旧 Pod `old-1`,新 Pod 调度成功,verify 通过;面板留一行删除记录,审批人收到文字通知。
- Base/boundary:2 副本已删 1 个、另一个新 Pod 仍 Pending → 不再删,等 verify 超时按失败诊断。
- Incorrect use:按名字前缀 `ai-xhgj-workflow-` 判断归属——会把 `ai-xhgj-workflow-v3` 的 Pod 当成目标。
- Correct handling:编排层按 `<deployment>-<hash>` 判定,ack.py 再沿 ownerReferences 核对 Deployment 名。

### 6. Tests Required

- `__tests__/orchestrator.test.ts`「滚动发布卡 Pending 判定」:删最早旧 Pod;未到分钟数 / 没有 Pending / 没有在跑的旧 Pod 不处理;上一次的新 Pod 未 Running 不删第二个;累计不超过副本数减一、单副本不删;有旧 Pod 删除中不处理;`-v3` 的 Pod 不算。
- 同文件「滚动发布卡 Pending 自动处理(R18)」:登记 job 删一次、面板记录与常驻行、通知审批人、第二次轮询按记录不再删;未登记 job 不读现场;读取失败照常完成;删除失败保留记录、写失败结果行、不通知。
- 私有仓库 `skills/aliyun-ops/tests/test_delete_pod.py`:四重校验各自拒绝、同前缀 Deployment 不算归属也不触发、未配置写白名单 / 命名空间不在内 / 标记 / 分钟数校验。
- 上线后:下一次 workflow 发布观察;没有 Pending 时确认不做任何处理。

---

## Scenario: prod 流水线判定

### 1. Scope / Trigger

- Trigger:依赖部署模板的父子流水线结构(plan-pipeline 生成子流水线);判定错误会让每单误判失败或在旧流水线点 job。

### 2. Signatures

```typescript
packageState(jobs: Job[], selected: string[]): { kind: "waiting" } | { kind: "ready" } | { kind: "failed"; reason: string; failedJob?: Job | undefined };
deployState(jobs: Job[], selected: string[]): { kind: "waiting" } | { kind: "done" } | { kind: "failed"; jobs: string[] };
latestJobsByName(jobs: Job[]): Job[];
isTransientPackageError(trace: string): boolean;
verifyJobName(submitJob: string): string; // deploy-submit- → deploy-verify-,FC 同样适用
findTestMerges(sandbox: Sandbox, ref: RepoRef, sha: string): Promise<string[]>;
```

### 3. Contracts

- 合并后父流水线先跑 `plan-pipeline`,桥接 job 生成子流水线前 `getDownstreamPipelineId` 返回 undefined;子流水线 job 为空时 `packageState` 必须返回 `waiting`。
- `packageState` 与 `deployState` 均先按 `latestJobsByName` 对同名 job 保留最大 `id`,避免 GitLab 返回历史 retried 失败 job 干扰最新状态判定。
- 子流水线已有 job 但缺少选中的 job → `failed`;package / build 阶段 failed/canceled → `failed`(并透出 `failedJob`);打包/构建 job 正在运行或等待期间下游目标 job 短暂呈 `skipped` 按 `waiting` 处理;submit `manual` / `running` / `success` → 就绪。
- `deployState`:submit 或 verify `failed`/`canceled` → failed;verify `success` 才算完成。
- 合入过 test 的判定:`git rev-list origin/<target>..<sha>` 与 `git rev-list --first-parent origin/<test> ^origin/<target>` 有交集;依赖仓库 `merge_method=merge`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 子流水线未生成 / job 为空 | 等待,直到打包超时(默认 30 分钟) |
| 选中 job 不在已生成的子流水线 | 失败 |
| 源分支 merge 过 test 或从 test 拉出 | 分析与合并前都拦截,列出 test 上的提交 |
| 功能分支本身合入过 test | 不拦截(提交只在 test 第二父链) |

### 5. Scenarios and Examples

- Normal:合并后前几次轮询子流水线不存在 → 等待 → job 出现且 submit 为 `manual` → 就绪。
- Incorrect use:把空 job 列表当成"流水线里没有 job"直接判失败。
- Correct handling:空列表等待,非空且缺 job 才失败。

### 6. Tests Required

- `__tests__/checks.test.ts`:真实 git 仓库覆盖干净分支、已合入 test 的功能分支、merge 过 test、从 test 拉出四种情况;`packageState` 空列表等待、缺 job 失败;`verifyJobName` 覆盖 FC。
- `__tests__/orchestrator.test.ts`:子流水线延迟 3 轮出现后仍正常上线。

---

## Scenario: 模型配置与启动期校验

### 1. Scope / Trigger

- Trigger:模型配置错误若只在阶段运行时暴露,会被当作"agent 未给出结论",服务看似健康。

### 2. Signatures

```typescript
resolveModelConfig(): { provider: string; modelId: string; thinkingLevel: ModelThinkingLevel };
```

### 3. Contracts

- `serve()` 启动时调用 `resolveModelConfig()`,失败即退出。
- 依次使用 `getDefaultModel()`(`LLM_PROVIDER` / `LLM_MODEL` 与协议匹配)、`buildHavefunModel()`(`LLM_BASE_URL`)、`LLM_API_KEY` 必填、`getDefaultReasoningEffort(modelId)`(`LLM_REASONING_EFFORT` 或模型默认)。
- 阶段会话把 `thinkingLevel` 显式传给 `resolveCliModel` 与 `createAgentSessionFromServices`,不落到 pi 内置默认。

主容器环境变量:

| 变量 | 必填 | 说明 |
|------|------|------|
| `GITLAB_BOT_TOKEN` | 是 | 机器人写令牌 |
| `GITLAB_WEBHOOK_SECRET` | 是 | 校验 `X-Gitlab-Token` |
| `RELEASE_STATE_KEY` | 是 | 状态标记签名 |
| `DINGTALK_APP_CLIENT_ID` / `DINGTALK_APP_CLIENT_SECRET` | 否 | 钉钉企业内部应用:卡片和全部群通知(配合 `config.dingtalkApp`) |
| `DINGTALK_ROBOT_WEBHOOK` / `DINGTALK_ROBOT_SECRET` | 否 | 自定义机器人,只在没有企业内部应用时发群通知;两种至少配一种 |
| `SANDBOX_EXEC_TOKEN` | 是 | 沙箱共享令牌 |
| `LLM_PROVIDER` / `LLM_MODEL` / `LLM_BASE_URL` / `LLM_API_KEY` | 是 | 模型 |
| `LLM_REASONING_EFFORT` | 否 | 推理强度 |
| `SANDBOX_URL` / `RELEASE_AGENT_CONFIG` / `RELEASE_AGENT_STATE_DIR` / `SANDBOX_WORKSPACE` / `PORT` | 否 | 默认 `http://127.0.0.1:4820` / `/etc/release-agent/release-agent.json` / `/var/lib/release-agent` / `/workspace` / `3000` |

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 缺 `LLM_PROVIDER` 或非法值 | 启动失败,提示合法值 |
| 缺 `LLM_BASE_URL` / `LLM_API_KEY` | 启动失败 |
| 配置文件改坏 | 保留上一份有效配置并告警(首次加载失败则启动失败) |
| 企业内部应用和自定义机器人都没配 | `selectNotifier` 抛 `群通知未配置`,启动失败 |

### 5. Scenarios and Examples

- Normal:`LLM_REASONING_EFFORT=low` → 会话推理强度 low,启动日志打印模型与推理强度。
- Incorrect use:每个阶段才调用 `getDefaultModel()`,异常被吞成"agent 未给出分析"。
- Correct handling:启动期校验,阶段内复用同一解析函数。

### 6. Tests Required

- `__tests__/model-config.test.ts`:推理强度取 env;缺 `LLM_PROVIDER` / `LLM_BASE_URL` / `LLM_API_KEY` 时抛错。
- 镜像冒烟:其它凭据齐全、缺 `LLM_PROVIDER` 时 `serve` 启动即退出。

---

## Scenario: 失败单可见性、打包瞬态自愈与受鉴权重试/人工收口

### 1. Scope / Trigger

- Trigger:已合并上线单在打包或部署阶段进入 `failed` 后,需在值班台与会话历史清晰可见、对打包基础设施瞬态抖动自动自愈,并提供受鉴权的「重试上线」与「标记已人工处理」闭环入口。

### 2. Signatures

```typescript
// src/gitlab.ts
retryJob(project: string, jobId: number): Promise<Job>;                       // POST /jobs/:id/retry(写请求不自动网络重试)
getJobTrace(project: string, jobId: number, maxChars?: number): Promise<string>; // GET /jobs/:id/trace(读请求 5xx/网络重试 1 次,默认截取末尾 65536 字)

// src/panel.ts
PanelState.retryPackageOnDeploy?: boolean; // 仅 deploying 期间有效,stamp() 离开 deploying 自动清空
PanelTicks.retryDeploy?: boolean;          // <!-- ra:retry-deploy -->
PanelTicks.resolveFailed?: boolean;        // <!-- ra:resolve-failed -->

// src/transition.ts
Decision = ... | { kind: "retryDeploy"; actorLabel: string } | { kind: "resolveFailed"; actorLabel: string };

// src/agent/tools.ts
StageHandlers.retryDeploy?(reason: string): Promise<string>;   // 工具 release_retry_deploy
StageHandlers.resolveFailed?(reason: string): Promise<string>; // 工具 release_resolve_failed

// src/orchestrator.ts
Timings.failedVisibleMs: number; // 默认 7 天(7 * 24 * 60 * 60 * 1000)
```

### 3. Contracts

- **近 7 天已合并失败单可见性与会话历史归类**:
  - `overview()` 与 `resolveDingtalkTarget()` 查询已合并 MR 时,除 `config.labels.in_progress` 外同时查询 `config.labels.failed`(按 `iid` 去重);全量写入 30 天快照(`archive`),仅 `state.since` 距今不超过 `timings.failedVisibleMs`(或历史无 `since`)的合并失败单留在 `overview()` 返回列表中(`current: true` → 值班台左侧「需要处理」);超过 7 天仅留归档快照,不长期占位;
  - 前端 `ui/assets/app.js` 新增 `isPrimaryReleaseSession` / `isReleaseFailedSession` / `historyStatus`:关联上线单 `status === "failed"`(或 `"blocked"`)的代表会话即使 `r.evidence` 为空(确定性代码失败或硬规则拦截)也显示红色 `上线失败`(或 `MR 已拦截`)标签;上线单最终为 `failed` 且会话本身已结束(`s.status === "done"`)的代表会话在状态列展示红色 `上线失败` 徽标,并在 30 天统计柱状图和状态筛选中归入 `failed` 桶,不改动 `/api/state` 既有 `SessionSummary.status` 契约。
- **打包阶段瞬态自愈**:
  - `waitForPackage` 检测到 `package`/`build` 阶段 `failedJob.status === "failed"` 且 `!retriedJobIds.has(failedJob.id)` 时,读取 `getJobTrace` 并经 `isTransientPackageError`(末尾 8000 字去 ANSI 后匹配网络、镜像仓、502/503/504/429、Runner 系统故障等瞬态模式)判定;命中才调用 `retryJob`,单个 job 名每轮最多自动重试 `MAX_TRANSIENT_PACKAGE_RETRIES = 2` 次,并同步更新部署中批次面板进度;
  - 编译/单测失败、`getJobTrace` 异常、`canceled` 状态、或超过 2 次仍失败时立即停止并收口 `failed`;绝不自动重试非幂等的 `deploy-submit-*` job。
- **受鉴权的「重试上线」与「标记已人工处理」**:
  - 值班台 `/` 保持无登录只读,不新增写端点;已合并且已批准的 `failed` 单在 MR 面板渲染 `ra:retry-deploy`(非 `mergeOnly` 时展示)与 `ra:resolve-failed`;
  - `retryDeploy`(面板或 `release_retry_deploy`):仅允许 **MR 作者、白名单成员、审批人** 触发,严禁同次改选 `jobs.selected` / `mergeOnly` / `dependsOn`;同批失败成员统一切回 `deploying`、清掉 `"failed"` 通知去重键并标记 `retryPackageOnDeploy: true`;经 `childJobs` 核验后**严守保留所有未明确失败的 `played` / `playedPipelines` 记录**(绝不重复点击已成功的 `deploy-submit-*`),仅清理明确 `failed`/`canceled` 的 submit 记录;进入 `waitForPackage` 时 `allowInitialManualRetry` 允许对当前失败的每个打包 job 主动 `retryJob` 1 次(不限日志特征),随后回到常规瞬态保护;
  - `resolveFailed`(面板或 `release_resolve_failed`):仅允许 **审批人** 触发;同批失败成员统一转为 `done`,切换标签(`failed` → `done`),发收口通知,执行 `labelWorkorders` 工单打标,并经 `persist` 触发 `wakeDependents` 唤醒等待它的跨仓下游单;
  - 锁边界:面板 Webhook 入口 `handleEvent` 已在 `this.lock` 内,直接调用无锁内部方法 `retryDeployLocked` / `resolveFailedLocked`(校验失败时重绘面板复原勾选并提示原因),严禁重入 `this.lock` 导致死锁;对话工具入口经 `guardedRetryDeploy` / `guardedResolveFailed` 获取 `this.lock` 后复用同一内部逻辑。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 合并失败单超过 7 天(`now - since > failedVisibleMs`) | 仍写入归档快照,不进入 `overview()` 当前列表 |
| 打包失败 trace 为编译/单测错、读 trace 失败或 job 为 `canceled` | 不自动重试,直接收口 `failed` |
| 打包瞬态失败重试 2 次后仍失败 | 停止重试并收口 `failed`,结果注明「已自动重试 2 次仍失败」 |
| 非授权成员勾 `ra:retry-deploy` 或非审批人勾 `ra:resolve-failed` | 拒绝并重绘复位面板,状态保持 `failed` |
| `failed` 状态下勾选重试同时改动 job 选择 | 拒绝并提示「当前状态下 job 选择已锁定」 |
| 对话通道作者询问已合并失败单 | 开放 `release_retry_deploy`,不注册 `release_resolve_failed` |

### 5. Tests Required

- `__tests__/misc.test.ts`:`createReleaseGitlab` 的 `retryJob`(`POST /jobs/:id/retry`)与 `getJobTrace`(5xx 重试 1 次及末尾截断)。
- `__tests__/checks.test.ts`:`packageState` / `deployState` 同名 job 最大 id 去重、`failedJob` 透出、打包重试运行中下游 `skipped` 判 `waiting`,以及 `isTransientPackageError` 正反例(含 ANSI)。
- `__tests__/panel.test.ts` & `__tests__/transition.test.ts`:`ra:retry-deploy` / `ra:resolve-failed` 渲染、解析、权限守卫、禁改 job 与 `mergeOnly` / 未合并隐藏。
- `__tests__/orchestrator.test.ts`:7 天窗口 `overview()`、瞬态打包自动重试成功/达上限/非瞬态/读日志失败、面板重试主动拉起打包、多 job 重试不重点已成功 job、审批人人工收口换标/打工单标/唤醒下游与作者不可注册 `release_resolve_failed`。
- `__tests__/status-page.test.ts`:值班台左侧「需要处理」展示失败单,会话历史在无 `evidence` 的失败单下仍显示红色 `上线失败` 并计入失败统计。

---

## Scenario: 钉钉卡片与 Stream 回调

### 1. Scope / Trigger

- Trigger:群里卡片按钮可以确认、批准、驳回上线,属于外部系统发起的授权操作;点击人身份、卡片与 MR 的对应、面板与卡片的状态同步都必须是确定性契约(PRD R19、R20)。

### 2. Signatures

```typescript
// src/dingtalk-app.ts(主容器,企业内部应用凭据)
createCardApi(credentials, fetchImpl?): CardApi; // deliver → POST /v1.0/card/instances/createAndDeliver;update → PUT /v1.0/card/instances;sendGroupMarkdown → POST /v1.0/robot/groupMessages/send
createAppNotifier(api: CardApi, config: () => Pick<ReleaseConfig, "dingtalkApp" | "members">): Notifier;
// sendNoticeCard → POST /v1.0/im/v1.0/robot/interactiveCards/send(机器人发送互动卡片普通版,内置 StandardCard)
// notify.ts:RobotMessage.actionable?: boolean,buildMessage / buildBatchMessage 对 deferred / blocked / rejected / failed 置 true
startCardStream(credentials, onAction, options?): { stop(): void }; // 订阅 CALLBACK /v1.0/card/instances/callback
handleStreamFrame(raw, onAction, send): Promise<"close" | undefined>;

// src/orchestrator.ts
onCardAction(action: CardAction): Promise<CardActionResult>; // { status?: "agree" | "reject" }
cardTrackId(projectPath, iid, kind: "confirm" | "approval", sequence): string; // ra-<sha1(path)[0..8]>-<iid>-<kind>-<sequence>
parseCardTrackId(outTrackId, projects);

// src/notify.ts
selectNotifier(app: Notifier | undefined, robot: { webhook; secret } | undefined, fetchImpl?): Notifier;

// src/config.ts
dingtalkApp?: { robotCode; cardTemplateId; openConversationId };         // release-agent.json
DINGTALK_APP_CLIENT_ID / DINGTALK_APP_CLIENT_SECRET                       // 主容器环境变量,两项都有才启用
```

### 3. Contracts

- 发卡:`callbackType = "STREAM"`、`openSpaceId = dtv1.card//IM_GROUP.<openConversationId>`、`imGroupOpenDeliverModel = { robotCode, atUserIds }`、`cardParamMap` 值全是字符串。只有 createAndDeliver 投放的 STREAM 卡片才会把点击推到 Stream 连接。
- 模板:由钉钉官方「审批模板」改成的「上线助手」模板(v2 起标题栏为「上线助手」+ 阶段标签,去掉审批图标,整张卡片点击打开 `mrUrl`,最下方始终显示「查看 MR」按钮;v3 配合 `statusUrl` 并在底部加「查看值班台」按钮,未配置 `statusUrl` 时传空串供模板按非空条件隐藏),变量 `lastMessage` / `title`(`<仓库短名>!<iid> <标题>`)/ `type`(阶段标签:待确认、待审批、已确认、已批准、已驳回、已作废)/ `hint`(操作提示)/ `amount`(发布 job,` → ` 连接)/ `reason`(`cardReason`:剥离 Markdown 反引号/加粗/链接标记,摘要上限 100 字,空行分隔后列最多 3 条要点按 `⛔ → ⚠️ → 💡` 排序,审批卡片才列 💡 风险,每条上限 60 字且按标点/词边界自然裁剪不腰斩英文标识,多出的写「…另有 N 条，点卡片看详情」,不贴 MR 网址)/ `createTime`(`提单人 <名字> · MM-DD HH:mm`)/ `mrUrl` / `statusUrl` / `status`;按钮回传 `cardPrivateData.params.action = agree | reject`;`status` 置 `agree` / `reject` 后按钮置灰。模板 ID 写在 `config.dingtalkApp.cardTemplateId`,必须是卡片平台里已发布的那个(2026-12-12 曾因配置指向另一个模板而整张卡片空白)。
- 何时发卡:`confirm`(分析完成进入 `pending_confirm`,@提单人)和 `approval`(确认后,@审批人)在配置了 `cards` + `config.dingtalkApp` 时发卡片,否则发群机器人消息;投放失败退回群机器人消息。发卡后 `state.card = { outTrackId, kind }`。
- 点击鉴权:`userId` 按 `config.members[*].dingtalkUserId` 反查 GitLab 用户,查不到拒绝;待确认卡片的「同意」对审批人映射为 `approve`(直接批准),对其他人映射为 `confirm`;`state.card.outTrackId` 不等于点击的卡片(已同步结束或被新卡片取代)按失效拒绝;其余在当前描述上 `setTick(confirm | approve | reject)` 后走 `handleEvent` → `decide`,权限、HEAD 校验、通知、入队与勾面板一致。被拒绝时卡片不变,用群机器人 @点击人说明原因。
- 去重:`card-<Stream messageId>` 进 `seenEvents`;回调必须回执(处理失败也回 `{ response: {} }`),否则钉钉约 60 秒后重推。
- 双向同步:`persist` 写回前调用 `syncCard`,状态离开 `CARD_STAGE[kind]`(`pending_confirm` / `pending_approval`)或重新分析换了 `analyzedSha` 时,`update` 卡片为最终状态并清空 `state.card`:已批准往后走 → `agree`、`type`「已批准」、`hint`「已开始上线,进度见 MR 面板」(确认卡被审批人直接批准时也是);确认卡到 `pending_approval` → `agree`「已确认」/「等待审批人批准」;驳回 → `reject`「已驳回」/「理由见 MR 评论」;其它 → `reject`「已作废」/ 状态已变化的提示。
- `deferred` 通知 @提单人(多成员批次一条汇总),推迟到点恢复时从 `notified` 移除 `deferred`,下次推迟仍会提醒。
- 群通知(PRD R22,A20-1):`cli.ts` 用 `selectNotifier(cards && createAppNotifier(cards, () => store.current()), secrets.robot)`,配置了企业内部应用时全部文字通知(含卡片投放失败的退路、点击被拒的说明、spec 变更)都由应用机器人发:`msgKey = "sampleMarkdown"`、`msgParam = JSON.stringify({title, text})`(字符串,不是对象)、`robotCode` 与 `openConversationId` 取 `config.dingtalkApp`,accessToken 与卡片共用缓存。该接口不能 @ 人,正文里 `@userId` 整段(`/@([^\s@]+)/`)替换为 `@名字`,只换在 `atUserIds` 里且在 `config.members` 里的 id,避免一个 id 是另一个的前缀时换错;发送时读当前配置,改成员名单立即生效。
- 通知卡片(PRD R22,A20-2):`actionable` 且 `atUserIds` 非空时改发内置 `StandardCard`:`cardTemplateId = "StandardCard"`、`cardBizId = ra-notice-<uuid>`、`cardData` 为 JSON 字符串 `{config:{autoLayout,enableForward}, header:{title:{type:"text",text:标题}, logo}, contents:[{type:"markdown", text:正文去掉开头 ### 标题行, id:"markdown_notice"}]}`、`sendOptions = { atUserListJson: JSON.stringify([{userId, nickName}] 前 30 个), atAll: false }`、`pullStrategy: false`;不用在卡片平台导入模板,无按钮。卡片失败(非 2xx)记日志后退回 `sampleMarkdown` 文字;非 actionable 或没有要 @ 的人直接发文字。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 点击人不在 `config.members` | 返回 `{}`,群里 @点击人「不在成员名单里」 |
| 点击人不是作者也不在 `confirmers`(确认卡) | `decide` 复位,返回 `{}`,群里 @点击人附面板结果行 |
| 点了已同步结束或被取代的卡片 | 返回 `{}`,群里 @点击人「已失效」 |
| 待确认卡片点「拒绝」 | 返回 `{}`,提示到 MR 面板操作 |
| 同一 `messageId` 重推 | 第二次直接返回 `{}`,不重复处理 |
| 投放失败(机器人不在群里等) | 改发群机器人消息,`notified` 照常记账 |
| 卡片更新失败 | 只记日志,不影响面板写回 |
| 应用机器人群消息接口返回非 2xx(如应用缺「企业内机器人发送消息」权限) | 抛 `钉钉接口 /v1.0/robot/groupMessages/send 返回 HTTP …`,编排层在结果行追加「群通知发送失败,请直接查看 MR」 |
| 配置里没有 `dingtalkApp` 但有应用凭据 | 发送时抛 `未配置 dingtalkApp`,同上 |
| 通知卡片接口返回非 2xx | 记日志,改发文字,`notified` 照常记账 |

### 5. Scenarios and Examples

- Normal:分析完成 → 待确认卡 @提单人 → 提单人点同意 → 面板 `pending_approval`、确认卡显示「已确认」、审批卡 @审批人 → 审批人点同意 → `queued` 开始上线、审批卡显示「已批准」。
- Base/boundary:提单人在 GitLab 面板勾确认 → 确认卡同步「已确认」;推新提交 → 旧确认卡「已作废」并发新卡。
- Incorrect use:用 StandardCard + HTTP `callbackUrl` 收点击(回调无可校验签名,外部可伪造批准),或在回调里自己判断权限而不走 `decide`。
- Correct handling:Stream 长连接收回调,身份由钉钉给出;点击统一转成面板勾选走同一条状态流转。
- Incorrect use:卡片改走应用机器人后文字通知仍走自定义机器人 Webhook——机器人被移出群后 Webhook 返回 `errcode=300005 token is not exist`,推迟、失败、已上线通知全部发不出去(2026-12-11 实际出现)。

### 6. Tests Required

- `__tests__/dingtalk-app.test.ts`:令牌只换一次;createAndDeliver 请求体含 `callbackType: "STREAM"`、群 `openSpaceId`、`robotCode`、`atUserIds`;投放失败项抛错;update 为 PUT 且带 `updateCardDataByKey`;ping 原样回执、disconnect 返回 `"close"`;卡片回调解析 `userId` / `outTrackId` / `action` 并回执状态;处理抛错仍回执 `{ response: {} }`;应用机器人群通知请求体(`sampleMarkdown`、`msgParam` 为 JSON 字符串)、`@userId` 整段换名字(含前缀 id 与不在名单的 id)、接口非 2xx 抛错、未配置 `dingtalkApp` 抛错。
- `__tests__/misc.test.ts`:`selectNotifier` 有应用时用应用、没有时退回 Webhook、都没有时抛 `群通知未配置`;四类消息标 actionable,其余不标。
- `__tests__/dingtalk-app.test.ts`:actionable 通知发 StandardCard(请求体、atUserListJson、去掉重复标题行、不发文字);卡片失败退回文字;非 actionable / 无 @ 发文字。
- `__tests__/orchestrator.test.ts`「卡片说明」:剥离 Markdown 反引号/加粗/链接、摘要与要点空行分层、按 `⛔ → ⚠️ → 💡` 排序且最多 3 条、自然断点裁剪不腰斩英文标识、多出写条数、待确认卡片不列风险。
- `__tests__/orchestrator.test.ts`「钉钉卡片(AC13、AC14)」:分析后发确认卡(`type` 待确认、`hint` 写明谁来点、`reason` 以摘要开头且不含网址、`mrUrl`、`statusUrl` 未配为空串、`createTime` 为提单人与时间)且不发群消息;配置 `statusUrl` 时待确认卡片、待审批卡片与 MR 面板均附带对应 MR 值班台直达链接;提单人点同意进入待审批、确认卡同步、发审批卡;无权限 / 非成员点击状态不变并 @点击人;GitLab 面板确认后卡片同步且旧卡失效;新提交使旧卡作废并发新卡;重推只处理一次;审批卡同意上线完成、拒绝驳回;审批人点确认卡同意直接上线且不再发审批卡;推迟 @提单人。

---

## Scenario: 跨仓依赖编排与依赖链视图

### 1. Scope / Trigger

- Trigger:不同受管仓库存在先后上线依赖(如前端 `xhgj-ai-sprite` 先发再发后端 `xhgj-ai-platform`),保持各仓独立流水线、独立同仓合批与故障隔离,在面板、编排守卫、事件唤醒、钉钉通知与值班台全链路支持显式跨仓前置依赖。

### 2. Signatures

```typescript
// src/panel.ts
export type DepMilestone = "deployed" | "done";
export interface DepSpec { project: string; iid: number; until: DepMilestone; reason: string }
export function depKey(project: string, iid: number): string;
export function formatDepShort(dep: Pick<DepSpec, "project" | "iid">): string;
export function depMilestoneLabel(until: DepMilestone): string;
// PanelState 可选新增(向后兼容旧状态):
dependsOn?: DepSpec[];
waitDeps?: DepSpec[];
resumed?: { actorName: string; at: string; reason: string; waivedDeps?: string[] };
// PanelTicks 新增:
deps: Map<string, boolean>; // 行尾键 `<!-- ra:dep:<project>#<iid> -->`

// src/agent/tools.ts
export interface DepInput { project: string; iid: number; until?: DepMilestone | undefined; reason: string }
AnalysisReport.dependsOn?: DepInput[];
StageHandlers.waitMr?(input: { deps: DepInput[]; reason: string; recovery?: string | undefined }): Promise<string>;   // 工具 release_wait_mr
StageHandlers.setDeps?(input: { deps: DepInput[]; reason: string }): Promise<string>;                                 // 工具 release_set_deps

// src/orchestrator.ts
ReleaseOverview.dependsOn?: DepSpec[];
ReleaseOverview.waitDeps?: DepSpec[];
ReleaseOverview.workorders?: number[];
```

### 3. Contracts

- **默认放行节点与校验守卫**：默认 `until = "deployed"`（上游 MR 状态为 `observing` 或 `done` 即满足，无需多等 10 分钟观察期），高风险联动才显式指定 `"done"`（须上游完成 `done`）。目标仓库必须在 `config.projects` 内（支持全路径或唯一短仓名），禁止自等，目标 MR 必须存在且面向其受管 `targetBranch`，且经 DFS 校验整图不成环。
- **跨仓活跃 MR 事实注入与分析期声明**：`analyze`、`pre-merge` 与人类对话均自动注入其它受管仓库活跃 `prod` MR（命中相同工单号的排前并标 `[同工单 #xxx]`）。上游 `prod` MR 已存在时可在 `release_report_analysis.dependsOn` 声明（非法/成环条目跳过并降级为 `warn`）；上游未提 MR 时仅写 `warn`/`risks`，待 `pre-merge` 补挂 `release_wait_mr` 或由人 `@上线助手` 调 `release_set_deps` 补绑。
- **面板取消勾选与对话调整**：`dependsOn` 非空时面板渲染「前置依赖」勾选区；批准前（`pending_confirm`/`pending_approval`）作者、白名单成员或审批人可取消勾选移除（`pending_approval` 下移除清空确认退回 `pending_confirm`），手写伪造 `ra:dep:` 行一律忽略。新增/修改/清空经 `release_set_deps` 完成：未批准前作者/白名单/审批人可用，已批准未合并（`queued`/`deferred`）仅审批人可用，已合并后不可改。
- **合并前代码守卫与同仓不阻塞**：`runBatch` 在 `stepMerge` 前检查未被 `resumed.waivedDeps` 豁免的 `dependsOn`，未满足时直接挂起为 `deferred`（`mergeCommitSha` 为空、退出本批、不占 `inflightList`），同仓其它无关 MR 照常合并部署；运行期调用 `release_wait_mr` 同步写入 `waitDeps`（合并前同时合并进 `dependsOn`），全部已满足时抛错提示直接继续。
- **事件驱动秒级唤醒与上游异常联动**：`persist()` 状态变更为 `observing`/`done`/`failed`/`blocked`/`rejected` 及 Webhook 收到 `closed` 时，非阻塞触发 `wakeDependents` 立即唤醒下游队列；`resumeDue` 零模型核验 `waitDeps`——全达标立即切回 `queued`/`deploying`；任一上游异常（`failed`/`blocked`/`rejected`/`closed` 或手工合并无状态记录）时下游**保持 `deferred` 保留审批不标 `failed`** 并去重 `@审批人` 与提单人，修复上线后自动唤醒。审批人调用 `release_resume` 将原 `waitDeps` 记入 `resumed.waivedDeps`，避免合并前守卫重复挂起。`reconcile()` 先预热全部受管仓状态再唤醒各仓队列。
- **钉钉与值班台联动**：`cardReason` 与群消息展示 `🔗 前置依赖`；`/api/state` 与 `ReleaseOverview` 透出 `dependsOn`、`waitDeps`、`workorders`；值班台保留左侧「需要处理 / 自动执行」两栏分组，卡片展示紧凑依赖标签，详情页新增可点击跳转的「关联发布链」卡片（上游 → 当前 → 下游 + 跨仓同工单关联），`activity.ts`、`status-page.ts`、`view.js` 覆盖 `release_wait_mr` 与 `release_set_deps`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| `dependsOn` / `waitMr` / `setDeps` 指向非受管仓、不存在 MR、非 `prod` MR、自身或构成环 | 工具抛错拒绝；分析上报阶段跳过该项并记录 `warn` |
| 面板手写未登记 `ra:dep:` 行或无关成员/锁定态取消勾选 | 忽略或拒绝复位，原 `dependsOn` 不变 |
| 下游有未满足 `dependsOn` 时获批 | 合并前挂起 `deferred`（未合入 `prod`），同仓无依赖 MR 照常完成 |
| 上游到 `observing` | `until="deployed"` 下游秒级唤醒；`until="done"` 下游保持等待直至上游 `done` |
| 上游进 `blocked`/`failed`/`rejected`/`closed` | 下游保持 `deferred`（保审批）并去重 @审批人+提单人；上游修复完成后自动唤醒 |
| 审批人调用 `release_resume` 恢复等待前置单的 MR | 写入 `resumed.waivedDeps`，`runBatch` 不再重复挂起该前置单 |

### 5. Scenarios and Examples

- Normal：`sprite!10` 与 `platform!20` 关联同工单 `#614`；`!20` 声明依赖 `sprite!10@deployed` 并先获批 → `!20` 挂起在合并前，同仓 `!21` 照常上线 → `!10` 部署校验通过进入 `observing` → `!20` 秒级唤醒并合并部署完成。
- Boundary：上游 `sprite!10` 被拦截 → `!20` 保持 `deferred` 并仅发一次 @审批人+提单人告警 → `!10` 修复上线后 `!20` 自动继续。

### 6. Tests Required

- `__tests__/panel.test.ts`：前置依赖渲染、解析、往返签名与无依赖兼容。
- `__tests__/transition.test.ts`：作者/白名单/审批人取消勾选、`pending_approval` 回退、无关成员与锁定态拒绝、手写伪造 `ra:dep:` 忽略。
- `__tests__/orchestrator.test.ts`「跨仓依赖编排与事件驱动唤醒」：跨仓事实注入与同工单标记、非法过滤、`cardReason`/`overview`、合并前守卫不阻塞同仓单、`deployed` vs `done` 事件驱动唤醒、上游异常保审批去重告警与修复唤醒、`release_wait_mr` 防环、`release_set_deps` 权限与回退/清空恢复、`release_resume` 豁免、重启 `reconcile()` 恢复。
- `__tests__/status-page.test.ts`：`/api/state` 透出 `dependsOn`/`waitDeps`/`workorders` 以及 `activity.ts`/`summarizeSession` 新工具摘要。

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


