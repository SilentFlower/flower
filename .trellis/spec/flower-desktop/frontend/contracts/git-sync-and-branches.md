# Git 拉取、推送与分支切换

## Scenario: Git 拉取、推送与分支切换

### 1. Scope / Trigger

- 触发：改动以下任一处：
  - `workspace-git.mjs` 的 `repository()` 联网选项、`gitSync`、`gitBranches`、`switchGitBranch`、`pullGit`、`gitPushPreview`、`pushGit`、`redact`、`remoteFailure`、`programKeys`；
  - `main.mjs` 的 `git-sync` / `git-branches` / `git-switch` / `git-pull` / `git-push` / `git-cancel` 处理器、`workspaceBusy`、`gitNetworkRun`；
  - `workspace-panel.js` 的同步行（`renderSync`、`syncControls`、`runSync`）与分支菜单（`renderBranches`、`chooseBranch`），以及 `renderer.js` 的 `workspaceBusy`。
- 边界：Agent 在「自动编辑」档能写工作区里的 `.git`（含 `config` 与 `hooks`）。用户在 Git 页点按钮时，不得运行仓库里写入的程序。

### 2. Signatures

```js
// preload.cjs；repo 为工作区内的仓库目录，"" 为工作区自身（同上一场景）
gitSync(id, repo = "")
// → { branch, head, upstream, upstreamRemote, merge, remote, remotes, ahead, behind,
//     operation, lfs, program, outdated, localRemote, hook, blocked: { pull, push, switch } }
gitBranches(id, repo = "")     // → { current, local: [{ name, upstream }], remote: [{ name, remote, branch }], truncated }
gitSwitch(id, { kind: "local" | "remote" | "create", name }, repo = "")   // → { branch }
gitPull(id, repo = "")         // → { ok: true, status: "updated" | "current", commits, files } | 失败结果
gitPush(id, repo = "")         // 确认框取消 → undefined；→ { ok: true, remote, destination, total, setUpstream } | 失败结果
gitCancel()                    // → 是否有进行中的联网操作
// 失败结果：{ ok: false, reason, message, output }；output 为去掉账号密码的最后 20 行 stderr
// workspace-git.mjs
repository(workspace, signal, repo = "", { network = false })
pullGit(workspace, signal, repo = "", { ready })   // ready() 在获取之后、快进之前调用，抛错即放弃快进
pushGit(workspace, expected, signal, repo = "")    // expected 为 gitPushPreview 的结果
redact(text)                   // scheme://user[:pass]@host → scheme://host
remoteFailure(error, signal)   // 不是 Git 命令的错误（没有 output 字段）原样抛出
```

### 3. Contracts

- 命令环境：
  - `GIT_ALLOW_PROTOCOL` 平时为空；联网（`network: true`）时为 `https:http:ssh:git`。Windows 本机的 `env` 和 WSL 的 `/usr/bin/env` 前缀两处取同一个值。
  - 超时：平时 12 秒，联网 300000 毫秒。
  - 以下设置联网时照旧：
    - `core.hooksPath=/dev/null`；
    - 仓库过滤器置空；
    - 去掉父进程的 `GIT_*`；
    - `GIT_TERMINAL_PROMPT=0`；
    - `LC_ALL=C`，stderr 保持英文，供分类。
  - 拉取、推送、切换分支另加 `-c submodule.recurse=false -c gc.auto=0 -c maintenance.auto=false -c push.gpgSign=false -c merge.autoStash=false`。
  - `run()` 失败抛出的 Error 带 `output`（stderr）、`stdout`、`timedOut`。
  - 以下本机改写传 `cancellable: false`，不接取消信号，避免强制结束后在 Windows 留下锁文件：
    - 快进；
    - `switch`；
    - 首次推送后写上游配置。
- 停用原因 `blocked`：三项操作各自的原因，可用时为空串。界面直接显示这些文字，Main 执行前按同一结果拒绝。
  - 拉取、推送的共同原因，按以下顺序取第一个：
    1. 不在分支上；
    2. 正在合并、变基、拣选或还原（`pendingOperation`，与提交共用）；
    3. LFS；
    4. Git 早于 2.26（没有 `--show-scope`）；
    5. 仓库级程序配置；
    6. 本机目录远程。
  - 切换分支只看「正在合并等」与 LFS。
  - 仓库级程序配置：`config --show-scope --get-regexp` 匹配 `programKeys`，只认 scope 为 `local` 或 `worktree` 的键，用户级、系统级照常使用。键为：
    - `core.sshcommand`、`core.gitproxy`、`core.askpass`、`core.alternaterefscommand`；
    - `credential.*helper`；
    - `remote.*.uploadpack`、`remote.*.receivepack`；
    - `gpg.program`、`gpg.<格式>.program`。
  - LFS 满足任一条件即算：
    - `<common-dir>/lfs` 存在；
    - 暂存区（`:.gitattributes`）的根 `.gitattributes` 含 `filter=lfs`；
    - 切换、拉取时，目标提交（`<提交>:.gitattributes`）的根 `.gitattributes` 含 `filter=lfs`。
  - 本机目录远程：上游远程或推送远程的地址中，任一是 `file://`、或是不带协议也不是 `[user@]host:path` 的路径；远程名为 `.` 也算。
- 推送远程 `remote`，按以下顺序取第一个有值的：
  1. `%(push:remotename)`：只在 `branch.<b>.pushRemote` 或 `remote.pushDefault` 显式设置时有值；
  2. 上游所在远程；
  3. `origin`；
  4. 只有一个远程时取它；
  5. 都没有时为 null。
  - 没有上游、没有 origin、远程不止一个时，`blocked.push` 与 `blocked.pull` 都为「这个分支没有上游，仓库有多个远程。请在终端里推送一次并设上游（git push -u <远程> <分支>）。」，不替用户选远程。
- 拉取（只快进）：
  1. `fetch --no-recurse-submodules <上游远程>`；
  2. 用 `rev-list --left-right --count HEAD...<上游哈希>` 计数：落后为 0 返回 `current`；领先、落后都大于 0 返回 `reason: "diverged"`，仓库不变；
  3. 上游提交的 LFS 检查；
  4. 调用 `ready()`；
  5. `merge --ff-only --no-stat --no-edit <上游哈希>`；
  6. `files` 取 `diff --shortstat --no-ext-diff --no-textconv`。
- 推送：
  - 目标分支：推到上游所在远程且有 `branch.<b>.merge` 时用它，否则用 `refs/heads/<b>`。
  - 提交范围：
    - 远程跟踪引用存在时为 `<跟踪引用>..HEAD`，否则为 `HEAD --not --remotes=<remote>`；
    - 提交标题用 `log --no-show-signature`；
    - 提交数为 0、且不是首次推送时，拒绝。
  - `pushGit` 重读计划：`head`、`branch`、`remote`、`destination`、`setUpstream` 任一与确认时不同就拒绝。
  - 命令为 `push --porcelain --no-verify --no-recurse-submodules <remote> <确认时的提交哈希>:<destination>`。
  - 源是哈希，`--set-upstream` 不生效。首次推送成功后，自行写入 `branch.<b>.remote` 与 `branch.<b>.merge`。
  - 失败时，`--porcelain` 标准输出中以 `!` 开头的行：
    - 含 `[rejected]`：`reason: "behind"`；
    - 含 `[remote rejected] (<原因>)`：`reason: "rejected"`。
- 推送前钩子 `hook`：
  - 钩子目录：取 `core.hooksPath` 最后一个非 `command` scope 的值，没有时为 `<common-dir>/hooks`。
  - 目录是 `.husky/_` 时只认 `.husky/pre-push`，否则认 `<目录>/pre-push`。
  - 返回相对仓库根的路径，只写进确认框，不运行。
- 分支：
  - 清单：
    - 用 `for-each-ref --sort=-committerdate` 读本地与远程分支；
    - 远程分支去掉符号引用（`origin/HEAD`）和本地已有同名的；
    - 远程名可含 `/`，按最长远程名切分；
    - 每组最多 2000 个，超出置 `truncated`。
  - 切换：
    - 统一用 `switch --no-guess --no-recurse-submodules`；
    - 远程分支在本地建同名分支，并 `--track` 远程分支；
    - 新建分支名用 `check-ref-format --branch` 校验，输出必须与输入完全相同，否则拒绝（`@{-1}` 之类会被展开成已有分支）。
- Main：
  - `workspaceBusy(workspaceId)`：`workbench.sessions` 与 `workbench.sideChats` 中，同工作区任一会话 `sessionBusy` 或 `subagentsBusy` 即为 true。排队与压缩也算。
  - `git-pull` 在执行前、并在 `ready` 中再各核对一次 `workspaceBusy`；推送不受它限制。
  - `git-switch` 走 `serializeTaskChange`，联网操作进行中时同样拒绝。
  - `gitNetworkRun`：同一时间只允许一个 `AbortController`。
    - 不接 `workspaceSelection.signal`，切换会话不中断推送；
    - 只能操作当前会话的工作区；
    - 被取消时，无论落在仓库检查、确认框还是联网阶段，都返回 `{ ok: false, reason: "cancelled", message: "已取消。", output: "" }`。
  - 推送确认框：
    - `message`：「将 N 个提交推送到 <remote>/<分支>」；首次推送时加「，并设为上游」；没有新提交的首次推送写「将 <分支> 推送到 <remote>/<分支>，并设为上游」。
    - `detail` 依次为：
      - 「仓库：<repo || 工作区名>」；
      - 「远程：<去掉账号密码的地址>」；
      - 空行；
      - 前 8 个提交标题；
      - 「还有 N 个提交」；
      - 有钩子时：空行和「不会运行仓库的推送前检查（<hook>）。」。
    - `buttons: ["推送", "取消"]`，`defaultId` 与 `cancelId` 都为 1。
- 渲染层：
  - `renderer.js` 的 `workspaceBusy(state, workspaceId)` 与 Main 同义：
    - 会话 `busy` 为真，或 `indicator` 为 `running`、`approval`；
    - 或侧边追问 `busy`，且父会话在该工作区。
  - 算出结果后交给 `workspacePanel.setWorkspaceBusy()`。它只更新按钮与分支菜单项的停用状态，不重读 Git 页，免得打断正在写的提交说明。
  - 同步行：
    - `remote` 为 null 时不出推送按钮，只写原因；
    - 进行中按钮换成「取消」，提交框、暂存按钮与分支按钮停用；
    - 结果按「会话 + 仓库」记为一次性提示，重读后显示；
    - `diverged`、`dirty`、`auth`、`timeout` 附「打开终端」。
  - `runSync` 结束时若已切到别的仓库或会话，调用 `syncControls()`，恢复那里因「另一个 Git 联网操作正在进行。」而停用的按钮。
  - 分支菜单：
    - 筛选不区分大小写，每组最多显示 50 个；
    - 与输入完全同名的项（本地名、远程完整名 `origin/x` 或远程短名 `x`）排在组首并标 `data-exact`，Enter 优先选它；
    - 有完全同名时不出「新建分支」。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 不在分支上 | 拉取、推送：「当前不在分支上，请先切换到一个分支。」 |
| 正在合并、变基等 | 三项都停用：「仓库正在合并、变基或应用提交，请先在终端里完成。」 |
| LFS（仓库或目标提交） | 「这个仓库使用 Git LFS，Git 页不能拉取、推送或切换分支，请在终端里操作。」；目标提交才引入时为「目标分支使用 Git LFS…」或「远程的新提交使用了 Git LFS…」 |
| 仓库级 `programKeys` | 「仓库的 Git 配置指定了会运行的程序（<键名>），请在终端里拉取和推送。」 |
| 本机目录或 `file://` 远程 | 「远程是本机目录，Git 页不连接这类远程，请在终端里操作。」 |
| 没有远程 | 「这个仓库没有远程。」 |
| 分支没有上游（拉取） | 「这个分支还没有上游，先推送一次。」 |
| 工作区有会话在运行（拉取、切换） | 「Agent 正在这个工作区运行，结束后才能拉取或切换分支。」 |
| 已有联网操作 | 「另一个 Git 联网操作正在进行。」 |
| stderr 含 `Authentication failed`、`could not read Username`、`terminal prompts disabled`、`Permission denied (publickey`、`Host key verification failed`、`returned error: 401/403` | `auth`：「远程拒绝了登录。请先在终端里执行一次 git fetch 完成登录，Git 页会沿用保存的凭据。」 |
| `transport '…' not allowed`（如 `ext::`） | `protocol`：「Git 页只能连接 https、http、ssh 或 git 地址的远程，请在终端里操作。」 |
| `Repository not found`、`not exported` 等 | `missing`：「远程找不到这个仓库，或你没有访问权限。」 |
| `Could not resolve host`、`Connection refused` 等 | `network`：「连不上远程。请检查网络；Git 使用自己的代理设置（http.proxy）。」 |
| 本地与远程分叉 | `diverged`：「本地和远程各有新提交，无法直接快进。请在终端里合并或变基。」 |
| `would be overwritten` | 拉取 `dirty`：「未提交的改动会被覆盖。请先提交，或在终端里储藏后再拉取。」；切换：「切换会覆盖未提交的改动。请先提交，或在终端里储藏后再切换。」 |
| 推送被拒（远程领先） | `behind`：「远程有你本地没有的提交，请先拉取。」 |
| 超时（未取消） | `timeout`：「Git 5 分钟没有完成。若需要输入口令或确认主机指纹，请在终端里执行一次。」 |
| 确认后分支有新提交或目标变化 | 「分支在确认期间发生变化，请刷新后重试。」 |
| 新建分支名不合法或被展开 | 「分支名称不合法：…」；已存在：「已有名为 <名称> 的分支。」 |
| `kind` 未知、`name` 非字符串、为空、以 `-` 开头或含 NUL | 「无效的分支。」 |

### 5. Scenarios and Examples

- Normal：队友推送了 1 个提交，点「拉取」后获取并快进，显示「已拉取 1 个提交，更新了 1 个文件。」，落后数归零。
- Base：在 fork 工作流里，只有 `upstream` 与 `fork` 两个远程，新分支没有上游。此时同步行只写设上游的说明，没有推送按钮。
- Base：取消落在 Windows 上较慢的仓库检查里，界面显示「已取消。」，而不是「Error invoking remote method … AbortError」。
- Incorrect use：用 `-c merge.verifySignatures=false` 防止快进时运行签名程序。
- Correct handling：把仓库级 `gpg.*program` 列入 `programKeys` 并停用拉取、推送。只拦 Agent 能写的那一级，用户在全局开启的签名校验照常生效。
- Incorrect use：用 `push --set-upstream <remote> <哈希>:<目标>` 推送确认时的提交，以为会设上游。
- Correct handling：源为哈希时 Git 不设上游，推送成功后自行写 `branch.<b>.remote` 与 `branch.<b>.merge`。
- Incorrect use：分支菜单按 Enter 时点列表第一项。有更新的 `main-old` 时，输入 `main` 会切到 `main-old`。
- Correct handling：完全同名的项排在组首并标 `data-exact`，Enter 先找它。

### 6. Tests Required

- `testing/workspace-git-sync.test.mjs`：远程为 `testing/git-daemon.mjs` 起的本机 `git daemon`；`HOME` 指向临时目录，可以写用户级配置。覆盖：
  - 同步状态：上游、领先落后、没有远程、不在分支上；多个远程且没有上游时 `remote` 为 null，并给出说明文字；
  - 拉取：快进与已是最新；`ready` 抛错时仓库不变；覆盖改动 `dirty` 且改动保留；分叉没有 `MERGE_HEAD`；
  - 推送：
    - 计划字段与提交标题；
    - 确认后有新提交被拒；
    - `.git/hooks/pre-push` 不运行；
    - 远程领先为 `behind`；
    - 首次推送后上游为 `origin/<分支>`；
  - 钩子识别：husky 的 `.husky/_` 与 `.husky/pre-push`，以及 `core.hooksPath` 指向的目录；
  - 分支：
    - 清单排序与去重；
    - 切到本地、远程分支与新建；
    - 非法名称与 `@{-1}` 被拒；
    - 切换覆盖改动被拒；
  - 停用：
    - 仓库级 `core.sshCommand`、`credential.<地址>.helper`、`gpg.program`、`gpg.ssh.program`；同名项在用户级时不受影响；
    - 带 `gpgsig` 的上游提交加仓库级 `merge.verifySignatures` 时，拉取被拒，签名程序没有运行；
    - `file://` 与本机路径远程；
    - `ext::` 地址为 `protocol`；
    - LFS：目标分支才引入的根 `.gitattributes`，以及 `.git/lfs` 目录；
    - 正在合并；
  - 取消与分类：连接不回应的远程时取消，返回 `cancelled` 且仓库不变；`redact` 与分类表逐行覆盖；`output` 只留最后 20 行。
- `testing/workspace-git-host.test.mjs`：经真实 Main 与 preload 覆盖：
  - 推送确认框的 `message` / `buttons` / `detail`，取消时不推送；
  - 会话运行中拉取、切换被拒，推送照常；结束后可以切换；
  - 第二个联网操作与联网期间的切换被拒；`gitCancel` 返回值；取消落在仓库检查里时返回 `cancelled`；
  - 非当前会话被拒。
- Windows `verify-git-sync-windows.mjs`：远程为脚本起的 `git-daemon.exe`，测试仓库设 `sendpack.sideband=false`。共 7 个阶段：
  - 拉取；推送确认与 husky 钩子不运行；
  - 分支菜单：远程分支、完全同名优先、新建与首次推送；
  - 运行中停用与自动恢复；
  - 停用原因：含多个远程；
  - 进行中切到子仓库后恢复，以及取消；
  - 深色主题与 660 像素窄窗。
- Windows `verify-wsl-workspace-windows.mjs`：WSL 工作区是带上游的仓库时，经 `wsl.exe` 拉取（已是最新）与推送。

---
