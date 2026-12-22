## 技术方案设计：长对话性能

### 0. 测量与实验依据（Windows 私有桌面，75Hz，候选 3f-1）

3g 测量（`apps/desktop/testing/verify-long-session-windows.mjs`，200 轮）：切到长会话 435ms、逐出后再打开 430ms、重启后首次打开 585ms；第 200 轮流式输出 9.9 帧/秒；每轮从发送到完成 175 → 542 → 1069ms；从底部滚到顶部 74.8 帧/秒。

性能追踪：流式输出期间每次排版只有 13～54 个脏对象，却要 35～50ms，页面共约 2.6 万个排版对象；耗时随总对象数走，与改了多少无关。CPU 剖析里 `thread.update` 自身耗时最大（它在改 DOM 前后读 `scrollTop`/`scrollHeight`，把累积的样式与排版同步算完）。

在现有 200 轮会话上注入样式对照（页面 CSP 为 `style-src 'self'`，内联 `<style>` 不生效，实验用可构造样式表并读计算样式核对）：

| 组合 | 切到长会话 | 往上滚跳动 | 流式输出 | 单次排版 |
| --- | --- | --- | --- | --- |
| 现状 | 约 590ms | 无 | 9.6 帧/秒 | 35.6ms / 2.6 万对象 |
| 轮次 `content-visibility: auto` | 约 250ms | 197 次，最大 339px | 18.8 帧/秒 | 21.1ms |
| 上一行 + 打开滚动锚定 + 悬停/聚焦/定位时切回 `visible` | 约 250ms | 无 | 18～36 帧/秒（多次测量波动大） | 14～16ms / 约 2 千对象 |
| 时间线 grid 改 flex 或 block、滚动区域加 `contain`、代码块与表格不作滚动容器、关掉会话区容器查询 | 无明显改善 | — | 无明显改善 | — |

开启屏幕外跳过之后，剖析里剩下的大头是每个分片都对 200 条视图逐个 `update`：它们不管记录变没变都会改写属性与 `hidden`，随后在 `thread.update` 里同步算样式与排版。此外，回复选区工具条在每次滚动事件后都要读一次选区（流式贴底时每帧都在滚），也占了几十毫秒。

### 1. 现有约束与真实锚点

- `ui/agent.js` `thread(root, scroll, actions, bottom, navigator)`：
  - `update(records, forceFollow)` 先读滚动量，然后对全部记录调用 `view.update(record, last)`，再恢复 `pending` 像素位置；跟随时 `scroll.scrollTop = scroll.scrollHeight`。
  - `reset(previous, next)` 记 `{offset: scrollTop, atBottom: stick}`，销毁全部视图后清空。
  - 主会话、群聊（`group-chat.js`，自定义 `actions.view`）、侧边追问（`side-chat.js`）共用这个组件。
- `message(id, actions).update(next, last)` 依赖的不只是记录本身，还有外部状态：`actions.regenerate.view()`、`actions.compact.view()`、`actions.author()`、子代理行、伙伴名单、`markReviewed` 表。所以不能简单地按「记录没变」跳过。
- `scrollToTurn(scroll, node)` 按当前排版算出目标后平滑滚动，导航条跳转与搜索跳转（`reveal`）都用它。`navigatorView.sync` 每帧读全部轮次的位置。`selectionActions` 的滚动事件触发 rAF `sync`，进而调 `current()`。
- `renderer.js`：
  - `receive` 收到 `text_delta` 后经 `streamFrame` 合并到下一帧再 `renderRequests()`，其余事件立即全量 `renderRequests()`。
  - `receiveReasoning`、`receiveToolOutput` 每条消息都立即全量重绘。
  - 记录对象被原地修改。
- 样式：`.thread-scroll { overflow-anchor: none }`（`style.css`，初版即有，没有记录原因；群聊的 `#group-scroll` 也用这个类），`#timeline` 为 `display: grid`。
- 规范：前端检查清单中「首屏贴底后回复变高」一条，说明贴底与当前轮次依赖滚动位置。

### 2. 方案对比

| 维度 | A：只改样式 | B：A + 流式只更新动过的轮次 + 选区工具条按需计算（推荐） | C：虚拟列表或切换时保留旧会话节点 |
| --- | --- | --- | --- |
| 核心思路 | 轮次屏幕外跳过渲染并打开滚动锚定；阅读位置与跳转改为按轮次计算 | 在 A 的基础上，合并到同一帧的流式更新只交给动过的轮次；回复选区工具条只在有选区时随滚动计算 | 只渲染可见轮次，或把旧会话的节点留在内存 |
| 改动范围 | `style.css`、`ui/agent.js`（`thread` 的位置恢复、`scrollToTurn`） | A + `renderer.js`（流式合并处收集动过的请求）+ `ui/agent.js`（`update` 的可选参数、`selectionActions`） | 搜索跳转、导航条、分享多选、选区引用、验收脚本都依赖全部轮次在页面里，需要大改 |
| 收益 | 切换达标，流式约 2～3 倍 | 流式剩下的大头也一并去掉 | 最大，但范围远超本任务 |
| 结论 | 流式未达 50 帧/秒，不够 | ✅ | ❌ 大改；B 达不到目标时再考虑 |

### 3. 精确契约

**样式（`style.css`，主时间线）**

- `#timeline > .task { content-visibility: auto; contain-intrinsic-size: auto 480px; }`
  - 480px 约等于 200 轮合成会话的平均轮高。
  - `auto` 关键字会让渲染过的轮次记住实际高度，所以估计值只影响还没渲染过的轮次。
- `#timeline > .task:is(:hover, :focus-within, [data-located], :last-child, :has(.tier3-select-message input:checked)) { content-visibility: visible; }`
  - `content-visibility: auto` 自带绘制限制和独立的层叠上下文：用量浮卡（`z-index: 20`、带阴影）会被裁掉或被下一轮盖住，焦点框（`outline-offset: 2px`）、定位描边（6px）与分享多选的外扩阴影（5px）也会被裁。
  - 悬停、聚焦、定位时这一轮本来就在屏幕上，切回 `visible` 只影响这一轮的绘制，不改变排版：`.task` 已是 grid，浮卡的定位参照是 `.turn-usage`，与轮次本身的限制无关。
  - 最后一轮始终不跳过：隐藏的浮卡原本也算进滚动高度，贴底时最后一轮的浮卡能完整显示；加了绘制限制它就不再撑开滚动高度，悬停时会被视口底边截掉（写前红队 P1）。最后一轮通常就在屏幕上，几乎没有额外开销。
  - 分享多选时，勾选了消息的轮次不跳过（写前红队 P2）。
- 去掉 `.thread-scroll` 的 `overflow-anchor: none`，用浏览器默认的滚动锚定。没有锚定时，屏幕外轮次渲染出实际高度会让可视内容跳动（实验 197 次）。群聊滚动区共用这个类，也随之打开锚定。
- 锚点一般是视口里最上面可见的节点（滚动区里没有可编辑元素），在视口里展开或收起步骤不会带动视口。
- 锚定调整产生的滚动事件不影响 `stick`：上方内容变化时锚定让可视内容不动，到底部的距离不变，已贴底的仍按「距底 < 4px」判为贴底。

**`ui/agent.js`**

- 新增模块内函数 `showTurns(nodes)`：
  - 先看第一个轮次的计算样式。不是 `content-visibility: auto`（群聊、侧边追问）时什么也不做（写前红队 [BLOAT]）。
  - 否则给这些轮次加行内 `content-visibility: visible`（经 CSSOM，不受 CSP 限制），读到实际高度后，返回 `release()`。
  - `release()` 在两帧之后去掉行内样式：中间要经过一次尺寸记录时机，轮次才能记住实际高度，去掉后不再变高。
- 阅读位置记作 `{requestId, offset, top, atBottom}`：最上面那一轮、从这一轮开头到视口顶部的距离、像素位置（找不到这一轮时回退用），以及是否贴底。
  - 滚动停下（`scrollend`）且没有贴底时记一次（二分查找，读约 8 次位置，此时排版是干净的）。
  - `thread.reset(previous)`：滚动区还看得见时现算；已经看不见时（选中群聊时 CSS 先把会话区设成 `display: none`，之后才 `reset`，写前红队 P1）用最近一次记下的值。
- `thread.update` 首次渲染（有 `pending`，或是重置后的第一次）：
  - 停在中段：先对目标轮次调用 `showTurns`，按「目标轮次的顶部 + offset」设置滚动位置。目标轮次已被移除（例如重新回答）时，退回到旧的像素位置。
  - 贴底：从最后一轮往前依次调用 `showTurns`，直到累计实际高度盖满视口，再滚到底。这样屏幕上这几轮的实际高度在设滚动位置之前就已经确定。
  - 之后的流式跟随：最后一轮已经在屏幕上，照旧做法。
- `thread.update(records, forceFollow, touched)`：
  - `touched` 是可选的 `Set<requestId>`。给了它时，只对其中的轮次、新建的轮次、本次最后一轮和上次最后一轮调用 `view.update`，其余视图只核对顺序。
  - 不给时照旧全量更新。群聊和侧边追问不传这个参数。
- `scrollToTurn(scroll, node)`：先对「视口里最上面那一轮」到目标轮次之间的全部轮次调用 `showTurns`，再算目标位置并平滑滚动。滚动结束（`scrollend`，或 1.5 秒后兜底）时 `release()`。
  - 原因：往下跳时，途中经过的轮次会从估计高度变成实际高度，把目标往下推，平滑滚动的终点按的是起点时算好的位置。
  - 预先渲染 150 轮约是一次全量排版（约 30～60ms），只在跳转时发生。
- 「回到底部」按钮同样先预渲染从当前位置到最后一轮，再平滑滚到底（写前红队 P1：否则终点停在实际底部之前，`stick` 一直为 false）。
- 导航条跳转与搜索跳转（`reveal`）一样，开始时停止贴底跟随（`stick = false`）：流式贴底期间点刻度，在第一次向上的滚动事件到达之前，下一个分片的跟随会把位置写回底部，打断跳转（写前红队 P1，现状也有）。`navigatorView` 多收一个回调 `onJump`。
- `selectionActions`：`sync` 记下当前是否有落在回复里的选区；滚动事件只在有这种选区时才安排 `sync`，`selectionchange` 照旧每次都安排。选区滚出视口后工具条隐藏，滚回来时仍会重新显示。

**`renderer.js`**

- `streamFrame` 合并期间把动过的 `requestId` 收进模块内 `streamTouched`。回调里调用 `renderRequests(false, streamTouched)` 后清空。
- `receiveReasoning`、`receiveToolOutput` 改走同一个按帧合并的入口，不再每条消息都全量重绘：它们只改自己那条记录，`delete record.retry` 也只影响那一条。
- 任何全量 `renderRequests()` 开头都取消待执行的帧并清空 `streamTouched`，跟现在取消 `streamFrame` 的做法一样。
- `update(next)` 的全量重绘条件补上当前会话伙伴与伙伴名单展示字段（ID、名字、头像）的变化（写前红队 P1）：历史轮次的署名与伙伴往来卡片读的是这些资料，现状只在下一次任意全量重绘时才更新，空闲会话改名后一直不变；改成部分更新后流式期间更明显。
- `renderRequests(follow, touched)` 只把 `touched` 传给 `thread.update`，其余同步（会话操作、压缩、发送键、待显示跳转）照旧执行。

**其他**

- 不新增持久化状态，没有迁移；不改对外接口。插件可见的标记与视图替换不变：行内样式只在恢复位置和跳转期间短暂存在。

### 4. 并发、时序与失败路径

- 流式只更新部分轮次是否安全：外部状态的变化都经由全量 `renderRequests()`（Main 推状态 → `update()`；终态、工具、用量等非 `text_delta` 事件），它会取消待执行的部分更新并全量重画，所以部分更新只会落在两次全量更新之间、且只动了文本、推理或命令输出的轮次上。正在等回答的那一轮由 `pendingQuestion` 映射成新对象，等回答期间没有 `text_delta`。
- 合并帧还没执行就切换会话：`update()` 里的 `renderRequests()` 会取消它；`streamTouched` 里属于旧会话的 ID 在新会话里找不到视图，不影响。
- `showTurns` 的 `release` 没执行（会话在两帧内被重置）：`reset` 会销毁全部视图，行内样式随节点一起消失。跳转途中用户又滚动或再次跳转：旧的 `release` 照常执行，新一次跳转重新加样式，最多重复 `removeProperty`，没有副作用。
- `scrollend` 不触发（目标就是当前位置）：靠 1.5 秒兜底执行 `release`。
- 估计高度不准：只影响尚未渲染过的轮次的滚动条长度与导航条刻度位置，打开锚定后可视内容不跳；渲染过一次的轮次记住实际高度。
- 失败回退：样式不生效（如旧内核）时行为与现在相同；`requestId` 找不到时退回像素恢复。
- 会话区藏起期间（群聊、管理页盖住）切换：用最近一次 `scrollend` 记下的位置；从没滚动过的会话按贴底处理（`stick` 初值即为贴底）。

### 5. 验证计划

**单测（linkedom，`testing/thread-render.test.mjs` 新增）**

- 用计数的自定义视图（`actions.view`）验证：给 `touched` 时只更新动过的、新建的、最后一轮和上次最后一轮；不给时全量更新；顺序变化照样重排。
- `reset` 记下的是最上面那一轮的 `requestId` 与偏移（给节点打桩 `getBoundingClientRect`），切回时按轮次恢复；目标被移除时退回像素位置。
- `selectionActions`：没有选区时，滚动事件不读选区。
- 会话区藏起后 `reset` 用最近一次 `scrollend` 记下的位置；导航跳转回调会停止跟随。
- `renderer` 侧：守卫流式合并入口会把 `requestId` 交给 `renderRequests`（源码断言 + 现有 `composer`/`thinking-steps` 单测回归）。

**Windows**

- 测量脚本改进：流式阶段等待完成改用 `waitForFunction` 的定时轮询，不用定位器的 rAF 轮询，免得测量本身每帧强制排版；流式片数加到 120，减少波动。
- 加断言：
  - 切走前停在中段，切回同一轮同一偏移（±2px）；停在底部切回仍贴底（距底 < 4px）。
  - 导航条跳转与搜索跳转后，目标轮次顶部距视口顶部 12±16px。
  - 最后一轮是一行短回复时，贴底悬停用量，浮卡完整在视口内且位于最上层（`elementFromPoint` 取到浮卡）；中段某一轮悬停时，浮卡不被下一轮盖住。
  - 停在中段，切到群聊再切回，回到同一轮同一偏移。
  - 流式贴底期间点导航刻度，跳转不被打断；从中段点「回到底部」后，确实贴底且继续跟随。
- 同一脚本分别在 3f-1 和新候选包上各跑一遍，对照验收标准。
- 回归套件：ui-pass、ui-screens（截图对照）、ux-tier2（浮动开关与底部渐隐、正文搜索与跳转、侧边追问）、sidebar-home、group-chat、ux-tier1。

**红队**：写前红队（Codex）REVISE：4 项 P1、2 项 P2 全部采纳，已改进上文（伙伴资料变化补全量重绘、藏起后用 `scrollend` 记下的位置、回到底部预渲染与跳转停止跟随、最后一轮与勾选轮次不跳过、只在 `auto` 时预渲染）。写后 `ftl red-team --mode diff`（触及共用时间线组件的位置与渲染时序）。

### 6. 实现记录与验收（候选 ls-5）

与上文的差异：

- 写后红队第 1 轮：3 项 P1、2 项 P2，全部采纳。
  - 点「回到底部」即恢复跟随。
  - `scrollToTurn` 只在终点高于底部时才停止跟随；导航跳转与搜索跳转共用这个逻辑。
  - 会话区没有排版时，不消耗待恢复的位置，`follow` 另加 `settle && stick`。
  - 单测改为按请求 ID 核对重排。
  - 测量脚本的计时起点挪到点发送之前，流式那一轮写明是第 198 轮。
- 写后红队第 2 轮：1 项 P1，已采纳。会话区看不见时 `reveal` 返回 false，跳转留到重新显示后。达到两轮上限，之后不再跑红队。
- 屏幕外跳过渲染加上部分更新之后，流式输出只到 30～38 帧/秒，还没达标。用户选择继续排查：
  - Chromium 失效追踪显示，剩下的开销来自每次重绘都写入值没变的 `hidden`、`dataset`、`textContent` 与图标 `href`。`hidden` 和若干 `data-*` 出现在 `:has()` 的参数里，写入相同的值也会让 `body`、`#workbench` 与各轮的 `:has()` 主体重算样式。在页面里全局拦掉这类写入后能到 52～70 帧/秒。
  - 于是把消息视图 `update`、`renderRequests` 开头的显隐、`syncBottom`、`syncCompact`、`paintSend`、会话操作同步、插话分段、用量、思考预览、计划卡片与本轮文件变更这几处改为值没变不写（显隐用 `toggleAttribute`）。
  - 这一批改动在两轮红队之后，靠单测与 Windows 回归验证。
- 排除过、无效的方向：时间线 grid 改 flex 或 block、滚动区加 `contain`、代码块与表格不作滚动容器、关掉会话区容器查询、导航条 `tabIndex` 去重。

验收（Windows 私有桌面，75Hz，200 轮）：

- 切换：在同一次运行里交替启动 3f-1 与 ls-5，各 4 次。
  - 切到长会话（时间线在内存）：3f-1 中位数 492～512ms，ls-5 为 256～294ms。
  - 逐出后再打开：3f-1 为 455～472ms，ls-5 为 244～268ms。
  - 不同时段的单次测量波动很大（同一个包可以差到 2 倍），所以只认交替对比。
- 重启后首次打开：3f-1 为 638ms，ls-5 为 392ms。
- 流式输出（第 198 轮，120 片）：3f-1 为 9 帧/秒，ls-5 为 60.4 帧/秒，超过 50ms 的帧占 0.9%。
- 从底部滚到顶部：75 帧/秒，0 次跳动。
- 流式时跳转落在 12px，输出结束后不动；回到底部后继续跟随；切去群聊再回来回到同一轮同一偏移；贴底切回仍贴底。
- 用量浮卡：贴底时最后一轮的浮卡底边多出 4px，由出现动效下移造成，3f-1 也一样，测量脚本容差为 5px；中段浮卡在最上层。
- 每轮从点发送到完成：3f-1 为 150 → 1760ms，ls-5 为 129 → 515ms，仍是 4 倍。
  - 第 201 轮剖析：从点发送到模型收到请求已占 226～272ms，在 Main 与工作进程里组装约 500 条消息的上下文、估算、序列化、转发，本任务不改这部分。
  - 界面侧剩下的是一轮里六七次全量重绘，每次约 20ms 脚本加 20ms 排版。
- 回归：ui-pass、ui-screens（截图与 3f-1 相比，首页因随机建议差 0.61%，其余 ≤0.01%）、sidebar-home、ux-tier2、group-chat、ux-tier1 全部通过。
- 全量单测 622 项：620 项通过，2 项跳过。
