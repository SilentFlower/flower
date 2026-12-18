# 推理预览与思考时间线

## Scenario: 推理预览与思考时间线

### 1. Scope / Trigger

- 触发：改动 `reasoning-preview.mjs`、worker 的模型事件旁路、`runtime-host.mjs` 的 `reasoning` 帧、Main `onReasoning`、渲染层 `receiveReasoning` / `applyEvent`，或 worker `historyRows` 的 `thoughts`。

### 2. Signatures

```js
// worker → Host → Main → 渲染层（瞬时，不经共享核心提交）
{ kind: "reasoning", sessionId, requestId, text /* 最新一句，≤120 */, detail /* 这一段推理末尾原文，≤2048 */, parent?: { sessionId, childId } }
createReasoningPreview(publish /* (session, sentence, detail) */, interval = 1000)
// history 行（父会话与子会话相同）
thoughts?: { after: number /* 其前已有的工具调用次数 */, text: string /* ≤4000，超出加「…」 */ }[]
```

### 3. Contracts

- 分段：worker 收到模型 `thinking_start` 或 `text_delta` 时清理该会话的累积，`detail` 只含正在进行的一段。
- 归属：Main 先查 `activeRequests.get(requestId)`，`session` 与帧一致且带 `parent` 时附 `parent` 转发；否则只转发侧栏会话的帧。子会话不在侧栏，缺少这一步推理会被丢弃。
- 渲染层：带 `parent` 的帧写入子代理条目（卡片第二行「思考：…」）并交给右栏记录；主会话帧写 `record.reasoning` / `record.thinking`，运行中有正文时也显示。`applyEvent` 在 `text_delta`、`tool_started` 时调用 `settleThought`：把非空 `thinking` 以 `{ after: steps.length, text }` 追加到 `record.thoughts`，再清空预览。终态后历史行的 `thoughts` 整体替换内存中的段落。
- 历史：`thoughts` 取请求 `userMessageIndex` 到下一个更大的 `userMessageIndex` 之间助手消息的 `thinking` 部分，按 `toolCall` 计数定位。没有 `userMessageIndex` 的请求（失败、取消、旧记录）为空，不输出字段。上下文压缩只写检查点，不改写 `messages`，位置保持有效。
- 展示：`toolSteps.update(steps, record, waiting)` 按 `timeline()` 把思考插在 `after` 指向的步骤之前，位置按 `record.steps` 全量换算，被隐藏的步骤不影响顺序；相邻同类同状态步骤合为一行，思考把前后步骤隔开。变化判断只用段数与末段长度，不对原文做 JSON 序列化。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 帧缺少字符串 `sessionId`、`requestId` 或 `text` | Host 丢弃 |
| 子会话推理在其终态之后到达 | `activeRequests` 已删除，Main 不转发 |
| 请求失败或取消 | 运行中显示过的思考在读回历史后消失（模型消息未保存） |
| 单段思考超过 4000 字 | 历史中截断并加「…」 |

### 5. Scenarios and Examples

- Normal：模型先思考再读文件，思考段落为 `{ after: 0 }`，读完后再思考为 `{ after: 1 }`；折叠标题「已处理 N 秒 · 读取 1 个文件、思考 2 段」。
- Base：只有思考没有工具调用时，执行过程仍显示，运行中标题为「思考 1 段」，不出现「已执行 0 步」。
- Incorrect use：Main 只按 `workbench.sessions` 过滤推理帧，子代理的思考全部被丢弃。
- Correct handling：按 `activeRequests` 识别子请求并附 `parent`，渲染层按 `parent` 分流。

### 6. Tests Required

- `testing/reasoning-preview.test.mjs`：节流与清理；`publish` 带这一段原文，清理后从新一段累积；子进程转发的帧含 `detail`，会话序号只覆盖运行时事件，历史行 `thoughts` 为 `[{ after: 0, text }]`。
- `testing/subagents.test.mjs`：子代理推理帧带 `parent.sessionId` 送达界面；子会话历史行 `thoughts` 为 `[{ after: 0, text: "先读取 notes.txt。" }]`，父会话行没有 `thoughts`。
- Windows `verify-ux-tier1-windows.mjs`：运行中 `.reasoning-preview` 显示最新一句，结束后隐藏，折叠标题含「、思考 1 段」，重启后仍在。

---
