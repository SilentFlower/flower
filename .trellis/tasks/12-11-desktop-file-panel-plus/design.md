# 设计：文件面板增强

## 边界

- 读写都在 Main 完成，渲染层只传当前会话 ID、工作区相对路径与名称。沿用 `readSelectedWorkspace`：只认当前选中会话，路径经 `locate` / `workspaceEntryPath` / `workspaceDirectory` 校验，拒绝越界与符号链接。写操作另先调用 `requireWritableWorkbench()`。
- 面板操作是用户本人的操作，不经 `evaluatePermission`，不进 `turn-changes` 账本，不发给 worker 或模型（D2 A6）。
- 不改主文档 CSP；编辑仍在 `ui/code-viewer.html` 内嵌页的 Monaco 里，经已有私有端口通信。

## 模块

### `text-codec.mjs`（新）

从 `file-tools.mjs` 移出，供模型工具、右栏预览与右栏编辑共用同一套编码规则：

```js
export function decodeText(bytes) // → { text, bom: "" | "utf8" | "utf16le", legacy? } | undefined（含 NUL 视为二进制）
export function encodeText(text, bom) // → Buffer
```

- `file-tools.mjs` 改为导入，行为不变。
- `previewWorkspaceFile` 的 `text` / `markdown` 改用 `decodeText`：UTF-8（含 BOM）、UTF-16LE 与 GB18030 都能正确显示；截断时 UTF-8 仍用 `StringDecoder` 丢掉不完整的尾字。二进制（`decodeText` 为空）按现状显示为空文本前的说明，不改种类判断。

### `file-tools.mjs`

- 导出 `replaceContent`（已有）、`writableTarget`、`readChecked`，供右栏保存复用同样的链接与身份核对。
- 搜索核心抽成导出函数，`search_files` 只负责格式化文本：

```js
export async function searchScope(workspace, found) // found 为已存在的起点 { actual, info } → { found, rules, prefix, fold }；不做权限裁决
export async function* matchFiles({ scope, pattern, flags, glob, home, budget, signal, ranges })
// 逐个产出 { path, relative, lines, hits: [行号], ranges?: [[[start, end], …]] }（ranges 与 hits 一一对应）；超时抛 { timedOut: true }
```

- 匹配线程在 `ranges: true` 时另返回每行最多 20 段命中范围（`g` 标志循环 `exec`，空匹配前进一格）；模型工具不要范围，输出逐字不变（实施时用改动前的 `file-tools.mjs` 副本对 8 种搜索逐字对照）。
- `readChecked`、`writableTarget` 改为导出。
- `workspace.mjs` 另导出 `rankPaths(files, query, limit)`：`rankWorkspaceFiles` 先筛可加入对话的文件再调用它，右栏搜索的文件名匹配直接用它（不限附件格式）。预览结果对旧编码另带 `legacy: true`。

### `workspace-files.mjs`（新，Main 侧）

```js
export const editLimit = panelTextLimit // 1 MiB
export async function readEditable(workspace, path, signal)
// → { text, hash, eol: "lf" | "crlf", bom } | { readOnly: "legacy" | "binary" | "large" }
export async function saveEditable(workspace, path, { text, hash, bom, force }, signal)
// → { hash } | { conflict: "changed" | "missing" }
export function entryName(name) // 去首尾空白后校验，返回名称或抛出说明
export async function createEntry(workspace, directory, name, kind /* "file" | "directory" */) // → { path }
export async function renameEntry(workspace, path, name) // → { path }
export async function trashEntry(workspace, path, trash /* shell.trashItem */) // → void
export async function searchWorkspace(workspace, input, { home, signal, names }) // 见下
```

- `readEditable`：`writableTarget` 确认是普通文件且不经链接，`readChecked` 按 1 MiB 上限整份读取；`hash` 为 SHA-256。超过上限为 `large`，`decodeText` 为空为 `binary`，`legacy` 为 `legacy`（GBK 等）。
- `saveEditable`：
  - 重新 `writableTarget` + `readChecked`。文件已不存在且未 `force` → `{ conflict: "missing" }`；摘要与 `hash` 不同且未 `force` → `{ conflict: "changed" }`。
  - 写入 `encodeText(text, bom)`；已有文件用 `replaceContent`（同目录临时文件后原子替换，保留权限位），`force` 重建已删除的文件用 `writeFile(…, { flag: "wx" })`，上级目录不存在时报「文件所在的文件夹已不存在。」。
  - 文本大于 1 MiB（UTF-8 字节）拒绝：「文件超过 1 MiB，不能在这里保存。」
  - 换行符由 Monaco 模型保持（见下），Main 不改写。
- `entryName`：去掉首尾空白；拒绝空名、含 `/` `\` 或控制字符、`.` `..`、超过 255 字符、`:*?"<>|`、末尾的点或空格与保留设备名。所有平台都套用这些规则：`workspace.mjs` 的 `relativeParts` 在所有平台上都拒绝这类路径段，否则在 Linux、macOS 上建出的名称之后无法预览或打开。已有文件的名称按原样校验，不去空白。
- `createEntry`：`workspaceDirectory(directory)` 校验上级目录；文件以 `writeFile(…, "", { flag: "wx" })` 创建，文件夹以 `mkdir`（非递归）；`EEXIST` →「已有同名的文件或文件夹。」。返回工作区相对路径。
- `renameEntry`：`workspaceEntryPath` 校验原路径（不允许 `.`）；新路径在同一上级目录。目标已存在且不是同一文件（`samePath` 不同、或 dev/ino 不同）→「已有同名的文件或文件夹。」；仅大小写不同的改名直接 `rename`。
- `trashEntry`：校验后调用注入的 `shell.trashItem(actual)`；失败 →「无法移到回收站，请在系统的文件管理器中删除。」（系统原因为英文，不透出），不回退为永久删除。Windows 验收中 WSL 工作区即为这种情况。
- `searchWorkspace(workspace, { query, regex, caseSensitive, glob })`：
  - `query` 1–1000 字符；非正则时按字面转义；正则无效 →「正则表达式无效：…」。`glob` 0–200 字符。
  - 内容：`searchScope(workspace, root)` + `matchFiles`，最多 500 处命中，片段每行截到 300 字符（命中范围随之截断）；`truncated`、`timedOut` 原样返回。
  - 文件名：`names()` 取 @ 补全同一份缓存清单，`rankWorkspaceFiles(files, query, 20)`；正则模式下不列文件名。
  - 返回 `{ names: [path], files: [{ path, matches: [{ line, text, ranges }] }], matches, truncated, timedOut }`。

### Main（`main.mjs`）与 preload

| preload | IPC | 处理 |
| --- | --- | --- |
| `readEditableFile(id, path)` | `read-editable-file` | `readSelectedWorkspace` + `readEditable` |
| `saveWorkspaceFile(id, path, input)` | `save-workspace-file` | `requireWritableWorkbench` + `readSelectedWorkspace` + `saveEditable`；`input = { text, hash, bom, force }` |
| `createWorkspaceEntry(id, directory, name, kind)` | `create-workspace-entry` | 同上 + `createEntry`，成功后删除该工作区的 `fileLists` 缓存 |
| `renameWorkspaceEntry(id, path, name)` | `rename-workspace-entry` | 同上 + `renameEntry`，清缓存 |
| `trashWorkspaceEntry(id, path)` | `trash-workspace-entry` | 同上 + `trashEntry(…, shell.trashItem)`，清缓存 |
| `searchWorkspace(id, input)` | `search-workspace` | 新搜索先中止上一个；`readSelectedWorkspace` 的切换信号与本次控制器合并；文件名来自与 @ 补全共用的 `cachedFiles` |
| `setUnsavedEdit(name)` | `unsaved-edit` | 记录正在编辑且未保存的文件名（空串清除），只用于关闭确认 |
| `showPathMenu(id, path, preview, edit)` | `show-path-menu` | `edit === true` 时追加「新建文件」「新建文件夹」（目录、文件与 `.` 都有；文件行由渲染层换成其所在目录）、「重命名」「删除」（非 `.`），选择以字符串交回渲染层，与「预览」相同 |

- 关闭确认（`window.on("close")`）：非托盘隐藏的关闭中，`pendingWork()` 或 `unsavedEdit` 任一存在即确认。只有未保存的修改时标题为「「<文件名>」有未保存的修改」，两者都有时在说明里追加一行；按钮仍为「仍然关闭」「取消」。

### 内嵌页 `ui/code-viewer.js`

- `code` 消息新增 `editable`（布尔）。可编辑时 `readOnly: false`、`domReadOnly: false`，记下 `saved = model.getAlternativeVersionId()`；只读时恢复原选项。诊断仍关闭。
- 端口消息：
  - 主文档 → 内嵌页：`code { editable }`、`request-save`、`saved { version }`、`edit { on }`（进入或退出编辑，不换模型）。
  - 内嵌页 → 主文档：`dirty { dirty }`（版本与 `saved` 比较，变化时才发）、`save { text, version }`（Ctrl+S 或收到 `request-save`）。
- Ctrl+S 用 `addCommand(KeyMod.CtrlCmd | KeyCode.KeyS)`，只在可编辑时生效。
- 换行符：`createModel` 按全文多数确定 EOL，`getValue()` 按模型 EOL 输出；统一 LF 或 CRLF 的文件原样保持，混用的按多数统一（PRD A5）。

### 渲染层

- `ui/workspace-panel.js`：
  - 编辑状态 `editing = { session, path, hash, bom, dirty, draft? }`。预览可编辑种类（源码、`.txt`、Markdown、CSV/TSV）时显示「编辑」按钮（新 `#panel-edit`）；点了以后经 `readEditableFile` 取全文：返回 `readOnly` 时停用按钮并在状态行说明（「这个文件不是 UTF-8 编码，只能预览。」「文件超过 1 MiB，不能在这里编辑。」）。Markdown、CSV、`.txt` 进入编辑时改用 Monaco 显示源文本。
  - 编辑中工具栏显示「保存」（新 `#panel-save`，未改动时停用），标题区文件名前加圆点（`data-dirty`）。保存成功后发 `saved`，Markdown/CSV 退出编辑时重新预览。
  - 「编辑」在预览时只是铅笔图标（`aria-label="编辑"`），编辑中为文字「完成」；编辑中隐藏「加入对话」与「打开方式」（它们作用于磁盘上的内容），否则 1282 宽窗口下路径被挤成「工… › s… › a…」。
  - 冲突：`saveWorkspaceFile` 返回 `conflict` 时用三选确认框：「文件已在别处修改」/「文件已被删除」，按钮「覆盖」「重新载入」「取消」（删除时「重新载入」改为不显示）。「覆盖」以 `force: true` 重发。
  - `release()` → `Promise<boolean>`（是否可以离开）：有未保存修改时用三选确认框「保存 / 不保存 / 取消」，保存失败或冲突未解决时留下；没有未保存修改时直接结束编辑。面板内的返回、换页签、收起右栏、刷新、从回复路径或附件打开预览等经内部的 `leave(step)` 先过它；`release` 与同步判断的 `dirty()` 对外导出给 `renderer.js`。
  - `setSession` 换会话时若仍有未保存修改（未经 `release` 的切换），把 `{ session, path, text, hash, bom }` 存为唯一的草稿；之后再次选中该会话并显示文件页时，打开该文件并以草稿内容进入编辑、标为未保存，状态行说明「已恢复未保存的修改。」。
  - 新建与改名：在树（或逐级列表）里插入原位输入行，Enter 调 Main，Esc 或失焦取消；错误显示在输入行下方并保持输入。工具栏新 `#panel-new`（菜单：新建文件、新建文件夹）；F2、Delete 在树形与逐级浏览的文件行上生效。
  - 删除：`confirmAction("删除「<名称>」？", 文件夹时「文件夹及其中的内容将移到回收站。」否则「文件将移到回收站。」, "删除", true)`。移到回收站失败用工作台的提示条（renderer 传入的 `toast`）说明：状态行在文件树末尾，列表长时看不到。
  - 全文搜索开始时清空结果区，进度、结果与错误说明都紧接在搜索栏下。
  - 右键菜单调 `showPathMenu(id, path, false, true)`，按返回的选择执行新建、改名或删除。
  - 自己的新建、改名、删除后重读文件树（保留展开与滚动）；改名或删除涉及正在预览、编辑的文件时更新 `folders`/`file` 或回到文件树。
- `ui/file-search.js`（新，`createFileSearch(host, { form, content, status, session, open, leave })`）：目录列表处的搜索栏（输入框、「区分大小写」「正则」切换、文件筛选输入），Enter 搜索，Esc 或清空回到文件树。表单有两个输入框且没有提交按钮，浏览器不做隐式提交，Enter 在两个输入框的 `keydown` 上处理（Windows 首轮验收发现）。结果区：文件名匹配一组，内容匹配按文件分组，片段中的命中用 `<mark>` 包裹（按 Main 给出的范围切分，文本一律 `textContent`）。点结果经面板传入的 `open(path, line)` 回调：面板设定要预览的文件与 `pendingLine` 后重读，预览时把行号交给 Monaco（`code` 消息已有 `line`；Markdown 与纯文本此时也以源码显示）。显示「共 N 处匹配，位于 M 个文件」，截断与超时时追加说明。
- `renderer.js`：
  - `goToConversation` 与前进、后退先过 `workspacePanel.release`（与 `management.release` 串联，先面板后管理页）。
  - 编辑状态变化时调用 `ui.setUnsavedEdit(name)`。
  - 确认框增加可选的第三个按钮（`#confirm-alternate`），新函数 `chooseAction(title, detail, { apply, alternate })` 返回 `"apply" | "alternate" | "cancel"`；`confirmAction` 行为不变。
- 样式：`workspace-panel.css` 增加输入行、搜索栏、结果、圆点样式，全部用墨刻 token；新滚动容器按规范处理（结果列表放在已有 `#workspace-panel-view` 中，不新增滚动容器）。

## 数据流

1. 编辑：预览 → 「编辑」→ `readEditableFile` → `code { editable: true }` → 输入 → `dirty` → Ctrl+S → `save { text }` → `saveWorkspaceFile({ text, hash, bom })` → `{ hash }` → `saved { version }`。
2. 冲突：`saveWorkspaceFile` → `{ conflict }` → 三选框 →「覆盖」重发 `force` /「重新载入」重读并以只读替换模型后重新进入编辑 /「取消」。
3. 搜索：输入 → `searchWorkspace` → Main 中止旧搜索 → `searchScope` + `matchFiles`（独立线程匹配）+ `rankWorkspaceFiles` → 渲染。

## 兼容与回退

- 不改存储格式；未保存的草稿只在内存中。
- `file-tools.mjs` 的搜索重构必须保持 `search_files` / `find_files` 输出逐字不变（既有 `file-tools` 测试覆盖）。
- 右键菜单在 `edit` 缺省时与现状相同；会话区路径链接的菜单不加编辑项。
- 回退：去掉新的 IPC 与按钮即可，预览解码的修正可单独保留。

## 风险

- WSL 工作区（`\\wsl.localhost\…`）上 `shell.trashItem` 可能失败：按设计说明原因、不永久删除；Windows 验收在 WSL 工作区补测一次。
- 用户改名或删除了模型本轮写过的文件后，「撤销本轮改动」按现有规则报告无法撤销的文件；不在本任务处理。
- 搜索在 Main 进程执行遍历：每批 16 个文件并发读取、匹配在独立线程，有 15 秒上限；新搜索与换会话会中止旧搜索，避免堆积。
