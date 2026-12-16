# Design — 伙伴笔记版本历史与撤销整理

## 边界

- 只改 Main 的 `memory.mjs`（存储与规则）、`main.mjs`（两个 IPC）、`preload.cjs`、伙伴页 `ui/partner-settings.js` / `index.html` / `ui/partner-settings.css`，以及记忆页「全部清空」的文案。
- worker、提示词、`memory` 工具定义不变：版本只是 Main 在改笔记前留的快照，模型看不到历史。

## 存储

新文件 `<资料>/memory-partner-history.json`（与 `memory-partners.json` 同目录，只由 Main 写）：

```js
{ schemaVersion: 1, partners: { [partnerId]: Version[] } }   // 每位伙伴最新的在前，最多 20 个
Version = {
  id: "<UUID>",
  at: <时间>,
  reason: "tidy" | "clear" | "edit" | "delete" | "restore",
  entry?: "pN",                                            // edit / delete 时被改的编号
  entries: [{ entry: "pN", text, updatedAt }],             // 改动前的全部笔记，原样保存
}
```

- 为什么另存：`memory-partners.json` 读盘只保留已知字段（`notesFrom`），放进去会在回退旧版后被旧版写盘丢掉；升 `schemaVersion` 又会让旧版整体停用笔记。另存时旧版只是看不到历史。
- 读盘：与笔记同一时机读；内容损坏走 `readStored` 改名 `.broken-<时间>` 后按空；读不出或 `schemaVersion ≠ 1` 时 `historyUnavailable = true`（只影响需要留版本的改动）。逐条校验：伙伴 ID 合规、`reason` 在枚举内、`entries` 每条经 `scopeFrom` 同样的规则；坏条目丢弃，不让整份不可用。

## memory.mjs

- 常量 `versionLimit = 20`；`historyLocation`；状态 `history = {}`、`historyUnavailable`、`historyUnavailableText`。
- `modifyNotes(apply)`：原来只回滚 `notes`，改为同时克隆 `history`；`apply` 里调 `remember(...)` 记版本；落盘先写历史（有变化时）再写笔记，任一步失败两者都回到修改前。先写历史：笔记写失败时历史多出的一版与当前内容相同，无害；反过来会丢版本。
- `remember(partner, reason, entry?)`（内部）：
  - 当前没有笔记时不存；`historyUnavailable` 时抛 `historyUnavailableText`；
  - 与 `history[partner][0].entries` 编号与文字逐条相同时不存；
  - 否则 `unshift({ id: randomUUID(), at: now(), reason, entry?, entries: structuredClone(target.entries) })`，截到 20 个。
- 调用点（都在校验通过、改动之前）：
  - `saveNote`：编辑已有条目（`old` 存在且不是「返回已有条目」的分支）→ `remember(partner, "edit", entry)`；新增不记。
  - `deleteNote` → `"delete"`；`clearNotes` → `"clear"`。
  - `replaceNotes`：在原有的 `changed/invalid/duplicate/grew` 判断之后、替换之前：`historyUnavailable` 时返回 `{ replaced: false, reason: "history" }`（`tidiedAt` 已记，当天不再重试）；否则 `remember(partner, "tidy")`，再替换。版本的 `at` 取本次的 `tidiedAt`。
- 新增 `noteVersions(partner)` → `{ versions: [{ id, at, reason, entry?, entries: [{ entry, text }] }], unavailable? }`。
- 新增 `restoreNotes({ partner, version })`：找不到报「这个版本已不存在。」；`remember(partner, "restore")`；`entries = structuredClone(version.entries)`；`changedAt = now()`；`next = max(next, 版本里最大编号 + 1)`（防御：编号只增不减，理论上版本里的编号都小于 `next`）。
- `notes(partner)` 追加 `tidy?: { version, before, after }`：最近一个版本是 `tidy`、且 `(changedAt ?? 0) < version.at` 时给出，`before` 为版本条数，`after` 为当前条数。整理只改 `tidiedAt` 不改 `changedAt`，之后任何编辑、新增、删除、清空、恢复都会把 `changedAt` 推到整理之后，「撤销整理」自然消失；恢复本身也会在最前面加一版 `restore`。
- `clear({ all: true })`：历史可读时整份改为 `{ schemaVersion: 1, partners: {} }` 写盘；读不出时跳过并记日志 `memory-history-skipped`（`reason: "clear-all"`）。
- `removePartner`：同时删 `history[partner]`，一并落盘；历史读不出时记日志 `memory-history-skipped`（`reason: "remove-partner"`）。
- 读盘补删：上面两种跳过没能改到历史文件，读回历史时丢掉 `at ≤ memory.json 的 clearedAt`（全部清空的时间）的版本，以及笔记文件里已没有记录的伙伴的版本（删伙伴连笔记记录一起删，全部清空保留笔记记录）；笔记文件缺失、损坏或读不出时不按笔记记录筛，历史可能是找回笔记的唯一来源。有丢弃时当场写回历史文件，写失败只记日志。

## Main 与 preload

```js
handle("partner-note-versions", (id) => { partnerNotes(id); return memory.noteVersions(id); });
handle("restore-partner-notes", async (id, version) => {
	requireWritableWorkbench(); partnerNotes(id);
	await memory.restoreNotes({ partner: id, version });
	await memoryChanged(); partnersChanged(); return partnerNotes(id);
});
// preload
partnerNoteVersions(id) / restorePartnerNotes(id, version) → 同上
```

- `tidyPartner` 不用改：`reason: "history"` 走现有的 `partner-tidy-discarded` 日志（字段 `reason` 在运行日志白名单内）。
- 撤销整理就是 `restorePartnerNotes(id, notes.tidy.version)`，不另设接口。

## 伙伴页

- 笔记区头部在「清空笔记」前加 `#partner-notes-history`「版本历史」（`aria-expanded`、`aria-controls="partner-versions"`），点了展开/收起 `#partner-versions`，展开时调 `partnerNoteVersions`。
- `#partner-notes-tidy`（有 `tidy` 时显示）：「上次整理把 N 条合并成了 M 条。」＋按钮「撤销整理」→ 恢复后提示「已撤销整理，恢复到整理前的 N 条。」。
- `#partner-versions`：每个版本一个 `<details class="partner-version">`，`summary` 为「2026-12-17 14:02 · 整理前 · 12 条」（时间用 `sv-SE` 的日期加时分）；展开后是只读的编号与文字列表、按钮「恢复到这一版」（`aria-label`「恢复到 2026-12-17 14:02 的版本」），确认框标题「恢复到这个版本？」，说明在当前有笔记时为「当前的 N 条笔记会先存成一个版本，可以再恢复回来。」，没有笔记时为「当前没有笔记。」（为空时不留版本）。列表上方的说明行一直显示「整理、修改、删除或清空笔记前会自动留一版，最多 20 个。」，没有版本时 `.partner-notes-empty` 只写「还没有旧版本。」；`unavailable` 时显示原因。
- 笔记任何改动成功后（`changeNotes`），版本历史展开着就重读。切换到别的伙伴或离开表单时收起。
- 「清空笔记」确认文案改为「清空后可以在版本历史里恢复。」。
- CSS 沿用笔记行的样式；版本列表最多 20 项，不设滚动区。

## 记忆页

- 「全部清空」确认文案改为「删除个人资料、全部偏好、会话摘要、伙伴的笔记及其版本历史，之前的对话也不再整理。」。

## 兼容

- 旧版：不认识历史文件，笔记文件格式不变，照常读写；在旧版改的笔记不留版本。
- 新版回到旧数据：历史文件不存在即按空。

## 被否掉的做法

- 每次新增也存一版：伙伴每天自主记笔记，历史很快被「新增」挤满，真正要找的整理前版本被挤掉；新增没有丢内容，不需要版本。
- 「撤销整理」在整理后又有改动时合并「整理前 + 之后新增」：要处理合计 2000 字上限与编号冲突，规则难解释；改为引导到版本历史恢复。
