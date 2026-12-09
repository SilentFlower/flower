# 技术方案 — 右栏：文件、Git、终端、浏览器、任务与侧边追问

## 边界

- 渲染层：
  - `workbench/index.html`；
  - `ui/workspace-panel.js`、`ui/native-panels.js`、`ui/native-terminal.js`、`ui/native-terminal.css`、`ui/background-tasks.js`、`ui/side-chat.js`；
  - `ui/workspace-panel.css`、`ui/native-panels.css`、`ui/background-tasks.css`、`ui/subagents.css`（插话按钮）；
  - 新增 `ui/code-viewer.html`、`ui/code-viewer.js`、`ui/code-viewer.css`。
- Main 与 preload：
  - `workspace-git.mjs`（G4、G7、G8）；
  - `workspace.mjs`（文本预览上限）；
  - 新增 `open-with.mjs`（F5）；
  - `main.mjs`：IPC 与路径菜单；
  - `preload.cjs`。
- 打包：
  - `package.json` 加 `monaco-editor@0.58.0`；
  - `scripts/package-windows.mjs` 与 `scripts/release-macos.mjs` 的 `runtimeFiles` 只带 `min/vs`，删除 zh-cn 以外的语言文件。
- 本机偏好照旧由渲染层读写 `localStorage`，每次读写包 `try/catch`：
  - `flower.workspace-panel.files-view`：`tree` | `list`，缺省 `tree`；
  - `flower.workspace-panel.open-with`：编辑器 ID 或 `default`。

## 面板框架（P1–P3）

`index.html` 的 `.workspace-panel-header` 改为：

```
.workspace-panel-header
  .panel-tabs[role=group aria-label=右栏视图]
    #panel-files #panel-git #panel-terminal #panel-browser #panel-tasks #panel-side(hidden)
  #workspace-panel-dock  #workspace-panel-expand  #workspace-panel-close
```

页签：
- 每个页签是 `button[aria-pressed]`，内含图标与 `<span>` 文字，并始终有 `aria-label` 与 `title`。
- 删除 `#panel-more-tools`、`#panel-tool-menu`、`#panel-current-tool`。
- `#workspace-panel` 设 `container-type: inline-size`；`@container (max-width: 399px)` 隐藏页签文字，只留图标。

`setMode(next)`：
- 只切换各视图的 `hidden` 与页签的 `aria-pressed`；
- `subagent` 模式下 `#panel-tasks` 为按下状态；
- `#panel-side` 只在 `sideVisible` 时显示；
- 拖动幻影的图标与文字改为取当前页签。

工具条：
- 各页顶部统一用 `.panel-bar`（38px 高、底部细线，左边 `.panel-bar-location`，右边图标按钮）：
  - 文件、Git 沿用 `.workspace-panel-path`，改名并加类名，`#panel-up`、`#panel-location`、`#panel-refresh` 等 ID 不变；
  - 终端、浏览器为 `.native-panel-toolbar`；
  - 后台任务的 `header.background-heading` 改为同样的工具条：左侧「所有会话 · 最近 80 条」，右侧刷新，不再有 `h3`；
  - 侧边追问的 `.side-chat-head` 改为同样的工具条。
- `#workspace-panel .icon-button`：28px，`border-radius: var(--radius)`。
- 文件与 Git 的工具条随列表滚动固定在顶部（`position: sticky; z-index: 1`）；调宽手柄 `#workspace-panel-resize` 提到 `z-index: 2`，否则面板左缘与工具条重叠的一段按不住手柄。

## 文件（F1、F3、F4）

状态：
- `fileView` 取 `tree` 或 `list`；
- `expanded` 为已展开目录的相对路径 `Set`；
- `treeEntries` 为目录到目录项分页结果的 `Map`；
- `treeScroll` 记录树形滚动位置。

切换会话时清空 `expanded` 与 `treeEntries`；`fileView` 跨会话保留。

树形渲染：
- 根节点为 `ul[role=tree]`，每行 `button.panel-file-row[role=treeitem]`，带 `aria-level`；目录行再带 `aria-expanded`。
- 缩进写在 `style="--depth:N"` 里，行首为可旋转的箭头；文件行在箭头位置留空。
- 展开未读过的目录时，调用 `host.listWorkspaceEntries(id, path, 0)`：
  - 返回前插入一行「正在读取…」；
  - 失败时在该目录下显示原位错误行，可重试；
  - `truncated` 时在该目录末尾显示「显示更多」，用 `offset` 续读，只追加该目录的子项。
- 刷新时按 `expanded` 重新读取各目录：根目录先读，已不存在的目录从 `expanded` 移除。
- 键盘（行上处理，`preventDefault`）：
  - ↑↓、Home、End 移动；
  - → 展开，已展开时移到第一个子项；
  - ← 折叠，已折叠时移到父目录；
  - Enter、Space 与点击相同。
- 点文件：记下 `treeScroll`，以 `folders`、`file` 进入预览。返回时 `file` 清空，恢复 `treeScroll`，焦点回到原文件行。
- 文件行的右键菜单、拖到输入框、「+」加入对话：沿用 `renderDirectory` 的绑定，抽成 `fileRow(entry, path, depth)` 供两种视图共用。
- 工具条：
  - 树形时右侧为「全部折叠」（`icon-collapse-all`）、「改为逐级浏览」、刷新；
  - 逐级浏览时为「改为树形浏览」、刷新。
- 逐级浏览即现有 `renderDirectory` 路径，`folders` 的含义不变。

预览时的路径行：
- 逐级浏览保留可点的面包屑；
- 树形只显示位置，返回按钮回到文件树。

样式：
- F1：去掉 `--tone-*` 的类型着色，文件夹图标 `fill: color-mix(in srgb, var(--muted) 28%, transparent)`。Git 状态色保留。
- F3：删除 `#panel-content > :is(.markdown-reply, .panel-prose, .panel-document)` 的边框、圆角与背景，保留 `max-width: 76ch`、居中与行高。

## 源码查看（F6）与差异查看（G4）

### 独立内嵌页面

照终端 `ui/native-terminal.html` 的模式新建 `ui/code-viewer.html`，用 `iframe sandbox="allow-scripts allow-same-origin"` 加载，私有 `MessageChannel` 端口在 `load` 后交给页面。

页面自带 CSP：

```
default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:;
font-src 'self' data:; img-src 'self' data:; base-uri 'none'; form-action 'none'
```

主工作台 `index.html` 的 CSP 不改（`frame-src 'self'` 已允许）。

加载顺序：
1. `../../node_modules/monaco-editor/min/vs/nls/lang/zh-cn.js`：设置全局中文文案，必须早于 loader；
2. `loader.js`；
3. `code-viewer.js`：`require.config({ paths: { vs } })` 后加载 `vs/editor/editor.main`。

其他要点：
- `MonacoEnvironment.getWorkerUrl` 按 `label` 映射到 `min/vs/assets/` 下带哈希的 worker 文件（`editor`、`json`、`css`、`html`、`typescript`/`javascript`）。打包脚本逐个 `access` 这些文件，升级 Monaco 后文件名变了，打包会失败。
- `ui/code-viewer.js` 是唯一知道 Monaco API 的文件；`workspace-panel.js` 只通过端口消息与它交互。
- 字体：`code-viewer.css` 声明 JetBrains Mono 与 HarmonyOS Sans SC 的 `@font-face`（`./fonts/`）。创建编辑器前 `await document.fonts.load(...)`，主题切换后调用 `monaco.editor.remeasureFonts()`。

实测记录见 `research/monaco-spike/`：零 CSP 拦截，worker 正常，首次加载 170–650 ms，查找框为中文。

### 消息契约

父页面发给查看页：

```js
{ type: "theme", colors: { background, foreground, line, muted, accent } }   // 来自 --code-bg/--code-ink/--code-line/--code-muted/--accent
{ type: "code", path, text, line? }                                           // path 只用于选语言与标题，不读文件
{ type: "diff", path, original, modified, sideBySide }
{ type: "wrap", on }
{ type: "layout", sideBySide }
```

查看页发给父页面：

```js
{ type: "ready" }                 // Monaco 加载完成
{ type: "line", line }            // 光标所在行，供 F5 打开时带行号
{ type: "error", message }        // Monaco 加载失败
```

### 查看页行为

- 语言：按 `path` 的扩展名，在 `monaco.languages.getLanguages()` 的 `extensions`、`filenames` 中匹配，找不到用 `plaintext`。
- 编辑器选项：
  - `readOnly`、`domReadOnly`、`automaticLayout`；
  - `minimap: { renderCharacters: false }`、`stickyScroll: { enabled: true }`；
  - `links: false`、`scrollBeyondLastLine: false`；
  - `fontFamily` 取 `--mono` 的同一组字体，`fontSize: 12.5`；
  - `wordWrap` 跟随开关。
- 诊断：关闭 TypeScript/JavaScript 的语法与语义校验、JSON 校验、CSS/LESS/SCSS 校验，只读查看不显示波浪线。
- 主题：`defineTheme("flower-ink", { base: "vs-dark", ... })`，背景、前景、行号、选区、部件色取自 `theme` 消息；语法色与 `ui/code-highlight.css` 的深色值一致（关键字 `#ff7b72`、字符串 `#a5d6ff`、数字 `#79c0ff`、类型 `#ffa657`、注释 `#8b949e`、标签 `#7ee787`、函数 `#d2a8ff`）。浅色主题下 `--code-bg` 同样是墨色，所以两种主题都用 `vs-dark` 为底。
- 模型复用：同一编辑器实例按路径换 `model`，旧模型随即 `dispose`。差异编辑器单独一个实例，与代码视图互斥显示。
- 差异视图：`renderSideBySide` 默认 `false`；`useInlineViewWhenSpaceIsLimited` 为 `true`，面板窄时自动回到合并显示。工具条按钮在宽于 560px 时可切换左右对照。

### 父页面接入（`ui/workspace-panel.js`）

- `renderPreview` 中，`result.kind === "text"` 且扩展名不是 `.txt` 的分支改为 `showCode(path, result.text, result.truncated)`。`.txt`、`markdown` 等仍走原排版。
- 内嵌页按需创建：
  - 第一次用到时插入 `#panel-content`，之后复用，切换预览时只换内容；
  - 切换会话或关闭面板时保留实例，内容清空；
  - 加载失败（8 秒超时或 `error`）时退回现有的 `pre.panel-text`，并显示原位提示。
- 预览工具条右侧加两个按钮：
  - 「换行」（`aria-pressed`），偏好不保存；
  - 「左右对照」，仅差异视图且宽度够时显示。
- `truncated` 时 `status("文件超过 1 MiB，只显示开头部分。")`，并在状态行旁放「用编辑器打开」（F5 的主动作）。
- 主题：沿用 `native-panels.js` 的 `MutationObserver` 思路，`documentElement` 的 `data-scheme`、`style` 变化时重发 `theme`。
- 焦点与快捷键：焦点在内嵌页时，按键交给 Monaco（与终端相同，见 `workbench-contracts.md` 快捷键段）；`Esc` 由 Monaco 处理查找框。面板的 `Esc` 收起只在焦点位于主文档时生效，不改现有规则。

### Main：文本预览上限

`workspace.mjs` 新增 `const previewTextLimit = 1024 * 1024`，只用于 `previewWorkspaceFile` 的文本分支（`:558`）。表格预览、附件证据、写入工具等仍用 `textLimit`（64 KiB）。

## 打开方式（F5）

### `open-with.mjs`

```js
/** 本机检测到的编辑器，按固定候选顺序。 */
export function detectEditors({ platform, env, exists, list }) → [{ id, name, executable }]
/** 组装启动参数；line 只对文件有效。 */
export function editorLaunch(editor, target, { file, line }) → { command, args }
/** 双击即运行的扩展名，「默认程序」对它们停用；目录只按 macOS 的应用与安装包判断。 */
export function runsOnOpen(path, directory = false) → boolean
```

候选编辑器（Windows）：

| ID | 名称 | 位置 | 打开文件 | 打开目录 |
| --- | --- | --- | --- | --- |
| `vscode` | VS Code | `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe`、`%ProgramFiles%\Microsoft VS Code\Code.exe` | `--goto <path>:<line>` | `<dir>` |
| `cursor` | Cursor | `%LOCALAPPDATA%\Programs\cursor\Cursor.exe` | 同上 | 同上 |
| `idea` | IntelliJ IDEA | `%LOCALAPPDATA%\Programs\IntelliJ IDEA*\bin\idea64.exe`、`%ProgramFiles%\JetBrains\IntelliJ IDEA*\bin\idea64.exe` | `--line <n> <path>` | `<dir>` |
| `pycharm` | PyCharm | 同上，`PyCharm*\bin\pycharm64.exe` | 同上 | 同上 |
| `webstorm` | WebStorm | 同上，`WebStorm*\bin\webstorm64.exe` | 同上 | 同上 |

- macOS 查 `/Applications` 与 `~/Applications` 下的 `Visual Studio Code.app`、`Cursor.app`、`IntelliJ IDEA*.app`、`PyCharm*.app`、`WebStorm*.app`，用 `open -a <app> <path>` 打开，不带行号。
- 同一编辑器有多处安装时取第一个存在的；带通配的目录按名称倒序取第一个，较新版本通常排在前面。
- `runsOnOpen` 的文件扩展名名单：
  - 脚本与程序：`.bat .cmd .com .exe .msi .ps1 .psm1 .vbs .vbe .js .jse .wsf .wsh .hta .lnk .scr .reg .jar .cpl .url .app .command .tool .pkg`；
  - Python 安装程序关联到 `py.exe` 的：`.py .pyw .pyz .pyzw`；
  - Windows 附件管理器列为高危的：`.msc .vb .ws .wsc .scf .pif .inf .msp .appref-ms`。
- 目录只拦 macOS 当作应用或安装包的 `.app .pkg .mpkg`，名为 `three.js` 之类的项目文件夹照常打开。

启动：
- `spawn(command, args, { detached: true, stdio: "ignore", shell: false, windowsHide: false, env })`，然后 `unref()`。
- `env` 去掉 `ELECTRON_*`、`NODE_OPTIONS`、`NODE_PATH`、`FLOWER_*`（与终端相同）。否则 `ELECTRON_RUN_AS_NODE` 会让 VS Code 以 Node 方式运行。
- 不用 shell，路径作为单独参数传入，不拼接命令行。

### IPC

```js
// preload
listEditors: () => invoke("list-editors")                                   // → [{ id, name }]
openWith: (id, path, target, line) => invoke("open-with", id, path, target, line)
// target："editor:<editorId>" | "default" | "reveal"；path 为工作区相对路径，"." 表示工作区文件夹
```

`open-with` 处理器：
- 用 `readSelectedWorkspace(id, ...)` 限定当前会话；
- `workspaceEntryPath(workspace, path)` 求实际路径（拒绝越界与链接）；
- `editor:` 每次重新检测，ID 不在结果里就拒绝，报「没有找到这个编辑器」；
- `default` 对 `runsOnOpen(actual, directory)` 拒绝：文件报「这类文件会直接运行，请用编辑器打开」，目录报「这个文件夹是应用或安装包，打开会直接运行」；
- `reveal` 用 `shell.showItemInFolder`；
- `line` 只接受 1–10⁷ 的整数，其余忽略。

路径右键菜单（`show-path-menu`）：在「预览」之后、「在资源管理器中显示」之前插入：
- 「用 <名称> 打开」各项；
- 「用默认程序打开」，对 `runsOnOpen` 设 `enabled: false`；
- 分隔线。

### 渲染层

- 文件工具条右侧放分体按钮 `.panel-open-with`：
  - 主按钮 `#panel-open-with` 显示图标与名称（窄面板只留图标），用 `localStorage` 记住的方式打开；没有记录或该编辑器已不存在时，用第一个检测到的编辑器，一个都没有时用「默认程序」；
  - 箭头 `#panel-open-with-menu` 弹出 `menuitemradio` 列表（编辑器、默认程序），下面是「在资源管理器中显示」「复制路径」；
  - 复制路径复用 `showPathMenu` 的剪贴板路径，Main 新增 `copy-workspace-path`，同样经 `workspaceEntryPath`。
- 打开对象：预览中为当前文件，源码带上查看页最近上报的 `line`；目录列表处为 `"."`。
- `list-editors` 在首次展开菜单时读取并缓存到本次运行结束。
- 失败用现有 `status(message, true)` 原位提示。

## Git（G1–G4、G6–G8）

### Main 接口

`workspace-git.mjs` 的公开函数都加上最后一个参数 `repo`：工作区内的相对目录，`""` 表示工作区自身所在的仓库。

```js
gitRepositories(workspace, signal) → { repositories: [Repo], truncated }
gitChanges(workspace, signal, repo = "") → { repository, branch, upstream, ahead, behind, entries, total }
gitDifference(workspace, path, group, signal, repo = "") → { original, modified, path } | { preview } | { binary: true } | { tooLarge: true }
updateGitStage(workspace, path, action, signal, repo = "")
gitCommitPreview(workspace, signal, repo = "") / commitGitChanges(workspace, message, expected, signal, repo = "")

Repo = { path, name, kind: "workspace"|"submodule"|"nested", branch, ahead, behind, changes, moved }
// moved：子模块指向的提交与父仓库记录不同（porcelain v2 子模块标志的 C）
```

仓库定位：
- `repository(workspace, signal, repo)`：
  - `repo === ""` 时同现在；
  - 否则先经 `workspace.mjs` 新导出的 `workspaceDirectory(workspace, repo)`（复用 `locate(..., true)`，拒绝越界、链接、非目录）得到实际目录，以它作 `-C`。
- `gitScope` 增加一条：`repo !== ""` 时 `--show-prefix` 必须为空，即该目录就是仓库根。否则拒绝，报「这个目录不是独立的 Git 仓库。」
- 写入前仍调用 `checkRoot(workspace)` 核对工作区身份。

发现子模块与其他仓库（`gitRepositories`）：
- 工作区在仓库中时：
  - 自身仓库列为 `workspace`；
  - 子模块：`ls-files --stage -z -- .` 中模式为 `160000` 的路径，目录下有 `.git` 才列出，未初始化的不列；
  - 独立仓库：`status --porcelain=v1 -z --untracked-files=normal -- .` 中以 `/` 结尾、且目录下有 `.git` 的未跟踪项；
  - `moved` 取 `status --porcelain=v2 --ignore-submodules=none` 中子模块行的 `C` 标志。
- 工作区本身不在仓库中时：
  - 有界遍历：深度 ≤ 3、最多 2000 个目录；
  - 跳过以 `.` 开头的目录、`node_modules`、链接；
  - 遇到含 `.git` 的目录即记为 `nested` 且不再深入。
- 每个仓库再跑一次 `status --porcelain=v1 --branch` 取分支、领先落后与变更数。
- 最多 20 个仓库，超出时 `truncated: true`。
- 所有路径都是相对工作区、以 `/` 分隔的目录，名称取该相对路径。

`gitChanges` 的调整：
- 文件列表照旧 `--ignore-submodules=all`（子模块在「子模块与其他仓库」里看）；
- 过滤掉以 `/` 结尾的未跟踪目录项（即独立仓库），不再显示成无名的「?」；
- 解析 `## branch...upstream [ahead N, behind M]`，返回 `upstream`、`ahead`、`behind`；没有上游时三者为 `null`/`0`。

`gitDifference` 改为返回全文：
- 先在当前变更列表里核对 `path` 与 `group`（同现在）。
- 未跟踪：
  - 可作文本预览的文件，返回 `{ original: "", modified: 文件文本 }`；
  - 图片、PDF 等仍返回 `{ preview }`。
- 已暂存：`original = cat-file blob HEAD:<prefix><path>`（新增文件为空），`modified = cat-file blob :<prefix><path>`（删除为空）。
- 工作区：`original = cat-file blob :<prefix><path>`，`modified` 为磁盘文件（删除为空）。
- 大小与类型：
  - 先 `cat-file -s` 与 `lstat` 判断大小，任一侧超过 1 MiB 返回 `{ tooLarge: true }`；
  - 内容含 NUL 返回 `{ binary: true }`。
- `cat-file` 读的是原始 blob，不经过滤器，与现有 `--no-textconv` 一致。

### IPC 与 preload

```js
gitRepositories: (id) => invoke("git-repositories", id)
gitChanges: (id, repo) => invoke("git-changes", id, repo)
gitDifference: (id, path, group, repo) => invoke("git-difference", id, path, group, repo)
gitStage: (id, path, action, repo) => invoke("git-stage", id, path, action, repo)
gitCommit: (id, message, repo) => invoke("git-commit", id, message, repo)
```

- `repo` 缺省为 `""`，旧调用方式保持有效。
- Main 校验 `repo`：字符串，≤ 1024 字符，经 `relativeParts` 规则。
- `git-commit` 的系统确认框加一行「仓库：<名称>」（`repo === ""` 时为工作区名）。

### 渲染层

状态：
- `repo` 为当前选中仓库的相对路径，切换会话时回到 `""`；
- `repositories` 为 `gitRepositories` 的结果，进入 Git 页与刷新时读取，与 `gitChanges` 并行。

工具条左侧：
- 仓库切换按钮 `#git-repo`（`aria-haspopup="menu"`），显示仓库名与分支；
- 有上游且不为 0 时，后接「领先 N · 落后 N」（G8），`title` 写「相对于上次拉取的 <upstream>」；
- 只有一个仓库时按钮不展开菜单，只作标签。

列表：
- 页顶提交框（G3）：
  - `textarea#git-commit-message`；
  - `.git-commit-row` 内为说明 `#git-commit-status` 与 `button#git-commit`；
  - `Ctrl/⌘ Enter` 提交；
  - 无暂存时按钮 `disabled` 并说明「没有已暂存的文件」；
  - 提交成功后清空，状态行写「已提交 <短哈希>」；
  - 删除 `#git-commit-dialog` 及其表单与样式。
- 「已暂存」「未暂存」两组。每行：
  - 图标；
  - 路径：`.git-path` 内为 `bdi` 包裹的目录（`direction: rtl` 从开头省略）加文件名，`title` 为完整路径（G6）；
  - 悬停或聚焦时出现的 `.git-stage` 图标按钮（G2）；
  - 状态文字（G1：`M` 修改、`A`/`?` 新增、`D` 删除、`T` 类型变化、`U` 冲突）。
  - 行本身是按钮，点击打开差异。
- 当前为工作区仓库且 `repositories` 多于一个时，底部加「子模块与其他仓库」一组。每行显示仓库名、类型标签、「有新提交」与「N 项变更」，点击切换 `repo`。
- 工作区本身不在仓库中、但有其他仓库时，`repo` 自动取第一个，工具条菜单列出全部；一个都没有时保持现有提示。

差异：
- 工具条为返回、文件名、「已暂存的更改 / 工作区更改」、左右对照开关、刷新。
- 内容交给查看页 `diff` 消息。
- `tooLarge`、`binary` 时原位说明并提供「用编辑器打开」。

## 终端（T1–T3）

保留进程（T1，只改渲染层）：
- `native-panels.js` 拆分 `hide()`：
  - `hide()` 只把 `surface` 设为 `hidden`，移开浏览器视图，不再 `stopTerminal()`；
  - 新增 `close()`：结束终端、清空 iframe，用于切换会话与工具条「结束」。
- `show("terminal", selected)`：
  - 同一会话已有终端或正在打开时，只显示，并在下一帧让 iframe 内 `fit`（端口消息 `{ type: "fit" }`）；
  - 会话不同则先 `close()` 再开。
- `receive()`：去掉 `mode !== "terminal"` 的丢弃条件，只按 `event.session` 与 `terminalId` 归属处理，隐藏期间的输出照常写入 xterm。
- `workspace-panel.js` 的 `load()`：只在 `setSession` 换会话时调用 `native.close()`；切页签与收起面板只调 `native.hide()`。
- Main 不变：
  - `selectWorkspaceSession` 已在换会话时 `nativePanels.close()`；
  - `finishTerminal` 只在 `terminal-close` 或换会话时触发。
- 尺寸：隐藏时 iframe 宽高为 0，FitAddon 不会给出有效尺寸，`resizeTerminal` 已拒绝 `cols < 2`；再显示时 `fit` 后按新尺寸回报。

配色与字体（T2）：
- `terminalPalette()` 改为取 `--code-bg`、`--code-ink`、`--code-muted`，选区色为 `#3a4252`，并给出 16 色 ANSI：

  ```
  black #1c1e23   red #ff7b72   green #7ee787   yellow #e3b341   blue #79c0ff   magenta #d2a8ff   cyan #76e3ea   white #c9ccd3
  brightBlack #8b949e   brightRed #ffa198   brightGreen #aff5b4   brightYellow #f2cc60
  brightBlue #a5d6ff   brightMagenta #e2c5ff   brightCyan #b3f0ff   brightWhite #f0f2f5
  ```

- `native-terminal.css` 加 JetBrains Mono 与 HarmonyOS Sans SC 的 `@font-face`（`./fonts/`），`body` 背景跟随主题消息。
- `native-terminal.js`：
  - `fontFamily: '"JetBrains Mono", "HarmonyOS Sans SC", Consolas, monospace'`；
  - 打开前 `await document.fonts.load('13px "JetBrains Mono"')`，避免先按回退字体测宽；
  - 新增 `fit` 消息。

工具条（T3）：
- 左侧：终端图标、工作区路径（`title` 为完整路径）、状态点与「运行中 / 已退出（N）」；
- 右侧图标按钮：
  - `#native-terminal-interrupt`：中断，`title` 为「中断当前命令（Ctrl+C）」；
  - `#native-terminal-close`：结束；
  - 退出后换成 `#native-terminal-start`：重新打开。
- 删除常驻提示，`#native-terminal-status` 只在出错时显示。
- 底部黑条：实现时先在 Windows 候选包上用 DevTools 定位来源（推测是 xterm 视口的原生滚动条，或 iframe 高度与 `fit` 的余量），按实际原因修掉，结论写进 `verification.md`。

## 浏览器（B1）

- 删除 `#native-browser-go`。工具条仍是 `form`，地址栏回车提交。
- 地址栏下加 `.native-browser-progress`：`state.loading` 时显示 2px 强调色进度线；减弱动效时为静止线。
- 空白页与错误：`native-browser-empty` 改为居中的说明块（图标、标题、一行说明）：
  - 无页面：「输入网址后按回车打开」；
  - `state.error` 且无页面：标题「无法打开这个地址」，说明为错误文字；
  - 已有页面时出错，仍在工具条下显示原位提示，网页视图不遮挡。

## 任务与子代理记录（R1）

`background-tasks.js` 的 `append(task)` 改为：

```
li.background-row[data-status]
  span.background-state-dot          // 运行中：转动圆环；待批准、待回答：琥珀点；失败、已拒绝：红点；其余：空
  button.background-open | strong     // 主文字：命令「命令 · 」+ input，子代理「<角色>子代理 · 」+ input，自动化「自动化 · 」+ 计划名（提示词放悬停提示），普通请求为 input
  span.background-side               // 待批准、待回答、失败、已取消写状态文字；进行中为悬停出现的停止或取消图标按钮
  small.background-meta              // 会话标题 · 工作区 · 时间
  p.background-result                // 结果或进度，一行省略（命令输出等宽）
```

- 分组：按现有 `actions` 集合分为「进行中」「已结束」，组标题带数量；空组不显示。
- 自动化运行的主文字用计划名：同一计划每次运行的提示词相同，计划名才是用户在自动化页认得的名字；次行不再重复计划名。
- 行为不变：点击行回到会话、子代理行在右栏打开记录、取消与停止的接口、`target` 定位与焦点恢复。
- 子代理记录显示时，`#panel-tasks` 为按下状态。记录页顶部的返回仍回到本会话全部子代理。
- 插话按钮改为与输入框一致的圆形图标发送按钮（`ui/subagents.css`）。

## 侧边追问（C1）

- 页头改为工具条：左边「基于主会话已完成的 N 轮对话」，右边 `#side-chat-more`（`icon-more`，`aria-haspopup="menu"`）。
- 新增 `#side-chat-menu`（`popover="auto"`、`role="menu"`），用现有 `menus.showMenu` 定位，两项为：
  - `#side-chat-new`：「重新开始」，`icon-reset`；
  - `#side-chat-close`：「关闭并删除」，`icon-trash`，危险色。
- 原两个按钮的 ID 改放在菜单项上，确认框与逻辑不变。
- 没有侧边追问时，`#side-chat-more` 隐藏。

## 兼容与迁移

- 偏好：`flower.workspace-panel.width` 与 `flower.workspace-panel.side` 沿用；新增的两个偏好缺失时取缺省值，不需要迁移。
- Windows 验收脚本中要同步的选择器：
  - `#panel-more-tools`、`[data-panel-mode]`、`#panel-current-tool` → 直接点 `#panel-terminal` 等页签；
  - `#git-commit-dialog`、`.git-commit-open`、`.git-operation` → 页顶提交框与 `.git-stage`；
  - `.git-state` 的文字由代码改为中文；
  - `#native-browser-go` → 回车；
  - `#native-terminal-start` 的文字与时机；
  - `#side-chat-new`、`#side-chat-close` 先点 `#side-chat-more`；
  - `.background-heading` 删除。

  涉及：`verify-native-panels`、`verify-workbench-git`、`verify-workspace-panel`、`verify-panel-layout`、`verify-subagents`、`verify-ux-tier1`、`verify-ux-tier2`、`verify-management`、`verify-attachments`、`verify-edit-command`、`verify-general-agent`、`verify-regenerate-shortcuts`、`verify-workbench-visual`、`verify-management-pages`、`verify-windows`（逐个 `grep` 核对）。
- 开发模式下，内嵌页从 `../../node_modules` 加载 Monaco，与终端的 xterm 相同，只在打包后的布局中成立。仓库内 `node_modules` 提升到根目录，源码直接启动时查看页会加载失败，回退为纯文本预览。浏览器夹具不覆盖内嵌页。

## 回滚

- 面板框架、文件树、终端、浏览器、任务、侧边追问只改渲染层，可按区域单独回退 DOM、脚本与 CSS。
- Monaco：
  - 删除依赖与 `ui/code-viewer.*`；
  - `renderPreview` 回到 `pre.panel-text`；
  - Main 的文本上限可单独保留。
- Git：`repo` 参数缺省为 `""`，渲染层回退后旧调用仍可用。`gitDifference` 的返回格式变化需与渲染层一同回退。
- 打开方式：删除 `open-with.mjs`、两个 IPC 与菜单项即可，不留数据。
