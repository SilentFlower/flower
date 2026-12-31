# 网络代理、运行日志与诊断导出

## Scenario: 网络代理

### 1. Scope / Trigger

- 触发：改动 `network-settings.mjs`、Main 的 `networkFetch`、启动时与 `save-proxy` 的 `setProxy`、`native-panels.mjs` 的分区代理、`mcp.mjs` 的令牌提供者包装，或设置「诊断」中的代理表单。

### 2. Signatures

```js
normalizeProxy({ mode, url }) // → { mode: "system"|"direct"|"manual", url? }；切到 system/direct 保留合法的手动地址
proxyConfig(setting)          // system → { mode: "system" }；direct → { mode: "direct" }；manual → { mode: "fixed_servers", proxyRules: "http://host:port" }
readProxySetting(path)        // 缺失、损坏、不合规 → { mode: "system" }
// <userData>/local-workbench/network.json：{ proxy: { mode, url? } }
// preload：saveProxy(mode, url) → 规范化后的设置；diagnostics().proxy
// Main：const networkFetch = app.isPackaged ? (input, init) => net.fetch(input, init) : undefined
createNativePanelHost({ ..., proxy: () => proxyConfig(proxy) }) // 返回对象新增 setProxy(config)
```

### 3. Contracts

- 生效范围：`networkFetch` 交给模型流、自动标题、模型列表（压缩摘要经 Host 同一路径）、MCP 管理器与联网搜索服务；`session.defaultSession.setProxy` 同时覆盖 Windows 稳定渠道更新的 `net.request`；内置浏览器的持久分区 `persist:flower-browser` 首次创建时套用（套好之前不交出分区）、之后经 `nativePanels.setProxy` 同步，读网页的 `net.request` 与脚本渲染都用这个分区，随它的代理。命令工具、MCP stdio 子进程、QA 更新渠道（Node fetch）与 macOS 更新不受影响。
- 时机：`app.once("ready")` 在创建窗口前同步读取 `network.json` 并 `await setProxy`，早于 MCP 预热与更新检查；失败写 `proxy-failed` 日志并保持 Chromium 默认。`save-proxy` 串行执行：校验 → 写文件 → 默认会话与浏览器分区 `setProxy`，只影响新请求，进行中的模型流不断开。
- 手动代理只接受 `http:`、无用户名密码、路径为空或 `/`、无查询与片段，规范化为 `http://${url.host}`；Chromium 默认不代理回环地址，本机模型服务仍直连。
- `net.fetch` 请求带 `redirect: "error"` 与 `credentials: "omit"`（Node fetch 忽略后者）。
- MCP：pi-mcp 到期前的主动刷新固定用全局 fetch、不跟随代理。注入 fetch 时把 `token()` 包装为「等待进行中的刷新后读取已保存令牌」，过期由服务返回 401，再由传输层用注入的 fetch 刷新。
- 不处理 `app.on("login")`：Basic 认证代理按连接错误失败，提示检查网络或代理。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `mode` 不在三者之中 | 「无效的代理设置。」 |
| `https:`、`socks5:` 地址 | 「只支持 HTTP 代理地址。」 |
| 带用户名密码 | 「暂不支持需要用户名密码的代理。」 |
| 空、带路径/查询/片段、超过 2048 字符 | 「请输入形如 http://主机:端口 的 HTTP 代理地址。」 |
| 已写文件但 `setProxy` 失败 | 「代理设置已保存，但未能生效，请重启应用。」，记 `proxy-failed` |

### 5. Scenarios and Examples

- Normal：选「手动」填 `http://127.0.0.1:7890/` → 保存为 `http://127.0.0.1:7890`，模型请求经该代理 CONNECT。
- Base：没有 `network.json` → 跟随系统（含 PAC）；开发与测试未打包时仍走 Node fetch，代理不生效。
- Incorrect use：把代理设置放进 `workbench.json`，它在页面 `dom-ready` 后才读取，启动后的更新检查与 MCP 预热已经按旧设置发出。
- Correct handling：单独的 `network.json`，在 `ready` 中创建窗口前读取并应用。
- Incorrect use：测试启动 Main 后立即调用 preload；ready 处理先 `await setProxy` 才建窗口，harness 仍持有旧窗口的 sender，报「窗口来源无效」。
- Correct handling：`desktop-harness.mjs` 的 `launch()` / `restart()` 等到新窗口加载；直接调用 `launch()` 的测试要 `await`。

### 6. Tests Required

- `testing/network-settings.test.mjs`：合法与非法地址（IPv6、缺省端口、https、socks、凭据、路径、查询、片段、超长）、模式映射、文件缺失与损坏。
- `testing/reliability-desktop.test.mjs`：启动时 `setProxy({ mode: "system" })`；`saveProxy` 校验、写文件、假 `setProxy` 收到 `fixed_servers`；切到 direct 保留地址；重启后在 ready 阶段按文件生效。
- `testing/native-panels.test.mjs`：分区创建时与变更时收到配置。
- `testing/mcp-oauth.test.mjs`：本机记录的令牌已到期时照常发送，401 后经注入 fetch 刷新，全局 fetch 不被调用（去掉包装即失败）。
- Windows `verify-model-reliability-windows.mjs --tls <证书目录>`：阶段 7 用只能经代理解析的 `https://model.flower.test`（`fixtures/http-proxy.mjs`，主进程替身只信任 `.flower.test` 自签证书）核对手动、不使用代理、重启保留与跟随系统；阶段 8 MCP 注册、换令牌与刷新经代理（OAuth 端点须 HTTPS）；`--system-pac` 临时改写并恢复 `HKCU\…\Internet Settings` 的 `AutoConfigURL`，须经用户授权后运行。

## Scenario: 运行日志与诊断

### 1. Scope / Trigger

- 触发：改动 `run-log.mjs`、`diagnostics.mjs`、Main 的日志记录点与 `diagnostics` / `open-log-folder` / `export-diagnostics`，Host 的 `onLog` 与 worker 的 `log` 帧，`mcp.mjs` 的 `log` 选项，或 `ui/diagnostics.js`。

### 2. Signatures

```js
createRunLog({ directory, maxBytes = 5 MiB, keepDays = 7, now, home }) // → { directory, write(entry), files(), flush() }
redact(text, home)
// 行：{ t, p: "main"|"host"|"worker", c: <类别>, ...白名单字段 }
// 白名单：session request stop host status durationMs firstMs stallMs attempt retries delayMs kind code purpose outcome mode channel server transport exitCode reason message version platform arch electron chrome node
// 类别：app-start model-attempt model-retry model-failed proxy-changed proxy-failed mcp-failed update-failed worker-exit worker-timeout worker-error renderer-gone process-gone page-failed preload-failed page-unresponsive page-responsive graphics-fallback graphics-blank graphics-changed
// worker → Host：{ kind: "log", category: "worker-error", code?, message? }（其他类别丢弃）
diagnosticText(info, home) / diagnosticBundle(text, logs)
// preload：diagnostics() → { version, channel, platform, arch, system, electron, chrome, node, pi, logDirectory, proxy, text }
//          openLogFolder() / exportDiagnostics() → 保存路径 | false
```

### 3. Contracts

- 位置：`launchWorkbench` 设定 userData 后 `app.setAppLogsPath()`，Windows/Linux 为 `<userData>/logs`，macOS 为 `~/Library/Logs/<应用名>`，企业包为 `~/Library/Logs/<userDataName>`（应用名改不了，默认会和开源版混在一起）。当前文件 `flower-desktop.log`；写入后会超过上限时改名为 `flower-desktop-YYYYMMDD-HHmmss-SSS.log`。创建时与每次轮转后删除修改时间早于 7 天的 `flower-desktop*.log`。写入串行，任何文件错误静默。
- 内容：只记元数据。字符串经 `redact`（网址只留协议与主机，止于全角标点；`Authorization` 与 `Cookie` 请求头整段、`sk-`、JWT、`api_key`/`token`/`password` 等键值（值带引号时取到引号为止）与 32 位以上长串换成 `[redacted]`；主目录换成 `~`）并截断到 300 字符。模型错误只记 gateway 提取的错误码与连接错误码；MCP 连接失败不含 stdio 的 stderr。
- 诊断页的「检查结果」含 WSL 加速（`wsl-acceleration`，见「WSL 助手」）；导出改为诊断包，见 [诊断包](./diagnostic-pack.md)。
- 白屏排查：`renderer-gone` 只说明页面进程没了；`process-gone` 是显卡、网络等 Chromium 子进程退出（`kind` 为进程类型，启动失败时 `code` 为 Windows 错误码），须在 `ready` 前登记，正常退出与 Flower 自己派生的进程（`node.mojom.NodeService`，对话的工作进程另有 `worker-exit`）不记；`page-failed` 只记主框架、不记网址，-3（被新的加载取代）不算；`page-unresponsive` 之后没有 `page-responsive` 说明一直没恢复。正常启动只有 `app-start` 一行，不能据此判断启动卡住。
- 显卡卡住（只有 Windows，`workbench/graphics.mjs`）：
  - 画出 10 帧之前，页面每秒报一次状态，由主进程判断。看得见却 20 秒没有新的一帧（`no-frame`），或 20 秒一句不回（`no-answer`），才算卡住。加载慢、画得慢、最小化、锁屏都不算；画面出来以后再卡住也不管。
  - 不能只靠页面自己判断：显卡主线程卡住时页面脚本整个停住，日志里只有 `page-unresponsive`，没有 `process-gone`。也不能拿 `unresponsive` 当依据，它分不清是慢还是卡住。
  - 判定后记到 `graphics.json`，加 `--disable-gpu` 重新打开一次（`graphics-fallback`）。关了加速还是没画面就改回来，这个版本不再试（`graphics-blank`）。记不下来时不重开，免得反复重启。
  - 退出前先结束显卡进程：它卡住时 `window.destroy()` 会让主进程一直等下去。另开线程，5 秒后还没退完就直接结束自己。
  - 管不到的情形：显卡进程在建窗口之前就卡住时，主进程也停在那里，只能手动加 `--disable-gpu`。
- 属于某条对话的模型调用带 `session` 与 `request`，据此从日志对到轮次；编号带横线，不会被长串规则抹掉。
- 诊断信息：版本与平台、代理、压缩设置、模型服务（名称、主机、模型、上下文窗口、Key 是否设置）、MCP 服务（名称、HTTP 主机或命令文件名、状态），整体再经 `redact`。不含会话、Key、请求头、环境变量值与命令参数。
- 文本导出（只给企业阻断页与登录页，那时读不到对话）：保存对话框（默认「Flower 诊断 YYYY-MM-DD.txt」）→ `flush` → 诊断信息 + 各日志文件原文（按时间先后，以文件名为段落标题），`flag: "wx"`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 日志目录不可写 | 静默，不影响业务 |
| 非白名单字段、非有限数字 | 丢弃 |
| `shell.openPath` 返回错误说明 | 「无法打开日志目录。」 |
| 导出目标已存在 | 「目标文件已存在，请选择另一个文件名。」 |
| 保存对话框取消 | 返回 `false`，不写文件 |

### 5. Scenarios and Examples

- Normal：一次 503 后成功，日志为 `model-retry`（attempt 1、status 503、delayMs、durationMs）与 `model-attempt`（retries 1、status 200、durationMs；`firstMs` 为首个内容的等待，`stallMs` 为输出中途最长的停顿，用来区分模型服务断续与本机处理慢）。请求从接受到开始超过 1 秒时另记 `prepare-slow`（durationMs）。
- Base：没有日志文件时导出，日志段落为「（暂无）」。
- Incorrect use：网址规则匹配到 `[^\s"'<>]+`，「手动（http://127.0.0.1:7890）」中的全角括号被算进网址，解析失败后整段变成 `[url]`。
- Correct handling：网址止于全角标点（`　-〿`、`＀-￯`），路径中的中文仍属于网址并被去掉。

### 6. Tests Required

- `testing/run-log.test.mjs`：行格式与白名单、脱敏规则逐条、按 `maxBytes` 轮转且每个文件不超过上限、注入 `now` 与 `utimes` 的 7 天清理、目录不可写不抛错。
- `testing/reliability-desktop.test.mjs`：日志含 `app-start`，白屏的五个类别与各自不记的情形、不含网址与路径，重试场景的行与 `durationMs`，不含提问原文、回复、API Key 与 Base URL 路径；诊断信息与导出文件不含 Key、MCP 地址令牌、请求头与会话正文；同名导出报错、取消返回 `false`；`openLogFolder` 打开日志目录。
- Windows `verify-diagnostics-windows.mjs`：日志位置、清理与轮转、字段与脱敏、诊断页版本与三个按钮（替身记录 `shell.openPath` 与剪贴板，不影响用户桌面）、导出、阈值 50% 与关闭自动压缩后的手动压缩入口、重启保留、660 像素无横向溢出。
