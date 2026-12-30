# 推理预览与思考时间线

## Scenario: 推理预览与思考时间线

### 1. Scope / Trigger

- 触发：改动 `reasoning-preview.mjs`、worker 的模型事件旁路、`runtime-host.mjs` 的 `reasoning` 帧、Main `onReasoning`、渲染层 `receiveReasoning` / `applyEvent` / `agentUI.toolSteps`，或 worker `historyRows` 的 `thoughts`。

### 2. Signatures

```js
// worker → Host → Main → 渲染层（瞬时，不经共享核心提交）
{ kind: "reasoning", sessionId, requestId, text /* 最新一句，≤120 */, detail /* 这一段推理末尾原文，≤2048 */, parent?: { sessionId, childId } }
createReasoningPreview(publish /* (session, sentence, detail) */, interval = 250)
// history 行（父会话与子会话相同）
thoughts?: { after: number /* 其前已有的工具调用次数 */, text: string /* ≤4000，超出加「…」 */ }[]
```

### 3. Contracts

- 分段：worker 收到模型 `thinking_start`、`text_delta` 或 `toolcall_start` 时清理该会话的累积，`detail` 只含正在进行的一段。
- 归属：Main 先查 `activeRequests.get(requestId)`，`session` 与帧一致且带 `parent` 时附 `parent` 转发；否则只转发侧栏会话的帧。子会话不在侧栏，缺少这一步推理会被丢弃。
- 渲染层：带 `parent` 的帧写入子代理条目（卡片第二行「思考：…」）并交给右栏记录；主会话帧写 `record.reasoning` / `record.thinking`，运行中有正文时也显示。`applyEvent` 在 `text_delta`、`tool_started` 时调用 `settleThought`：把非空 `thinking` 以 `{ after: steps.length, text, ms? }` 追加到 `record.thoughts`，再清空预览；`ms` 从这一段收到第一句推理算到收起。终态后历史行的 `thoughts` 整体替换内存中的段落，`withThoughtTimes` 按段序号（`after` 相同）把本次运行记下的 `ms` 并回去（`thoughtTimes` 按请求记，最多 500 个，后台会话时间线被清掉后仍在）。
- 历史：`thoughts` 取请求 `userMessageIndex` 到下一个更大的 `userMessageIndex` 之间助手消息的 `thinking` 部分，按 `toolCall` 计数定位。没有 `userMessageIndex` 的请求（失败、取消、旧记录）为空，不输出字段。上下文压缩只写检查点，不改写 `messages`，位置保持有效。
- 运行中：原文有变化就送出（不等下一句完整）。正在进行的思考是步骤列表的最后一行（`toolSteps` 内的 `showThinking`，`data-part="thinking"`）：标签「思考中」加最新一句，只占一行，展开看原文；用时只在标题行显示。原文变化只改这一行的文字，不重画列表；它与「前面还有几项」都计入 5 行，满了以后步骤框高度不变。想完后由同一行序号的「思考 N 秒」接替，展开的保持展开。不要再在回复末尾另放一块：正文、步骤与思考各在一处时，运行中页面会来回跳。子代理与往来记录同一套。`queued` 且 `position` 不大于 1 时状态写「正在准备」，前面真有请求才写「已排队」。
- 展示：`toolSteps.update(steps, record, waiting)` 按 `timeline()` 把思考插在 `after` 指向的步骤之前，位置按 `record.steps` 全量换算，被隐藏的步骤不影响顺序；相邻同类同状态步骤合为一行，思考把前后步骤隔开。思考行标题有 `ms` 时为「思考 N 秒」，否则「思考」。运行中标题写此刻在做什么与这一步的用时（`activity()`：进行中的步骤、「正在回复」或「等模型回复」，等模型超过 30 秒注明较慢；首包前在标题行说，超过 10 秒写出时长，放在 `data-waited` 由样式显示，免得读屏每秒播报），右端是总步数与总时长，收起时另有一行命令的最新输出；已有正文或插话时回复末尾再写一行（`liveLine`）。所有计时共用一个每秒计时器（`watchClock`），只刷新显示中的；结束、节点移出页面或藏起即注销（藏起期间可能收不到终态），重新显示时视图重绘再登记，回到会话时渲染层重绘一次；没有登记项时停掉），展开区最多 5 行，更多时第一行注明前面还有几项（只裁展示）；结束后列出全部，折叠标题格式不变。变化判断只用段数、末段长度与各段时长，不对原文做 JSON 序列化。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 帧缺少字符串 `sessionId`、`requestId` 或 `text` | Host 丢弃 |
| 子会话推理在其终态之后到达 | `activeRequests` 已删除，Main 不转发 |
| 请求失败或取消 | 运行中显示过的思考在读回历史后消失（模型消息未保存） |
| 单段思考超过 4000 字 | 历史中截断并加「…」 |
| 重启或重读本次运行之前的会话 | 历史不存时长，思考行只写「思考」 |

### 5. Scenarios and Examples

- Normal：模型先思考再读文件，思考段落为 `{ after: 0 }`，读完后再思考为 `{ after: 1 }`；折叠标题「已处理 N 秒 · 读取 1 个文件、思考 2 段」。
- Base：只有思考没有工具调用时，执行过程仍显示。运行中标题不写「已执行 N 步」：两步之间看起来像已经做完了。
- Incorrect use：Main 只按 `workbench.sessions` 过滤推理帧，子代理的思考全部被丢弃。
- Correct handling：按 `activeRequests` 识别子请求并附 `parent`，渲染层按 `parent` 分流。

### 6. Tests Required

- `testing/reasoning-preview.test.mjs`：节流与清理；`publish` 带这一段原文，清理后从新一段累积；子进程转发的帧含 `detail`，会话序号只覆盖运行时事件，历史行 `thoughts` 为 `[{ after: 0, text }]`。
- `testing/subagents.test.mjs`：子代理推理帧带 `parent.sessionId` 送达界面；子会话历史行 `thoughts` 为 `[{ after: 0, text: "先读取 notes.txt。" }]`，父会话行没有 `thoughts`。
- Windows `verify-ux-tier1-windows.mjs`：运行中 `[data-part="thinking"]` 显示最新一句，结束后移除，折叠标题含「、思考 1 段」，重启后仍在。
- `testing/thinking-steps.test.mjs`：计时每秒刷新与停掉、共用一个计时器、藏起即注销（藏起期间结束不空转）、移出页面后停、重新挂上接着走，最近 5 行裁剪，「思考 N 秒」与无时长时的「思考」；运行中的思考只占最后一行、原文变化不重建节点、展开状态交接、满行后行数不变。Windows `verify-ui-pass-windows.mjs`：思考 N 秒（终态重读后仍在、重启后不带秒数）、计时走动、最近 5 行与结束后全部。

---
