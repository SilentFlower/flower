# 内置浏览器宿主

## Scenario: 右栏内置浏览器的宿主（分区、标签、连接、弹窗、下载）

### 1. Scope / Trigger

- 触发：改动 `native-panels.mjs` 的网页部分（分区、标签与休眠、新窗口、CDP 连接与弹窗注入、下载、标签记录、清除数据）、Main 的 `browser-tab` / `browser-dialog` / `browser-download` / `clear-browser-data` / `browser-tabs.json` 的读写 / 下载文件夹 / 会话切换、删除与退出对网页的处理、渲染层 `ui/native-panels.js` 的按会话状态、标签条、提示条与下载条，`ui/workspace-panel.js` 的 `revealBrowser`，设置「联网」的「内置浏览器」。Agent 怎样操作网页见 [Agent 操作右栏浏览器](./browser-agent.md)。
- 为什么要 code-spec：跨 Main 与渲染层，有持久分区、注入网页的脚本、写进工作区的下载与标签记录文件，并改变会话切换、删除与退出时右栏浏览器的生命周期。决定见 `.trellis/tasks/archive/2026-12/12-21-desktop-browser-plus/prd.md`（D1、D3、D4、D6）。

### 2. Signatures

```js
// native-panels.mjs
export const browserTabLimit = 5     // 每个会话的标签数
export const browserLiveLimit = 8    // 全应用同时在内存的网页数，超出时后台标签休眠
export function webAddress(value, explicit?)   // HTTP/HTTPS、不带账号密码；没写协议时补 https://
createNativePanelHost({ window, current, associate, send, proxy, electron, store, known, downloadFolder, beforeClear })
  // store: { read(): Promise<object|undefined>, writeSync(value) }；known(sessionId) → 会话仍存在
  // downloadFolder(sessionId) → { directory, label? } | undefined（label 为结果里显示的相对位置）
  // beforeClear() 清空分区前停下也用该分区的读网页隐藏窗口（Main 传 webRenderer.stop）
  // → { setProxy, browserSession() → Promise<分区>, terminal*, browserNavigate, browserAction, browserTab(session, "new"|"switch"|"close", tab?),
  //     browserDialog(session, accept, text?), browserDownload(session, id, "cancel"|"reveal"), browserBounds,
  //     agentPage(session, owner?), agentTabs, agentTab(session, op, tab?, url?, owner?), agentBusy, agentLoad,
  //     agentDialog(record, accept, text, origin), switchSession, closeSession, clearBrowserData, close }
  // owner（运行占用）：{ active(): boolean, planned: boolean, readOnly(): boolean, authorize(path, signal) → "allow"|"deny"|"read" }
  // 网页记录：record.cdp = { send(method, params), close() } | undefined；record.dialogs、record.downloads 各留最近 10 条；
  //   record.preset 下次答复；record.chooser 截住的文件选择框
// browser-tabs.json（资料目录 local-workbench 下）
{ version: 1, sessions: { [sessionId]: { active: "t2", tabs: [{ id: "t1", url, title }] } } }
// Main 传入 electron: async () => ({ session: electronSession, WebContentsView, shell })，不在运行时 import("electron")
// preload
clearBrowserData() / browserTab(session, op, tab?) / browserDialog(session, accept, text?) / browserDownload(session, id, op)
// 事件：url 等字段描述当前标签；tabs 为整个标签表
{ kind: "native-panel", panel: "browser", type: "state", session, tab, url, loading, canGoBack, canGoForward, error, agent,
  dialog: { at, type: "alert"|"confirm"|"prompt", message, accept, text?, auto? } | null,
  preset: { id, origin, accept: true, text? } | null,
  tabs: [{ id, title, url, active, sleeping, loading, agent }] }
{ kind: "native-panel", panel: "browser", type: "download", session, id, name, received, total,
  state: "progressing"|"completed"|"cancelled"|"interrupted", waiting?, reason?: "planned"|"read"|"denied"|"folder" }
{ kind: "native-panel", panel: "browser", type: "reveal", session }
```

### 3. Contracts

- 分区：`persist:flower-browser`，全应用共用，Cookie 与存储跨会话、跨重启保存；权限请求、屏幕共享一律拒绝，只放行 HTTP/HTTPS 与页内 `about:blank`/`data:`/`blob:` 子资源；首次创建时套用代理，之后经 `setProxy` 同步；同时第一次用到时共用同一次创建，代理套好才交出分区，第一个请求不会绕过代理。读网页（`read_web_page` 的请求与脚本渲染）经 `browserSession()` 用这个分区、带登录，清除期间等清除完成，见「联网：读取网页」。
- 标签与网页：每个会话一张标签表（键为会话 ID，未选工作区的首页为空字符串），编号 `t1…` 在会话内递增不复用；标签有网页时是一个 `WebContentsView`（`devTools: false`、`backgroundThrottling: false`、`disableDialogs`），休眠或空白时没有。只有 `bounds.session` 的当前标签可见，显示即更新 `lastUsed`；其他网页 `setVisible(false)` 并保持最近一次显示的尺寸（从未显示过时 1280×800），Agent 在后台取到的快照与截图和显示时一致。
- 生命周期：`switchSession()` 结束终端并隐藏网页，不关闭。新建网页前活网页满 `browserLiveLimit` 时，`lastUsed` 最早、不在显示、没有进行中 Agent 操作也没有进行中下载的标签休眠：关闭网页，保留地址与标题，推送 `sleeping: true`；切回、`reload` 或 Agent 用到时按地址重新加载，并发唤醒共用同一次加载。新开标签满 `browserTabLimit` 时报错。`close()` 在窗口关闭、页面进程结束与 `will-quit`（收进托盘后从托盘退出时窗口没关）时取消进行中的下载、关闭全部网页，标签转为休眠，同步保存标签记录，不清空分区。
- 加载结果：失败以 `did-fail-load`（主框架、非 -3）记下。`loadURL` 被新跳转取代（-3）不算失败；网址转成下载、或没有返回网页（如 204）时 Electron 以 `ERR_FAILED` 拒绝且不发 `did-fail-load`，下载事件晚于拒绝：最多等 1 秒，期间开始了下载就不算失败，否则仍是同一次导航（`navigation` 序号与 `requested` 都没变）才记「网页未能加载，请检查网址和连接。」。
- CDP 连接归宿主：每个网页一条，主框架第一次 `did-start-navigation` 到 HTTP/HTTPS 时 `attach("1.3")`，不等待依次发出 `Page.enable` 与注入脚本（赶在第一个文档之前生效）；空白标签不连接（网页进程尚未建立，命令会一直等待）。`DOM`、`Accessibility` 第一次用到时开启，失败下次重试；每条命令最多 15 秒。连接没建好或 `detach` 后 `record.cdp` 为空，网页照常浏览，下次打开网址重连；`close()` 只断开自己这条连接，不动已接上的新连接。`Page.fileChooserOpened` 记到 `record.chooser`（截住只在 Agent 网页操作期间开启，见 Agent 篇）。
- 网页弹窗（D6）：保留 `disableDialogs`，注入脚本在主世界替换 `alert`、`confirm`、`prompt`，不出系统框：`confirm`、`prompt` 按下次答复立即作答（默认取消），再经保存下来的原生 `alert` 发出 `⁣flower-dialog⁣` + JSON 回报，宿主从 `Page.javascriptDialogOpening` 读取；不带标记的是没被替换的框架（跨源子框架、`srcdoc`、自改 `alert` 的网页）里被自动取消的原生框，记 `auto: true`。
  - 下次答复带递增 `id` 与批准时的 `origin`，存在顶层文档上：同源框架共用、每个 `id` 只用一次；别的网站的文档不写入也不作答，宿主在跨站 `did-navigate` 时清掉。
  - 设定、用掉后的重置、跨站清除按网页排队，回报只清掉 `id` 相同的答复；注入先加新脚本再删旧的（后注册的后运行），注册成功才记为当前答复，重置失败即断开连接让旧脚本失效。
- 下载（D1）：`will-download` 当场 `setSavePath`（不弹保存框）。位置由 Main 的 `downloadFolder` 给出：会话（含草稿）存工作区「下载」，首页存系统下载文件夹；不是标签发起的、没有位置的一律 `preventDefault`。
  - 文件名去掉路径与 Windows 非法字符、结尾的点与空格，设备名前加「_」，超过 120 字保留扩展名截短；重名（含进行中的同名下载）加「 (2)」「 (3)」…。只建「下载」这一层（工作区不在了不重建），建不出来记 `folder`。
  - 归属按标签上的运行占用：`agentPage`、`agentTab` 只登记仍在进行（`active()`）的运行，Agent 关标签后切到的相邻标签、占用标签打开的新窗口标签同样归它；下载时运行已停止（结束、取消中、工作进程退出）则标签归用户。归 Agent 的下载：计划消息记 `planned`、只读会话记 `read`，都在建文件夹前取消；其余先 `pause()`，经 `authorize`（Main 的工作区写入审批，每次新审批编号）后 `resume()`，否则取消并记 `denied`/`read`；未获准时为它新建的空「下载」文件夹删掉。归用户的下载直接保存，不审批。
  - 网址转成下载时网页不变：`requested` 退回已提交的网址，空白标签清掉标签地址并保存，休眠与重启后不会再次请求附件。
  - 进度合并 250 毫秒推送，开始、等待审批与结束立即推送。存到 WSL 目录（`\\wsl$`、`\\wsl.localhost`）下完后删掉 Windows 来源标记变成的可见「文件名:Zone.Identifier」；本机磁盘上它是隐藏数据流，保留。`browserDownload` 的 `cancel` 也撤回等待中的审批（不记成未经批准），`reveal` 只对下完的文件 `shell.showItemInFolder`。全应用留最近 50 个，进行中的不删。
- 新窗口：`setWindowOpenHandler` 对 HTTP/HTTPS 地址在来源标签右边新开标签并切过去（满 5 个时在来源标签 `loadURL`），在来源网页记 `opened = 新标签编号`，返回 `deny`。
- 清除：`clearBrowserData()` 先读出标签记录，关闭全部网页、清空标签表并给这些会话推送空状态（`url: ""`、`tabs: []`），同步写入空记录；等网页进程解除绑定、`beforeClear()` 停下读网页的隐藏窗口后 `closeAllConnections`、`clearStorageData`、`clearAuthCache`、`clearCache`；进行中的新建网页等清除完成再建。登录与缓存照常清掉，记录写不进时报「浏览数据已清除，但标签记录没能删除：…」。
- 标签记录 `browser-tabs.json`：第一次用到浏览器（显示、导航、Agent、删除会话）时读出，地址过 `webAddress(url, true)`、每会话最多 5 个、`known()` 为假的会话丢弃，全部休眠；只存打开过地址的标签。标签变化后防抖 1 秒、`close()` 时同步原子写（临时文件 + `renameSync`，只有几 KB，不存在在途旧写入晚到覆盖）；读出之前不写。读不出时改名 `.bad` 保留并从空开始。删除会话：Main 在 `persistChange` 成功后才 `closeSession`（保存失败回滚时网页与标签仍在），它先读出记录再保存，文件里不留已删除会话的网址。
- Main：工作进程退出时 `dismissApprovals()`，Main 自己发起的待批（如网页下载）一并按拒绝收回。
- 渲染层：`ui/native-panels.js` 按会话缓存最近的状态与下载，切回会话时直接显示；地址栏上方是标签条（`#native-browser-tabs`：标题、×、「＋」`#native-browser-new-tab`，休眠标签变淡），换标签时地址栏换成新标签地址；`agent` 为真时在工具条下显示「Agent 正在操作这个网页」（`#native-browser-agent`），网页不锁定。
  - 对话框提示条（`#native-browser-dialog`）：写明内容与已按什么处理，被取消的确认框、输入框给「下次确定」（输入框可填文字，留空用网页默认值），有下次答复时显示它与「恢复取消」；× 按会话记下关掉时的 `at`，之后的新对话框照常显示。
  - 下载条（`#native-browser-downloads`）：会话最近 3 个，写进度、等待批准、完成大小或取消原因；进行中可「取消」，下完可「打开文件夹」，结束的可从列表移除。
  - `reveal` 只在该会话正被查看、没有在编辑文件、不在管理页时把右栏切到「浏览器」，`display(true, false)` 不移动焦点。
- 设置 › 联网「内置浏览器」：说明与「清除浏览数据」按钮（`#web-browser-clear`，先确认，结果写在 `#web-browser-status`）。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 地址栏输入的不是 HTTP/HTTPS 或带账号密码；主框架跳到别的协议 | 「请输入 HTTP 或 HTTPS 网页地址。」/ 网页错误「浏览器只打开 HTTP 或 HTTPS 地址。」 |
| 加载失败（`did-fail-load`，或没有返回网页也没有下载） | 网页错误「网页未能加载，请检查网址和连接。」 |
| 网页打开了但 CDP 连接没建好 / 设定答复时没有连接 | 「这个网页暂时无法操作，请刷新网页后重试。」/「这个网页暂时无法设定对话框答复，请刷新后重试。」 |
| 界面传入的答复无效；输入框文字超过 1000 字 | 「对话框答复无效。」/「输入框文字不超过 1000 字。」 |
| 审批期间网页跳到了别的网站 | 「网页已跳到别的网站，没有设定对话框答复，请重新设定。」 |
| CDP 命令 15 秒没有回应 | 「网页没有响应，请稍后重试。」 |
| 新开标签时会话已有 5 个 / 编号不存在 | 「每个会话最多 5 个标签，请先关闭不用的标签。」/「没有标签 tN。」 |
| 下载条操作的编号不在列表或不属于该会话 / 对没下完的打开文件夹 | 「这个下载已不在列表中。」/「下载操作无效。」 |
| 下载文件夹建不出来或同名超过 999 个 | 下载 `interrupted`、`reason: "folder"` |
| 非当前会话调用界面入口 | 「工作区已切换，请重新打开工具。」 |

### 5. Scenarios and Examples

- Normal：会话甲在后台照常操作自己的网页，乙打开同一网站时已登录；Cookie 写入持久分区，重启后仍在。重启后标签恢复为休眠，显示时只加载当前标签。
- Normal：用户点网页里的下载链接，文件存进工作区「下载」，下载条显示进度与完成，可打开所在文件夹；Agent 的运行结束后网页再发起的下载同样直接保存。
- Incorrect：在 `native-panels.mjs` 里运行时 `import("electron")` 取 `WebContentsView`。测试替身（`desktop-harness.mjs`）只在加载 `main.mjs` 期间挂着替换钩子，之后的动态导入找不到 `electron` 包。Correct：Main 把 `session`、`WebContentsView`、`shell` 经 `electron` 选项传入。
- Incorrect：网页弹窗用 `disableDialogs: false` 加 `Page.handleJavaScriptDialog` 作答（系统框连隐藏网页也弹，作答后残留；Electron 不支持 `prompt()`），或用 `Runtime.addBinding` 回报（不开 `Runtime` 时新文档、子框架与跨站跳转后绑定丢失；开 `Runtime` 会被反爬检测识别，并让控制台对象常驻）。Correct：注入替换并经原生 `alert` 带标记回报（2026-12-21 Windows 实测）。
- Incorrect：下次答复只存每个框架自己的 `window`、回报只带「用过」。同源子框架会各用一次；晚到的回报会清掉新设的答复。Correct：存在顶层、带 `id`，宿主按 `id` 排队清除。
- Incorrect：`loadURL` 拒绝就记加载失败（附件网址被报成失败），或一律吞掉（204 被报成已打开）；把 `requested` 当作标签地址保存（空白标签打开附件后，休眠或重启再唤醒会绕过审批重新下载）。Correct：见「加载结果」与「下载」。

### 6. Tests Required

用例本身是覆盖范围的真源；改动对应行为时同步改这些文件：
- `testing/native-panels.test.mjs`：分区与网页选项、按会话标签的显示/切换/上限/休眠/唤醒、新窗口进新标签、标签记录的读写/剪枝/退出保存/删除会话、清除数据；CDP 连接与重连，注入脚本在 `vm` 里的真实作答；下载的位置、命名、运行占用与审批、计划与只读、停止后归用户、空文件夹清理、下载条操作、不休眠与退出取消，附件网址与 204 的加载结果。
- `testing/browser-agent-desktop.test.mjs`：真实 Main 的下载文件夹、写入审批、运行结束后的下载。
- Windows `verify-browser-agent-windows.mjs`：见 windows-verification-scenarios.md「内置浏览器」。
