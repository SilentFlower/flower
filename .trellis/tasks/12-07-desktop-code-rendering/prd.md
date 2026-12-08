# Desktop 代码渲染：高亮、复制按钮与 KaTeX

## Goal

Agent 能改代码、跑命令之后，回复里的代码块和公式会大量出现：让代码块有语法高亮、一键复制，让数学公式按公式显示。

## Background

- 父任务：[路线图第二节](../12-07-desktop-roadmap-s2/prd.md)，本任务排第 2；Mermaid 本批不做（父任务 D1）。调研见 [渲染与重新回答](../12-07-desktop-roadmap-s2/research/rendering-and-regenerate.md) A 节。
- marked 18.0.11 由 `index.html:26` 同步加载；`code()`（`ui/markdown.js:106-109`）只做转义，不使用语言标记。流式更新 `updateBlocks`（`:134-147`）逐个比较顶层节点，输出必须确定，否则节点被反复替换。
- `flowerMarkdown.view` 的调用方：回复正文（`ui/agent.js:1200`、`:1224`）、子代理（`ui/subagents.js:228`）、右栏 Markdown 预览（`ui/workspace-panel.js:156`）、自动化（`ui/workbench-automation.js:64`）；「复制为图片」（`ui/conversation-actions.js:38-56`）按顶层块 `textContent` 取文字。Main 侧导出使用另一个 `Marked` 实例（`conversation-export.mjs:1-22`）。
- CSP 拦截内联 `style` 属性与 `<style>` 元素，CSSOM 可生效：highlight.js 只依赖类名不受影响；KaTeX 须用 DOM 方式 `katex.render`，`renderToString` 经 innerHTML 的样式会被拦截。Chrome 143 同 CSP 实测：DOM 方式渲染到 template 后移入文档，尺寸与无 CSP 时一致，且重复渲染结果 `isEqualNode` 相等；Electron 45 由 Windows 验收复核。
- 体积：highlight.js 浏览器包约 129KB（`@highlightjs/cdn-assets`，npm 主包为 CommonJS 不能直接加载）；KaTeX 约 4.8MB，两者按 pdfjs 先例在打包时裁剪后合计约 1.7MB。新增依赖需改 `apps/desktop/package.json`、根锁文件、`index.html` 与 `testing/markdown.test.mjs` 的注入；安装包以 `npm ci --omit=dev` 打入 node_modules。
- 复制可复用 `copy-text` IPC（`main.mjs:3184-3187`，上限 20 万字符）。
- Windows 上命令工具经 `powershell.exe` 执行（`shell-runner.mjs:92-93`），回复中常出现 PowerShell 代码；highlight.js 常用语言包（36 种）不含 PowerShell。
- 现状下流式输出中正在增长的代码块每次更新都被整块替换，横向滚动位置归零（`updateBlocks` 的 `replaceWith`）。

## Decisions

- D1（2026-12-07 用户确认）采用推荐方案：行内公式支持 `$…$`（带防误判规则）。
- D2（2026-12-08 用户确认）：常用语言包之外另加 PowerShell（`powershell`/`ps`/`ps1`/`pwsh`）与批处理（`bat`/`cmd`/`dos`/`batch`）高亮。
- 技术方案见 `design.md`：highlight.js 浏览器包 + KaTeX DOM 绘制（CSP 下实测可用），渲染层与导出共用 `ui/markdown-syntax.mjs`。

## Requirements

### 代码块

- R1 代码块标注了 highlight.js 常用语言包内的语言或 PowerShell、批处理（D2）时语法高亮；未标注或不认识的语言按纯文本显示，不做自动识别。流式输出过程中同样高亮。超过 10 万字符的代码块不高亮，标题栏与复制照常。
- R2 高亮配色跟随应用深浅主题，切换主题后无需刷新。
- R3 代码块顶部常驻一条标题栏：左侧显示语言名（未标注时不显示语言），右侧「复制」按钮；按钮可用键盘触发，点击后复制代码原文（不含标题栏文字），并短暂显示「已复制」；超过复制上限（20 万字符）时按钮短暂显示「复制失败」。语言名为围栏中的原始标记（如 `ts`）。
- R4 Mermaid 代码块按普通代码显示（语言名为 mermaid）。
- R5 回复正文、子代理记录、右栏 Markdown 文件预览、自动化结果等所有 Markdown 渲染处表现一致。

### 公式

- R6 块级公式：`$$…$$` 与 `\[…\]`；行内公式：`\(…\)` 与 `$…$`。`$…$` 仅当开头 `$` 后不是空白、结尾 `$` 前不是空白且其后不紧跟数字时才视为公式，使「$5 和 $10」保持普通文字。代码块与行内代码中的 `$` 不处理。
- R7 公式有语法错误时原样显示 TeX 源码，不显示红色报错。
- R8 公式离线可用，所需字体与样式随安装包提供。

### 导出与复制

- R9 导出 HTML：代码块带高亮配色；公式输出为 MathML，离线打开即可显示，不嵌入字体。
- R10 复制 Markdown 保持原文不变。
- R11 复制为图片：代码块不含语言栏与复制按钮文字；公式按 TeX 原文写入。

## Acceptance Criteria

- [ ] 标注 `ts`、`python`、`json`、`bash`、`powershell`、`bat` 的代码块显示高亮，未标注语言的代码块为纯文本；深浅主题下配色均清晰可读。
- [ ] 流式输出一个长代码块时高亮随输出更新，滚动与横向滚动位置不跳动。
- [ ] 点击代码块「复制」（含键盘触发）后剪贴板内容与代码原文逐字一致，按钮短暂显示「已复制」。
- [ ] `$$\int_0^1 x^2\,dx$$`、`\[a^2+b^2=c^2\]`、`\(e^{i\pi}+1=0\)`、`$x^2$` 均渲染为公式；「价格 $5 和 $10」保持普通文字；错误公式显示 TeX 源码。
- [ ] 断网状态下公式正常显示（字体随包）。
- [ ] 导出的 HTML 离线打开后代码有配色、公式可读；复制为图片的结果不含「复制」等按钮文字，公式为 TeX 原文。
- [ ] 右栏打开含代码块与公式的 `.md` 文件，渲染与回复一致。
- [ ] Desktop 全仓测试、类型检查与 Biome 检查通过；Windows 候选包实机核对上述显示与复制。

## Out of Scope

- Mermaid 图（父任务 D1 暂缓）。
- 代码块行号、折叠、在右栏运行或预览 HTML。
- 未标注语言时的自动识别。
- 公式的复制为 TeX、编辑或缩放。
