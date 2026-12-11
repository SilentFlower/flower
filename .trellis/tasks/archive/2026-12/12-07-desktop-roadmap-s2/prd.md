# Desktop 路线图第二节：可靠性与体验小项

## Goal

Flower Desktop 转为通用桌面 Agent（0.1.10）后，补齐路线图第二节中改动小、用户感知强的一批能力：长任务不再因网络、限流或公司代理中断；代码类回复可读可复制；常用操作有快捷键；会话多了也好找好管。

## Background

- 路线图来源：2026-12-04 与 Cindy、QoneAgent 的对照盘点《Flower 和 Cindy、QoneAgent 比还缺什么》第二节，2026-12-07 按代码核对后用户确认实施。
- 调研记录：[渲染与重新回答](research/rendering-and-regenerate.md)、[可靠性、日志与压缩](research/reliability-logs-compaction.md)、[侧栏与快捷键](research/sidebar-and-shortcuts.md)。

### 已确认的现状

**模型请求与可靠性**
- 模型 HTTP 请求在 Main 发出：worker `model` 帧 → `runtime-host.mjs` → `gateway.mjs:69-103`，底层为 openai SDK 7.59.0 与 Node 全局 fetch。
- 完全没有重试：pi-ai 调 SDK 时写死 `maxRetries: 0`，agent-runtime 与 pi-agent-core 也无重试。
- `runtime-host.mjs:157-166` 把原始错误替换为固定文案，401、429、5xx、断网在界面上都显示「模型运行失败」；180 秒总超时（`gateway.mjs:92`）推断会显示为「已取消」。
- 手动重试（`main.mjs:2928`）用原输入新开一轮；失败轮已执行的工具不回滚。正文尚未输出（`context-window.ts` 中 `published` 为假）前重试不会产生重复内容。
- 跟随系统代理的（Chromium 网络栈）：MCP HTTP 与登录、Windows 稳定渠道更新、内置浏览器。不跟随的（Node fetch）：模型请求、模型列表、自动标题、压缩摘要、MCP 令牌主动刷新。
- Electron 45.3.2 内置 Node 24.22.2；`net.fetch` 支持 PAC、NTLM、Kerberos，Basic 认证需处理 `login` 事件。

**日志、诊断与压缩**
- Main、Host、Worker 都没有日志文件，worker 输出被丢弃，原始错误不保存。设置页没有「通用」或「诊断」栏目。
- 自动压缩触发线写死为「窗口 − 输出（≤4096）− 8% 预留」，约为窗口的 72%～92%；`RuntimeOptions` 与 `createContextWindow` 没有可配置项。手动压缩已上线。

**代码块渲染**
- marked 18.0.11 由 `index.html:26` 同步加载；`code()`（`ui/markdown.js:106-109`）只做转义，不使用语言标记；流式更新 `updateBlocks`（`:134-147`）要求同一输入输出确定。
- CSP 拦截内联 `style` 属性与 `<style>` 元素（Chrome 143 同 meta 实测，未在 Electron 45 复测）：highlight.js、Prism 只依赖类名不受影响；KaTeX 须用 DOM 方式 `katex.render`；mermaid 与 Shiki 的样式会失效。
- 体积：highlight.js 浏览器包约 129KB（`@highlightjs/cdn-assets`）；KaTeX 约 4.8MB；mermaid 连同依赖约 208MB。安装包以 `npm ci --omit=dev` 打入整个 node_modules。
- 复制可复用 `copy-text` IPC（`main.mjs:3037-3040`，上限 20 万字符）。

**重新回答**
- 最接近的现成路径是第三档「编辑重发」（原文不改直接提交）：任意成功轮可用，新建「· 编辑重发」会话、原会话与旧回答保留，不撤销文件、不带技能，运行中或有排队时拒绝。同一会话内截断消息没有现成接口。

**侧栏会话**
- `workbench.json` 的会话条目没有时间字段；列表顺序即创建先后（新会话在前，`main.mjs:1677`），渲染层只把置顶排前（`renderer.js:773-787`）。可用时间只有 `sessions/<id>.json` 中每次请求的 `startedAt/endedAt`，分叉会话沿用原会话请求时间。
- `loadLocal` 以 `...entry` 读入会话条目，新增字段会原样保留。
- 归档会影响正文搜索、中断横幅、右栏后台任务、自动化回写、子代理通知、选中会话，以及渲染层「列表变短即视为删除」的缓存回收（`renderer.js:1204-1217`）；移除工作区时渲染层与 Main 的计数口径不同（`main.mjs:1776`）。
- 自动化每运行一次新建一个同名会话。会话相关提醒都经 `remind()`（`main.mjs:1065`），目前没有任何通知设置。

**快捷键**
- 全局只有 Ctrl/Cmd+K（`renderer.js:1035`）；Windows 不设应用菜单（`main.mjs:3083`），Ctrl+R、Ctrl+W 等均未绑定；macOS 菜单占用 Cmd+H/Q/M 与编辑类快捷键。
- 焦点在终端 iframe 或浏览器视图时，渲染层的全局快捷键收不到。新建会话、折叠侧栏、打开设置、开关右栏都有现成函数；会话内查找与快捷键帮助需新做。

## Decisions

- D1 范围与拆分（2026-12-07 用户确认）：路线图第二节全部纳入，拆为四个子任务，按下表顺序推进；**Mermaid 本批不做**——连同依赖约 208MB 会使安装包与更新包翻倍，且需放宽 CSP 或另做隔离渲染，以后单独评估。本批 Mermaid 代码块按普通代码高亮显示。
- D2 Mermaid 复议（2026-12-08 用户确认）：Flower 以写报告、分析表格、改文件为主，Mermaid 只在用户主动要图时出现，维持暂缓；也不在系统提示中限制模型输出 Mermaid。

## Child Tasks

| 顺序 | 子任务 | 交付 |
|---|---|---|
| 1 | [可靠性与诊断](../12-07-desktop-reliability-diagnostics/prd.md) | 自动重试与退避、区分错误文案；模型请求跟随系统代理；运行日志与设置中的诊断入口；自动压缩开关与阈值 |
| 2 | [代码渲染](../12-07-desktop-code-rendering/prd.md) | 代码高亮与复制按钮；KaTeX 公式 |
| 3 | [重新回答与快捷键](../12-07-desktop-regenerate-shortcuts/prd.md) | 对已成功回答的重新回答；Ctrl+N、Ctrl+B 等快捷键与帮助面板 |
| 4 | [侧栏会话管理](../12-07-desktop-sidebar-sessions/prd.md) | 侧栏日期分组与排序；会话归档；会话免打扰 |

## 交付对照

2026-12-08 四个子任务全部完成并推送到 `origin/v2`，各子任务状态为 completed、Close 已完成。

| 路线图第二节 | 结论 | 子任务 · 提交 | 调整与说明 |
|---|---|---|---|
| 模型请求自动重试与退避、区分错误文案 | 已交付 | 可靠性与诊断 · `ee60cbdf` | 只在正文输出前重试；正文已输出后的续传不做 |
| 模型请求跟随系统代理 | 已交付（扩展） | 可靠性与诊断 · `ee60cbdf` | 另增诊断页网络代理选项（该子任务 D1）；Basic 认证代理凭据弹窗、SOCKS、按服务设置代理不做 |
| 运行日志与诊断入口 | 已交付 | 可靠性与诊断 · `ee60cbdf` | 诊断包导出为单个文本文件（该子任务 D2） |
| 自动压缩开关与阈值 | 已交付 | 可靠性与诊断 · `ee60cbdf` | 不按模型分别设置阈值 |
| 代码块高亮与复制按钮 | 已交付 | 代码渲染 · `2a1a41d9` | 另加 PowerShell 与批处理高亮（该子任务 D2）；导出与复制为图片同步支持；行号、折叠、语言自动识别不做 |
| KaTeX 公式 | 已交付 | 代码渲染 · `2a1a41d9` | 行内公式支持 `$…$`（该子任务 D1） |
| Mermaid 图 | 暂缓 | — | 连同依赖约 208MB，且需放宽 CSP 或隔离渲染（D1）；复议后维持暂缓（D2）。Mermaid 代码块按普通代码高亮显示 |
| 对已成功回答重新回答 | 已交付（调整） | 重新回答与快捷键 · `729241c9` | 只针对最后一轮成功回答，在原会话原地替换，不保留多版本（该子任务 D1） |
| 常用快捷键与帮助 | 已交付（调整） | 重新回答与快捷键 · `729241c9` | Ctrl/Cmd + N/B/J/K/,/斜杠，macOS 只认 Cmd；会话内查找、自定义快捷键、应用菜单栏不做（该子任务 D2） |
| 侧栏日期分组与排序 | 已交付 | 侧栏会话管理 · `22dca4cd` | 最近活动 / 创建时间两种排序；拖拽手动排序与日期组折叠不做 |
| 会话归档 | 已交付 | 侧栏会话管理 · `22dca4cd` | 自动归档与归档工作区不做 |
| 会话免打扰 | 已交付（新增） | 侧栏会话管理 · `22dca4cd` | 只静音完成与失败提醒，待批准、待回答照常（该子任务 D1）；不做全局开关 |

## Cross-Child Acceptance

- [x] 每个子任务完成后，Desktop 全仓测试、类型检查与 Biome 检查通过，并在 Windows 候选包上完成工作台主流程回归。
  - 证据：各子任务 `verification.md`。
    - Desktop 全量测试依次为 232、237、243、250 项，除 2 项 Windows 专用跳过外全部通过；根 `npm run build && npm run typecheck` 与 Biome 均通过。
    - 每个子任务都在自己的 Windows 候选包上跑了新验收脚本与回归。
  - 回归中的既有失败都在改动前的候选包上以同样方式复现，并记录了基线：`verify-windows.mjs:522`、`verify-panel-layout-windows.mjs:196`、`verify-management-windows.mjs:48`、`verify-write-permission-windows.mjs:141/272`。这些脚本需另行修复。
- [x] 四个子任务完成后，路线图第二节各项逐项标注已交付或调整理由（Mermaid 记为暂缓）：见上方「交付对照」。

各子任务的产品取舍已于 2026-12-07 由用户逐项确认，记录在对应子任务 PRD 的 Decisions 中：可靠性与诊断增加网络代理选项；代码渲染行内公式支持 `$…$`；重新回答在原会话中只针对最后一轮；免打扰不静音「待批准」「待回答」。
