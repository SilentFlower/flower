---
applies_to: [apps/desktop/workbench/ui/kernel/parts.js, apps/desktop/workbench/ui/kernel/slots.js, apps/desktop/workbench/ui/kernel/messages.js]
---
# 插件的零件替换：输入区、发送键与回复正文

## Scenario: 插件用自己的实现替换单个零件，外层、功能与其余零件仍由 Flower 提供

### 1. Scope / Trigger

- 触发：改动以下任一处。
  - 公共部分与登记：`ui/kernel/parts.js`；`ui/kernel/slots.js` 的 `replace` 与 `restore()`；`ui/kernel/messages.js` 的 `body`/`replace`。
  - 内置视图：`ui/markdown.js` 的 `suspend`/`resume`；`ui/agent.js` 的 `bodyView`、`completionPicker` 的 `flower-caret`。
  - 输入框接线：`renderer.js` 切会话恢复草稿处的 `flowerComposer.rebind()`；`#prompt`/`#send` 的结构与状态写法。
- 为什么要 code-spec：
  - 替换输入区后，`#prompt` 仍是发送、草稿、召回、补全的唯一来源，桥接漏一处就会发错内容或写错会话。
  - 替换正文后，内置 Markdown 的异步重画不能再碰正文元素。
- 设计见任务 `12-23-desktop-ui-open-2` 的 `design.md` 3.1。

### 2. Signatures

```js
ctx.composer.replace({ part: "input" | "send", mount(el, api) → { update?(state), focus?(), dispose?() } | void }) → 注销函数
// send：state = { state: "send"|"queue"|"stop", label, disabled }，api 为空对象
// input：state = { text, caret, placeholder, disabled, maxLength }；api = { text() → string | false, sync(text, caret) → boolean, key(event) → boolean }
ctx.messages.replace({ part: "body", mount(el, api) → { update?(state), dispose?() } | void }) → 注销函数
// state = { text, done, status, segment, sessionId, turnId }；api = { openLink(url) }
// 内核：flowerParts.{ check(mount, label), slot(host, name, makeApi(token), { replaced(on) }) }
//       flowerComposer.rebind()；flowerMessages.body(root, markdown, { reply, segment, openLink })
// 标记：外层 data-part-replaced=<零件名>（公开属性，plugin-kit lint 认得）；内容容器 .part-replacement（display: contents）
```

### 3. Contracts

- 外层保留：
  - 外层元素、ID、事件、状态属性与在编排里的位置都不动；插件内容挂进外层里的容器，内置内容由样式隐藏（元素仍在）。
  - 后登记的生效。某一层在某处挂载或 `update` 抛错后在该处作废（逐段正文各自记），露出下一层或内置。
  - `update` 逐项比较状态（值都是文字、数字或真假，不序列化整段正文），相同不调。
  - 输入框零件新登记的 `mount` 失败时撤掉这一层，再抛错（插件加载失败）。
- 发送键：状态取 `#send` 的 `data-state`、`title`、`disabled`，MutationObserver 观察，同一轮的多处变化合并成一次（微任务）。插件内容在按钮里，不能放可交互元素。
- 输入区：
  - `#prompt` 视觉隐藏但可聚焦，`tabindex=-1` 退出 Tab 顺序（否则 Shift+Tab 被转回插件出不去），收到 focus 转给插件的 `focus()` 或容器里第一个可聚焦元素。
  - 第一次登记替换时才挂观察：
    - 在 `#prompt` 实例上拦截 `value` 写入（委托原型存取器），渲染层不发 `input` 的写入（恢复草稿、发送后清空）也算；
    - 监听 `input`；
    - 不装插件时什么都不挂。
  - `api.sync` 写入期间同值的写入不回送；文字变了发 `input`，只移光标发 `flower-caret`。写完按插件写入的文字与光标 `note()` 成去重基准，否则 Flower 随后改回原内容（发送后清空、选中补全项删去查询）会被当成没变而漏通知，插件编辑器留着旧字、再经 `keyup` 写回草稿。
  - 状态带 `maxLength`（`#prompt` 的上限）：程序写入不受 maxlength 约束，插件编辑器要自己限制，长粘贴才会按它转成附件。
  - `api.key` 在 `#prompt` 上派发可取消的 keydown、返回 `defaultPrevented`；组字中（`isComposing`、`keyCode 229`）不派发。插件元素的 `compositionstart/end` 重发到 `#prompt`；焦点离开整个容器（`relatedTarget` 不在容器里、也不是 `#prompt`）时发 `blur`。
  - 切会话恢复草稿后，`renderer.js` 调 `rebind()`：重新挂载，旧 api 的 token 失效，迟到的 `text`/`sync`/`key` 返回 `false`，不读不写。
  - 输入框编排的 `restore()` 按内置清单重建 `.composer-field` 后，把当前替换容器放回末尾（编辑器不离开页面、不重新挂载）。
- 回复正文：
  - 只在 `message()` 开启扩展（主会话）时，每段正文（首段与每条插话后的一段）各有一个 `body` 控制器，接口同 Markdown 视图。
  - 控制器先按登记版本套用替换，再交内置视图；流式逐帧只比一次版本。
  - 要替换时先 `markdown.suspend()`：清空已画内容，之后的 `update`、路径核对的 `refresh`、`flush`、`redraw` 都不碰根节点，只记最新原文。然后挂容器，显隐由控制器按原文写。全部撤下后 `resume()` 按最新原文补画。
  - 视图与插话段销毁时调插件 `dispose`。替换后 `addBlock` 与路径链接不再自动生效（手册写明）。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| `part` 不在可选范围、缺 `mount`、`mount` 是 `async` | 登记抛错，按插件加载失败回滚 |
| 输入框零件新登记的 `mount` 抛错或返回 Promise | 撤掉这一层、露出前一层，按插件加载失败处理 |
| 正文某段 `mount` 或 `update` 抛错；输入框零件 `update` 抛错 | 告警，这一处换下一层或内置，其他段照常 |
| 切会话后旧输入区接口的 `text`、`sync`、`key` | 返回 `false`，不读不写 |
| 插件停用、升级、卸载 | 调插件 `dispose`，外层去掉标记，内置零件恢复（正文按最新原文补画） |

### 5. Tests

- 单测：
  - `ui-plugins.test.mjs` 的「零件替换」：发送键状态合并；输入区写入不回送、写入后 Flower 清空仍通知；回车与召回经 `key`；组字与失焦桥接；只移光标；Flower 写入通知；焦点转交；`rebind` 后旧接口作废；与输入框编排共存；出错回退与注销复原。
  - `ui-plugins.test.mjs` 的「正文替换」：逐段挂载；流式只 `update`；路径核对迟到不碰；某段出错只回退这一段；与消息编排共存；注销补画。
  - `composer.test.mjs`：`flower-caret` 让补全列表按新光标重查。
- Windows：`verify-plugin-parts-windows.mjs`，用示例插件的「自己的输入区与发送键」「纯文字回复」。覆盖：
  - 输入：中文输入法、回车发送与排队、↑ 召回、「@」「/」补全、粘贴附件、切会话草稿；
  - 正文：流式与插话正文；
  - 停用复原；
  - 浅色、深色截图。
