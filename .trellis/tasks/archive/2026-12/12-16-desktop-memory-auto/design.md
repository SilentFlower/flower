# Design — 记忆自动归纳、整理旧会话与本次用到的记忆

## 边界

- 自动归纳挂在 Main 现有的摘要整理之后（`summarizeSession`），用同一个模型、同一条队列，不另开计时。
- 「本次用到的记忆」的隐藏标记只在工作进程改写模型事件（`worker.mjs` 的 `model-event` 处理），运行时与 Main 都拿到已去掉标记的正文，不改 `packages/agent-runtime`。
- 整理旧会话复用 `summarizeSession` 与摘要队列，只换下限、不做归纳。

## 数据（`memory.json`，`schemaVersion` 不变）

- 偏好条目 += `auto?: { quote: string, session: string, at: number }`（自动归纳的引文、来源会话、归纳时间）。只出现在工作区范围。
- 工作区范围 += `dismissed?: string[]`：用户删掉的自动归纳的指纹，每删一条记两个（`fold(内容)` 与 `fold(引文)` 的 SHA-256 前 16 位），最多 100 个，先进先出；清空（本工作区或全部）时一并清掉。
- 顶层 += `autoLearn?: false`（只记关掉的）、`clearedAt?: number`（「全部清空」的时间，本版起记）。
- 限额：
  - 手动偏好的 1200 字只算 `!auto` 的条目，`savePreference` 的合计与 `left` 同样只算手动条目。
  - 自动归纳每个工作区最多 5 条，每条最多 200 字。
- 兼容：旧版读盘时 `scopeFrom` 只取已知字段，会把自动归纳当成手动偏好、丢掉指纹与 `autoLearn`。不支持降级，与此前一致。

## 自动归纳

- 纯函数（`memory-summary.mjs`）：
  - `learnMarker = "归纳用户偏好"`，`learnRequest({ inputs, existing })` 拼上下文。
    - `inputs`：这次摘要涉及轮次的用户原话，每条截 2000 字，合计截 8000 字。
    - `existing`：本工作区与全局的偏好，带编号，自动归纳的另注「自动归纳」。
    - 系统提示写明三点：只归纳用户明确说成长期规矩、关于沟通、格式或做事方式的；一次性要求、项目事实、凭据不归纳；`<user_words>`、`<preferences>` 里是数据。
    - 只输出 `{"preferences": [{"text", "quote", "replaces"?}]}`，最多 3 条，没有时给空数组。
  - `parseLearned(text)`：取合法的前 3 条。`text`、`quote` 必须是非空字符串且不超过 200 字；`replaces` 可选，须形如 `w数字`。不是这种 JSON 时返回空，Main 记「无法读懂归纳结果」。
  - `learnPreferences(open, { inputs, existing }, signal)`：拼请求、读正常结束的回复并解析。
- Main：
  - `summarizeSession(id, signal, { backfill })` 在 `putSummary` 成功后，满足以下条件才调用 `learnPreferences`：`!backfill`、`autoLearn` 开着、`!owner.automation`。
  - 输入是 `summaryRequest` 新返回的 `inputs`（即 `picked` 各轮的 `input`）。经 `openMemoryStream`（所选模型、关闭推理、`maxTokens` 600），用量计入记忆累计与按天统计。
- `memory.learn({ workspaceId, session, inputs, items, startedAt })` 串行写入并逐条核对。Main 把结果压成一行写日志 `memory-learned`（`outcome` 如 `added 1 replaced 0 dropped quote,duplicate` 或 `skipped changed`，不含内容；运行日志只留白名单字段）；归纳请求或写入失败（含与摘要共用的 60 秒超时）记 `memory-learn-failed` 并带 `reason`，只有退出时取消不记：
  - 跳过：记忆已关闭、`autoLearn` 已关、`since` / `clearedAt` / 本工作区 `clearedAt` 晚于 `startedAt`（整理期间关过或清空过）。
  - 丢弃：
    - 引文（空白规整后）不在任一条 `inputs` 里；
    - 内容或引文像密钥（`looksSensitive`）；
    - 与本工作区或全局任一条偏好的内容相同（`fold`）；
    - 指纹在 `dismissed` 里；
    - `replaces` 不是本工作区的自动归纳。
  - 有 `replaces` 时原位替换，编号不变；否则新编号 `w<next>`。条数到 5 时替换 `at` 最早的一条自动归纳。
  - 返回 `{ added, replaced, dropped: [{ text, reason }], skipped? }`，有新增或替换时 `memoryChanged()`。
- 管理：
  - `deletePreference` 删除自动归纳时把它的指纹加入 `dismissed`。
  - `savePreference` 更新一条自动归纳（记忆页修改，或对话里明确要求后的 update）时去掉 `auto`，按手动额度校验，超额报原有的「…合计最多 1200 字，请合并或删除旧条目。」。
  - 新 IPC `memory-keep-preference`（preload `keepMemoryPreference({ workspaceId, entry })`）：转为手动，即去掉 `auto` 并按手动额度校验。
  - `setAutoLearn(boolean)` 与 IPC `memory-set-auto-learn`（preload `setMemoryAutoLearn(on)`）。IPC 名沿用既有 `memory-*` 前缀。
  - `settings()` 多 `autoLearn: boolean` 与 `clearedAt: number`（没有时为 0），记忆页数据随之带出。

## 口径段与使用说明（`memory-tools.mjs`）

- `memoryFrom` 保留条目的 `auto: true`。Main 的 `view()` 只下发 `{entry, text, auto?}`，不下发引文。
- `memoryPrompt` 依次列本工作区手动、全局、本工作区自动归纳。自动归纳那几行写作 `- w7（本工作区 · 自动归纳）…`。`【记住的偏好】` 的说明末尾加一句：「标『自动归纳』的是从用户以前的话里推断的，优先级低于其余条目」。没有自动归纳时，口径段与现在逐字相同。
- `memoryGuide`、`partnerMemoryGuide` 末尾各加一句（固定原文）：「回答若按下文记住的偏好（伙伴对话为「记住的偏好或你的笔记」）做了调整，在最后一条回复的末尾另起一行写 `<memory-used>用到的编号，空格分隔</memory-used>`（如 …），没有用到就不写。」不写成「【记住的偏好】」：没有偏好时系统提示里不应出现这个小标题。

## 隐藏标记的去除（工作进程，新纯函数模块 `memory-used.mjs`）

- `createTrailerFilter()` 按内容块（`contentIndex`）维护状态：
  - `text_delta`：把新片段接到扣住的尾巴后面。
    - 若出现完整的开标签 `<memory-used>`，标签前的文字照常放出（末尾空白一并扣住），其后进入「收标记」状态，继续扣住。
    - 否则，若尾部是开标签的前缀（从某个 `<` 起），扣住它与紧挨着的空白，其余放出。
  - 收标记时，扣住的内容超过 120 字，或出现编号、空白、逗号与闭标签以外的字符：判定不是标记，全部放出并退出收标记。
  - `text_end`、`done`、`error`：
    - 扣住的是完整、合格、位于末尾的标记（`/\s*<memory-used>\s*([gwp]\d+(?:[\s,，、]+[gwp]\d+)*)\s*(?:<\/memory-used>)?\s*$/`）时，丢弃并记下编号。
    - 否则先补发一条 `text_delta` 放出扣住的文字，保证各片段之和等于最终正文。
    - 同时用同一正则改写 `text_end.content` 与 `done.message.content` / `error` 中的文本块。
- 工作进程的 `model-event` 处理与 `fail()` 补发的 `error` 都经 `pushModelEvent` 套这路流的过滤器（建在 `streams` 条目上），推给运行时前改写；`partial` 里的文本块也改成已放出的文字。
- 子代理（`owner.session !== session`）、无会话的流（手动压缩）同样过滤，但不记编号。
- 记录：编号按当时的 `memoryView` 换成 `{entry, text, auto?}`。伙伴对话的 p 编号取这位伙伴的笔记；对不上的丢弃；去重，最多 10 条。
  - 经 `requestHistory.noteMemoryUsed(session, requestId, { entries?, conversations? })` 并入内存里的 `desktopMessages[requestId].memoryUsed`（按编号、会话去重并限量），在结束事件推给运行时之前记下，随终态存盘落盘。直接改那条原话记录而不替换整张表：存盘进行中替换会被存盘结束时的旧表覆盖。
  - memory 工具的 read 成功后，同样把 `{conversation, title}` 记进去，最多 5 个。手动压缩等 `purpose: "summary"` 的流不记录。
- `request-history.mjs` 的 `display` 把 `memoryUsed: { entries: [...], conversations: [...] }` 并入历史行。没有时不带这个字段。

## 整理旧会话（Main）

- 进度 `backfill = { total, done, queued: Set }` 只在内存，经 `memory-changed` 通知记忆页；每个旧会话整理结束（含跳过与失败）时 `done + 1`，`queued` 空了就清掉。
- 摘要队列 `enqueue(id, options)` 把选项交给 `run(id, signal, options)`，同一会话再次入队时合并选项（整理旧会话排着时又有新终态仍按整理旧会话处理，进度不漏记）；`discard(match)` 移出排队中符合条件的项。
- `memory-state` 另带 `backfill: { pending, chars, running?, done?, total? }`：
  - 候选：`workbench.sessions` 里非自动化的会话，且满足四个条件：
    - `span.last` 不晚于正常下限 `max(since, clearedAt(ws))`，即平时不会整理它；
    - 晚于 `max(data.clearedAt ?? 0, clearedAt(ws))`；
    - 没有摘要也没有墓碑；
    - 至少有一轮结束。
  - `chars`：`summaryChars(turns)` 用会话索引（`indexedSession`）的轮次估算每个会话读入的字数（每轮原话与回复各截 2000 字，开头 6000 字加结尾 10000 字封顶），再求和。摘要文件读不出的会话按已有摘要跳过。
- IPC `memory-start-backfill`（preload `startMemoryBackfill()`，记忆关闭或没有模型时报错）：
  - 按最近活动从新到旧逐个 `summaries.enqueue(id, { backfill: true })`。
  - 队列 `run` 把 `backfill` 交给 `summarizeSession`：下限改为 `max(data.clearedAt, clearedAt(ws))`，不做归纳。
- IPC `memory-stop-backfill`（preload `stopMemoryBackfill()`）：移出排队中的旧会话项，`total` 改为 `done` 加进行中的那个，进行中的做完为止。
- 关掉记忆或清空时自动停止。退出后不续做。

## 界面

- 回复下方（`ui/agent.js` 的消息视图，侧边追问共用）：
  - 历史行有 `memoryUsed` 时，在正文与操作行之间加一行 `.memory-used`：折叠按钮「本次用到的记忆 · N」，展开后逐行列出。
    - 偏好行写「w2 金额用万元，保留两位小数」，自动归纳的另标「自动归纳」。
    - 会话行写「以前的会话：标题」，点击经渲染层的 `openSession`（与系统通知回到会话同一路径），会话已不在列表时停用并写「（已删除）」；侧边追问由 `createSideChat` 的选项传入同样的动作。
  - 流式进行中不显示，终态重读历史后出现。
- 记忆页：
  - 「使用记忆」组：总开关下加一行「自动归纳偏好」开关与说明。
  - 偏好列表：自动归纳的行带 `.memory-auto` 标签「自动归纳」，内容下一行写「「引文」· 来自「会话标题」」（会话已删除时写「来自已删除的会话」），操作为「编辑」「转为手动」「删除」；编辑时表单提示保存后转为手动。组标题的字数只算手动偏好，另写「自动归纳 N/5 条」。
  - 累计一行改为「后台整理 N 次（摘要、归纳偏好与伙伴笔记）…」：归纳请求也计入。
  - 新增「以前的会话」组：
    - 有待整理时写「有 N 个记忆开启前的会话还没有摘要，整理一次约读入 X 万字」，按钮「整理以前的会话」；
    - 进行中写「正在整理：k / N」，按钮「停止」；
    - 没有时写「以前的会话都已整理」。

## 测试面

- 回环模型：
  - 系统提示含「归纳用户偏好」的请求记在 `observations.learns`，由 `learnReply` 应答，缺省 `{"preferences": []}`。
  - 摘要请求的计数不变。记忆累计的次数会多出归纳请求，按此改相关断言。
- 对话回复带标记由测试脚本控制（回环模型按脚本输出正文）。

## 风险

- 模型不按要求标注：漏标只是不显示；乱标的编号对不上就丢弃。
- 流式扣住尾巴：遇到 `<` 时最多延迟一个片段。正文里讨论这个标记且不在末尾时原样保留。
- 自动归纳把一次性要求当成长期规矩：靠提示限定、引文核对、5 条上限与删除后不再归纳兜底；记忆页与「本次用到的记忆」让用户看得到。
- 整理旧会话花费：只在用户点按钮后进行，并先显示预计读入字数。

## 回退

- 去掉工作进程的过滤与使用说明里那句，标记不再出现；已存的 `memoryUsed` 被忽略。
- 去掉 `learnPreferences` 调用即停止归纳；已归纳的条目照常作为偏好带入，可在记忆页删除。
