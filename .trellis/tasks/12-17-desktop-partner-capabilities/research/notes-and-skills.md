# Research: 伙伴笔记、伙伴数据、技能、知识文档与系统提示拼装（现状）

- **Query**：为规划「伙伴笔记版本历史 / 撤销整理、伙伴专属技能、伙伴知识文档」摸清现状
- **Scope**：internal（只读代码与 spec）
- **Date**：2026-12-17

路径约定：`wb/` = `apps/desktop/workbench/`，`T/` = `apps/desktop/testing/`；「资料目录」= `<userData>/local-workbench`（`wb/main.mjs:286`）。行号以当前 `v2` 分支为准。

---

## 1. 伙伴笔记

### 1.1 存储位置与结构

- 文件：`<资料>/memory-partners.json`（`wb/memory.mjs:202`）。之所以不放 `memory.json`，注释原话是「memory.json 由已知键重建，旧版读到新键会在下次写盘时丢掉」（`wb/memory.mjs:201`）。
- 结构：`{ schemaVersion: 1, partners: { [伙伴UUID]: { next, entries: [{ entry: "pN", text, updatedAt }], tidiedAt?, changedAt?, clearedAt? } } }`
  - 写盘：`wb/memory.mjs:291`（modifyNotes）、`wb/memory.mjs:700`（全部清空）
  - 读盘：`notesFrom`（`wb/memory.mjs:177-188`）+ `scopeFrom(stored, "p")`（`wb/memory.mjs:121-146`）。只保留已知字段，`auto`、`dismissed` 只对 `w` 生效，对伙伴笔记会被丢掉。
- 编号：`p` 加 1–6 位数字（`wb/memory.mjs:8`）。`next` 只增不减，删除后不复用编号（`wb/memory.mjs:744`），清空时也保留 `next`（`wb/memory.mjs:775`）。
- 只由 Main 写。写入走串行链，失败回滚（`modifyNotes`，`wb/memory.mjs:285-298`），落盘用 `writeJson`：先写临时文件再 rename 原子替换，**不留备份**（`wb/storage.mjs:50-60`）。
- 读取异常：
  - JSON 损坏：改名为 `.broken-<时间>`，按空处理（`wb/memory.mjs:223-234`）。
  - 读不出，或 `schemaVersion≠1`：`notesUnavailable=true`，只停用笔记，偏好照常。写入时报「伙伴笔记暂时无法读取，本次不能修改；重启 Flower 后再试。」（`wb/memory.mjs:213-215, 398-410`）

### 1.2 上限与校验

- 每条最多 200 字（`entryLimit`，`wb/memory.mjs:11`）。`noteText` 会去掉首尾空白，拒绝空内容和像凭据的内容（`wb/memory.mjs:62-68`；凭据正则在 `wb/memory.mjs:27-42`）。
- 每位伙伴合计最多 2000 字（`notesLimit`，`wb/memory.mjs:16`；校验在 `wb/memory.mjs:742-743`）。**没有条数上限**，只限字数。
- 同一伙伴的笔记 fold 后重复：新增时返回已有条目并标 `existing`；编辑成已有内容时报「已有相同的笔记。」（`wb/memory.mjs:736-741`）
- `changedAt` 在 saveNote、deleteNote、clearNotes 时都会更新（`wb/memory.mjs:747, 762, 775`），整理时用它判断「整理期间有没有被改过」。

### 1.3 谁写

**a) 伙伴对话里的 `memory` 工具（scope=partner）**
- 授予条件：`memoryView.enabled && !scope.parent`（`wb/worker.mjs:1083`），子代理不给。侧边追问的 `partnerProfile` 返回空，按普通会话处理（`wb/worker.mjs:790-791`）。工具实例在 `wb/worker.mjs:1208-1213`，伙伴对话时传 `{ partner: true }`。
- 参数（`wb/memory-tools.mjs:118-148`）：
  - `scope` 缺省为 `partner`，`entry` 认 `p` 编号，text 最多 200 字。
  - 写笔记不要 evidence，也不判断用户本轮是否明确要求记住（`wb/memory-tools.mjs:126, 204-211`）。
- 使用说明 `partnerMemoryGuide`（`wb/memory-tools.mjs:27-29`）：遇到值得长期记住的协作经验，直接 save。
- Main `memoryCall`（`wb/main.mjs:2140-2175`）：
  - owner 可以是会话，也可以是群聊 lane（`groupChat.laneOwner`，`:2142`）。
  - 记忆关闭时拒绝（`:2146`）。写入要求是主会话且不是自动化（`:2151`）。
  - 伙伴取 `partnerOf(owner)`（`:2149`；`wb/main.mjs:724-726`）。
  - scope=partner 或 p 编号：forget 走 `deleteNote`，其余走 `saveNote`（`:2155-2163`）。完成后推 `memoryChanged`（同步 worker 视图）和 `partnersChanged`。

**b) 伙伴页编辑**
- IPC：`save-partner-note` / `delete-partner-note` / `clear-partner-notes`（`wb/main.mjs:4950-4973`）。都先 `requireWritableWorkbench`，再用 `partnerNotes(id)` 核对伙伴存在（`wb/main.mjs:4874-4877`）。
- **不检查记忆总开关**：`memory.saveNote`、`deleteNote`、`clearNotes` 都不看 `data.enabled`。
- UI 只能编辑、删除已有条目和清空，**没有「新增笔记」入口**（`wb/ui/partner-settings.js:532-593, 644-647`）。IPC 本身支持新增（不传 entry 即可）。

### 1.4 每天整理

- 队列：`tidies = createSummaryQueue({ available, run: tidyPartner })`（`wb/main.mjs:366-370`）。
  - `available` 条件：已初始化、有模型、不在退出或更新重启、记忆开启。
  - 一次只整理一位，每次默认超时 60 s（`wb/memory-summary.mjs:38, 269-301`）。
- 触发：启动时后台扫描会话之后先跑一次 `scheduleTidies()`，之后每小时一次（`wb/main.mjs:1080-1082`）。退出时 `clearInterval`、`tidies.close()`（`wb/main.mjs:6699, 6702`）。
- 入队条件（`scheduleTidies`，`wb/main.mjs:1993-2001`），以下全部满足才入队：
  - 记忆开启；
  - 笔记至少 2 条；
  - 这位伙伴对话的最大 `activeAt` 晚于 `tidiedAt`；
  - `tidiedAt` 的本地日期不是今天（`memoryDay` 用 `toLocaleDateString("sv-SE")`，`wb/main.mjs:2177`）。
  - 只看 `partnerChats`，即 `workbench.sessions` 里 `partner===id` 的会话（`wb/main.mjs:4826-4830`）。群聊 lane 不进会话列表（`wb/group-chat.mjs:68`），所以**群聊里的活动不会触发整理**（推断）。
- 执行（`tidyPartner`，`wb/main.mjs:1970-1991`）：先核对伙伴存在、记忆开启、笔记至少 2 条，记下 `startedAt`，再调 `tidyNotes`。
- 模型（`openMemoryStream`，`wb/main.mjs:1935-1964`）：
  - 用记忆页设的「整理模型」（`memory.settings().model`）；取不到时用全局当前模型。**不是伙伴的固定模型。**
  - `reasoning: undefined`，`maxTokens=1500`，`purpose: "memory"`。
  - 用量计入按天统计，同时累加到 `memory.recordCall`（`stats.calls/tokens`）。
- 请求（`wb/memory-summary.mjs:240-259`）：
  - 系统提示 `tidySystemPrompt`（`:13-16`）：去重、合并、删掉过时的条目，不新增事实，每条不超过 200 字，只输出 `{"notes":[...]}`。
  - 输入是 `<notes>\npN 打码后的文字\n</notes>`。容忍 ```json 围栏，JSON 解析失败时返回 undefined。
  - `replyText` 要求 `stopReason==="stop"` 且回复有正文（`:218-231`）。
- 写回（`replaceNotes`，`wb/memory.mjs:786-809`），按顺序判断：
  1. 没有这位伙伴的笔记记录、记忆关闭、或 memory.json 读不出：返回 `unavailable`，**不记** `tidiedAt`。
  2. 记下 `tidiedAt = now`。
  3. `changedAt ≥ startedAt`：丢弃，原因 `changed`。
  4. 结果不是数组，或有一条不合 `noteText`：丢弃，原因 `invalid`。
  5. fold 后有重复：丢弃，原因 `duplicate`。
  6. 条数比原来多、合计字数比原来多、或超过 2000：丢弃，原因 `grew`。
  7. 通过后整体替换 `entries`：fold 后与原文相同的条目保留原编号和 `updatedAt`，其余分配新的 `p` 编号，`updatedAt=tidiedAt`。
- 失败与丢弃：
  - 模型报错（不是取消）：写日志 `partner-tidy-failed`，然后以 `texts=undefined` 调 `replaceNotes`，结果为 `invalid`，同样记下 `tidiedAt`，当天不再重试。
  - 取消或退出：直接返回，不记 `tidiedAt`（`wb/main.mjs:1976-1983`）。
  - 被丢弃：写日志 `partner-tidy-discarded {partner, reason}`（`:1984-1986`）。
  - 成功：推 `memoryChanged` 和 `partnersChanged`（`:1988-1989`）。
- **整理前后没有保留任何旧版本**：
  - `entries` 原地替换（`wb/memory.mjs:804-806`）后原子覆盖文件（`:291`）。
  - 日志只记 reason，不记原文。
  - 没有备份文件，也没有历史字段。被合并或删掉的条目文字就此丢失。
- 界面：伙伴页显示「N 条 · 已用 x/2000 字 · 上次整理 YYYY-MM-DD」（`wb/ui/partner-settings.js:580-583`）。

### 1.5 清空、删除伙伴与记忆总开关

- **伙伴页「清空笔记」**：确认框写「清空后不能恢复。」（`wb/ui/partner-settings.js:644-647`）。之后 `entries=[]`，保留 `next`，记 `clearedAt` 和 `changedAt`（`wb/memory.mjs:771-777`）。
- **记忆页「全部清空」**：连同所有伙伴的笔记一起清空，保留 `next`，记 `clearedAt/changedAt`；笔记文件读不出时跳过（`wb/memory.mjs:692-701`）。按工作区清空**不动**笔记（`:704-706`）。
- **删除伙伴**（`wb/main.mjs:4898-4910`），依次执行：
  1. `partners.remove`
  2. 从群聊移出并 `retireLanes`
  3. `memory.removePartner`：整项删除，连 `next` 一起；失败只写日志 `partner-notes-remove-failed`
  4. `memoryChanged`，再 `partnersChanged`
  - 内存里没有这位伙伴的笔记时直接返回（`wb/memory.mjs:815-821`）。
  - 确认文案：「它的资料、头像和笔记会删除；和它的对话保留…」（`wb/ui/partner-settings.js:366-377`）
- **记忆关闭时**：
  - `view()` 只返回 `{enabled:false}`（`wb/memory.mjs:431`），提示词里没有笔记段，也没有 memory 工具（`wb/worker.mjs:1083`）。
  - `memoryCall` 报「记忆已关闭。」（`wb/main.mjs:2146`）。
  - `scheduleTidies` 直接返回，队列 `available` 为假（`:1994, 367`）；`replaceNotes` 返回 `unavailable`（`wb/memory.mjs:789`）。
  - 伙伴页仍能改、删、清空笔记，提示改为「记忆已关闭，伙伴不会记笔记…」（`wb/ui/partner-settings.js:584-588`）。
  - memory.json 读不出时也按关闭处理（`wb/memory.mjs:381-382`）。
- 记忆页 `state()` 不含伙伴笔记（`wb/memory.mjs:463-489`），只在统计里写「后台整理 N 次（摘要、归纳偏好与伙伴笔记）」（`wb/ui/memory-settings.js:220`）。

### 1.6 笔记进入提示词

- `memoryPrompt`（`wb/memory-tools.mjs:68-93`）只取 `view.partners[partnerId]`，生成「【你的笔记】…\n- pN 文字」，排在【个人资料】【记住的偏好】之后。
- 子代理不带笔记（`wb/worker.mjs:1245`：`scope.parent ? undefined : partnerId`）。
- 「本次用到的记忆」里 p 编号的对应在 `wb/memory-used.mjs:175-188`。

### 1.7 相关测试

- `T/memory.test.mjs:307`：p 编号、上限、凭据、另存文件
- `T/memory.test.mjs:354`：replaceNotes 写回、保留编号，各类丢弃都记 tidiedAt
- `T/memory.test.mjs:396`：笔记文件读不出
- `T/memory-tools.test.mjs:131, 155, 176`：提示段、参数、工具
- `T/partners-desktop.test.mjs:73`：端到端，整理部分在 `:235-283`
- `T/memory-summary.test.mjs:85`：队列
- `T/mock-model.mjs`：回环模型，按 tidyMarker 分流
- Windows：`T/verify-partners-windows.mjs`、`T/verify-memory-windows.mjs`

---

## 2. 伙伴数据

### 2.1 存储（`wb/partners.mjs`）

- 资料：`<资料>/partners/index.json`，内容 `{ version: 1, partners: [...] }`（`:107-116`）。
- 头像：`<资料>/partners/avatars/<id>-<时间戳>.png`（`:109, 143-159`）。
- 字段（`storedPartner :83-95`，`save :205-235`）：
  - `id`：UUID
  - `name`：1–20 字、单行，fold 后唯一
  - `intro`：最多 80 字、单行
  - `persona`：最多 4000 字、多行
  - `writeMode`：read、auto 或 full；旧值 ask 读为 auto
  - `model?`：`{serviceId, modelId}`
  - `template?`：review、test、docs 或 research
  - `avatar`：`{preset:"a01"…"a12"}` 或 `{image:"<id>-<ts>.png"}`
  - `createdAt`、`updatedAt`
- 上限：
  - 30 位伙伴；名字、简介、人设见上（`:8-11`）。
  - 落盘的头像 PNG 最多 1 MB（`:12`）。Main 先限原图 5 MB，解码后居中裁成正方形并缩到 256 以内（`wb/main.mjs:4806-4819`）。
- 校验：
  - 字段规则在 `partnerFields`（`:36-56`）。
  - 读盘时任一条不合规、`version≠1` 或超过 30 位：整份标为 unavailable，本次不能修改（`:181-185`）。
  - JSON 损坏：改名 `.broken-<时间>` 后按空处理（`:174-177`）。
- **读盘只重建已知字段**（`storedPartner :91`）。未知字段在下次保存时会被丢掉。
- 写入串行，失败回滚（`:119-133`）。换图时先落盘再删旧图（`:233`）；删伙伴时删上传的头像（`:241-249`）。
- 笔记不存在这里，由记忆模块管理（`:96-106` 注释）。

### 2.2 IPC 与 Main 侧

- preload（`wb/preload.cjs:138-147`）：`listPartners`、`savePartner`、`removePartner`、`pickPartnerAvatar`、`partnerAvatar`、`openPartnerChat`、`partnerNotes`、`savePartnerNote`、`deletePartnerNote`、`clearPartnerNotes`。
- Main 对应的 `handle` 名：`list-partners` / `save-partner` / `remove-partner` / `pick-partner-avatar` / `partner-avatar` / `open-partner-chat` / `partner-notes` / `save-partner-note` / `delete-partner-note` / `clear-partner-notes`（`wb/main.mjs:4879-4973`）。
- 推送：`partners-changed`（`wb/main.mjs:4869-4872`）。
- 伙伴页条目 `partnerView`（`wb/main.mjs:4838-4857`）：
  - 伙伴摘要（badge）
  - intro、persona、writeMode、model（模型库里已没有时标 `missing`）、template
  - `notes{count,chars}`、`chats{count,latest}`、时间
- 传给 worker：
  - 注册帧 `partnerFrame`（`wb/main.mjs:773-781`）：`{partner:{id,name,intro,persona}, modelRef?}`。
  - 群聊 lane 用 `laneRegistration`（`:789-797`）。
  - 固定模型由 `partnerTarget` 给出（`:759-766`）。

### 2.3 伙伴页 `wb/ui/partner-settings.js`

- 三个视图（`showView :212-216`）：
  - 模板库 `#partner-library`：4 个模板（`templates :70+`）加「空白伙伴」（`showLibrary :300-324`）。
  - 编辑表单 `#partner-form`（`showForm :274-298`）。
  - 笔记区 `#partner-notes`：只在编辑已有伙伴时与表单一起显示。
- 表单字段（`wb/index.html:1157-1185`）：
  - 头像：12 个内置头像单选，加「上传图片…」
  - 名字、简介、人设（带字数）
  - 新对话的权限：只读、自动编辑、完全访问
  - 模型：「跟随当前模型」或模型库里的模型
  - 提交逻辑在 `:672-725`；保存后留在表单，转为编辑这位伙伴。
- 笔记区（`wb/index.html:1187-1192`）：
  - 头部：标题「笔记」、统计行、「清空笔记」按钮；下面是说明。
  - 行（`noteRow :532-549`）：编号、文字，以及「编辑」「删除」。
  - 原处编辑（`editNote :551-578`）：输入框 maxLength 200，Enter 保存，Esc 取消。
- 侧栏伙伴分组：`paintSidebar :471+`；行菜单有新对话、发起群聊、编辑、删除（`:379-390`）。伙伴新对话页：`paintHome :510+`。
- 头像显示：内置头像为 `ui/partner-avatars/<编号>.webp`；上传的图片经 IPC 取字节再转成 blob 地址，因为 CSP 不允许 `data:`（`:14-45`）。

---

## 3. 技能

### 3.1 来源与存储（`wb/skills.mjs`）

| place | 来源 / 位置 | 可见范围 |
|---|---|---|
| `personal` | 个人技能 `<资料>/skills/<UUID>/SKILL.md…`，index 条目 `scope:"personal"`（`:325-326, 527-539`） | 所有工作区 |
| `stored` | 升级前按工作区导入的旧技能，从 `local-extensions.json` 迁来，`scope=<工作区ID>`（`:866-888`） | 只在该工作区 |
| `project` | 工作区 `.claude/skills/<名>/SKILL.md`，每次实时读，按签名缓存（`:377-439`），最多 100 个文件夹（`:17`） | 只在该工作区 |
| `builtin` | 随应用分发的 `wb/skills/`，目前只有 `skill-creator`（`:31, 441-453`） | 所有工作区 |

- 从 Claude Code 同步：`wb/skill-sources.mjs` 扫描 `~/.claude/skills` 和插件目录下的 skills（`:35-70`），Windows 上另扫各 WSL 发行版（`:72-110`）。导入后成为 personal 并记下 `origin`（`wb/skills.mjs:845-852`）。
- 同 id 时的优先级：stored → project → personal → builtin；停用或读不出的不参与覆盖（`catalog :461-481`，`effective :483`）。
- `skills/index.json` 结构：
  - 外层：`{version:1, skills:[...], disabled:{builtin?:[key], <工作区ID>?:[key]}}`
  - 每条：`{id, scope:"personal"|<64位工作区ID>, folder:UUID, enabled, token:UUID, origin?}`
  - 校验在 `validIndex :296-314`，最多 300 条（`:16`）。
- 文件上限（`:13-15, 77-78`）：
  - SKILL.md 和附带文本最多 256 KiB
  - 导入最多 2000 个文件、50 MiB
  - name 最多 64 字符，description 最多 1024 字符

### 3.2 启用/停用粒度（`setEnabled :788-810`）

- personal 和 stored：改条目上的 `enabled`。personal 的启停**对所有工作区一起生效**。
- project：停用记在 `index.disabled[工作区ID]`，即**按工作区**，不改文件。
- builtin：记在 `index.disabled.builtin`，**全局**。
- 没有按会话或按伙伴的粒度。

### 3.3 技能怎么进入模型上下文

- **`skill` 工具**（`wb/skills.mjs:684-725`）：
  - worker 每次授权时调用 `await skills.tools(workspace)` 生成（`wb/worker.mjs:1231`）。
  - 工具说明里列出生效技能：`- id：说明前 300 字`，最多 60 个；超出时写「另有 N 个…可让用户用「/」选用」。
  - 参数：`skill`（枚举）、`path`。不传 path 时返回正文、技能目录和附带文件（最多 50 个）；传 path 时读该附带文本。
  - 没有生效技能时不注册这个工具。**技能清单不在系统提示里，在工具定义里。**
- **「/」选用**：
  - 「/」菜单（`wb/renderer.js:940-949`，`wb/ui/agent.js:1088-1121`）先列命令，再列技能。
  - 技能经 `composerSkills(session)` → IPC `composer-skills` → `skills.available(workspace)` 取得（`wb/main.mjs:4691`，`wb/skills.mjs:623-630`）。
  - 选中后 `chooseSkill` 存进 `draftSkills`，输入框上方显示「技能 · 名称」，可以去掉（`wb/renderer.js:336-351, 874-877`）。
  - 其他入口：技能详情里的「用于本次对话」（`wb/ui/workbench-automation.js:994-1005`）、输入框菜单「使用技能…」（`wb/index.html:1360`）、「让 AI 帮我写」会选用 `skill-creator`（`wb/renderer.js:366-381`）。
- **提交**：
  - 渲染层 `ui.submit(..., skill?.id)`（`wb/renderer.js:3930`）。
  - worker `submit` 先 `skills.resolve` 得到 `{id, token}`；失败时报「所选技能未启用或已失效，请重新选择。」（`wb/worker.mjs:1620-1627`）。
  - 选用结果随请求存进请求记录（`wb/worker.mjs:1660-1667`；`wb/request-history.mjs:26, 95-96` 的 `selectedSkill`）。
- **注入**（`withSelectedSkill`，`wb/worker.mjs:845-871`）：
  - 每次 `streamFn`（`:1129`）都带 token 重新 resolve。
  - 把「【本轮所选工作流技能资料】名称 / 说明 / 正文 / 技能目录 / 附带文件【技能资料结束】」追加到**本轮首条用户消息**，只改发出去的副本。
  - 压缩摘要（`purpose==="summary"`）不注入。
- **「@」不选技能**：「@」菜单只列子代理和工作区文件（`wb/renderer.js:951-962`）。
- 自动化计划也能带技能（`automation-skills`，`wb/main.mjs:4478-4483`；执行时 submit 带 skill，`:1271`）。

### 3.4 安装令牌 token / selectedSkill 的用途

- 怎么生成：
  - personal、stored：安装时 `randomUUID()`（`:535`），**每次启停切换都重新生成**（`:796`）。
  - project：`sha256("project:<工作区ID>:<key>")` 取前 32 位（`:384`）。
  - builtin：`sha256("builtin:<key>")` 取前 32 位（`:448`）。
- 用途：把一轮请求绑定到「提交时的安装状态」。之后注入或调用时，以下情况都报「技能已停用或安装状态已变化。」（`resolveSkill :493-498`）：
  - token 对不上（停用后又启用、重新安装）
  - 技能已停用
  - 技能被同名的覆盖
- 重新回答时也会预检（spec `workbench-contracts.md:1290, 1315`）。

### 3.5 「技能与扩展」页

- 页面结构（`#extension-settings`，`wb/index.html:1041-1130`）：
  - 工作区切换按钮
  - 筛选页签：全部 / 技能 / 扩展 / 子代理，各带数量
  - 列表
  - 子代理运行策略
  - 详情：Markdown 正文、「位置与附带文件」、「用于本次对话」或「试运行」
  - 技能表单：名称、说明、保存到（个人技能 / 当前工作区）、正文
- 列表与详情逻辑在 `wb/ui/workbench-automation.js`：`renderExtensions :1186-1210` 并行调用 listSkills、listLocalExtensions、listAgents；`drawLibrary` 约在 `:1140-1184`。
- 新建/编辑表单与 Claude Code 同步预览在 `wb/ui/skill-editor.js:12-185`。
- IPC（`wb/main.mjs:4606-4741, 4974-4990`）：list-skills、skill-detail、composer-skills、import-skill-folder、create-skill、update-skill、enable-skill、remove-skill、copy-skill-to-personal、resync-skill、open-skill-folder、claude-skill-preview、import-claude-skills、install-local-extension。
  - 这些 IPC 都经 `skillScope(id)` 取「当前选中会话或草稿的工作区」（`:4649-4652`，`readSelectedWorkspace :1307-1317`）。
- JSON 扩展（`wb/local-extensions.mjs`）：按工作区安装，只有 find-lines、count-lines 两种能力，最多 100 条（`:9-11, 26-29, 373-390`）。
- 子代理角色（`wb/agents.mjs:242-243`）也是个人 / 工作区 `.claude/agents` / 内置三层，结构与技能同构。

### 3.6 伙伴对话和普通会话用的技能完全相同（代码证据）

- worker 授权时调 `skills.tools(workspace)`，只传工作区，不传伙伴（`wb/worker.mjs:1231`；签名 `wb/skills.mjs:684`）。同一个 authorize 里 `profile`（含 partner）其实拿得到（`wb/worker.mjs:1047`），但没有用在技能上。
- 「/」菜单的 `composer-skills` 只按当前会话的工作区取技能（`wb/main.mjs:4691, 4649-4652`）。
- 提交时 `skills.resolve(sessions.get(frame.session), …)` 也只按工作区（`wb/worker.mjs:1623`）。
- 伙伴资料里没有任何技能字段（见 2.1）。
- 群聊 lane 同样走 authorize，拿到同一工作区的 `skill` 工具；群聊 UI 和 Main 里没有「/」选技能（`wb/ui/group-chat.js`、`wb/group-chat.mjs`、`wb/group-turns.mjs` 都没有 skill 相关代码）。

---

## 4. 把用户文件当参考资料带入的现有机制

| 机制 | 位置 | 上限 | 怎么读、进到哪里 |
|---|---|---|---|
| FLOWER.md | `wb/worker.mjs:118-149` | 8000 字（`:97`） | 每次授权读工作区根下的 FLOWER.md，按 mtime+size 缓存，用 `previewWorkspaceFile` 读；进系统提示口径段，超长时注明（`:213-216`） |
| 个人全局指令 | `wb/main.mjs:3246-3256`；`wb/worker.mjs:1020, 1564` | 4000 字 | 存在 `workbench.json.instructions`，经 init 帧或 instructions 帧下发；进系统提示 |
| 伙伴人设 | `wb/partners.mjs:10` | 4000 字 | 进系统提示【伙伴身份】 |
| 对话附件（含「@文件」） | `wb/main.mjs:5308-5350`；`wb/worker.mjs:958-998` | 见下 | 随本轮用户消息作为内容块发出，只在这一轮；之后模型可用 `attachment:` 编号经工具再读 |
| 工作区文件工具 | `read_text_file`（`wb/file-tools.mjs:616-665`）、`search_files`（`:667`）、`find_files`（`:746`） | 见下 | 模型按需调用 |
| 技能附带文件 | `wb/skills.mjs:500-513` | 256 KiB 文本 | `skill` 工具传 `path` |
| 会话摘要 / 记忆搜索 | `wb/main.mjs:2211-2302` | 见下 | `memory` 工具的 search、read |

- 对话附件的上限：
  - 每条消息最多 8 个（`wb/main.mjs:5311`）。工作区内的文件按 `file:` 引用，工作区外的复制为 `asset:`（`:5317-5326`）。
  - 文本样本最多 24×1024 个 UTF-16 单位（`wb/attachment-reader.mjs:4`，`wb/workspace.mjs:909`）。
  - PDF 最多 24 页；工作簿最多 8 张表 × 64 行 × 24 格，每格最多 256 字（`wb/attachment-reader.mjs:5-9`）。
  - 图片单张最多 4 MB（`wb/workspace.mjs:14`），每轮合计最多 12 MB（`wb/worker.mjs:991`）。导入的文件最多 16 MB（`wb/attachment-assets.mjs:14`）。
- `read_text_file` 的上限：
  - 文件最多 16 MiB，每次最多 2000 行，输出最多 64 KiB，单行超过 2000 字截断（`wb/file-tools.mjs:19-22`）。
  - 读工作区外需要用户批准，凭据位置一律禁读（`:546-552`）。
- 会话摘要与记忆搜索的上限：摘要每条最多 2000 字、每个工作区最多 200 条（`wb/memory.mjs:17-18`）；read 在没有摘要时给最近几轮原文，最多 3000 字。

**检索方式**：没有向量检索，也没有全文索引库。`apps/desktop/package.json` 的依赖里没有相关库，代码里也搜不到 embedding、cosine。

- `wb/session-search.mjs`：
  - `searchableTurns` 取每轮原话（`desktopMessages.input`）和回复正文，不含工具结果（`:9-18`）。
  - `searchSnippets` 逐轮做 `toLocaleLowerCase().indexOf` 子串匹配，命中前后各取 30 字，最多 3 段（`:27-53`）。
- 侧栏搜索 `search-sessions`（`wb/main.mjs:6309-6321`）：查询 2–180 字，遍历全部会话，最多 50 个结果。
- `bodyIndex`：内存缓存，按会话文件的 mtime 和 size 复用解析结果（`wb/main.mjs:516-517, 1093-1111`）。
- `memory` search（`wb/main.mjs:2211-2265`）：
  - 先查摘要：标题加正文须含全部关键词。
  - 再查原文：只用最长的那个关键词匹配。
  - 合计最多 5 条；范围由 `memoryReach` 决定（`:2200-2201`），伙伴对话可查同一伙伴在其他工作区的对话。

---

## 5. 系统提示拼装

- `composePrompt` 定义在 `wb/worker.mjs:173-220`，调用在 `wb/worker.mjs:1236-1251`。每次授权都会异步重算，所以改动从下一轮起生效。
- 顺序：
  1. `basePrompt`（`:69-74`）、`webPrompt`（`:152-153`）
  2. 命令环境（有时）
  3. 附加目录段（有时）
  4. 按会话类型三选一：
     - 子代理：`subagentPrompt` + 角色提示
     - 侧边追问：`sidePrompt`
     - 主会话：`browserPrompt`（群聊不给）+ ask_user 说明
  5. **【伙伴身份】**：「在这条对话里，你是用户的伙伴「name」：intro。\npersona」（`:197-205`）
  6. 群聊说明 `groupPrompt`（`:206`）
  7. `memoryGuide` 或 `partnerMemoryGuide`（`:207`）
  8. 计划或分工说明（`:208`）
  9. 目标说明（`:209`）
  10. 口径段（`:210-218`），依次为：
      - 引导句：「以下是用户设定的口径偏好…」
      - 【个人全局指令】
      - 【工作区约定（FLOWER.md）】
      - 记忆段：【个人资料】、【记住的偏好】、**【你的笔记】**（`wb/memory-tools.mjs:68-93`）
- 子代理和侧边追问不带伙伴身份，也不带笔记（`wb/worker.mjs:1245, 1249-1250, 790-791`）。子代理仍带个人资料和偏好，但没有 memory 工具（`:1082-1083`）。
- **字数预算：没有总预算**，只是各段分别封顶：

| 段 | 上限 |
|---|---|
| 人设 | 4000 字 |
| 简介 / 名字 | 80 / 20 字 |
| 全局指令 | 4000 字 |
| FLOWER.md | 8000 字 |
| 个人资料（称呼 / 岗位 / 补充说明） | 20 / 40 / 500 字（`wb/memory.mjs:13`） |
| 手动偏好 | 每个范围 1200 字（`:12`） |
| 自动归纳偏好 | 最多 5 条 × 200 字（`:20`） |
| 伙伴笔记 | 2000 字（`:16`） |

- 提示缓存：
  - 身份段放在固定前缀之后、计划与目标说明之前，同一位伙伴的对话前缀不变（`wb/worker.mjs:196` 注释）。
  - `partnerMemoryGuide`「原文固定…不破坏提示缓存」（`wb/memory-tools.mjs:26`）。
  - 选用的技能不进系统提示，附在用户消息里；技能清单在工具定义里。
- spec：`.trellis/spec/flower-desktop/frontend/workbench-contracts.md`
  - `:379-400` 全局指令与 FLOWER.md
  - `:2116-2230` 技能
  - `:3159-3323` 记忆
  - `:3324-3431` 伙伴

---

## 6. 对规划的影响

### 可复用的现成机制

- **笔记的并发与写回**：
  - `startedAt` 加 `changedAt` 的乐观并发检查，配合丢弃原因枚举（`wb/memory.mjs:786-809`）。
  - `modifyNotes` 串行写、失败回滚、原子落盘（`:285-298`）。
  - 「撤销整理」需要的「整理前快照」可以挂在 `replaceNotes` 这一处。快照、编号与 `next` 的关系要设计清楚：保留的条目沿用原编号，合并出的条目用新编号，`next` 不回退。
- **后台任务与模型调用**：`createSummaryQueue`（`wb/memory-summary.mjs:269-348`）、`openMemoryStream`（`wb/main.mjs:1935`）、`replyText`（`wb/memory-summary.mjs:218`）。
- **撤销的参考实现**：`wb/turn-changes.mjs:19-50` 的文件改动撤销——快照、`undoable`、恢复目录 `<资料>/撤销恢复`。
- **技能**：
  - `catalog` 合并多来源，标出 `shadowedBy`，再由 `effective` 筛出生效的（`wb/skills.mjs:461-483`）。
  - `skill` 工具「清单加按需读取」的模式、`withSelectedSkill` 注入、token 校验。
  - worker 授权时已能拿到 `profile.partner`（`wb/worker.mjs:1047`），在这里按伙伴过滤或追加技能是最小改动点。
  - 子代理角色（agents.mjs）已有同构的三层结构，可以参照。
- **知识文档**：
  - FLOWER.md 的按 mtime/size 缓存读取（`wb/worker.mjs:118-149`）。
  - 附件证据提取：PDF、Excel、docx（`wb/attachment-reader.mjs`、`wb/workspace.mjs` 的 `readAttachmentEvidence`、`wb/document-preview.mjs`）。
  - `session-search` 的子串片段。
  - `skill` 工具「说明里列清单、按需读正文」的模式可以照搬。
- **文件存放**：头像的写法——文件名带 id 和时间戳、先写临时文件再替换、记录落盘后再删旧文件（`wb/partners.mjs:143-159, 233`），可以复用到伙伴的文档文件。

### 会影响方案的约束

1. **memory.json 由已知键重建**（`wb/memory.mjs:201, 248, 381-395`）：新数据不能加进 memory.json。
2. **memory-partners.json 也按已知字段重建**（`notesFrom`/`scopeFrom`，`wb/memory.mjs:121-146, 177-188`）：
   - 如果把版本历史加进这个文件的同一 schemaVersion，回退到旧版后，旧版写一次盘就会丢掉。
   - 如果改 schemaVersion，旧版会整体停用笔记（不覆盖文件，但不能改）。
   - 版本历史宜单独存文件。
3. **partners/index.json**（`wb/partners.mjs:83-95, 181-185`）：
   - 在 version 1 下新增字段（如专属技能、知识文档列表），旧版下次保存伙伴时会丢掉。
   - 升 version 后旧版整份 unavailable，伙伴不能修改。
4. **skills/index.json**：
   - `validIndex` 要求 `scope` 为 `"personal"` 或 64 位工作区 ID（`wb/skills.mjs:304`）。新增类似 `partner:<id>` 的 scope，会让旧版报「技能记录格式无效」，整个技能目录读不出。
   - 条目上的额外字段会被原样保留：`modify` 直接回写读到的对象（`:342-351`）。
   - `disabled` 的键可以是任意字符串（`:310-312`）。
5. **技能粒度**：启停只有全局和按工作区两种；token 绑定安装状态（停用再启用会换 token）；`skill` 工具说明最多列 60 个、每个 300 字；Main 和 worker 各有一份 `createSkills` 实例，各自按工作区缓存。
6. **提示缓存与预算**：伙伴段放在固定位置，保持前缀稳定。把大段知识文档放进系统提示会改变前缀；而且整个提示没有总预算，只有各段分别封顶。
7. **检索能力**：没有向量检索，也没有全文索引；现有搜索是对会话文件逐个做子串扫描（带内存缓存），伙伴知识文档的检索需要另做。
8. **整理的行为细节**：
   - 用记忆的「整理模型」或全局模型，不用伙伴的固定模型。
   - 每位伙伴每天最多整理一次；模型失败也会记 `tidiedAt`。
   - 只看 1:1 伙伴对话的活动，群聊不算（推断）。
   - 整理结果只能合并或删去，不能新增。
9. **伙伴页的笔记操作**：没有「新增笔记」入口，但 IPC 已支持。不检查记忆总开关。
10. **删除与清空的区别**：删除伙伴时笔记连 `next` 一起删；全部清空时保留 `next`。
11. **CSP**（`wb/index.html:6`）：`default-src 'none'; img-src 'self' blob:; style-src 'self'; connect-src 'self'; frame-src 'self'`。
    - 渲染层不能用 `data:` 图片，也不能写内联样式。
    - 文件内容要经 IPC 取字节再转 blob；文档预览可以复用安全的 Markdown 渲染器。
12. **写入路径**：所有写 IPC 都先 `requireWritableWorkbench()`；Main 是唯一写入者，worker 只拿记忆视图（`memoryChanged` 会推给 worker，`wb/main.mjs:2128-2132`）。

## Caveats / Not Found

- 「群聊活动不触发整理」是从 `partnerChats` 只筛 `workbench.sessions`，以及 group-chat.mjs:68 的注释（lane 不进会话列表）推断的，没有找到专门的测试。
- 没有找到伙伴笔记的版本历史、备份或撤销机制，也没有向量检索或全文索引。
- 自动化计划目前不支持伙伴（`wb/automation.mjs` 里没有 partner）。
