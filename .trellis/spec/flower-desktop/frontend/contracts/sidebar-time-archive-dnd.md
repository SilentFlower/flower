# 侧栏会话时间、归档与免打扰

## Scenario: 侧栏会话时间、归档与免打扰

### 1. Scope / Trigger

- 触发：改动 `workbench.json` 会话条目的 `createdAt` / `activeAt` / `archived` / `muted`、`session-times.mjs`，Main 的 `addAcceptedSession`、`touchSession`、启动后台扫描、`manage-sidebar` 的 `archive` / `mute`、`state().sessions` 与 `interrupted`、`backgroundRows`、`noticeTerminal` / `noticeSubagent`；或渲染层 `ui/agent.js` 的 `arrangeSessions` 与 `sessionList` 日期标题、静音与归档标记，`renderer.js` 的 `matchingSessions`、`renderSessions`、排序菜单 `#sessions-sort` 与 `scheduleDayChange`。
- 移除工作区的确认与计数沿用「删除会话先确认」；中断横幅沿用「正文索引、会话搜索与中断恢复」。

### 2. Signatures

```js
// workbench.json sessions[] 新增，均可选
createdAt?: number // 毫秒，登记进侧栏的时刻
activeAt?: number  // 毫秒，本会话新请求被运行时接受或进入终态的最晚时刻
archived?: true
autoArchived?: true // 自动化运行成功后由 Main 自动归档；取消归档、新请求被接受、手动归档时删去
muted?: true
// state().sessions[] 新增
createdAt?, activeAt? // 缺失时省略
archived: boolean, muted: boolean
// preload 签名不变，新增两种操作
manageSidebar("session", id, "archive", boolean)
manageSidebar("session", id, "mute", boolean)
// session-times.mjs
requestSpan(snapshot)       // → { first?, last? }：最早请求开始、最晚请求结束（无结束取开始）
reconcileTimes(owner, span) // → boolean：原地回填与校正，有改动时为 true
// ui/agent.js → window.agentUI
arrangeSessions(items, "activity" | "created", now) // → [{ item, section: "置顶"|"今天"|"昨天"|"近 7 天"|"更早", at: number }]，at 为所按的时间（缺失为 0）
relativeTime(moment, now)                          // → { short: "now"|"6m"|"3h"|"1d"|"2mo"|"1y", spoken: "刚刚"|"6 分钟前"|… }
sessionList(...)(items, { …, sections })           // items 带 section 与 at；sections 为真时平铺视图插入 h3.session-section
// 渲染层偏好
localStorage["flower.desktop.sidebar.sort"] = "activity" | "created" // 缺省 activity
// testing/desktop-harness.mjs
desktop.focus(boolean); desktop.notices; desktop.flashes
```

### 3. Contracts

- 时间写入：
  - `addAcceptedSession` 写 `createdAt ??= Date.now()`、`activeAt = max(activeAt, createdAt)`。会话修订（分叉、编辑重发、回到此处）也走它，以新建时刻为创建时间。
  - `onEvent` 对主会话（无 `parent` 且在 `workbench.sessions` 中，侧边追问与子会话不计）的新 `queued` 与 `terminal` 调 `touchSession`：更新 `activeAt`；新请求同时删去 `archived`；`void record()` 即时保存，不进 `serializeTaskChange`。往来记录（不在 `workbench.sessions` 中，`delegateOf` 能找到）改为更新发起对话 `delegates` 里那一项的 `activeAt` 并即时保存，不动发起对话的 `activeAt` 与归档（见「伙伴之间当场委派」）。
  - 启动后台扫描读 `indexedSession(id).span` 调 `reconcileTimes`：缺 `createdAt` 时取最早请求开始；`activeAt` 取已有值、最晚请求时刻与 `createdAt` 中最大者。非有限正数视为缺失。有改动时保存一次，失败时只 `announce()`。分叉会话复制了原会话更早的请求时间，取最大值后不倒退；即时保存丢掉的活动时间在下次启动补回。
- 排序与分组（渲染层）：
  - 时间取 `sort === "created" ? createdAt : activeAt ?? createdAt`。置顶在前；其余从新到旧；时间缺失排最后；时间相同或缺失时保持 Main 下发顺序。
  - 分组用同一时间，按本机年月日换算的日序号相减：≤0 今天（含时钟偏差的未来时刻）、1 昨天、2–6 近 7 天、其余与无时间为更早；置顶为「置顶」。空组不出标题。
  - 工作区视图不插标题，工作区组顺序不变。`scheduleDayChange` 在本机零点后 1 秒重绘。
  - 行尾时间（两种视图都有）：会话行按钮最后一个子元素 `time.session-time`，取 `at`（与排序、分组同一时间），`relativeTime` 向下取整：不到 1 分钟（含未来时刻）`now`，之后 `Nm`、`Nh`、30 天内 `Nd`、一年内 `Nmo`、再往后 `Ny`；读屏文字追加在行的 `aria-label` 末尾。置顶行（行尾是图钉）、待批准与待回答行（行尾是徽标）和无时间的行不显示，`row.dataset.time` 为 `"false"`；显示时 `"true"`，按钮右内边距从给「⋯」预留的 29px 收为 8px，悬停或聚焦时时间 `visibility: hidden` 让位给「⋯」；触屏（`hover: none`）不显示。`sessionList` 每 60 秒只重写行尾文字与 `aria-label`，不重排。
- 归档：
  - 已归档会话仍在 `workbench.sessions` 与 `state.sessions` 中（`archived: true`）：删除、移除工作区计数（渲染层成员数与 Main `members.length` 都包含它们）、`select-session`、`search-sessions`、自动化回写都不变，渲染层「列表变短视为删除」的缓存回收不会触发。
  - Main 只排除两处：`state().interrupted`（`interrupted` 集合保留，取消归档后横幅恢复）与 `backgroundRows` 的会话行、自动化运行行、后台命令行。
  - 渲染层 `matchingSessions` 只在状态筛选为 `archived` 或有搜索关键字时列出已归档会话；行内 `span.session-archived` 显示「已归档」，未归档时 `hidden` 且文字为空。
  - 列表底部 `#archived-entry` 显示「已归档（N）」（N 为全部已归档会话数），在有已归档会话、未处于已归档筛选且无搜索关键字时出现；点击把状态筛选设为 `archived`，列表顶部 `#archived-head` 的「返回」清除该筛选。归档后的 Toast「已归档「<标题>」。」带操作「撤销」，调 `manageSidebar(type, key, "archive", false)`。
  - 归档当前会话时改选同工作区第一个未归档会话，其次第一个未归档会话，否则首页。
  - 取消归档：菜单，或该会话任何新请求被运行时接受（发消息、重试、重新回答、继续中断任务）；自动化回写与手动压缩不取消。
  - 自动归档：自动化运行成功结束时由 Main 设 `archived` 与 `autoArchived`，规则见「自动化：间隔与 Cron、模板库、自动归档与推送」；三个删去 `archived` 的入口同时删去 `autoArchived`，手动归档也删去它，表示用户决定保留。
- 免打扰：`noticeTerminal`、`noticeSubagent` 先 `attention.terminal` 标未读，会话 `muted` 时跳过 `remind`（不发通知、不 `flashFrame`）；待批准、待回答直接调用 `remind`，不受影响。行内静音图标 `svg.sidebar-muted` 由 `row.dataset.muted` 控制。
- 兼容：`loadLocal` 以 `...entry` 读入，旧版本同样原样保留新字段；降级后已归档会话重新出现在列表中。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `archive`：会话 `sessionBusy` 或本机队列非空（含重启后暂停的） | 「请先结束此会话正在运行或排队的任务。」 |
| `archive`：`subagentsBusy` | 「请先停止或等待此会话的子代理结束。」 |
| `archive`：`shells.rows()` 中有本会话 `running` 的后台命令 | 「请先停止此会话的后台命令。」——归档后右栏不再列出该会话，命令会无处可停 |
| `archive` / `mute` 用于工作区，或 `value` 不是布尔 | 「无效的侧栏操作或名称。」 |
| 移除工作区的 `count` 未计入已归档会话 | 「工作区的会话数已变化，请重新确认。」 |
| 保存失败 | `persistChange` 回滚内存并报错 |

### 5. Scenarios and Examples

- Normal：右键会话选「归档」，它离开列表、中断横幅与右栏后台任务，提示「已归档「<标题>」。」并可「撤销」；列表底部出现「已归档（1）」；搜索正文命中时行上标「已归档」；在其中发消息后回到「今天」最前。
- Base：升级后首次启动，旧会话没有时间，暂排「更早」末尾；后台扫描按请求时间回填后一次性重排。
- Incorrect use：Main 从 `state().sessions` 中滤掉已归档会话。渲染层看到列表变短，按删除清理草稿与时间线；移除工作区时渲染层成员数少于 Main 的 `members.length`，确认被拒。
- Correct handling：保留在 `state.sessions` 中带 `archived`，由渲染层 `matchingSessions` 过滤；Main 只排除中断提示与后台任务。
- Incorrect use：测试或验收只改 `workbench.json` 的 `activeAt` 来构造跨天会话。启动扫描按记录文件把它校正回真实的请求时刻。
- Correct handling：同时改写 `sessions/<id>.json` 的 `requests[].startedAt` / `endedAt`（`verify-sidebar-sessions-windows.mjs` 第二步）。
- Normal：平铺与工作区视图里，今天的会话行尾 `now` 或 `6m`，昨天的 `20h` 或 `1d`，30 天前的 `29d` 或 `1mo`；切到按创建时间，行尾随之改按创建时间。
- Incorrect use：行尾时间一律取 `activeAt`。按创建时间排序时，行尾时间与分组、顺序对不上（「更早」组里出现 `1m`）。Correct handling：用 `arrangeSessions` 带出的 `at`。
- Incorrect use：在 `remind` 中按 `muted` 一律返回，待批准与待回答也被静音。
- Correct handling：只在 `noticeTerminal`、`noticeSubagent` 中判断。

### 6. Tests Required

- `testing/session-times.test.mjs`：`requestSpan` 的空记录、排队请求、中断无 `endedAt`、无效时间；`reconcileTimes` 回填、保留已有创建时间、修订会话不倒退、无时间不写。
- `testing/session-list.test.mjs`（`ui/agent.js` 以 `navigator.test.mjs` 的 `load()` 方式加载）：四组划分与组内顺序、置顶成组、按创建时间时分组随之变化、无时间排最后且保持原顺序、未来时刻归今天、零点前后分属两天；改动日历计算时另在 `TZ=America/New_York` 下运行；`relativeTime` 各档边界（59 秒与未来为 now、1m、59m、1h、23h、1d、7d、29d、1mo、12mo、1y、2y）及读屏文字，`at` 按最近活动取 `activeAt`（缺失回落 `createdAt`）、按创建时间取 `createdAt`、无时间为 0。
- `testing/sidebar-sessions.test.mjs`（harness）：
  - 新会话带时间，发消息后 `activeAt` 更新；删去时间并改写请求时间后重启回填；
  - 运行中归档被拒、工作区类型无效；归档后 `interrupted` 与 `backgroundTasks()` 不含它、`searchSessions` 仍命中、选中改选、持久化；取消归档后中断恢复；发消息后 `archived` 消失；
  - 移除工作区计数包含已归档会话；
  - `desktop.focus(false)` 下免打扰完成时 `notices`、`flashes` 为空且 `indicator` 为 `done`，待批准仍有通知，取消后恢复。
- Windows `verify-sidebar-sessions-windows.mjs`：分组与排序、行尾相对时间（平铺与工作区视图、置顶不显示、悬停让位给「⋯」、按创建时间时改用创建时间）、偏好重启保留、升级回填、归档全流程（含中断横幅与后台任务）、移除工作区计数、免打扰（替换 `isFocused` 模拟后台）。
- Windows `verify-ink-session-windows.mjs`：归档 Toast 的「撤销」恢复会话；「已归档（1）」进入已归档视图并可返回。
