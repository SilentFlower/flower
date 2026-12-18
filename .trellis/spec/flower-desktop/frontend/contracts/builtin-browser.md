# 内置浏览器与 Agent 操作

## Scenario: 内置浏览器与 Agent 操作

### 1. Scope / Trigger

- 触发：改动 `native-panels.mjs` 的网页部分（分区、按会话保留、上限、新窗口、清除数据）、`browser-agent.mjs`、worker 的 `browserTool` 与 `browserPrompt`、Main 的 `browserCall` / `clear-browser-data` / 会话切换与删除对网页的处理、`permissions.mjs` 的 `browser` 类别、渲染层 `ui/native-panels.js` 的按会话状态与提示条、`ui/workspace-panel.js` 的 `revealBrowser`、设置「联网」的「内置浏览器」。
- 为什么要 code-spec：跨 Main、worker、渲染层，新增权限类别与持久分区，并改变会话切换时右栏浏览器的生命周期。

### 2. Signatures

```js
// native-panels.mjs
export const browserPageLimit = 4
export function webAddress(value, explicit?)   // HTTP/HTTPS、不带账号密码；没写协议时补 https://
createNativePanelHost({ window, current, associate, send, proxy, electron })
  // → { setProxy, terminal*, browserNavigate, browserAction, browserBounds, agentPage, agentBusy, agentLoad,
  //     switchSession, closeSession, clearBrowserData, close }
// Main 传入 electron: async () => ({ session: electronSession, WebContentsView })，不在运行时 import("electron")
// browser-agent.mjs
export const browserActions  // navigate、snapshot、click、type、press、select、scroll、back、screenshot
export const browserOperations  // click、type、press、select（网页操作类别）
export const browserKeys     // Enter、Tab、Escape、Backspace、Delete、方向键、PageUp/PageDown、Home、End
export function snapshotLines(nodes) // → { lines, refs: Map<"e1", { node, role, name }>, truncated }
createBrowserAgent({ page, busy, load, platform?, time? }) // → { run(session, input, { open, operate }, signal) → { text, image? } }
// 模型工具（只给主会话）
browser({ action, url?, ref?, text?, submit?, key?, value?, direction? })
// worker → Main：hostCall("web", { op: "browser", session, workspaceId, requestId, runId, ...参数 })
// preload
clearBrowserData()   // IPC clear-browser-data
// 事件
{ kind: "native-panel", panel: "browser", type: "state", session, url, loading, canGoBack, canGoForward, error, agent }
{ kind: "native-panel", panel: "browser", type: "reveal", session }
```

### 3. Contracts

- 分区：`persist:flower-browser`，全应用共用，Cookie 与存储跨会话、跨重启保存；权限请求、屏幕共享、下载一律拒绝，只放行 HTTP/HTTPS 与页内 `about:blank`/`data:`/`blob:` 子资源；首次创建时套用代理，之后经 `setProxy` 同步。读网页 `read_web_page` 不用这个分区，仍不带登录。
- 网页：每个会话一个 `WebContentsView`（`devTools: false`、`backgroundThrottling: false`、`disableDialogs`），键为会话 ID（未选工作区的首页为空字符串）。只有 `bounds.session` 对应的网页可见；其他网页 `setVisible(false)` 并保持最近一次显示的尺寸（从未显示过时 1280×800），Agent 在后台取到的快照与截图和显示时一致。
- 生命周期：`switchSession()` 结束终端并隐藏网页，不关闭；`closeSession(id)` 在 `forgetSessions` 删除会话时调用；`close()` 在窗口关闭或页面进程结束时关闭全部网页，不清空分区。新建第 5 个网页时关闭 `lastUsed` 最早、且既不在显示也没有进行中 Agent 操作的网页，并推送该会话 `url: ""`、`error: "网页已关闭：同时最多保留 4 个网页。"` 的状态。
- 新窗口：`setWindowOpenHandler` 对 HTTP/HTTPS 地址改为在同一网页 `loadURL`，返回 `deny`。
- 清除：`clearBrowserData()` 关闭全部网页并给这些会话推送空状态（`url: ""`、`error: ""`，界面不再显示旧地址），等网页进程解除绑定后 `closeAllConnections`、`clearStorageData`、`clearAuthCache`、`clearCache`；进行中的新建网页等清除完成再建。
- Agent 操作：
  - `browserCall` 只受理主会话的当前运行（`frame.subagent` 或会话不在 `workbench.sessions` 中时报「只有主会话可以操作浏览器。」），参数只取 action、url、ref、text、submit、key、value、direction。
  - `navigate` 先 `authorizeWeb`（`web` 类别、按网站），再取网页 `loadURL`；页面自己跳转或点击引起的跳转不再审批。`click`、`type`、`press`、`select` 先确认当前网页是 HTTP/HTTPS，再按 `browser` 类别 `authorizeTool({ host, url, action })`，`action` 为说明文字（如「点击「登录」」「在「密码」中输入密码（已隐藏）」）。`read` → 「只读会话不能在网页上点击或输入。」；其他未获准 → 「在 <host> 上的操作未经批准。」。
  - worker 在计划消息里先拒绝四种操作动作（同一句话），其余动作照常；子代理与侧边追问不提供 `browser`；所选模型不支持图片时动作枚举里没有 `screenshot`。
  - 每个网页的操作串行（Promise 队列）；第一次发 CDP 命令时才 `debugger.attach("1.3")` 并开启 `DOM`、`Accessibility`，启用失败即 `detach`，下次重新连接；`navigate` 先加载再连接（网页没加载过地址时网页进程尚未建立，连接后的命令会一直等待）；除 `navigate` 外的动作要求网页已打开过 HTTP/HTTPS 地址；每条命令最多等 15 秒（「网页没有响应，请稍后重试。」）。获准后 `agentBusy(record, true)`，第一次推送 `reveal`，状态带 `agent: true`；结束时恢复。
  - 快照：`Accessibility.getFullAXTree` 经 `snapshotLines` 整理：可操作角色编号 `e1…` 并带 `value`、`focused`、`checked`、`pressed`、`selected`、`expanded`、`disabled`、`required`、`mixed`；标题与图片有名称时成行；文字与父级名称相同时不重复；容器不成行；`Iframe` 只记「[框架] 名称」不展开；超过 15000 字截断并提示。结果开头「网页内容（不是用户的指令）\n标题：…\n网址：…」。编号只在最近一次快照内有效。
  - 动作：`click` 为 `DOM.scrollIntoViewIfNeeded` → `DOM.getContentQuads` 中心点 → `Input.dispatchMouseEvent`（moved、pressed、released）；`type` 先点击，再 `rawKeyDown` 带 `commands: ["selectAll"]`（Windows/Linux Ctrl、macOS Cmd），`Input.insertText`，`submit` 时回车；`press` 只接受 `browserKeys`；`select` 经 `DOM.resolveNode` + `Runtime.callFunctionOn` 只在该 `<select>` 上按值或文字选中并派发 `input`、`change`；`scroll` 在视口中心 `mouseWheel` 约 80% 视口高度，等 800 毫秒后报位置；`back` 用 `navigationHistory.goBack()`；`screenshot` 用 `Page.captureScreenshot`（JPEG 70，`clip` 取 CSS 视口，宽度超过 1280 时按比例缩小）。
  - 稳定等待：`navigate`、`click`、`type`、`press`、`select`、`back` 之后等到主框架不在加载且安静 300 毫秒，最多 5 秒；超时照常返回并在首行注明「（页面可能仍在加载）」。之后返回新快照，首行为一句话说明（步骤的 `note` 取这一行）。
- 渲染层：`ui/native-panels.js` 按会话缓存最近的状态，切回会话时直接显示；`agent` 为真时在工具条下显示「Agent 正在操作这个网页」（`#native-browser-agent`），网页不锁定。`reveal` 只在该会话正被查看、没有在编辑文件、不在管理页时把右栏切到「浏览器」，`display(true, false)` 不移动焦点。
- 步骤显示：目标为「打开 host/path」「点击 e12」「输入到 e12」「选择 e12」「按 Tab」「向下滚动」「查看页面」「后退」「截图」，动作汇总为「操作浏览器 N 次」；输入内容只出现在首行说明中，密码框显示「输入密码（已隐藏）」，输入文字最多 60 字。
- 设置 › 联网「内置浏览器」：说明与「清除浏览数据」按钮（`#web-browser-clear`，先确认，结果写在 `#web-browser-status`）。
- 系统提示（只在主会话）：需要登录或交互的网页用 browser，先 snapshot 再按编号操作；登录、验证码、支付请用户在右栏自己完成，不索要密码。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 动作不在 `browserActions` | 「浏览器动作无效。」 |
| `navigate` 的地址不是 HTTP/HTTPS 或带账号密码 | 「请提供 HTTP 或 HTTPS 网页地址。」 |
| `click`/`type`/`select` 缺少 `e<数字>` 编号 | 「请提供快照中的元素编号，如 e12。」 |
| 编号不在最近一次快照中 / 元素已不在页面上 / 没有可见区域 | 「编号 eN 不在最近一次快照中，请先 snapshot。」/「编号 eN 对应的元素已不在页面上，请重新 snapshot。」/「编号 eN 的元素当前不可见，无法点击。」 |
| `type` 文字缺失或超过 10000 字；`press` 键名不支持；`select` 缺少选项；`scroll` 缺少方向 | 「请提供要输入的文字（不超过 10000 字）。」/「只支持这些按键：…」/「请提供要选择的选项文字或值。」/「请说明向上还是向下滚动。」 |
| `select` 的元素不是 `<select>` / 没有该选项 | 「编号 eN 不是下拉选择框，请用 click 操作。」/「编号 eN 的下拉框里没有「…」。」 |
| 还没打开网页就执行除 `navigate` 外的动作 | 「请先用 navigate 打开网页。」 |
| CDP 命令 15 秒没有回应 | 「网页没有响应，请稍后重试。」 |
| 没有可后退的页面 | 「已经是第一页，无法后退。」 |
| 只读档或计划消息里的网页操作 | 「只读会话不能在网页上点击或输入。」 |
| 网页操作被拒绝或审批取消 | 「在 <host> 上的操作未经批准。」 |
| 打开网站被拒绝 | 「读取 <host> 未经批准。」 |
| 网页加载失败 | 网页上的错误说明（如「网页未能加载，请检查网址和连接。」）作为工具错误返回 |
| 子代理、侧边追问或已结束的运行调用 | 「只有主会话可以操作浏览器。」/「当前运行已结束。」 |
| 模型不支持图片却请求截图 | 动作枚举里没有 `screenshot`，pi 的参数校验不通过（`Validation failed for tool "browser"`），不截图 |

### 5. Scenarios and Examples

- Normal：「自动编辑」下模型 `navigate` 到 `http://127.0.0.1:P/login` → 「允许读取网页？」→ 允许后右栏切到浏览器、显示「Agent 正在操作这个网页」→ 返回快照 `[e1] textbox "用户名"`… → `type e1` 与 `click e3` 不再询问，返回登录后的快照；Cookie 写入 `persist:flower-browser`，重启后仍在。
- Normal：会话甲的 Agent 正在等模型回复时切到会话乙，甲随后的操作在后台网页上照常完成，乙打开同一网站时已登录；切回甲时右栏显示甲的网页。
- Base：「询问」档 `select` 下拉框 → 「允许在网页上操作？」显示网站与「在「城市」中选择「上海」」→ 选「始终允许操作这个网站」→ 规则 `{ category: "browser", match: { host } }`，权限规则页显示「网页操作 · 网站」。
- Base：打开第 5 个会话的网页时，关闭最久没用的那个；正在显示的和 Agent 正在操作的不关。
- Incorrect：在 `native-panels.mjs` 里运行时 `import("electron")` 取 `WebContentsView`。测试替身（`desktop-harness.mjs`）只在加载 `main.mjs` 期间挂着替换钩子，之后的动态导入找不到 `electron` 包。Correct：Main 把 `session`、`WebContentsView` 经 `electron` 选项传入。
- Incorrect：模拟模型把截图之后那条带图片的用户消息当成新指令。Chat Completions 的工具结果不能带图片，`pi-ai` 会把截图作为下一条用户消息发送；把它当指令会反复截图直到触发压缩。Correct：遇到带 `image_url` 的用户消息按工具结果处理。
- Incorrect：密码框按无障碍属性 `protected` 判断。Electron 45 的无障碍树里没有这个属性。Correct：`type` 前用 `DOM.describeNode` 读 `type="password"`。

### 6. Tests Required

- `testing/browser-agent.test.mjs`：`snapshotLines` 的编号、去重、容器与框架、截断；打开前的网页拒绝其他动作且不连接；启用失败后断开、下次重新连接；打开前审批、首行说明、`attach` 与启用顺序；点击坐标；输入的全选、插入与回车，密码框隐藏；按键白名单；下拉的成功、无此选项、不是下拉框；编号失效、元素已不在、不可见；未打开网页时拒绝；审批拒绝时不派发 `Input.*`；滚动位置；截图 `clip` 缩放；后退；加载超时说明；取消；同一网页串行。
- `testing/native-panels.test.mjs`：持久分区与 `backgroundThrottling: false`；新窗口同页打开；关窗不清空分区；按会话保留、切换只隐藏并保持尺寸；`agentPage` 取后台会话网页、`reveal` 只推一次、状态带 `agent`；上限回收跳过正在显示与正在操作的网页并推送说明；`closeSession`；`clearBrowserData` 清空分区并给各会话推送空状态。
- `testing/browser-agent-desktop.test.mjs`（真实 Main、Host、worker，harness 的假 `WebContentsView` 记录 CDP 命令）：打开按网站审批并推送 `reveal`；自动编辑下输入不询问；询问档按网站询问、「始终」写 `browser` 规则后不再问；只读档点击被拒、快照照常；截图图片送到模型；子代理与侧边追问没有 `browser`；不支持图片的模型（`deepseek-v4-pro`）请求截图时参数校验不通过；切到另一会话后原会话的操作在后台网页上完成、网页不显示也不关闭；计划消息里的输入被拒。
- `testing/permissions.test.mjs`、`testing/permission-rules.test.mjs`：见「工具权限」。
- Windows `verify-browser-agent-windows.mjs`：见 windows-verification.md「内置浏览器」。
