# 回复正文的流向与去掉隐藏标记的位置（2026-12-16，只读调研）

## 流式路径

- 工作进程 `streamModel`（`worker.mjs:679-709`）把 `{kind:"model", id, context, session, requestId, owner}` 发给 Main；Main 的 `runtime-host.mjs:162-217`（`modelRequest`）经 `gateway()` → `openModelStream` 开流，逐条回送 `{type:"model-event", id, event}`。
- 工作进程在 `worker.mjs:1469-1479` 把事件 `entry.stream.push(frame.event)` 推给 pi；`done` 的 `message` 成为最终的 AssistantMessage。
- 运行时（`packages/agent-runtime/src/index.ts:1028-1049`）由 `text_delta` 拼 `record.text`（整轮所有助手消息），插话的 `textOffset` 取 `record.text.length`；成功时 `messages` 取自 `execution.getMessages()`（`index.ts:983`）。
- 事件经 worker `bindSubject` → runtime-host `onEvent` → Main `onEvent`（`main.mjs:2607-2677`）→ 渲染层 `applyEvent`（`renderer.js:2320-2378`）；Markdown 由 `ui/agent.js` `showSteers` → `ui/markdown.js` 渲染，原样 HTML 会被转义显示。
- 群聊流式时已有隐藏 `NO_REPLY` 前缀的先例（`ui/group-chat.js:183-185`）。

## 存盘与读取

- 会话记录 `sessions/<id>.json` 只由 `request-history.mjs` 的 `store.save` 写：`{...snapshot, desktopMessages}`；`display`（15-30）把 `desktopMessages[requestId]` 的字段并入历史行。
- 读回复正文的地方：历史行与复制（`worker.mjs:1351-1403` `historyRows`，`main.mjs:5391-5397`）、侧栏搜索（`main.mjs:6169-6180`）、记忆 search/read（`main.mjs:2144-2199`）、自动化推送与结果（`main.mjs:2567-2589`、`automation.mjs:320-325`）、导出与分享（`conversation-export.mjs:63-134`）、AI 重命名（`session-title.mjs:44-54`）、会话摘要（`memory-summary.mjs:33-93`）、群聊 `finalReply`（`group-turns.mjs:221-235`，`silent()` 判 `NO_REPLY`）、下一轮上下文与压缩（`context-window.ts`）、子代理结果（`subagents.ts:246-252`）、侧边追问种子与分叉（`main.mjs:4064-4076`、`session-revision.mjs:66-123`）。
- 不读回复正文：系统通知、目标模式判停、计划卡、交付卡、自动审核。

## 可改写的位置

- agent-runtime 没有改写最终消息的钩子（`SessionGrant` 只有 `streamFn` 等）；唯一可行的是 `streamFn` 背后的事件流：Main `runtime-host.mjs:191-209` 或工作进程 `worker.mjs:1469-1479`。
- 两处都要同时改 `text_delta`（拼 `record.text` 与界面）、`text_end.content`、`done.message.content`、`error` 带的内容；只改 `store.save` 不够。
- 选工作进程一侧：它按流知道会话与请求（`streams` 条目）、持有记忆视图（编号到内容）、负责写 `desktopMessages`，不需要新帧。

## 记忆提示与读过的会话

- 口径段 `memoryPrompt`（`memory-tools.mjs:63-83`）子代理也带；使用说明 `memoryGuide` / `partnerMemoryGuide` 只在授予工具时追加（`worker.mjs:206`、`worker.mjs:1038` 的 `memoryTool = memoryView.enabled && !scope.parent`）。标记要求写在使用说明里，子代理不会写。
- memory read 的结果 JSON 带会话 ID 与标题；`requests[].toolResults` 任何状态都保存，工具执行处也能直接拿到。
