# 工作区编辑与命令工具

## Scenario: 工作区编辑与命令工具

### 1. Scope / Trigger

- 触发：改动 `file-tools.mjs`、`shell-runner.mjs`、`turn-changes.mjs` 的文件记录，worker 的 `commandTools` / `ledgerRequest` / `stepWithNote`，Host 的 `shell` / `shell-job` 帧，Main 的 `runShell` / `shellJob` / `closeDetail` / `stop-shell-job`，审批卡的读取与文件写入分支，`ui/turn-changes.js` 的逐个撤销，`ui/background-tasks.js` 的命令行、`ui/job-bar.js`、Main 的 `followJobs`，或步骤的 `note` / `output`。
- 跨越 worker、Host、Main 与渲染层，涉及工作区外读写、子进程生命周期和撤销账本。

### 2. Signatures

```js
// worker：file-tools.mjs
fileTools({ workspace, home, approve, resolveInput, track, searchTime? })
  // → read_text_file(path, offset?, limit?) / view_document（有 view 时，见 document-view.md）/ search_files(pattern, path?, glob?, ignoreCase?, context?, limit?)
  //   / find_files(pattern, path?, limit?) / edit_file(path, edits[{ oldText, newText }]) / write_file(path, content)
toolPath(root, input) / displayPath(workspace, path) / globRegex(glob, fold?) / replaceContent(target, bytes, mode)
readChecked(actual, info, limit, signal?) / writableTarget(target) // 右栏保存复用的读取核对与写入目标核对
searchScope(workspace, found) // found = { actual, info } → { found, rules, prefix, fold }；不做权限裁决
matchFiles({ scope, pattern, flags, glob?, home, budget, signal?, ranges? }) // 异步生成器 → { path, relative, lines, hits, ranges? }
// text-codec.mjs（模型工具、右栏预览与右栏编辑共用）
decodeText(bytes) // → { text, bom: "" | "utf8" | "utf16le", legacy? } | undefined（含 NUL 为二进制）
encodeText(text, bom) // → Buffer
// worker：commandTools(session, workspace, link, readOnly) → run_command(command, description, timeout?, background?) + command_job(action, id?, offset?, timeout?)
// worker → Host → Main（回帧 shell-result / shell-job-result，取消用 cancel-host-call）
{ kind: "approval", category: "read", path }                                     // 工作区外读取
{ kind: "approval", category: "write", operation: "edit"|"create"|"overwrite", path, added, removed, preview } // path 为实际绝对路径
{ kind: "shell", id, session, workspaceId, requestId, runId, toolCallId, command, timeout, background, subagent? } // → { text, isError }
{ kind: "shell-job", id, session, workspaceId, requestId, runId, action: "list"|"read"|"wait"|"stop", job?, offset?, timeout?, subagent? } // → string
// Main → 渲染层
{ kind: "tool-output", sessionId, toolCallId, tail /* 最后 6 行，≤600 字 */ }；{ kind: "job-output", session, id, tail }
// Main：createShellRunner({ directory, onChange, onTail?, urgent?, environment? })
//   → run(spec, signal) / control(session, { action, id, offset, timeout, runId? }, signal) / rows(session?) / running() / stop(session, id)
//   / yield(runId) / hasNews(session) / news(session) / tell(ids) / recall(ids) / dismiss(session) / stopSession(session) / closeAll()
// state().jobs：当前会话运行中的后台命令；提交帧：jobResults（结果摘要）、follow: true（自动接着做的一轮）
// 账本：beginFileChange(directory, workspace, session, requestId, { path, file, before }) → entry；finishFileChange(entry, after)；discardFileChange(entry)
// preload：stopShellJob(session, id)；undoTurnChanges(session, request, paths?)；turnRecovery(session, request, location, "open"|"copy")
// turn-changes.mjs：recoveryRoot(directory /* <资料目录>/sessions */) → <资料目录>/撤销恢复；列表与撤销结果的文件带 recoveryPath（绝对路径），在恢复根下的另带 recovery（本次撤销的目录）
// history 行的 steps：run_command 步骤带 note（结果第一行，≤80 字）
```

### 3. Contracts

- 路径：
  - 相对路径按工作区根解析；也接受绝对路径；WSL 工作区里以 `/` 开头的路径映射到 `\\wsl.localhost\<发行版>`。
  - 是否在工作区内按 `realpath` 后的实际位置判断。工作区内读取直接进行，凭据位置一律拒绝，工作区外读取发 `category: "read"` 审批。
  - 写入拒绝符号链接目标与经由链接的上级目录。Windows 上拒绝新路径中末尾带点或空格的段、保留设备名和 `:*?"<>|`。
- 读取：
  - 二进制（含 NUL）拒绝。识别 UTF-8 BOM 与 UTF-16LE BOM；不是合法 UTF-8 时按 GB18030 只读。
  - 带 6 位行号，单次最多 2000 行或 64 KiB，超长行截到 2000 字。
  - Word、PowerPoint、Excel（新版格式）与 PDF 返回提取出的文字，原文件上限 100 MiB，过长的段落折行而不截断，见 [对话附件](./attachments.md)。
  - 对话附件按 `resolveInput` 读，不经审批。
  - 本地扩展用 `readWorkspaceText`：只读相对路径、固定扩展名、64 KiB，不得改用通用读取。
- 编辑：
  - 每段 `oldText` 恰好出现一次且互不重叠。文件含 CRLF 时，片段中的 LF 换成 CRLF 再匹配。按原 BOM 与编码写回。
  - 审批前计算摘要：去掉公共首尾行后做 LCS，预览最长 4000 字。
  - 获批后重读并核对 sha256，变化即拒绝写入。
  - 已有文件经同目录临时文件 `rename` 写回（`replaceFile` 在 Windows 上对 EBUSY 等有限重试）；新文件 `wx` 独占创建。
- 账本：
  - 同一请求、同一文件一条记录：`turn-changes/<会话>/<请求>/files/<sha256(路径)>.json`。快照在 `snapshots/<同名>.bin`，写入前落盘，超过 10 MiB 不存快照（`undoable: false`）。
  - 同一请求多次修改时保留最早的 `before`，`after` 只记最后一次的 `{ sha256, size }`。
  - 撤销按内容 sha256 核对，不按 inode：撤销本身是原子替换，按 inode 链式回退会全部判为已变化。
  - 修改过的文件撤销时，先把当前内容存进恢复目录 `<资料目录>/撤销恢复/<YYYYMMDD-HHmmss>-<8 位随机>/<相对路径>`（工作区外的放 `工作区外/<文件名>`），再写回快照。新建的文件移入恢复目录；工作区（含 WSL）与资料目录不在同一磁盘时 `rename` 得到 `EXDEV`，改为写副本再删除原文件。恢复目录不放进工作区，免得 Git 与文件树把副本当成新文件。
  - 账本 `recovery` 新记录为绝对路径；旧记录的工作区相对路径（`.flower-撤销-*`）按工作区根解析后显示。分析产物文件夹的整组撤销仍在工作区内建 `.flower-撤销-<uuid>/文件`（依赖同盘原子 `rename` 与目录身份核对）。
  - 确认在渲染层变更卡片内完成（写明删除几个新建文件、还原几个修改过的文件），Main 的 `undo-turn-changes` 不弹系统对话框，只撤销卡片传来的范围内仍为 `ready` 的文件；只读与工作区运行中的拒绝不变。修订流程（重新回答、编辑重发）的撤销保留各自原有的确认。
  - `turn-recovery` 重新列出该请求的变更，`location` 必须等于其中某个文件的 `recovery` 且直接位于恢复根下，才 `shell.openPath` 或 `clipboard.writeText`；渲染层传来的路径只用于比对。
  - 状态：`ready`、`undone`、`changed`、`missing`、`irreversible`、`locked`。
- 搜索与查找：
  - 共用遍历器：跳过 `.git`、`node_modules`、`.flower-撤销-*`、凭据目录、符号链接和根目录 `.gitignore` 的简单模式。
  - 最多扫描 2 万个条目或 15 秒。搜索单文件上限 2 MiB，结果 200 条或 64 KiB。
  - 逐行匹配在 `worker_threads` 的 eval 线程中执行：JS 正则没有线性时间保证，嵌套量词会长时间回溯。到截止时间或取消时 `terminate()`，返回「搜索超时」。
  - `search_files` 与右栏全文搜索共用 `searchScope` + `matchFiles`（每批并发读 16 个文件、按遍历顺序产出）。`ranges: true` 时线程另给每个命中行最多 20 段 `[起, 止)`（`g` 标志循环 `exec`，空匹配前进一格），只供右栏高亮；模型工具不要范围，输出格式不得因共用而变化。
- 命令：
  - 由 Main 先 `authorizeTool({ ...frame, category: "command" })`，再交给执行器。
  - 命令归属父会话（子代理也一样），`toolCallId` 用于实时输出。帧自身的 `id` 用来对应回帧，命令编号放在 `job` 字段，同名会覆盖回帧 ID。
  - 启动方式：
    - Windows 本机：优先 PowerShell 7，没有时用自带的 5.1，见 [Windows 本机命令](./powershell-commands.md)。
    - WSL：`wsl.exe --distribution <d> --cd <linux> --exec sh -c '…bash -lc "$1" | sh -lc "$1"' sh <命令>`。
    - 其他平台：`$SHELL -lc`，只认 zsh、bash、sh。
  - 环境变量按终端规则去掉 `ELECTRON_*`、`NODE_OPTIONS`、`NODE_PATH`、`FLOWER_*`。stdin 忽略；POSIX 下 `detached`，按进程组发信号。
  - 前台：默认超时 120 秒，最长 600 秒。返回给模型的输出首尾各约 15 KiB。进程 `exit` 后最多 300 ms 收尾，不等输出管道关闭（命令留下的后台进程会占住管道）。
  - 后台：启动后 3 秒返回编号与已有输出；每个会话最多 8 条运行中的后台命令；内存保留最近 1 MiB 输出，日志最多 16 MiB，`command_job read` 按字节位置读取。
  - 插话时转后台：`yield(runId)` 让这次主会话运行里的前台命令与 `wait` 先交回，命令继续跑、不重新审批、不受 8 条上限；子代理的不动。超时跟着进程走，转到后台后到点照样结束。
  - 等待用 `command_job wait`（缺省 300 秒，最长 600），命令结束、到时、插话或取消就返回；取消只结束等待。
  - 执行器创建时删除 `command-output`：命令不跨重启，旧日志已无法读取。
- 后台命令跑完后自动接着做（`followJobs`）：
  - 只给用户自己的对话（`followOwner`）。自动化、伙伴往来与群聊成员的结果在那一轮结束时就交出去了，工具返回里也不能写「跑完会自动接着做」，否则模型会提前收工。
  - 会话空闲、没有排队消息、目标不在进行时才开；最多连续 10 轮（用户发消息后清零），计划模式打开时不开（那一轮能改文件），这两种只提醒。
  - 「模型已知道结果」（`told`）与「不再自动接着做」（`quiet`）分开记：用户停止过（会话里、右栏、全局快捷键）的只记 `quiet`，结果随下一条消息带上。
  - 带着结果的那一轮没成功、工作进程退出或被「重新回答」移除时，结果没进上下文，`recall` 还回去并记 `quiet`，不会反复自动重来。还没交出去的结果不随旧记录清理。
- 收尾：
  - 删除会话时 `stopSession`；从右栏停止、超时、取消时异步结束进程树（Windows `taskkill /T /F`，POSIX 先 SIGTERM，2 秒后 SIGKILL）。
  - `will-quit` 时 `closeAll()` 必须同步完成：Windows 用 `spawnSync taskkill`，POSIX 先 SIGTERM、`Atomics.wait` 最多 0.5 秒再 SIGKILL。
    - 原因：libuv 把子进程放进随主进程关闭的作业对象。主进程一退出，外壳和异步启动的 taskkill 都被结束，外壳派生的进程却会脱离作业对象而残留。
  - 关闭到托盘时继续运行。`pendingWork()` 计入运行中的后台命令；关闭确认由 `closeDetail` 说明后台命令会被结束。
- 角色：
  - 侧边追问只有读取、搜索与查找。
  - 调研、核对角色另有 `command_job` 的 list 与 read。
  - 执行角色与主会话有编辑、写入、命令。只读角色只能为工作区外读取发审批，其余请求一律按只读处理。
- 渲染层：
  - `tool-output` 写到运行中步骤的 `output`，`tool_result` 时清除。
  - `run_command` 步骤的 `note` 在运行中取 `tool_result.text[0]` 第一行，在历史中由 worker 的 `stepWithNote` 补上。
  - 命令、搜索与命令管理的展示目标不按 `/` 截取最后一级。
  - `description` 是模型写的一句说明（≤60 字）：只用在步骤显示，不进审批卡、AI 审核与审计。`prepareArguments` 缺了补空、长了截短，不让这一步失败；空的显示命令原文。命令目标保留换行、最长约 990 字，标题行由界面压成一行。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 读取凭据位置（`.ssh` 等，或主目录 `.npmrc`） | 「凭据位置一律不允许读取。」；写入经引擎为 `deny` |
| 工作区外读取被拒绝，或侧边追问读取工作区外 | 「读取工作区外的位置未经批准。」 |
| `oldText` 找不到 / 出现多次 / 多处重叠 / 前后相同 | 找不到时提示先读取、不含行号；出现多次时写明次数；重叠时要求合并；前后相同时提示「修改前后内容相同，文件未改动。」 |
| 编辑非 UTF-8（GB18030）或二进制文件 | 拒绝，提示用 `write_file` 以 UTF-8 重写 / 二进制说明 |
| 审批期间文件被改动、新建或删除 | 「审批期间文件被修改，未写入。…」 |
| 写入目标经由符号链接，或 Windows 非法名 | 「拒绝写入符号链接指向的位置。」/「文件名在 Windows 上无效。」 |
| 正则语法错误 | 「正则表达式无效：…」；到达时间上限时附「搜索超时」，取消时「操作已取消。」 |
| 第 9 条后台命令 | 「每个会话最多同时运行 8 条后台命令…」 |
| `command_job` 编号不属于本会话 | 「本会话没有这个编号的命令…」；只读角色调用 stop 被拒 |
| 命令裁决为 `read` / 拒绝 | 「当前会话为只读，不能运行命令。」/「本次命令未经批准，没有运行。」 |
| 撤销时文件被其他程序占用 | 状态 `locked`，保留现状 |
| `turn-recovery` 的位置不在该请求的变更记录中、不在恢复根下（含分析产物组与旧记录在工作区内的目录），或操作不是 `open` / `copy` | 「恢复位置无效。」；`openPath` 失败为「无法打开恢复位置。」 |

### 5. Scenarios and Examples

- Normal：自动编辑下 `edit_file` 改工作区外的文件，弹出「允许编辑文件？」，卡片显示「+2 −1 行」和预览；批准后变更卡显示「已修改 · 可撤销」，按单个文件撤销后内容逐字节一致。
- Base：自动编辑档，工作区内编辑不询问；`npm test` 询问，选「始终」并按前缀「npm test」记住后不再询问。后台启动 `node server.mjs`，右栏显示「命令 · …」并可停止。
- Incorrect use：`shell-job` 帧把命令编号放在 `id` 字段，覆盖了 `hostCall` 的帧 ID，回帧对不上，`command_job` 永远等待。
- Correct handling：命令编号放在 `job` 字段，帧 `id` 只用于对应回帧。
- Incorrect use：`closeAll()` 只异步 `spawn taskkill`。主进程退出时 taskkill 与外壳被作业对象结束，开发服务器残留；它还占住 Playwright 的管道，使 `app.close()` 超时。
- Correct handling：退出时用 `spawnSync` 一次结束全部运行中命令的进程树。
- Incorrect use：在 worker 主线程上执行 `expression.test(line)`。`(a+)+$` 遇到 34 个字符的行时，事件循环被占住，取消与时间上限都失效。
- Correct handling：放到 eval 线程中匹配，到截止时间或取消时 `terminate()`。

### 6. Tests Required

- `testing/file-tools.test.mjs`：
  - 读取：行号分页、二进制、GB18030、凭据与链接、工作区外审批请求。
  - 搜索与查找：跳过规则、glob、上下文；病态正则在 `searchTime` 内返回「搜索超时」，取消后 3 秒内结束。
  - 编辑与审批：CRLF 与 BOM 保留、审批摘要、审批期间被改动。
  - 账本：逐字节撤销、手动修改跳过、最早快照、超过 10 MiB 不可撤销、按单个文件撤销；恢复目录在 `<临时根>/撤销恢复/<时间-随机>`、两个文件共用一个目录、工作区无 `.flower-撤销-*`。
- `testing/shell-runner.test.mjs`：
  - 三平台启动参数；截断与按字节位置读取。
  - 超时与取消后孙进程退出；后台命令的会话隔离与 8 条上限；`stopSession` 删除日志。
  - 插话时转后台且超时仍有效、等待、结果的交出与还回。
  - 命令留下后台进程时按时返回；`closeAll` 同步结束忽略 SIGTERM 的进程；启动时清理旧日志。
- `testing/steer-jobs-desktop.test.mjs`（真实 Main 与 worker）：跑完自动接着做并带上结果；停止过、右栏取消、计划模式不接着做；失败后重试与重新回答仍带结果；压缩期间跑完的在压缩后接着做。
- `testing/edit-command-desktop.test.mjs`（真实 Main、worker 与回环模型）：
  - 编辑审批与撤销（Main 不弹对话框）；`turnRecovery` 打开与复制记录中的目录，工作区路径与未知操作被拒；自动编辑档的命令审批与始终允许；另一工作区仍询问。
  - 后台服务的读取、右栏行、关窗确认文案（`desktop.requestClose()`）、删除会话后进程结束。
  - 执行子代理的命令审批显示在父会话。
- `testing/subagents.test.mjs`：
  - 主会话、调研与核对、执行角色、侧边追问各自的工具清单。
  - 读子代理记录前用 `until` 等它反映终态。
- Windows `verify-edit-command-windows.mjs`：
  - PowerShell 中文与退出码、超时与取消、搜索与超时、后台服务与托盘、回到此处、子代理、WSL 命令与撤销。
  - 删除会话与退出后无残留；`dialogs.log` 核对关闭确认文案。撤销点卡片内「撤销变更」，不再有撤销对话框。
- Windows `verify-ink-session-windows.mjs`：卡片内确认文字写明数量；撤销后工作区无新建文件与 `.flower-撤销-*`，恢复目录在资料目录下，「打开恢复位置」「复制路径」作用于该目录。
