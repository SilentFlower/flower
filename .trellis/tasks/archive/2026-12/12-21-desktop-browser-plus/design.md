# 技术方案设计：Desktop 内置浏览器增强

> 产品决定见同目录 `prd.md` D1–D5。本文只写实现取舍、契约与失败路径。

## 1. 现有约束与真实锚点

- `workbench/native-panels.mjs` `createNativePanelHost`
  - `pages: Map<sessionId, record>`：每个会话一个 `WebContentsView`。
  - `browserPageLimit = 4`，`makeRoom()` 超限时**直接关闭**最久没用的网页。
  - `pageFor(id)` 新建网页时 `webPreferences.disableDialogs: true`。
  - `setWindowOpenHandler` 把新窗口地址改在同一网页 `loadURL` 后 `deny`。
  - `initializeNetwork()` 用持久分区 `persist:flower-browser`，`will-download` 一律 `preventDefault`。
  - 对外方法：`browserNavigate`、`browserAction`、`browserBounds`、`agentPage`、`agentBusy`、`agentLoad`、`switchSession`、`closeSession`、`clearBrowserData`、`close`。
- `workbench/browser-agent.mjs` `createBrowserAgent({ page, busy, load })`
  - `queued(record)` 让同一网页的操作串行。
  - `commander(record)` 第一次发命令时 `debugger.attach("1.3")` 并开启 `DOM`、`Accessibility`；**若已 attach 就跳过开启**（`if (cdp.isAttached()) return;`）。
  - `perform()` 分派 9 个动作；`run(session, input, { open, operate }, signal)` 是入口。
- `workbench/main.mjs`
  - `browserCall(frame)` 只受理主会话，按白名单 `["action","url","ref","text","submit","key","value","direction"]` 取参数，`open` 走 `authorizeWeb`，`operate` 走 `authorizeTool({ category: "browser" })`。
  - `webCall` 的 `fetch` 用 `webRequest`（打包时 `chromiumRequest(net)`，未打包 `nodeRequest`），`render` 凭票据调 `webRenderer.render`。
  - `forgetSessions()` 里调 `nativePanels.closeSession(key)`；IPC `clear-browser-data`。
- `workbench/web-fetch.mjs` `chromiumRequest(net)`：`net.request({ redirect: "manual", useSessionCookies: false, credentials: "omit" })`。
- `workbench/web-render.mjs` `createWebRenderer`：独立不保存分区 `flower-web-render`，空闲时清空存储，同时最多 2 个隐藏窗口。
- `workbench/worker.mjs`：`browserTool(session, workspaceId, { screenshot, locked })` 定义参数 schema；`browserPrompt` 系统提示。
- 渲染层与 IPC
  - `ui/native-panels.js`：工具条包括地址栏、前进后退刷新、`#native-browser-agent`，`browserStates` 按会话缓存状态。
  - `preload.cjs`：`browserNavigate`、`browserAction`、`browserBounds`、`clearBrowserData`。
- 持久化：`storage.mjs` 的 `readJson`、`writeJson`（经 `replaceFile` 原子替换），资料目录与 `workbench.json` 同级。
- 权限：`permissions.mjs` `toolCategories = ["read","write","command","mcp","web","browser"]`，`write` 的规则匹配 `scope: "workspace"`。
- 遵循的不变量（`contracts/builtin-browser.md`）
  - 全应用共用持久分区。
  - 只有主会话能操作浏览器。
  - 同一网页的操作串行。
  - `navigate` 按网站审批，网页操作按 `browser` 类别审批。
  - 只放行 HTTP/HTTPS（页内子资源另有例外）。
  - 后台网页保持最近显示尺寸。
  - Main 经 `electron` 选项注入 `session`、`WebContentsView`，不在运行时 `import("electron")`。

## 2. 方案对比

| 项 | 方案 A（采用，最简） | 方案 B（放弃） | 放弃原因 |
| --- | --- | --- | --- |
| 标签模型 | `pages` 的值改为会话的标签表 `{ tabs: Tab[], active }`；`Tab = { id, url, title, record? }`。`record` 就是现在的网页记录，休眠时为空。上限检查从「关网页」改为「让标签休眠」 | 独立 TabManager 模块或类 | 现有记录、队列、审批都按网页记录工作，加一层间接只增加改动面 |
| 重启恢复 | 新文件 `browser-tabs.json`，只存 `{ id, url, title }` 与当前标签，启动后全部休眠、按需加载 | 恢复时立即加载各会话的当前标签 | 启动就开多个网页，费内存，还会对会话不知情地发请求 |
| 网页弹窗 | （第 0 步验证后改定，见 prd D6）保留 `disableDialogs: true`，CDP 连接后用 `Page.addScriptToEvaluateOnNewDocument`（`runImmediately: true`）在主世界替换 `alert`、`confirm`、`prompt`：按标签的预设答复同步返回（默认取消；`prompt` 默认 `null`），并经 `Runtime.addBinding` 把类型、消息与给出的答复异步报给宿主。宿主记到标签上并推给界面与 Agent；`dialog` 动作与界面「下次确定」只改预设答复，用一次后恢复默认 | CDP `handleJavaScriptDialog` 作答，或打开 Electron 原生弹窗 | 第 0 步实测：原生框连隐藏网页也会弹，CDP 作答后系统框残留；`prompt()` 不受支持 |
| 下载 | 分区 `will-download` 里按发起网页找到标签和会话，立即 `setSavePath` 到 D1 目录下不重名的文件。归属按「Agent 运行占用」判定（见 3.1）：被占用标签上的下载先 `pause()`，走写入审批后 `resume()` 或 `cancel()` | 每次弹保存对话框 | D1 已定 |
| 上传 | 新动作 `upload`：`DOM.setFileInputFiles` 写入文件框；点击自定义按钮弹出的选择框，只在 Agent 操作期间用 `Page.setInterceptFileChooserDialog` 截住 | 让 Agent 操作系统文件对话框 | CDP 做不到，也不安全 |
| 读网页带登录 | `chromiumRequest` 接收分区参数，改为 `net.request({ session: 浏览器分区, useSessionCookies: true, credentials: "include" })`；脚本渲染的隐藏窗口也用浏览器分区，不再清空存储 | 把 Cookie 复制到渲染分区 | 会过期、不同步，还会多出一份登录副本 |
| 渲染时的登录范围 | 与右栏浏览器一致：主框架打开与跳转逐站审批；页面自己加载的脚本、接口、子框架按浏览器的 Cookie 规则（SameSite、第三方 Cookie）带登录 | 在共享分区按请求发起者逐主机拦截凭据 | 公司内网后台多为单页应用，接口常在同站不同主机；逐主机拦会让 D2 的主要用途读不到正文，而同一页面让 Agent 在右栏打开时本来就这样发送 |

**CDP 连接收拢（A 的前提）**：弹窗注入要求网页连着 CDP，而 `commander()` 遇到已连接时会跳过开启 `DOM`、`Accessibility`。所以把连接与 `send()` 移到网页记录上：`record.cdp = { ready, send, on }`，`browser-agent` 改为使用 `record.cdp`，不再自己 `attach`。

**连接时机**：现有源码已证实，网页没加载过地址时进程尚未建立，连接后的命令会一直等待。因此：
- 宿主**不在创建时连接**，而是在主框架第一次 `did-start-navigation`（HTTP/HTTPS）之后异步 `attach` 并开启 `Page`；`DOM`、`Accessibility` 第一次用时开启并记住。连接不阻塞加载。
- Agent 的命令先 `await record.cdp.ready`。
- 空白标签（从未打开地址）不连接。对它执行除 `navigate`、`tabs`、`close_tab`、`switch_tab` 外的动作，沿用「请先用 navigate 打开网页。」。
- 第一次加载时，注入脚本在连接建立后才生效（第 0 步实测连接在首屏脚本前完成）；若来不及，弹窗与现在一样被自动取消，并照常收到 CDP 事件，宿主据此记一条「已自动取消」。
- 保留 15 秒命令超时；连接失败的网页标为不可操作并提示刷新，不影响普通浏览。

## 3. 精确契约与数据变更

### 3.1 宿主（`native-panels.mjs`）

- 常量：`browserTabLimit = 5`、`browserLiveLimit = 8`，替代 `browserPageLimit`。
- 标签 ID 用 `randomUUID().slice(0, 8)`，跨重启稳定；显示给模型时用 `t1…t5` 序号，映射只在当前标签表内有效。
- 方法变更：
  - `browserNavigate(session, raw, tab?)`
  - 新增 `browserTab(session, op, tab?)`：`op` 为 `"new" | "switch" | "close"`；`new` 可带 `url`。
  - 新增 `browserDialog(session, tab, accept, text?)`
  - 新增 `browserDownload(session, id, op)`：`op` 为 `"cancel" | "reveal"`
  - `agentPage(session, tab?)`：返回指定标签或当前标签的网页记录，休眠时唤醒。
  - 新增 `agentTabs(session)`、`agentTab(session, op, tab?, url?)`
  - 新增 `browserSession()`：给读网页用的分区。
  - 新增 `downloadTarget` 选项：由 Main 注入 `(session) => { directory, workspaceId? }`。
  - 新增 `authorizeDownload` 选项：由 Main 注入 `(owner, path) => Promise<boolean>`，`owner` 为下面的运行占用。
  - **运行占用**：
    - `agentPage` 增加参数 `owner`，值为 Main 的 `{ frame, signal, planned }`。标签记录保存 `record.owner`，直到该运行结束（Main 在运行结束时调用新方法 `agentRelease(session, runId)` 清除）。
    - 被占用标签上的下载，以及由它打开的新标签（继承 `owner`）上的下载，都归 Agent，包括动作结束后网页延迟发起的下载。占用期间用户在该标签手动下载同样经过审批，审批卡写明是网页下载。
    - 没有占用的标签上的下载归用户，不审批，直接保存。
    - Main 的 `authorizeDownload` 复用现有写入审批：`authorizeTool({ ...owner.frame, category: "write", operation: "create", path: 绝对路径 }, owner.signal)`。
    - `owner.planned` 为真（计划消息）时直接 `cancel()`，结果写「计划阶段不能下载文件。」。
    - 运行已结束、信号已取消时同样 `cancel()`。
  - 新增 `store` 选项：由 Main 注入 `{ read, writeSync }`，读写 `browser-tabs.json`（第 1 阶段写后红队后改为只用同步写，见第 4 节）。
  - 新增 `known` 选项：由 Main 注入 `(sessionId) => boolean`，加载时剪掉已删除的会话。
- 新窗口：会话标签少于 5 个时在新标签打开并设为当前标签，否则仍在当前标签打开。
- 休眠：`makeRoom()` 选择 `lastUsed` 最早的标签，条件是既不在显示、也没有 `busy`、没有进行中的下载。休眠时只关闭网页，保留 `{ url, title }`；推送状态，标签标 `sleeping: true`。
- 状态事件，在现有字段上增加：
  - `tab`
  - `tabs: [{ id, title, url, active, sleeping, loading }]`
  - `dialog: { type: "alert"|"confirm"|"prompt", message, answer, at } | null`：该标签最近一次弹窗及给出的答复；`preset: { accept, text? } | null`：下次答复
- 新事件 `{ panel: "browser", type: "download", session, id, name, path, received, total, state }`，`state` 为 `progressing | completed | cancelled | interrupted`。
- `browser-tabs.json`：`{ version: 1, sessions: { [sessionId]: { active, tabs: [{ id, url, title }] } } }`
  - 加载：地址过 `webAddress(url, true)`；每个会话最多 5 个标签；`known()` 为假的会话丢弃。
  - 写入：标签增删、切换、`did-navigate`、`page-title-updated` 后防抖 1 秒写一次；`close()` 时立即写。
- 新窗口跟随：`openFromPage` 新开标签时在来源网页记 `record.opened = 新标签编号`；Agent 的网页操作结束后只认这个记录跟到新标签，用户自己切换的标签不算。
- Agent 经 `agentTab` 改动标签后总推一次 `reveal`，用户正看该会话时右栏跟过去（D4）；网页上的第一次操作仍按网页记一次。
- 显示即记为刚用过（`applyBrowserBounds` 更新 `lastUsed`），休眠不会选中刚看过的标签。
- 并发唤醒同一标签共用一个加载 Promise（`tab.waking`）。

### 3.2 Agent（`browser-agent.mjs`、worker、Main）

- `browserActions` 新增 `tabs`、`new_tab`、`switch_tab`、`close_tab`、`dialog`、`upload`。
- 参数新增 `tab: string`、`accept: boolean`、`paths: string[]`。`browserCall` 白名单同步加入这三个参数。
- 审批：
  - `new_tab` 带 `url` 时与 `navigate` 一样，先 `open` 审批。
  - `dialog` 和 `upload` 归入 `browserOperations`，按网页操作审批。说明分别为「下次对话框选择确定」（或「…输入「…」」）和「上传「a.pdf」等 2 个文件」。`dialog` 只设定该标签下一次 `confirm`/`prompt` 的答复，用一次后恢复默认取消。
  - `upload` 的路径必须在会话工作区内、是已存在的普通文件，最多 10 个；工作区外的路径直接拒绝。
- 结果：
  - `tabs` 每行一个标签：`[t2] 标题 — 网址（当前）`。
  - 切换或新开标签后返回新快照。
  - 动作期间网页弹过的对话框，附在结果首行之后：「网页弹出确认框「确认删除？」，已按取消处理。如需确定，用 dialog（accept: true）设定后重做刚才的操作。」`alert` 写「网页提示：…」。
  - 动作执行中开始的下载最多等 60 秒：完成时首行写「已下载到 下载/报价单.pdf」，没完成写「正在下载 …（40%）」。
- 系统提示 `browserPrompt` 增加一句：可多开标签；确认框默认按取消处理，需要确定时先用 dialog 设定再重做；上传用 upload 并给出工作区文件路径。

### 3.3 读网页

- `chromiumRequest(net, session)`：带分区时改为 `useSessionCookies: true`、`credentials: "include"`。
- `createWebRenderer` 改为接收 `network()`（浏览器分区），不再自建分区，也不再清空存储；隐藏窗口保留 `disableDialogs: true`。分区的 `will-download` 发现发起者不是标签时 `cancel()`。
- 审批卡：`approvalRequest()` 的 `web` 类别只保留 `category`、`host`、`url`，额外字段会被丢掉。由于现在读网页总是带登录，登录说明直接写在 `renderer.js` 的网站审批分支，作为固定文字「会带上浏览器里的登录状态」，不新增请求字段。
- 正文缓存：worker 的 `webReader` 现在按会话加网址缓存正文 10 分钟。改为第一次读（`offset` 为 0）总是重新请求，缓存只给同一次正文的续读（`offset > 0`）使用。`clearBrowserData()` 完成后，Main 通知 worker 清空全部正文缓存。
- 未打包运行时 `nodeRequest` 仍不带登录，测试经 harness 的假 `net` 校验分区参数。

### 3.4 渲染层与 IPC

- `ui/native-panels.js`：
  - 地址栏上方加标签条（标题、关闭、「＋」）。
  - 工具条下加对话条（消息、确定/取消、prompt 输入框）。
  - 加下载条（文件名、进度、取消、打开所在文件夹）。
- preload 新增 `browserTab`、`browserDialog`、`browserDownload`。

### 3.5 数据迁移

- 无数据迁移。新增文件 `browser-tabs.json`；旧版本会忽略它。
- 回退到旧版后再升级，标签按文件恢复；文件缺失时视为没有标签。

## 4. 并发、超时与失败回滚

- **标签与 Agent 并发**：
  - 每个标签的操作仍走 `queued(record)`。
  - 用户关闭 Agent 正在用的标签：允许，Agent 下一条命令得到「标签已关闭」。
  - 休眠永远跳过 `busy > 0` 的标签。
  - 唤醒时新建网页记录，再按 `url` 加载；加载失败沿用现有 `record.error`。
- **弹窗**：注入后页面同步拿到答复，不会阻塞 CDP 命令，不需要竞速或释放队列。回报与动作结束同时到达时，以宿主在动作结束前收到的为准；之后到的照常记到标签上、推给界面。
- **弹窗（第 2 阶段实现修订，2026-12-21）**：
  - 回报通道改为原生 `alert` 带标记，不用 `Runtime.addBinding`。Windows 补测（一次性程序，不进仓库）：不开 `Runtime` 时绑定只加到已有上下文，新文档、后建的子框架与跨站跳转后都丢；`Runtime.enable` 会被反爬检测识别、让控制台对象常驻。`disableDialogs: true` 下原生 `alert` 立即返回且照发 `Page.javascriptDialogOpening`，首屏、跨站与新文档都收得到；`Page.enable` 与注入不等待依次发出，首屏对话框也被替换。
  - 写后红队第 1 轮（1 个 P0、5 个 P1，全部采纳）：下次答复带 `id` 与网站、存顶层供同源框架共用且只用一次；跨站清掉；回报按 `id` 清除；注册成功才记为当前答复、重置失败断开连接；旧连接失败不断开新连接；新开标签与跟到的新标签的对话框写进结果。
  - 第 2 轮（2 个 P0、1 个 P1，全部采纳后按停损收口）：别的网站的文档不写入答复（网页脚本读不到）；Agent 的答复绑定审批时的网站，审批期间跳站则不设定；设定、重置、跨站清除按网页排队，正在注册的新答复不被晚到回报清掉。
  - 接受的残留：同网站新顶层文档恰在「网页用掉答复」与「宿主重新注入」之间的几毫秒内建立时，可能再见到一次仍注册着的答复。
  - `browserPrompt` 不加对话框说明：主会话固定开销受 `context-continuity` 小窗口夹具约束，用法只在结果说明里按需给出。
- **下载**：
  - `will-download` 里同步 `setSavePath`，避免 Electron 弹保存框。
  - 目标文件名先清理非法字符；重名时加 ` (2)`。
  - 归属 Agent 的下载 `pause()` 后等审批：拒绝或取消就 `cancel()`，结果写「下载未经批准」。计划消息与已结束的运行直接取消，见 3.1「运行占用」。
  - 下载中的标签不休眠。
  - 退出应用时进行中的下载取消。中间文件由 Chromium 清理，在 Windows 上要验证确实没有残留。
- **上传**：只在 Agent 动作期间开启文件选择拦截，动作结束后关闭，避免截住用户自己点出的选择框。截到的选择框只保留到下一条动作。
- **下载与上传（第 3 阶段实现修订，2026-12-21）**：
  - 运行占用改为 Main 给出的对象 `{ active, planned, readOnly, authorize }`，挂在标签上；不设 `authorizeDownload` 选项与 `agentRelease`：下载时现查运行是否仍在进行，停止（结束、取消中、工作进程退出）后标签归用户。只读与计划消息在建「下载」文件夹前当场取消。
  - 工作区内的写入在自动编辑、完全访问下不询问，只读直接取消，「网页下载」审批卡实际不会出现，未做。
  - `upload` 带 `ref`：文件框直接写入；不是文件框时点击它并截住打开的选择框再写入（不保留到下一条动作）。截住在除 `dialog` 外的网页操作期间开启，操作一做完就关（在等下载之前）。上传与读取文件同样拒绝凭据位置。
  - Electron 对转成下载与没有返回网页（204）的跳转都以 `ERR_FAILED` 拒绝、不发 `did-fail-load`，下载事件晚到：拒绝后最多等 1 秒看有无下载，没有且仍是同一次导航才报加载失败。附件网址不记成标签地址。
  - 写后红队第 1 轮（1 个 P0、7 个 P1，全部采纳）：附件地址被当作标签地址保存、休眠或重启后绕过审批重下（P0）；关标签后相邻标签漏登记、只读也建文件夹、取消后仍上传、迟到登记与工作进程退出后占用不释放、等下载期间截住选择框、204 被报成已打开。
  - 第 2 轮（4 个 P1，全部采纳后按停损收口）：停止的运行不再登记占用；拒绝写入时删掉为它新建的空文件夹；204 的延迟错误不记到新网页上；工作进程退出时收回 Main 自己发起的待批。
  - 接受的残留：用户停止运行后，网页因 Agent 之前的操作才开始的下载归用户、直接保存；工作区拒绝写入规则下，「下载」文件夹在 Chromium 清理中间文件前无法删除时会留下空文件夹。
- **持久化**（第 1 阶段写后红队修订）：
  - 文件只有几 KB，Main 的 `writeSync` 用临时文件 + `renameSync` 同步原子替换；不再有异步写入队列，也就不存在在途旧写入晚到、覆盖退出时最终快照的问题。
  - 防抖到期或 `close()` 时同步写；读出保存的记录之前不写，读完后若期间有变化再补写。
  - 写入失败由 Main 记日志并抛出：防抖路径吞掉、等下次变化再写；`clearBrowserData()` 照常清掉登录与缓存后如实报「浏览数据已清除，但标签记录没能删除」，避免界面显示成功而重启恢复旧地址。
  - `will-quit` 也调用 `close()`：收进托盘后从托盘退出时窗口没有关闭。
  - 删除会话：Main 在 `persistChange` 保存成功之后才调用 `closeSession`（与后台命令收尾同处），保存失败回滚时网页与标签仍在；`closeSession` 只防抖保存，重启读取时 `known()` 也会剔除已删除的会话。
  - 读取：文件不存在视为没有标签。读取或解析失败时把原文件改名为 `browser-tabs.json.bad` 保留，日志记一条，再从空开始，不直接覆盖可能可以恢复的记录。
- **读网页带登录**：
  - 主框架打开与每一跳跳转都先 `authorizeWeb`。页面自己加载的资源按浏览器规则带 Cookie，与右栏浏览器相同（见第 2 节取舍）。
  - 渲染窗口不清存储，避免误删登录；并发上限 2 保持不变。
- **读网页带登录（第 4 阶段实现修订，2026-12-21）**：
  - 分区由宿主的 `browserSession()` 给出，正在清除浏览数据时等清除完成。`networkFor` 改为共用同一次创建、代理套好才交出：读网页与网页可能同时第一次用到分区，原写法第二个调用方会在代理设好前拿到分区。
  - 隐藏渲染窗口补上 `disableDialogs`（第 0 步已证实隐藏网页的 `alert` 也会弹系统框，原实现漏了）；等分区期间已取消的不开窗口。
  - 已有「始终允许」网站规则继续适用：Agent 的 `navigate` 走同一类别，同一规则此前已允许带登录打开该网站，没有扩大权限。
  - 写后红队第 1 轮（2 个 P1、1 个 P2，全部采纳）：清除前开始、清除后才完成的读取把旧登录正文写回缓存（加缓存代号，跨代不写回）；隐藏渲染窗口在清除后仍运行、可能把存储写回（宿主 `beforeClear` 先调 `webRenderer.stop()`，进行中的渲染失败、窗口当场销毁后再清空分区）；设置页仍写着读网页不带登录。第 2 轮通过。
  - 接受的残留：清除前已发出、清除时已拿到响应的读取，这一次照常返回清除前的内容（不再进缓存）。

## 5. 真实行为验证计划

- **第 0 步：Windows 技术验证**（2026-12-21 已完成，Electron 45.3.2 官方包，私有桌面运行；一次性验证程序不进仓库）。
  - 结论 1（弹窗，**推翻原方案**）：
    - `disableDialogs: false` 时，`alert`、`confirm` 都会弹出系统对话框（`#32770`），**隐藏的网页也会弹**。CDP 收到 `Page.javascriptDialogOpening`（`hasBrowserHandler: true`），`Page.handleJavaScriptDialog` 能让页面拿到答复，但系统对话框留在屏幕上关不掉。
    - `prompt()` 在 Electron 中不受支持：不出框、不发事件，页面脚本停在调用处。
    - `disableDialogs: true` 时事件照发，但对话框已被自动答复（`confirm` 得到 false），CDP 来不及作答。
    - 用 `Page.addScriptToEvaluateOnNewDocument`（`runImmediately: true`）在主世界替换 `alert`、`confirm`、`prompt` 后，完全不出系统框，`confirm`、`prompt` 同步拿到预设答复。
    - 第 2 阶段改为注入方案，具体交互待用户确认后回填。
  - 结论 2：主框架第一次 `did-start-navigation` 后再 `attach`，加载约 0.76 秒照常完成；首屏脚本里的 `alert` 也能收到事件。
  - 结论 3：`DOM.setFileInputFiles` 对本机路径和 `\\wsl.localhost\ubuntu\…` 路径都可用；`Page.setInterceptFileChooserDialog` 能截住自定义按钮触发的选择框，`Page.fileChooserOpened` 给出 `backendNodeId` 和 `mode`；截住期间不出系统选择框。
  - 结论 4（下载）：
    - `will-download` 里 `setSavePath` 后立即 `pause()`，期间接收 0 字节；`resume()` 后完成，`cancel()` 后本机和 WSL 目录都不留中间文件。
    - 点击导航触发的下载同样进入 `will-download` 并带 `webContents`；中文文件名正确。
    - **下载到 WSL 路径时，Windows 的来源标记会变成可见的 `文件名:Zone.Identifier` 附属文件**，完成后需要删除；本机 NTFS 上它是隐藏的数据流，保留。
  - 结论 5：`net.request({ session, useSessionCookies: true, credentials: "include" })` 带上了分区 Cookie；默认会话与 `useSessionCookies: false` 都不带。
  1. `disableDialogs` 为 false 且 `Page.enable` 时：`alert`、`confirm`、`prompt` 是否只发 CDP 事件、不出原生框，`handleJavaScriptDialog` 能否答复；若仍出原生框，检查 `disableDialogs: true` 时 CDP 事件是否照发。同时验证：首次导航后再连接不阻塞加载；连接建立前弹出的对话框是什么结果。
  2. `DOM.setFileInputFiles` 对本机路径与 `\\wsl.localhost\…` 路径是否可用。
  3. `will-download` 中 `setSavePath` 到 UNC 路径、`pause`/`resume`/`cancel` 后有无残留。
  4. `net.request({ session })` 是否带上分区 Cookie。
- **自动化测试**：
  - `native-panels.test.mjs`：
    - 标签新建、切换、关闭，上限 5
    - 活网页上限 8 时休眠最久没用的，跳过显示中、忙、在下载的标签
    - 唤醒后按地址加载
    - 新窗口进新标签，满 5 个时同页打开
    - `browser-tabs.json` 的读、写、剪枝、清除、删会话
    - CDP 连接只建一次
  - `browser-agent.test.mjs`：
    - `tabs`、`new_tab`、`switch_tab`、`close_tab` 的结果与审批
    - 注入的 `confirm`/`prompt` 按预设答复、用一次后恢复默认；动作结果附带弹窗说明
    - `upload` 的路径校验、`setFileInputFiles`、拦截文件选择框
    - 下载完成与超时的结果
    - 已连接的网页仍开启 `DOM`、`Accessibility`（回归）
    - 空白标签的快照与操作返回「请先用 navigate 打开网页。」，且不连接 CDP
  - `web-fetch.test.mjs`、`web-render`：带分区时的请求参数；渲染不清存储。
  - `browser-agent-desktop.test.mjs`（真实 Main、worker 与 harness 假视图）：
    - 上传、下载、对话框按网页操作审批，只读档拒绝
    - 下载写入工作区「下载」，自动编辑不询问
    - 动作结束后网页延迟发起的下载仍走审批；运行结束后的下载归用户、不审批
    - 计划消息里 `navigate` 到附件地址的下载被取消
    - 读网页审批卡显示登录说明（断言渲染后的可见文字）
    - 登录前后、清除数据前后重读同一网址拿到的是新内容
    - 删会话、清除数据后标签记录消失；清除紧跟在进行中的写入之后，最终文件为空
    - `browser-tabs.json` 损坏时改名为 `.bad` 保留，从空开始
- **Windows 验收**：扩展 `verify-browser-agent-windows.mjs`，或新增 `verify-browser-plus-windows.mjs`，覆盖四个阶段的主流程，以及重启后恢复标签。
- **写后红队**：第一、第四阶段跨 Main、worker、渲染层，并改变分区登录的使用范围，写后各做一次 `ftl red-team --mode diff`；第二阶段改了 CDP 连接归属并向网页注入脚本，第三阶段把文件写进工作区、把工作区文件交给网页，同样做了（见第 4 节）。
