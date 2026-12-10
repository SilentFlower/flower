# 设计：Desktop 工作区编辑与命令工具

需求见 [prd.md](prd.md)。前置依赖：[MCP 与权限规则](../12-04-desktop-mcp-permissions/design.md) 的权限引擎、`approval` 通道和通用审批卡。证据见父任务 `research/`。

## 1. 边界与进程归属

| 组件 | 位置 | 理由 |
|---|---|---|
| 文件工具（读取、搜索、查找、编辑、写入） | worker，新模块 `file-tools.mjs` | 现有工作区工具在 worker 执行，复用 `workspace.mjs` 的路径安全层（`relativeParts`、`locate`、`checkRoot`，`workspace.mjs:157-215`）和变更账本写入（`worker.mjs:419-431`） |
| 命令执行器（前台和后台） | Main，新模块 `shell-runner.mjs` | worker 环境只剩 4 个变量（`runtime-host.mjs:24-26`）；终端已在 Main 启动并有可用的环境处理（`native-panels.mjs:14-49`）；后台命令要跨轮次存活，并由 Main 在 `will-quit` 和删除会话时收尾 |
| 变更账本扩展 | `turn-changes.mjs` + worker 写入 | 沿用现有账本目录和「先核对、原内容留在可恢复位置」的原则 |

不引入 `pi-coding-agent`，原因见 `research/pi-tools-and-mcp.md` 第 1 节。运行时不改。

## 2. 工具清单

| 工具 | 参数 | 类别 | 说明 |
|---|---|---|---|
| `read_text_file`（扩展现有） | `path, offset?, limit?` | 读 | 去掉扩展名白名单，改为二进制检测。按行分页，单次最多 2000 行或 64 KiB，带行号。旧调用（只有 `path`）行为兼容 |
| `list_workspace`（现有） | 不变 | 读 | — |
| `search_files` | `pattern, path?, glob?, ignoreCase?, context?, limit?` | 读 | Node 实现，见 §3 |
| `find_files` | `pattern, path?, limit?` | 读 | `fs.promises.glob` 实现，同样忽略 `.git` 和 `node_modules` |
| `edit_file` | `path, edits: [{ oldText, newText }]` | 写 | 每段 `oldText` 必须唯一匹配；按文件原有换行符和 BOM 写回 |
| `write_file` | `path, content` | 写 | 新建或整体覆盖 |
| `run_command` | `command, timeout?, background?` | 命令 | 见 §4 |
| `command_job` | `action: "read" \| "stop" \| "list", id?, offset?` | 读（stop 为命令类） | 读取输出、停止或列出本会话的命令 |

- 路径：相对路径按工作区根解析，也接受绝对路径，在根外的按「工作区外」处理。写入拒绝符号链接目标，沿用 `locate`；读取和搜索跳过符号链接。WSL 工作区通过 `\\wsl.localhost\…` 路径直接读写，大小写规则沿用 `wslKey`（`workspace.mjs:112-131`）。
- 系统提示（`worker.mjs:23-28`）改为通用 Agent，说明各工具的适用场景，并保留报告交付的说明。
- 子代理角色（`worker.mjs:31-57`）按 D6 装配：
  - 调研、核对：读类工具和 `command_job list/read`。
  - 执行：全部工具。
  - 角色说明扩展到通用任务。
- `edit_file`、`write_file`、`run_command` 设置 `executionMode: "sequential"`。

## 3. 搜索实现

- 遍历时跳过：`.git`、`node_modules`、根目录 `.gitignore` 中的简单模式（只支持常见的目录名和 `*` 通配，不实现完整 gitignore 语义）、大于 2 MiB 的文件、含 NUL 字节的二进制文件。
- 上限：扫描 20,000 个文件或 15 秒，结果 200 条。达到上限时注明「结果不完整」，提示模型缩小 `path` 或 `glob`。
- 正则按 JavaScript 语法，非法时返回错误说明。
- 风险：大仓库比 ripgrep 慢。如果实测不可接受，后续可以改为随包附带 ripgrep，接口不变。

## 4. 命令执行

### 4.1 通道

worker 中 `run_command.execute` 发送：

```js
{ kind: "shell", id, session, requestId, runId, workspaceId, toolCallId,
  command, timeout, background, subagent? }
```

Main 先用权限引擎裁决（`category: "command"`，取前缀），获准后执行。前台命令在结束时回帧；后台命令在启动 3 秒后回帧，带上 `id` 和初始输出。`command_job` 发 `shell-job { action, id, offset }`。取消帧为 `cancel-shell`。

### 4.2 启动

| 工作区 | 启动方式 |
|---|---|
| Windows 本机 | `powershell.exe -NoLogo -NoProfile -NonInteractive -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; <command>"` |
| WSL | `wsl.exe --distribution <发行版> --cd <Linux 路径> -- sh -lc <command>` |
| macOS | `/bin/sh -lc <command>` |

- 环境变量沿用终端面板的清理规则（`native-panels.mjs:16-18`）。
- POSIX 下以独立进程组启动。
- stdin 关闭，不支持交互式命令。

### 4.3 输出与超时

- 每个命令都有 `id`。完整输出写入 `<资料目录>/command-output/<session>/<id>.log`，内存只保留最近 1 MiB。
- 前台：默认超时 120 秒，最长 600 秒。返回给模型的输出不超过 30 KiB，超出时保留首尾、截掉中段并注明。另外附上退出码、耗时和 `id`，模型可以用 `command_job read` 分页读取完整输出。
- 超时、取消或停止时结束整个进程树：Windows 用 `taskkill /T /F /PID`，POSIX 用 `process.kill(-pid)`。
- 运行中，Main 把输出最后几行按 `(session, toolCallId)` 推给渲染层（旁路事件 `tool-output`，限流 4 次每秒），工具步骤显示实时输出、退出码和耗时。

### 4.4 后台命令

- Main 维护注册表 `Map<id, job>`，每条记录包含会话、工作区、命令、状态（`running | exited | stopped | failed`）、退出码、开始和结束时间、输出缓冲。
- 子代理启动的后台命令归属父会话。
- `command_job` 只能看到本会话的命令。
- 右栏「后台任务」新增 `kind: "shell"` 行（`background-tasks.mjs`、`ui/background-tasks.js`），展示命令、状态、开始时间和最近输出。运行中可以停止；点击进入所属会话。
- 收尾时机：
  - 删除会话时，结束该会话的后台命令。
  - `will-quit` 时，结束全部后台命令，更新重启也走这条路径。
  - 关闭到托盘时不结束。
  - 现有的「有任务时关闭确认」把运行中的后台命令也计入。
- 每个会话最多 8 个运行中的后台命令，超出时报错，提示模型先停止旧的。

## 5. 变更账本扩展

- 新增记录 `<资料目录>/turn-changes/<session>/<request>/files/<uuid>.json`：

  ```js
  { kind: "edit" | "create", workspaceId, path, // 相对工作区
    before?: { snapshot: "<uuid>.bin", sha256, size }, // edit 才有
    after: { sha256, identity: { dev, ino, size, mtimeMs, ctimeMs } },
    undoable: boolean, createdAt }
  ```

  快照存放在同一请求目录的 `snapshots/` 下。
- 写入流程：
  1. 读取当前内容，计算改动。
  2. 发审批请求，摘要带增删行数和片段预览。
  3. 获准后，如果这个文件本请求还没有快照，先存快照。
  4. 写临时文件再 `rename`。
  5. 记录或更新 `after`。

  同一请求多次改同一文件时，保留最早的 `before`，`after` 更新为最新一次。
- 快照上限：单文件超过 10 MiB 时不存快照，记录 `undoable: false`，卡片显示「不可撤销」。
- 撤销（按请求倒序逐个文件处理）：
  - 当前文件身份和 sha256 都与 `after` 一致时才动它：
    - `edit`：把当前内容移入 `.flower-撤销-<uuid>/` 恢复目录，与现有约定一致（`workspace.mjs:20`），再原子写回快照内容。
    - `create`：把文件移入恢复目录。
  - 不一致时跳过，标为「已被修改」，保留用户的修改。
- 「回到此处」和「本轮变更」卡片走同一套逻辑。旧的产物记录仍按原有逻辑处理（`turn-changes.mjs:30-45`），新记录用 `files/` 子目录区分，互不干扰。
- 删除会话时清理 `turn-changes/<session>/`，包含快照。如果现有删除路径没有清理这个目录，需要补上。
- 变更卡（`ui/turn-changes.js`）：
  - 列出新建和修改的文件及状态，可以逐个撤销，也可以全部撤销。
  - 卡片底部注明「命令造成的改动不在此列」。
  - 只读会话和工作区有运行中任务时不可撤销，沿用 `main.mjs:2111-2117`。

## 6. 工具步骤展示

- `tool-display.mjs`：
  - 文件工具显示路径。
  - `search_files` 显示 `pattern`，加上范围。
  - `run_command` 显示命令前 120 字。
  - `command_job` 显示动作和命令摘要。
- `ui/agent.js:33` 的动作表增加：搜索、查找、编辑、写入、运行、读取输出、停止。

## 7. 兼容与回滚

- `read_text_file` 只增加可选参数，旧历史和旧工具调用照常展示。
- 账本新旧记录并存，回滚 Desktop 后新记录被忽略，旧记录不受影响。
- 进程收尾集中在 Main，回滚后不会遗留注册表。

## 8. 风险

- PowerShell 5.1 的编码和引号：用 `-Command` 并设置 UTF-8 输出；模型生成的命令以 PowerShell 语法为准，系统提示里说明。
- Node 搜索的性能（§3）。
- 杀毒软件可能拦截 `taskkill` 或 `rename`：失败时如实报告，不静默重试。

## 9. 实现记录（与上文的差异）

- 文件工具在 `workbench/file-tools.mjs`，工作区路径层只复用 `checkRoot`、`isWorkspacePath` 与新导出的 `samePath`，不再导出 `relativeParts`、`locate`：
  - 工具接受相对与绝对路径，`relativeParts` 只认相对路径。
  - 安全检查改为两步：先用 `realpath` 判断实际位置，打开后再核对 dev/ino。
- `read_text_file` 移入 `file-tools.mjs`。原来按扩展名白名单读取、上限 64 KiB 的逻辑改为 `workspace.mjs` 的 `readWorkspaceText`，只给本地扩展使用，扩展的读取范围不变。
- 读取工作区外的文件经 `approval` 帧裁决，帧为 `category: "read", path`。凭据位置由 worker 直接拒绝。只读角色仍可为工作区外的读取请求批准，侧边追问一律按只读处理。
- 写入审批帧：`{ category: "write", operation: "edit"|"create"|"overwrite", path, added, removed, preview }`。
  - `path` 由 worker 给出实际绝对路径，Main 用 `displayPath` 算出展示路径。
  - 摘要先去掉公共的首尾行，再逐行做 LCS 比较。
- 编码：
  - 识别 UTF-8 BOM 与 UTF-16LE BOM，编辑时按原编码写回。
  - 不是合法 UTF-8 的文本按 GB18030 只读，不能按片段编辑。
  - CRLF 文件把片段中的 LF 换成 CRLF 再匹配，其余行不变。
- `find_files` 与 `search_files` 共用一个遍历器，没有用 `fs.promises.glob`，这样两者的跳过规则一致；glob 用自带的转换函数实现。
- 账本记录按「同一请求同一文件一条」保存：`files/<sha256(路径)>.json`，快照在 `snapshots/<同名>.bin`。
  - 撤销按内容的 sha256 核对，不按文件身份核对。原因：撤销是原子替换，会产生新的 inode，链式回退时再按 inode 判断会全部判为「已变化」。
  - 状态多了两种：`irreversible`（超过 10 MiB）和 `locked`（被占用）。
  - 修改过的文件撤销时，先把当前内容复制进恢复目录，再写回快照；新建的文件移入恢复目录。
- 命令帧与回帧沿用 `hostCall`：
  - `shell` 回 `shell-result`，`shell-job` 回 `shell-job-result`，取消用 `cancel-host-call`。
  - `shell-job` 的命令编号放在 `job` 字段。帧自身的 `id` 用来对应回复，同名会覆盖，导致回复丢失。
- `command_job stop` 不经审批：只能停本会话自己启动的命令，只读角色的工具不提供 stop。
- 启动方式：
  - PowerShell 用 `-Command` 加脚本：设 UTF-8 输出，`Out-File` 默认 UTF-8，退出码按最后一条语句的结果。
  - WSL 用 `--exec sh -c '…bash -lc "$1" 或 sh -lc "$1"' sh <命令>`，命令作为位置参数传入。
  - macOS 用 `$SHELL -lc`，只认 zsh、bash、sh，其余回落 `/bin/sh`。
- 进程收尾：
  - 前台命令在进程 `exit` 后最多再等 300 ms 收尾，不等输出管道关闭（命令留下的后台进程会占住管道）。
  - POSIX 先向进程组发 SIGTERM，2 秒后发 SIGKILL。
- 实时输出：`tool-output { sessionId, toolCallId, tail }`，每 250 ms 推送一次，只在工具调用未返回时推送。渲染层挂在步骤的 `output` 上，结果返回后清除。
- 命令步骤的 `note` 取结果第一行，例如「退出码 0 · 用时 1.2 秒 · 编号 …」：历史中由 worker 从 `toolResults` 补上，运行中由渲染层从 `tool_result` 事件取。
- 系统提示改为通用 Agent，并写明命令环境。工具定义计入系统消息约 1800 token，`context-continuity.test.mjs` 的窗口由 4096 调到 6144 才能触发自动压缩。
- 退出应用时 `closeAll()` 同步结束命令：
  - Windows 用 `spawnSync taskkill /T /F`。libuv 的作业对象会在主进程退出时结束命令外壳和异步启动的 taskkill，外壳派生的进程却会留下，Windows 实机已复现。
  - POSIX 先发 SIGTERM，用 `Atomics.wait` 最多等 0.5 秒，然后发 SIGKILL。
  - 删除会话、从右栏停止、超时与取消发生在应用运行期间，仍使用异步结束。
