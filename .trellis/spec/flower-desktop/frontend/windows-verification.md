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
- 自动更新验收用 `package:windows --version <版本> --qa-source <回环清单>` 和 `release:windows` 生成两个完整版本。每个安装场景使用独立的受管理目录和资料目录。Playwright 可连接 `install/versions/<版本>/Flower Desktop.exe`，恢复启动从 `install/Flower Desktop.exe` 进入。检查 `current.txt`、真实新进程的路径和版本，以及原会话正文。配置正式包时省略 `--qa-source`。
- 验收退出时更新须先模拟用户取消关闭，核对旧进程和启动指针。真正退出后验证已切换指针，随后手动双击根入口打开新版。验收立即重启须检查进行中任务门禁、旧进程实际结束、独立助手启动新版和原资料恢复。
- 所有 `page.evaluate`/`app.evaluate` 读取都包一层超时（脚本用 20 秒）；`until()` 轮询有上限。
- Playwright 的 `app.evaluate(fn, arg)` 在主进程里以 `fn(electron, arg)` 调用：第一个参数是 Electron 模块，传入的值在第二个参数。写成 `app.evaluate((count) => …, value)` 时 `count` 拿到的是模块，读不到值也不报错（`verify-multi-root-windows.mjs` 曾因此一直等不到右键菜单记录）；不用 Electron 时写 `(_electron, value) => …`。`page.evaluate(fn, arg)` 没有这个前置参数。
- 收尾顺序：`catch` 中先 `console.error` 失败原因并设 `process.exitCode`；`finally` 中关闭应用时先把关窗确认答案设为「仍然关闭」，`app.close()` 加超时，超时后 `app.process().kill()`；看门狗在收尾完成后才清除。
- `timeout` 命令在 WSL 侧只能结束 `cmd.exe` 互操作进程，Windows 上的 node 与 Electron 会继续运行；清理时按命令行确认属于本次证据目录后，只按根进程 PID `taskkill /T /F`，不要按进程名或时间范围批量结束（用户自己的 Flower Desktop 也在运行）。
- 改动涉及读取或扫描工作区文件的界面（技能与「/」菜单、全文搜索、@ 补全、文件树）时，另在 WSL 工作区验收，并且只在本地目录上测过不算覆盖。Windows 侧经 `\\wsl.localhost\…` 每次文件访问约 1 ms：遍历 2691 项约 3.1 秒、读 24 个技能约 1 秒（同样操作经 `wsl.exe` 在 WSL 内约 0.16 秒）。0.1.12 的「/」菜单就是因为只在本地目录验收，漏掉了 WSL 上 1.5 秒内不弹出的问题。WSL 测试工作区放在 `/tmp` 下，运行前在 WSL 内重建，例如 `cp -r <仓库>/.claude/skills /tmp/si-wsl-ws/.claude/skills`（见 `verify-slash-instant-windows.mjs` 头注释）。需要计时的断言，用键盘输入后轮询菜单，从按键算起，留出 120 ms 输入合并与渲染的余量。
- WSL 加速（`verify-wsl-accel-windows.mjs <EXE> <证据> <Playwright> <用户资料副本> <WSL 工作区> <对拍夹具>`）：
  - 只读、不发消息。脚本先把资料副本复制进证据目录（跳过 `LOCK`），复制前确认副本里没有自动化计划与推送渠道；用户正在用的资料目录只读，不直接传入。
  - 计时都在主进程包装 `ipcMain._invokeHandlers` 记录，点开会话以「点击到 `history` 与 `context-usage` 都完成」计；「/」从按键算到菜单出现第一个技能。阈值：会话、「/」、全文搜索 500 ms，文件树一层 100 ms。启动后第一次点开会话含两个助手的启动，单独记录，不计入阈值。
  - 对拍夹具 `/tmp/wa-wsl-ws` 每次在 WSL 内重建：`.gitignore`（`dist/`、`*.log`、`/build`）、隐藏目录、`node_modules`、大于 2 MiB 的文件、GBK 与 UTF-16（带 BOM）文件、指向工作区内外的文件与目录链接、`.claude/skills` 里两个有效与一个无效技能。
  - 模拟助手不可用：运行中的助手占着程序，Windows 不允许改名 `resources\wsl`；结束与改名之间又可能有请求把它重新启动。循环「WSL 内 `pkill -f <程序的 Linux 路径>`，再改名」直到改名成功，之后无法再启动。恢复时改回，等 61 秒冷却过去再测。
  - 逐个访问的大仓库搜索可能用满 15 秒上限、只返回部分结果（`timedOut`），与经助手的结果不能逐项比；逐项对拍放在对拍夹具上。
  - 诊断页进入时先显示上次的行，读到新状态才替换：断言要等到徽标变成期望值，不能读到第一行就比。
  - 读工作区的接口只认当前会话：对拍夹具会切到自己的草稿，回到原会话（`selectSession`）后再搜索。
- 联网（`verify-web-access-windows.mjs <EXE> <证据> <Playwright>`）：
  - 不访问外网：网页由脚本内的本机服务提供（`127.0.0.1` 与 `localhost` 是两个网站，`/r` 从前者跳到后者，`/app` 的正文只由脚本生成，`/doc.pdf` 由 Electron `printToPDF` 生成）；搜索服务在主进程替换 `net.fetch`，只拦截 `api.tavily.com` 与 `qianfan.baidubce.com` 并记下请求头；Claude 格式的服务端搜索由脚本内的 SSE 模拟服务给出（请求带 `web_search_20250305` 时先回 `server_tool_use` 与 `web_search_tool_result`）。
  - 设置页的下拉是主题下拉，原生 `select` 隐藏：点 `#<id>-choice`，再在 `#<id>-choice-options` 里按选项名称点 `option`，不要用 `selectOption`。
  - 代理：Chromium 不代理回环地址，读 `127.0.0.1` 证明不了走了代理；用 `fixtures/http-proxy.mjs`，读 `http://page.flower.test:<端口>/…`，只有经过代理才能连通，再核对代理的 `observed`。测完把代理改回「跟随系统」。
  - 10 项：
    - 按网站审批与「本会话内」（每次核对主按钮「允许这一次 / 本会话内允许这个网站 / 始终允许这个网站」）；脚本页经隐藏窗口渲染；PDF 与长页分段；跨网站先审批、拒绝不请求、「始终」写入规则页；
    - 设置 › 联网：缺省联网方式为「模型自带搜索」，服务顺序 Tavily 靠后；换百度千帆测试与保存、Key 不落明文，保存服务不改联网方式；
    - 输入框「联网」：缺省时回环网关的请求带 `web_search_options`、按钮没有提示点，服务商编辑器只有 `auto`、`off` 两项；回环服务商设为「关闭」后按钮带 `data-unsupported` 并写明原因，这一轮请求不带字段、没有 `web_search`、不请求 Tavily；切到「搜索服务」即时保存；
    - 切到搜索服务后 Tavily 免 Key 搜索不审批；读网页经手动代理；
    - 自带搜索步骤前经输入框切回「模型自带搜索」，Claude 格式自带搜索的次数与来源、重启后仍在；
    - 指定模型代搜：在设置页切到「搜索服务」，代搜列表只有已开启自带搜索的服务商，Chat 格式对话的 `web_search` 由 Claude 格式模拟服务代搜。
  - 联网方式是全局设置，会跨步骤保留：需要自带搜索的步骤前先切回「模型自带搜索」，需要 `web_search` 的步骤前切到「搜索服务」。
- 记忆（`verify-memory-windows.mjs <EXE> <证据> <Playwright>`）：
  - 回环模型按队列给出 `memory` 工具调用，`memoryReply` 应答摘要请求（记在 `observations.memory`）。
  - 摘要靠「`app.close()` 后再 `boot()`」触发：重启时补做，不等 5 分钟空闲计时。
  - 设置页的下拉同样点 `#memory-scope-choice` 再选 `option`；偏好行用 `li[data-entry]`、摘要行用 `li[data-session]` 定位，删除按钮悬停才出现，先 `hover()`。
  - 中途重启且断言用量统计的脚本（`verify-usage-windows.mjs`）开头关闭记忆，否则重启后补做的摘要会多计一次调用与 tokens。
  - 摘要写好后还会发一次归纳请求（`learnReply` 应答，记在 `observations.learns`），「后台整理 N 次」把它算在内：重启补做一次摘要后等 `learns` 到达再断言「后台整理 2 次」。
  - 自动归纳：先新开会话再说「以后…」，重启后轮询 `memoryState()` 找到带 `auto` 的条目，偏好行带 `data-auto`；转为手动的按钮名为「把偏好 wN 转为手动」。
  - 「本次用到的记忆」：`attachmentReply` 给 `{ chunks: [...] }` 让标记跨分片，断言 `#timeline` 文本没有 `memory-used`，`.turn-memory` 的 summary 为「本次用到的记忆 · N」，点 `.turn-memory-session` 后选中会话切换。
  - 整理以前的会话：候选要在记忆关闭期间结束（关掉 → 发消息 → 打开）；`memoryReply` 先挂在一个 Promise 上，才能看到「正在整理：0 / 1」与「停止」，停止后放行，等到「以前的会话都已整理」。
- 内置浏览器（`verify-browser-agent-windows.mjs <EXE> <证据> <Playwright>`）：
  - 不访问外网：本机网站 `/login` 提交后写一天有效的 Cookie，`/home` 按 Cookie 显示是否登录，`/slow` 两秒半才应答（用来看到「Agent 正在操作这个网页」），`/links` 有 `target=_blank` 链接与下拉框；回环模型按「浏览 {JSON}」调用 `browser`。
  - 网页是原生 `WebContentsView`，页面截图里看不到它：网页内容以工具结果（快照）核对，网页个数用 `BrowserWindow.getAllWindows()[0].contentView.children.length`，登录用 `session.fromPartition("persist:flower-browser").cookies.get`。
  - Chat 格式的工具结果不能带图片，截图随后作为带 `image_url` 的用户消息送到模型：回环模型要把它当作工具结果，否则会反复截图直到触发压缩。
  - 后台会话：提交只能发给当前会话，先 `faults.push({ hangMs })` 让模型晚回，提交后立即 `chooseWorkspace()` 新建会话，原会话的操作就发生在后台。
  - 8 项：打开网站按网站审批，第一次操作时右栏切到浏览器并显示提示条；自动编辑下输入与点击不询问、密码框输入在步骤中隐藏、Cookie 写入持久分区；询问档按网站询问网页操作（主按钮「本会话内允许操作这个网站 / 始终允许操作这个网站」）、规则页「网页操作 · 网站」、新窗口链接在同一网页打开；只读档只能看；截图为 JPEG；后台会话照常完成、各会话各有网页、最多 4 个；重启后仍登录、「清除浏览数据」后需重新登录；浏览器经手动代理（`page.flower.test`）。
- 目标模式（`verify-goal-mode-windows.mjs <EXE> <证据> <Playwright>`）：
  - 回环模型按系统提示里的目标原文决定每轮做什么；`hold` 让下一次模型调用等放行，用来在一轮进行中点「暂停」、点「取消任务」或关闭应用。
  - 系统通知：私有桌面里窗口总在前台，Main 不发通知；在主进程把 `BrowserWindow.prototype.isFocused` 换成可切换的替身（`goalQA.background`），`Notification.prototype.show` 只记正文，核对整个目标只有一次「目标已完成」（模拟后台）。
  - 续轮的原话「继续目标」仍在节点里、只是不显示成气泡：断言用 `checkVisibility()` 过滤，不要按 `.user-message-text` 计数。
  - 7 项：开关与「/goal」、与计划互斥、待发上限调整；三轮做到完成，分隔行、依据与清单、只提醒一次；等审批、上限 2 收尾、「再做 2 轮」、等回复时两个开关停用、回复后恢复；暂停与停止；一轮进行中关闭应用后重启为已暂停、清单保留；计划卡「批准并持续执行」；深色 660 宽目标条与会话区不溢出。
- 子代理可配置（`verify-subagent-config-windows.mjs <EXE> <证据> <Playwright> [\\wsl.localhost\…\WSL 工作区]`）：
  - 两个回环模型：主服务答主会话与没选模型的子代理（`hold` 让某一步等放行，用来看「等待前置步骤」）；快速服务（`fast-model`）只给选了它的角色，先 `report_to_parent` 提问再交结果。先存快速服务再存主服务，新存的成为当前服务商。
  - 「从 Claude Code 同步」只读假主目录：在主进程把 `app.getPath("home")` 换成证据目录下的 `claude-home`，不碰本机真实的 `~/.claude`。WSL 发行版仍会被扫描、会列出发行版里的技能，所以只等「正在查找」消失，再核对没有假主目录里的 agent、没有「子代理」标签，不能断言列表为空。
  - 2026-12-15 起 Flower 不再新建、编辑个人与工作区角色：启动前在 `local-profile/local-workbench/agents/` 按 0.1.14 的格式预置个人角色 `legacy-helper`（带 `origin`）与「执行」的提示词覆盖，工作区放 `doc-writer.md`、`code-reviewer.md`；按模型选择核对的改用内置「核对」。
  - 发消息用脚本里的 `send`：先等主服务收到这轮请求，再等至少一个会话且全部空闲；草稿首条消息被接受前 `state().sessions` 为空，`every` 直接为真。
  - WSL 工作区在 WSL 内准备：`mkdir -p /tmp/sc-wsl-ws/.claude && cp -r <仓库>/.claude/agents <仓库>/.claude/skills /tmp/sc-wsl-ws/.claude/`；断言再次「@」列出 `@trellis-…` 不超过 800 ms，首次耗时写进结果。
  - WSL 点开会话的耗时另用 `verify-wsl-session-open-windows.mjs <EXE> <证据> <Playwright> <WSL 工作区>`：只调用新旧版本都有的 `history`、`subagents`，各预热一次再连测 10 次取中位数，在改动前的候选包上跑同一脚本作对照（2026-12-15：57→91 ms、60→91 ms）。
  - 8 项：子代理筛选列出内置、工作区与旧个人角色，没有「新建子代理…」，工作区角色没有「⋯」、个人角色只有删除，内置「核对」表单只有模型并选快速服务；同步只列技能；旧个人角色停用后不能点名、删除，「执行」改过的提示词恢复默认；「核对」走快速服务、提问显示在卡片、用量记在 fast-model，工作区 `code-reviewer` 工具收窄；「@」分组、标签、气泡、点名说明、点名可写角色后打开计划开关标签被移除、计划模式只列只读；运行策略即改即存、工作流等待前置步骤、同时运行 1 个、关后台；WSL「@」耗时；深色 660 宽列表与表单不溢出。
- 伙伴（`verify-partners-windows.mjs <EXE> <证据> <Playwright> <参考资料夹具目录>`）：
  - 夹具在 WSL 里生成：`node apps/desktop/testing/knowledge-fixtures.mjs /mnt/d/…/psk-fixtures`（30 页《产品手册.pdf》第 28 页是退货政策、3 页空白的《扫描件.pdf》、250 段《交付说明.docx》、100 行《预算.xlsx》、《退货流程.md》）。Windows 侧的 testing 目录解析不到 jszip、ExcelJS，不能在脚本里现生成。脚本先把夹具复制进证据目录，重新读取的验收改的是副本。
  - 两个回环模型：主服务答普通会话；快速服务（`fast-model`）只给选了它的伙伴，按 `fastReply` 回复（`memory save` 不带 `evidence`），并记下本次请求的工具定义（`attachmentReply(messages, tools)`）。先存快速服务再存主服务。
  - 主进程替身：`dialog.showOpenDialog` 按 `partnerQA.files` 队列应答（头像图片、技能文件夹，或一组参考资料用数组，`filePaths` 取 `.flat()`），队列空时给工作区目录；`dialog.showMessageBox` 一律答 0（导入技能的「导入」）。头像图片由脚本生成合法的 4×4 PNG；手写的 base64 曾因 CRC 与压缩流错误被 `nativeImage` 判为空图。
  - 笔记版本（2026-12-17）：整理走当前模型（主服务），主服务的 `tidyReply` 去掉「每周一核对库存清单」、其余原样交回。第五步删除 p1 后打开「版本历史」，摘要依次为「<日期 时分> · 删除 p1 前 · 1 条」「… · 修改 p1 前 · 1 条」，展开后者恢复（确认框写「当前没有笔记。」），p1 回到编辑前的文字。第七步之后另加一段「七（续）」：经 `savePartnerNote` 补两条（其一是重复的），关闭再启动触发整理（第七步重启时只有 1 条，不会整理；`primary.observations.tidy` 恰为 1），伙伴页「上次整理把 3 条合并成了 2 条。」、「撤销整理」不确认即回到 p1–p3，版本历史顶上为「恢复前 · 2 条」「整理前 · 3 条」；深色 660 下展开一个版本，`partner-scroll`、`partner-notes` 不溢出，随后用 `flowerTheme.apply(原值)` 与原尺寸复原，不影响第九步。
  - 专属技能与参考资料（2026-12-17，「七（再续）」，在删除伙伴之前）：「新建技能」填一点就点「取消」，离开确认选放弃后重开，表单已收起；名称「Review Checklist」写明「名称只能用小写英文…」，改为 `review-checklist` 保存、编辑后说明更新；导入 `技能来源/lint-rules`（带 `scripts/check.cmd`）后停用标「已停用」，标题行「2 个」；一次选 5 份资料，状态行「已添加 4 份。没有添加：扫描件.pdf（读不出文字（可能是扫描件或图片）。）」，列表 4 份、「4 份 · 已用 … / 100 万字」，记下从点击到列出的毫秒数（psk1：1023 ms，Main 里提取不卡界面）；「查看」产品手册有「第 28 页」原文；改副本里的 .md 后「重新读取」拿到新内容；深色 660 下 `partner-scroll`、`partner-skills`、`partner-knowledge` 不溢出；私聊「/review」列出专属技能，`knowledge` 搜 `seasalt` 回执带「（第 28 页）」，工具定义有 `review-checklist`、没有停用的 `lint-rules`；普通草稿的 `composerSkills` 没有它。第八步删除伙伴后再读 `local-workbench/partners/skills.json`、`knowledge.json` 都为空。
  - 伙伴执行自动化（2026-12-17，「七（三续）」，接在「七（再续）」之后、删除伙伴之前）：伙伴页「自动化」空状态「还没有由它执行的自动化。」；「新建自动化」打开的计划表单 `#automation-partner` 为它的 ID、权限为它的只读（等 `listPartners` 读完再断言），技能下拉有 `review-checklist`；权限先改「自动编辑」，「执行」换 Flower 后权限不动、技能里没有它，换回后权限回到只读；保存后计划行 `.package-mark img` 是它的头像、说明含「代码审查执行」。「立即执行」发往快速服务，系统提示有伙伴身份，首条用户消息带「【本轮所选工作流技能资料】\nreview-checklist」，工具有 `knowledge`；`automationState().runs` 里这次 `partner` 为它，成功后自动归档。经 `manageSidebar("session", id, "archive", false)` 取消归档后会话行有 `.session-partner`；点侧栏它打开的不是这条（选中它以前的私聊）；点这条会话行，回复头署名「代码审查」。伙伴页列出「发版巡检」（「每天 09:00 · 下次 …」、「1 项」）；深色 660 下 `partner-scroll`、`partner-automations` 不溢出，「编辑自动化 发版巡检」打开表单（名称与执行者回填），`automation-scroll`、`automation-form` 不溢出，复原后「取消」。第八步删除确认文案含「它执行的自动化会暂停」；上一段停在自动化页，删除后计划行马上改写「执行者已删除」、没有头像（修复前的候选包上等不到，用来回归 `partners-changed` 刷新自动化页）；再点会话、从侧栏「自动化」进去，计划行写「执行者已删除 … 已暂停」，点启用开关被拒、`#automation-status` 写「执行这项自动化的伙伴已删除…」、开关仍为关。脚本里第七（续）已声明 `reviewer`（伙伴 ID），新段直接复用，重复声明会被 Biome `noRedeclare` 拦下。回跑 `verify-automation-plus`、`verify-workbench-automation`（Flower 执行的计划行与表单不变，「执行」默认 Flower）。
  - 伙伴之间当场委派（2026-12-17，「七（四续）」，接在「七（三续）」之后、删除伙伴之前）：主服务改按 `mainReply` 回答（同时答 Flower 与没选模型的「一号」，系统提示带【委派】的是一号这边，`callOf` 另记最近用户消息后的 `results`）。上一段停在自动化页，「新建会话」后等自动化页隐藏、选中不带伙伴的草稿。Flower 交给一号：一号先在工作区写「交接.txt」（自动编辑直接写），再写证据目录的「外部/一号.txt」，审批卡出现在这条 Flower 对话（`state().approval.via` 为它），标题以「允许「一号」」开头；卡片写「正在处理 · …」、有「停止「一号」这次处理」；「等待「一号」回复」写在步骤标题里，这一轮没有别的步骤时步骤列表不显示，只核对已生成（`state: "attached"`，第一轮按可见等待超时）。批准后卡片「已回复」，两份文件都写好，`turnChanges` 列出交接.txt；「查看过程」打开右栏，`#panel-title` 为「伙伴往来」，有「Flower 交给一号」与一号的回复。再交「慢慢整理」时一号的请求挂起，点卡片上的停止，卡片写「「一号」的处理已停止。」、停止按钮隐藏，开着的右栏追加第二次往来（「已停止。」、「本对话里的 2 次往来」）；关右栏后在深色 660 下核对 `.delegation-card` 不横向溢出。回跑 `verify-subagents`、`verify-group-chat`（审批卡的 `member` 与子代理卡片、右栏记录不变）。
  - 父任务整体验收（2026-12-17，「七（五续）」，接在「七（四续）」之后）：同一条 Flower 对话里交给「代码审查」（有专属技能、参考资料并执行过「发版巡检」的那位，选的是快速服务）一件查资料的事：快速服务的首个请求带「你是用户的伙伴「代码审查」」、【委派】说明、`skill` 里的 review-checklist（第二版说明）与 `knowledge` 里的产品手册.pdf；它用 `seasalt` 搜到第 28 页，卡片「已回复」，Flower 接着转述（截图 `05n`）。之后 `mainReply`/`fastReply` 复原，从侧栏「自动化」回到自动化页，第八步照旧开着它删除伙伴。
  - 15 项（2026-12-17 父任务整体验收多「七（五续）」；14 项为同日伙伴之间当场委派后多「七（四续）」；13 项为同日伙伴执行自动化后多「七（三续）」；12 项为同日专属技能与资料后，11 项为 2026-12-16 伙伴进侧栏后）：侧栏「伙伴」分组在「技能与扩展」之后、原入口已去掉，空状态打开模板库（代码审查、测试、文档、调研、空白伙伴），从「代码审查」新建预填 a01 头像、12 张内置头像可选、保存后留在表单并出现在侧栏，空白新建缺省 a05、同名被拒、取消回模板库；「⋯ → 编辑」上传图片头像（预览与侧栏为 blob 图片、内置头像取消选中）、选快速服务的模型；点侧栏伙伴先选文件夹，新对话页显示伙伴头像、名字、简介（不显示 FLOWER）、侧栏行高亮，标题栏带伙伴、输入框提示「给 代码审查 发消息…」、只读、模型按钮停用显示 fast-model，「/model」写明伙伴固定了模型；首条走快速服务并带伙伴身份，会话行带图片头像、回复署名，自主记下 p1 且下一轮提示带上；编辑表单的笔记编辑与删除、版本历史与恢复；「⋯ → 新对话」开伙伴新草稿、「新建会话」得到普通草稿且新对话页回到 FLOWER；右栏改了 notes.txt 未保存时从侧栏「⋯ → 新对话」先弹离开确认，取消会话不变、保存后打开；新建的排最上、发消息后回到最上、6 位时「全部 6 位」与「收起」、整组收起重启后保持、窄侧栏只显示前 5 位头像；重启后整理与「撤销整理」；从侧栏删除伙伴后对话保留、回到 Flower 署名；深色 660 宽侧栏分组、模板库与表单不溢出；关闭后把 `local-workbench/partners/index.json` 改成版本 2 再启动，侧栏显示读不出的原因、不显示新建入口。第七步另核对 `#sidebar-partner-list` 的子元素都是 `role="listitem"`。
  - 第二轮发现：空白的伙伴草稿上点「新建会话」被当作空白草稿只聚焦输入框，「blank」判断要排除伙伴草稿。看截图发现选中色块被按钮聚焦底色盖白，色块改为内层 `<i>` 着色（同外观页）。
  - 首次实机发现：`renderer.js` 的 `action(fn)` 返回的函数不转发参数，`openChat: action(async (id, fresh) => …)` 拿到的 `id` 为空，Main 报「这位伙伴已删除。」，留在伙伴页。写成 `(id, fresh) => action(async () => …)()`。桌面测试直接调 preload，测不到这一层。
- 伙伴群聊（`verify-group-chat-windows.mjs <EXE> <证据> <Playwright>`）：
  - 一个回环模型，按系统提示里的「你是用户的伙伴「名字」」取各自的回复脚本，用完回 `NO_REPLY`；三位伙伴经 `savePartner` 建好（审查只读、测试与文档自动编辑）。主进程替身：`dialog.showOpenDialog` 一律给群聊工作区。
  - 11 项（2026-12-16）：伙伴「⋯ → 发起群聊」预选这位；「＋ → 新建群聊」经「选择文件夹…」选工作区、按勾选先后选三位（群名占位为名字相连），保存后进入群聊，侧栏群行人数 3、选中，标题栏为群名、工作区与成员头像，`state.sessions` 为空，空群读完记录后 `#group-status` 隐藏；「@审」补全回车填入「@审查 」，只有审查回答、@ 高亮；不 @ 时三位按顺序被问、NO_REPLY 不显示、结束行「伙伴们说完了」带「继续讨论」；测试写工作区外的文件，审批卡在 `#group-chat` 里、标题写「测试」，批准后写入；等审批时「停止」可见、`#group-turns` 写「正在说：测试」，停止后标「已停止」、结束行「这一轮已停止」；「继续讨论」开放接话；群设置工作区不可改，改名移人后侧栏与标题栏更新；群里点「新建会话」离开群聊、显示首页（`state.selected` 为空），点群行回到群聊；重启后群与记录都在、移出成员的发言保留；窄侧栏只显示群的叠放头像；深色 660 下 `group-chat`、`group-scroll`、`group-composition` 不溢出；「⋯ → 删除群」确认后群行消失、伙伴仍在。
  - 「＋」改为菜单后，`verify-partners` 与 `verify-settings-pages` 先点「＋」再点菜单项「新建伙伴」。
- 只读命令与群内共享审批（`verify-readonly-commands-windows.mjs <EXE> <证据> <Playwright> [Git EXE] [WSL 工作区 UNC]`）：
  - 5 段（2026-12-16）：本机工作区（PowerShell）`Get-ChildItem | Measure-Object; Get-Content a.txt | Select-Object -First 1; git status --short` 不出审批卡（`.git` 在 Windows 上是隐藏目录，Count 为 1）；`Remove-Item` 出卡、拒绝后文件还在；写 `.git/description` 出卡，副标题写明 Git 内部文件、位置标「Git 内部文件」，写 b.txt 直接放行；群里甲的 `New-Item` 卡上「本群内 · 这个群的伙伴都不再询问」、主按钮「本群允许」，批准后乙同一命令不出卡；给了 WSL 工作区时，`cd <Linux 路径> && head -1 a.txt && echo "===" && sed -n '2p' a.txt && wc -l a.txt` 不出卡（2026-12-16 加入 sed 按行打印）。
- AI 自动审核（`verify-auto-review-windows.mjs <EXE> <证据> <Playwright>`）：
  - 回环模型按队列应答审核请求（用完不放行），对话按消息里「跑：」后的命令调用 `run_command`。
  - 7 段（2026-12-16）：档位菜单只有「只读 / 自动编辑 / 完全访问」、自动编辑说明写「命令先由 AI 审核，拿不准再问你」；审核放行的 `node --version` 不出卡、审核请求写「环境：PowerShell（Windows）」、展开步骤后有「AI 已审核」且 `title` 为理由；「连跑：」两条命令都放行时步骤合并成组，组标题与两条各有一个 `.tool-reviewed`（`title` 依次为「展开查看各条的审核理由」与各自理由）；审核不放行的命令出卡、`.approval-review` 为「没有放行：…」，拒绝后没有运行；设置 › 权限规则的「AI 自动审核」开关关闭后档位说明变为「命令先问你」、命令出卡没有该行且不请求审核，另选审核用的模型后下拉显示所选；改写 `workbench.json` 里会话与草稿缺省为 `ask` 后重启读为自动编辑、档位芯片写「自动编辑」；深色 660 宽下审批卡不超出窗口。
  - 删除「请求批准」后回跑改过档位的脚本：`verify-write-permission`（命令审批的生命周期）、`verify-mcp-permissions`、`verify-ink-session`、`verify-general-agent`、`verify-edit-command`、`verify-sidebar`、`verify-sidebar-sessions`、`verify-sidebar-home`、`verify-automation-plus`、`verify-browser-agent`、`verify-multi-root`、`verify-subagents`、`verify-goal-mode`、`verify-plan-mode`、`verify-group-chat`、`verify-group-division`。原先靠「请求批准」出卡的步骤改为自动编辑下的命令（回环模型审核缺省不放行）或工作区外写入。
- 群聊分工（`verify-group-division-windows.mjs <EXE> <证据> <Playwright> [Git EXE]`）：
  - 回环模型同群聊（按伙伴身份取脚本，函数脚本可在回复时往 `model.faults` 放故障，让下一次请求 401 失败）；三位伙伴审查只读、开发与测试自动编辑（测试先跑要批准的命令），经 API 建群；工作区先 `git init` 并放一个未跟踪文件（第 4 个参数传 Git 路径，缺省 `git`）。
  - 9 段（2026-12-16）：群设置「负责人」缺省第一位、改为开发后 `#group-divide` 的标题写明负责人；「安排分工」出卡「开发 拟 · 4 步」、未提交改动提醒、只读成员标「只读」、任务消息标「安排分工」、有草稿时输入框提示修改意见且「安排分工」停用；成员名下拉换人、「删」「改」（Enter 保存）后为 3 步；发修改意见后旧卡收起「已重拟」、新卡代替、消息标「修改意见」；开始后等批准时 `#group-turns` 为「分工进行中：测试 正在做」、卡上「进行中 · 第 2 / 3 步」，补充「别动样式」，各步「第 N 步交接」与文件标签、「已完成 · 3 步」、结束行「分工完成」，第 3 步提示带修改意见与补充；第 1 步 401 时「暂停 · 第 1 步失败」、失败发言标「第 1 步」，重试后第 2 步失败、跳过后完成（已完成、已跳过、已完成）；执行中卡上「停止」后步骤与计划「已停止」、c.txt 未写；执行中关掉重启后卡「已停止」、那步「已中断」；深色 660 下 `group-chat`、`group-scroll`、`group-composition` 与计划卡不溢出、「开始」可用。
  - 第 10 段自动安排分工（2026-12-16，深色 660 窄窗下）：回环模型以 `divideReply` 按队列应答判断、用完答不分工（前 9 段没有会被判断的消息）；先取消上一段的草稿；群设置 `#group-auto-divide-slot [role=switch]` 缺省 `aria-checked="true"`；判断挂 1.5 秒时 `#group-turns` 为「开发 正在看要不要分工…」，判为要分工后用户消息标「自动安排分工」、出卡且计划 `auto`，卡底按钮依次为「改为讨论」「取消」「开始」，窄窗不溢出；点「改为讨论」后卡「已改为讨论」、审查接话、开发的提示含原消息；关掉开关保存后 `state.groups[].autoDivide` 为 false，再发消息照常讨论、判断请求数不变。
  - 回跑 `verify-group-chat`、`verify-partners`、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages`。
- 首页选工作区的两个入口都会因装了 WSL 先弹菜单，脚本统一用 `testing/workspace-chip.mjs`：
  - 点 `#workspace` 用 `chooseFolder(page)`：弹出菜单就点「选择其他文件夹…」（有没有工作区都一样）。
  - 点发送用 `clickSend(page)`：只在菜单里只有「选择其他文件夹…」与 WSL 项（没有工作区）时接着点「选择其他文件夹…」；列出已有工作区的菜单留给脚本自己断言（如 `verify-sidebar-home-windows.mjs` 的「选好工作区后接着发送这条消息」）。
  - 0.1.13 初版只改了点 `#workspace` 的脚本，`verify-right-panel-windows.mjs` 等没有工作区就点发送的脚本卡在菜单上，「等待超时：首条会话」。
- 覆盖技能慢读取的界面行为（占位行、读取中按 Esc、读完补入）时，在主进程给 `flower:composer-skills` 的处理器加固定延迟（`verify-slash-instant-windows.mjs` 为 2 秒）：WSL 助手可用后，WSL 工作区读技能只要一百多毫秒，不再触发这些分支。
- 需要真实外部服务凭据的验收（如钉钉群机器人，`verify-dingtalk-notify-windows.mjs`）：
  - 凭据由用户提供，放在仓库外的 JSON 文件（`D:\FlowerSidebar-QA\dingtalk-robot.json`，`{ url, secret }`），作为脚本参数传入，不写进任务文件、规范和提交。
  - 截图前断言地址与密钥输入框为 `password`；结论只写打码后的末 4 位。
  - 关闭应用后逐个读取证据目录（含 `local-profile`）的全部文件，断言不含凭据原文。
  - 每次运行会真实发消息，控制请求次数（钉钉每个机器人每分钟 20 条），在脚本头注释写明会发几条；显示效果请用户在群里确认。

### 4. Validation & Error Matrix

| 现象 | 原因 | 处理 |
|---|---|---|
| 参数整体错位、`Cannot find module 'playwright'` 指向证据目录 | EXE 路径中的空格在 `cmd /c` + python 转发时被拆开 | 用批处理文件传参 |
| `CreateProcessW` 报 WinError 123 | 运行器以相对路径启动，工作目录为空 | 用绝对路径调用运行器 |
| 日志停在某一步、看门狗没触发 | 出错后 `finally` 先清看门狗，`app.close()` 被关窗确认挡住 | 按第 3 节收尾顺序 |
| 私有桌面里 `minimize()` 后 `isFocused()` 仍为 true | 非输入桌面没有真实前台切换 | 在主进程替换 `BrowserWindow.prototype.isFocused` 模拟后台，并在验收记录中注明「模拟」 |
| 打开侧栏后窗口不外扩 | 侧栏已被前面的路径预览打开，再点开关是关闭 | 先确认 `#workspace-panel` 隐藏再打开 |
| 打开右栏（如后台任务）后，切换工作区或发送消息时点击超时 | 窄窗口下右栏覆盖会话区，主区域不可交互 | 用完右栏先点 `#workspace-panel-close` 收起，再操作会话区 |
| `verify-panel-layout-windows.mjs` 第 15 步「重启后左侧展开」`composerWidth` 前后不等 | 时序竞态：重启后会话历史尚在读取时 `data-home="false"`，读完空会话翻为首页版式，两次快照落在翻转两侧 | 同一候选包重跑一次；仍失败时在快照里加记 `data-home` 与 `.composition` 内边距判断是否跨版式，并用改动前候选包跑基线，不要据此改布局。`verify-markdown-windows.mjs` 原有的 `data-path-pending` 竞态已在脚本中改为比对前等待核对完成（`pathsSettled`） |
| `verify-panel-layout-windows.mjs:196`「右侧展开」窗口外扩宽度不等于面板宽度 | 2026-12-08 改动前的候选包（可靠性与诊断任务的 `candidate-3`）上同样失败；2026-12-10 未改脚本，`uc-candidate-4`（`gs0-layout-base`）与 `gs-candidate-2`（`gs5-panel-layout`）上都通过，失败与运行环境有关，不是断言过期 | 先按下方「显示缩放不是 100%」一行核对私有桌面缩放；与面板外扩无关的改动，在改动前候选包上同样失败即可判为环境问题，并在验收记录中注明基线结果 |
| `verify-preview-windows.mjs` 启动后等待 `#start` 超时，报错引用 `#core-status` | 该脚本验收的是 `testing/preview` 样例应用（`h1`「本地隔离演示」、`window.flowerPreview`），工作台没有这些元素 | 不要把它列入工作台回归；右栏文件预览用 `verify-markdown-windows.mjs`（含 `.md` 预览）等工作台脚本验收 |
| 就绪等待 `#workspace:not(:disabled)` 超时（重启后回到已有会话时） | `#workspace` 已是首页输入框的工作区标签，只在首页或未发送草稿时显示 | 就绪信号改用 `#new-session:not(:disabled)`；需要进入某个目录的草稿时调 `window.flower.chooseWorkspace()`，或在首页经标签菜单「选择其他文件夹…」 |
| 首发时「选目录后再按一次发送」卡住或多发一次 | 没有工作区时发送会先选工作区，选定后接着发送；还没有模型时直接进入模型设置 | 选定目录后等 `#model-dialog`，不要再点发送 |
| `verify-wsl-workspace-windows.mjs:35` 选目录后 `state.draft` 为空 | 已修复（2026-12-10，`12-10-desktop-git-sync`）。原因：`page.waitForFunction(() => window.flower.state().then(...))` 不等待（见下一行），WSL 目录约 300 毫秒后才有草稿 | 脚本改为自行轮询；WSL 测试目录 `\\wsl.localhost\ubuntu\tmp\sh-build\wsl-ws` 在 `/tmp` 下不保留，运行前在 WSL 内重建（含 `项目说明.md`，内容为 `# WSL 工作区`）。要覆盖 Git，建成带上游、领先 1 个提交的仓库，远程用 WSL 内的 `git daemon`；每次推送后再加一个本地提交 |
| `verify-ux-tier3-windows.mjs:379`「非 Git 工作区撤销」等「已撤销」超时 | 已修复（2026-12-11，`12-10-desktop-skills-plus`）。原因：自 `ef7edb54` 起变更卡在卡片内确认（「撤销变更」按钮），脚本仍按原生确认框流程；修好后 `:393` 又因 `recoveryPath` 已是绝对路径而拼错 | 点「撤销本轮文件…」后核对 `.turn-changes-question`，再点「撤销变更」；恢复副本直接用 `join(recoveryPath, 文件名)`，不要再拼工作区 |
| 技能页断言过期：没有工作区时的空状态、「查看格式与示例」空状态按钮、页签数量 | 内置技能「skill-creator」总会列出（2026-12-11 起），没有工作区时列个人与内置技能并显示 `#extension-scope-note`，列表不再为空；页签数量包含内置技能 | 等 `skill-creator` 行或 `#extension-scope-note`；格式说明从 `#extension-import-more` › `#extension-format-open` 打开；数量断言按「全部 N+1、技能 M+1」写，或先在技能页停用内置技能 |
| 确认框点「放弃」或「删除」后，紧接着的 `assert(await locator.isVisible())` 偶发为 false（`verify-workbench-visual-windows.mjs` 曾在 `:47`、`:50` 失败，2026-12-10 的三个子任务都遇到过） | 确认后关闭对话框、切回列表都是异步的，`isVisible()` 只读当下状态、不等待 | 确认后要等的界面用 `locator.waitFor()`（2026-12-10 已改该处）；只有断言「此刻不可见」时才用 `isHidden()`。同类断言在改到相关脚本时一并替换 |
| `verify-wsl-workspace-windows.mjs` 拉取返回 `reason: "network"`，输出含 `unable to connect to 127.0.0.1` / `Connection refused` | WSL 内提供远程的 `git daemon`（`127.0.0.1:19418`，`--base-path=/tmp/sh-build/wsl-git`）已随先前会话退出；`git -C <仓库> fetch` 同样被拒 | 在 WSL 内重新启动 `git daemon --reuseaddr --export-all --enable=receive-pack --base-path=/tmp/sh-build/wsl-git --listen=127.0.0.1 --port=19418`，`fetch` 成功、`status -sb` 为 `[ahead 1]` 后重跑 |
| `page.waitForFunction(fn)` 立即返回，后续读到旧状态 | Playwright（1.65 源码）只按 `fn` 返回值的真假判断；返回 Promise 时 Promise 本身为真，不等待它的结果 | 异步条件用脚本里的 `until()` 轮询 `page.evaluate(...)`；`waitForFunction` 只放同步判断（如 `() => innerWidth === 660`）。仓库里还有同类写法（如 `verify-panel-layout-windows.mjs:178`、`verify-management-windows.mjs:47`），改到这些脚本时一并替换 |
| 在右栏文件页按 `getByRole("button", { name: "预览文件：x" })` 找文件行超时 | 文件页缺省为树形（`12-09-desktop-right-panel` 起），文件行是 `treeitem`，不是 `button`；只有逐级浏览时才是按钮 | 按 `#panel-content .panel-file-row[data-path="<相对路径>"]` 定位，两种视图都适用（`verify-attachments-windows.mjs` 已改为 `fileRow(path)`，2026-12-14） |
| `verify-attachments-windows.mjs` 等 `#write-files` 超时后日志停住，node 与 Electron 不退出 | 已修复（2026-12-14）。审批卡的文件清单已改为 `#write-details`；脚本原先没有替换关窗确认，失败后 `finally` 关窗时任务仍在运行，停在「仍然关闭 / 取消」 | 断言读 `#write-details`；`boot()` 里 `dialog.showMessageBox` 固定答 `{ response: 0 }` |
| `verify-attachments-windows.mjs` 没有测试目录，历次回归都未运行 | 第四个参数要一个目录，内含 `采购预算.xlsx`（工作表「年度预算」，首行「项目」「预算单价」，第 7 行 `Q-274`、`320`）与 `采购说明.docx`（正文含「交付时间为周五。」）；报价 PDF 和图片由脚本生成，目录里的预算表会被脚本删掉 | 每次运行前新建目录，用 Desktop 依赖里的 `exceljs` 与 `jszip` 生成这两个文件（2026-12-14 的 `attach-ws4`），不要重用跑过的目录 |
| 脚本向本机 `git-daemon.exe` 推送时卡住，`receive-pack` 与 `pack-objects` 进程都在等待，看门狗也不触发 | Git for Windows 经 `git://` 推送时边带通道死锁；同步的 `execFileSync` 挡住了事件循环 | 测试仓库设 `sendpack.sideband=false`；脚本里的每条 Git 命令设 `timeout`；只为测试远程这样设，产品不改。卡住时按根 node 进程 PID `taskkill /T /F`，`git-daemon.exe` 与其子进程随之结束 |
| `verify-model-catalog-restart-windows.mjs:124` 换 Key 后重新读取模型列表，档位为 `low` 而不是 `default` | 已修复（2026-12-14）。第 4 批起未选档位落到最左档（`model-library.mjs` 的 `selection`），脚本断言没有更新；2026-12-10 改动前的 `vu-candidate-1` 上同样失败（`uc0base-model-catalog-restart`） | 重新读取后断言最左档 `low`（模拟服务声明 `["low", "high"]`，不能关闭思考） |
| 在服务商编辑页点「读取模型列表」（`#settings-discover`）超时 | 该按钮在 `#model-editor` 里，服务商编辑页隐藏整个模型编辑器（`kind === "service"`） | 先点当前服务商模型区的「添加模型」（`#settings-add-model`）再读取；「添加服务商」表单里服务未保存时按钮停用，先保存 |
| `verify-settings-pages-windows.mjs` 断言设置栏目数（`[data-setting]`）不符 | 设置侧栏新增了栏目（2026-12-10 加「用量」后为 9 个，之后加「推送渠道」为 10 个，2026-12-14 加「联网」为 11 个，2026-12-15 加「记忆」为 12 个） | 增删栏目时同步改这两处计数断言，并把新栏目加进「页头标题与栏目同名」的清单 |
| 本机没有官方 Electron zip，`package:windows` 无法运行 | 打包脚本要校验官方 zip 的 SHA-256 | 验收时可按打包脚本的同一步骤组装（`npm ci --os=win32`、组装 `workbench` 与 `agent-runtime`、`@electron/asar` 打包），Electron 运行时复制自已验收候选包并核对 `version` 为 45.3.2；在 `verification.md` 写明来源与 ASAR 哈希。正式发版仍用 `package:windows` |
| `verify-model-presets-windows.mjs:53` 等待 `innerWidth === 1282 && innerHeight === 801` 超时；不带 `--force-device-scale-factor=1` 的脚本截图是 CSS 尺寸的 1.5 倍（如 1923×1203） | 私有桌面的显示缩放不是 100%（2026-12-10 为 150%）：801 CSS 像素换不成整数物理像素，`setContentSize(1282, 801)` 后窗口内高度落在 802 | 先看截图像素尺寸判断缩放；在改动前的候选包上跑同一脚本，同样失败就是环境问题，在验收记录中注明（2026-12-10 `b4-candidate-4` 上的 `vu1base-model-presets`）；只为截图核对的临时脚本启动时加 `--force-device-scale-factor=1`（同 `verify-workbench-visual-windows.mjs`）；要让脚本本身通过，先把私有桌面的显示缩放调回 100% |
| 脚本报 `TypeError: Promise.withResolvers is not a function` | Windows 上运行验收脚本的 Node 比 WSL 里的旧，没有 `Promise.withResolvers`（`verify-plan-mode-windows.mjs` 曾因此在第七步失败） | 脚本里用 `let release; const gate = { promise: new Promise((resolve) => (release = resolve)), resolve: () => release() }`；Linux 的 `node --test` 不受影响 |
| 失败后日志停在报错行，node 与 Electron 进程一直不退出 | `dialog.showMessageBox` 替身答错按钮序号：关窗确认的按钮是 `["仍然关闭", "取消"]`，答 `1` 等于取消，`app.close()` 一直等；超时后 kill 了 Electron，Playwright 的连接仍让 node 留在事件循环里 | 关窗确认答 `{ response: 0 }`；已经卡住时按命令行确认属于本次证据目录，按根 node PID `taskkill /T /F` |
| 发消息后立即断言模型调用或文件，读到空的 `fixture.observations.tools` | 只等「会话不忙」：点发送后请求还没开始，`sessions[].busy` 仍为假，等待立即返回 | 先等 `#timeline .task` 数量增加，再等最后一轮的 `data-status` 进入 `succeeded`/`failed`/`cancelled`，最后等会话不忙 |
| 重启（`app.close()` 后再 `boot()`）后操作报 `Target page, context or browser has been closed` | 定位器绑定在创建它的页面上，重启前取的 `page.locator(…)` 仍指向旧页面 | 重启后按新页面重新取定位器；只在重启前用的变量不要跨过 `boot()` |
| `verify-skills-plus-windows.mjs`「阶段 1：升级迁移」断言 `'个人技能' !== '工作区技能'` | 第四个参数应是技能体系升级前的候选包，传了更新的候选包（已是新存储格式），没有可迁移的旧技能 | 传 `D:\FlowerSidebar-QA\ap-candidate-2\Flower Desktop.exe`（`12-10-desktop-skills-plus` 的改动前基线） |
| `verify-skills-plus-windows.mjs`「阶段 4：「/」菜单」断言分组为 `["命令"]`，实际多一个「技能」 | 2026-12-13 起「/」先列命令，没有缓存（如刚离开技能页）且读取超过 150 ms 时，技能分组先显示占位行「正在读取技能…」 | 脚本的 `slash()` 等 `getByText("正在读取技能…")` 变为 `detached` 再核对候选（已改）；新脚本断言首屏时把占位行算进期望 |
| 想在同一工作区建第二个草稿，`chooseWorkspace()` 却返回当前草稿标识 | Main 的 `choose-workspace` 在当前草稿已是同一工作区时直接返回它（`main.mjs` `drafts.get(workbench.selected)?.workspace.id === workspace.id`） | 先让对话框返回另一个目录选一次，再选回原目录，得到同一 `workspaceId` 的新草稿（`verify-slash-instant-windows.mjs` 的 `chooseFolder`） |
| 批处理循环里某脚本 `-exit=1`，日志为 `EEXIST: file already exists, mkdir '<证据目录>'` | 前缀与早先的运行重复，脚本拒绝覆盖已有证据目录，没有执行任何步骤 | 运行前 `ls -d <前缀>*` 确认前缀未用过，换新前缀重跑；已有证据不会被覆盖，但运行器日志 `<前缀>.log` 会被替换 |
| 管理页开关点击后断言 `aria-checked` 时有时失败 | 即改即存的开关先在本地翻转，保存后整行或详情重绘，失败时再翻回 | 等可观察的结果：主操作停用或恢复、状态标签变化或「已保存，…」提示，不要只读开关自身的 `aria-checked` |
| `verify-windows.mjs:458` 等「directoryPicks === 1」超时；`verify-management-pages-windows.mjs` 等 `#extension-scope-note` 隐藏超时 | 装了 WSL 时没有工作区就点发送或选工作区，先弹工作区菜单而不是目录对话框，这两个脚本仍按直接弹对话框写（WSL 提速任务遗留）；2026-12-14 在改动前的 `web-candidate-4`、`browser-candidate-4` 上同样失败 | 判为既有漂移，在验收记录中注明基线结果；修脚本时改用 `testing/workspace-chip.mjs` 的 `clickSend`/`chooseFolder` |
| 脚本在早期断言失败，后续步骤全部未执行 | 产品文案或默认值变化后脚本断言过期；也可能是改动前就存在的漂移 | 逐处修正后重跑直到退出码为 0；判断是否为既有漂移时，用 `git show HEAD:<脚本>` 的旧版本对改动前的候选包跑一次基线，同样失败即为既有漂移 |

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
