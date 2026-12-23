# 插件的回复扩展与公共部件

## Scenario: 插件在主会话回复里加按钮、按语言渲染代码块，插件页面用公共部件

### 1. Scope / Trigger

- 触发：改动 `ui/kernel/messages.js`、`ui/markdown.js` 的代码块渲染与 `updateBlocks`、`ui/agent.js` 消息视图的操作条与正文、`renderer.js` 主会话时间线的 `extensions`、`ui/foundation.js` 的 `heading`/`group`/`row` 与 `renderer.js` 的 `components`。
- 为什么要 code-spec：回复正文每帧重新解析，插件内容要靠占位比较才能不被反复重画；同一个消息视图与解析器被群聊、侧边追问共用，只靠显式开关限定到主会话。设计见任务 `12-22-desktop-plugin-install` 的 `design.md` 3.7 与第 10 节。

### 2. Signatures

```js
ctx.messages.addAction({ id, title, icon?, order?, when?(reply) → boolean, onClick(reply, button) })
ctx.messages.addBlock({ lang, render(code, el, { done }) })
// reply = { sessionId, turnId, text, status }，status 与回复记录相同（running、succeeded、failed、cancelled、interrupted…）
ctx.components.heading(title, description?, ...actions) → Element
ctx.components.group(title, ...actions) → { node, rows }; ctx.components.row(name, hint?, ...controls) → Element
ctx.components.feedback() → { node, show(text, tone?: "error") }
// 内核：flowerMessages.actions.{ list(), version() }、blocks.{ find(lang), version() }、watch(fn)
// flowerMarkdown.view(root, openLink, paths, blocks?) → { update(source, done?), redraw(), flush() }
```

### 3. Contracts

- 只在主会话开启：`renderer.js` 给主会话时间线的 actions 带 `extensions: { session }`，消息视图据此读登记并给 `markdown.view` 传 `blocks`；群聊、侧边追问、导出与计划卡不传，同样的代码块仍是普通代码块。
- 回复按钮插在按钮组 `message-buttons`（不参与排版）里「取消任务」之前：组里第一个插件按钮靠右，其后的内置按钮不再各自靠右；`--layout-message-actions: bottom` 时随内置按钮排到末尾，非最后一轮的按钮同内置按钮悬停才显出。只有显示的按钮才在页面里。
- `when` 只在回复状态或按钮登记版本变化时判断（流式逐帧不判断），抛错按不显示并告警；没给 `when` 时回复结束（不是 queued、running、cancelling）后显示。`onClick` 拿到点击时的最新回复。
- 代码块：语言取围栏后的第一个词并转小写，登记了的输出 `data-part="message-block"` 占位，`data-block`（语言）、`data-source`（原文）、`data-state`（登记版本:是否完成）写在属性上，占位里先放普通代码块。`updateBlocks` 比较含占位的节点时先清空占位内容，同语言、同原文、同状态的已渲染块原样保留；整块要换时（如同一列表后面的项还在输出）先把相同的已渲染块挪进新节点，流式输出中不反复调 `render`，插件里的交互状态也留着。
- 新占位先换上插件的空容器（插件能量到实际宽度）再调 `render`；抛错换回普通代码块并告警。时间线对新轮次先更新再插入，这时回复还不在页面里：视图记下待画，时间线插入后、定滚动位置前调 `flush()` 补画，插件画出的高度算进贴底（不用微任务推迟，否则历史会话打开时贴不到底）。`done` 为整条回复已完成；原文不变时，只有上次解析出过代码块且状态变了（完成、登记变化）才重新解析。
- 登记变化推进版本，经 `watch` 通知开启扩展的消息视图重画（注销与补画同署名替换）；同一轮同步代码里的多次登记合并成一次通知，免得插件激活时每登记一项就把长会话全部回复重画一遍。同一语言后登记的生效，注销后变回普通代码块。
- 公共部件由 `foundation.js` 生成，与内置设置页同一结构（`management-heading`、`settings-group`、`settings-row`、`feedback`），文字一律当纯文本，名称与提示也可传元素；「插件」设置页的分组用同一个 `group`。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 回复按钮 id 不合规或重复、缺 `onClick`、`when` 不是函数；代码块语言不合规或缺 `render` | 该次登记抛错，按插件加载失败回滚 |
| `when` 抛错 | 告警，不显示该按钮 |
| `render` 抛错 | 告警，显示普通代码块 |
| 插件停用或升级 | 按钮撤下，代码块变回普通代码块 |

### 5. Tests

- 单测：`markdown.test.mjs`（占位、保留与重画条件、列表里的块、语言首词、出错与注销、未开启的回复）；`ui-plugins.test.mjs`（真实消息视图上的按钮位置与 `when`、侧边追问不开启、点击拿到的回复、停用撤下、登记出错回滚；公共部件结构）；`ui-tokens.test.mjs`（新部件标记由生成代码打上）。
- Windows：`verify-plugin-reply-windows.mjs`（示例插件的设置页、输出中与完成后的代码块、按钮位置与点击、末尾排布皮肤、停用与重新启用，浅色与深色截图）。
