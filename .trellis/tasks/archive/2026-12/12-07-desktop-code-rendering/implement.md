# 执行计划：Desktop 代码渲染

> 配套 `design.md`。按顺序执行，每步完成后运行该步的「验证」，通过后再进入下一步。用户可见文案与代码注释用中文，公开函数补 JSDoc。开始前读 `.trellis/spec/flower-desktop/frontend/index.md` 的 Pre-Development Checklist。
>
> 常用命令：
> - Desktop 全量：`cd apps/desktop && npm test`
> - Desktop 单文件：`cd apps/desktop && node --test testing/<文件>.test.mjs`
> - Biome：根目录 `npx biome check apps/desktop`
> - 类型检查：根目录 `npm run build && npm run typecheck`。Desktop 没有 tsconfig，这一步只是确认其他包不受影响
> - Windows 候选包：`npm run package:windows -w @flower-ai/flower-desktop -- <electron.zip> <SHASUMS256.txt> <D:\…\candidate>`（官方 Electron 45.3.2）

---

## 步骤 0：基线

- [ ] 读 spec：`flower-desktop/frontend/{index,windows-verification}.md`。
- [ ] 跑一遍上面的验证命令，记录基线；有失败时先区分是否为既有问题。

## 步骤 1：依赖、共享模块与加载

- [ ] 根目录：`npm install -w @flower-ai/flower-desktop --save-exact @highlightjs/cdn-assets@11.12.0 katex@0.19.1`。确认 `apps/desktop/package.json` 中是精确版本，且根 `package-lock.json` 只多出这两个包及 `commander`。
- [ ] 新建 `workbench/ui/markdown-syntax.mjs`：`HIGHLIGHT_LIMIT`、`katexOptions`、`highlightCode`、`mathExtensions`，末尾在 `window` 存在时挂到 `window.flowerMarkdownSyntax`（design A.3、C.1）。
- [ ] `workbench/index.html`：按 design A.2 加入 `katex.min.css`、`code-highlight.css`（可先建空文件）、`highlight.min.js`、`languages/{powershell,dos}.min.js`、`katex.min.js` 与模块脚本 `markdown-syntax.mjs`，顺序在 `markdown.js` 之前。
- [ ] `ui/markdown.js:118-132`：改成按顺序补载缺失的库，最后统一 resolve `ready`；源码启动时补 `katex.min.css` 的 `<link>`。
- 验证：`npm test` 全过（此时输出未变）。在源码启动与浏览器夹具两种方式下，控制台都能读到 `window.hljs`、`window.katex`、`window.flowerMarkdownSyntax`。

## 步骤 2：代码块（R1–R5）

- [ ] `markdown-syntax.mjs` 的 `highlightCode`：取首个单词作语言名、`getLanguage` 判断、`ignoreIllegals`、长度上限。
- [ ] `markdown.js` 的 `code()`：输出 design B.1 的结构，加 B.2 的缓存（200 条）。
- [ ] `markdown.js` 的 `view()`：点击委托中最先处理 `[data-code-copy]`，调用 `window.flower.copyText`，显示「已复制」或「复制失败」，1.5 秒后恢复。
- [ ] `markdown.js` 的 `updateBlocks`：新旧节点都是 `.code-block` 时保留 `pre.scrollLeft`（design B.5）。
- [ ] `ui/components.css`：`.code-block`、`.code-header`、`.code-language`、`.code-copy`。原 `pre` 的边框与圆角移到 `.code-block`；标题栏设 `user-select: none`。注意 `:is(pre, .markdown-table-scroll)` 是共用选择器，按 spec 连同逗号前的选择器一起检查。
- [ ] `ui/code-highlight.css`：GitHub 浅色与深色两套配色，全部用 `light-dark()` 写在 `.hljs-*` 类上。
- [ ] `testing/markdown.test.mjs`：
  - `render()` 注入 `hljs`（`createRequire` 加载 `@highlightjs/cdn-assets/highlight.min.js`）与 `flowerMarkdownSyntax`（`import` 共享模块）。
  - 改写 `:49` 的代码块断言，并新增：ts、python、json、bash、powershell（含 `ps1`）、bat 高亮（测试中按 Main 的方式注册两个语言）；无语言时为纯文本且无语言名；mermaid 显示语言名、不高亮；去掉标签后与原文一致；超过上限按纯文本；同一输入两次输出相同。
- 验证：`node --test testing/markdown.test.mjs`、`npm test`、Biome。

## 步骤 3：公式（R6–R8）

- [ ] `markdown-syntax.mjs` 的 `mathExtensions`：design C.1 的两个扩展。
- [ ] `markdown.js` 的 `createParser`：`new marked.Marked({ gfm: true, renderer, extensions })`，渲染器输出 design C.2 的占位，`data-tex` 与 `data-source` 都要转义。
- [ ] `markdown.js` 的 `view()`：在 `template.innerHTML = …` 之后、`updateBlocks` 之前绘制公式。先渲染到临时 span，成功后移入；失败保留原文；节点缓存 500 条。没有 `window.katex` 时跳过这一步。
- [ ] `ui/components.css`：`.math-block`（横向滚动、内部 `.katex-display` 外边距归零）、`.math-inline`。
- [ ] 测试：`markdown-syntax` 的分词单测覆盖 design C.1 表中全部样例；`markdown.test.mjs` 断言占位 HTML 与转义。
- 验证：同步骤 2。

## 步骤 4：导出与复制为图片（R9–R11）

- [ ] `workbench/conversation-export.mjs`：导入 `hljs` 并注册 `es/languages/{powershell,dos}.min.js`，导入 `katex/dist/katex.min.js` 与共享模块；`Marked` 实例增加 `code` 渲染与 `extensions`（MathML，出错时输出转义原文）；`<style>` 末尾内嵌 `ui/code-highlight.css`，在模块加载时读取一次。
- [ ] `ui/conversation-actions.js` 的 `imageText`：`[data-source]` 节点的文字换成原文；`.code-block` 只取 `pre` 的文字。
- [ ] 测试：在导出测试中断言 `hljs-` 类、内嵌配色、`<math`、错误公式按原文输出、没有 `<script`。`imageText` 依赖 DOM，留到 Windows 验收覆盖。
- 验证：`npm test`、Biome。

## 步骤 5：打包裁剪

- [ ] `scripts/package-windows.mjs:131-149`、`scripts/release-macos.mjs:109-127`：把 pdfjs 的保留清单改成按包循环的表，加入 `katex` 与 `@highlightjs/cdn-assets`（design A.4）。
- 验证：在 Windows 打出候选包，`asar list` 确认 `katex/dist/fonts`、`katex.min.js`、`highlight.min.js` 都在，`cdn-assets/languages` 只剩 powershell 与 dos，`katex/src` 已删除；记录安装包体积相对 0.1.10 的变化。macOS 脚本只核对代码，没有 macOS 环境时在 verification 中注明「人工补充」。

## 步骤 6：Windows 验收

- [ ] `testing/verify-markdown-windows.mjs`：先修两处既有漂移，一是路径核对竞态（比对 `innerHTML` 前等 `data-path-pending` 消失），二是窄窗代码块横向滚动断言（按 `.code-block pre` 重新核对）。然后加入 design「测试策略 · Windows 实机」中的全部新断言，以及浅色与深色截图。
- [ ] 回归：`verify-ux-tier3-windows.mjs`（导出与复制为图片）、`verify-subagents-windows.mjs`、`verify-preview-windows.mjs`（右栏预览）、`verify-panel-layout-windows.mjs`、`verify-ux-tier1-windows.mjs`（流式）。
- [ ] 在私有桌面中运行，收尾顺序、超时与 `taskkill` 按 `windows-verification.md` 第 3 节执行。截图、结果 JSON 与 ASAR SHA-256 记入本任务 `verification.md`。
- 完成判定：PRD 验收项逐条有证据；`npm test`、Biome、根目录 typecheck 全过。

## 回退点

- 步骤 1 到 4 都只改渲染与导出，没有存储变更，可按文件 `git revert`。
- Windows 首轮公式尺寸不对（Electron 与 Chrome 的 CSP 行为不同）时，先停在步骤 6，把「公式保持原文、只保留代码高亮」作为降级方案交用户决定。
