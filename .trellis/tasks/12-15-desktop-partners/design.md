# 设计：伙伴（新建、私聊、记忆）与子代理编辑器简化

依据：`prd.md` 的 D1–D5 与父任务 D5；代码现状见 `research/session-model-permission.md`、`research/memory-current.md`、`research/ui-patterns-and-subagent-editor.md`。路径相对 `apps/desktop/workbench/`。

## 1. 边界

- **伙伴目录**（新 `partners.mjs`，只在 Main）：伙伴的资料、头像、缺省权限档与模型。不含笔记。
- **伙伴笔记**（扩展 `memory.mjs`，另存 `memory-partners.json`）：跟随记忆总开关、全部清空与凭据拦截。不放进 `memory.json`，因为旧版按已知键重建 `data`，会在下次写盘时丢掉新键（`research/memory-current.md`）。
- **伙伴对话**就是普通会话，多一个 `partner` 字段；排队、插话、计划、目标、压缩、子代理、侧边追问都沿用。
- **worker** 按会话拿到伙伴的人设与模型：`register` 帧多带 `partner` 与 `modelRef`，人设与笔记进系统提示，`memory` 工具在伙伴对话里多一个「笔记」范围。
- **整理**：Main 的后台队列，每位伙伴每天最多一次。
- **界面**：侧栏「伙伴」入口与管理页（新 `ui/partner-settings.js`）、会话行头像、回复气泡作者、输入框模型标签。
- **子代理编辑器**：只删入口与死代码，角色目录的数据格式与生效规则不变。

## 2. 数据

### 2.1 伙伴目录 `<资料>/local-workbench/partners/`

```js
// partners/index.json
{ version: 1, partners: [Partner] }      // 最多 30 位，按创建先后
Partner = {
	id,                                  // UUID
	name,                                // 1–20 码点，单行；按 fold（折叠空白、小写）全局唯一——子任务 2 要按名字 @
	intro,                               // 0–80 码点，单行，列表与群成员说明用
	persona,                             // 0–4000 码点，多行，人设与做事方式（进系统提示）
	avatar: { emoji, color } | { image: "<id>-<stamp>.png", color },   // emoji 为 1 个字素（≤16 字符）；color 为 #RRGGBB
	writeMode: "read" | "ask" | "auto" | "full",   // 新开对话的缺省权限档，缺省 auto
	model?: { serviceId, modelId },      // 不写为跟随当前模型
	template?: "review" | "test" | "docs" | "research",   // 从哪个模板建的，只作记录
	createdAt, updatedAt,
}
// partners/avatars/<id>-<stamp>.png    // 256×256 以内的 PNG，换图时写新文件、删旧文件
```

- 读写沿用 `writeJson`/`replaceFile`，串行写、失败回滚（同 `memory.mjs` 的 `modify`）。`index.json` 读不出或版本未知：伙伴页显示原因，伙伴对话按普通会话继续，不写盘（不覆盖原文件）。
- `PublicPartner` 给渲染层：上面全部字段，`avatar.image` 换成 `{ image: true, stamp }`，另加 `model.missing?: true`（模型库里已没有）、`notes: { count, chars }`、`chats: { count, latest? }`。

### 2.2 伙伴笔记 `<资料>/local-workbench/memory-partners.json`

```js
{ schemaVersion: 1, partners: { [partnerId]: { next, entries: [{ entry: "p<n>", text, updatedAt }], tidiedAt?, clearedAt? } } }
```

- 每条 1–200 码点，每位伙伴合计 2000；同一伙伴内 `fold` 相同视为重复（保存返回已有条目并带 `existing: true`）；凭据形态拒存（复用 `preferenceText`）。编号 `p` 加自增 `next`，不复用。
- 由 `memory.mjs` 管：`load` 一并读取；读不出时只停用笔记（视图没有笔记、写入报错），不影响偏好与摘要。
- `clear({ all: true })` 清空全部笔记（保留各自 `next`）；`clear({ workspaceId })` 不动笔记；删除伙伴时整条删除。
- 新增 API：`notes(partnerId)`、`saveNote({ partner, entry?, text })`、`deleteNote({ partner, entry })`、`clearNotes(partner)`、`replaceNotes(partner, texts, startedAt)`（整理写回）、`removePartner(partner)`；`view()` 多 `partners: { [id]: [{ entry, text }] }`（只在开启时）；`state()` 多 `partners` 供伙伴页。

### 2.3 会话

- 草稿与会话多一个可选 `partner: <id>`。`loadLocal` 按 `...entry` 展开，旧版本也会原样保留；新版读取时校验为 UUID，伙伴已删除时保留字段但按普通会话处理。
- 带上 `partner` 的路径：`enterDraft(workspace, writeMode, partner?)`、草稿提升（同一对象移入 `sessions`）、修订的分叉与重发（`main.mjs:4660`、`:4694-4699`）、首条中断恢复（`first-session.mjs` 的 `saveFirstIntent` 多存 `partner`）。
- 顺手修 `first-session.mjs:7` 缺 `"full"`：伙伴缺省档可以是完全访问，不修会导致这类草稿的首条中断后不恢复。
- 不带 `partner`：自动化、侧边追问、`new-session`（从伙伴对话点「新建会话」得到普通草稿，权限档用 `draftWriteMode`）。`manage-sidebar` 的「+」改为取该组第一条非伙伴会话的档，没有就用 `draftWriteMode`。
- `state()` 的会话行与草稿（`sessionView`）多 `partner?: { id, name, avatar }`（伙伴存在时，行头像、标题栏与回复署名共用）；当前会话是固定模型的伙伴对话时顶层多 `partnerModel: { label, modelId }`。（实现时去掉了原计划的顶层 `partners` 列表：行与草稿已带伙伴摘要，用不上。）

## 3. 打开对话

- IPC `open-partner-chat(partnerId, { fresh?: boolean, workspaceId?: string })`：
  - 不带 `fresh`：打开该伙伴 `activeAt` 最新、未归档的对话；没有就按下面新建。
  - `fresh` 或没有对话：工作区取 `workspaceId` → 该伙伴最近一条对话的工作区 → 当前会话或草稿的工作区；都没有时返回 `{ needWorkspace: true }`，渲染层调 `chooseWorkspace` 后带 `workspaceId` 重试。`enterDraft(workspace, partner.writeMode, partner.id)`。
- 伙伴草稿页点首页工作区标签换工作区时，新草稿保留 `partner` 与原权限档（`choose-workspace` 与 `manage-sidebar` create 对当前草稿带 `partner` 的情况透传）。
- 渲染层用 `goToConversation`（`renderer.js:1358-1377`）离开管理页并聚焦输入框。

## 4. worker：人设、模型与提示词

- `getSessionRuntime`（`main.mjs:2306-2317`）的 `register` 帧多带：
  - `partner?: { id, name, intro, persona }`（伙伴存在时）；
  - `modelRef?: { serviceId, modelId }`（伙伴选了模型且模型库里还有时）。
  `register` 在每次提交、读历史、读用量、压缩前重发，改伙伴资料后下一条消息即生效。
- worker `case "register"`（`worker.mjs:1440-1446`）把两者存进按会话的 `sessionProfiles`；`authorize`：
  - 主会话：`choice = models.find(modelRef)`，`grant.model = choice?.model ?? model`，`streamModel` 带 `modelRef`——与子代理同一路径，`gateway`/`usageSource`/用量记账不变。
  - 子会话：`role.model` 优先，否则用父会话的 `modelRef`（伙伴派的子代理沿用伙伴的模型）。
  - 侧边追问不变（全局模型、`sidePrompt`、不带人设）。
- `composePrompt` 在主会话分支（`browserPrompt` 与 ask_user 一行）之后加人设段：

  ```text
  【伙伴身份】在这条对话里，你是用户的伙伴「<name>」<intro 不为空时：：<intro>>。
  <persona>
  ```

  口径段里 `memoryPrompt` 之后加笔记段（有笔记时）：

  ```text
  【你的笔记】你在以前的协作里自己记下的，按需参照，过时的用 memory 修改或删除：
  - p3 …
  ```

- 按会话实际模型判断的地方：`requireImageSupport`（`main.mjs:4944-4950`）、worker 浏览器截图检查（`worker.mjs:1097`）、`webSearchState().native`（`main.mjs:645`，当前会话）。Main 加 `sessionTarget(owner)`：伙伴有模型且存在时为 `modelFor(ref)`，否则全局。
- 输入框模型标签：`state.partnerModel` 存在时显示伙伴模型的名字并停用 `#model-picker-open`，提示「这位伙伴固定用「<服务> · <模型>」，可在伙伴页修改」；跟随当前模型的伙伴照常可切换全局模型。

## 5. 伙伴记忆

### 5.1 工具与写入

- 伙伴对话授予的 `memory` 工具（记忆开启、主会话）：
  - `scope` 枚举为 `["partner", "workspace", "global"]`，缺省 `partner`；
  - `save`/`update`/`forget` 作用于 `partner`（或 `p` 开头的条目）时**不要求**本轮原话含「记住」，`evidence` 也不要求；作用于偏好时仍按原规则；
  - `search`/`read` 范围为「本工作区的会话 + 该伙伴在其他工作区的对话」，排除当前会话。
- 伙伴对话的说明换成固定的 `partnerMemoryGuide`（每条伙伴对话内不变，不破坏提示缓存）：

  ```text
  你有自己的笔记（memory，scope=partner）：遇到值得长期记住的协作经验——用户纠正过的做法、项目约定、你答应过的事——直接保存，不用等用户说「记住」；过时或错误的笔记及时修改或删除。关于用户本人的偏好，只有用户明确要求时才保存到 workspace 或 global。需要以前的上下文时，用 search/read 查看本工作区的会话和你在其他工作区的对话。
  ```

- Main `memoryCall`：`owner.partner` 存在且伙伴存在时才接受 `partner` 范围；自动化、子代理、侧边追问仍不能写；结果「已记到你的笔记 p3：…还可写 N 字。」，推 `memory-changed` 与 `memory` 帧（视图带笔记）。
- 搜索：`owners = sessions.filter(o => o.id !== current && (o.workspace.id === workspaceId || (partner && o.partner === partner)))`；摘要按命中会话的工作区分别取；`readMemory` 同一条件。说明文字在伙伴对话里写「本工作区与你在其他工作区的对话」。

### 5.2 摘要

- 伙伴对话本来就是普通会话，沿用现有摘要（空闲 5 分钟、按工作区存、每工作区 200 条）。不另做。

### 5.3 每天整理

- 新队列 `tidyQueue = createSummaryQueue({ available, run: tidyPartner, … })`，`available` 与摘要队列相同（已初始化、有模型、未退出、记忆开启）。
- 触发：启动扫描后、此后每小时一次（`setInterval(…, 3600_000).unref()`，退出时清除）检查每位伙伴：
  - 笔记至少 2 条；
  - 该伙伴对话的最新 `activeAt` 晚于 `tidiedAt`（当天有新对话）；
  - `tidiedAt` 不在本地今天（`memoryDay` 同格式比较）。
  满足则 `enqueue(partnerId)`。
- `tidyPartner`：用 `openMemoryStream`（`maxTokens` 改为参数，这里 1500），系统提示含固定标记「整理伙伴笔记」，输入为编号加原文，要求输出 `{"notes": ["…"]}`，只合并重复、删掉明显过时或互相矛盾中较旧的一条，不新增事实。
- 写回 `replaceNotes(partner, texts, startedAt)` 的校验，任何一条不满足就丢弃本次结果、只记 `tidiedAt`（避免当天重试刷 tokens）并写日志：
  - 是字符串数组，每条 1–200、无凭据；
  - 条数不多于原来，合计不超过原来与 2000；
  - 开始后笔记没被改过（各条 `updatedAt` 都早于 `startedAt`）、没被清空。
  原文不变的条目保留编号，其余用新编号。用量只计按天统计，并累加记忆 `stats`。

## 6. 界面

### 6.1 侧栏与伙伴页

- `#sidebar-partners`（新增人物图标 `#icon-people`）放在 `#sidebar-extensions` 之后，`aria-controls="partner-settings"`；`ui/management.js` 的 `panes`、`primaryNav`、`names` 登记「伙伴」。窄侧栏同样只显示图标。
- `#partner-settings` 照 `ui/notify-settings.js` 的结构写 `ui/partner-settings.js`（`window.createPartnerSettings(host, { confirm, openChat })`），样式 `ui/partner-settings.css`：
  - **列表**：每位伙伴一行卡片：头像、名字、简介，说明行「自动编辑 · 跟随当前模型 · 笔记 5 条 · 3 条对话」；按钮「对话」「新对话」；「⋯」菜单「编辑」「删除」。顶部「新建伙伴」与「从模板新建」；没有伙伴时内嵌模板库「从模板开始」。
  - **模板库**：`templateGroups` 一组四项（代码审查、测试、文档、调研），`directoryRow` 样式；选中进入编辑表单（没有 `id`，保存即新建）。
  - **编辑表单**：名字、头像（表情输入框 + 颜色色块，或「上传图片…」/「改用表情」）、简介、人设（多行，显示字数）、缺省权限（只读 / 请求批准 / 自动编辑 / 完全访问，选完全访问时提示「新开的对话里所有操作自动允许」）、模型（「跟随当前模型」+ 模型库，已不存在的标「已不存在，改用当前模型」）。保存与取消按钮，`management.guard("partners", dirty)` 离开确认。
  - **笔记**（编辑页下半部分，已有伙伴才显示）：标题「笔记 · 已用 X/2000 字」，上次整理日期；每条可编辑、删除（复用记忆页 `entryRow` 的样式）；「清空笔记」二次确认。记忆总开关关闭时显示「记忆已关闭，伙伴不会记笔记」。
  - **删除伙伴**：确认「删除「X」后，它的资料、头像和笔记会删除；和它的对话保留，之后按普通会话继续。」
- 设置 › 记忆 页的「全部清空」说明加上「包括伙伴的笔记」。

### 6.2 头像

- 表情：`{ emoji, color }`，圆形色块上居中显示表情。
- 图片：IPC `pick-partner-avatar()` 打开文件对话框（PNG、JPEG、WebP，≤5 MB），Main 用 `nativeImage.createFromBuffer` 解码（空图报错），按短边裁成正方形再缩到 256×256，`toPNG()` 后把字节返回渲染层预览；保存时 `save-partner` 带 `avatar: { png }`，Main 再解码一次核对后写文件。
- 显示：CSP 不允许 `data:`，Main 经 `partner-avatar(id)` 返回字节，渲染层 `URL.createObjectURL`，按 `id + stamp` 缓存。

### 6.3 对话里

- 会话行：伙伴对话在 `.session-indicator` 之后、标题之前放 16px 头像（`.session-indicator` 仍为第一个子元素）；伙伴已删除时不显示。
- 标题栏：伙伴对话在标题前显示头像与名字。
- 回复气泡：作者由「Flower」换成伙伴名字与头像（`ui/agent.js:1552`）；复制为 Markdown、导出 HTML、分享图片中的作者同样换成伙伴名字（`conversation-export.mjs`、`ui/conversation-actions.js`）。
- 草稿页占位提示「给 <name> 发消息」。

## 7. IPC 与 preload

```js
listPartners() → { partners: PublicPartner[], memory: { enabled }, unavailable? }
savePartner(input) → PublicPartner          // input: { id?, name, intro, persona, avatar: { emoji, color } | { png, color } | { keep: true }, writeMode, model: { serviceId, modelId } | null, template? }
removePartner(id) → { partners }
pickPartnerAvatar() → { png: Uint8Array } | undefined
partnerAvatar(id) → Uint8Array | undefined
openPartnerChat(id, { fresh?, workspaceId? }) → { session } | { needWorkspace: true }
partnerNotes(id) → { entries, chars, limit, tidiedAt? }
savePartnerNote(id, { entry?, text }) / deletePartnerNote(id, entry) / clearPartnerNotes(id) → 同 partnerNotes
// Main → 渲染层
send({ kind: "partners-changed" })          // 伙伴增删改、笔记变化；伙伴页与侧栏重读
```

## 8. 子代理编辑器简化（父任务 D5）

按 `research/ui-patterns-and-subagent-editor.md` 第 B 节逐项改，要点：

- 删：`#agent-new` 与 `showAgentForm` 的新建分支；编辑表单的名称、说明、范围、可写、联网、MCP 行；「复制为个人子代理」；Claude Code agent 的扫描、预览与同步（`skill-sources.mjs` 的 `agentFiles`/`agentPreview`，`agents.mjs` 的 `create`/`copyToPersonal`/`syncFrom`/`syncState`，Main 的 `create-agent`/`copy-agent-to-personal`，preload 的 `createAgent`/`copyAgentToPersonal`）。
- 改：`update(workspace, ref, { model, resetPrompt? })` 只收内置角色，其他报「个人与工作区子代理不能在 Flower 里编辑，可以停用或删除。」；内置角色的提示词只读显示，有覆盖时保留「恢复默认提示词」；同步对话框与页面说明只讲技能；详情页的来源说明不再提从 Claude Code 同步。
- 留：`validIndex` 接受 `origin`（已同步的个人角色照常加载）、内置提示词覆盖照常生效、停用、删除个人角色、运行策略、「用于本次对话」与「@」点名。

## 9. 错误与边界

| 条件 | 结果 |
| --- | --- |
| 名字为空 / 超 20 / 含换行 | 「请填写伙伴的名字（最多 20 个字）。」 |
| 名字与已有伙伴相同（fold） | 「已有叫「X」的伙伴，请换个名字。」 |
| 简介超 80 / 人设超 4000 | 「简介最多 80 个字。」/「人设最多 4000 个字。」 |
| 表情不是 1 个字素 / 颜色不是 #RRGGBB | 「请选择一个表情。」/「请选择头像颜色。」 |
| 已有 30 位伙伴时新建 | 「最多 30 位伙伴，请先删除不用的。」 |
| 头像文件超 5 MB / 解码失败 | 「请选择不超过 5 MB 的 PNG、JPEG 或 WebP 图片。」 |
| 模型不在模型库 | 「请选择模型库里的模型。」（保存时）；运行时已删除则改用当前模型，伙伴页标明 |
| 伙伴不存在（打开对话、改笔记） | 「这位伙伴已删除。」 |
| `partners/index.json` 读不出或版本未知 | 伙伴页显示「伙伴资料暂时无法读取，为免覆盖，本次不能修改；重启 Flower 后再试。」；伙伴对话按普通会话继续 |
| 笔记为空 / 超 200 / 合计超 2000 / 像凭据 | 「笔记不能为空。」/「每条笔记最多 200 字。」/「这位伙伴的笔记合计最多 2000 字，请合并或删除旧笔记。」/「内容像是密码、密钥或令牌，不能保存到记忆。」 |
| 非伙伴对话、侧边追问、自动化、子代理写 `partner` 范围 | 「未修改记忆：只有伙伴对话可以写笔记。」 |
| `memory-partners.json` 读不出 | 笔记停用：视图无笔记，写入报「伙伴笔记暂时无法读取，本次不能修改；重启 Flower 后再试。」 |
| 整理结果不合规或笔记中途被改 | 丢弃结果，记 `tidiedAt`，写日志 `partner-tidy-discarded` |
| 编辑非内置子代理 | 「个人与工作区子代理不能在 Flower 里编辑，可以停用或删除。」 |

## 10. 兼容与回滚

- 回退到 0.1.14：会话里的 `partner` 字段原样保留但不起作用，伙伴对话按普通会话显示；`partners/` 与 `memory-partners.json` 不被读取，再升级回来时还在。
- 子代理：已有个人角色与内置提示词覆盖照常生效；`agents/index.json` 格式不变，回退后仍可编辑。
- 回滚点：伙伴相关改动集中在新文件（`partners.mjs`、`ui/partner-settings.*`）与 `register`/`authorize`/`composePrompt`/`memoryCall`/`searchMemory` 的分支；子代理简化独立成一次提交，可单独回退。

## 11. 测试要点

- `testing/partners.test.mjs`：校验与错误表、名字唯一、30 位上限、头像图片写入与替换删除、读不出不写盘、`PublicPartner` 的 `missing`。
- `testing/memory.test.mjs`：笔记编号、重复、上限、凭据、全部清空、删伙伴、文件读不出只停用笔记、`replaceNotes` 的各项丢弃条件。
- `testing/memory-tools.test.mjs`：伙伴对话的 scope 枚举与缺省、笔记写入不要求「记住」、偏好写入仍要求、说明文字固定。
- `testing/partners-desktop.test.mjs`（真实 Main、worker 与两个回环模型）：
  - 从模板建伙伴，「对话」新建草稿：权限档为伙伴的档，首条提升后会话带 `partner`；
  - 系统提示含人设段与笔记段；请求发往伙伴所选的模型，用量按该模型记账；子代理沿用伙伴模型；
  - 模型自主调 `memory save scope=partner` 不需「记住」，`memory-changed` 推送，下一轮提示含新笔记；普通会话写 `partner` 被拒；
  - 跨工作区搜索只返回同一伙伴的对话与本工作区会话；
  - 整理：回环模型按「整理伙伴笔记」标记返回合并结果，写回后编号保留规则正确；返回条数变多时丢弃；
  - 删除伙伴：笔记删除，对话保留并按普通会话提交（提示里没有人设）；
  - 首条中断恢复带 `partner`，完全访问草稿也能恢复。
- 子代理：`agents.test.mjs`、`subagent-config-desktop.test.mjs` 按第 8 节改写；断言不再扫描 Claude Code agent。
- Windows：新 `verify-partners-windows.mjs`；改 `verify-subagent-config-windows.mjs`、`verify-sidebar-home-windows.mjs`、`verify-management-pages-windows.mjs`、`verify-settings-pages-windows.mjs`（见 `implement.md`）。
