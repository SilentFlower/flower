# 重新回答与全局快捷键

## Scenario: 重新回答与全局快捷键

### 1. Scope / Trigger

- 触发：改动 Main `regenerate-turn`、worker `remove-last-turn`、`request-history.mjs` 的请求数校验、`turn-changes.mjs` 的 `discardTurnChanges`，渲染层 `ui/agent.js` 的 `regenerate` 按钮与 `thread.update`、`renderer.js` 的 `regenerate` 动作与 `timeline.removed`；或改动 `ui/shortcuts.js`、`renderer.js` 的 `shortcutActions`、帮助对话框与设置「快捷键」栏目。
- 运行时侧契约见 [agent-runtime 移除最后一轮](../../../agent-runtime/backend/turn-and-session-lifecycle.md)。

### 2. Signatures

```js
// preload
regenerateTurn(session, request) → invoke("regenerate-turn", session, request)
platform // 常量 process.platform，不是 IPC
// Main 返回
undefined                                                      // 文件改动弹窗中取消
{ removed, record, undone, unresolved }                        // 已移除并重发；record 为 worker submit 的展示记录
{ removed, undone, unresolved }                                // 重发响应丢失但新请求已落盘
{ removed, draft, restored, undone, unresolved }               // 已移除但重发失败，原话与附件并入草稿
// worker
{ type: "remove-last-turn", session, requestId } → runtime.removeLastTurn(session, requestId)
// turn-changes.mjs
discardTurnChanges(directory, session, requestId) // 删除该请求的账本与写前快照
// ui/shortcuts.js → window.flowerShortcuts
table            // [{ action: "new"|"sidebar"|"panel"|"search"|"settings"|"help"|"switch-session", key: "n"|"b"|"j"|"k"|","|"/"|"1…9", label }]
match(event, mac) // → action | "switch-session-1"～"switch-session-9" | "plugin-<A-Z>"（插件） | undefined
modifierOnly(event, mac) // → 是否只按下了 Ctrl（macOS 为 Meta）
tracker(mac) // → { down(event), up(event) → action | undefined, reset() }：补发按下被吞掉的快捷键
keys(action, mac) // → { keys: ["Ctrl"|"⌘", "N"], aria: "Control+N"|"Meta+N" }
render(container, mac) // <dl class="shortcut-list">，帮助对话框与设置栏目共用
```

### 3. Contracts

- `regenerate-turn` 整体在 `serializeTaskChange` 内执行，顺序固定：
  1. `ownedTurn` 校验当前选中会话与工作区归属；
  2. 最后一条请求必须是 `requestId` 且 `succeeded`；`sessionBusy`、本机队列非空、`subagentsBusy`、未配置模型都拒绝；
  3. 原话取 `desktopMessages[requestId].input`，技能取 `.skill.id`，附件取 `record.attachments`（旧记录用 `fileReference(file)`）；技能经 `skills.resolve` 预检、图片经 `requireImageSupport` 预检；
  4. `listTurnChanges` 有 `ready` 文件时弹原生对话框（下表），取消返回 `undefined`；
  5. `remove-last-turn`（运行时拒绝时到此为止，工作区文件未动）；
  6. 选了撤销才 `undoTurnChanges`，撤销抛错时 `unresolved = ready.length`，照常重答；
  7. `discardTurnChanges` 清理该请求账本（失败忽略）；
  8. `submitRequest` 原样重发（会话空闲，不经本机队列）。
- 不可逆的文件撤销必须排在运行时确认移除之后（Check-All FBK-001）。
- 重发失败：读回会话文件，请求数已回到移除前（新请求已落盘）时直接返回，不放回草稿；否则用 `mergeAttachments(owner, refs)` 把原附件并入草稿已有附件（超过 8 个或保存失败时 `restored: false`），渲染层把输入框已有文字接在原问题之后，都不覆盖用户未发送的内容（Check-All FBK-002）。
- **重试**（`retry-request` → `{ record }` 或 `{ removed, record?, draft?, restored?, reason? }`）：最后一轮什么都没做过时在原处重来，同样先 `remove-last-turn` 再重发（两者共用 `resend`）；能不能去掉由运行时核对，桌面不另写判断。被拒绝的（做过操作、有插话、后面又有新一轮）与会话忙、有排队时另起一轮，原记录留着。界面由 `replaceTurn` 统一并入时间线。
- 存储：`request-history.mjs` 的 `save` 接受请求数减一，并只保留仍在 `snapshot.requests` 中的 `desktopMessages`；其余减少与没有待登记原话的追加仍抛「无法关联桌面请求与原始输入」。
- 渲染层：`message().update(record, last)` 由 `thread.update` 传入是否为最后一轮；按钮只在 `last && status === "succeeded" && input` 时显示，`actions.regenerate.view()` 依据 `state.compacting`、`state.writeModeBusy`（运行中或子代理未结束）、`state.queue.items.length` 禁用并给出 `title`；状态重绘条件含这三项的变化。`thread.update` 删除不在本次列表中的 view。`timelineFor` 建 `removed` 集合，重答后记入被移除的请求，`reloadHistory` 合并时跳过这些行：合并会保留「时间线有、读回历史没有」的条目，读取早于移除时旧轮次会被带回。
- 快捷键：Windows 只认 Ctrl、macOS 只认 Cmd（macOS 的 Ctrl 组合交还给文本框）；输入法组字、`repeat`、`defaultPrevented`、Alt 不命中，Shift 只认插件快捷键（见 `ui-plugin-entries.md`）；`dialog[open]` 时不执行。动作复用现有按钮：`#new-session`、`#sidebar-toggle`、`#theme-open` 位于 `[inert]` 中或禁用时不执行；`search` 在侧栏 `inert` 时不执行；`panel` 在右栏已打开时点 `#workspace-panel-close`（开关在会话区内，抽屉或放大时会话区 `inert`），未打开且开关不可见时不执行。执行了才 `preventDefault()`。焦点在终端 iframe 或浏览器视图时按键到不了主文档，Main 不另拦截。启动时按平台写 `aria-keyshortcuts`。
- 切换会话：数字键按 `event.code`（`Digit`/`Numpad` 1～9）认，不受布局影响；`table` 的 `switch-session` 只供清单显示。`runShortcut` 取侧栏 `checkVisibility()` 为真的 `[data-part="session-row"]`，第 N 行经 `pressShortcut` 点击（同点行路径，`inert` 或不存在时不执行）。按住修饰键 500ms（重复不重计、组字、对话框或侧栏 `inert` 时不显示）给前 9 行写 `data-shortcut-index`，松开、按键或失焦即收起。
- 按下被吞掉的补发：搜狗拼音等输入法会在按下到达窗口前吞掉 Ctrl+, 之类的组合，只放行抬起（2026-12-08 在用户机器上抓到：只有 `keyup`，`RegisterHotKey` 探测 Ctrl+, 空闲）。`renderer.js` 在 `window` 捕获阶段对每个 `keydown` 调 `tracker.down` 记下 `event.code`，`document` 的 `keyup` 调 `tracker.up`：同一 `code` 的按下没被记下时按 `match` 判断并执行（`dialog[open]` 时同样不执行），记下过的只抵消一次；`blur` 时 `reset()`。先松开 Ctrl 再松开字符键时抬起不带修饰键，不补发。

| 文件改动弹窗情形 | `buttons`（`defaultId`/`cancelId` 均为 0） |
| --- | --- |
| 会话可写且工作区无其他运行中任务 | `["取消", "保留改动并重新回答", "撤销改动再重新回答"]` |
| 只读会话，或 `workspaceHasRunning` | `["取消", "保留改动并重新回答"]`，`detail` 说明原因 |

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 目标不是最后一轮成功回答 | 「只能重新回答最后一轮成功的回答。」，会话不变 |
| 运行中、本机队列非空 | 「请先完成当前会话的运行和排队任务。」 |
| 子代理未结束 | 「请先停止或等待此会话的子代理结束。」 |
| 这一轮的技能已停用或卸载 | 「这一轮使用的技能已停用或卸载，无法按原技能重新回答。」，移除前拒绝 |
| 运行时拒绝移除（早期记录缺少位置等） | 运行时说明原样返回；即使选了撤销，文件也不动 |
| 移除成功、重发失败 | 返回 `draft`；附件并入草稿，渲染层提示原问题已放回 |
| 快捷键目标被右栏抽屉遮住 | 不执行、不 `preventDefault` |

### 5. Scenarios and Examples

- Normal：最后一轮写过报告，选「保留改动并重新回答」，同一会话仍两轮、第二轮换成新请求，原文、附件与技能不变，报告文件仍在，被移除轮次的账本目录已删。
- Base：答完后手动压缩过，重答时运行时删除检查点，压缩分隔线消失；没有文件改动时不弹窗。
- Incorrect use：先 `undoTurnChanges` 再 `remove-last-turn`。早期会话的最后一轮无法定位时，运行时拒绝，文件已移入恢复目录，旧回答却还在。
- Correct handling：先移除、再撤销。
- Incorrect use：重发失败时 `writeDraft(owner, refs)` 与 `prompt.value = input`，覆盖用户正在写的草稿与附件。
- Correct handling：`mergeAttachments` 并入，输入框已有文字接在原问题之后。
- Incorrect use：测试以 `runInNewContext` 加载真实 preload 时不提供 `process`，preload 读 `process.platform` 即抛 `ReferenceError`，整个 harness 无法启动。

### 6. Tests Required

- `testing/regenerate-turn.test.mjs`（harness）：
  - 更早轮次被拒；弹窗取消不调用模型；
  - 保留与撤销两种选择的文件与历史；
  - 同一工作区另一会话运行时只有两个按钮；
  - 运行中与本机队列有消息时被拒；技能停用时移除前被拒；重启后历史一致；
  - 删去最后一轮位置标记后选择撤销被拒、产物仍在；
  - 以 `desktop.failNextWorkerCall` 让重发失败，草稿附件为两者合并。
- `testing/request-history.test.mjs`：减一时删去对应原话；一次减少多条、无原话的追加报错。
- `testing/shortcuts.test.mjs`：插件快捷键；平台修饰键、组字/229/重复/Alt/Shift/已接管不命中、大写键值命中、`keys` 输出；数字键按物理键位（主键盘、小键盘、AZERTY 键值）、0 与 Shift 不认、抬起补发、`modifierOnly`；`tracker` 只有抬起时补发、按下加抬起只触发一次、先松开 Ctrl 不补发、组字不补发、`reset` 后仍补发、macOS 只认 Cmd。
- Windows `verify-ink-session-windows.mjs`：只派发 `keyup`（Ctrl+,）即打开设置。真实输入法吞按下的情形无法用 Playwright 合成（合成按键不经过输入法），需人工复验。
- Windows `verify-regenerate-shortcuts-windows.mjs`：
  - 按钮只在最后一轮；取消、保留、撤销三种选择；
  - 压缩中与排队时禁用；压缩后重答分隔线消失；重启后一致；
  - Ctrl+B/J/K/,/、/N 在输入框中生效；合成组字与重复按键、对话框打开时不触发；
  - 帮助与设置清单一致；终端获得焦点时 Ctrl+B、Ctrl+K 不改变侧栏与搜索。

---
