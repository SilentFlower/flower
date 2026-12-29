# 操作电脑（computer）

## Scenario: Agent 读取与操作桌面软件

### 1. Scope / Trigger

- 触发：改动 `computer-agent.mjs`、`computer-host.mjs`、`computer-helper/`（Go）、worker 的 `computerTool` 与 `nextComputers`、Main 的 `computerCall` / `computerOpen` / `submitRun` / `cancelRun` / `authorizeVerdict` 的第三个参数、`set-computer-use`、审批卡的 `computer` 分支，或升级 `@trycua/cua-driver`。
- 在 Windows x64 与 Mac 提供，默认关闭。Mac 只在 GitHub 的两种 Mac 机器（macOS 15）上用文本编辑验过截图、读取、填写与保存，没验过的见第 4 节。决定与实测见任务 `12-26-desktop-computer-use`。

### 2. Signatures

```js
computer({ action, window?, ref?, text?, key?, direction?, query?, risk?, at?, times?, every?, kind?, from?, to?, duration? })
// action 见 computerActions；risk 见 computerRisks；at 起的几项按截图位置操作（"x,y"），范围见 computerClicks 与 computerLimits，只给能看图的模型
createComputerDriver(fork) // → { call(method, args, timeout), kill(), dead() }；method：windows | read | act | web（web 仅 Windows）
createComputerAgent({ start, mac?, own, idle, jpeg, crop?, started?, ended?, time? }) // → { run(runId, input, gate, signal), stop(runId) }
// computer-host.mjs 的参数：flower-computer.exe 的路径。它按行收发 JSON：
//   { method: "press" | "choose" | "key", window, role, name, automationId, frame, text?, key?, clicked? } → { done? } | { opened? } | {} | { error }；{ method: "guard", window }
//   { method: "gesture", window, kind: "click" | "double" | "right" | "hold" | "drag", from, to, duration } // 屏幕像素；{} 表示不是网页类窗口，改走驱动
//   { method: "wake", window } → { restored?, asleep? }；{ method: "fill", window, role, name, automationId, frame, text } → { done } | { error }
// worker → Main：hostCall("web", { op: "computer", input, vision, session, workspaceId, requestId, runId })
// workbench.json：computerUse: { enabled }（没选过时开源版为 false）；state().computerUse = { enabled, available, missing }（missing：Mac 还缺的系统授权名）
// 内置插件 ui/plugins/computer（backend）；企业策略 builtins.disabled 停用、enabled 默认开启
```

### 3. Contracts

- **资格由 Main 在提交时定**（`submitRun` → `computerRuns`）：可用、开关打开、主会话或它的草稿、不是自动化、不是只读档、不是计划消息。worker 只按帧上的 `computer: true` 给工具；Main 每一步再查一次，途中切到只读立即不能用。
- **不把内容带进裁决请求**：`request` 只有 `category`、`app`（小写程序名）、`operation`、`sensitive`，它会交给企业扩展与审计。窗口标题、控件名、输入的文字只放 `card`。`tool-display.mjs` 的 `describeComputer` 同理只写动作与编号；它在校验参数之前运行，不像编号、地址与按键的值一律不写。
- **打开开关就是同意**（企业默认开启的由企业告知）：不逐个软件询问，自动编辑与完全访问都放行，只读档不给。用户的拒绝规则与企业的 `tool.call` 照常逐步裁决；被拒绝、或企业登记了 `tool.call` 时，`windows` 列表只给程序名、不给标题。
- **它是内置插件，开关以 Main 为准**：在「插件」页的内置功能里启停，启用前先出说明（启用即同意），启用后才有「设置 › 操作电脑」。停用不能只记在页面本机存储里：那样 AI 照样能操作。企业停用同时挡住 Main（`computerAvailable`）与界面。
- **四类动作每次确认**（`send`、`delete`、`pay`、`install`）：模型标的 `risk` 或 Main 按控件名命中其一就问，走 `forced`，完全访问也问、不能记住。顺序固定为：重读 → 审批 → 等用户停手 → 再重读 → 标题、选中项、输入框的值与控件都没变才派发。控件连同它所在那条记录的文字一起核对（只有一行时也要），不能只认名字或先后次序；分不清就不执行。
- **按截图位置操作**（画布、游戏、自绘界面）：
  - 位置只对模型最后看到的那张截图有效。基准只在截图交给模型时更新（`picture`）；动作前自己重读的那几张不算，否则窗口换了大小时第一次拒绝、原样再来一次就会点在新画面上。
  - 单击落在按钮、链接这类控件上时改按控件点，确认与核对都和 `ref` 一样，不能靠写位置绕过。拖动命中四类动作不限角色（「滑动付款」是滑块）。
  - 画布上的按钮读不到名字，只能靠模型标 `risk`；审批卡因此附这一处的截图（`crop`）。命中四类动作的不能连点。
  - 连点每一下都重新看过：换了大小、冒出要确认的按钮、用户插话或要用这个窗口，都停手并说明还差几下。
- **自己的窗口不列、不能操作**（`own`）：否则模型能替用户点审批卡上的「允许」。
- **最小化与被挡住的窗口照样能用**（Windows）：每次 `read` 前先 `wake`。最小化的不激活地还原到所有窗口后面，结果里向模型交代一次；这次运行结束（含停止、崩溃）时助手退出，把它收回最小化，原来是最大化的收回后仍记得。原来总在最前的一并恢复（沉到底会丢掉）。用户中途点开过的不收：监听前台切换，这次还原之后到过前台就算。等用户确认、用户停手之后都会重读，也就重新 `wake`。
- **浏览器窗口第一次读总是没有网页内容**，隔 0.3 秒再读才有，所以第一次读得快又没有网页内容时自动再读一次。「读得快」只算驱动读取的时间（`took`），不能把 `wake` 算进去：唤醒要 0.2～1 秒，算进去的话电脑一忙就不再读，模型只看到浏览器自己的按钮。
- **驱动先做，它因为窗口被挡住而拒绝时才换助手**（`ask` 的 `instead`）：单击、点控件、填写三处。画面没有恢复（`asleep`）时两边都不做，请用户露出一部分。
- **核对控件时页面按标题认，只忽略开头的未读数与「新消息」一类提示**（`fingerprints` 的 `notice`）：驱动把网页控件都挂在页面下，全算就一直点不了；全不算、只看网址，同一网址里换了客户就会点到新记录上。
- **按正中位置点之前核对那里没有别的能点的控件**（`middle`）：界面结构看不出谁盖着谁，正中可能被页面上固定的按钮（如「提交订单」）盖着，点下去是那一个，确认时看的却是这一个。
- **编号**：窗口编号按会话保留，下一轮照样认得；控件编号与截图随运行作废，控件编号不重用。
- **停止**：`cancelRun` 与终态同步调用 `computerAgent.stop(runId)`，直接结束子进程；每次等待之后都经 `live()` 再查。工作进程崩溃时没有终态，`onExit` 里要调 `close()`；终态可能没有运行编号，不能当成「全部停下」。
- **超时与崩溃**：结束子进程并作废窗口与控件编号，排在后面的调用不会照旧派发。动作已发出、之后读不回来时报告结果未知，不当作失败。
- **Mac 的系统授权**：读和操作要「辅助功能」，窗口标题与截图要「屏幕录制」，按主程序归属，驱动子进程不能用 `disclaim`。缺一项就整个不用（`computerCall` 直接说明缺哪项）；`grant-computer-use` 一次只要一项，两个系统框同时要会丢掉后一个。Mac 包是临时签名时，每次更新系统都当成新程序，要重新授权。
- **程序名**：Windows 是小写程序文件名（`excel.exe`），Mac 是小写应用名，跟着系统语言走（`微信`、`microsoft excel`）。拒绝规则、聊天软件与表格软件的名单、自己的窗口都按这个比。
- **工具串行**（`executionMode: "sequential"`）：运行时默认并行执行同一条回复里的调用。

### 4. 各类软件的写法（2026-12-26 实测，Cua Driver 0.86.0）

- 普通输入框（传统窗口、网页类窗口）用 `set_value`；网页类窗口后台不接受逐字打字。
- **网页内容（驱动标 `in_web_content`，Windows）不用驱动的点击**：它只按屏幕坐标投递，下拉选项在另一个弹出窗口里点不到；控件滚出可见范围时会点中那个位置上别的东西，都返回成功。改由 `flower-computer.exe` 触发控件自己的默认动作。没有默认动作的（输入框等）滚到可见处再点。
- **下拉框点开用驱动的点击、选选项用助手**：浏览器不在前台时不理会「展开」请求，只认点击；点开后的选项反过来只能由助手选。验收前先让浏览器失去激活。
- **网页里按键**（`key`，只限输入框、不含组合键）：先用驱动点一下输入框，再由助手把按键投递给窗口。浏览器失去激活后仍说焦点在原处、却丢掉按键，所以默认每次都先点。网页版聊天与写消息的框按回车算 `send`。
- **双击、右键、长按、拖动**在网页类窗口由助手直接给窗口投递鼠标消息，部分被挡也有效；驱动走系统的触控笔注入，起点被挡就不行。**按下前后都要防它跳到用户面前**（`calmly`）：浏览器内核收到按下时，发现自己没有激活就会激活自己，禁用窗口挡不住。先借它的线程把它设成激活的（只是它自己的记录），再按下；仍跳出来就在几毫秒内切回。拖动按实际经过的时间算位置：系统的短暂停顿不准，按步数走会慢近一倍、碰上超时。
- **用户正在用同一个浏览器的另一个窗口时**（`shared`，两个窗口同一个线程）：每次按下仍会闪 16～31 毫秒。点右键弹出的浏览器自带菜单会收走这个浏览器所有的按键，所以由助手收起（`dismiss`）并告诉模型换个办法。平时不收：菜单项在界面结构里，读得到、点得着。
- **手势做到一半上级进程没了**（停止、超时）：助手单独读输入才能马上知道，回到起点再松手。照着做完会替用户解锁或放下，中途松手也可能算滑到了。
- `window_bounds` 只随带截图的读取给出，换算屏幕位置要在同一次读取里做。
- `read` 默认只给网页内容，浏览器外壳（标签页、网址、书签）要用 `query` 才给：又长又涉及隐私。
- 助手必须关掉系统默认的自动取焦点（`put_AutoSetFocus(FALSE)`），否则每一步都把目标切到前台；关不掉就不提供。
- **驱动在网页类窗口里填写和滚动时会先禁用窗口**（约 5、50 毫秒，防它跳到前台），这时结束子进程，窗口就一直点不动。`act` 先用 `guard` 让助手记下窗口，子进程一没它就恢复；助手必须 `detached` 启动，否则会被系统一起杀掉（实测约一半来不及）。
- **网页类窗口被完全挡住时会停下画面**，读到的是旧内容。`wake` 让它恢复（2026-12-29 在 Edge、Cent Browser、Electron 上实测，约 30 毫秒）：
  - 浏览器内核在任务栏缩略图显示期间把被挡住的窗口也当作看得见，它靠窗口类名 `TaskListThumbnailWnd` 认（Chromium `native_window_occlusion_tracker_win.cc`）。助手放一个同名的 1 像素窗口，在屏幕外、不激活、不进任务栏。真的缩略图收起时它恢复原来的判断，所以每次读取前都要重新核对。
  - 是否停着看子窗口 `Chrome_RenderWidgetHostHWND`：停下时它被移走，不是隐藏，「找不到」就是停着。刚还原的窗口会先显示一下再停下，要等 250 毫秒再处理。
  - 驱动只看窗口有没有被盖住，画面恢复了仍标 `chromium_occluded_possibly_stale`：以 `wake` 的结果为准（`awake`），别的退化原因照旧提醒。
  - 不要把窗口提到前面、改成透明或移到屏幕外：前者盖住用户的窗口，后两者中途崩溃就恢复不了。
- 还原用 `SW_SHOWNOACTIVATE`，它会丢掉「还原后最大化」的标记：还原前记下，收回时用 `SetWindowPlacement` 写回。
- 选下拉框时选项列表会在屏幕上短暂出现（约半秒），窗口被挡住时也一样。
- **网页的文字与控件按画面顺序给模型**（`pageFlow`，取自驱动的文本树）：驱动分开给，看不出按钮属于哪一行。同名按钮按它前后的文字认，审批卡也写上前后文字；数目或编号对不上时退回分开列。
- 只截图时不重读界面：重读会作废模型手上的编号，随后的点击被驱动拒绝。
- **Excel、WPS 表格的格子不能用 `set_value`**：界面结构读回新值，表格其实没变。要点中、确认选中的就是它、再对窗口打字并回车。
- 写入后一律附新截图并写明「以截图为准」。
- 点击与按键的结果要写明「画面没变也可能已生效，不要重复」：实测模型会连点三次。
- 不带控件编号的打字会进当前焦点所在的地方，只有上面表格那条路能用。
- Mac 的角色名（`AXButton` 等）在读回来时换成 Windows 的叫法，后面的判断只写一遍。密码框只写在 `subrole` 里，所以读取走 `callTool`。
- Mac 的驱动把 `delete` 当成退格，向后删除是 `forwarddelete`；`set_value` 不认 `delivery_mode`，多带会被拒绝；同一软件开着几个窗口时后台按键会被拒绝，写值与点按钮不受影响。
- macOS 15 起第一次直接截屏系统会再问一次；驱动缺省发现没问过就跳过截图，系统永远不会问。`computer-host.mjs` 设 `CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1` 让系统弹出那次询问，不能去掉。
- 没验证过的：Mac 上最小化或被挡住的网页类窗口（没有助手，仍请用户露出来）；Mac 上按位置操作与拖动、用户自己授权与首次截屏询问的过程、Excel 格子的名字是不是地址（不是时会停在「没能确认选中」）、各软件的界面结构是否完整、写值后画面是否真的变。
- 只用后台方式（Windows）：真实桌面上边打字边采样，用别的软件时前台窗口与按键都不受影响。程序刚打开、用户还没碰过键盘鼠标时，系统允许它切一次前台，测试要把这种情况算进去。

### 5. 打包

- 驱动把 DLL 路径直接交给系统加载，读不了 `app.asar`：`@trycua` 与 `@ubjs` 整个放在归档外，`computer-host.mjs` 从 `app.asar.unpacked` 导入。Mac 包只带本架构的一份。
- `testing/verify-macos-release.mjs` 在 GitHub 的 Mac 机器上用安装包里的驱动列窗口（必须通过）；给了授权时再用文本编辑实测读取、截图、填写与保存。
- `package-windows.mjs` 用 `buildComputerHelper` 把助手编译到 `resources/computer/flower-computer.exe`（windows/amd64），`release-windows.mjs` 要求载荷带它，`verify-release-windows.ps1` 核对它接得上系统服务。开发环境先跑 `npm run build:computer-helper -w @flower-ai/flower-desktop`。Mac 不带：驱动在 Mac 上本来就直接触发控件。
- 版本写死；升级后要在真实 Windows 上重跑读取、填写、Excel 逐格与停止。不装它的可选识别扩展（AGPL）。

### 6. Tests

- `testing/computer-agent.test.mjs`：假驱动下的列表、裁决、确认、停止、表格写法、网页的点击与下拉、内容顺序与子进程；按位置操作的换算、截图基准、改按控件点、连点停手。
- `computer-helper/match_test.go`（`go test`）：按位置与名字认控件、按文字认选项；接系统的部分只能在 Windows 上实测。
- `testing/computer-agent-desktop.test.mjs`：真实 Main 与 worker，审批卡、规则、审计载荷、计划与只读、企业策略。`launchDesktop(root, { computer, mac })` 代替驱动子进程，`mac` 给出两项授权的状态并按 Mac 启动。
- `testing/verify-steer-computer-windows.mjs`：安装包里的画布手势（`fixtures/canvas-gestures.html` 把收到的真实事件写进标题）、插话与后台命令。
- `testing/verify-computer-background-windows.mjs`：安装包操作被工作台完全挡住、最小化的浏览器窗口，结果看页面自己写在标题里的事实。
- 实机验收放在私有桌面（`flower-ui-private-desktop.py`）：驱动只看得到那个桌面上的窗口，不弹到用户屏幕、不碰用户的软件。它没有前台窗口，验证不了「不抢前台」，那一项要在真实桌面上采样，先征得用户同意。
