# 面板状态签名、鉴权与钉钉卡片回调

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
- 合并前 `block()` 清除 `approved` 和批次信息，其触发的自动复盘仅只读不开放写 spec。`guardedClearBlock()` 豁免时也清除旧面板残留的 `approved`，并把同提交豁免记录（含原拦截原因与豁免理由）持久化到 `PanelState.waivedBlocks`（仅同 SHA 活跃态保留，新提交或终态自动清空）。确认对应当前 SHA 且已选 job 时保留 `confirmed` 并转到 `pending_approval`，否则清除确认并转到 `pending_confirm`。豁免后须重新批准。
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
