# 执行计划

## 顺序

1. **链接识别（R1）**
   - [ ] `ui/markdown-syntax.mjs` 新增 `urlTokenizer(Tokenizer)` 与全角标点集合，附 JSDoc。
   - [ ] `ui/markdown.js`、`conversation-export.mjs` 的 `Marked` 传入 `tokenizer`。
   - [ ] `markdown.test.mjs` 新增一项：
     - 「（https://www.google.com），…」「见 https://example.com/a?b=1。然后继续」「“https://a.com”」只链接网址，`data-markdown-url` 正确；
     - 中文路径网址、半角结尾标点、空格结尾、`www.`、`[文字](网址)` 不变。
   - [ ] `conversation-tier3.test.mjs` 补一条导出断言。
2. **表格外框（R5）**
   - [ ] `ui/components.css` 给 `.markdown-reply .markdown-table-scroll` 加 `width: fit-content`。
   - [ ] 核对右栏预览是否命中 `.markdown-reply`，命中则保留整宽。
3. **设置存储（R2、R4）**
   - [ ] `web-search.mjs`：
     - 增加 `mode` 读取与迁移（design 3.1 的表格）；
     - `save` 支持只传 `mode`；
     - `view` 增加 `mode`、`ready`；
     - `search` 按 `mode` 判断；
     - `searchProviders` 按新顺序排列。
   - [ ] `web-search.test.mjs`：
     - 改写「缺省为 Tavily 免 Key」一项为缺省 `native`、服务缺省 Tavily；
     - 新增迁移一项（无文件、旧 `off`、旧服务、旧代搜、损坏）；
     - 新增只改 `mode` 不动 Key 一项。
4. **Main 与 worker 衔接（R3、D1、D2）**
   - [ ] `main.mjs`：
     - `webMode` 缓存；
     - `gateway` 与 `config` 按 `mode`；
     - 被拒提示改文案并推送状态；
     - `set-web-mode` handle；
     - `state().webSearch`。
   - [ ] `preload.cjs`：新增 `setWebMode`。
   - [ ] `web-access-desktop.test.mjs`：
     - 缺省 native：对话模型不支持时不提供 `web_search`，请求不带搜索字段；
     - 切到 service 后经 Tavily 搜索；
     - off 时都没有；
     - 支持自带搜索的服务在 native 下带字段，在 service 下不带、改给 `web_search`；
     - 被拒后同一运行内不提供 `web_search`，提示文案为新文案；
     - `state().webSearch` 各字段随之变化。
     - 原「缺省经 Tavily」「设置里关闭」两项按新语义改写。
5. **输入框切换（R3）**
   - [ ] `index.html`：在「目标」之后加 `#web-mode-open`，新增 `#web-mode-picker` 弹层。
   - [ ] 脚本（`renderer.js` 或新建 `ui/web-mode.js`，按现有写法择一）：
     - 按 `state.webSearch` 渲染按钮与选项；
     - 选择后调用 `setWebMode`；
     - 未配置时停用「搜索服务」；
     - 「联网设置…」打开设置页。
   - [ ] 样式复用 `write-mode-picker`；深色、660 宽下不溢出；窄窗下计划、目标、联网都只留图标，工具栏左右不重叠。
6. **设置页（R2）**
   - [ ] `index.html` 与 `ui/web-settings.js`：
     - 新增「联网方式」分段选择，即改即存；
     - 搜索服务按新顺序排列、去掉「关闭」；
     - 「用模型自带搜索」改名为「指定模型代搜」，只列 `nativeSearch` 为真的服务商；
     - 改写页头与说明。
   - [ ] 核对设置页离开前的确认（guard）对新控件的影响：即改即存的控件不计入。
7. **规范与验收**
   - [ ] `.trellis/spec/flower-desktop/frontend/workbench-contracts.md`「联网」场景：更新签名、`web-search.json` 结构、迁移表、被拒语义、`state().webSearch`、输入框与设置页。
   - [ ] Windows 验收：
     - `verify-web-access-windows.mjs` 新增「缺省模型自带、输入框切换、不自动切换」检查；
     - `verify-markdown-windows.mjs` 新增链接与窄表格外框检查；
     - 栏目数不变，`verify-settings-pages` 回归。

## 验证命令

```bash
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
npm run package:windows -w @flower-ai/flower-desktop -- <Electron zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/<候选包> --version 0.1.14
```

Windows 候选包上运行：

- 新改的 `verify-web-access`、`verify-markdown`；
- 回归 `verify-settings-pages`、`verify-ux-tier3`、`verify-memory`。

## 风险与回滚点

- 改了缺省值，既有测试中依赖「缺省 Tavily」的断言会失败。它们属于本次语义变化，按新语义改写，并在验收记录中逐项列出。
- 设置文件只新增 `mode` 字段，旧版本读取时忽略，回滚不需要迁移。
- 链接截断只发生在全角标点处；如果发现误伤，可以回退 `urlTokenizer` 一处。
