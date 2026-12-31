# Markdown 代码高亮与公式渲染

## Scenario: Markdown 代码高亮与公式

### 1. Scope / Trigger

- 触发：改动 `ui/markdown.js` 的 `code()`、公式占位或 `updateBlocks`，`ui/markdown-syntax.mjs`，`ui/code-highlight.css`，`conversation-export.mjs` 的渲染器，`ui/conversation-actions.js` 的 `imageText`；或者为渲染层新增、升级前端库（需要同时改页面加载、源码启动回退、打包裁剪与测试注入）。

### 2. Signatures

```js
// ui/markdown-syntax.mjs：渲染层以 <script type="module"> 加载并挂到 window.flowerMarkdownSyntax，Main 导出直接 import
HIGHLIGHT_LIMIT = 100_000
katexOptions = { throwOnError: true, strict: false }
highlightCode(hljs, text, info) // → { label, language?, html? }；label 为围栏首个单词，未标注、不认识或超长时没有 html
mathExtensions(render)          // → [mathBlock, mathInline]；render({ tex, source, display, block }) 返回 HTML

// 渲染层输出
// <div class="code-block"><div class="code-header">[<span class="code-language">label</span>]<button type="button" class="code-copy" data-code-copy>复制</button></div>
//   <pre class="soft-scroll" tabindex="0" aria-label="代码块"><code[ class="hljs language-x"]>…</code></pre></div>
// <div class="math-block soft-scroll" tabindex="0" aria-label="公式" data-tex data-source data-display>原文</div>
// <span class="math-inline" data-tex data-source [data-display]>原文</span>
```

页面加载顺序（`index.html`）：`marked.umd.js` → `@highlightjs/cdn-assets/highlight.min.js` → `languages/{powershell,dos}.min.js` → `katex/dist/katex.min.js` → 模块脚本 `ui/markdown-syntax.mjs` → `ui/markdown.js`。不带 `async` 的模块脚本与 `defer` 脚本按文档顺序执行；样式另加 `katex.min.css` 与 `ui/code-highlight.css`。

### 3. Contracts

- 公式分词（渲染层与导出共用）：块级 `$$…$$`、`\[…\]` 从行首开始，结尾分隔符后只能是行尾，内容不跨空行；段内只认 `$$…$$`（显示公式）、`\(…\)`、`$…$`。`$…$` 要求开头 `$` 后不是空白、结尾 `$` 前不是空白且其后不是数字。段内的 `\[1\]` 是 Markdown 转义的方括号，保持普通文字。
- KaTeX 只用 `katex.render` 经 CSSOM 写样式，绘制到 `template.content` 的占位节点上，然后再 `updateBlocks`。CSP 的 `style-src 'self'` 会拦截 `renderToString` 经 innerHTML 写入的 `style` 属性，导致竖排塌缩。绘制结果确定，流式更新时 `isEqualNode` 相等，节点不会被替换。先绘制到临时 span，出错时占位保留原文；`katex.render` 会先清空目标节点。
- 缓存：高亮结果按字符计容量（键与结果合计 1,000,000 字符），公式节点按 500 条，命中时移到末尾。正在输出的代码块每帧都会产生新键，不能只按条数限制。补载库完成后清空两个缓存。
- 文稿卡片：语言名为 `邮件`/`email`/`文稿`/`draft`，或没标语言（含 text、markdown）而首行是 `Subject:`/`主题：` 的代码块带 `data-kind="draft"`，标题写「邮件」或「文稿」，用正文字体、跟随应用深浅色、不高亮，主题行加粗。没标语言的其余文字带 `data-kind="text"`；两种都自动换行，其他代码照旧横向滚动。复制取 `textContent`，加粗不影响。模型写什么语言名由 `basePromptOf` 规定。插件登记了的语言仍交给插件渲染。
- 复制按钮走根节点点击委托，要求 `event.isTrusted`，调用 `window.flower.copyText(pre > code 的 textContent)`。按钮显示「已复制」或「复制失败」，1.5 秒后恢复。标题栏设 `user-select: none`。
- `updateBlocks` 替换 `.code-block` 时，把旧 `pre.scrollLeft` 写回新节点。`.markdown-reply pre` 设 `margin: 0`，块间距由 `.markdown-reply > :not(:first-child)` 统一控制。
- 复制为图片：`imageText` 先把 `[data-source]` 的文字换成原文，再删除全部 `.code-header`（列表与引用中的代码块也要处理）。
- 裸网址（渲染层与导出共用）：两处 `Marked` 都传 `tokenizer: urlTokenizer(Tokenizer)`（`ui/markdown-syntax.mjs`）。默认 GFM 自动链接把网址延伸到空白为止，中文句子没有空格，「（https://a.com），…」会把后面的标点与汉字都算进网址。覆盖做法：先用 `Tokenizer.prototype.url` 识别，`raw` 中出现全角标点（`U+3000–303F`、`U+FF00–FFEF`、`U+2018–201F`、`U+2026`、`U+2014`）时，只把其前的部分交回默认实现重新识别；前缀不成网址时按普通文字显示。汉字不截断，路径带中文的网址保持完整。只影响裸网址与 `www.`，不碰 `[文字](网址)`。
- 表格外框：`.markdown-reply .markdown-table-scroll` 为 `width: fit-content`（配合已有的 `max-width: 100%`、`overflow: auto`），窄表格外框贴合表格，宽表格在框内横向滚动。右栏预览 `:where(#panel-content) .markdown-reply .markdown-table-scroll` 改回 `width: auto`，表格保持整宽。
- 导出 HTML：Main 用同一份 `highlight.min.js`，注册 `es/languages/{powershell,dos}.min.js`。公式用 `katex.renderToString(..., { output: "mathml" })`，出错时输出转义原文。内联 `ui/code-highlight.css`（只用 `light-dark()` 颜色，不引用应用变量）。
- 打包：`package-windows.mjs` 与 `release-macos.mjs` 的 `runtimeFiles` 表只保留运行时加载的文件，`cp` 缺失文件时打包失败。新增运行时文件（包括 Main 导入的 ES 语言文件与 `es/package.json`）必须同时写进两个表。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 未标注语言、不认识的语言（含 mermaid）或超过 10 万字符 | 不高亮；有标注时标题栏照常显示原始标记，复制按钮照常可用 |
| `window.hljs` / `window.katex` 缺失（源码启动补载前） | 代码按纯文本、公式按原文显示；补载完成后经 `ready` 刷新 |
| KaTeX `ParseError` 或其它异常 | 占位保留含分隔符的原文，不显示红色报错；缓存为失败，不再重复绘制 |
| `\href`、`\url` 等受限命令（`trust: false`） | KaTeX 显示为红色命令名，不执行 |
| `copy-text` 拒绝（空内容或超过 20 万字符） | 按钮显示「复制失败」 |
| `markdown-syntax.mjs` 未先于 `markdown.js` 执行 | `createParser` 读取 `syntax.mathExtensions` 时抛错，整个 Markdown 模块不可用；不要把模块脚本改成 `async` 或挪到 `markdown.js` 之后 |

### 5. Scenarios and Examples

- Normal：回复中的 ```` ```ps1 ```` 代码块标题栏显示 `ps1`，PowerShell 高亮；`欧拉 \(e^{i\pi}+1=0\)` 为行内公式；切换深色主题后颜色立即变化。
- Base：源码直接启动时应用目录下没有 `node_modules`，首屏为纯文本与公式原文，从仓根补载 marked、hljs（及语言文件）、katex 与 `katex.min.css` 后自动重渲染。
- Incorrect use：`template.innerHTML = katex.renderToString(tex)`。CSP 拦截 style 属性，分式只有正常高度的一半。
- Correct handling：在 `template.content` 的占位节点上 `katex.render(tex, scratch)`，再移入占位。
- Incorrect use：段内也把 `\[…\]` 当公式，或块级正则允许跨空行。`参考文献 \[1\]` 会变成独占一行的公式，相隔几段的 `$$` 会配成一对。
- Correct handling：段内只认 `$$…$$`，块级内容排除 `\n[ \t]*\n`。
- Incorrect use：分享包装 `.tier3-share-piece` 不设 `min-width: 0`。宽代码块按最小内容宽度撑开回复网格，会话区整体横向溢出，`pre` 自身反而不能滚动。
- Incorrect use：直接用 marked 的 `gfm: true` 渲染「已打开首页（https://www.google.com），搜索框已经获得焦点。」。从网址到句尾都成了链接，点开的地址是 `https://www.google.com%EF%BC%89…`。
- Correct handling：传入 `urlTokenizer`，链接只到 `https://www.google.com`，`），…` 留在正文。

### 6. Tests Required

- `testing/markdown.test.mjs`：注入真实 `hljs`（Main 方式注册两种语言）与共享模块。断言常用语言与 `ps1`、`bat` 有 `hljs-` 类，去标签后与原文一致；无语言、mermaid、缩进代码不高亮；超长代码按纯文本；同一输入两次输出相同；公式占位与转义；价格、代码中的 `$` 与段内 `\[1\]` 保持原样；相隔几段的 `$$` 不配对；300 个中间版本后稳定代码块只高亮 1 次。
- `testing/markdown.test.mjs` 裸网址：全角括号、句号、引号前截断，`data-markdown-url` 为截断后的地址；中文路径、半角句号结尾、`www.`、显式链接不变；前缀不成网址时没有链接。
- `testing/conversation-tier3.test.mjs`：`conversationHtml` 的高亮类、内嵌 `light-dark()` 配色、`<math`、错误公式原文，且没有脚本、外链与字体；裸网址同样在全角标点前截断。
- Windows `verify-markdown-windows.mjs`：
  - `window.hljs`、`window.katex`、`window.flowerMarkdownSyntax` 均已就绪；
  - ts、python、json、bash、powershell、bat 共 6 种语言高亮；鼠标与键盘复制，剪贴板内容与原文一致；
  - 流式输出时 `scrollLeft` 保持 200，会话区 `scrollTop` 不变；
  - 积分公式高度大于 40px，`document.fonts.check("16px KaTeX_Main")` 为真，无外部请求；
  - 深浅主题颜色不同；右栏 `.md` 预览正常；导出 HTML 含 `<math`；
  - 复制为图片的画布文字不含「复制」，含列表内的代码原文；
  - 窄窗下 `pre` 的 `scrollWidth` 大于 `clientWidth`；
  - 第三轮（深色 660 宽）：链接只覆盖网址，点开为该网址；窄表格外框与表格宽度差 ≤2 像素、明显窄于回复；输入框工具栏左侧右边界不超过右侧左边界。
  - 注意：脚本中途重启过应用，`boot()` 会清空 `markdownQA.opened`，之后的 `expectOpened` 只等重启后打开的链接。
