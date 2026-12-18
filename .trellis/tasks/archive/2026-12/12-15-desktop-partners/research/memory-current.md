# 现有记忆系统（2026-12-15 只读核对，供伙伴记忆设计）

路径相对 `apps/desktop/workbench/`；与规范「记忆」（`workbench-contracts.md:3086-3189`）一致。

## memory.mjs（存储）

- 常量：`entryPattern = /^[gw][1-9]\d{0,5}$/`（:6）、`entryLimit 200`、`scopeLimit 1200`、`profileLimits {20,40,500}`、`summaryLimit 2000`、`summariesPerWorkspace 200`；按码点计（:19）；重复判定 `fold`（:20，折叠空白、小写）。
- 凭据：`sensitivePattern`（:16）、`looksSensitive`（:27）、`redact`（:36，替换为 `[已打码]`）；`preferenceText`（:49）、`profileFrom`（:62）拒绝「内容像是密码、密钥或令牌，不能保存到记忆。」。`modelRef`（:80）。
- `memory.json`（`persist` :172-178）：`{ schemaVersion: 1, enabled, since, model?, profile, global:{next, entries:[{entry,text,updatedAt}], clearedAt?}, workspaces:{[id]:{next, entries, clearedAt?}}, stats:{calls,tokens} }`。
- `load()`（:254-296）只认 `schemaVersion === 1`，否则 `unavailable`（只读）；`data` 只从已知键重建——**旧版读到带新键的 schema 1 文件会在下次写盘时丢掉新键**，加伙伴笔记应另存文件，或升 schema。
- 编号 `scopeFrom(value, prefix)`（:91-109），`next = max(stored.next, maxUsed+1)`，新号（:421），不复用。
- 串行写：`serial`（:182-189）、`modify`（:191-204，快照、失败回滚）；`writeJson`（`storage.mjs:50-60`）+ `replaceFile`（`storage.mjs:32-44`）。
- API（`createMemory(directory,{now,log})` :133）：`close` :246、`load` :254、`settings` :180、`clearedAt` :307、`view` :314（下发 worker）、`applied` :326、`state` :336、`setEnabled` :368（重开 `since=now`）、`setModel` :380、`saveProfile` :392、`savePreference` :404-428（`{entry,scope,text,existing?,left}`；新增重复返回已有、编辑重复报「已有相同的偏好。」；合计上限 :418-419）、`deletePreference` :435、`clear` :450-470、`recordCall` :476、`summary` :488、`summaries` :497、`putSummary` :515-538（丢弃条件：不可用、关闭、`since`/`clearedAt`/已有 `updatedAt` 晚于开始；`redact`；超 200 条变墓碑）、`deleteSummary` :545、`removeSessions` :561-572。
- `memory-summaries/<workspaceId>.json`（`writeSummaries` :226-230）：`{ schemaVersion: 1, summaries: { [sessionId]: { title, content, through:{requestId,endedAt}, updatedAt } } }`。

## memory-tools.mjs（worker）

- `memoryToolName "memory"`，动作 save/update/forget/search/read；`intentPattern`（:15）记住类字眼。
- `memoryGuide`（:18）固定一行，`composePrompt`（`worker.mjs:169`）在授予工具时加入；说明里写「本工作区」（:19、工具描述 :142）。改动会影响提示缓存。
- `memoryFrom`（:26-42）只保留 `enabled/profile/global/workspaces`，新键要在这里加。
- `memoryPrompt(view, wsId)`（:50-65）：`【个人资料】…` 与 `【记住的偏好】…`（工作区在前、全局在后，`- w2（本工作区）…`），在 `composePrompt`（`worker.mjs:172-180`）里放进口径段、FLOWER.md 之后；接线 `worker.mjs:1115`。
- 门槛：`memoryIntent`（:73-76）；`createMemoryTools(call, spoken).execute`（:158-169）对写入动作先 `spoken()`，`spokenTexts`（`worker.mjs:731-742`）：侧边追问、自动化只读。伙伴自主写笔记要绕过这道门槛，只用于「笔记」范围。
- 工具授予：`memoryView.enabled && !scope.parent`（`worker.mjs:970`）；视图来自 `init`（:911）与 `memory` 帧（:1435）。
- 到 Main：`memoryCall`（`worker.mjs:719-723`）→ `hostCall("memory", …)`（:334-352，字段不能叫 id）→ `runtime-host.mjs:284-285` → Main `memoryCall`（`main.mjs:1594-1616`：只主会话、`isCurrentRun`、开关；search/read；写入要求 `owner && !owner.automation`；`memoryChanged()` :1582-1586 推 `memory-changed` 与 `memory` 帧）。

## 摘要（memory-summary.mjs 与 Main）

- `summaryMarker = "生成会话记忆摘要"`（:6），回环模型据此分流（`testing/mock-model.mjs:102`）；头 6000、尾 10000；空闲 5 分钟、超时 60 秒（:12-18）。
- `summaryRequest`（:60-87，增量或全文）、`generateSummary`（:96-109，只收 `stop`，截 2000）、`createSummaryQueue`（:119-185，`touch/enqueue/wake/close`，一次一个）。
- Main：队列 `main.mjs:329-333`（`available` 含已初始化、有模型、未退出、记忆开启）；终态 `touch` `main.mjs:2123-2129`；`summarizeSession` `main.mjs:1554-1576`（只 `workbench.sessions`、非自动化、空闲才做）；`openMemoryStream` `main.mjs:1518-1545`（`memory.model` 或当前模型、关推理、`maxTokens 1200`、用量只计按天）；启动扫描 `main.mjs:843-857`。
- 伙伴私聊是普通会话，已经会生成摘要，和同工作区共用 200 条上限。

## 搜索与读取

- `searchMemory(workspaceId, current, query)`（`main.mjs:1641-1687`）：先摘要（全部关键词）、再原文（`indexedTurns`，最长关键词），合计 5 条；限本工作区、排除当前会话。`readMemory`（`main.mjs:1696-1718`）。
- 伙伴跨工作区搜自己的对话要改：按 `owner.partner` 过滤而不是工作区；摘要按命中会话的工作区分别取（`summaryWorkspaces()` 目前私有）；`readMemory` 核对同一伙伴；说明文字与工具描述里的「本工作区」要分伙伴改写。
- 侧栏 `search-sessions`（`main.mjs:5269-5281`）已遍历全部会话，是跨工作区的先例。
- 会话按 `...entry` 展开保存（`main.mjs:775`），新增 `partner` 字段不用改加载，但要校验。

## 设置 › 记忆 页

- `ui/memory-settings.js`（`createMemorySettings`，`renderer.js:385`；`memory-changed` 时 `changed()`，`renderer.js:3788`）；`index.html:218`、`:669-702`；`ui/management.js:16`。
- 可复用：`entryRow`（:59-78）、`summaryRow`（:81-102）、`list`（:105-114）、`renderGroups`（:116-173）、`openForm`（:227-247）、`change`（:213-224）、`management.guard`（:309）。
- preload `preload.cjs:26-33`；Main 处理器 `main.mjs:2650-2688` 经 `changeMemory`（:2639）返回 `memoryPage()`（:2607-2632）。

## 可复用的后台调度

- 自动化 10 秒 `tick`（`main.mjs:839`，`automation.mjs:231-234`）与 `latestScheduleSlot`（`automation-schedule.mjs:141`）；更新检查的 `setTimeout`/`setInterval`（`main.mjs:5639-5640`）；启动扫描（`main.mjs:843-857`）。
- 每天整理可用「上次整理的本地日期」与 `memoryDay` 同格式比较；用 `createSummaryQueue` 另开一个队列，或在 `openMemoryStream` 上把 `maxTokens` 改成参数；整理要有自己的标记与输出解析。
