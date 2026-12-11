# 上线助手 agent：MR 驱动的 prod 合并上线与跟踪

## Goal

减少赵维豪手动合并 prod MR、点上线 job、盯上线结果的重复劳动。组员提交指向 prod 的 MR 后，agent 生成上线单；组员确认、本人批准后，agent 自主合并、上线、跟踪，并把结果写回 MR 和关联工单。

## Background

- **现状负担**：群「AI第三次冲击预备组」2026-11-27 至 12-11 共 33 条上线请求、47 个 MR，分布在 12 天，下午 3–6 点占 23 条，也有 21 点、23 点的请求。提单格式不统一：MR 链接、服务名、CI job 名、口语名称混用，还夹带"先上/后上"和"晚点上/随时可上"。
- **本人审核时实际关注的点**：MR 是否属于提单人（"这不是我分支么"）、会不会把线上搞坏、配置开关是否走 `application-prod.yml`、是否需要更新 FC、只重启 FC 还是还有其他服务、有没有超过 900s 的长任务在跑、上线后提单人要自己去线上验证。
- **MR 描述已有发布说明**：近期多数 prod MR 描述带「发布范围」「验证」段落并链接工单。例如 xhgj-ai-sprite!1592：发布 `xiaoxian-knowledge-service` 即可，无新增配置及 SQL；服务发布后需单独发起补缺批次；链接工单 588。
- **GitLab 实例**：18.10.1 社区版（`/api/v4/version` 返回 `enterprise: false`），不支持作用域标签。
- **prod 流水线**：三个仓库都引用 devops-infra 的 `templates/projects/application.yml`。合入 prod 后先跑 `plan-pipeline`，再进入子流水线：`package-*` → 手动 `deploy-submit-<组件>` → 自动 `deploy-verify-<组件>`（滚动发布 + 健康检查，或 ACK 网关确认）→ `notify-deploy-final-*` 群通知。每次合入 prod 都会全量打包。
  - xhgj-ai-sprite：`deploy-submit-{web,toolbox,knowledge,gateway,chat,admin}`
  - xhgj-ai-platform：`deploy-submit-{admin,chat,embedding,file-conversion,llm-gateway,workflow,workflow-v3}`
  - xhgj-document-management：`deploy-submit-document-management`、`fc-deploy-submit-fc-dataplane`
- **分支习惯**：三个仓库都有 `test` 分支。团队习惯为 test 和 prod 分别准备分支（如 `*-test-lyk` 与 `*-prod-lyk`）。
- **可借鉴的成熟模式**：xhgj-ai-workorders 已在同一 GitLab 上验证过：
  - 正文面板勾选 + Webhook，并按事件操作者鉴权；
  - 用"序号 + emoji"标签表示状态；
  - 测试线 k3s 单副本常驻服务，项目变量做功能开关；
  - 工单标签「₆🚀 已上线」可直接增删，工单面板约一分钟内刷新。
- **flower 约束**：`flower-tools-gitlab` 只允许 MR 评论这两个写工具（`.trellis/spec/flower-tools-gitlab/frontend/quality-guidelines.md`）。合并、点 job 等写能力不能加进这个包。

## Requirements

- **R1 范围**：一期只处理 xhgj-ai-sprite、xhgj-ai-platform、xhgj-document-management 三个仓库中目标分支为 `prod` 的 MR。
- **R2 上线单**：agent 在 MR 描述顶部维护上线面板，作者原有内容保持不变。面板包含：
  - 当前状态和最近一次操作结果；
  - 该仓库全部 deploy job 的勾选列表，agent 根据「发布范围」、diff 和 spec 预先勾好推荐项，并写明推荐依据；
  - 上线前检查结果和风险；
  - 发布后动作。
- **R3 状态标签**：每种上线状态对应一个 emoji 标签（如「🟠 上线-待审批」），与面板保持一致，在 MR 列表里可以直接筛选。
- **R4 组员确认**：MR 作者可以先增减 deploy job 的勾选，再勾选确认。
  - 非作者的勾选不受理，复位并说明原因。
  - 作者确认后又改了 job 勾选，状态回到待确认。
  - 本人批准后 job 选择锁定，之后的改动不受理。
- **R5 审批通知**：作者确认后，通过钉钉自定义机器人 Webhook 在群「AI第三次冲击预备组」@赵维豪 请求审批。通知中包含 MR 链接、推荐 job、检查结论和风险摘要。agent 不使用 dws 用户授权发通知，以免像 workorders 那样维护轮转令牌。
- **R6 本人批准**：只有赵维豪本人在面板勾选"批准上线"才受理。
  - 授权以 Webhook 事件中的真实操作者为准，正文里的任何标记都不能当授权。
  - 批准时记录 MR 当前的 HEAD SHA。
  - 审批人也可以勾选"驳回"（理由写在 MR 评论里），状态变为已驳回，并 @提单人。
- **R7 合并前检查**：
  - 源分支相对 prod 出现过合入 `test` 分支的提交时，直接拦截；
  - MR 不可合并（冲突、流水线失败、草稿等）时，拦截；
  - spec 规则命中的前置条件（如运行中的长任务）由 agent 推迟或拦截，并在面板说明。
- **R8 合并**：用单独的 GitLab 机器人身份合并，并带上批准时记录的 SHA。HEAD 已变化时不合并，提示重新确认、重新批准。
- **R9 上线**：只在包含该合并提交的最新一条 prod 流水线中 play 已确认的 deploy job，绝不在旧流水线里点 job。
- **R10 跟踪与观察**：
  - 跟踪已点 job 的 `deploy-submit` → `deploy-verify` 结果；
  - 之后用 aliyun-ops 观察 Pod 重启和 SLS 错误，确认服务可用且正常。
- **R11 结果回写**：
  - **成功**：面板和标签更新为已上线；同一个群机器人在预备组 @提单人和本人，并提醒发布后动作；给 MR 描述里链接的 workorders 工单打上「₆🚀 已上线」。
  - **失败**：停止后续 job，面板标为失败，群机器人 @本人并附诊断，不自动回滚。
- **R12 spec 与发现器**：
  - spec 存放在私有仓库（见 R15），由服务按仓库、改动路径、job 和阶段发现，只把相关条目交给 agent；
  - 出现意外（本人驳回并写明理由、部署失败、作者事后补充说明）后，agent 可直接新增或修改 spec，每次变更留提交记录并通知本人；
  - 本人可以手动添加 spec；
  - 初始 spec 来自本人在群里的审核关注点和 devops-infra 已知规则（如 toolbox 底座摘要校验标黄时需先重发底座）。
- **R13 运行形态**：
  - 作为 flower 的新应用，常驻部署在测试线 k3s；
  - agent 的命令在独立的沙箱环境里执行。沙箱里有业务仓 clone、git 和 aliyun-ops 工具，但只有只读凭据。合并、点 job 的写凭据只在主服务里，agent 无法直接拿到；
  - 服务重启后从 MR 面板和标签恢复进度，不重复合并、不重复点 job；
  - 功能开关调整无需重启；
  - 通知走群机器人，一期不需要 dws。
- **R14 执行顺序**：多个已批准的 MR 按批准顺序串行处理。本人通过批准顺序控制"先上/后上"。
- **R15 代码与公司内容分离**：
  - 应用代码放在开源 `v2` 分支，写成通用的 GitLab 上线 agent：仓库清单、审批人、成员与钉钉 userId 映射、deploy job 规则、标签名、通知目标都从配置读取，代码里不出现公司专属内容；
  - 公司配置、spec 和 k3s 部署清单放在公司 GitLab 上新建的私有仓库；
  - agent 自更新 spec 时直接提交到这个私有仓库，本人也可以在 GitLab 网页上手动添加或修改。
- **R16 灰度**：先以只读试运行上线，只分析、写面板、打标签，面板上不出现批准选项，组员仍按原流程找本人上线。推荐结果确认靠谱后，由本人打开执行开关；关掉开关即退回试运行。

## Acceptance Criteria

- [ ] **AC1**：三个仓库任一新建指向 prod 的 MR 后，MR 描述顶部出现上线面板和状态标签；推荐的 deploy job 与「发布范围」一致，不一致时写明差异。（R1–R3）
- [ ] **AC2**：非作者勾选确认被拒绝并复位；作者勾选后状态变为待审批，本人收到审批通知。（R4、R5）
- [ ] **AC3**：非本人勾选批准或驳回均被拒绝；本人批准后如果 HEAD 已变化，则不合并并提示重新确认；本人驳回后状态为已驳回，并 @提单人。（R6、R8）
- [ ] **AC4**：源分支合入过 `test` 时被拦截，面板写明拦截原因和涉及的提交。（R7）
- [ ] **AC5**：批准后自动合并，只在最新 prod 流水线里点已确认的 job；同一仓库接连合并多个 MR 时，不在旧流水线点 job。（R8、R9、R14）
- [ ] **AC6**：`deploy-verify` 成功且观察期正常后，面板显示已上线，关联工单带上「₆🚀 已上线」，本人和提单人收到通知并看到发布后动作提醒。（R10、R11）
- [ ] **AC7**：任一 deploy job 失败时，面板显示失败，本人收到诊断，其余 job 不再继续。（R11）
- [ ] **AC8**：上线进行中重启服务，恢复后继续跟踪，不重复合并、不重复点 job。（R13）
- [ ] **AC9**：agent 新增或修改一条 spec 后，留有提交记录且本人收到通知；之后命中该 spec 的 MR 会加载它。（R12）
- [ ] **AC10**：在沙箱环境里执行 `env`、读取主服务的进程环境，都拿不到机器人写令牌和群机器人密钥。（R13）
- [ ] **AC11**：执行开关关闭时，面板只有分析结果，没有批准选项，并提示按原流程上线；打开开关后无需重启，下一张 MR 就出现批准选项。（R13、R16）

## Out of Scope

- test 环境的合并与部署
- 上述三个仓库以外的项目
- 失败自动回滚
- 跨 MR 的依赖声明（一期靠批准顺序控制）
- 改造 devops-infra CI 模板或它现有的群通知
- 把合并、点 job 等写能力加进 `flower-tools-gitlab`
