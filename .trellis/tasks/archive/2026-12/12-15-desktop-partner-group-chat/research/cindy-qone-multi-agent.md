# Cindy 与 QoneAgent 的多代理形态（2026-12-15 调研，只读）

- 方式：只读，未启动应用。Cindy 安装包 `D:\cindy`（app.asar 中 `package.json` 版本 0.1.143，`cindy-source.json` 的 sourceCommit `e125ce62…`，构建于 2026-11-20），解包到临时目录查看压缩后的 JS；QoneAgent 为本机 `/root/project/QoneAgent` 提交 `c4788b2`（2026-11-22，可能不是最新）。
- Cindy 的证据是打包后 JS 的「文件:行:列」：B = 主进程 `.vite/build/bootstrap-electron-55PAB5qk.js`，L = 简体中文文案 `.vite/renderer/main_window/assets/common-yhtwbGXK.js`，M = `resources/drizzle/` 数据库迁移。

## Cindy：三套多代理能力

### 1. 伙伴群聊（用户想要的形态）

- **成员**：
  - 群成员是常驻「伙伴」，各有身份、简介、头像、带版本的能力配置、记忆、技能、MCP 与工具，模型在伙伴设置里单独选（M/0103_bot_mode.sql:89-138）。
  - 一个群是用户加 2–6 位伙伴（B 4092:10425 `BOT_GROUP_MIN_MEMBERS=2`、`MAX=6`）。
  - 每位伙伴在每个群有一条独立的群会话（B 14201:17206 `ensureBotGroupLaneSession`）。
  - 新版群聊走云端聊天服务，群里可以有真人：邀请链接、群主管理员、话题、表情回应、已读（B 17357:2170）。
- **谁接话**：@ 某位就它回答；@所有人时全部回答；没 @ 时按群设置，「大家都可以接话」或「只有被 @ 的回答」（B 17338:34593、B 17337:5577 `resolveGroupMentions`）。
- **发言顺序**：
  - 自动模式：第一圈大家同时思考，之后轮流；始终轮流模式下一次只有一位发言，后说的能看到前面的回答（B 17338:14799）。
  - 每轮最多 3 圈、10 条伙伴消息；某一圈没人发言就提前结束，写「伙伴们说完了」，用户可点「继续讨论」（B 17337:2457）。
- **互相接话的实现**：不是代理之间互相调用，而是一份共享的群聊记录，由宿主排定发言顺序。
  - 轮到某位伙伴时，宿主把它上次发言之后的新消息拼进提示词，说明它是群里的一员、其他成员是谁、这次有没有被点名。
  - 它的回复原样贴进群；没有可补充的就回复 `NO_REPLY`，不发言（B 17337:6524 `buildMemberTurnPrompt`）。
- **分工**：
  - 群里有一位「负责人」（缺省第一位，可换）。它用一次单独的模型调用输出 JSON 计划：最多 6 步、每步一人、同一人不连做两步（B 17334:47673、B 4092:10533、B 17366:44200）。
  - 触发方式有三种：自动判断（要产出东西、且要用到至少两位成员的不同能力时才拆分）、用户点「安排分工」、用户对现有计划提修改意见。
  - 计划先以卡片给用户看，可开始、取消、换人、删步（L 9:50218）。
  - 执行时逐步交给对应伙伴，每步提示带原始请求、整份计划、前面各步的交接说明与文件、共享工作目录；git 项目会新开 worktree，并禁止 push 与 merge（B 17335:1271 `buildPlanStepBrief`）。
  - 每步的回复作为交接消息贴回群里；可设自动交给下一位，否则每步停下等「继续」。
- **用户参与**：
  - 用户是普通群成员，可随时 @、插话、停止本轮或全部停止，支持引用回复和话题。
  - 有真人的群还有：AI 代答、「群里的 Cindy」、主人授权本群使用伙伴的工具与资料。
- **结果汇总**：讨论模式下每条回复就是群消息；分工模式下交接消息与产物路径留在群里，计划卡片显示每步状态。未查到最后统一汇总。
- **入口**：侧栏「伙伴」→「新建群聊」（L 9:43939）；某位伙伴的对话里「添加到群聊 / 发起群聊」（L 9:52673）。

### 2. 协同模式（Orca：Lead + Worker）

- 当前任务当 Lead，召集多个持久的独立 Worker 会话，每个 Worker 可选引擎（codex、claude-code、pi 等）、模型、推理档、权限、工作目录或 worktree、运行设备；一次可建 2–32 个（B 9885:30168、B 9888:96612）。
- 以 Lead 为中心星型通信：Lead 有 create_worker、send_to_worker、interrupt 等工具；Worker 只有 send_to_lead 等。未查到 Worker 之间直接通信。
- 用户可进入本机 Worker 的完整会话视图直接说话。工具描述写明「Orca worker 不是 subagent 的替代品」（B 9888:94114）。
- 入口：输入区「协同」按钮，标题「召集 Worker 协作」；设置 → 协同可配软上限与硬上限。

### 3. Subagent

- Cindy 自己不定义子代理角色。任务跑在 Claude Code、Codex、Pi 等引擎上，子代理是引擎自带的；Cindy 只负责展示和控制：
  - 右栏「Subagent」面板（「查看子任务的进度与结果」）：每个子任务显示引擎、模型、上下文来源（全新隔离 / 父任务快照 / 实时父任务）、任务内容、活动记录（进展、提问、决定、调整方向、完成等）与回传结果（L `subagents.*`）。
  - 用户可以给子任务发指令：「插话纠正」「排队跟进」「继续 Subagent」「停止」（L `subagents.controlActions`、`controlBadges`）。
  - 设置 › Subagent 只有两项：Claude Code 的默认模型，Codex「智能调配」（按任务改用其他已连接的模型）（L `subagentModels`）。
  - 只有 Claude Code 引擎会在「@」里列出工作区 `.claude/agents`（B `supportsAtProjectAgentResources` 只认 `claude-code`）。没找到新建、编辑子代理角色的界面。
- 结论：Cindy 的子代理是「任务内部的帮手」，用户只看进度、偶尔插话；可配置的「人」放在伙伴里。

### 4. 伙伴本身（2026-12-15 补查）

- 字段：显示名、简介、头像（表情或图片）与颜色、置顶、状态，人设（`identity_source`）与能力配置（`capabilities_json`）带版本，另记一条「主会话」`canonical_session_id`（M/0103_bot_mode.sql:89-120）；每次运行按伙伴、会话、工作目录、记忆范围生成运行快照（同文件 :121-138）。
- 私聊：每位伙伴有一条长期私聊，「这里与伙伴共用同一条长期任务，记录和记忆会保留。需要整理上下文时，请在 Cindy 中重启伙伴」（L `companionDmNew`）。
- 记忆：伙伴自己维护记忆和学会的做法，存在它自己的文件夹，「只有需要纠正时，才直接打开它的文件夹」；同一位伙伴在私聊、群聊、外部渠道里共用记忆，「想隔开记忆，请换一位伙伴」（L `sharedMemoryNote`）。
- 删除：删伙伴会删掉它的资料、记忆、工作目录、渠道连接与自动化，任务历史与独立 worktree 保留；删群只删群和群消息，不影响伙伴、记忆和私聊（L `deleteDescription`、`deleteNote`）。
- 内置伙伴包：`resources/bot-packages/` 下 10 个（工程交付、视频剪辑、SEO 等），每个包有 `manifest.json`（显示名、简介、人设、头像）、自带技能与方法文档（如 `engineer-bot/0.5.2/`）。模型「继承用户现有设置」，权限、连接、记忆开关遵从原机制。

## QoneAgent（c4788b2）

- 只有「主代理派子代理」的树形委派；搜 team、群聊、伙伴、partner、teammate 都只命中子代理代码。
- 工具（`apps/agent-runtime/src/subagent-tools.ts`）：
  - `dispatch_subagent`（:134，后台为缺省）、`list_subagents`（:124）、`inspect_subagent`（:52）、`wait_subagent`（:91）；
  - `control_subagent`（:105，stop、resume、retry、steer、follow_up）；
  - `run_subagent_workflow`（:66，按 dependsOn 编排）；
  - `finalize_response`（:39）；只有子代理才有的 `message_parent`（:172-187）。
- 通信：子代理经 `message_parent` 异步汇报，双方对话里都显示「代理通信」卡片（`subagent-runner.ts:502-534`）；父代理用 steer 或 follow_up 回复；没有同级通信；缺省最多嵌套 3 层（`packages/protocol/src/index.ts:776-787`）。
- 角色：档案有 name、instructions、modelId、logo、enabled、tools、permissionMode（`index.ts:738-751`），另有 68 个内置代理。
- 用户参与：右栏「子代理」面板只读查看（`subagent-thread.tsx:9-21`），只能停止或重试图像生成，不能给子代理发消息。

## 结论

- QoneAgent 与 Flower 现状基本一样，都是父子委派。
- Cindy 的伙伴群聊与「主代理派子代理」有四点本质区别：
  - 成员是常驻的独立代理，各有身份、记忆和模型；
  - 「互相干活」靠一份共享群聊记录加宿主控制的发言顺序，不靠代理之间调用工具；
  - 分工由负责人出最多 6 步的计划，用户确认后逐步执行，靠交接说明与共享目录传递成果；
  - 用户是群里的普通一员，可以随时 @、插话、改计划、换人。
- 因此 Flower 要做的是三件事：常驻的代理身份、共享的群聊记录与发言调度、负责人分工流程。不是给子代理加「互相发消息」。
