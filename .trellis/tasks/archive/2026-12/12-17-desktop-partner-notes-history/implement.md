# Implement — 伙伴笔记版本历史与撤销整理

## 前置

- 父任务 `12-17-desktop-partner-capabilities` 的子任务一，无依赖。
- 开工前读：`workbench-contracts.md`「伙伴：目录、伙伴对话、模型与笔记」「记忆」两节；`windows-verification.md` 的 `verify-partners` 段。

## 步骤

- [x] 1. `memory.mjs`：历史文件的读盘（损坏备份、读不出与未知格式置 `historyUnavailable`、逐条校验）；`modifyNotes` 同时回滚历史、先写历史再写笔记；`remember`；`saveNote`（仅编辑）、`deleteNote`、`clearNotes`、`replaceNotes`（`history` 丢弃原因）的调用点；`noteVersions`、`restoreNotes`；`notes()` 的 `tidy`；`clear({ all })` 与 `removePartner` 处理历史。公共方法补 JSDoc。
- [x] 2. `testing/memory.test.mjs`：留版本的各种来源与不留的情形（新增、空、与最近一版相同）、20 个上限、恢复（编号沿用、`changedAt`、`next` 不回退、恢复前留版）、`tidy` 出现与消失、全部清空与删伙伴、历史文件损坏与读不出（编辑类报错、新增照常、整理 `history` 丢弃）、`memory-partners.json` 内容不含新字段。
- [x] 3. `main.mjs` 两个 IPC 与 `preload.cjs`。
- [x] 4. `testing/partners-desktop.test.mjs`：现有整理段之后验证 `tidy`、`restorePartnerNotes` 撤销整理、版本历史顺序；伙伴对话里模型 `memory update/forget` 留版本。
- [x] 5. 伙伴页：`index.html` 笔记区（`#partner-notes-history`、`#partner-notes-tidy`、`#partner-versions`）、`ui/partner-settings.js`（展开、渲染、恢复、撤销整理、改动后重读、清空文案）、`ui/partner-settings.css`；记忆页全部清空文案。
- [x] 6. Windows：`verify-partners-windows.mjs` 新增一段：编辑与删除笔记后看版本历史并恢复；准备 2 条以上笔记与一次对话后重启触发整理（回环模型按「整理伙伴笔记」回合并结果），出现「撤销整理」并撤销；深色与 660 窄窗下笔记区不溢出。
- [x] 7. 文档与规范：`workbench-contracts.md` 伙伴一节（签名、契约、错误矩阵、示例、测试）；`windows-verification.md`；`ui/README.md` 与 `README.Windows.txt` 若有伙伴笔记说明则同步。

## 验证命令

```bash
node --test apps/desktop/testing/memory.test.mjs apps/desktop/testing/memory-tools.test.mjs
node --test apps/desktop/testing/partners-desktop.test.mjs apps/desktop/testing/memory-desktop.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

Windows 候选包：`verify-partners`（含新增段）、`verify-memory`。

## 回退点

- 步骤 1–4 与 5–6 可分开回退：没有界面时，历史照常记录、不影响笔记读写；删掉 `memory-partner-history.json` 即回到原状。
