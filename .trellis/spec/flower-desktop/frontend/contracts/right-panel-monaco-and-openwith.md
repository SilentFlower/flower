# 右栏仓库参数、打开方式与 Monaco 查看

## Scenario: 右栏的仓库参数、打开方式与 Monaco 查看

### 1. Scope / Trigger

- 触发：改动 Git 的 IPC 或 `workspace-git.mjs` 的仓库选择；`open-with.mjs`，或 `list-editors` / `open-with` / `copy-workspace-path` / `show-path-menu` 处理器；`ui/code-viewer.*`，或 `workspace-panel.js` 的 `codeViewer` / `showCode` / `showDiff`；`native-panels.js` 的终端归属与收起。
- 主文档 CSP 不变。Monaco 需要 `unsafe-inline` 样式与 blob worker，只在独立内嵌页中放宽。

### 2. Signatures

```js
// preload.cjs；repo 为工作区内的相对目录，"" 表示工作区自身
gitRepositories(id)                          // → { repositories: [{ path, kind: "workspace"|"submodule"|"nested", name, branch, upstream, ahead, behind, changes, moved }], truncated }
gitChanges(id, repo = "")
gitDifference(id, path, group, repo = "")    // → { original, modified, path } | { preview } | { tooLarge: true } | { binary: true }
gitStage(id, path, action, repo = "")
gitCommit(id, message, repo = "")            // 确认框详情首行「仓库：<repo || 工作区名>」
listEditors()                                // → { editors: [{ id, name }], runnable: string[] }
openWith(id, path, target, line)             // target："editor:<ID>" | "default" | "reveal"；path 为 "." 时是工作区文件夹
copyWorkspacePath(id, path)
// open-with.mjs
detectEditors({ platform, env, exists, list }) // → [{ id, name, style: "goto"|"line", executable }]
editorLaunch(editor, target, { directory, line, platform }) // → { command, args }
runsOnOpen(path, directory = false)          // 文件查 runnable 扩展名；目录只查 .app .pkg .mpkg
launchEditor({ command, args }, { env, start }) // detached、shell:false、stdio:"ignore"，等到 spawn 后 unref
// workspace.mjs
panelTextLimit = 1024 * 1024
previewWorkspaceFile(workspace, path, signal, { textBytes = textLimit } = {})
workspaceDirectory(workspace, path)          // locate(…, true)：拒绝越界、链接与非目录
```

### 3. Contracts

- 仓库参数：
  - `repo` 必须是不超过 1024 字符的字符串，经 `workspaceDirectory` 求实际目录；
  - 子仓库要求 `rev-parse --show-prefix` 为空，且 `--show-toplevel` 与所选目录的 dev/ino 相同，防止借父仓库的子目录操作父仓库；
  - 工作区自身仍按原规则：Git 找到的工作树须与已授权的工作区一致。
- 仓库清单 `gitRepositories`：
  - 工作区在仓库中时，列工作区仓库，再列 `ls-files --stage` 中模式为 `160000`、且目录下有 `.git` 的子模块；
  - porcelain v2 子模块状态的 C 位为 `moved`；
  - 未登记的独立仓库是 `status --untracked-files=all` 里以 `/` 结尾的 `??` 目录；
  - 工作区不在仓库中时向下逐层查找：最多 3 层、2000 个目录，跳过隐藏目录、`node_modules` 与链接，遇到仓库不再深入；
  - 最多 20 个，超出置 `truncated`；读不了的仓库不列出。
- 差异：返回改动前后全文，由 Monaco 差异编辑器对照。仓库对象按哈希读，先用 `cat-file -s` 判断大小；工作区一侧用 `readWorkspaceBounded` 有界读取。任一侧超过 1 MiB 为 `tooLarge`，含 NUL 为 `binary`。未跟踪文件按 `panelTextLimit` 预览，非文本返回 `{ preview }`。
- 打开方式：
  - `editor:` 每次重新 `detectEditors`，只接受检测结果中的 ID，渲染层不能指定程序路径；
  - 启动环境去掉 `ELECTRON_*`、`NODE_OPTIONS`、`NODE_PATH`、`FLOWER_*`（否则 `ELECTRON_RUN_AS_NODE` 会让 VS Code 以 Node 方式运行）；
  - 带行号打开：VS Code 系用 `--goto 路径:行`，JetBrains 系用 `--line 行 路径`；目录与 macOS 的 `open -a` 不带行号；
  - `line` 只接受 1–10⁷ 的整数。
- 默认程序：
  - `default` 对 `runsOnOpen(actual, directory)` 拒绝；
  - `runnable` 含常见脚本与安装包、Python 安装程序关联到 `py.exe` 的 `.py .pyw .pyz .pyzw`，以及 Windows 附件管理器列为高危的类型；
  - `list-editors` 把同一份名单交给渲染层，用来停用主按钮与菜单项。实际拦截在 Main；
  - `show-path-menu` 对文件的「用默认程序打开」设 `enabled: !runsOnOpen(actual)`，目录不列这一项。
- 右栏文本预览：`preview-workspace-file` 按 `panelTextLimit`（1 MiB）读取，附件预览仍为 64 KiB。超出时显示「仅预览文件开头的 1 MiB。」，并给出「用编辑器打开」。文本与 Markdown 按 `text-codec.mjs` 的 `decodeText` 解码（BOM、UTF-16LE、非 UTF-8 时 GB18030，旧编码另带 `legacy: true`），截断时先去掉不完整的 UTF-8 尾字。编辑、新建、改名、删除与全文搜索见「右栏文件编辑、新建改名删除与全文搜索」。
- Monaco 内嵌页：
  - `ui/code-viewer.html` 以 `sandbox="allow-scripts allow-same-origin"` 加载，与终端内嵌页相同：`file://` 页面须保留来源才能读同一 ASAR 内的脚本；
  - `load` 后主文档用 `postMessage({ type: "flower-code-viewer", colors }, "*", [port2])` 交出私有端口，内嵌页只接受来自 `window.parent`、且恰好带一个端口的首条消息；
  - 端口消息：主文档发 `theme` / `code` / `diff` / `wrap` / `layout` / `clear` 与编辑用的 `edit` / `request-save` / `saved`，内嵌页回 `ready` / `line` / `error` 与 `dirty` / `save`；
  - 8 秒内未 `ready`，或收到 `error`，查看器记为不可用：源码改为纯文本，差异只给说明；
  - 主题跟随 `data-scheme` 等根属性变化，底色为 `--code-bg`；
  - zh-cn 语言包必须在 `loader.js` 之前用 `<script>` 加载。
- 终端归属：
  - 终端只属于 `terminalOwner` 这一个会话。切页签、收起右栏时 `hide()` 只隐藏，进程与画面保留，隐藏期间的输出照常写入；
  - 换会话时 `workspace-panel.js` 调用 `native.close()` 结束终端；`show()` 遇到不属于当前会话的终端也会结束它，作为兜底。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `repo` 非字符串、超长、越界或是链接 | 「无效的仓库位置。」或「工作区路径无效」 |
| `repo` 是父仓库里的普通子目录 | 「这个目录不是独立的 Git 仓库。」 |
| `editor:` 后的 ID 不在本机检测结果中 | 「没有找到这个编辑器。」 |
| 编辑器启动失败（`spawn` 的 `error`） | 「无法启动 <名称>。」 |
| 用 `default` 打开 `runnable` 中的文件 | 「这类文件会直接运行，请用编辑器打开。」 |
| 用 `default` 打开 `.app` / `.pkg` / `.mpkg` 目录 | 「这个文件夹是应用或安装包，打开会直接运行。」 |
| `shell.openPath` 返回非空串 | 「系统无法打开这个文件。」 |
| 剪贴板写入失败 | 「无法将路径复制到剪贴板。」 |
| Monaco 8 秒未就绪 | 源码改为纯文本，状态栏提示「源码查看器未能加载，以纯文本显示。」 |

### 5. Scenarios and Examples

- Normal：预览 `report.js` 第 42 行时点主按钮「VS Code」，Main 以 `Code.exe --goto <路径>:42` 启动，环境中没有 `ELECTRON_*`。
- Base：本机没有检测到编辑器，主按钮为「默认程序」。预览 `build.py` 时主按钮停用，提示在箭头菜单里选编辑器。
- Base：工作区不是仓库、下面有 `甲`、`分组/乙` 两个仓库，Git 页自动选「甲」，仓库菜单按浅层优先列出这两个。
- Incorrect use：`runsOnOpen` 只在 `!directory` 时检查。macOS 的 `.app` 是目录，`shell.openPath` 会直接启动它。
- Correct handling：把 `directory` 传给 `runsOnOpen`，目录只按应用与安装包的扩展名判断，名为 `three.js` 的项目文件夹照常打开。
- Incorrect use：在主文档 CSP 中加 `unsafe-inline` 与 `worker-src blob:`，直接加载 Monaco。
- Correct handling：放进 `code-viewer.html`，它的 CSP 只多出这两项，内容经私有端口传入。

### 6. Tests Required

- `testing/open-with.test.mjs`：
  - Windows 固定位置与 JetBrains 版本目录（较新优先），macOS 应用目录与 `open -a`；
  - `--goto` / `--line`，目录与非整数行不带行号；
  - `runsOnOpen` 覆盖 `.bat .ps1 .js .lnk .msi .py .pyw .pyz .msc .inf .appref-ms`，`.pyc` `.md` 不拦；目录拦 `.app .pkg .mpkg`，不拦 `three.js`；
  - 启动环境过滤、`shell: false`、`detached`、`unref`，以及 `error` 被拒。
- `testing/workspace-git-repos.test.mjs`：
  - 子模块（含 `moved`）与独立仓库清单；
  - 子仓库内暂存、差异、提交只改该仓库；
  - `repo` 越界、链接、非仓库根、非字符串被拒；
  - 非仓库工作区有界查找；领先落后；差异超过 1 MiB 与二进制。
- `testing/workspace-panel.test.mjs`：真实 preload 下 `openWith` 拒绝非当前会话、越界路径、未知编辑器，以及 `启动.ps1`、`build.py`、`计算器.app` 目录的默认程序；`copyWorkspacePath(".")` 复制工作区路径。
- Windows `verify-right-panel-windows.mjs`：
  - 页签、文件树与逐级浏览的重启保持；
  - Monaco 的语言、中文查找、换行，以及浅色 `rgb(28, 30, 35)` / 深色 `rgb(14, 15, 17)` 底色；
  - 打开方式的编辑器启动参数与菜单；
  - Git 的仓库切换与提交范围；
  - 终端在切页签、收起右栏后保留，换会话后结束；
  - 浏览器进度线；全程主文档没有 CSP 拦截。

---
