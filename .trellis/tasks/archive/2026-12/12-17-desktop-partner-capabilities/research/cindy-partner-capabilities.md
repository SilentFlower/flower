# Research: Cindy 伙伴的专属技能、知识资料、自动化、互发消息与版本撤销

- **Query**：查清竞品 Cindy 在伙伴专属技能、知识文档、伙伴自动化、伙伴互发消息、记忆与能力配置的版本和撤销五个方面的实际做法（界面文案、数据结构、行为），每条带出处。
- **Scope**：竞品安装包内部调研，只读。不启动应用，不执行包内任何脚本。
- **Date**：2026-12-17
- **前置**：伙伴的基本字段、内置伙伴包概况、删除伙伴的影响，已写在 `.trellis/tasks/12-15-desktop-partner-group-chat/research/cindy-qone-multi-agent.md` 第 4 节，本文不重复。

## 出处缩写

版本与 12-15 调研相同：Cindy 0.1.143。解包目录是 `/tmp/cindy-inspect-XuQuSfVy/app`。

| 缩写 | 文件 | 引用方式 |
|---|---|---|
| B | `.vite/build/bootstrap-electron-55PAB5qk.js`（主进程） | 行号 |
| W | `.vite/build/dbWorker.js` | 行号 |
| I | `.vite/build/index-oQ6MfpMI.js` | 行号 |
| V2 | `.vite/build/botV2Migration-BCWFAxVR.js` | 文件名 |
| L | `.vite/renderer/main_window/assets/common-yhtwbGXK.js`（简体中文文案） | 键名 |
| M | `resources/drizzle/*.sql` | 文件:行 |
| P | `resources/bot-packages/<id>/0.5.2/` | 文件名 |
| H | B 第 17934 行内置帮助文档 `{id:"buddies",title:"Buddies (Cindy and custom companions)"}` | 文档原文 |

L 中 `bots.*` 的键取自第 9 行第 33231–80684 列的 `j=JSON.parse('…')`，这一段就是伙伴命名空间；代码里也用 `bots.homeFolder.projectMode.carryover.*` 引用它（见 V2）。

## 0. 共同底座：伙伴就是一个项目（V2「项目模式」）

- **伙伴目录**：`<userData>/owners/<owner>/bots/<botId>/`（B 4087 `TEAMMATE_PROJECT_PATH`，B 13813 `botSkillRootDir`）。
  - 资料文件：`SOUL.md`（人设）、`memories/USER.md`（关于用户）、`system_prompt.md`、`config.json`（B 4087 `SLOT`）。
  - 文案 `bots.homeFolder.contents`：「包含 SOUL.md、USER.md、system_prompt.md、skills/ 和 memories/。模型、权限和连接仍由 Cindy 管理。」
- **workspace 子目录**：V2 下它是一个登记为项目的 Git 仓库（B 13836 `teammateWorkspaceDir`，B 14085 `ensureWorkspaceRepository`）。模板会写入以下文件（B 14011 `teammateTemplateFiles`，模板版本 7，B 13976）：
  - `AGENTS.md`，以及只引用它的 `CLAUDE.md`（内容为 `@AGENTS.md`）；
  - `.cindy/memory/README.md`；
  - `.agents/skills/hand-off/SKILL.md`。
- **记忆位置**：记忆放在 `workspace/.cindy/memory/*.md`（B 13836 `TEAMMATE_PROJECT_MEMORY_SEGMENTS=[".cindy","memory"]`）。技能放在 `workspace/.agents/skills`（B 13813 `setBotProjectSkillsDir`）。
- **升级方式**：老版本伙伴在启动时自动升级（V2 `migrateTeammatesToV2`）。旧数据移入伙伴目录的 `v1-archive/`，没做完的事写入 `CARRYOVER.md`。文案见 `bots.homeFolder.projectMode.carryover.*`，例如「升级前没做完的事」。

## 1. 伙伴专属技能

### 来源：三层叠加，不是替代

设置页「能力」里技能分三组（L `bots.capabilities.*`）。

**（1）核心技能**（`core.*`）
- 文案：「伙伴核心技能」「所有伙伴共用 · 始终开启 · 随 Cindy 更新」「每位伙伴都有的编排能力，不能关闭或修改。想让它换种做法，在对话里告诉它，它会记成自己的技能。」
- 包含五项（`core.items.*`）：任务、联系伙伴、模型与工具、记忆、了解与设置 Cindy。

**（2）学会的技能**（`learned.*`）：伙伴自己的技能。
- 存放位置：V1 在伙伴目录的 `skills/`，V2 在 `workspace/.agents/skills`。停用的技能移到 `disabled-skills/`（B 13813 `resolveSkillDir`，B 13831 `listBotSkillSources`）。
- 来源有四个：
  - 用户明确要求时，伙伴调工具 `save_teammate_skill` 写入（B 9895）。工具说明原文：「用户明确要求把一套做法记成技能…其他时候不在对话里新建技能，每天的回顾自动化会把反复出现的做法整理成技能。同名技能会被原地更新」。
  - 每日「整理记忆」自动化（见第 3 节）。
  - 安装内置伙伴包。
  - 从 Hermes 或 OpenClaw 导入（L `bots.import.skills`）。

**（3）本机技能**（`local.group`）：用户的全局技能，按伙伴挑选。
- 文案：「跟随本机 · {{count}} 项」/「已选 {{count}} / 共 {{total}}」；官方技能标「Cindy 官方 · 跟随本机启停」（`officialInherited`）。
- 帮助文档（H）的说法：
  - 缺省跟随本机已开启的项，关掉任意一项就改为显式列表。
  - Cindy 内置技能和经过验证的官方插件技能自动继承。
  - 个人、第三方、引擎自带的技能需要手动选上。

**生效时机**：「选择这位伙伴能用的技能、工具和 MCP，从下一条消息开始生效。」（`capabilities.intro`）

### 数据结构

技能相关的设置存在 `capabilities_json` 里（B 14224、B 15991 `companionCapabilitiesPatch`）：

- `skillMode`：`inherit` 或 `allowlist`；
- `skills[]`；
- `skillsExcluded[]`；
- `systemSkillsOff`；
- 同结构的 `toolsetMode` / `toolsets`、`mcpMode` / `mcpServers`；
- `memory`、`inputHandoff`、`allowSchedulerFollow`、`projectMode` 等。

几个运行时细节：

- **新建伙伴的缺省值**是 `skillMode:"allowlist", skills:[]`（B 14224 `defaultNewBotCapabilities`）。
- **官方技能总会加上**：运行时额外附上已启用的 `cindyOfficial` 技能（B 14782 `hydrateBotProfileRuntime`）。
- **项目模式下强制继承**：除「只在群里交流」的群会话外，`skillMode`、`mcpMode`、`toolsetMode` 都被强制为 `inherit`（B 14782，原文 `ro&&!Pr&&(Br="inherit",Qr="inherit",Pn="inherit")`）。这与设置页的显式列表实际怎样配合，未验证。
- **「只在群里交流」的群会话**：`skills:[]`，`memory:false`，并清空 MCP 和工具（B 14782）。

### 装、卸、改

- **界面**（`learned.*`）：
  - 开关「使用这个技能」，提示「关闭后保留内容，伙伴暂时不用它。」
  - 「修改」，字段是「什么时候用」「做法」。
  - 「删除」，确认文案「删除后伙伴不再使用这个技能，内容无法恢复。以后需要时，可以在对话里让它重新记下。」
- **对话里的提示**：伙伴新建或更新技能时显示「已建立技能：{{title}}」/「已更新技能：{{title}}」（`bots.learning.*`，B 19107 `botLearningTracker.capture`）。
- **伙伴可用的工具**：
  - `list_teammate_skills`、`read_teammate_skill`、`save_teammate_skill`，旧名 `list_bot_skills` 和 `save_bot_skill` 仍可用（B 9895、9905）。
  - `find_teammate_capabilities`、`set_teammate_capability`（B 9898）：把已有能力加到自己身上或移除。说明原文：「复用应用已有安装和连接，不修改共享源、凭证或全局开关…新挂载在下一轮生效」。
- **上限**：名字不超过 64 字符，说明不超过 280 字符，正文不超过 64 KiB（B 13813 `BOT_SKILL_MAX_*`）。目录名须符合 `^[a-z0-9][a-z0-9-]*$`。

### 内置伙伴包（P）

**目录结构**（10 个包都是同样结构，版本 0.5.2，B 14289 `BOT_PACKAGE_IDS`）：

```
<id>/0.5.2/
  manifest.json
  assets/avatar.webp
  knowledge/method.md
  skills/<id>-ops/SKILL.md (+templates/delivery.md)
  skills/<id>-evidence/SKILL.md + scripts/*.py + templates/{input.json,contract.md}
  skills/<id>-getting-started/SKILL.md
```

**manifest 顶层字段**（`schemaVersion:2`）：

- `packageId`、`packageVersion`、`displayName`、`summary`；
- `profile`：`name`、`description`、`identitySource`、`avatar`；
- `skills[]`：`slug`、`name`、`description`、`bodyPath`、`scripts[]`、`resources[]`；
- `knowledge[]`：`id`、`title`、`type:"reference"`、`bodyPath`；
- `routines[]`：`id`、`name`、`prompt`、`triggers[]`（都是 `cron`，带 `timezone`）、`dependencies`、`enabledByDefault:false`；
- `dependencies`：`model.mode:"inherit"`；`plugins[]` 每项有 `id`、`required:false`、`connection`；
- `firstUse`：`welcome`、`firstTask`、`onboardingSkill`；
- `updatePolicy`：`preservePaths` 为 SOUL.md、memories、USER.md、credentials、history、routine-choices；`overwriteUserEdits:false`；`loaderStatus:"NOT_IMPLEMENTED"`；
- `presentation`：多语言展示、能力标签、详情、起步选项；
- `provenance`；
- `integrity.files`：每个文件的 sha256。

**两种文档的格式**：

- **技能**：标准 `SKILL.md`，frontmatter 只有 `name` 和 `description`，正文是 Markdown 操作规程，可带 `scripts/` 和 `templates/`。
- **「方法文档」**：`knowledge/method.md` 是纯 Markdown，约 600–830 字节（10 个合计 6994 字节）。文档里自述「是通用参考…记忆关闭时不导入；不能写入 USER.md 冒充已知用户事实」。

**安装时的校验**（B 14289 `readNativeBotPackage`）：

- `bodyPath` 必须是 `skills/<slug>/SKILL.md`。
- 技能的所有文件都要在 `skills/<slug>/` 下，并且逐个列进 manifest。
- 脚本标为 `executable:false`。
- `routines` 必须 `enabledByDefault:false`。
- 单个文件不超过 2 MiB，整个包不超过 16 MiB（`MAX_FILE`、`MAX_TOTAL`）。

**安装流程**：复用「导入伙伴」流程，拆成四类条目：

- 人设（personality）；
- 技能（skills，复制成伙伴自己的技能）；
- 记忆（memory，来自 knowledge）；
- 自动化（automations，导入后是停用状态）。

开场技能（onboardingSkill）不在展示列表里。

**入口与文案**（`bots.market.*`）：标题「发现伙伴」，按钮「邀请加入」，分区「知识与记忆 / 技能 / 例行任务」，例行任务标「默认关闭」，工具标「已安装 / 未安装」，以及「记忆已关闭，方法知识尚未导入；不会自动开启记忆。」

**包升级**：`loaderStatus:"NOT_IMPLEMENTED"`，说明包升级尚未实现。

## 2. 知识文档 / 资料

- **没有伙伴专属的「知识库 / 上传文档」功能**：未查到。
  - 在 `bots.*` 文案中搜过「知识」「资料」「上传文件」「添加文件」「文档」；
  - 在 B 中搜过 `botKnowledge`、`companionKnowledge`。

实际存在四条途径：

1. **包内方法文档 → 记忆**
   - 方法文档以 memory 类条目导入（B 14289，knowledge 条目的 `category:"memory"`）。
   - 记忆界面按「关于你 / 你的要求 / 项目 / 参考」分组（L `bots.memory.types`，对应 I 532 `CURATED_MEMORY_TYPES=["user","feedback","project","reference"]`）。方法文档具体落在哪一类，代码里未看到明确写死。
   - 记忆关闭时不导入（见上节文案）。
2. **关联项目**（`bots.projects.*`）
   - 文案：标题「关联项目」，说明「需要时读取项目资料。关联不会接手项目内的任务，也不会启动后台工作。」，按钮「选择项目 / 添加」，状态「位于另一台电脑」。
   - 伙伴可用的工具：`list_teammate_projects`、`set_teammate_project`（B 9895）。说明原文：「Read relevant project instructions and materials on demand with your file tools; keep project knowledge in its existing location, not your personal memory.」
   - 只能关联已登记的项目或文件夹。关联网页链接：未查到。
3. **伙伴自己的文件夹**（`bots.homeFolder.*`，标题「高级配置」）
   - 用户可点「打开文件夹」手动放入或修改文件。
   - 文案：「只有需要纠正时，才直接打开它的文件夹。」
4. **对话附件**
   - 群聊每条消息的附件有个数上限；不能把文件夹当附件：「文件夹不能作为附件，请选择其中的文件」（`bots.groupChat` 输入区文案）。

**怎么进入模型上下文：**

- **V2 项目记忆：按需检索，不全文放进提示。**
  - `AGENTS.md` 的记忆段（B 13976 `MEMORY_ROUTE`）原文：「search that directory and read only the relevant records. Its MEMORY.md is an optional on-demand index, not startup context」。
  - I 532 `loadMemoryContext` 原文：「Do not load the whole directory or index into every conversation.」
- **V1 / 非项目模式：每轮注入索引。** 把记忆索引作为「Bot Memory」快照放进提示词，伙伴用专门的记忆工具读写（B 14782 `formatMemorySnapshot("Bot Memory",…)`）。
- **关联项目**：用文件工具按需读。
- **群简介**：每次回复都参考，「伙伴每次回复都会参考最新的群简介。」（`bots.groupChat.server.settings.descriptionHint`）

**大小上限：**

| 对象 | 上限 | 出处 |
|---|---|---|
| 单条记忆 | 软上限 2048 字节，硬上限 8192 字节 | I 532 `DEFAULT_MEMORY_CONFIG` |
| 记忆索引 MEMORY.md | 4096 字节 | 同上 |
| 记忆标题 / 摘要 | 100 / 200 字符 | 同上 |
| 人设与用户资料 | 12000 个 UTF-16 单元 | B 13787 `BOT_PROFILE_SOURCE_MAX_LENGTH`；文案 `bots.profile.sourceLength` |
| 导入单项 | 128 MiB | 文案 `bots.import.itemTooLarge`；B 13787 `COMPANION_IMPORT_READ_MAX_LENGTH` |

- **导入时识别文本类型**：md、txt、json、jsonl、yaml、yml、toml、csv、log 按文本处理；媒体文件按附件处理，记忆不支持（B 14234 `memoryFileContent`）。

## 3. 伙伴自动化

- **伙伴自动化就是伙伴自己项目里的普通自动化。** 帮助文档（H）原文：「recurring or triggered work is an ordinary automation of the buddy's own project… Ask the buddy to set one up, or create it yourself.」代码中写入项目自动化配置（B 14234 `writeRoutineAutomations` → `getProjectAutomationLoader().upsertSchedule(workingDir,…)`）。
- **没有「由哪位伙伴执行」的选择框**：未查到。在自动化编辑器文案中搜过「执行者」「由谁」「选择伙伴」「指定伙伴」「伙伴执行」。
  - 绑定靠「项目目录 = 伙伴的 workspace」实现。
  - 自动化列表把这类自动化单独分组，组名「{{name}} · 伙伴」（L 9:218096 `list.section.teammate`）。
- **界面入口**：
  - 伙伴设置里有「自动化」一节（`bots.automations.*`）：「{{name}} 的项目里的自动化。在这里开关，编辑请到自动化页面。」「去自动化页面新建」。
  - 伙伴也可以用 `schedule_create`、`schedule_update` 等工具自己创建（B 9883）。
- **运行前检查**：伙伴已改到别的电脑运行、已暂停或已删除时跳过本次运行（B 15789 `withTeammateHomeGuard`）。
- **权限**：帮助文档（H）原文「Automations you set up run as your standing instructions」，与其他任务用同一权限模式。
- **结果去向：留在自动化自己的任务里，不进伙伴私聊或群。**
  - 编辑器「运行任务」有三种：「每次新建 / 持续任务 / 绑定已有任务」（L 9:222482 `editor.runSession`）。另可选「完成时发送到飞书机器人 / 企业微信群」和「静默运行」。
  - 旧版例行任务迁移时写下的说明（B 14019 `convertRoutine`）原文：「results were sent to a chat (…); they now stay in the automation's task, created paused」。
  - 投递到伙伴私聊或群：未查到。
- **内置自动化**：
  - `teammate-memory-review`，名称「{{name}} · 整理记忆」，每天 03:30（`30 3 * * *`），持续任务，无事时静默（`silentWhenIdle`）（B 14085 `botProjectMemoryReview`）。
  - 待办「Check every day」：工作日 9:00 检查，没有新事项时不打扰（H）。
- **其他相关点**：
  - 包内例行任务导入后默认关闭，文案「默认关闭」。
  - 插件可以挂一个检查点「伙伴的例行任务运行前」（L `ghosts.controlPoints.points.will-routine-run`）。
  - 删除伙伴会删掉它的自动化（L `bots.lifecycle.deleteDescription`）。

## 4. 伙伴之间互发消息

### 当前做法（0.1.143）

用的是通用「给任务发消息」工具，没有伙伴专用通道。

- **发现对方**：`list_agents`（B 9905），返回本机和其他已授权设备上的伙伴及其主对话 `session_id`。工具说明：「To talk to one, pass its session_id … to send_to_session… Do not guess IDs or poll.」
- **发送**：`send_to_session`（handoff 类，B 9888；说明文字在 B 9887 `describeSendToSession`）。传 `target_session_id` 即投递到对方的主对话。
  - 对方正在回复时，消息进入其队列，返回 `wake_kind=queued`。
  - 消息附带发送方的 `session_id`，对方可以用 `get_chat_history` 读发送方的对话。
  - 参数说明原文：「自主消息、自动化通知和结果回传不代表用户」。
- **回复**：不会自动回传。说明原文：「不会建立 Worker、父子编排或自动回传；需要回信时用普通 send_to_session」（B 9887）。
- **消息元数据**：`origin:{kind:"session", senderSessionId, senderBotId, senderBotName}`（B 17334、17360）。
- **对方怎么处理**：帮助文档（H）原文「When something else starts its turn (a message from another task or buddy, or an automation), it works like any other task under the same permission mode. There are no extra buddy-only limits」。
- **其他入口**：
  - 用户在普通任务里可以 @ 伙伴，选项文案「发消息或委派」（L 9:139261 `atMention.bot`）。
  - 群里的伙伴可以用 `send_to_user` 把消息私发到主人和该伙伴的私聊（B 9905）。仅限群会话调用，带 `idempotency_key`。
- **用户可见**：
  - 帮助文档（H）原文：「Buddies can message each other; those exchanges appear as cards in the chat.」
  - 卡片文案（`bots.directMessage.*`）：「已发消息给 {{name}}」「消息来自 {{name}}」「与 {{name}} 的 {{count}} 条消息往来」「查看伙伴之间的对话」「此对话仅供查看」。

### 防循环与次数限制

- **旧版有硬性限制。** 表 `bot_direct_message_threads` 有以下字段和约束（M 0103_bot_mode.sql:37-75）：
  - `max_messages`；
  - `expires_at`（闲置超时）；
  - `blocked_until`；
  - 同一对伙伴只允许一条进行中的对话（`uniq_bot_dm_threads_active_pair`）。
  - 对应文案：「本轮伙伴对话已到上限，双方已回到各自的主任务」「本轮伙伴对话已结束 · 只供查看」。
- **旧版机制在 0.1.143 已停用。**
  - 队列里残留的 `bot-dm:` 消息会被丢弃，代码原文 `"Buddy direct messages were retired"`（B 17589、17451）。
  - 伙伴后台委派也停用：`"Buddy background tasks were retired"`（B 17589）。
  - 这两张对话表只剩读取（B 17334 `getThread`）和删除伙伴时的清理（W 565），B 和 W 里都没有写入。
- **现行机制没有硬性次数或防循环限制**：未查到。在 B 中搜过 HOP、LOOP、MAX_HANDOFF、HANDOFF_MAX、CHAIN_LIMIT、SELF_TARGET、「发给自己」。目前靠以下几点约束：
  - **提示词**：`hand-off` 技能（B 14011）写明「A task started for a piece of work does that work itself; it does not hand it on again.」「Do not ask a task to send its result back… only when the user wants」「Do not wait in a loop.」。
  - **工具说明**：`list_agents` 的「Do not guess IDs or poll」。
  - **排队**：对方忙时只排队，不会并发执行。

## 5. 记忆与能力配置的版本、撤销

### 资料版本（数据库）

- **版本表追加写入**：`bot_profile_versions`（M 0103:89-100）。人设或能力配置有实质变化时插入新行（id 为 `<botId>:v<n>`），并把 `bot_profiles.current_version` 加 1（W 452/460/470 `bots.updateProfile`）。
- **直接改文件夹也会生成新版本**：用户改了 `SOUL.md` 或 `USER.md`，同步时派生新版本（B 13858 `syncBotProfileFromFolder` → `deriveVersion`）。
- **版本号的用途**：
  - **并发控制**：保存时带 `expectedCurrentVersion`。
  - **运行时钉住版本**：`bot_session_links.profile_version` 和 `bot_runtime_snapshots.profile_version`（M 0103:121-138），注入运行时时按钉住的版本读取（B 14782 `hydrateBotProfileRuntime`）。
  - **生命周期事件**：事件记录里带上版本号（W `bot_lifecycle_events` 的 `profileVersion`）。
- **没有查看历史版本或回滚的接口与界面**：未查到。
  - B 中对 `botProfileVersions` 的 13 处查询全部是取当前版本或会话钉住的版本。
  - 在 B 中搜过 `listProfileVersions`、`restoreVersion`、`revertProfile`、`bots.restore`；在 L 中搜过「历史版本」「版本历史」「回滚」「上一版」「恢复旧版」「撤销整理」。

### 记忆与技能文件（Git）

- **初始化**：V2 workspace 执行 `git init`，并创建首个快照「Start teammate project」（B 14085）。
- **快照时机**：套用模板、迁移记忆时各打一次快照（B 14083 `snapshotTeammateProject`、14086）。
- **纳入版本管理的范围**：`.cindy/memory/` 下的 `*.md` 计入版本，派生的 `MEMORY.md` 被忽略（B 14078 `BOT_PROJECT_MEMORY_GITIGNORE`）。
- **模板与提示里的说法**：
  - 模板 `AGENTS.md`（B 14011）原文：「may edit this file and the skills in `.agents/skills/`… Changes apply to the next task; versions are kept, so any edit can be reviewed and undone.」
  - 「整理记忆」的提示词（B 14085）原文：「Before merging or removing content, verify the evidence and keep a recoverable copy or a targeted Git commit; leave uncertain items intact.」
- **界面只显示 Git 状态**（`bots.homeFolder.repository.*`）：「Git 已就绪」「首次版本尚未保存。请重试以完成 Git 初始化。」「请…进入 workspace 子目录，配置 Git 的 user.name 和 user.email 后重试。」「请在这位伙伴所在电脑上安装 Git 后重试。」
- **伙伴记忆或技能的历史查看、回滚、「撤销整理」**：未查到。
- **记忆编辑冲突**：
  - 保存时比对 `updatedAt`，不一致报 `version-conflict`（I 532 `checkVersion`）。
  - 界面提示「{{name}}刚更新了这条记忆」，二选一「用最新内容 / 保留我的修改」（`bots.memory.changedTitle`、`useLatest`、`keepMine`）。
- **删除不可撤销**：
  - 删除记忆：「删除这条记忆？」/「{{name}}之后不会再参考「{{title}}」。」
  - 删除技能：「内容无法恢复」。
- **模板升级不覆盖用户的改动**：用户改过的文件，新模板只放到 `.cindy/template/` 待处理（B 14014 `applyTeammateTemplate`）。

## 可借鉴与不宜照搬

### 可借鉴

- **技能三层叠加，改动下一轮生效**：核心技能（不可改，随版本更新）＋伙伴自学技能（可停用、修改、删除）＋本机技能按伙伴挑选（跟随本机或显式列表）。
- **技能沉淀有节制**：只有用户明确要求才在对话里存技能，其余交给每日整理；同名即更新；有字数上限。
- **资料分两档**：小方法文档进记忆的「参考」类；大资料用「关联项目」，由伙伴用文件工具按需读。都不把全文放进提示。
- **自动化不做新概念**：伙伴自动化等于伙伴项目下的普通自动化。伙伴设置页只做开关和跳转；结果留在自动化任务里。
- **互发消息复用通用工具**：「发现 + 给任务发消息」两步，消息带来源元数据，对方忙则排队，界面用卡片展示往来。
- **版本数据钉住运行**：人设与能力配置的版本追加写入，每个会话钉住所用版本，保存时用版本号防冲突。
- **包格式可参考**：manifest、SKILL.md、Markdown 方法文档、默认关闭的例行任务、逐文件 sha256、安装时不执行脚本。

### 不宜照搬

- **撤销对用户不可用**：记忆与技能的版本依赖本机 Git（要装 Git，还要配置 user.name 和 user.email），但界面不能查看或回滚；资料版本表也没有回滚入口。
- **互发消息缺少硬限制**：旧版的「每轮上限、闲置超时」已经停用，现在只靠提示词约束，存在伙伴之间来回转发的风险。
- **技能范围语义不清**：项目模式下运行时把技能、MCP、工具全部强制为继承，与设置页的显式列表并存，最终以哪个为准不清楚。
- **两处仍是半成品**：
  - 包升级标为 `NOT_IMPLEMENTED`；
  - 方法文档只是小于 1 KB 的通用说明，而且要开着记忆才会导入，作为「知识文档」能力的参照价值有限。
- **自动化绑定依赖「伙伴即项目」架构**：自动化不能直接指定伙伴，结果也不进伙伴会话，全靠伙伴项目目录间接绑定。

## Caveats / Not Found

- 结论全部来自静态阅读压缩后的代码和文案，没有运行应用验证；行号指压缩文件的物理行。
- 第 1 节「项目模式下强制继承」与帮助文档描述的设置页行为是否冲突，未验证。
- 包内方法文档导入后具体落在哪种记忆类型，代码里未看到写死。
- 明确未查到的项目：
  - 伙伴知识库或文档上传；
  - 以链接作为资料；
  - 自动化里「执行伙伴」的选择；
  - 自动化结果投递到伙伴私聊或群；
  - 现行互发消息的次数与防循环限制；
  - 资料、记忆、技能的历史版本查看、回滚和「撤销整理」。
