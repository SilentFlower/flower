# 右栏文件编辑、目录操作与全文搜索

## Scenario: 右栏文件编辑、新建改名删除与全文搜索

### 1. Scope / Trigger

- 触发：改动 `workspace-files.mjs`、`text-codec.mjs`，Main 的 `read-editable-file` / `save-workspace-file` / `create-workspace-entry` / `rename-workspace-entry` / `trash-workspace-entry` / `search-workspace` / `unsaved-edit` 处理器、`show-path-menu` 的 `edit` 参数或关窗确认；`ui/workspace-panel.js` 的编辑状态、`release` / `leave`、原位输入行；`ui/file-search.js`；`ui/code-viewer.js` 的编辑消息；`renderer.js` 的 `chooseAction` 与 `goToConversation` 串联。
- 都是用户本人的操作：不经 `evaluatePermission`，不进本轮改动账本，不通知模型；只认当前会话（`readSelectedWorkspace`），路径一律为工作区相对路径。

### 2. Signatures

```js
// preload.cjs → main.mjs
readEditableFile(id, path)                 // → { text, hash, bom } | { readOnly: "large" | "binary" | "legacy" }
saveWorkspaceFile(id, path, { text, hash, bom, force? }) // → { hash } | { conflict: "changed" | "missing" }
createWorkspaceEntry(id, directory, name, kind /* "file" | "directory" */) // → { path }
renameWorkspaceEntry(id, path, name)       // → { path }，只改名不移动
trashWorkspaceEntry(id, path)              // → void，经 shell.trashItem
searchWorkspace(id, { query, regex?, caseSensitive?, glob? })
  // → { names: string[], files: [{ path, matches: [{ line, text, ranges: [[起, 止)] }] }], matches, truncated, timedOut }
setUnsavedEdit(name)                       // "" 清除；只用于关窗确认
showPathMenu(id, path, preview, edit)      // edit 为 true 时返回 "new-file" | "new-folder" | "rename" | "delete" | "preview" | ""
// workspace-files.mjs
editLimit = panelTextLimit                 // 1 MiB
entryName(name)                            // 去首尾空白后校验
readEditable / saveEditable / createEntry / renameEntry / trashEntry(workspace, path, trash) / searchWorkspace(workspace, input, { home, signal, names, searchTime? })
// code-viewer 端口（编辑）：主文档 → code { editable, dirty } / edit { on } / request-save / saved { version }；内嵌页 → dirty { dirty } / save { text, version }
// workspace-panel.js 对外：dirty() → boolean（同步）、release() → Promise<boolean>
// renderer.js：chooseAction(title, detail, { apply, alternate }) → "apply" | "alternate" | "cancel"
```

### 3. Contracts

- 文件树（`listWorkspaceEntries`）与模型的 `list_workspace` 列出同样的条目：点开头的照常列出，只藏 `hiddenEntries` 里的五个名字（与 VS Code 默认隐藏的相同）和链接。认不出扩展名的点开头文件按内容判断能不能预览（`unknownText`），不维护名字清单。
- 编辑：
  - 只编辑 1 MiB 以内、`decodeText` 不为 `legacy` 的文本；保存按原 `bom` 用 `encodeText` 写回，已有文件经 `replaceContent`（同目录临时文件后原子替换，保留权限位）。换行符由 Monaco 模型保持：全文统一的 LF / CRLF 原样，混用的按多数统一。
  - 保存前重读并比较 SHA-256：不同为 `changed`，已不存在为 `missing`，都不写入；`force: true` 覆盖或用 `wx` 重建。上级目录已不存在时报「文件所在的文件夹已不存在。」。
  - 渲染层只在预览种类为 `text`、`markdown`、`table` 时显示「编辑」（预览时为铅笔图标，编辑中为「完成」）；`legacy` 或截断的文本停用并在 `title` 写明原因。编辑中隐藏「加入对话」与「打开方式」。
  - 离开确认：面板内的返回、换页签、收起右栏、刷新、外部打开预览、侧边追问、子代理记录都经 `leave(step)`；`goToConversation` 与前进后退在 `workspacePanel.dirty()` 为真时先 `await workspacePanel.release()`，为假时不等待（保持同步切换）。未经确认的切换（`setSession` 换了会话）把未保存内容存为唯一的草稿，回到该会话的文件页时以 `dirty: true` 恢复。
  - 关窗：非托盘隐藏的关闭中，`pendingWork()` 或 `unsavedEdit` 任一存在即确认；只有未保存修改时为「「<文件名>」有未保存的修改」/「关闭后修改会丢失。」，按钮仍为「仍然关闭」「取消」。
- 名称：`entryName` 在所有平台套用 Windows 规则（`/` `\`、`.` `..`、`:*?"<>|`、控制字符、末尾的点或空格、保留设备名、255 字符），与 `workspace.mjs` 的 `relativeParts` 一致；已有文件的名称按原样校验，不去空白。
- 改名：目标已存在时，只有 `lstat` 的 dev 与 ino 都与原条目相同（不区分大小写的文件系统上只改大小写）才放行；WSL UNC 路径 dev 为 0、ino 仍各不相同，判断成立。
- 删除：默认走 `shell.trashItem`。Windows 的回收站不收 `\\` 开头的位置（WSL、网络共享），`workspaceEntryRecyclable` 为假时直接问「永久删除」；其他位置移不成时 `trashEntry` 返回 `false`，渲染层再问一次。用户确认「无法恢复」后才传 `permanent`，Main 不自行永久删除。
- 永久删除：WSL 里用 `wsl.exe --exec rm -rf --`，从 Windows 一侧用 `fs.rm` 会卡在断掉的软链接上只删一半。删完文件还在就用提示条（`toast`）报错：状态行在文件树末尾，不容易看到。
- 新建、改名、删除成功或失败后都清除该工作区的 `fileLists`（@ 补全与搜索文件名共用的 30 秒缓存）。
- 右键菜单：`edit === true` 时在「复制路径」之后加分隔线与「新建文件」「新建文件夹」（文件行由渲染层换成所在目录），非 `.` 另有「重命名」「删除」；`edit` 缺省时与改动前相同，会话区路径链接的菜单不带这些项。
- 搜索：
  - 内容匹配共用 `searchScope` + `matchFiles`（规则见「工作区编辑与命令工具」）；最多 500 处，片段截到 300 字，命中范围随之截断；非正则按字面转义。
  - 文件名匹配：非正则且关键字不超过 200 字时，用 `rankPaths` 对 `cachedFiles` 取前 20 个（不限附件格式）。取清单（WSL 工作区要经 `wsl.exe` 调用 Git）与正文搜索同时进行，正文搜索先失败时吞掉清单的拒绝。
  - 正文：非正则时把关键字作为 `literal` 交给 `matchFiles`，WSL 工作区的助手据此先筛掉必然不含它的文件，见「WSL 助手」。
  - Main 新搜索先中止上一个，与会话切换信号合并；渲染层忽略「操作已取消」。开始搜索时清空结果区，进度、结果与错误都紧接在搜索栏下。
  - 搜索栏有两个文本输入且没有提交按钮，浏览器不做隐式提交：回车在两个输入框的 `keydown` 上处理。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 非当前会话 | 「只能读取当前会话的工作区。」 |
| 路径越界、绝对路径、经符号链接 | 「工作区路径无效」/「只接受工作区内的相对路径」/「拒绝写入符号链接指向的位置。」 |
| `bom` 不是 `""`、`utf8`、`utf16le`，或 `text`、`hash` 不是字符串 | 「保存内容无效。」 |
| 保存内容超过 1 MiB | 「文件超过 1 MiB，不能在这里保存。」 |
| 新建或改名重名 | 「已有同名的文件或文件夹。」 |
| 名称非法 | 输入行下方原位说明，保留输入 |
| 删除或改名 `.` | 「不能删除工作区本身。」/「不能重命名工作区本身。」 |
| 正则无效 | 「正则表达式无效：…」，搜索框 `aria-invalid="true"` |
| 搜索超时或超过 500 处 | `timedOut` / `truncated`，结果后说明不完整 |

### 5. Scenarios and Examples

- Normal：打开 `<workspace>/src/app.js` → 铅笔「编辑」→ 键入 → 圆点出现 → Ctrl+S（内嵌页 `addCommand`）→ `save { text, version }` → `saveWorkspaceFile` → `saved { version }`，圆点消失。
- Base：编辑期间模型 `edit_file` 改了同一文件，保存得到 `changed`，三选框「覆盖 / 重新载入 / 取消」；文件被删除时为 `missing`，没有「重新载入」。
- Incorrect use：`goToConversation` 一律 `await workspacePanel.release()`。没有编辑时也多等一个微任务，调用者紧接着的焦点移动和打开右栏顺序被打乱。
- Correct handling：先同步判断 `workspacePanel.dirty()`，为真才等待确认。
- Incorrect use：搜索栏 `<form>` 放两个输入框却只监听 `submit`。按回车什么也不发生（`fp-candidate-1` 实测）。
- Correct handling：回车在输入框的 `keydown` 上处理（`!event.isComposing`），`submit` 只 `preventDefault`。
- Incorrect use：`setSession` 用 `draft?.session === next?.id` 判断恢复草稿。没有草稿也没有选中会话时两边都是 `undefined`，接着读 `draft.path` 抛错。
- Correct handling：先判断 `draft` 存在。

### 6. Tests Required

- `testing/workspace-files.test.mjs`：BOM + CRLF 与 UTF-16LE 往返的字节、GBK / 二进制 / 超过 1 MiB 只读、`changed` / `missing` 与 `force`、链接与越界、名称矩阵、重名与大小写改名、移不到回收站时返回 `false` 且原文件仍在、永久删除不碰软链接指向的内容、搜索（字面与正则、大小写、glob、`.gitignore`、`node_modules`、二进制、同行多段范围、500 上限、300 字截断后的范围、文件名匹配、超时与取消）、预览的 GB18030 / UTF-16LE / 截断 UTF-8。
- `testing/file-panel-host.test.mjs`（真实 Main、preload、worker，harness 记录 `Menu.buildFromTemplate` 与 `shell.trashItem`）：只读档下面板操作可用；新建改名删除后 @ 补全立即变化；模型 `edit_file` 后保存为 `changed`，本轮改动只有模型改的文件；目录、文件、`.` 的菜单项与选择；非当前会话与越界被拒；关窗确认文案与清除后不再询问。
- Windows `verify-file-panel-windows.mjs`：编码与换行字节、离开确认（返回、Git 页、收起右栏、侧栏换会话、退出应用）、冲突三种选择、GBK 与大文件只读、工具条与右键新建（含文件行）、F2 与 Delete、系统回收站核对、搜索（长文件树下无效正则的说明在视野内）、只读档、660 深色、WSL 没有回收站时的永久删除（取消不删、带断链的文件夹删干净、链接指向的内容保留）。右键菜单项变化时同步 `verify-right-panel-windows.mjs` 的文件行菜单断言。
