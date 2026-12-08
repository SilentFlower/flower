# 技术设计：Desktop 重新回答与快捷键

> 依据：本任务 `prd.md`（R1–R9）、调研 `../12-07-desktop-roadmap-s2/research/{rendering-and-regenerate,sidebar-and-shortcuts}.md` 的 B 节、规范 `.trellis/spec/agent-runtime/backend/{index,event-persistence}.md`、`.trellis/spec/flower-desktop/frontend/{index,workbench-contracts,windows-verification}.md`。
> 文中 file:line 为 2026-12-08 `v2` 分支（`bde6c6b4`）读到的位置。

---

## 0. 范围与边界

| 范围内 | 落点 |
|---|---|
| R6 共享运行时「移除会话最后一轮」 | `packages/agent-runtime/src/{index,types,context-window}.ts` |
| R1–R5 重新回答 | worker 新命令 `remove-last-turn`；桌面存储 `request-history.mjs` 允许请求数减一；Main 新 IPC `regenerate-turn` 串起校验、弹窗、撤销、移除、重发；渲染层按钮与时间线移除旧轮 |
| R7–R9 快捷键与帮助 | 新组件 `ui/shortcuts.js`（快捷键表与按键匹配）；`renderer.js` 替换现有 Ctrl/Cmd+K 处理；`index.html` 新增帮助对话框与设置「快捷键」栏目；preload 暴露 `platform` |

| 范围外 | 依据 |
|---|---|
| 更早轮次原地重答、多版本切换 | PRD D1 / Out of Scope；更早轮次继续用「修订此轮消息」 |
| 会话内查找、自定义快捷键、应用菜单 | PRD D2 / Out of Scope |
| 焦点在终端 iframe 或浏览器视图时的快捷键 | 这两处的按键本来就到不了主文档（终端是 `iframe`，`ui/native-panels.js:189-195`；浏览器是独立 `WebContentsView`），不加 Main 侧 `before-input-event` |
| code-reviewer、企业 sidecar 接入新能力 | R6：只新增方法，宿主不调用时行为不变 |

---

## A. 共享运行时：移除最后一轮（R6）

### A.1 现状

- 只有成功的请求会整体替换 `snapshot.messages`（`index.ts:677-704`）：本轮用户消息位于 `firstNew`，写上 `flowerRequestId`，记录 `record.userMessageIndex = firstNew`。这两个字段**只在原生执行体（有 `projection`）时写入**，`createExecution` 宿主没有。
- 子代理结果若在本轮开头送入，送达消息位于本轮用户消息**之前**（`firstNew = length + 1`）。截断从用户消息开始，这条送达消息保留在上下文中，内容是更早轮次派出的子代理的结果，保留是正确的。
- 检查点 `contextCheckpoint.through` 是**归一化后模型消息正文**（`split(normalizeContext({ messages: modelMessages(history) })).body`）的下标，不是 `snapshot.messages` 的下标（`context-window.ts:35-98`）。`validCheckpoint` 只在 `through` 超出当前长度时忽略它（`:87-98`）；截断后若不处理，新一轮的消息补齐长度后，旧摘要会重新生效并覆盖新消息。
- 没有修改历史的接口；`compact()`（`index.ts:278-328`）是同类「会话空闲时改写快照、不发事件」的先例：用 `commit(snapshot, [])` 落盘，不增加 `lastSequence`。

### A.2 接口

```ts
// types.ts SubjectRuntime 新增
/**
 * 在会话空闲时移除最后一轮成功的问答：删除请求记录与本轮模型消息，不发事件。供宿主实现「重新回答」。
 * @param sessionId 当前主体可访问的会话
 * @param requestId 宿主看到的最后一轮，用于防止移除已变化的会话
 * @returns 被移除的请求记录
 */
removeLastTurn(sessionId: string, requestId: string): Promise<RequestRecord>;
```

`bindSubject` 返回对象增加 `removeLastTurn: (sessionId, requestId) => getRunner(sessionId).removeLastTurn(requestId)`。`SessionRunner.removeLastTurn(requestId)` 在 `withAccess` 串行区内完成全部校验与提交：

| 条件 | 结果 |
|---|---|
| 宿主授权不是原生模型（`!("model" in grant)`，即 `createExecution`） | `RuntimeError("invalid-input", "当前宿主不支持移除对话")` |
| `this.active`（运行中或压缩中）或有 `queued` 请求 | `RuntimeError("invalid-input", "会话正在运行，结束后再重新回答")` |
| `snapshot.subagents` 中有未结束（`!isSettled`）的子代理 | `RuntimeError("invalid-input", "子代理尚未结束，结束后再重新回答")` |
| 最后一条请求不是 `requestId`，或状态不是 `succeeded` | `RuntimeError("invalid-input", "只能重新回答最后一轮成功的回答")` |
| 定位不到本轮用户消息：`index = record.userMessageIndex ?? messages.findIndex(m => m.flowerRequestId === requestId)`，且 `messages[index]` 必须是 `role: "user"` 并带同一 `flowerRequestId` | `RuntimeError("invalid-input", "这一轮的上下文位置无法核对，请改用「编辑重发」")` |

通过后在副本上：

1. `requests.pop()`；`messages = messages.slice(0, index)`。
2. 检查点：用 `context-window.ts` 新导出的 `checkpointWithin(history, checkpoint)` 计算截断后历史的正文长度，`through` 超过它时删除 `contextCheckpoint`。这种情况说明摘要已包含本轮（运行中自动压缩，或答完后手动压缩），保留会把旧回答带回上下文（R5）。完整消息仍在 `messages` 中，下次超出阈值时自动重新压缩，关闭自动压缩时由用户手动压缩（`CONTEXT_FULL_MESSAGE` 现有路径）。
3. 子代理：`requestId` 等于被移除轮次的记录置 `delivered = true`。这些是本轮派出或续跑的子代理，它们的结果不应在重答时作为「已结束未送达」的结果注入新一轮（`schedule()` 的 `pending`，`index.ts:553-556`）。记录本身保留，宿主删除会话时仍能按 `snapshot.subagents` 回收子会话文件（`main.mjs` `subagentIds`）。
4. `commit(snapshot, [])`：整份落盘，不发事件、不增加 `lastSequence`（与 `compact` 相同，不新增事件种类，双宿主事件序列断言不变）。
5. 返回被移除记录的副本。

```ts
// context-window.ts 新增
/** 历史截断后检查点是否仍只覆盖保留的消息。@param history 截断后的完整归档 @param checkpoint 原检查点 @returns 仍有效时原样返回，否则 undefined */
export function checkpointWithin(history: readonly AgentMessage[], checkpoint?: ContextCheckpoint) {
	if (!checkpoint) return;
	return checkpoint.through <= split(normalizeContext({ messages: modelMessages(history) })).body.length ? checkpoint : undefined;
}
```

截断点总在一轮的用户消息之前，前缀由完整轮次组成；对前缀单独归一化，得到的正文长度与全量归一化时这一段的长度一致，所以按长度比较即可。

### A.3 兼容

- 只新增方法与一个导出函数；`RuntimeEvent`、`RequestRecord`、`SessionSnapshot` 字段不变。code-reviewer 不调用，事件序列与快照不变（R6）。
- 移除只发生在会话空闲时，`observers` 中没有该请求（终态时已删除）。

---

## B. Desktop：worker 与存储

### B.1 worker 命令（`worker.mjs`，加在 `case "compact"` 前，约 `:964`）

```js
case "remove-last-turn":
	if (typeof frame.requestId !== "string" || !/^[a-f\d-]{36}$/.test(frame.requestId))
		throw new RuntimeError("invalid-input", "无效的消息。");
	value = await runtime.removeLastTurn(frame.session, frame.requestId);
	break;
```

运行时的 `RuntimeError` 说明原样交给界面（现有 `catch` 分支）。

### B.2 存储（`request-history.mjs:32-46` `save`）

现有逻辑把请求数变化一律视为「追加一条排队请求」，否则抛「无法关联桌面请求与原始输入」。改为：

- 请求数**减一**且非子会话：`desktopMessages` 只保留仍在 `snapshot.requests` 中的请求（删去被移除轮次的原话、附件来源与技能选择）。
- 其余变化（一次减少多条、没有待登记原话的追加）仍抛错，防止误删。存储只记请求数与原话，不另存请求顺序，「是否为前缀」由运行时的校验保证。
- 追加分支不变。重发时 `requestHistory.submit` 照常登记新请求的原话。

---

## C. Desktop：Main 编排（R1–R5）

### C.1 新 IPC `regenerate-turn(id, requestId)`

preload：`regenerateTurn: (session, request) => invoke("regenerate-turn", session, request)`，两侧同时出现（前端 spec Pre-Development Checklist）。处理器整体放在 `serializeTaskChange` 中（与 `undo-turn-changes` `main.mjs:2629-2659`、`apply-session-revision` 相同），期间用户的新消息排在其后，不会插到移除与重发之间。

```
requireWritableWorkbench()
{ owner, record, snapshot, signal } = ownedTurn(id, requestId)      // 当前选中会话、工作区归属（main.mjs:2609）
最后一条请求必须是 requestId 且 succeeded，否则「只能重新回答最后一轮成功的回答。」
sessionBusy(id) || storedQueue(owner).length → 「请先完成当前会话的运行和排队任务。」（同 revisionPlan :2661-2667）
subagentsBusy(id) → 「请先停止或等待此会话的子代理结束。」
!model → 「请先配置模型。」
原话：input = snapshot.desktopMessages?.[requestId]?.input ?? record.input；skill = desktopMessages[requestId]?.skill?.id
附件：refs = record.attachments ?? (desktopMessages.file ? [fileReference(file)] : [])   // 同 session-revision.mjs originalAttachments
skill 存在时先 extensions.selectedSkill(owner.workspace, skill, signal)：已停用或卸载时在移除前就拒绝（「这一轮使用的技能已停用或卸载，无法按原技能重新回答。」）
requireImageSupport(refs)
files = listTurnChanges(..., requestId, turnArtifacts(record))；ready = status === "ready"
ready 非空 → 原生弹窗（C.2）；取消 → return undefined
runtime.call("remove-last-turn", { session: id, requestId })   // 运行时拒绝（如早期记录缺少本轮位置）时到此为止，文件未动
interrupted.delete(id)
选撤销 → undoTurnChanges(..., ready)，统计 undone / unresolved；撤销抛错时 unresolved = ready.length，照常重答
discardTurnChanges(sessionsDirectory, id, requestId)   // C.3
try { record = submitRequest(id, { input, attachments: refs, skill }) }
catch {
	新请求已落盘（请求数回到移除前）→ return { removed, undone, unresolved }
	否则 writeDraft(owner, mergeAttachments(owner, refs))   // 并入而非覆盖草稿已有附件；超过 8 个或保存失败时 restored = false
	return { removed: requestId, draft: input, restored, undone, unresolved }
}
return { removed: requestId, record, undone, unresolved }
```

- 会话空闲且队列为空，直接 `submitRequest`（`main.mjs:2972`），不经本机队列。
- 先移除再撤销（Check-All FBK-001）：撤销是不可逆的文件操作，放在运行时确认移除之后，运行时拒绝时工作区保持原样。
- 移除后重发失败时把原话与附件放回草稿（与编辑重发失败的处理一致，`main.mjs` `apply-session-revision` 的 `{ id, draft }`），旧回答已移除不可恢复，这一点在 R2 中写明。原会话可能已有用户未发送的草稿（Check-All FBK-002）：Main 用 `mergeAttachments` 并入附件，渲染层把输入框已有文字接在原问题之后，都不覆盖。
- 正文搜索索引按文件 `mtime` 自动失效（`indexedSession`，`main.mjs:557-575`），无需处理。

### C.2 文件改动弹窗

沿用 `undo-turn-changes` 的原生 `dialog.showMessageBox` 与文案风格：

| 情形 | `buttons` | 说明 |
|---|---|---|
| 可撤销（会话可写且 `!workspaceHasRunning`） | `["取消", "保留改动并重新回答", "撤销改动再重新回答"]`，`defaultId: 0`、`cancelId: 0` | `detail`：工作区、前 10 个文件（「另有 N 个文件」）、撤销的处理方式（新建文件移到恢复目录，修改过的恢复原内容并保存当前内容；之后又被修改的文件保留；命令造成的改动不在范围内） |
| 同一工作区有其他任务运行 | `["取消", "保留改动并重新回答"]` | `detail` 加一句「此工作区中有任务在运行，暂不能撤销」 |

默认按钮为取消，与现有撤销确认一致，避免回车误操作。

### C.3 清理被移除轮次的变更账本

`turn-changes.mjs` 新增导出 `discardTurnChanges(directory, session, requestId)`：经 `requestLedger` 校验后 `rm(..., { recursive: true, force: true })`。这一轮已不在界面上，账本（含最多 10 MiB 的写前快照）无处再用；不删的话反复重答会积累。失败只忽略（`.catch(() => {})`），不影响重答。

---

## D. 渲染层：按钮与时间线（R1、R4）

### D.1 按钮（`ui/agent.js` `message()`，`:1164`）

- 头部新增图标按钮 `regenerate`（`icon-reset`，`title`/`aria-label`「重新回答」，类 `quiet regenerate-turn`），放在 `revise` 之前。`ui/conversation-actions.css` 让它与 `.tier3-revise-turn` 共用尺寸、靠右与 `[hidden]` 规则，两者相邻时只由前者靠右（`.regenerate-turn:not([hidden]) + .tier3-revise-turn` 外边距为 0）。另起类名是为了不改变现有修订按钮选择器的含义。
- `message().update(next, last)` 增加参数 `last`：`thread.update`（`:1667`）遍历时传 `index === list.length - 1`。
- 显示：`actions.regenerate && last && status === "succeeded" && input`。
- 可用：`actions.regenerate.view()` 返回 `{ disabled, title }`（同 `actions.compact.view()` 的写法），由 `renderer.js` 依据当前状态计算：`state.writeModeBusy`（运行中或子代理未结束，`main.mjs:409`）、`state.queue?.items.length`、`state.compacting` 任一为真时禁用，`title` 说明原因（「请先完成当前会话的运行和排队任务」等）。Main 的校验仍是最终依据。
- `renderer.js` 的状态重绘条件（`:1313-1318`）补上 `writeModeBusy` 与队列长度的变化，按钮可用性随之刷新。

### D.2 移除旧轮（`thread.update`）

现有 `thread.update` 只增不删（会话内请求从不减少）。在遍历后删除不在本次列表中的 view：`dispose()` 并移除节点，再交给导航条 `navigation.update(list)`。

`reloadHistory` 合并时会保留「时间线有、读回的历史没有」的条目（为读取期间经事件新增的请求），读取早于移除时旧的一轮会被带回。`timelineFor` 为每个时间线建 `removed` 集合，重新回答后记入被移除的请求，合并时跳过这些行。

### D.3 动作（`renderer.js` actions，`:498` 附近）

```js
regenerate: {
	view: () => regenerateView(),
	run: (id) => action(async () => {
		const selected = session;
		const result = await ui.regenerateTurn(selected, id);
		if (!result) return;                       // 弹窗取消
		const timeline = timelines.get(selected);
		timeline.removed.add(result.removed);
		timeline.requests.delete(result.removed);
		// 事件可能先于返回值建好占位记录：原话与附件以返回值为准，运行进度以事件为准（同 retry）
		if (result.record) timeline.requests.set(result.record.requestId, { ...result.record, ...current, input, attachments, steps });
		if (result.draft) restoreDraft(...)         // 输入框已有文字接在原问题之后；按 restored 提示附件是否放回
		if (result.undone || result.unresolved) toast(`已撤销 ${undone} 个文件…`);
		forgetMissingPaths(selected)（有撤销时）
		if (session === selected) renderRequests(true);
	})(),
}
```

之后的 `queued`/`started`/`text_delta` 事件按现有流程更新新请求。

---

## E. 快捷键（R7–R9）

### E.1 平台

preload 增加 `platform: process.platform`（常量，不是 IPC；沙箱 preload 可读 `process.platform`）。渲染层 `const mac = ui.platform === "darwin"`。测试以 `runInNewContext` 加载真实 preload 的两处（`testing/desktop-harness.mjs`、`testing/workspace-panel.test.mjs`）需在上下文中提供 `process: { platform }`，否则加载即抛 `ReferenceError`。

### E.2 组件 `ui/shortcuts.js`（新，IIFE，挂 `window.flowerShortcuts`）

```js
/** 快捷键表：动作、按键与说明，帮助对话框与设置栏目共用。 */
const table = [
	{ action: "new", key: "n", label: "新建会话" },
	{ action: "sidebar", key: "b", label: "折叠或展开侧栏" },
	{ action: "panel", key: "j", label: "打开或关闭右栏" },
	{ action: "search", key: "k", label: "搜索会话" },
	{ action: "settings", key: ",", label: "打开设置" },
	{ action: "help", key: "/", label: "查看快捷键" },
];
function match(event, mac) { … }   // 命中的动作或 undefined
function keys(action, mac) { … }    // { keys: ["Ctrl" | "⌘", "N"], aria: "Control+N" | "Meta+N" }
function render(container, mac) { … } // <dl class="shortcut-list">：说明 / <kbd> 按键
```

`match` 规则：

- 不响应：`isComposing`、`keyCode === 229`、`repeat`、`defaultPrevented`、`altKey`、`shiftKey`。
- 修饰键：macOS 要求 `metaKey && !ctrlKey`；其他平台要求 `ctrlKey && !metaKey`。macOS 上 Ctrl 组合因此不再被截获（R7，含现有 Ctrl+K）。
- 按键：`event.key.toLowerCase()` 与表中 `key` 相等（沿用现有 Ctrl+K 用 `event.key` 的写法）。

纯函数，测试用 `runInNewContext` 加载（同 `testing/navigator.test.mjs`）。`index.html` 在 `renderer.js` 之前以 `defer` 加载。

### E.3 绑定（`renderer.js`，替换 `:1053-1058`）

```js
document.addEventListener("keydown", (event) => {
	const shortcut = window.flowerShortcuts.match(event, mac);
	if (!shortcut || document.querySelector("dialog[open]")) return;
	… 按动作执行，执行了才 preventDefault()
});
```

| 动作 | 执行 | 不执行的情况 |
|---|---|---|
| new | `by("new-session").click()`（沿用 `:2420` 的处理，管理页打开时 `goToConversation` 会先回到会话） | 按钮禁用（未就绪）或位于 `[inert]` 中 |
| sidebar | `by("sidebar-toggle").click()` | 侧栏 `inert`（窄窗右栏抽屉打开） |
| panel | 右栏已打开：`by("workspace-panel-close").click()`；未打开：`by("workspace-panel-toggle").click()` | 未打开且开关不可见（首页、管理页使会话区隐藏） |
| search | `showSearch(true)` | 侧栏 `inert` |
| settings | `by("theme-open").click()` | 侧栏 `inert` 或按钮禁用 |
| help | `shortcutDialog.showModal()` | — |

- 右栏开关在 `.conversation` 内，抽屉或放大时会话区 `inert`（`ui/workspace-panel.js:632-639`），所以「关闭」走右栏自己的关闭按钮。
- 输入框获得焦点时同样生效。Ctrl+N/B/J/,// 在 Windows 文本框中没有默认编辑行为（Ctrl+B 加粗只对富文本可编辑区生效，本应用没有 `contenteditable`）。macOS 的 Cmd 组合在这些键上也没有默认行为，菜单角色只占用 Cmd+H/Q/M 与编辑类按键（调研 B1b）。
- `aria-keyshortcuts`：启动时按平台写到 `#new-session`、`#sidebar-toggle`、`#workspace-panel-toggle`、`#theme-open`、搜索按钮与搜索框（替换现在写死的 `"Control+K Meta+K"`，`index.html:135`、`:139`）。

### E.4 帮助对话框与设置栏目

- `index.html` 新增 `<dialog id="shortcut-dialog" class="tier3-dialog flower-settings" aria-labelledby="shortcut-title">`：标题「快捷键」、`flowerShortcuts.render` 输出的清单、「关闭」按钮。原生模态对话框按 Esc 关闭；关闭后焦点回到打开前的元素。
- 设置导航新增「快捷键」项（`data-setting="shortcuts"`，`aria-controls="shortcut-settings"`），对应 `management-pane`，标题后放同一份清单。`ui/management.js` 的 `panes` 加 `shortcuts`。两处都在启动时按平台渲染一次。

---

## F. 测试与验收设计

| 层 | 用例 |
|---|---|
| 运行时 `test/context-window.test.ts` 新 `describe("移除最后一轮")` | 两轮后移除第二轮：请求与消息回到第一轮结束时的状态，`lastSequence` 不变、无事件；再提交同一问题，模型请求不含旧回答；不是最后一轮、非成功、运行中/排队、`createExecution` 宿主均拒绝；答完后手动压缩再移除，检查点被删除，下一轮请求不含旧摘要；`checkpointWithin` 对覆盖到截断点之内/之外的检查点分别保留/删除；本轮派出的已结束子代理置为已送达 |
| Desktop `testing/request-history.test.mjs` | 请求数减一时删去对应原话；一次减少多条或没有原话的追加时报错 |
| Desktop harness（新 `testing/regenerate-turn.test.mjs`） | 两轮（第二轮带附件、技能并写出产物）后：弹窗取消 → 不变；选保留 → 同一会话两轮、第二轮新 `requestId`、原文/附件/技能一致、产物仍在、模型上下文不含旧回答；选撤销 → 产物移走后重答；更早轮次、运行中、有排队时拒绝；重启后历史只有新回答；技能停用后在移除前拒绝、历史不变 |
| Desktop `testing/shortcuts.test.mjs` | `match`：Windows Ctrl 命中、macOS 只认 Cmd（Ctrl+K 不命中）、组字/229/重复/Alt/Shift 不命中、大写键值命中；`render` 按平台输出 Ctrl / ⌘ |
| Windows 实机（新 `testing/verify-regenerate-shortcuts-windows.mjs`） | 按钮只在最后一轮成功回答出现；重答后旧回答消失、侧栏不新增会话；写文件时的弹窗三种选择（主进程替身预设答案）；Ctrl+N/B/J/,/、/K 在输入框中生效；合成的 `isComposing` 按键不触发；焦点在终端时 Ctrl+B、Ctrl+K 不改变侧栏与搜索；帮助对话框 Esc 关闭；设置「快捷键」栏目显示清单 |
| 回归 | `verify-sidebar-windows.mjs`（Control+k）、`verify-ux-tier3-windows.mjs`（修订菜单）、`verify-edit-command-windows.mjs`（撤销账本）、`verify-markdown-windows.mjs` |

---

## G. 风险与回退

- **移除后重发失败**：旧回答已移除；原话与附件回到草稿，用户可直接再发（R2）。技能失效、模型未配置、图片不支持在移除前检查，只剩工作进程异常一类。
- **丢弃检查点**：答完后手动压缩过的长会话，重答后下一轮可能先做一次自动压缩，多一次摘要请求；关闭自动压缩时可能提示上下文已满，需手动压缩。
- **macOS 未实机验证**：快捷键的 macOS 分支只有单元测试覆盖。
- 回退：各层改动互相独立。撤销 Main IPC 与渲染层按钮即可停用重新回答，运行时新方法无人调用时无副作用；快捷键回退为原 `renderer.js:1053-1058` 处理。
