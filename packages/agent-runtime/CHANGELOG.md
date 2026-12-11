# @flower-ai/agent-runtime

## 0.4.0

### Minor Changes

- bd2bd63: 空闲会话内存驱逐、存储故障恢复清理与子代理监听释放：
  - `RuntimeOptions` 新增可选 `sessionCache: SessionCachePolicy`（`maxIdleSessions` 缺省 256，设为 0 表示空闲后立即释放；`idleTtlMs` 可选空闲过期时长，使用单一 `.unref()` 扫描定时器不阻塞退出），驱逐仅释放内存缓存，下次访问自动从 `SessionStore` 恢复并沿用同一 `providerSessionId`。
  - `SubjectRuntime` 新增按主体隔离的 `evictSession(sessionId)`，排空串行尾步后先子后父释放内存缓存，不依赖仍有效的授权；并支持显式清理已停稳的存储故障会话以便重读恢复。
  - 流式进度落盘 `recordProgress` 接入统一后台故障通道，`run` / `compact` 异常退出确保释放活动位；队列为空时跳过多余调度与快照深拷贝；修复子代理 `waitAsync` / `idle` 的 `AbortSignal` 监听器与定时器泄漏。
- 729241c: 新增 `SubjectRuntime.removeLastTurn(sessionId, requestId)`，支持在会话空闲时移除最后一轮成功的原生问答记录与对应消息，并重验 `contextCheckpoint` 及标记本轮子代理已送达。
- ee60cbd: 宿主可为原生运行提供失败说明与自动压缩设置，未提供时行为不变：
  - 会话授权的原生分支新增可选钩子 `describeFailure(message)`：运行因模型错误失败（且不是上下文窗口错误）时，用它的返回值作为请求记录与终态事件中的失败说明，最长保留 200 字符；钩子抛错、返回非字符串或空串时仍为默认的「模型运行失败」。
  - 新增可选的 `compaction: CompactionPolicy`（`auto`、`threshold`）。`threshold` 为占模型上下文窗口的比例（0.5～0.9），让自动压缩提前触发，实际触发线不超过输入预算；阈值触发但留不出摘要位置时照常发送。`auto: false` 时不再自动压缩，超出输入预算或服务报告上下文超长时以新导出的 `CONTEXT_FULL_MESSAGE` 失败，由宿主提供手动压缩入口。子会话授权同样适用。

## 0.3.0

### Minor Changes

- 4b857a4: 模型可派出子代理：宿主在会话授权中声明 `subagents`（角色、可用方式、是否允许父对话快照、可指定的模型与上限）后，运行时提供 `subagent` 工具。子代理是同一运行时里的子会话，模型、工具和提示词由宿主在 `authorize` 中按 `scope.parent` 的角色授权；支持前台等待、请求内异步与后台三种方式，以及查看、等待、停止、插话、追加和续跑。宿主可用 `listSubagents`、`getSubagent`、`controlSubagent` 展示与控制，删除父会话前以不带目标的 stop 停止全部子代理。子会话事件经同一观察者送达并带 `parent` 字段，宿主需按会话区分。宿主执行器经 `context.tools` 取得工具，实现 `followUp` 后开放请求内异步。未声明 `subagents` 的宿主行为不变。

## 0.2.0

### Minor Changes

- 任务可携带有序的附件引用。宿主可在实际执行时按当前授权读取文本或图片，已有纯文本调用继续使用原接口。
- 共享原生 pi 运行时按授权模型的窗口生成可恢复的会话检查点，归档仍保留完整历史、请求与附件。宿主可通过 `getContextUsage()` 读取当前窗口估算，并在同一模型调用入口识别 `purpose: "summary"`。成功的原生请求及未完成任务的工具回执附带独立的归档身份，旧快照可继续读取。
