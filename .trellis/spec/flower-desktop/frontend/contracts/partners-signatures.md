# 伙伴：范围与接口签名

## Scenario: 伙伴：目录、伙伴对话、模型与笔记

> 契约正文见 [伙伴：核心契约](./partners-contracts.md)，验证与测试见 [伙伴：校验矩阵与测试](./partners-verification.md)。

### 1. Scope / Trigger

- 触发：改动 `partners.mjs`（含 `avatarPresets` 与 `ui/partner-avatars/`）、`memory.mjs` 的伙伴笔记与笔记版本（`memory-partner-history.json`）、`memory-tools.mjs` 的 `partner` 范围与 `partnerMemoryGuide`、`memory-summary.mjs` 的 `tidyNotes`、`first-session.mjs` 的 `partner`，Main 的 `partnerOf`/`partnerBadge`/`partnerTarget`/`partnerFrame`/`tidyPartner`/`scheduleTidies`、伙伴 IPC、`register` 帧，worker 的 `sessionProfiles`/`partnerProfile`/`composePrompt` 的伙伴段，或渲染层 `ui/partner-settings.js`（侧栏分组、伙伴新对话页 `#home-partner`、伙伴页）、Main 的 `sidebarPartners`、会话行与回复署名、`#title-partner`、模型标签；以及伙伴专属技能（`skills.mjs` 的 `partner` 来源、`partners/skills.json`）、参考资料（`partner-knowledge.mjs`、`partners/knowledge.json`、`knowledge` 工具）、伙伴页的「技能」「参考资料」「自动化」三节（`ui/partner-resources.js`），和 `attachment-reader.mjs`/`document-preview.mjs` 读取函数的可选上限；Main 的 `partnerChats`、`sidebarPartners`、`scheduleTidies` 对伙伴执行的自动化会话的取舍（自动化一节「由伙伴执行」）。
- 跨 Main、worker、渲染层，新增四份持久化文件，并改变顶层会话的模型选择与记忆写入规则，属于 code-spec 深度。父任务与决定见 `.trellis/tasks/archive/2026-12/12-15-desktop-partner-group-chat/`、`.trellis/tasks/archive/2026-12/12-15-desktop-partners/`。

### 2. Signatures

```js
// partners.mjs（只在 Main）
createPartners(directory, { now, log }) → { load, unavailable, list, get, save, remove, avatar, close }
partnerFields(input) → { name, intro, persona, writeMode, model?, template? }
avatarPresets            // ["a01", …, "a12"]：内置头像 ui/partner-avatars/<编号>.webp（256×256，与 Flower 头像同风格）；a01–a04 依次给模板 review/test/docs/research
partners/index.json      // { version: 1, partners: [Partner] }，最多 30 位
Partner = { id, name /* 1–20，fold 唯一 */, intro /* ≤80 单行 */, persona /* ≤4000 多行 */,
  avatar: { preset: "a01"…"a12" } | { image: "<id>-<时间>.png" },
  writeMode: "read"|"auto"|"full"（旧值 "ask" 读为 "auto"）, model?: { serviceId, modelId }, template?: "review"|"test"|"docs"|"research", createdAt, updatedAt }
partners/avatars/<id>-<时间>.png   // Main 用 nativeImage 居中裁正方形、缩到 256 以内的 PNG
// memory.mjs 的伙伴笔记
memory-partners.json     // { schemaVersion: 1, partners: { [partnerId]: { next, entries: [{ entry: "p<n>", text, updatedAt }], tidiedAt?, changedAt?, clearedAt? } } }
notes(partner) → { entries, chars, limit: 2000, tidiedAt?, tidy?: { version, before, after }, unavailable? }
saveNote({ partner, entry?, text }) → { entry, text, existing?, left } / deleteNote({ partner, entry }) / clearNotes(partner)
replaceNotes(partner, texts, startedAt) → { replaced, reason?: "unavailable"|"changed"|"invalid"|"duplicate"|"grew"|"history" } / removePartner(partner)
// 笔记的旧版本（2026-12-17）：另存，最新的在前，每位最多 20 个
memory-partner-history.json  // { schemaVersion: 1, partners: { [partnerId]: [{ id: UUID, at, reason: "tidy"|"clear"|"edit"|"delete"|"restore", entry?: "pN", entries: [{ entry, text, updatedAt }] }] } }
noteVersions(partner) → { versions: [{ id, at, reason, entry?, entries: [{ entry, text }] }], unavailable? }
restoreNotes({ partner, version }) → void
// 会话与 state
session.partner?: <伙伴 ID>                      // 草稿、会话、修订分叉与重发、首发意图都带
sessionView(owner).partner?: { id, name, avatar: { preset } | { image: true, stamp } }
state.partners: [{ id, name, avatar, intro, activeAt }]      // sidebarPartners()：activeAt = max(createdAt, 它的对话 activeAt 最大值)，降序，相同时后建的在上
state.partnersUnavailable?: string                            // 伙伴资料读不出时的原因（partners.unavailable()），此时 state.partners 为空
state.partnerModel?: { label: "<服务> · <模型>", modelId }   // 当前会话是固定模型的伙伴对话时
// Main → worker
register 帧 += { partner?: { id, name, intro, persona }, modelRef?: { serviceId, modelId } }
// 伙伴之间当场委派另加 delegates?（发起对话可交给的名单）与 delegated?（往来记录的发起者），见「伙伴之间当场委派」
// preload → Main
listPartners() → { partners: PublicPartner[], memory: { enabled }, unavailable? }
savePartner({ id?, name, intro, persona, writeMode, model: ref | null, template?, avatar: { preset } | { png } | { keep: true } }) → PublicPartner
removePartner(id) → 同 listPartners / pickPartnerAvatar() → { png } | undefined / partnerAvatar(id) → Uint8Array | undefined
openPartnerChat(id, { fresh?, workspaceId? }) → { session } | { needWorkspace: true }
chooseWorkspace({ partner }) → 草稿 ID   // 「对话」没有可用工作区时；{ carry: true } 为伙伴草稿换工作区
manageSidebar("workspace", id, "create", "carry")                       // 首页工作区标签换工作区时保留伙伴
partnerNotes(id) / savePartnerNote(id, { entry?, text }) / deletePartnerNote(id, entry) / clearPartnerNotes(id) → notes(id)
partnerNoteVersions(id) → noteVersions(id) / restorePartnerNotes(id, version) → notes(id)   // 撤销整理 = restorePartnerNotes(id, notes.tidy.version)
send({ kind: "partners-changed" })        // 伙伴增删改、笔记变化；伙伴页重读
// PublicPartner = partnerBadge + { intro, persona, writeMode, model?: { …, missing?: true }, template?, notes: { count, chars }, chats: { count, latest? }, createdAt, updatedAt }
// 专属技能（2026-12-17）：skills.mjs，Main 与 worker 各一个实例，读同一份记录
partners/skills.json       // { version: 1, skills: [{ id, partner: UUID, folder: UUID, enabled, token: UUID }] }，文件在 partners/skills/<folder>/；每位 30 个，合计 ≤ 900
partnerSkills(partner) → { skills: PublicSkill[], unavailable? } / partnerSkillDetail(partner, ref) / partnerSkillFolder(partner, ref)
installPartnerSkill(partner, source) → { skill, skipped } / createPartnerSkill(partner, { name, description, body }) → PublicSkill
updatePartnerSkill(partner, ref, input) / setPartnerSkillEnabled(partner, ref, enabled) / removePartnerSkill(partner, ref) / removePartner(partner)
// 参考资料（2026-12-17）：partner-knowledge.mjs 的 createKnowledge(directory, { now, log })，Main 写、worker 只读
partners/knowledge.json    // { version: 1, documents: [{ id: UUID, partner, name /* 原文件名 ≤255 */, type: "markdown"|"text"|"table"|"pdf"|"docx"|"xlsx", source /* 原文件绝对路径 */, chars, addedAt, updatedAt }] }
partners/knowledge/<id>-<updatedAt>.txt   // 提取出的文字；每位 20 份、合计 1_000_000（UTF-16 长度）
list(partner) → { documents, chars, limit, unavailable? } / add(partner, paths, signal?) → { added, errors: [{ name, reason }] }
refresh(partner, id, signal?) → Document / preview(partner, id) → { name, text /* 前 2 万字 */, chars, truncated } / remove(partner, id) / removePartner(partner)
tools(partner?) → [] | [{ name: "knowledge", label: "查阅参考资料", parameters: { query?: 1–200, document?: enum(资料名), offset?: integer ≥ 0 } }]
extractText(path, signal?, limit?) → { type, text }
// 读取函数的可选上限（缺省即附件与预览原值）
pdfEvidence(bytes, signal, { pages = 24, chars = 24*1024, timeout = 12_000 }?) / workbookEvidence(book, signal, { sheets = 8, rows = 64, cells = 24, cellText = 256, chars = 24*1024 }?)
previewDocx(bytes, signal, { paragraphs = 200, chars = 64*1024, xml = 4 MiB }?) / attachment-reader.mjs 的 loadWorkbook(bytes, signal)（checkZip 后 ExcelJS 载入）
// preload → Main（都先核对伙伴存在，写操作先 requireWritableWorkbench）
partnerSkills(id) / partnerSkillDetail(id, ref) / createPartnerSkill(id, input) / importPartnerSkill(id) / updatePartnerSkill(id, ref, input)
enablePartnerSkill(id, ref, enabled) / removePartnerSkill(id, ref) / openPartnerSkillFolder(id, ref)
partnerKnowledge(id) / addPartnerKnowledge(id) / refreshPartnerKnowledge(id, docId) / removePartnerKnowledge(id, docId) / partnerKnowledgeText(id, docId)
```
