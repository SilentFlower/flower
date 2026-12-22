# 长会话的时间线渲染

## Scenario: 长会话切换、流式输出与阅读位置

### 1. Scope / Trigger

- 触发：改动 `style.css` 里 `#timeline > .task` 的 `content-visibility` 规则与例外、`.thread-scroll` 的滚动锚定；`ui/agent.js` 的 `thread`（`update`、`reset`、`reveal`、回到底部）、`scrollToTurn`、`showTurns`、`navigatorView` 的跳转、`selectionActions` 与消息视图 `update`；`renderer.js` 的 `renderRequests`、`renderSoon`；或在每次重绘都会执行的代码里新增 DOM 写入。
- 为什么要 code-spec：这几处约束从代码一眼看不出来，违背时功能照常，只有在长会话里才会变慢或跳动。现有守卫是 `testing/thread-render.test.mjs` 与 Windows 测量 `testing/verify-long-session-windows.mjs`。决定与测量数据见 `.trellis/tasks/archive/2026-12/12-22-desktop-long-session/design.md`。

### 2. Signatures

```js
thread.update(records, forceFollow = false, touched); // touched: Set<requestId>，缺省时全部更新
thread.reset(previous, next); // 按 { requestId, offset, top, atBottom } 记离开时的位置
thread.reveal(requestId, query); // 会话区看不见时返回 false，留到重新显示后
scrollToTurn(scroll, node, stop); // stop：终点在底部以上时停止跟随
showTurns(nodes); // 暂时按实际内容排版，返回两帧后恢复跳过的 release
renderSoon(requestId); // renderer.js：流式更新合并到下一帧
```

### 3. Contracts

- 屏幕外跳过：主时间线的轮次是 `content-visibility: auto; contain-intrinsic-size: auto 480px`，渲染过的记住实际高度。
  - 例外：悬停、聚焦、定位高亮、勾选分享的轮次，以及最后一轮，照常渲染。跳过渲染自带绘制裁切与层叠上下文，用量浮卡、焦点框、描边和阴影会被裁掉或被下一轮盖住。最后一轮隐藏的用量浮卡要算进滚动高度，贴底时才显示得全。
  - 群聊与侧边追问的时间线不跳过；`showTurns` 只处理计算样式为 `auto` 的轮次。
- 滚动锚定必须打开（不能再设 `overflow-anchor: none`）：屏幕外的轮次变回实际高度时，靠锚定保持可视内容不跳。
- 读位置、算滚动终点之前，要先用 `showTurns` 把相关轮次排好，否则拿到的是估计高度：
  - 阅读位置恢复：先排好目标那一轮；
  - 贴底：从最后一轮往前，排到盖满视口为止；
  - 跳转与「回到底部」：排好从视口顶部到目标之间的所有轮次。
- 阅读位置按「最上面那一轮 + 轮内偏移」记，不按像素：
  - 滚动停下（`scrollend`）时记一次；
  - 会话区被藏起时（选中群聊时会先藏起再切换），用最近一次记下的位置；
  - 那一轮已被移除时，按像素位置回退。
- 会话区没有排版时（管理页或群聊盖住，`getClientRects()` 为空）：不恢复位置，也不跳转；待恢复的位置和跳转都留到重新显示后的那次重绘。
- 跟随：
  - 点「回到底部」时立即恢复跟随；
  - 导航跳转与搜索跳转只在终点高于底部时才停止跟随，否则位置不变、没有滚动事件，跟随就再也不会恢复。
- 部分更新：
  - 只有正文分片、推理预览和命令输出走 `renderSoon`。它们只改自己那一轮，合并到下一帧后，交给 `thread.update` 作为 `touched`。
  - 其余变化一律全量 `renderRequests()`，并取消待合并的那一帧，包括状态推送、工具、终态、用量，以及当前会话伙伴与伙伴名单展示字段的变化。
  - 新的外部状态如果会影响历史轮次的显示，必须走全量重绘。
- 每次重绘都会执行的代码里，写入前先比较，值没变就不写：
  - 显隐用 `toggleAttribute("hidden", 状态)`；
  - `dataset`、`title`、`textContent` 以及 `<use>` 的 `href`，先比较再写。
  - 原因：`hidden` 和若干 `data-*` 出现在 `:has()` 的参数里，即使写入相同的值，也会让 `body`、`#workbench` 等 `:has()` 主体重算样式。重设 `textContent` 会换掉文本节点，重设图标 `href` 会让图标重新生成。
  - 失效追踪实测：200 轮会话里，这一项把流式输出从约 40 帧/秒提到了 60 帧/秒以上。
- 回复选区工具条只在有落在回复里的选区时随滚动重算；流式贴底时每帧都在滚。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 停在中段，切到别的会话或群聊再切回 | 同一轮的同一偏移；那一轮已被移除时按像素位置 |
| 贴底离开再切回 | 屏幕上的最后几轮先排好，再滚到底 |
| 管理页盖住时切到内存里的会话、点搜索结果 | 关掉管理页后才恢复位置并跳转 |
| 流式贴底时点导航刻度 | 停止跟随并跳到目标；目标已在底部时不停止 |
| 流式时点「回到底部」 | 恢复跟随，平滑滚动途中回复变高也贴到新的底部 |

### 5. Good / Base / Bad Cases

- Good：新增一个每次更新都会写的显隐写成 `node.toggleAttribute("hidden", !shown)`。
- Base：只在创建时写一次的 `node.hidden = true` 照旧。
- Bad：在 `renderRequests` 路径里写 `el.hidden = cond` 或无条件写 `textContent`；用像素位置恢复阅读位置；在会话区藏起时消耗待恢复的位置。

### 6. Tests Required

- `testing/thread-render.test.mjs`：部分更新与重排、按轮次恢复（含藏起后、目标被移除）、贴底切回与 `showTurns` 释放、藏起时不消耗位置与跳转、回到底部恢复跟随、末轮跳转不停止跟随、选区工具条。
- Windows：用 `verify-long-session-windows.mjs <EXE> <证据目录> <Playwright> 200` 跑 200 轮，检查功能项并采集数字。环境波动大，切换耗时要和基线候选在同一次运行里交替对比，不能拿不同时段的单次数字比。
