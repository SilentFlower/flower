# Desktop 可靠性与诊断验收

## 候选包

- 最终候选：`npm run package:windows -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> D:\FlowerReliability-QA\candidate-3 --version 0.1.11`，ASAR SHA-256 `64d3b263b2c53c04c943bb3bda594b23cfcb65860dfe874001be8fbde7475309`。版本号 0.1.11 仅用于本地验收，避免启动时从公开频道下载 0.1.10。
- `candidate-1`（只替换 `net.fetch` 的闸门包）与 `candidate-2`（Check-All 修复前）早于最终代码；回归脚本结果在 `candidate-2` 上取得，修复只涉及重试状态样式、压缩按钮重绘与日志耗时字段，由 `candidate-3` 上的两套新验收覆盖。
- 自签证书 `*.flower.test` 只放在 `D:\FlowerReliability-QA\tls`，用于代理验收；主进程替身只信任 `.flower.test`。

## 步骤 1 闸门：Electron net.fetch 承载 openai SDK 流式响应

`candidate-1` 上 `verify-model-reliability-windows.mjs` 阶段 1（`evidence-3`）：

- 回复分 10 片、每片间隔 500 毫秒：界面显示到「片段2」时尚未收到「片段10」，最终完整（逐块到达，无整体缓冲）。
- 第 3 片后点「取消任务」：状态为已取消，服务端连接随即关闭，之后不再显示新分片。
- 服务端返回 307：请求失败，跳转目标未被请求。
- 主进程直接调用 `net.fetch` 的形态：跳转被拒为 `Attempted to redirect, but redirect policy was 'error'`；连接重置为 `net::ERR_EMPTY_RESPONSE`，输出中途断开为 `net::ERR_INCOMPLETE_CHUNKED_ENCODING`，拒绝连接为 `net::ERR_CONNECTION_REFUSED`，均为 `Error` 且没有 `code`；`retry-after` 与 `retry-after-ms` 可读；`credentials: "omit"` 正常应答。本机开着系统代理（Clash）时，无法解析的域名由代理返回 502。
- Chromium 在复用的长连接上遇到重置会自动用新连接重发一次，回环夹具因此在每次应答后关闭连接，保证故障脚本落在新连接上。
- 回归：`verify-model-suite-windows.mjs`、`verify-ux-tier1-windows.mjs`、`verify-mcp-permissions-windows.mjs` 通过。

## 验收标准逐条对应

| 验收标准 | Linux 证据 | Windows 证据（`candidate-3`，`accept-3-model`、`accept-3-diagnostics`、`pac-1`；长流 `r2-long`） |
| --- | --- | --- |
| 503 → 429（Retry-After: 2）→ 连接重置 → 成功，界面先后显示重试状态，日志 3 次重试 | `gateway-retry.test.mjs` 第 1 项；`reliability-desktop.test.mjs`「正文输出前的 503、429、连接重置…」：`model-retry` 帧 attempt 1/2/3、日志 3 条 `model-retry` 与 1 条 `retries: 3` 的成功记录 | 阶段 2：回复头依次为「服务暂不可用，N 秒后第 1 次重试」「请求过于频繁，N 秒后第 2 次重试」「连接中断，N 秒后第 3 次重试」，每秒刷新，最终已完成；倒计时为提醒色 `rgb(168, 95, 10)`、无首包扫光；日志 3 条 `model-retry`（第 3 次 `code` 为 `net::ERR_EMPTY_RESPONSE`），各带 `durationMs` |
| 401 不重试，显示认证失败与状态码；429 + Retry-After 120 直接显示请求过于频繁 | `gateway-retry.test.mjs` 第 2 项（另含额度不足、400、501）；`reliability-desktop.test.mjs` 401 用例 | 阶段 3：「认证失败，请在模型设置中检查 API Key。（HTTP 401）」「请求过于频繁，请稍后重试。（HTTP 429）」，均只请求一次、10 秒内结束 |
| 正文输出一半后断开不自动重试，文字保留，可「重试」 | `gateway-retry.test.mjs` 第 4 项 | 阶段 4：只请求一次，保留「已经输出的一半」，失败说明为「无法连接模型服务…」，点「重试」后新一轮完成 |
| 重试等待中点「停止」，以取消结束、不再请求 | `gateway-retry.test.mjs` 第 5 项；`reliability-desktop.test.mjs` 等待中停止 | 阶段 5：倒计时中点「取消任务」为已取消，6 秒内没有新请求 |
| 持续输出 4 分钟的流完整收到；静默超过 120 秒显示「请求超时」 | `gateway-retry.test.mjs` 第 6、7 项（毫秒级策略） | `r2-long`：241 片、每片 1 秒的回复完整收到；输出后静默 130 秒显示「请求超时：模型服务连续 120 秒没有返回数据。」，状态为「未完成」而非「已取消」 |
| 三种代理选项：「手动」时模型请求与 MCP HTTP 走代理，「不使用代理」时直连，「跟随系统」含 PAC，重启后保留 | `network-settings.test.mjs`；`reliability-desktop.test.mjs` 保存代理与重启；`native-panels.test.mjs` 浏览器分区；`mcp-oauth.test.mjs` 到期令牌经注入 fetch 刷新 | 阶段 7：模型服务地址 `https://model.flower.test:<端口>`（只能经代理解析）。「手动」经回环代理 CONNECT 完成；「不使用代理」直连失败（`net::ERR_NAME_NOT_RESOLVED`）且代理无记录；重启后诊断页仍为「不使用代理」并保留地址；「跟随系统」下同一请求经本机系统代理（Clash `127.0.0.1:7890`）失败为 `net::ERR_CONNECTION_CLOSED`。阶段 8：MCP 客户端注册、换取令牌、连接及令牌失效后的刷新经代理隧道完成。阶段 9（`--system-pac`，经用户授权）：临时把 `HKCU\…\Internet Settings` 的 `AutoConfigURL` 指向回环 PAC，「跟随系统」下模型请求经该代理完成；结束后删除该值，注册表与运行前逐项一致 |
| 日志在系统日志目录、字段齐全、无正文与密钥，5MB 轮转、清理 7 天前文件 | `run-log.test.mjs` 5 项；`reliability-desktop.test.mjs` 日志不含提问原文、API Key 与 Base URL 路径 | 诊断阶段 1–2：日志在 `<资料目录>\logs`；8 天前的文件已删除；预置约 5MB 的当前文件后轮转为 `flower-desktop-20261207-…log`，单个文件不超过 5MB；每行为 JSON，含 `t`、`p`、`c` 与 `host`、`status`、`durationMs`、`retries`；`app-start` 记录 Electron 45.3.2、Chromium 156、Node 24.22.2；MCP 连接失败只记 `net::ERR_CONNECTION_REFUSED`；全部文件不含提问特征串、API Key、MCP 地址中的令牌、请求头与 Base URL 路径 |
| 诊断页显示版本，可打开日志目录、复制诊断信息、导出诊断文件，文件无会话与密钥 | `reliability-desktop.test.mjs` 诊断用例 | 诊断阶段 3–4：显示应用、平台、系统、Electron、Chromium、Node、pi 版本与日志目录；「打开日志目录」打开该目录；复制的诊断信息不含密钥；导出文件含诊断信息与日志段落，不含会话正文与密钥，同名再次导出提示「目标文件已存在」；1282 与 660 像素宽无横向溢出（截图 `01-诊断页.png`、`04-窄窗诊断页.png`） |
| 阈值 50% 时约 50% 触发压缩；关闭后不再自动压缩并出现手动压缩入口；设置重启后保留 | `context-window.test.ts` 阈值、找不到切点照常发送、关闭后上下文已满三项；`reliability-desktop.test.mjs` 自动压缩设置用例（含重启后由初始化帧下发） | 诊断阶段 5：16384 窗口、阈值 50%，上一轮后已用 6691（41%）时下一轮触发压缩并显示「以上对话已自动压缩为摘要」（缺省 80% 此时不会触发）。阶段 6：关闭后不发摘要请求，失败说明为「上下文已满。自动压缩已关闭，请先压缩上下文后再重试。」，旁边「压缩上下文」可用；压缩进行中按钮说明变为「取消压缩，保留原上下文」，完成后提示已压缩（截图 `03-上下文已满.png`）。阶段 7：重启后关闭与 50% 保留 |
| Desktop 全仓测试、类型检查、Biome 通过；Windows 主流程回归 | Desktop 232 项（230 通过、2 项 Windows 专用跳过）；共享运行时 53 项、code-reviewer 194 项；根 `npm run build && npm run typecheck`；`npx biome check apps/desktop packages/agent-runtime` | 见下节 |

## Windows 回归（`candidate-2`）

| 脚本 | 结果 |
| --- | --- |
| `verify-model-suite-windows.mjs`、`verify-model-presets-windows.mjs`、`verify-title-windows.mjs`、`verify-mcp-permissions-windows.mjs`、`verify-general-agent-windows.mjs`、`verify-native-panels-windows.mjs`、`verify-ux-tier1-windows.mjs` | 退出码 0 |
| `verify-markdown-windows.mjs` | 第 283 行（改动前为 281 行）回复路径核对竞态：快照早于核对完成，多出 `data-path-pending`。改动前候选包（`git show HEAD:` 的脚本）3 次中 2 次在同一处失败，属既有竞态。用仅验收用的副本在比对前等待核对完成，新增断言全部通过（第 260 行回环 400 显示「模型服务拒绝了请求，请检查模型名与服务设置。（HTTP 400）」，重启后仍为同一文案），随后停在第 311 行代码块横向滚动，与改动前候选包第 306 行的既有漂移相同 |
| `verify-windows.mjs` | 停在第 522 行顶栏「后退」，规范已记录的既有漂移 |

## 人工补充与已知限制

- NTLM/Kerberos 集成认证代理需要公司网络环境，未验收；Chromium 网络栈自动处理，设计中定为人工补充项。
- macOS 未实机验收：日志目录为 `~/Library/Logs/<应用名>`；macOS 应用更新由系统网络栈处理，不受应用内代理设置控制。
- 内部 QA 更新渠道仍走 Node fetch，不受应用内代理设置控制。
- 重试倒计时只在主会话当前回复显示；子代理与侧边追问的重试只写日志，最终失败文案仍按分类显示。
