# Research: 代码块高亮、复制按钮、Mermaid、KaTeX 与「重新回答」

- **Query**: 路线图第二节第 1 项（代码高亮、复制代码、Mermaid、KaTeX）与第 3 项（对已成功回答「重新回答」）的现状、依赖、CSP 约束与可复用路径
- **Scope**: mixed（仓内代码 + QoneAgent 只读参照 + npm 仓库体积 + 本机 Chromium CSP 实测）
- **Date**: 2026-12-07

本文只记录读到或实测到的事实。没有核对过的内容写在各节末尾的「未核对」中。

---

## A. 代码块高亮 / 复制按钮 / Mermaid / KaTeX

### A1. `ui/markdown.js` 现有渲染流程

| 位置 | 事实 |
|---|---|
| `apps/desktop/package.json:24` | `"marked": "18.0.11"`；根 `package-lock.json` 中 `node_modules/marked` 也是 18.0.11 |
| `apps/desktop/workbench/index.html:26` | `<script src="../node_modules/marked/lib/marked.umd.js" defer>`，在 `ui/markdown.js`（`:27`）之前加载。正式包中 `workbench/` 与 `node_modules/` 同在 asar 根目录，这个相对路径能找到文件 |
| `ui/markdown.js:118` | `let parser = window.marked && createParser(window.marked);` 正式包在这里同步拿到解析器 |
| `ui/markdown.js:120-132` | 源码直接启动时（`apps/desktop/node_modules` 不存在），动态插入 `../../../node_modules/marked/lib/marked.umd.js`（仓根），加载完成后 `ready` resolve |
| `ui/markdown.js:228-230` | 每个 view 都在 `ready` 后调用 `refresh()`，用同一原文重新渲染 |
| `ui/markdown.js:69-116` | `createParser`：用自定义 renderer 构造 `new marked.Marked({ gfm: true, renderer })`（`:115`） |
| `:71-74` `html` | 原始 HTML 一律转义，块级包成 `<p class="markdown-literal">` |
| `:75-81` `image` | 只认工作区内的图片扩展名，输出 `<img data-workspace-image=… data-markdown-raw=…>`，此时**不带 src**，之后由宿主填 blob 地址 |
| `:82-89` `codespan` | 行内代码可能是工作区路径，按核对状态输出 `<code>`、`data-path-pending` 或 `.path-ref` |
| `:90-101` `link` + `:5-14` `safeLink` | 只接受 http(s) 地址，且不能带凭据、控制字符或反斜杠，长度不超过 2048；输出 `<a href="#" data-markdown-url>`，由 Host 打开 |
| **`:106-109` `code`** | `code({ text })` 只取 `text`，**没有用 `lang`**：`<pre class="soft-scroll" tabindex="0" aria-label="代码块"><code>${escapeText(text)}</code></pre>`。PRD 里写的 `:106` 指这个函数的起始行 |
| `:110-113` `table` | 外面套一层 `<div class="markdown-table-scroll soft-scroll" …>` |
| `:161-232` `view()` | `render(source)`：原文与上次相同就跳过；解析前后设置、清空全局 `resolvePath`/`checkPath`（`:171-178`）；`template.innerHTML = parser.parse(source)`（`:174`），然后 `updateBlocks(root, template.content)`（`:179`），再 `paths?.hydrate(root, refresh)`（`:180`）；出异常时回退成 `root.textContent = source`（`:182-186`） |
| `:134-147` `updateBlocks` | 逐个比较**顶层**子节点：`current.isEqualNode(incoming)` 不相等就 `replaceWith`，多出的节点删除 |
| `:200-213` / `:215-221` / `:222-227` | 根节点上做事件委托：click（工作区路径、图片、`a[data-markdown-url]`，要求 `event.isTrusted`）、keydown（Enter/Space）、contextmenu |

**流式更新的约束**（`.trellis/spec/flower-desktop/frontend/index.md:39`）：Markdown 输出必须确定。脚本改动的属性（例如 `softScroll` 切换的 `data-scrolling`）会让 `isEqualNode` 不相等，节点在每次流式更新时被替换，横向滚动位置随之丢失，所以 `soft-scroll` 类直接写在 HTML 里。

**已有的「渲染后异步补全」先例**：`renderer.js:308-334` 的 `hydrateReplyImages` 在渲染后给 `img` 填 `src`，按 `[session, path]` 缓存 blob URL。下一次渲染时新节点没有 `src`，包含图片的顶层块与旧节点不相等，于是被替换，再从缓存同步补上。

**`flowerMarkdown.view` 的全部调用方**（改代码块输出会影响这些地方）：
- `ui/agent.js:1185`（回复正文）、`ui/agent.js:1209`（插话之后的回复分段）
- `ui/subagents.js:228`、`ui/workspace-panel.js:156`（右栏 Markdown 文件预览）、`ui/workbench-automation.js:64`
- `ui/conversation-actions.js:38-56` `imageText`：「复制为图片」先用 markdown 渲染，再按顶层块的 `textContent` 取文字。代码块里新增的可见文字会被一起取进去
- Main 侧导出用的是另一个 `Marked` 实例（`conversation-export.mjs:1-22`），没有覆盖 `code` 渲染，不受渲染层改动影响

**样式与测试**：
- `ui/components.css:548-570` 定义 `.markdown-reply code / pre` 样式，`style.css:960-973` 定义 soft-scroll 滑块（用 `light-dark()` 适配深浅色）
- `testing/markdown.test.mjs:9-33` 在 `vm` 中运行 `markdown.js`，只注入 `window = { marked }`；`:49` 断言代码块输出 `/<pre class="soft-scroll"[^>]*><code>&lt;代码&gt;&amp;<\/code><\/pre>/`
- `testing/verify-markdown-windows.mjs:143` 在 Windows 实机断言 `window.marked.Marked` 是函数

### A2. 依赖如何进入安装包，新增前端库要改的地方

**打包流程**
- Windows `scripts/package-windows.mjs:88-114`：把根目录的 `package.json`、`package-lock.json`、`.npmrc` 和各 workspace 的 `package.json` 拷到临时目录，执行 `npm ci --workspace @flower-ai/flower-desktop --omit=dev --ignore-scripts --bin-links=false --os=win32 --cpu=x64`
  - `:115-118` 检查 `marked/lib/marked.umd.js`、`marked/LICENSE`、xterm 文件是否存在
  - `:131-149` 把 pdfjs-dist 裁剪到列出的资源（这是裁剪大依赖的先例）
  - `:173-179` 把 `node_modules` 移进 bundle 根目录，拷入 `workbench/`（排除 `.test.mjs`）
  - `:186-200` 用 `asar pack` 打包整个 bundle
- macOS `scripts/release-macos.mjs:73-94` 执行同样的 `npm ci`；`:110-127` 裁剪 pdfjs；`:149-157` 组 bundle。macOS 脚本**没有**检查 marked 文件是否存在

**新增一个渲染层库会涉及的位置**（按现有方式推断的清单，不是方案）：
1. `apps/desktop/package.json` 的 `dependencies`，以及根目录 `package-lock.json`（`npm ci` 按锁文件安装）
2. `workbench/index.html` 增加 `<script>`/`<link>`，路径写 `../node_modules/<pkg>/…`
3. 源码直接启动时的回退加载。现有两种写法：`markdown.js:120-132`（动态插入 script）和 `ui/pdf-preview.js:5-16`（`import()` 失败后换成仓根路径）。`ui/native-terminal.html:7-10` 直接写 `../../node_modules/@xterm/...`
4. 是否像 pdfjs 那样在两个打包脚本中裁剪或断言文件（先例在 `package-windows.mjs:116-149`、`release-macos.mjs:110-127`）
5. `testing/markdown.test.mjs` 的 `window` 注入；`verify-markdown-windows.mjs`

**根 `node_modules` 现状**：`ls node_modules | grep -E 'highlight|shiki|prism|mermaid|katex'` 只命中 `lovely-mermaid`。全仓 `find` 也没有 highlight.js、shiki、prismjs、mermaid、katex、dompurify。
- `marked` 18.0.11，500K
- `marked-cjk-friendly` 0.1.2，44K
- `lovely-mermaid` 0.3.3，1.1M，描述为 “Render Mermaid diagrams as Unicode box-drawing art for terminals”
- 后两者都经 `apps/code-reviewer → @earendil-works/pi-coding-agent` 传递引入（`npm ls`），不是 Desktop 的依赖

**体积**（npm 仓库 2026-12-07 的最新版本；每个包在独立的临时目录中执行 `npm install --ignore-scripts --omit=dev`，用 WSL 下的 `du -sh` 统计）

| 包 | 版本 | 单包 unpackedSize | 连同传递依赖 | 浏览器能直接加载的文件与要点 |
|---|---|---|---|---|
| highlight.js | 11.12.0 | 5.5 MB | 9.4M（1 个包） | `es/index.js` 内容是 `import … from '../lib/index.js'`，而 `lib` 是 CommonJS，**不能直接 `<script>`/`import()`** |
| @highlightjs/cdn-assets | 11.12.0 | 4.4 MB | 6.4M | `highlight.min.js` 129,254 B，挂全局 `hljs`，内置 36 种语言：bash c cpp csharp css diff go graphql ini java javascript json kotlin less lua makefile markdown objectivec perl php php_template plaintext python python_repl r ruby rust scss shell sql swift typescript vbnet wasm xml yaml。`languages/` 下另有 193 个语言文件；`styles/github.min.css` 1,309 B，`github-dark.min.css` 1,315 B。输出 `<span class="hljs-…">`，带类名、不带内联样式 |
| prismjs | 1.30.0 | 2.05 MB | 3.9M | `prism.js` 58,240 B（核心 + markup/css/clike/js），`components/` 下有 298 个 `.min.js`，另有 `themes/`。输出 `class="token …"`。默认在加载后自动 `highlightAll`，除非设置 `Prism.manual` 或 `data-manual`（`prism.js:47-56, 1178-1185`） |
| shiki | 4.6.1 | 0.6 MB | 23M（36 个包；`@shikijs/langs` 11M、`themes` 1.8M） | `dist/*.mjs` 引用裸模块名（`@shikijs/engine-oniguruma` 等），需要打包器或 import map。输出**内联 style**（`@shikijs/core/dist/index.mjs:1092-1093, 1167`） |
| mermaid | 12.4.1 | **130.9 MB** | **208M（72 个包）** | `dist/mermaid.min.js` 5,757,583 B，自包含 IIFE，挂 `globalThis.mermaid`；`dist/chunks` 67M、`mermaid.js` 13.6 MB。依赖包括 d3、cytoscape、elkjs、katex、dompurify、marked 16 等。grep `mermaid.min.js` 没有 `new Function`、`eval(` 和动态 `import(` |
| katex | 0.19.1 | 4.0 MB | 4.8M（加上 commander） | `dist/katex.min.js` 273,081 B，`katex.min.css` 24,793 B，`fonts/` 1.2M（woff2、woff、ttf 各 20 个），CSS 用 `url(fonts/…)` 相对引用 |
| beautiful-mermaid（Qone 使用） | 1.1.3 | 2.1 MB | 11M（elkjs 7.7M、entities） | `dist/index.js` 是 ESM，引用裸模块名（`entities`、`elkjs/lib/elk.bundled.js`） |
| dompurify | 3.5.1 | 1.6 MB | 1.7M | — |

**CSP（`index.html:6` 原文）**：
`default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; font-src 'self' blob: data:; style-src 'self'; img-src 'self' blob:; frame-src 'self'; base-uri 'none'; form-action 'none'`

spec（`index.md:16`）只写了「CSP 只允许 self 与 blob: 图片」，实际还有 `font-src 'self' blob: data:`、`worker-src 'self'`、`frame-src 'self'`。`style-src` 没有 `'unsafe-inline'`，`script-src` 没有 `'unsafe-eval'`。

**实测**：在本机 Chrome 143 headless 中用同一条 CSP meta、通过 `file://` 打开探针页，探针放在临时目录 `/tmp/csp-probe-49Lg/`，不在仓库内。

| 写法 | 结果 |
|---|---|
| `template.innerHTML` 中带 `style="…"` 属性 | **被拦截**（属性仍在 DOM，但不生效） |
| `div.innerHTML` 中带 `style="…"` | **被拦截** |
| `el.setAttribute("style", …)` | **被拦截** |
| `el.style.color = …`（CSSOM） | 生效 |
| SVG 内的 `<style>` 元素（经 innerHTML） | **被拦截** |
| 脚本创建 `<style>` 元素插入 head | **被拦截** |
| `blob:` 样式表 `<link>` | **被拦截**（style-src 不含 blob:） |
| SVG 呈现属性（`fill="…"`） | 生效 |
| 可构造样式表（`new CSSStyleSheet` + `adoptedStyleSheets`） | 生效 |

**各库与 CSP 的关系（事实）**：
- **highlight.js / Prism**：同步字符串 API（`hljs.highlight(code,{language}).value`、`Prism.highlight`），输出只靠类名，主题 CSS 可以用 `<link>` 从 self 加载，不碰 CSP。
- **Shiki**：默认输出内联 `style`，在当前 CSP 下颜色不生效；而且需要处理裸模块名。
- **Mermaid 12.4.1**：渲染时执行 `Q=document.createElement("style");Q.innerHTML=z;P.insertBefore(Q,O)`，把主题 CSS 写进 SVG（`mermaid.min.js` 中 `createUserStyles` 附近）；连线等处用 `.attr("style", …)`。按上面的实测，这两类样式都会被拦截，主题样式不会生效。`render` 是异步的。
- **beautiful-mermaid**：返回的 SVG 字符串里有 `<style>` 和 `<svg style="…">`（`dist/index.js` 中 `renderMermaidSVG` 的输出），同样会被拦截。
- **KaTeX**：
  - `katex.min.css` 与字体分别受 `style-src 'self'` 和 `font-src 'self'` 管，都允许加载。
  - `renderToString` 走 `toMarkup`，输出 `style="…"`。经 `markdown.js` 的 `template.innerHTML` 插入时会被拦截。
  - `katex.render(expr, el)` 走 `toNode`，用 `Object.assign(node.style, this.style)` 设置样式（`dist/katex.mjs` 的 `var toNode = function toNode(tagName)`），属于 CSSOM，可以生效。
  - 但 `SvgNode.toNode` 用 `setAttribute` 写属性，8 处 `new SvgNode(` 中有 2 处传入 `"style": "width:…"`（根号相关）。这部分会被拦截，视觉影响没有实测。
- **marked 核心没有数学语法**，`$…$`、`$$…$$` 需要扩展（`marked.use({ extensions })`）。`markdown.js:115` 目前只传了 `gfm` 和 `renderer`。

### A3. 复制按钮可复用的剪贴板 IPC

| 接口 | preload | Main | 说明 |
|---|---|---|---|
| `copyText(text)` → `"copy-text"` | `preload.cjs:126` | `main.mjs:3037-3040` | 要求非空字符串且不超过 200,000 字符，然后 `clipboard.writeText`。**不校验会话**，适合复制代码块原文。现有调用：`renderer.js:487-493`（复制提问原文）、`ui/side-chat.js:42` |
| `copyReply(session, request)` → `"copy-reply"` | `preload.cjs:96` | `main.mjs:2447-2454` | 按 requestId 读历史中的整条回复原文 |
| `copySessionMarkdown` / `copySessionImage` | `:102` / `:105` | `main.mjs:2657-2660` / `2700-2715` | 整个会话或所选消息 |
| 路径菜单「复制路径」 | `showPathMenu` `:68` | `main.mjs:2143-2160` | 原生菜单 |

- 渲染层**没有任何地方使用** `navigator.clipboard`（grep 结果为空）；Main 拒绝所有权限请求（`main.mjs:3235`）。
- 复制成功提示的写法：`renderer.js:482-493`，用 `action(async () => { …; toast("已复制…") })()`。
- `index.html:72-73` 已有 `icon-copy` 和 `icon-check` 两个 symbol。

### A4. QoneAgent 参照（只读）

- 依赖（`QoneAgent/apps/desktop/package.json`）：`katex ^0.19.1`（:45）、`react-markdown ^10.1.0`（:54）、`react-syntax-highlighter ^16.1.2`（:56）、`rehype-katex ^7.0.1`（:57）、`remark-math ^6.0.0`（:59）、`beautiful-mermaid ^1.1.3`（:38）、`react-shiki ^0.11.3`（:55）、`@assistant-ui/react-markdown 0.14.26`、`vite ^8.3.8`。`bun.lock` 中锁定 shiki 4.6.0、prismjs 1.30.0、refractor 5.0.0、katex 0.16.47 与 0.19.1。Qone 的 node_modules 没有安装。
- `src/components/assistant-ui/elements/markdown-text.tsx`
  - `remarkMath`（:11, :127）、`rehypeKatex`（:12, :95）
  - `componentsByLanguage`（:96-103）：mermaid 用 `MermaidCode`，js/jsx/ts/tsx/python 用 `PrismCode`；默认 `SyntaxHighlighter: ShikiCode`（:205）
  - `CodeHeader`（:153-201）显示语言名，带预览和复制按钮
- `src/components/assistant-ui/code-renderers.tsx:5-22`：Shiki、Prism、Mermaid 都用 `lazy()` 按需加载；Prism 和 GenerativeUI 在**流式期间显示纯 `<pre>` 回退**，结束后才高亮（:15-18）
- `elements/syntax-highlighter.tsx:1-40`：`PrismAsyncLight` 只注册 tsx 和 python，同时渲染 coldark 浅色、深色两套，用类名切换显示
- `elements/shiki-highlighter.tsx:41-55`：`useShikiHighlighter`，`engine: "javascript"`，`defaultColor: "light-dark()"`；流式期间跳过分词
- `elements/mermaid-diagram.tsx`：用 beautiful-mermaid 的 `renderMermaidSVG` **同步**渲染，颜色传 CSS 变量（:256-277）；流式期间显示骨架（:258, :279-295）；用 `dangerouslySetInnerHTML` 插入（:321）；放大层会把 id 改写加后缀（:51-58）
- `components/assistant-ui/markdown-text.tsx`：`import "katex/dist/katex.min.css"`（:11）；`MathSpan` 处理 `katex-display`（:63-68）；表格复制按钮用 `navigator.clipboard`（:13-22, :24-61）
- **Qone 的 `apps/desktop/index.html` 没有 CSP meta**，`:7` 起还有内联 `<style>`。因此 Qone 的做法（内联 style 的 SVG、Shiki 内联颜色、`navigator.clipboard`）不受 Flower 这类 CSP 约束。

### A 节未核对

- Electron 45.3.2 实际带的 Chromium 版本没有核对，实测用的是 Chrome 143。CSP 对内联样式的处理规则多年来没有变化，但没有在 Electron 内复测。
- 没有在任何环境中实际运行 mermaid、katex，样式缺失后的视觉效果没有实测。
- mermaid 是否必须挂在真实文档上才能测量文字尺寸没有核对。

---

## B. 重新回答（针对已成功的回答）

### B1. 现有实现

**未完成请求的「重试 / 继续任务」与「编辑」**
- 按钮：`ui/agent.js:1178-1181`。注释说明「未完成请求的回复正文不进入模型上下文（只保留工具回执），可以原样重试，或放回输入框修改后再发」。
- 显示条件：`ui/agent.js:1289-1293`。只有 `failed`/`cancelled`/`interrupted`/`denied` 且有 `input` 时显示；`interrupted` 时文字为「继续任务」。
- 重试调用链：`renderer.js:494-510` → `ui.retryRequest`（`preload.cjs:112`，IPC `"retry-request"`）→ `main.mjs:2928-2937`
  - 先经 `retryableRequest`（`:2754-2760`）校验 uid、可写、当前选中会话，再经 `unfinishedRequest`（`:2768-2777`）。后者对其他状态抛「只能重试或编辑未完成的请求。」
  - 最后 `queue.accept(findSession(id), record.input, refs, record.skill)`，在**同一会话末尾新建一轮**，原记录保留。
  - 会话忙时进入本机队列，返回 `{ queued }`（`session-queue.mjs:104-120`）；渲染层遇到 `record.queued` 直接返回（`renderer.js:500`）。
- 编辑调用链：`renderer.js:511-528` → `restoreRequestDraft`（`preload.cjs:125`）→ `main.mjs:3030-3036`，把原附件写回草稿，返回 `input`，放回输入框。
- 运行时依据：只有成功时才整体替换 `snapshot.messages`（`packages/agent-runtime/src/index.ts:675-691`）；未成功时走 `rememberToolReceipts`（`:692`、`:888-902`），只追加一条 `flowerToolReceipt` 消息。

**第三档：编辑重发 / 回到此处 / 从此处分叉**
- 入口：`ui/agent.js:1173-1177` 的「修订此轮消息」按钮，只在 `status === "succeeded"` 且有 `input` 时显示（`:1297`）。`renderer.js:448` 中 `revise: conversationActions.openRevision`。`ui/conversation-actions.js:312-318` 弹出菜单 `index.html:792-796`（`data-revision="edit|rewind|fork"`）。
- 预览：`conversation-actions.js:232-263` → `sessionRevisionPreview`（`preload.cjs:99`，IPC `"session-revision-preview"`）→ `main.mjs:2532-2560`
  - 返回 `input`、`retained`、`excluded`、`title`、`revision`（等于 `snapshot.lastSequence`）、最多 60 个 `files`、`fileCount`、`canUndo`
  - **`canUndo` 只在 `mode === "rewind"` 时可能为真**（`:2554-2558`）
- 执行：`conversation-actions.js:271-300` → `applySessionRevision(session, request, mode, revision, input, undoPaths)`（`preload.cjs:100-101`）→ `main.mjs:2561-2655`，运行在 `serializeTaskChange` 中
  - `lastSequence` 已变化时报「会话内容已变化，请重新预览。」（`:2565`）
  - edit 模式要求已配置模型且输入不超过 16000 字符（`:2566-2567`）
  - 只有 rewind 允许 `undoPaths`（`:2574-2575`）
  - **都会新建会话**（`randomUUID()`，`:2576`）
    - rewind：新会话沿用原标题，原会话改名「· 回退前」（`:2605`）
    - edit 和 fork：新会话标题加后缀「· 编辑重发」或「· 分叉」（`:2606-2611`）
  - edit 模式在新会话中用 `submitRequest(nextId, { input, attachments })` 发送（`:2620-2629`），**没有传 `skill`**。失败时把内容放回草稿，返回 `{ id, draft }`
  - 第一轮的 edit 走临时草稿 + `submitFirst`（`:2578-2601`），同样没有 skill
  - rewind 的撤销按 `plan.excluded` 倒序逐轮调用 `undoTurnChanges`（`:2631-2653`）
- 前置检查：
  - `revisionPlan`（`main.mjs:2524-2530`）：`sessionBusy(id)` 或本机队列非空时报「请先完成当前会话的运行和排队任务。」，子代理忙时报「请先停止或等待此会话的子代理结束。」
  - `sessionBusy` 包括压缩中和活动请求（`:781-783`），`subagentsBusy` 见 `:790-792`
- 切点计算 `session-revision.mjs:20-47` `planSessionRevision`
  - 会话中有 queued/running/cancelling 时报「请等待本会话的任务结束。」（`:22-23`）
  - 目标必须是 `succeeded`（`:24-25`），**可以是任意一轮**
  - edit 模式下 `count = index`，`end` 等于该轮用户消息的位置，所以所选轮本身被排除；rewind 和 fork 下 `count = index + 1`，`end` 放在所选轮最后一条助手消息之后（`:29-38`）
  - `input` 优先取 `desktopMessages[requestId].input`（`:43`）
- 复制前缀 `session-revision.mjs:58-130` `copySessionPrefix`
  - 复制保留轮次的 `asset:` 附件（含插话附件），并重新绑定模型上下文中的 `attachment:<hash>` 引用
  - edit 模式还会带上原轮附件（`:100-110`）：`clip:` 截图重新导入，不是 PNG 时抛「此旧截图不能重发。原会话中仍可预览。」
  - 新快照的 `artifacts`、`operations` 为空（`:125-126`）
  - `revisionPaths`（`:137-139`）返回新会话的 json 文件与附件目录，失败时清理
- spec 记录：会话条目的 `toolAllows` 不随分叉、编辑重发复制（`workbench-contracts.md:641`）
- 弹窗文案：`conversation-actions.js:245`，edit 模式下文本框预填 `plan.input`，并且 `required`（`:246`）；`:251-253` 显示「原来的 N 轮对话将保留」「默认保留工作区文件」；撤销勾选项见 `index.html:804`，文字为「同时撤销后续轮次中仍可撤销的文件」
- 测试 `apps/desktop/testing/conversation-tier3.test.mjs:11-171`
  - fork（:112-136）：不调用模型；附件 ID 改写；上下文不含第二轮
  - edit（:138-156）：`retained === 0`；新会话只有一轮「编辑后的提问」，附件同名；模型上下文不含原提问
  - rewind（:158-170）：`canUndo`；撤销第二轮产物；原会话仍有 2 轮并改名「回退前」；重启后保持
  - `testing/subagents.test.mjs:271` 另有 fork；`testing/verify-edit-command-windows.mjs:358` 是 rewind 的 Windows 验收

**变更账本与写前快照**（`turn-changes.mjs`；spec `workbench-contracts.md:745-752`）
- 目录：`turn-changes/<会话>/<请求>/files/<sha256(路径)>.json`；快照放在 `snapshots/<同名>.bin`，**写入前落盘**（`turn-changes.mjs:116-138`），超过 10 MiB 不存快照（`:17`）
- 按会话 ID 分目录（`:22-30`）。`copySessionPrefix` 不复制 `turn-changes`（只读到复制快照和附件的代码）
- 单轮撤销 `undo-turn-changes`（`main.mjs:2492-2522`）有三个条件：会话不是只读、工作区内没有运行中任务（`workspaceHasRunning`，`:2480-2484`）、原生确认框（`:2510-2518`）

### B2. 若「重新回答」= 回到该用户消息，用原文和原附件重发

**能直接复用的路径**：`applySessionRevision(session, requestId, "edit", plan.revision, plan.input, [])`
- 它就是「编辑重发」且不修改文字。现在用户打开菜单、选「编辑重发…」、不改文字直接提交，得到的就是这个结果：新会话「<标题> · 编辑重发」，包含该轮之前的前缀，并用原文和原附件重发一次。
- 原会话完整保留，旧回答还能在原会话中看到。
- 对**任意一条成功的轮次**都可用，不限于最后一轮；最后一轮时 `excluded` 只有它自己。
- 与「重试」的差别：
  - 不带 `skill`（`main.mjs:2594, 2622`；重试则带 `record.skill`，见 `:2935`）
  - 不继承 `toolAllows`
  - 运行中或有排队时直接拒绝，不会入队

**同一会话内的可行性（现有能力）**：
- 没有截断会话消息的接口。worker 的命令只有 register、history、subagents、subagent-history、subagent-control、context-usage、submit、cancel-queued、cancel-running、steer、compact、cancel-compact（`worker.mjs:864-941`）；运行时只在成功时整体替换 `messages`。
- 已有的「回到此处」也不是原地回退，而是新建会话并给原会话改名。
- 如果改走 `retry-request` / `queue.accept` 在同一会话末尾追加一轮：
  - `unfinishedRequest` 会拒绝成功状态（`main.mjs:2772-2773`）
  - 成功轮的问答已经在 `snapshot.messages` 中，追加后模型上下文里旧问题和旧回答都在，再接一次相同的问题

**变更撤销**：
- edit 模式下 `canUndo` 恒为假（`main.mjs:2554-2555`），传 `undoPaths` 也会被拒（`:2574-2575`）。
- 预览的 `files` 包含所选轮及之后各轮的产物，因为 edit 模式下 `excluded = requests.slice(index)`，但只用于展示。
- 旧回答的文件改动仍留在工作区。原会话中该轮的变更卡还能逐个撤销（`undo-turn-changes`），条件见 B1。
- rewind 的撤销只覆盖**所选轮之后**的轮次，所选轮自己的改动保留。

**运行中 / 排队**：
- 修订类操作在会话运行中、本机队列非空、子代理忙、存在 queued/running/cancelling 记录时一律拒绝（`main.mjs:2526-2528`、`session-revision.mjs:22-23`）。
- 撤销还要求整个工作区没有运行中任务。
- 只有 `retry-request` 在忙时排队。

**旧回答保留与多版本**：
- Flower：没有多版本切换。grep「重新回答」「重新生成」「regenerat」都没有结果。保留旧回答的唯一方式是留在原会话。
- QoneAgent：
  - `src/components/assistant-ui/message-actions.tsx:62-74` 在**每条**助手消息上放 `ActionBarPrimitive.Reload`（`hideWhenRunning`）；编辑只给最后一条用户消息（`:35-49`）。
  - `src/App.tsx:231-235` 中 `onReload` 调用 `runAgent(source.content, source.id, source.attachments, …)`；`src/store.ts:655` 起用 `replaceFromMessageId` 切掉之后的消息。
  - 运行时 `apps/agent-runtime/src/runtime-commands.ts:593-618` 在同一会话内执行 `messageRepo.truncateFrom`：释放相关子代理，重建内存会话，并通过 `generated-artifacts.ts:60-71` 删除这些运行在 `artifacts` 目录中生成的文件。
  - `src` 下没有 `BranchPicker`，**旧回答直接丢弃，没有版本切换**。这一路径上没有看到回滚工作区文件的代码。
  - assistant-ui 内部是否限制 Reload 只能用于最后一条消息没有核对（node_modules 没有安装）。
- Cindy：本机没有仓库，**没有核对**。

### B3. 需要用户拍板的产品取舍

1. **作用范围**：只对最后一轮，还是任意一条成功的轮次。现有 edit 路径两者都支持；Qone 的 Reload 放在每条助手消息上。
2. **落点**：在新会话中重答（复用编辑重发，原会话不动），还是在同一会话中替换。后者需要截断消息的新能力，目前不存在。
3. **旧回答**：丢弃（Qone 的做法）、保留在原会话（现有编辑重发的效果），还是在同一会话中多版本切换（三者都没有先例）。
4. **旧回答的文件改动**：保留（edit 模式现状）、在确认框中提供撤销（edit 模式目前不允许撤销），还是自动撤销。还要考虑撤销是否包含所选轮本身，rewind 现在只撤销后续轮。
5. **运行中或有排队时**：拒绝（修订类现状），还是像重试一样排队。
6. **是否带原技能（skill）和会话工具许可（toolAllows）**：重试带 skill；编辑重发两者都不带。
7. **入口形态**：头部独立按钮，还是放进「修订此轮消息」菜单；是否需要确认框（编辑重发现在一定弹框，并预览涉及的文件）。
8. **会话命名**：沿用「· 编辑重发」，还是新增类似「· 重新回答」的后缀。

---

## Related Specs

- `.trellis/spec/flower-desktop/frontend/index.md`：:16（CSP 与 Main IPC）、:39（Markdown 滚动容器与 `updateBlocks`/`isEqualNode`）、:46（新增 preload 接口要在两侧同时出现）、:55（marked 异步加载对阅读位置的影响）
- `.trellis/spec/flower-desktop/frontend/workbench-contracts.md`：:115-140（本机排队与 `retry-request`）、:641（toolAllows 不随分叉、编辑重发复制）、:700-760（工作区编辑、撤销账本）
- `.trellis/tasks/11-24-flower-v2-desktop-ux-tier3/design.md:5`、`verification.md:9, :50`：第三档会话修订的设计取舍与验收

## Caveats / Not Found

- CSP 结论来自 Chrome 143 headless 的合成探针，没有在 Electron 45 中复测。
- 第三方库的体积是 WSL 下 `du` 的块统计，与 npm 的 `unpackedSize` 有出入，两者都已列出。
- Cindy 没有可读的仓库，未覆盖。
- QoneAgent 没有安装依赖，assistant-ui 与 react-shiki 的内部行为没有核对。
