# 技术设计：Desktop 代码渲染

> 依据：本任务 `prd.md`（R1–R11）、调研 `../12-07-desktop-roadmap-s2/research/rendering-and-regenerate.md` A 节、规范 `.trellis/spec/flower-desktop/frontend/{index,windows-verification}.md`。
> 文中 file:line 为 2026-12-08 `v2` 分支（`51275a0f`）读到的位置。标「实测」的结论来自本机 Chrome 143 无头模式，使用与 `index.html:6` 相同的 CSP，探针放在 `/tmp/flower-probe/`，不在仓库内；Electron 45 内的表现由 Windows 验收复核。

---

## 0. 范围与边界

| 范围内 | 落点 |
|---|---|
| R1–R5 代码块高亮、配色、标题栏与复制、Mermaid 按普通代码、各渲染处一致 | 渲染层 `ui/markdown.js`；新增共享模块 `ui/markdown-syntax.mjs` 与配色 `ui/code-highlight.css` |
| R6–R8 公式 | 同上；KaTeX 在渲染层用 DOM 方式绘制 |
| R9 导出 HTML | Main `conversation-export.mjs` 复用共享模块，公式输出 MathML |
| R10–R11 复制 Markdown、复制为图片 | R10 无需改动；R11 改 `ui/conversation-actions.js` 的 `imageText` |
| 打包 | 两个打包脚本按 pdfjs 先例裁剪新依赖 |

| 范围外 | 依据 |
|---|---|
| Mermaid 图、行号、折叠、自动识别语言、公式复制为 TeX 或编辑 | PRD Out of Scope、父任务 D1 |
| 用户提问气泡中的公式与代码 | 提问按纯文本显示（`agent.js` 的 `.user-message-text`），PRD R5 只列 Markdown 渲染处 |
| 放宽 CSP | 不需要：highlight.js 只输出类名；KaTeX 走 CSSOM（见 C.2 实测） |

---

## A. 依赖、加载与打包

### A.1 新增依赖（`apps/desktop/package.json` 的 `dependencies`，精确版本）

| 包 | 版本 | 用途 | 为什么选它 |
|---|---|---|---|
| `@highlightjs/cdn-assets` | 11.12.0 | 渲染层 `highlight.min.js`（129KB，挂全局 `hljs`，内置 36 种常用语言）；Main 以默认导入加载同一文件 | npm 主包 `highlight.js` 的 `es/` 依赖 CommonJS 的 `lib/`，浏览器不能直接加载（调研 A2）。实测 `highlight.min.js` 末尾带 `module.exports=hljs`，Node 可直接 `import` |
| `katex` | 0.19.1 | 渲染层 `dist/katex.min.js` + `katex.min.css` + `fonts/`；Main 导入 `katex/dist/katex.min.js`（UMD） | 唯一能在当前 CSP 下用 DOM 方式绘制的成熟方案（C.2）。传递依赖 `commander` 仅供命令行使用，保留不处理 |

- 根目录执行 `npm install -w @flower-ai/flower-desktop --save-exact <包>@<版本>` 更新根 `package-lock.json`。`apps/desktop/node_modules` 不存在，依赖提升到仓根，与 marked 相同。
- 语言范围：常用语言包的 36 种（`bash c cpp csharp css diff go graphql ini java javascript json kotlin less lua makefile markdown objectivec perl php php_template plaintext python python_repl r ruby rust scss shell sql swift typescript vbnet wasm xml yaml`），别名由语法自带：实测 `ts`/`tsx`→TypeScript、`py`→Python、`sh`→Bash、`yml`→YAML、`html`→XML、`console`→Shell Session。**D2（2026-12-08 用户确认）另加 PowerShell 与批处理**：Windows 上命令工具经 `powershell.exe` 执行（`shell-runner.mjs:92-93`），常用语言包里没有 PowerShell。渲染层在 `highlight.min.js` 之后加载 `languages/powershell.min.js`（4.4KB）与 `languages/dos.min.js`（1.4KB），这两个文件会自行注册到全局 `hljs`。Main 导入 `es/languages/{powershell,dos}.min.js`（`export default` 语法函数），再调用 `hljs.registerLanguage`。实测别名：`powershell`/`ps`/`ps1`/`pwsh` → PowerShell；`dos`/`bat`/`cmd`/`batch` → Batch file (DOS)。

### A.2 渲染层加载顺序（`workbench/index.html`）

```html
<!-- 放在 components.css 之前，应用样式可覆盖 KaTeX 默认外边距 -->
<link rel="stylesheet" href="../node_modules/katex/dist/katex.min.css">
<link rel="stylesheet" href="./ui/code-highlight.css">
…
<script src="../node_modules/marked/lib/marked.umd.js" defer></script>
<script src="../node_modules/@highlightjs/cdn-assets/highlight.min.js" defer></script>
<script src="../node_modules/@highlightjs/cdn-assets/languages/powershell.min.js" defer></script>
<script src="../node_modules/@highlightjs/cdn-assets/languages/dos.min.js" defer></script>
<script src="../node_modules/katex/dist/katex.min.js" defer></script>
<script type="module" src="./ui/markdown-syntax.mjs"></script>
<script src="./ui/markdown.js" defer></script>
```

- 模块脚本（不带 `async`）与 `defer` 经典脚本进入同一个「文档解析完成后执行」列表，按文档顺序执行（HTML 规范），所以 `markdown.js` 运行时 `window.flowerMarkdownSyntax` 已就绪。Electron 以 `file://` 加载 `.mjs` 已有先例（`ui/pdf-preview.js:10` 的 `import()`）。
- 源码直接启动（仓库里没有应用本地的 `node_modules`）：把 `markdown.js:118-132` 的单库回退改为按顺序补载缺失的库：`marked` → `hljs` → 两个语言文件 → `katex`，路径改到仓根 `../../../node_modules/…`；同时补一个指向仓根 `katex.min.css` 的 `<link>`。全部加载结束（成功或失败）后才 resolve `ready`，再由各 view 的 `refresh()` 重新渲染（`markdown.js:228-230` 的现有机制）。正式包同步可用，不走这条路。
- 任一库缺失时降级：缺 `hljs` 时代码不高亮（标题栏与复制照常），缺 `katex` 时公式保持原文。只有缺 `marked` 时才走现有的纯文本回退。

### A.3 共享模块 `workbench/ui/markdown-syntax.mjs`

渲染层与 Main 导出必须用同一套分词和高亮规则（R5、R9），所以抽成一个无依赖的 ES 模块，由调用方传入各自的 `hljs`。

```js
/** 高亮上限：超过即按纯文本显示，避免超长代码块在流式更新时反复整段高亮。 */
export const HIGHLIGHT_LIMIT = 100_000;
/** KaTeX 共用选项；渲染层用默认 output（HTML 与 MathML），导出另传 output: "mathml"。 */
export const katexOptions = { throwOnError: true, strict: false };
/**
 * @returns {{label: string, html?: string, language?: string}}
 *   label：围栏信息串的首个单词，原样用作标题栏语言名（含 mermaid 等不认识的语言）
 *   html：高亮后的 HTML；未标注、不认识或超过上限时为 undefined，由调用方转义原文
 */
export function highlightCode(hljs, text, info) {}
/** @param render (token: {tex, source, display, block}) => string  返回 marked 扩展数组 */
export function mathExtensions(render) {}
if (typeof window !== "undefined") window.flowerMarkdownSyntax = { HIGHLIGHT_LIMIT, katexOptions, highlightCode, mathExtensions };
```

- `highlightCode`：`label = info.trim().split(/\s+/)[0]`；`hljs?.getLanguage(label.toLowerCase())` 存在且 `text.length <= HIGHLIGHT_LIMIT` 时调用 `hljs.highlight(text, { language, ignoreIllegals: true }).value`，否则 `html` 为 undefined。不调用 `highlightAuto`（R1 不自动识别）。
- Main 中 `window` 未定义，模块没有副作用。

### A.4 打包裁剪

- `scripts/package-windows.mjs:131-149`、`scripts/release-macos.mjs:109-127`：把现有 pdfjs 的保留清单改成按包循环的表，新增两项，其余文件删除：
  - `katex`：`LICENSE`、`package.json`、`dist/katex.min.js`、`dist/katex.min.css`、`dist/fonts`
  - `@highlightjs/cdn-assets`：`LICENSE`、`package.json`、`highlight.min.js`、`languages/{powershell,dos}.min.js`、`es/package.json`（声明 `type: module`，供 Main 按 ESM 加载）、`es/languages/{powershell,dos}.min.js`
- `cp` 源文件不存在时会抛错，相当于断言文件存在。体积：两包从约 11MB 降到约 1.7MB。
- Windows 脚本 `:116` 的 marked 文件断言保持不变。

---

## B. 代码块（R1–R5）

### B.1 输出结构（替换 `markdown.js:106-109` 的 `code()`）

```html
<div class="code-block">
  <div class="code-header"><span class="code-language">ts</span><button type="button" class="code-copy" data-code-copy aria-label="复制代码">复制</button></div>
  <pre class="soft-scroll" tabindex="0" aria-label="代码块"><code class="hljs language-ts">…</code></pre>
</div>
```

- 未标注语言时不输出 `.code-language`，标题栏只有复制按钮（R3）。不认识的语言（如 `mermaid`）照常显示语言名，代码不高亮（R4）。
- `<code>` 的 `textContent` 与 marked 给出的 `text` 完全一致：高亮只插入 `<span class="hljs-…">`，不改动文字。
- 4 空格缩进的代码块没有语言，按未标注处理。
- 外层多了一层 `div`，`pre > code` 的结构不变，`verify-markdown-windows.mjs:181` 的断言仍然成立。

### B.2 缓存

流式更新时每帧都会重新解析整篇回复（`markdown.js` 的 `render`）。按 `info + "\0" + text` 缓存高亮结果，命中的条目移到末尾。容量按字符计：键与高亮结果的总长度不超过 1,000,000 字符，超出时从最早的条目淘汰，至少保留刚写入的一条。正在增长的代码块每帧都会产生一个新键（文字变了）；如果按条数限制，它的大量中间版本会占住内存（Check-All CHK-003）。按字符计容量后，内存有上限，其余稳定的代码块每帧命中、始终留在末尾。KaTeX 节点缓存按 500 条计（公式闭合后才绘制，不会产生中间版本）。

### B.3 配色（R2）：新文件 `workbench/ui/code-highlight.css`

- 只写 `.hljs-*` 类的 `color`/`font-style`/`font-weight`，颜色一律用 `light-dark(浅色值, 深色值)`，不引用应用的 CSS 变量。理由：
  1. 应用主题由 `:root` 与 `:root[data-scheme="dark"]` 的 `color-scheme` 切换（`ui/tokens.css:9`、`ui/theme.css:1-2`），`light-dark()` 会随之立即生效，无需刷新。
  2. 导出 HTML 内嵌同一文件（D.1），那里的 `color-scheme: light dark` 跟随系统深浅色。
- 配色取 GitHub 浅色与深色主题，在 `--wash` 底色（浅 `#eeeee7`、深 `#2a2a2a`）上逐色核对对比度。highlight.js 自带的 github 浅色中有三种颜色对比度不足 4.5：关键字 3.93、内置名 2.99、标签名 3.97。这三种改用 GitHub Primer 中更深的同色系（`#cf222e`、`#953800`、`#116329`），全部颜色均不低于 4.5。代码块背景、边框沿用 `components.css` 原有的 `--wash` 与 `--line`。

### B.4 标题栏与复制（R3）

- 样式（`components.css`）：`.code-block` 承担原来 `pre` 的边框与圆角；`.code-header` 用 flex 布局，语言名用 muted 色，按钮靠右，并设 `user-select: none`，这样跨代码块的选区、「引用」和复制选区都不会带上「ts 复制」（`agent.js:674-687` 的选区逻辑按文字取值）。
- 行为：在 `view()` 的根节点点击委托（`markdown.js:200-213`）中最先判断 `closest("[data-code-copy]")`，要求 `event.isTrusted`。键盘 Enter/Space 作用于原生按钮时产生的也是可信点击，所以 R3 的键盘触发不用另写。
  - 取 `button.closest(".code-block").querySelector("pre > code").textContent`，调用 `window.flower.copyText(text)`（`preload.cjs:131` → `main.mjs:3184-3187`，上限 20 万字符）。
  - 成功后按钮文字改为「已复制」，1.5 秒后恢复为「复制」。失败（超过上限等）时显示「复制失败」，1.5 秒后恢复。
  - 改按钮文字会让该块在下一次流式更新时与新块不相等而被替换，按钮随之回到「复制」。这只发生在运行中复制的情况，属于可接受的副作用。
- 子代理、右栏预览、自动化等所有 `view()` 调用方都自动获得这一行为（R5），无需改动调用方。

### B.5 流式更新与滚动（验收「滚动与横向滚动位置不跳动」）

- 输出确定：同一输入得到同一 HTML（高亮与缓存都是纯函数）。没变的代码块 `isEqualNode` 相等，不会被替换。
- 正在增长的代码块每帧都不相等，`updateBlocks`（`markdown.js:134-147`）会替换它，现状下横向滚动位置因此归零。改动：在 `replaceWith` 前，若新旧节点都是 `.code-block` 且旧 `pre.scrollLeft > 0`，替换后把这个值写回新 `pre`。只在确有横向滚动时触发一次布局。
- 竖直方向：标题栏从第一帧就存在，高亮同步完成，不会出现「先纯文本、后高亮」的二次排版。会话区跟随滚动的逻辑不变。
- `pre` 包进 `.code-block` 后，浏览器默认的上下 1em 外边距会出现在边框内。`.markdown-reply pre` 设 `margin: 0`，块间距交给 `.markdown-reply > :not(:first-child)` 统一控制。
- 窄窗口横向溢出（实施中定位的既有问题，也是 `verify-markdown-windows.mjs` 窄窗断言漂移的根因）：0.1.5 起回复正文包在 `.tier3-share-piece` 中，它是 `.assistant-message` 网格的子项，没有设 `min-width: 0`。代码块不换行的文字按最小内容宽度撑开网格，会话区整体横向溢出，代码块自身反而不能滚动。在 `ui/conversation-actions.css` 给 `.tier3-share-piece` 补上 `min-width: 0`（spec `index.md` 的网格子项规则）。无头 Chrome 复现：修复前这层包装宽 1296px，`pre` 无法滚动；修复后宽 400px，`pre` 内部横向滚动。

---

## C. 公式（R6–R8）

### C.1 分词：`mathExtensions` 返回两个 marked 扩展

marked 的扩展分词器在每个位置先于内置分词器执行。块级扩展的 `start` 会截断段落，所以 `$$` 写在段落下一行时也能单独成块。

| 扩展 | 识别 | 规则 |
|---|---|---|
| `mathBlock`（block） | 行首 `$$…$$`、`\[…\]`，可跨行但不跨空行，结尾分隔符后只能是行尾 | 内容为 `(?:(?!\n[ \t]*\n)[\s\S])+?`：TeX 显示公式本身不允许空行，这样相隔几段的分隔符不会配成一对（Check-All CHK-001） |
| `mathInline`（inline） | 段内的 `$$…$$` 按显示公式处理；`\(…\)`、`$…$` 按行内公式处理。段内的 `\[…\]` 不识别：模型常用它转义方括号（如引用编号 `\[1\]`），R6 也只把它列为块级公式（Check-All CHK-001） | `$…$`：`/^\$(?!\s)((?:\\[\s\S]\|[^\\$\n])+?)(?<!\s)\$(?!\d)/`，即开头 `$` 后不是空白，结尾 `$` 前不是空白且其后不是数字；内容不跨行，内容中的 `\$` 不算结尾 |

原型（`/tmp/flower-probe/math/proto.mjs`，marked 18.0.11）实测结果：

| 输入 | 结果 |
|---|---|
| `$$\int_0^1 x^2\,dx$$`、`\[a^2+b^2=c^2\]` | 块级公式 |
| `欧拉 \(e^{i\pi}+1=0\) 公式`、`面积 $x^2$ 与 $y$` | 行内公式 |
| `价格 $5 和 $10`、`a $ b $ c`、`$x$5` | 普通文字 |
| `` `$x$` ``、围栏代码中的 `$x$` | 不处理（代码分词器先吃掉整段） |
| `\$5` | 字面 `$5`（转义分词器处理） |
| 段落下一行起 `$$…$$`、列表项内 `$$`、表格单元格内 `$x$` | 均正确识别 |
| 未闭合的 `\(`、单个 `$` | 普通文字 |
| `参考文献 \[1\] 与 \[2\]`、`\[注\] 这是说明` | 普通文字「[1]」「[注]」 |
| `$$x$$ 后面文字`，空行后若干段再出现 `$$y$$` | 段内显示公式 x、块级公式 y，不跨段配对 |

流式输出时，未闭合的公式先显示为原文，闭合后变成公式。

### C.2 渲染：占位节点 + KaTeX DOM（关键约束：CSP）

- 渲染器输出占位，原文作为文字内容（即 KaTeX 缺失或出错时的显示）：
  - 块级：`<div class="math-block soft-scroll" tabindex="0" data-tex="…" data-source="…">原文</div>`
  - 行内：`<span class="math-inline" data-tex="…" data-source="…" [data-display]>原文</span>`，其中 `$$`、`\[` 写在段内时带 `data-display`
  - `data-tex` 是去掉分隔符的 TeX，`data-source` 是含分隔符的原文。
- `view()` 在 `template.innerHTML = parser.parse(source)` 之后、`updateBlocks` 之前，遍历 `template.content` 中的 `[data-tex]` 并逐个绘制：
  1. 以 `(display, tex)` 为键查缓存（最多 500 条，规则同 B.2）。命中则 `replaceChildren(cached.cloneNode(true))`。
  2. 未命中时 `katex.render(tex, scratch, { ...katexOptions, displayMode })`，其中 `scratch` 是新建的 span。成功则把结果移入占位节点并缓存；抛出 `ParseError` 时缓存失败结果，占位保持原文（R7：不显示红色报错）。不能直接渲染到占位节点，因为 `katex.render` 会先清空目标节点再解析，出错后原文就没了。
- 为什么用 DOM 而不用 `renderToString`（实测，`probe.html`/`probe2.html`）：
  - `renderToString` 经 `innerHTML` 插入时，`style` 属性被 CSP 拦截，竖排结构塌缩：分式高 23px，正常为 48px。
  - `katex.render` 走 CSSOM。无论渲染到文档内、渲染到 template 内容后再移入，还是缓存节点 `cloneNode` 后移入，尺寸都与无 CSP 时一致（根号 SVG、`\overbrace`、`\widehat`、`\xrightarrow` 共 5 例逐一比对）。
  - 两次独立渲染的结果 `isEqualNode` 为真，template 中的节点移入文档后与下一次渲染的结果仍然相等，所以流式更新时公式块不会被反复替换。
- KaTeX 选项：`throwOnError: true`、`strict: false`（不对公式中的中文发出控制台警告），`trust` 保持默认 false。`\href`、`\url` 等受限命令按 KaTeX 默认显示为红色命令名，不执行；这不是语法错误，不在 R7 范围内。
- 测试环境（`testing/markdown.test.mjs` 的 vm 假文档）不注入 `katex`，跳过绘制，断言占位 HTML。

### C.3 样式与离线字体（R8）

- `katex.min.css` 用相对路径 `url(fonts/…)` 引用字体，经 `font-src 'self'` 从 asar 内加载，断网可用。
- `.math-block` 设 `overflow-x: auto; overflow-y: hidden`，宽公式横向滚动，与代码块一样直接在 HTML 中带 `soft-scroll` 类（spec `index.md:40`）。`style.css` 中悬停显示滑块的选择器 `:where(pre, .markdown-table-scroll)` 相应加入 `.math-block`。
- KaTeX 的 `.katex-display` 自带 `margin: 1em 0`，在 `.math-block` 内收成 0，由 `.markdown-reply > :not(:first-child)` 统一控制段间距。

---

## D. 导出与复制（R9–R11）

### D.1 导出 HTML（`conversation-export.mjs`）

- 导入 `hljs`（`@highlightjs/cdn-assets/highlight.min.js`，并注册 `es/languages` 中的 PowerShell 与批处理）、`katex`（`katex/dist/katex.min.js`）与共享模块。现有 `Marked` 实例（`:6-22`）增加：
  - `code({ text, lang })`：`<pre><code class="hljs language-x">高亮或转义原文</code></pre>`。导出是静态文档，不带标题栏与复制按钮。
  - `extensions: mathExtensions(render)`：`katex.renderToString(tex, { ...katexOptions, displayMode, output: "mathml" })`；出错时输出转义后的原文。块级公式包一层 `<div class="math">`。
- `<style>`（`:130-140`）末尾内嵌 `ui/code-highlight.css` 的内容（模块加载时用 `readFileSync(new URL("./ui/code-highlight.css", import.meta.url))` 读取一次，asar 内可读）。导出页本身有 `color-scheme: light dark`，`light-dark()` 会跟随系统。
- MathML 不需要字体和样式表，主流浏览器原生显示，满足「离线打开、不嵌入字体」（R9）。导出页 CSP（`:129`）不变。

### D.2 复制 Markdown（R10）

复制的是原文（`main.mjs:2796` 的 `conversationMarkdown`），不改。

### D.3 复制为图片（R11，`ui/conversation-actions.js:38-56` 的 `imageText`）

- 渲染后先把每个 `[data-source]` 节点的文字替换为 `dataset.source`，也就是 TeX 原文（含分隔符）。
- 再删除全部 `.code-header`：列表、引用中的代码块也不带语言名与按钮文字（Check-All CHK-002）。
- 顶层块是 `.code-block` 时直接取 `pre` 的 `textContent`，不做首尾去空白，保留代码缩进。

---

## 数据与契约

- 不新增 IPC、不改存储；复制沿用 `copy-text`。
- 新文件：`ui/markdown-syntax.mjs`、`ui/code-highlight.css`。改动：`ui/markdown.js`、`ui/components.css`、`ui/conversation-actions.js`、`index.html`、`conversation-export.mjs`、`package.json`、根 `package-lock.json`、两个打包脚本、`testing/markdown.test.mjs`、导出测试、`testing/verify-markdown-windows.mjs`。

## 测试策略

### Linux（`cd apps/desktop && npm test`；根目录 `npx biome check apps/desktop`）

- `markdown.test.mjs`：注入真实 `hljs` 与共享模块。
  - 代码块：ts、python、json、bash、powershell（含 `ps1`）、bat 有 `hljs-` 类；未标注时为纯文本且没有语言名；mermaid 显示语言名、不高亮；`<code>` 去标签后与原文一致；超过上限按纯文本。
  - 公式：C.1 表中各例的占位与否；`data-tex`、`data-source` 的转义。
  - 输出确定：同一输入两次输出相同。
- `markdown-syntax` 单测：`highlightCode` 与 `mathExtensions` 的边界。
- 导出（扩展现有 `conversation-tier3.test.mjs` 或新建 `conversation-export.test.mjs`）：代码带 `hljs-` 类且 `<style>` 含配色；公式为 `<math`；错误公式为转义原文；HTML 中没有 `<script`。

### Windows 实机（`testing/verify-markdown-windows.mjs`，按 `windows-verification.md`）

先处理脚本的两处既有漂移（见 `12-07-desktop-reliability-diagnostics/verification.md:40`）：一是路径核对竞态，比对前等核对完成；二是窄窗代码块横向滚动断言，根因是上面 B.5 的 `.tier3-share-piece` 横向溢出，修复后断言不改。另外 `assistant()` 限定在 `#timeline` 内，避免取到右栏预览里的 `.markdown-reply`。然后新增：
- 回复含 ts、python、json、bash、powershell、无语言、mermaid 代码块，以及 PRD 中的公式样例、`$5 和 $10`、一个错误公式；断言高亮类、`.katex` 节点、原文；比较浅色与深色下同一类的计算颜色不同，且切换主题后不刷新即变化。
- 鼠标点击与键盘 Enter 各复制一次，主进程替身记录的剪贴板内容等于代码原文，按钮显示「已复制」。
- 流式输出长代码块：中途把 `pre.scrollLeft` 设为 200，下一帧后仍为 200；会话区 `scrollTop` 不跳。
- `outbound` 为空（公式与字体不联网）；`document.fonts.check("16px KaTeX_Main")` 为真。
- 导出 HTML 文件含 `hljs-` 与 `<math`；复制为图片的取文结果不含「复制」、公式为原文（可直接调用 `imageText` 的同一路径，或检查 `copySessionImage` 的输入）。
- 右栏打开含代码块与公式的 `.md`，节点结构与回复一致。
- 截图：浅色与深色下的代码块与公式。

## 风险与回退

| 风险 | 应对 |
|---|---|
| Electron 45 的 CSP 或模块脚本行为与 Chrome 143 不同 | Windows 验收首轮先核对公式尺寸与 `window.flowerMarkdownSyntax` 是否就绪；不通过时回退为「公式保持原文」（删掉 KaTeX 绘制步骤，分词保留），把替代方案交用户决策 |
| 长回复中公式很多，流式更新时卡顿 | 节点缓存命中后只做 `cloneNode`；如仍卡，再改为只绘制变化的顶层块（不在本次计划内） |
| 打包裁剪遗漏文件 | 裁剪清单逐项 `cp`，缺失即失败；Windows 验收检查 `window.hljs`、`window.katex` 存在，字体已加载 |
| 回退 | 各改动集中在上述文件，`git revert` 即可；不涉及存储与数据迁移 |

## 已定事项（2026-12-08 规划时依据仓库证据确定）

- 语言名显示围栏里写的原始标记（如 `ts`），不换成 highlight.js 的显示名（它会给出 `HTML, XML`、`Plain text` 这类名称）；与 R4「语言名为 mermaid」一致。
- 超过 10 万字符的代码块不高亮（标题栏与复制照常）。
- 复制失败时在按钮上显示「复制失败」，不弹提示条。
- D2（用户确认）：常用语言包之外另加 PowerShell 与批处理（见 A.1）。
