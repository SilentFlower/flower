# Desktop 代码渲染验收

## 候选包

- 最终候选：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerCodeRendering-QA/candidate-3 --version 0.1.11`，ASAR SHA-256 `a646462aa3eb7fc09786449c91babf30a57b4f7845d400a652ee0a1ea78d80ef`。版本号 0.1.11 仅用于本地验收，避免启动时从公开频道下载更新。
- `candidate-2`（ASAR `d8046804…7690`）早于 Check-All 修复（CHK-001～003）。下表的验收与回归结果在 `candidate-2` 上取得；修复后在 `candidate-3` 上重跑 `verify-markdown-windows.mjs`（`recheck-3-markdown`）与 `verify-ux-tier3-windows.mjs`，均通过。
- `candidate-1`（ASAR `b5612f1f…5403`）早于 `pre` 外边距修复。`verify-markdown-windows.mjs` 在它上面同样通过，截图显示代码块内上下各多出约 13px 浏览器默认外边距；修复后打出 `candidate-2`。
- 打包裁剪：ASAR 中 `katex` 只剩 `LICENSE`、`package.json`、`dist/katex.min.js`、`dist/katex.min.css` 与 `dist/fonts`（60 个文件）；`@highlightjs/cdn-assets` 只剩 `LICENSE`、`package.json`、`highlight.min.js`、`languages/{powershell,dos}.min.js`、`es/package.json` 与 `es/languages/{powershell,dos}.min.js`。ASAR 为 164,477,516 字节，比上一子任务的 `candidate-3`（162,913,627）多约 1.5MB。

## 实施前与实施中的实测（Linux）

- 无头 Chrome 143，使用与 `index.html` 相同的 CSP：`katex.render` 在 template 内容中绘制后移入文档，尺寸与无 CSP 时一致；`renderToString` 经 innerHTML 插入时分式塌缩（23px，正常为 48px）。
- 按 `index.html` 的真实加载顺序运行渲染层（`/tmp/flower-probe/app`）：
  - 模块脚本 `markdown-syntax.mjs` 在 `markdown.js` 之前就绪。
  - 代码块与公式渲染正确。
  - 流式更新后横向位置保持 200，未变的代码块与公式节点没有被替换。
  - 程序触发的点击不复制。
  - 深浅主题切换后颜色变化。
  - KaTeX 字体已加载。
- 源码启动模拟（应用目录下没有 `node_modules`）：初次渲染为原文，从仓根补载 marked、hljs 及两个语言文件、katex 与 `katex.min.css` 后自动重新渲染，PowerShell 高亮与公式正常。
- 窄窗横向溢出复现：`.tier3-share-piece` 缺 `min-width: 0` 时宽 1296px、`pre` 不能滚动；补上后宽 400px、`pre` 内部滚动。

## 验收标准逐条对应

| 验收标准 | Linux 证据 | Windows 证据（`candidate-2`，`accept-2-markdown`） |
| --- | --- | --- |
| `ts`、`python`、`json`、`bash`、`powershell`、`bat` 代码块高亮，未标注语言为纯文本；深浅主题下配色清晰，切换主题无需刷新 | `markdown.test.mjs`「代码块按标注语言高亮…」：7 种语言有 `hljs-` 类、去标签后与原文一致；无语言、mermaid、4 空格缩进不高亮；超过 10 万字符按纯文本。浅色配色对比度全部不低于 4.5 | 6 种语言及 `ps1` 别名均有高亮类，语言名为原始标记；无语言块没有语言名，mermaid 显示语言名、不高亮。`.hljs-keyword` 浅色 `rgb(207, 34, 46)`，切到深色后不刷新即为 `rgb(255, 123, 114)`（截图 `浅色-代码高亮.png`、`深色-代码高亮.png`） |
| 流式输出长代码块时高亮随之更新，滚动与横向滚动位置不跳动 | `markdown.test.mjs`「同一原文两次渲染输出一致」 | 回复停在未闭合的长代码块时把 `pre.scrollLeft` 设为 200、会话区上移，补完代码块后 `scrollLeft` 仍为 200，会话区 `scrollTop` 前后均为 1448；代码原文完整 |
| 点击「复制」（含键盘触发）后剪贴板内容与代码原文逐字一致，按钮短暂显示「已复制」 | — | 鼠标点击 ts 块、键盘 Enter 触发 powershell 块，主进程剪贴板替身记录的两段文字与原文逐字一致，按钮显示「已复制」后恢复「复制」 |
| PRD 四个公式样例按公式显示；「价格 $5 和 $10」保持普通文字；错误公式显示原文；断网时正常 | `markdown.test.mjs`「公式输出占位并保留原文…」：6 处占位、价格与代码中的 `$` 保持原样、属性转义；`markdown-syntax` 分词规则 | 4 个样例均有 `.katex` 节点，积分块高 41.9px（上下限排版生效）；`$\frac{$` 为原文；价格段落原样；`document.fonts.check("16px KaTeX_Main")` 为真；全程无外部 http(s) 请求（截图 `浅色-公式.png`、`深色-公式.png`） |
| 导出 HTML 离线打开时代码有配色、公式可读；复制为图片不含按钮文字，公式为原文；右栏 `.md` 预览与回复一致 | `conversation-tier3.test.mjs`「导出 HTML 的代码按语言高亮…」：`hljs-` 类、内嵌 `light-dark()` 配色、2 处 `<math`、错误公式与价格原文、无脚本与外链 | 导出文件含 ts 与 powershell 高亮、内嵌配色、4 处 `<math`，无脚本、外链与字体。复制为图片：画布文字含代码原文与 `$$\int_0^1 x^2\,dx$$` 等 TeX 原文，不含「复制」和语言名行。右栏打开 `公式.md`：`ts` 标题栏、高亮与 2 个公式（截图 `右栏-公式预览.png`） |
| Desktop 全仓测试、类型检查、Biome 通过；Windows 实机验收与回归 | 修复后 Desktop 237 项（235 通过、2 项 Windows 专用跳过）；根 `npm run build && npm run typecheck`；`npx biome check apps/desktop` | 见下节 |

## Windows 回归（`candidate-2`）

| 脚本 | 结果 |
| --- | --- |
| `verify-markdown-windows.mjs` | 通过，含原有流式、历史、链接、复制原文、错误文案、重启比对与窄窗断言。两处既有漂移已解决：路径核对竞态改为比对前等待；窄窗断言（`scroll.code`：可视 427 / 内容 5053）随 `.tier3-share-piece` 修复恢复 |
| `verify-ux-tier3-windows.mjs`（导出 HTML、复制 Markdown、复制为图片） | 通过 |
| `verify-subagents-windows.mjs`（子代理记录渲染） | 通过 |
| `verify-ux-tier1-windows.mjs`（流式阅读与推理预览） | 通过 |
| `verify-panel-layout-windows.mjs` | 停在第 196 行「右侧展开时窗口外扩宽度等于面板宽度」。改动前的候选包（`FlowerReliability-QA/candidate-3`）以同一脚本在同一行同样失败（`layout-base-reliability3b`），属既有漂移，与本任务无关；上一子任务的回归清单中也没有这个脚本 |
| `verify-preview-windows.mjs` | 不适用：脚本测的是 `testing/preview` 样例应用（`h1`「本地隔离演示」、`#start`、`window.flowerPreview`），工作台没有这些元素，启动后等待 `#start` 超时。右栏 `.md` 预览由 `verify-markdown-windows.mjs` 直接验收 |

## 已知限制

- macOS 未实机验收：打包脚本 `release-macos.mjs` 的裁剪清单与 Windows 相同，只核对了代码。
- `\href`、`\url` 等受限命令按 KaTeX 默认显示为红色命令名，不执行；这不是语法错误，不在 R7 范围内。

## Check-All 修复（第 1 轮）

| 问题 | 修复 | 证据 |
| --- | --- | --- |
| CHK-001 段内 `\[…\]` 误判为公式 | 段内只认 `$$…$$` 为显示公式，`\[…\]` 只在块级识别；修复中发现块级 `$$`/`\[` 可跨空行配对（同类根因），一并限定为不跨空行 | `markdown.test.mjs`：`参考文献 \[1\] 与 \[2\]`、`\[注\] 这是说明` 保持原样，段落下一行起的 `\[ … \]` 仍为块级公式，相隔几段的 `$$` 不配对；多行 `aligned` 仍为块级公式 |
| CHK-002 列表、引用中的代码块复制为图片带标题栏文字 | `imageText` 先删除全部 `.code-header` | `candidate-3` 验收：列表内代码块在图片中为「1. 安装依赖npm install --omit=dev」，画布文字不含「复制」 |
| CHK-003 高亮缓存按条数淘汰 | 改为按字符计容量（键与高亮结果合计不超过 1,000,000 字符），命中移到末尾 | `markdown.test.mjs`：300 个中间版本后稳定代码块只高亮 1 次；无头 Chrome 探针（暴露缓存的副本）：约 53KB 代码块逐帧输出 300 次后缓存 8 条、896,167 字符，记账与实际一致，稳定代码块仍在缓存中 |
