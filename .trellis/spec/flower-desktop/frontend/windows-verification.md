# Windows 实机验收脚本

## Scenario: 用 Playwright `_electron` 在 Windows 上验收候选包

### 1. Scope / Trigger

- 触发：改动涉及原生窗口、通知、右键菜单、关窗、窗口几何、剪贴板或需要真实 Electron 的交互。
- 脚本位于 `apps/desktop/testing/verify-*-windows.mjs`，只在 `win32` 上运行，参数形如 `<正式 EXE> <新证据目录> <Playwright 目录> [...]`。

### 2. Signatures

```bash
# WSL 中打包（npm ci --os=win32），Electron zip 与 SHASUMS256.txt 须为官方 45.3.2
npm run package:windows -w @flower-ai/flower-desktop -- <electron.zip> <SHASUMS256.txt> <D:\…\candidate>
```

```bat
:: run.cmd —— 带空格的 EXE 路径写在批处理里，避免多层转义把参数拆开
node D:\…\testing\verify-xxx-windows.mjs "D:\…\candidate\Flower Desktop.exe" D:\…\%1 D:\…\automation D:\…\orders.xlsx
```

```bash
# 在私有 Win32 桌面运行，不在用户当前屏幕弹窗；运行器脚本要用绝对路径调用
cmd.exe /c "python D:\…\flower-ui-private-desktop.py D:\…\run.log cmd /c D:\…\run.cmd evidence-N"
```

### 3. Contracts

- 观察流式任务时优先通过界面或 Host 的历史入口等待终态。必须并发读取 Windows 会话 JSON 时，使用包含 `FileShare.Delete` 的 Windows 读句柄。WSL 直接打开挂载盘上的文件可使 Windows 的原子替换返回 `EPERM`。
- `writeJson` 在 Windows 替换同目录临时文件遇到 `EBUSY`、`EACCES`、`EPERM` 时，对同一份已刷盘的内容有限重试。持续占用须保留原快照，清理临时文件，并报告保存失败。用 `testing/storage-windows.test.mjs` 覆盖短暂和持续占用；流式场景须核对完整正文、界面终态及重启回读。
- 主进程替身在 `boot()` 里用 `app.evaluate` 安装：`dialog.showOpenDialog` 返回测试目录、`dialog.showMessageBox` 按 `answers` 队列应答并记录、`shell.showItemInFolder` 只记录、`Notification.prototype.show` 记录并监听 `show`/`failed`、`BrowserWindow.prototype.flashFrame` 记录、`Menu.buildFromTemplate` 返回只记录模板并可按标签点击的替身。应用代码从 `"electron"` 导入的是同一对象，替换静态方法或原型即可生效。
- 需要替换子进程启动时（如打开方式的编辑器），在 `app.evaluate` 中取 `process.getBuiltinModule("node:child_process")`，只拦截假可执行文件的 `spawn`、其余调用原函数，再调用 `process.getBuiltinModule("node:module").syncBuiltinESMExports()`，让应用里 ESM 的具名导入 `spawn` 指向替身。编辑器检测靠启动参数 `env: { LOCALAPPDATA: <证据目录下的假目录> }` 加上复制进去的假 `Code.exe`，不碰本机真实安装。见 `verify-right-panel-windows.mjs`。
- 验收重启后的保持（如逐级浏览、折叠状态）时，在同一脚本中 `app.close()` 后再 `boot()`：替身装在进程内，重启后要重新安装；记录型替身（`panelQA.launches` 等）随之清空，断言放在重启之后的步骤里。
- 读 Monaco 内容与样式时用 `page.frames().find((frame) => frame.url().includes("code-viewer.html"))`，在该帧里经 `window.monaco.editor.getEditors()` 取模型语言、文本和选项；底色读 `.monaco-editor-background` 的计算样式。主文档的 CSP 拦截在 `boot()` 里用 `securitypolicyviolation` 监听记录，结尾断言为空。
- MCP OAuth 登录验收用 `shell.openExternal` 替身代替系统浏览器：`fetch(url, { redirect: "manual" })` 取授权地址的跳转，再请求响应头 `location`，把授权码送回应用的回环回调。授权服务用 `fixtures/mcp-oauth-server.mjs`（自动同意，`observed.codes` 记换码次数）。见 `verify-general-agent-windows.mjs`。
- 图片剪贴板验收使用独立 Window Station。Electron 45.3.2 主进程用 `clipboard.write([new ClipboardItem({ "image/png": blob })])` 写入，按 `clipboard.read()` 返回条目的 `types` 及 `getType()` 读回。系统读写保留原始方法，测试直接回读实际 PNG。系统文本读写等待 `readText()`、`writeText()` 的 Promise。
- 用真实资料打开测试包给人看时，只要弹过系统通知，开始菜单里同名的快捷方式就会指向测试包。看完要指回原来安装的启动入口。隔离运行企业正式包也一样：应用标识相同，开始菜单图标和通知登记（`HKCU\Software\Classes\CLSID\…\LocalServer32`）都会指到测试目录，测试前后各查一遍，有变化就改回。快捷方式的整理用 `testing/verify-shortcuts-windows.mjs <企业包安装目录>` 验收，桌面与开始菜单是临时目录。
- 模拟显卡卡住：用 `SuspendThread` 冻住显卡进程的 `CrGpuMain` 或 `VizCompositorThread`，要在窗口建好之后、页面加载之前冻（测试副本里把 `loadFile` 推迟几秒）。冻整个进程或冻得太早，主进程会跟着停住，和真实情形不同。
- 自动更新验收用 `package:windows --version <版本> --qa-source <回环清单>` 和 `release:windows` 生成两个完整版本。每个安装场景使用独立的受管理目录和资料目录。Playwright 可连接 `install/versions/<版本>/Flower Desktop.exe`，恢复启动从 `install/Flower Desktop.exe` 进入。回环清单的端口写死在包里，选 32768 以下的：WSL 用镜像网络时占着它自己的临时端口段（32768 起），Windows 上绑定会报 `EADDRINUSE`，却查不到谁在用。检查 `current.txt`、真实新进程的路径和版本，以及原会话正文。配置正式包时省略 `--qa-source`。
- 验收退出时更新须先模拟用户取消关闭，核对旧进程和启动指针。真正退出后验证已切换指针，随后手动双击根入口打开新版。验收立即重启须检查进行中任务门禁、旧进程实际结束、独立助手启动新版和原资料恢复。
- 所有 `page.evaluate`/`app.evaluate` 读取都包一层超时（脚本用 20 秒）；`until()` 轮询有上限。
- Playwright 的 `app.evaluate(fn, arg)` 在主进程里以 `fn(electron, arg)` 调用：第一个参数是 Electron 模块，传入的值在第二个参数。写成 `app.evaluate((count) => …, value)` 时 `count` 拿到的是模块，读不到值也不报错（`verify-multi-root-windows.mjs` 曾因此一直等不到右键菜单记录）；不用 Electron 时写 `(_electron, value) => …`。`page.evaluate(fn, arg)` 没有这个前置参数。
- 收尾顺序：`catch` 中先 `console.error` 失败原因并设 `process.exitCode`；`finally` 中关闭应用时先把关窗确认答案设为「仍然关闭」，`app.close()` 加超时，超时后 `app.process().kill()`；看门狗在收尾完成后才清除。
- `timeout` 命令在 WSL 侧只能结束 `cmd.exe` 互操作进程，Windows 上的 node 与 Electron 会继续运行；清理时按命令行确认属于本次证据目录后，只按根进程 PID `taskkill /T /F`，不要按进程名或时间范围批量结束（用户自己的 Flower Desktop 也在运行）。
- 改动涉及读取或扫描工作区文件的界面（技能与「/」菜单、全文搜索、@ 补全、文件树）时，另在 WSL 工作区验收，并且只在本地目录上测过不算覆盖。Windows 侧经 `\\wsl.localhost\…` 每次文件访问约 1 ms：遍历 2691 项约 3.1 秒、读 24 个技能约 1 秒（同样操作经 `wsl.exe` 在 WSL 内约 0.16 秒）。0.1.12 的「/」菜单就是因为只在本地目录验收，漏掉了 WSL 上 1.5 秒内不弹出的问题。WSL 测试工作区放在 `/tmp` 下，运行前在 WSL 内重建，例如 `cp -r <仓库>/.claude/skills /tmp/si-wsl-ws/.claude/skills`（见 `verify-slash-instant-windows.mjs` 头注释）。需要计时的断言，用键盘输入后轮询菜单，从按键算起，留出 120 ms 输入合并与渲染的余量。

专项模块实机验收与排查矩阵已拆至以下 companion 文档：
- [Windows 专项验收：WSL / 联网 / 记忆 / 浏览器 / 目标 / 子代理](./windows-verification-scenarios.md)
- [Windows 专项验收：伙伴 / 群聊 / 审批 / 自动审核 / 分工](./windows-verification-partners.md)
- [Windows 验收排查与已知漂移矩阵](./windows-verification-pitfalls.md)

- 新装的应用停在「直接对话」，直接点发送会把文件写进这台电脑真实的「文档」。脚本统一用 `testing/workspace-chip.mjs`：
  - 点 `#workspace` 用 `chooseFolder(page)`：在菜单里点「选择其他文件夹…」。
  - 点发送用 `clickSend(page)`：停在直接对话时先选好文件夹再发。
  - 验收直接对话本身时在主进程 `app.setPath("documents", <证据目录>)`（`verify-direct-chat-windows.mjs`）。
- 覆盖技能慢读取的界面行为（占位行、读取中按 Esc、读完补入）时，在主进程给 `flower:composer-skills` 的处理器加固定延迟（`verify-slash-instant-windows.mjs` 为 2 秒）：WSL 助手可用后，WSL 工作区读技能只要一百多毫秒，不再触发这些分支。
- 需要真实外部服务凭据的验收（如钉钉群机器人，`verify-dingtalk-notify-windows.mjs`）：
  - 凭据由用户提供，放在仓库外的 JSON 文件（`D:\FlowerSidebar-QA\dingtalk-robot.json`，`{ url, secret }`），作为脚本参数传入，不写进任务文件、规范和提交。
  - 截图前断言地址与密钥输入框为 `password`；结论只写打码后的末 4 位。
  - 关闭应用后逐个读取证据目录（含 `local-profile`）的全部文件，断言不含凭据原文。
  - 每次运行会真实发消息，控制请求次数（钉钉每个机器人每分钟 20 条），在脚本头注释写明会发几条；显示效果请用户在群里确认。


### 5. Good / Base / Bad Cases

- Good：私有桌面运行，`第一档验收.json` 记录每项结论，截图与本次 ASAR SHA-256 写入任务 `verification.md`。
- Base：Linux 侧用浏览器夹具（静态托管 `workbench/index.html` 并注入 `window.flower` 替身）检查纯渲染层交互，再到 Windows 补原生部分。
- Bad：在用户桌面直接运行，最小化或关窗影响用户正在使用的窗口；失败后残留进程。

### 6. Tests Required

- 每个验收脚本结束时写出结果 JSON，并在任务 `verification.md` 中逐条对应验收标准。
- 模拟的部分（如后台焦点）在结果文案中标明「模拟」。

### 7. Wrong vs Correct

#### Wrong

```js
} finally {
	globalThis.clearTimeout(watchdog);
	await app?.close(); // 仍有任务时被关窗确认挡住，进程挂起，错误也没打印
}
```

#### Correct

```js
} catch (error) {
	console.error(error);
	process.exitCode = 1;
} finally {
	if (app) await shutdown(); // 预设「仍然关闭」，close 加超时，超时 kill
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
```

## 公开发行的安装与升级验收

Windows 首装运行 `verify-release-windows.ps1 -Version <版本> -Assets <制品目录>`。再用 `node apps/desktop/testing/verify-tray-windows.mjs <受管理的安装目录>` 验证实际运行文件和启动器的品牌图标、关窗后的任务完成、恢复窗口、取消退出和真正退出。在隔离桌面使用真实 Electron 托盘并以程序方式触发左键和菜单回调。

升级运行 `node apps/desktop/testing/verify-windows-update.mjs <旧版安装目录> <新版更新目录> <回环清单URL>`。Windows 的 `TEMP` 可含 8.3 用户名，工作台向启动器传入资料目录的真实绝对路径。验收先安排更新并关闭窗口，确认仍使用原版，再显式退出并等待切换版本，最后回读资料。完整的三端验收和稳定频道规则见[开源发版规范](./public-release.md)。

下载期间在顶栏读取真实百分比，并点击进入更新设置核对字节换算。回环服务分段发送，待测试窗口收到托盘后才发送剩余数据。此时截取一次 Electron 原生通知，触发其点击回调应恢复工作台并打开更新详情，随后由用户安排安装。由 WSL 制作测试包时，应在运行客户端的 Windows 主机上选取空闲回环端口。
