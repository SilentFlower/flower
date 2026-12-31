# 正文索引、会话搜索与删除确认

## Scenario: 正文索引、会话搜索与中断恢复

### 1. Scope / Trigger

- 触发：改动 Main 的 `indexedTurns` / `search-sessions` / `resume-interrupted` / `dismiss-interrupted` / `compact-context`，`session-search.mjs`，`request-history.mjs` 的 `compactionMark`，或渲染层 `searchBodies` / `openHit` / `thread().reveal`。

### 2. Signatures

```js
searchSessions(query)        // → [{ id, snippets: [{ requestId, field: "input" | "text", before, match, after }] }]
resumeInterrupted(ids) / dismissInterrupted()
compactContext(session)      // → boolean；runtime-host 调用超时 600 000 毫秒
cancelCompaction(session)
// state()
interrupted: [{ id, title }]; compacting: boolean
// history 行；compactedBy 只在带分隔的那一行有值，早期检查点为 undefined
compactedBefore: boolean; compactedAfter: boolean; compactedBy?: "auto" | "manual"
```

### 3. Contracts

- 正文索引按记录文件 `mtimeMs` 与 `size` 复用，只含提问原话（`desktopMessages`）、插话原文（按 `input` 命中）与回复正文，不含工具结果；只遍历 `workbench.sessions`，侧边追问不入结果。查询去空白后不足 2 个码点返回空；每会话最多 3 条片段，最多 50 个会话。
- 中断识别在 `loadLocal` 宣告就绪后后台执行，不放进处理器等待的初始化；最后一条请求为 `interrupted`、`queued`、`running` 或 `cancelling` 即中断。提交、重试、继续或删除该会话时移出；忽略只影响本次运行的横幅。
- 「全部继续」逐个取最后一条未完成请求，以原输入与原附件重新发送；会话有保留的排队消息时插到队首再恢复队列，保证先续跑中断的任务。
- 压缩期间 `sessionBusy` 为真：新消息排队、模型设置不可改；结束后补派发队列。
- 渲染层：正文结果按查询序号丢弃过期响应，只采用与当前输入一致的结果；点击片段先记下 `pendingReveal`，会话历史渲染后由 `thread().reveal` 跳转并用 `CSS.highlights`（找不到时整轮提示）高亮约 2 秒，覆盖待恢复的阅读位置。
- 入口文案：侧栏搜索 `#session-search` 平时占位为「搜索」，聚焦时为「搜索标题或内容…」（行式样式、筛选行与清除规则见「侧栏入口、工作区分组与首页工作区标签」）；去空白后恰好 1 个码点时显示 `#session-search-hint`「输入两个字以上会同时搜索对话内容」。片段前缀 `.session-snippet-kind` 为「提问」或「回复」。
- 压缩分隔：文案为「以上对话已自动压缩为摘要」「以上对话已手动压缩为摘要」，`compactedBy` 缺失时为「以上对话已压缩为摘要」；定位规则见 agent-runtime `context-compaction.md`「手动压缩」。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `query` 不是字符串或超过 180 字 | 「搜索内容无效」 |
| `resume-interrupted` 含不在中断列表的会话 | 「中断任务已变化，请重新查看。」 |
| 个别会话无法继续 | 其余照常继续，最后报「以下任务未能继续：…」 |
| 压缩时会话忙 | 「会话正在运行，结束后再压缩。」 |

### 5. Scenarios and Examples

- Normal：搜「二月核对」→ 命中回复正文的片段，点击后切到会话并跳到该轮，关键词高亮。
- Base：重启时有运行中的请求 → 横幅列出该会话；「全部继续」后先续跑该请求，再发送重启前保留的排队消息。
- Incorrect use：`revealPending` 写成 `if (pendingReveal?.session !== session) return`，启动时两者都是 `undefined`，继续执行后读取 `pendingReveal.requestId` 崩溃。
- Correct handling：先判断 `!pendingReveal`。

### 6. Tests Required

- `testing/session-search.test.mjs`：原话优先、插话命中、片段截取与省略号、大小写、上限、中断判定。
- `testing/queue-side-chat.test.mjs`：正文命中与片段字段、单字不搜、侧边追问不被搜到、删除后不命中；运行中拒绝压缩、手动压缩与分隔位置、不重复压缩；重启后的中断横幅、忽略、全部继续的执行顺序。
- `testing/context-continuity.test.mjs`：自动压缩后历史中只有一处压缩标记，`compactedBy` 为 `auto`；`queue-side-chat.test.mjs` 手动压缩后为 `manual`。
- `testing/request-history.test.mjs`：`compactionMark` 旧轮次跳过与方式带出。

---

## Scenario: 删除会话先确认

### 1. Scope / Trigger

- 触发：改动 `manage-sidebar` 的会话或工作区删除、`cleanDeleted`、`dropSideChat` 或渲染层 `openSidebarMenu` 的删除分支。第二档曾改为「立即删除 + 8 秒撤销」，试用后按用户决定撤回（R11）。

### 2. Signatures

```js
manageSidebar("session", id, "delete")          // 渲染层先经 #sidebar-dialog 确认；直接对话可带 { trash: true }，见 direct-chat.md
manageSidebar("workspace", id, "delete", count) // count 须等于当前成员数
```

### 3. Contracts

- 渲染层：会话与工作区的删除都打开确认框；会话文案「将删除「<标题>」的聊天记录和附件副本，删除后无法恢复。」。不显示撤销 Toast。
- Main：成员中有 `sessionBusy`（运行、排队请求、压缩）时拒绝；否则移出会话、经 `dropSideChat` 移出其侧边追问、清理正文索引与中断标记、改选同工作区的其他会话，持久化 `deletions` 后立即 `cleanDeleted` 删除记录文件与附件目录。
- `cleanDeleted` 失败时会话已移出侧栏，报「已从侧栏移除。部分本机记录将在下次启动时清理。」，下次启动按 `deletions` 继续清理。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 会话运行或排队中 | 「请先结束此处正在运行或排队的任务。」 |
| 工作区会话数已变化 | 「工作区的会话数已变化，请重新确认。」 |
| 记录文件清理失败 | 「已从侧栏移除。部分本机记录将在下次启动时清理。」 |

### 5. Scenarios and Examples

- Normal：右键「删除会话」→ 确认框 → 确认后会话与侧边追问的记录文件消失，正文不再被搜到。
- Base：会话运行中删除 → 报先结束任务，会话保留。
- Incorrect use：为「可撤销」推迟物理删除，`cleanDeleted` 须跳过持有的 ID，其他删除路径（如关闭侧边追问）一调用就会误删或漏删，退出时机也要单独处理。
- Correct handling：一律确认后立即删除，一个删除路径。

### 6. Tests Required

- `testing/queue-side-chat.test.mjs`：删除后列表与侧边追问为空、两个记录文件立即不存在、正文搜索不再命中。
- Windows `verify-ux-tier2-windows.mjs`「删除会话确认」：确认框含「删除后无法恢复」，确认后会话消失，无「撤销」Toast。

---
