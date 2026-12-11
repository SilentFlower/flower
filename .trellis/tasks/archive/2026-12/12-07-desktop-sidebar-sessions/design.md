# 技术设计：Desktop 侧栏会话管理（日期分组、归档与免打扰）

> 依据：本任务 `prd.md`（R1–R14）、调研 `../12-07-desktop-roadmap-s2/research/sidebar-and-shortcuts.md` A 节、规范 `.trellis/spec/flower-desktop/frontend/{index,workbench-contracts,windows-verification}.md`。
> 文中 file:line 为 2026-12-08 `v2` 分支（`65e18657`）读到的位置，路径相对 `apps/desktop/`。

---

## 0. 范围与边界

| 范围内 | 落点 |
|---|---|
| R3–R4 会话时间 | `workbench.json` 会话条目新增 `createdAt`、`activeAt`；新模块 `workbench/session-times.mjs`（请求时间区间与回填）；Main 在登记会话、运行事件与启动扫描时写入 |
| R1–R2、R5 分组与排序 | `ui/agent.js` 新纯函数 `arrangeSessions` 与列表日期标题；`renderer.js` 排序偏好、排序菜单与跨零点重绘；`index.html` 排序按钮与图标 |
| R6–R11 归档 | `manage-sidebar` 新操作 `archive`；`state()` 下发 `archived`；中断横幅与右栏后台任务排除；渲染层筛选「已归档」、行标记、菜单与提示 |
| R12–R14 免打扰 | `manage-sidebar` 新操作 `mute`；`state()` 下发 `muted`；`noticeTerminal`/`noticeSubagent` 跳过提醒；行内静音图标 |

| 范围外 | 依据 |
|---|---|
| 拖拽手动排序、标签、批量操作、自动归档、全局免打扰 | PRD Out of Scope |
| 工作区归档；工作区组按活动排序 | R2 只要求组内排序；工作区组顺序保持「置顶在前、其余按登记顺序」 |
| 日期组折叠 | 日期标题只做分隔，不可折叠；「全部折叠」仍只作用于工作区视图 |
| 共享运行时改动 | 只用到记录文件中已有的 `requests[].startedAt/endedAt`（`packages/agent-runtime/src/index.ts:532-536`），不改运行时 |

---

## A. 会话时间（R3、R4）

### A.1 现状

- 会话条目没有时间字段；`loadLocal`（`workbench/main.mjs:455-555`）以 `...entry` 读入，未知字段原样保留回写。
- 新会话的登记入口：`addAcceptedSession`（`main.mjs:1809-1815`，草稿转正 `promoteDraft`、自动化 `launchAutomation` `:718`、启动补登记 `:532`）；会话修订（分叉、编辑重发、回到此处）直接 `workbench.sessions.unshift`（`main.mjs:2744-2749`）。
- 运行时在 `started` 与 `terminal` 事件同批写 `startedAt`/`endedAt`；重启补记的中断不写 `endedAt`，排队未开始的请求没有时间；启动恢复不发事件（`index.ts:517-527`）。修订复制原会话的请求，新会话中的请求时间是原会话的。
- 启动就绪后已有一次后台遍历全部会话记录（`main.mjs:546-549`，用 `indexedTurns` 识别中断），`indexedSession`（`:557-576`）按 `mtimeMs`+`size` 缓存解析结果。

### A.2 字段

| 字段 | 类型 | 含义 |
|---|---|---|
| `createdAt` | number（毫秒） | 会话登记进侧栏的时刻。分叉、编辑重发、回到此处、重新回答之外的新建都取登记时刻；重新回答在原会话进行，不改变它 |
| `activeAt` | number（毫秒） | 最近活动：本会话的请求被运行时接受（发送消息）或进入终态（回复完成）时更新，取较晚者即最后一次 |

两者都可缺失（升级前且无请求时间的会话），缺失时渲染层排在最后、归入「更早」。

### A.3 写入点

1. **登记**：`addAcceptedSession` 改为同时写 `owner.createdAt ??= Date.now()`、`owner.activeAt = Math.max(owner.activeAt ?? 0, owner.createdAt)`。会话修订的 `unshift`（`:2744`）改走 `addAcceptedSession`（工作区已存在，补登记工作区的分支不生效），从而统一带时间。
2. **运行事件**：`onEvent`（`main.mjs:1158` 起）对**主会话**（无 `parent` 且在 `workbench.sessions` 中，侧边追问与子会话不计）在 `added`（新请求 `queued`）与 `terminal` 时调用新函数 `touchSession(session)`：
   ```js
   /** 记录主会话的最近活动；新请求被接受时取消归档（R8）。@param {string} id 会话 ID @param {boolean} accepted 是否为新接受的请求 @returns {void} */
   function touchSession(id, accepted) {
   	const owner = workbench.sessions.find((entry) => entry.id === id);
   	if (!owner) return;
   	owner.activeAt = Math.max(owner.activeAt ?? 0, Date.now());
   	if (accepted) delete owner.archived;
   	void record().catch(() => {});
   }
   ```
   - 不经 `serializeTaskChange`，与 `decide-approval`（`main.mjs:1638-1665`）、队列 `void persist()` 相同的即时保存；保存失败或与其他处理的回滚交错时可能丢掉一次 `activeAt`，由第 3 点在下次启动时按记录文件补回。
   - 首条消息：`queued` 时草稿先经 `promoteDraft`（`:1163-1165`）转正，`touchSession` 随后能找到会话。
   - 本机队列中的消息在派发给运行时时才产生 `queued`，即「真正开始处理」时计为活动；插话不单独计，其所在运行的终态会更新。
3. **启动扫描（回填与校正）**：把 `:546-549` 的循环改为读 `indexedSession(id)`，在中断识别之外调用 `reconcileTimes(owner, entry.span)`；有变化时循环结束后 `await record()`（内含 `announce`），保存失败时直接 `announce()`。

### A.4 `workbench/session-times.mjs`（新）

```js
/**
 * 会话记录中请求的时间区间：最早开始时刻与最晚的结束（或开始）时刻。
 * @param {{requests?: {startedAt?: number, endedAt?: number}[]} | undefined} snapshot 会话记录
 * @returns {{first?: number, last?: number}} 无可用时间时两项都缺失
 */
export function requestSpan(snapshot) {}

/**
 * 按记录文件回填与校正会话时间：缺少创建时间时取最早请求时刻，最近活动取已有值与最晚请求时刻中较晚者。
 * 修订产生的新会话复制了原会话的请求时间，但创建时间更晚，取较晚者后不受影响。
 * @param {{createdAt?: number, activeAt?: number}} owner 会话条目，原地修改
 * @param {{first?: number, last?: number}} span 请求时间区间
 * @returns {boolean} 是否有改动
 */
export function reconcileTimes(owner, span) {}
```

- `requestSpan` 只认有限正数的时间；`indexedSession` 的缓存条目新增 `span: requestSpan(snapshot)`，文件不存在时为 `{}`。
- `reconcileTimes`：`createdAt` 缺失且有 `first` 时写 `first`；`activeAt` 取 `max(activeAt, last, createdAt)`（缺失按 0），结果为 0 时不写。
- 升级后首次启动：扫描完成前旧会话没有时间，暂排在列表末尾的「更早」组；扫描完成后一次性重排。之后每次启动只做校正。

### A.5 下发

`state().sessions`（`main.mjs:437-448`）每项增加 `createdAt`、`activeAt`（缺失时省略）、`archived: owner.archived === true`、`muted: owner.muted === true`。`sessionView` 不变（草稿、后台任务行不需要这些字段）。

---

## B. 渲染层排序与日期分组（R1、R2、R5）

### B.1 纯函数 `arrangeSessions`（`ui/agent.js`，导出到 `window.agentUI`）

```js
/**
 * 侧栏会话的排序与日期分组：置顶在前单独成组，其余按所选时间从新到旧，并按本机日历日分为今天、昨天、近 7 天、更早。
 * 时间缺失的会话排在最后并保持传入顺序。
 * @param {object[]} items 会话（含 pinned、createdAt、activeAt）
 * @param {"activity" | "created"} sort 排序方式
 * @param {number} now 当前时刻
 * @returns {{item: object, section: string}[]} 排好序的会话及其分组名
 */
function arrangeSessions(items, sort, now) {}
```

- 时间取 `sort === "created" ? createdAt : activeAt ?? createdAt`。分组依据与排序用同一时间，组内顺序与分组一致。
- 日历日差：`day(t) = Date.UTC(本地年, 本地月, 本地日) / 86400000`，差值 `day(now) - day(t)`：≤0 今天（含时钟偏差导致的未来时刻）、1 昨天、2–6 近 7 天、≥7 或无时间 更早。按本地年月日换算，夏令时切换日不会错组。
- 置顶会话 section 为「置顶」，组内同样按时间排序。排序稳定，时间相同保持传入（Main 登记）顺序。

### B.2 列表组件（`ui/agent.js` `sessionList`，`:98-314`）

- `render(items, { …, sections })`：平铺模式（`:243-247`）下，`sections` 为真时在每段开头插入日期标题 `h3.session-section`（按分组名缓存节点，与行节点一同经 `orderChildren` 排列）；工作区模式不插标题，组内行按传入顺序排列（`:249-258` 已按 `items` 顺序）。
- 行内新增两个状态：`row.dataset.muted` 控制静音图标 `svg.sidebar-muted`（`icon-mute`），文字标记「已归档」（`span.session-archived`）用 `hidden` 切换，未归档时文字为空。两者放在会话按钮内、标题之后；`control.children[1]` / `lastElementChild` 等按位置取子元素的写法（`:226-238`）改为保存引用。
- 无障碍名称：静音与归档分别追加「，免打扰」「，已归档」。

### B.3 `renderer.js`

- 偏好：`localStorage["flower.desktop.sidebar.sort"]` = `"activity"`（缺省）| `"created"`，读写包在 `try/catch` 中，与视图偏好（`:968-981`）一致。
- `renderSessions`（`:856-897`）：用 `arrangeSessions(matchingSessions(…), sort, Date.now())` 取代 `.sort(pinnedFirst)` 的会话排序，平铺模式传 `sections: true`；工作区组 `spaces` 的排序不变。
- 排序入口：会话列表标题行（`index.html:161-165`）新增 `#sessions-sort` 图标按钮（`icon-sort`，`title`「排序：最近活动 / 创建时间」），点击用 `showMenu` 在 `#sidebar-options` 中列出两项 `role="menuitemradio"`：「按最近活动」「按创建时间」，`aria-checked` 标当前项。两种视图都显示。
- 跨零点：`scheduleDayChange()` 用 `setTimeout` 到下一个本地零点后 1 秒调用 `renderSessions()` 并重新排期，保证不重启也能把昨天的会话移出「今天」。

---

## C. 归档（R6–R11）

### C.1 Main：`manage-sidebar` 新操作

| 调用 | 处理 |
|---|---|
| `manageSidebar("session", id, "archive", true)` | 拒绝条件见 C.3；`item.archived = true`；若是当前选中会话，改选同工作区第一个未归档会话，否则第一个未归档会话，否则首页（`""`），规则与删除（`main.mjs:1935-1940`）相同但跳过已归档；`persistChange(previous)` |
| `manageSidebar("session", id, "archive", false)` | `delete item.archived`；`persistChange` |
| `manageSidebar("workspace", …, "archive", …)` | 「无效的侧栏操作或名称。」（现有兜底分支） |

### C.2 依赖会话列表的位置

| 位置 | 处理 |
|---|---|
| `state().interrupted`（`main.mjs:425-429`） | 过滤 `!archived`；`interrupted` 集合不动，取消归档后横幅可再列出 |
| `backgroundRows`（`main.mjs:582-679`） | 会话行（`owners`）、自动化运行行（`:641`，按 `run.id` 找到的会话已归档时跳过）、后台命令行（`:666`）都排除已归档会话 |
| `search-sessions`（`main.mjs:3185-3197`） | 不变，仍遍历全部会话（含已归档） |
| 删除会话、移除工作区（`main.mjs:1912-1941`） | 不变：已归档会话仍在 `workbench.sessions`，渲染层成员数取自同样包含它们的 `state.sessions`（`renderer.js:125`），两边计数一致（R9） |
| 渲染层缓存回收（`renderer.js:1340`） | 归档不改变 `state.sessions` 长度，不会被当作删除而清掉草稿与时间线 |
| `select-session`、通知点击、后台任务行 | 不变：已归档会话可被选中查看 |
| 自动化回写 `automation.finish`、`recoverAutomation` | 不变：只依赖会话在 `workbench.sessions` 中；回写不产生新请求，不取消归档（R10） |
| `pendingWork`、`subagentIds`、`cleanDeleted` | 不变 |

取消归档的两条路径：菜单「取消归档」，以及该会话有新请求被运行时接受（A.3 第 2 点的 `accepted`）。后者覆盖发送消息、重试、重新回答、继续中断任务等一切产生新请求的操作。

### C.3 拒绝条件

| 条件 | 说明 |
|---|---|
| `sessionBusy(id)`（运行、运行时排队、压缩） | 「请先结束此会话正在运行或排队的任务。」 |
| `storedQueue(item).length`（本机排队，含重启后暂停的） | 同上 |
| `subagentsBusy(id)` | 「请先停止或等待此会话的子代理结束。」 |
| `shells.rows()` 中有本会话 `status === "running"` 的后台命令 | 「请先停止此会话的后台命令。」——归档后右栏不再列出该会话，仍在运行的命令会无处可停 |

### C.4 渲染层

- 状态筛选（`renderer.js:50-60`）新增 `{ value: "archived", label: "已归档" }`，`statusFilters.archived = (item) => item.archived`。
- `matchingSessions`（`:784-799`）：选「已归档」时只列已归档；有搜索关键字时已归档会话也参与名称与正文匹配（R7「搜索仍可搜到」）；其余情况排除已归档。工作区视图沿用「按状态筛选时只保留有匹配会话的工作区」（`:867-876`）。
- 会话菜单（`openSidebarMenu`，`:118-178`）在「用 AI 重命名」之后、「删除会话」之前加入「免打扰 / 取消免打扰」（`icon-mute`）与「归档 / 取消归档」（`icon-archive`），直接调用 `ui.manageSidebar`，不弹确认框。归档成功后提示「已归档「标题」，可在搜索的筛选条件中查看。」；被拒时沿用 `action()` 的错误提示显示原因。
- 移除工作区的确认文案（`:152-155`）在含已归档会话时写「及其 N 条会话（含 M 条已归档）」。
- 空列表：列表为空但有已归档会话时，`#session-list-empty` 显示「暂无会话。已归档的会话可在搜索的筛选条件中查看。」。

---

## D. 免打扰（R12–R14）

- Main：`manage-sidebar` 新操作 `mute`，`value` 为布尔：真时 `item.muted = true`，假时 `delete item.muted`；`persistChange`。工作区类型同样报无效操作。
- 提醒：`noticeTerminal`（`main.mjs:1125-1131`）与 `noticeSubagent`（`:1140-1149`）在 `attention.terminal(…)` 标记未读**之后**、`remind` 之前判断会话 `muted`，为真时直接返回——侧栏未读照常显示（R13），系统通知与 `flashFrame` 都不发生。
- 待回答（`:289`）与待批准（`:1072`）仍直接调用 `remind`，不受免打扰影响（D1）。

---

## E. 兼容与回退

- 新字段都是可选的会话条目字段；旧版本读到后经 `...entry` 原样保留，降级不丢数据也不报错（旧版本不显示归档与免打扰，已归档会话重新出现在列表中）。
- 不改运行时记录格式、事件种类与 IPC 签名（`manageSidebar` 已有 `value` 参数）。
- 回退：去掉渲染层的排序与筛选改动即恢复原列表；Main 的 `archive`/`mute` 分支与 `touchSession` 可独立撤除。

---

## F. 测试

| 层 | 文件 | 断言 |
|---|---|---|
| 纯函数 | 新 `testing/session-times.test.mjs` | `requestSpan`：空记录、只有排队请求、中断无 `endedAt` 取 `startedAt`；`reconcileTimes`：回填缺失、保留已有 `createdAt`、修订会话（请求时间早于创建）不倒退、无时间不写 |
| 纯函数 | 新 `testing/session-list.test.mjs`（按 `navigator.test.mjs` 的 `load()` 方式加载 `ui/agent.js`） | `arrangeSessions`：今天/昨天/5 天前/30 天前分入四组且组内从新到旧；置顶成组在最前；按创建时间时顺序与分组随之变化；无时间排最后且保持原顺序；未来时刻归今天；本地零点前后一秒分属两组 |
| harness | 新 `testing/sidebar-sessions.test.mjs` | 新会话带 `createdAt`/`activeAt`；在旧会话发消息后其 `activeAt` 大于其他会话；删去 `workbench.json` 中的时间、改写记录文件请求时间后重启，回填为请求时间；归档：运行中拒绝、归档后 `interrupted` 与 `backgroundTasks()` 不含它、`searchSessions` 仍命中、选中会话被归档后改选、发消息后 `archived` 消失；移除工作区时计数包含已归档会话、移除后记录文件删除；免打扰：失焦时完成不产生通知与闪烁、等待批准仍提醒、取消后恢复 |
| harness 扩展 | `testing/desktop-harness.mjs` | 假 `BrowserWindow` 增加 `flashFrame` 记录到 `desktop.flashes`；`desktop.focus(false)` 让 `isFocused()` 返回假并使假 `Notification` 可用，`show()` 记录到 `desktop.notices`。缺省行为不变（聚焦、通知不可用） |
| Windows | 新 `testing/verify-sidebar-sessions-windows.mjs` | 见 `implement.md` 第 6 步 |
