# 操作电脑（computer）

## Scenario: Agent 读取与操作桌面软件

### 1. Scope / Trigger

- 触发：改动 `computer-agent.mjs`、`computer-host.mjs`、worker 的 `computerTool` 与 `nextComputers`、Main 的 `computerCall` / `computerOpen` / `submitRun` / `cancelRun` / `authorizeVerdict` 的第三个参数、`set-computer-use`、审批卡的 `computer` 分支，或升级 `@trycua/cua-driver`。
- 在 Windows x64 与 Mac（arm64、x64）提供，默认关闭。Mac 只在 GitHub 的两种 Mac 机器（macOS 15）上用文本编辑验过截图、读取、填写与保存，没验过的见第 4 节末尾。决定与实测见 `.trellis/tasks/` 下的 `12-26-desktop-computer-use/design.md`。

### 2. Signatures

```js
computer({ action, window?, ref?, text?, key?, direction?, query?, risk? }) // action 见 computerActions；risk 见 computerRisks
createComputerDriver(fork) // → { call(method, args, timeout), kill(), dead() }；method：windows | read | act
createComputerAgent({ start, mac?, own, idle, jpeg, started?, ended?, time? }) // → { run(runId, input, gate, signal), stop(runId) }
// worker → Main：hostCall("web", { op: "computer", input, vision, session, workspaceId, requestId, runId })
// workbench.json：computerUse: { enabled }（缺省 false）；state().computerUse = { enabled, available, missing }（missing：Mac 还缺的系统授权名）
// 内置插件 ui/plugins/computer（backend）；企业停用：策略 builtins.disabled 含 "computer"
```

### 3. Contracts

- **资格由 Main 在提交时定**（`submitRun` → `computerRuns`）：可用、开关打开、主会话或它的草稿、不是自动化、不是只读档、不是计划消息。worker 只按帧上的 `computer: true` 给工具；Main 每一步再查一次，途中切到只读立即不能用。
- **不把内容带进裁决请求**：`request` 只有 `category`、`app`（小写程序名）、`operation`、`sensitive`，它会交给企业扩展与审计。窗口标题、控件名、要输入的文字只放 `card`，只给审批卡。`tool-display.mjs` 的 `describeComputer` 同理只写动作与编号；它在校验参数之前运行，不像编号、地址与按键的值一律不写。
- **打开开关就是同意**（2026-12-26 用户决定）：不逐个软件询问，自动编辑与完全访问都放行，只读档不给。用户的拒绝规则（按小写程序名）与企业的 `tool.call` 照常逐步裁决；被拒绝、或企业登记了 `tool.call` 时，`windows` 列表只给程序名、不给标题。
- **它是内置插件，开关以 Main 为准**：在「插件」页的内置功能里启停，启用前先出说明（启用即同意），启用后才有「设置 › 操作电脑」。不能照别的内置插件把停用记在页面本机存储里：那只收起界面，AI 照样能操作。企业停用同时挡住 Main（`computerAvailable`）与界面。
- **四类动作每次确认**（`send`、`delete`、`pay`、`install`）：模型标的 `risk` 或 Main 按控件名命中其一就问，走 `forced`，完全访问也问、不能记住。顺序固定为：重读 → 审批 → 等用户停手 → 再重读 → 标题、选中项、输入框的值与控件都没变才派发。控件连同它所在那条记录的文字一起核对（只有一行时也要），不能只认名字或先后次序；分不清就不执行。
- **自己的窗口不列、不能操作**（`own`）：否则模型能替用户点审批卡上的「允许」。
- **停止**：`cancelRun` 与终态同步调用 `computerAgent.stop(runId)`，直接结束子进程；每次等待之后都经 `live()` 再查，不能只靠 worker 转回的取消信号。工作进程崩溃时没有终态，`onExit` 里要调 `close()`；终态可能没有运行编号，不能当成「全部停下」，否则占用一直不放。
- **超时与崩溃**：结束子进程并作废窗口与控件编号，排在后面的调用不会照旧派发。动作已发出、之后读不回来时报告结果未知，不当作失败。
- **Mac 的系统授权**：读和操作要「辅助功能」，窗口标题与截图要「屏幕录制」，按主程序归属，驱动子进程不能用 `disclaim`。缺一项就整个不用（`computerCall` 直接说明缺哪项）；`grant-computer-use` 一次只要一项，两个系统框同时要会丢掉后一个。Mac 包是临时签名时，每次更新系统都当成新程序，要重新授权。
- **程序名**：Windows 是小写程序文件名（`excel.exe`），Mac 是小写应用名，跟着系统语言走（`微信`、`microsoft excel`）。拒绝规则、聊天软件与表格软件的名单、自己的窗口都按这个比。
- **工具串行**（`executionMode: "sequential"`）：运行时默认并行执行同一条回复里的调用。

### 4. 各类软件的写法（2026-12-26 实测，Cua Driver 0.86.0）

- 普通输入框（传统窗口、网页类窗口）用 `set_value`；网页类窗口后台不接受打字、单独按键与下拉框，如实报错，不自动切前台。
- **Excel、WPS 表格的格子不能用 `set_value`**：界面结构读回新值，表格其实没变。要点中、确认选中的就是它、再对窗口打字并回车。
- 所以写入后一律附新截图并写明「以截图为准」，不能只凭重读的界面结构判断成功。
- 点击与按键的结果要写明「画面没变也可能已生效，不要重复」：实测时按钮点了没有可见变化，模型连点了三次。
- 不带控件编号的打字会进当前焦点所在的地方，只有上面表格那条路能用。
- Mac 的角色名（`AXButton` 等）在读回来时换成 Windows 的叫法，后面的判断只写一遍。密码框只写在 `subrole` 里，带类型的 `getWindowState` 不给这个字段，所以读取走 `callTool`。
- Mac 的驱动把 `delete` 当成退格，向后删除是 `forwarddelete`；`set_value` 不认 `delivery_mode`，多带会被拒绝；同一软件开着几个窗口时后台按键会被拒绝，写值与点按钮不受影响。
- macOS 15 起第一次直接截屏系统会再问一次；驱动缺省发现没问过就跳过截图，嵌入时没有它的命令行，系统永远不会问。`computer-host.mjs` 设 `CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1` 让系统弹出那次询问，不能去掉。
- 没在 Mac 上验证过的：用户自己给本应用授权与首次截屏询问的过程（流水线上的授权归启动它的程序）、Excel 格子的名字是不是地址（不是时会停在「没能确认选中」，不会误填）、各软件的界面结构是否完整、写值后画面是否真的变。
- 只用后台方式（Windows）：补测 28400 次采样，鼠标、系统输入与前台窗口都没变。

### 5. 打包

- 驱动把 DLL 路径直接交给系统加载，读不了 `app.asar`：`@trycua` 与 `@ubjs` 整个放在归档外，`computer-host.mjs` 从 `app.asar.unpacked` 导入。Mac 包只带本架构的一份。
- `testing/verify-macos-release.mjs` 在 GitHub 的 Mac 机器上用安装包里的驱动列窗口（必须通过）；那台机器给了授权时，再用文本编辑实测读取、截图、填写与保存，没给就写明没验证。
- 版本写死；升级后要在真实 Windows 上重跑读取、填写、Excel 逐格与停止。不装它的可选识别扩展（AGPL）。

### 6. Tests

- `testing/computer-agent.test.mjs`：假驱动下的列表、裁决、确认、停止、表格写法与子进程。
- `testing/computer-agent-desktop.test.mjs`：真实 Main 与 worker，审批卡、规则、审计载荷、计划与只读、企业策略。`launchDesktop(root, { computer, mac })` 代替驱动子进程，`mac` 给出两项授权的状态并按 Mac 启动。
- 实机验收放在私有桌面（`flower-ui-private-desktop.py`）：驱动只看得到那个桌面上的窗口，不弹到用户屏幕、不碰用户的软件。它验证不了「不抢前台」，那一项要在真实桌面上采样。
