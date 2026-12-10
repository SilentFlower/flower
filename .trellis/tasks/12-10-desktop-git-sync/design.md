# Design — Git 拉取、推送与分支切换

## 边界

- Main：`workspace-git.mjs` 负责所有 Git 命令与校验；`main.mjs` 负责会话归属、运行中判断、推送确认框、单个联网操作的互斥与取消。
- 渲染层：`ui/workspace-panel.js` 的 Git 页新增同步行、分支菜单、进行中与失败说明。`renderer.js` 从 `state` 推送算出当前工作区是否有会话在运行，交给面板。
- 不改提交、暂存、差异的既有行为；不改 `gitRepositories` 的返回结构。

## workspace-git.mjs

### 运行参数

`repository(workspace, signal, repo, { network = false } = {})`：

- 联网（`network`）：
  - `GIT_ALLOW_PROTOCOL=https:http:ssh:git`，Windows 本机与 WSL 前缀（`/usr/bin/env …`）两处同改；
  - 超时 300000 ms。
- 其他参数不变，联网时同样适用：
  - `core.hooksPath=/dev/null`；
  - 过滤器置空；
  - 去掉 `GIT_*` 环境变量；
  - `GIT_TERMINAL_PROMPT=0`；
  - `LC_ALL=C`，保证 stderr 为英文，便于分类。
- `run()` 失败时，把 `stderr` 挂在抛出的错误上（`error.output`），供联网操作和切换分支分类。既有调用方的提示文字不变。

### 同步状态

```js
export async function gitSync(workspace, signal, repo = "")
// → { branch: string|null, upstream: string|null, remote: string|null, remotes: number,
//     head, upstreamRemote, merge, ahead, behind, operation: null|"MERGE_HEAD"|"rebase-merge"|…,
//     lfs: boolean, program: string|null, outdated: boolean, localRemote: boolean, hook: string|null,
//     blocked: { pull: string, push: string, switch: string } }
```

- `branch`：`symbolic-ref --quiet --short HEAD`，失败为 null（不在分支上）。
- `upstream`、`ahead`、`behind`：沿用 `changes()` 的头部解析。
- 推送目标 `remote`，按以下顺序取第一个有值的：
  1. `branch.<b>.pushRemote`；
  2. `remote.pushDefault`；
  3. `branch.<b>.remote`；
  4. 有 `origin` 时为 `origin`；
  5. 只有一个远程时为该远程；
  6. 都没有时为 null。
- `operation`：沿用 `gitStateLocks` 的文件检查，值为找到的状态文件名（如 `MERGE_HEAD`）。`commitSnapshot` 与它共用 `pendingOperation()`。
- `lfs` 满足任一条件即为 true：
  - `<common-dir>/lfs` 存在；
  - 暂存区的根 `.gitattributes`（`cat-file -p :.gitattributes`）含 `filter=lfs`。
- `program`：`config --show-scope --get-regexp` 匹配下面的键，取第一个 scope 为 `local` 或 `worktree` 的键名：
  ```
  ^(core\.(sshcommand|gitproxy|askpass|alternaterefscommand)|credential\..*helper|remote\..*\.(uploadpack|receivepack)|gpg\.(.*\.)?program)$
  ```
  - 仓库级配置 `include` 进来的文件，scope 也算 `local`。
  - `gpg.*program`：仓库配置 `merge.verifySignatures=true` 时，快进会调用它校验上游提交的签名（Check-All FBK-001 实测）。只拦仓库级的程序键，不用 `-c merge.verifySignatures=false` 关掉校验，用户在全局开启的签名校验照常生效。
  - Git 早于 2.26 时不支持 `--show-scope`，此时 `outdated` 为 true，提示「Git 版本过旧（需要 2.26 以上）」。
- `blocked`：三项操作各自的停用原因，可用时为空串。界面直接显示这些文字，Main 执行前按同一结果拒绝，两处不会说法不一。
- `localRemote`：`remote get-url --push <remote>` 与 `remote get-url <upstream 的远程>` 中任一是本地路径或 `file://` 时为 true。判定规则：不含 `://`，且不是 `user@host:path` 形式。
- `hook`：仓库有推送前钩子时，返回相对仓库根的路径，否则为 null。
  - 钩子目录：取 `config --show-scope --get-all core.hooksPath` 中最后一个非 `command` scope 的值；没有时用 `rev-parse --git-common-dir` 下的 `hooks`。
  - 目录名为 `_`，且上级目录名为 `.husky` 时（husky 9），只认 `.husky/pre-push`。
  - 其他情况认 `<钩子目录>/pre-push`。

### 分支

```js
export async function gitBranches(workspace, signal, repo = "")
// → { current: string|null, local: [{ name, upstream }], remote: [{ name: "origin/x", remote, branch }], truncated }
```

- 读取：`for-each-ref --sort=-committerdate --format=%(refname)%00%(upstream:short)` 读 `refs/heads`、`refs/remotes`。
- 远程分支：去掉 `<远程>/HEAD`，也去掉本地已有同名分支的。
- 上限：每组最多 2000 个，超出置 `truncated`。

```js
export async function switchGitBranch(workspace, target, signal, repo = "")
// target: { kind: "local"|"remote"|"create", name } → { branch }
```

- `local`：`name` 必须在 `refs/heads` 中，执行 `switch --no-guess <name>`。
- `remote`：`name` 必须是 `refs/remotes` 中的 `<远程>/<分支>`。
  - 本地没有同名分支时，执行 `switch --no-guess -c <分支> --track <远程>/<分支>`；
  - 已有同名分支时，提示「本地已有同名分支，请从本地分支切换。」
- `create`：
  - 名称先经 `check-ref-format --branch` 校验，不能以 `-` 开头，也不能已存在；
  - 执行 `switch --no-guess -c <name>`。
- 前置检查：
  - `operation` 非空时拒绝；
  - `lfs` 为 true 时拒绝；
  - 目标为 `local`、`remote` 时，再查目标提交根 `.gitattributes`（`cat-file -p <提交>:.gitattributes`）是否含 `filter=lfs`，有则拒绝。
- 失败分类：stderr 含 `would be overwritten` 时，提示「切换会覆盖未提交的改动。请先提交，或在终端里储藏后再切换。」

### 拉取

```js
export async function pullGit(workspace, signal, repo = "")
// → { ok: true, status: "updated"|"current", commits, files } | { ok: false, reason, message, output }
```

1. 前置检查：
   - 必须在分支上，且有上游；
   - `operation` 为空；
   - `lfs`、`program`、`localRemote` 都不成立。
2. 获取：`fetch --no-recurse-submodules <上游的远程>`。
3. 计数：`rev-list --left-right --count HEAD...@{upstream}`。
   - 落后为 0：返回 `current`；
   - 领先、落后都大于 0：返回 `{ ok: false, reason: "diverged" }`。
4. 检查上游提交根 `.gitattributes` 是否含 `filter=lfs`。
5. 快进：`merge --ff-only --no-autostash --no-edit @{upstream}`。
   - `commits` 为落后数；
   - `files` 为 `diff --name-only <旧 HEAD> <新 HEAD>` 的行数。

### 推送

```js
export async function gitPushPreview(workspace, signal, repo = "")
// → { remote, url, branch, destination, setUpstream, total, subjects, hook, head }
export async function pushGit(workspace, expected, signal, repo = "")
// → { ok: true, remote, destination, total } | { ok: false, reason, message, output }
```

- 目标分支 `destination`：
  - `remote` 等于 `branch.<b>.remote` 且有 `branch.<b>.merge` 时，用 merge 引用；
  - 否则用 `refs/heads/<b>`。
  - 没有上游时 `setUpstream: true`。
- `url`：`remote get-url --push <remote>`，经 `redact()` 去掉 `scheme://user:pass@` 中的账号和密码。
- 提交清单：`log --format=%s -n 8 <范围>`，`total` 为 `rev-list --count <范围>`。
  - 远程跟踪引用存在时，范围是 `<remote>/<目标分支>..HEAD`；
  - 不存在时，范围是 `HEAD --not --remotes=<remote>`。
  - `total` 为 0、且不是首次推送时，提示「没有需要推送的提交。」
- `pushGit` 推送前核对：`HEAD` 必须仍等于 `expected.head`，分支、远程、目标都与确认时一致，否则提示「分支在确认期间发生变化，请刷新后重试。」
- 推送命令：`push --porcelain --no-verify --no-recurse-submodules <remote> <确认时的提交哈希>:<destination>`。
  - 推送的是确认时的提交，确认后分支又有新提交也不会带上。
  - 源是哈希时 `--set-upstream` 不生效，首次推送成功后写入 `branch.<b>.remote` 与 `branch.<b>.merge`。
- 拉取、推送、切换分支都另加 `-c submodule.recurse=false -c gc.auto=0 -c maintenance.auto=false -c push.gpgSign=false -c merge.autoStash=false`：不递归子模块、不在后台整理仓库、不签名、不自动储藏。
- 提交标题用 `log --no-show-signature`，文件数用 `diff --shortstat --no-ext-diff --no-textconv`，都不会调用仓库配置的程序。
- 失败时解析 `--porcelain` 输出中以 `!` 开头的行：
  - `[rejected] (fetch first)` 或 `(non-fast-forward)`：`reason: "behind"`；
  - `[remote rejected]`：`reason: "rejected"`。

### 失败分类与脱敏

```js
export function redact(text)            // scheme://user[:pass]@host → scheme://host
export function remoteFailure(error, signal) // → { ok: false, reason, message, output }；不是 Git 命令的错误原样抛出
```

| stderr 特征（`LC_ALL=C`） | reason | 提示 |
| --- | --- | --- |
| `Authentication failed`、`could not read Username`、`terminal prompts disabled`、`Permission denied (publickey`、`Host key verification failed`、`returned error: 401/403` | `auth` | 远程拒绝了登录。请先在终端里执行一次 git fetch 完成登录，Git 页会沿用保存的凭据。 |
| `Could not resolve host`、`Failed to connect`、`Connection refused`、`Connection timed out`、`unable to access` 且不是 401/403 | `network` | 连不上远程。请检查网络；Git 使用自己的代理设置（http.proxy）。 |
| `transport '…' not allowed` | `protocol` | Git 页只能连接 https、http、ssh 或 git 地址的远程，请在终端里操作。 |
| `Repository not found`、`repository '…' not found`、`does not appear to be a git repository`、`not exported` | `missing` | 远程找不到这个仓库，或你没有访问权限。 |
| `Not possible to fast-forward`、`diverging` | `diverged` | 本地和远程各有新提交，无法直接快进。请在终端里合并或变基。 |
| `would be overwritten` | `dirty` | 未提交的改动会被覆盖。请先提交，或在终端里储藏后再拉取。 |
| 超时（`error.killed` 且未取消） | `timeout` | Git 5 分钟没有完成。若需要输入口令或确认主机指纹，请在终端里执行一次。 |
| 已取消（`signal.aborted`） | `cancelled` | 已取消。 |
| 推送：`--porcelain` 输出中 `!` 行带 `[rejected]` | `behind` | 远程有你本地没有的提交，请先拉取。 |
| 推送：`!` 行带 `[remote rejected] (<原因>)` | `rejected` | 远程拒绝了这次推送（<原因>）。 |
| 其他 | `failed` | 沿用 run() 的错误文字。 |

`output`：取 `redact(stderr)` 的最后 20 行。

前置检查不通过时，直接抛出 Error（中文提示），不进入 `{ ok: false }`：

| 条件 | 提示 |
| --- | --- |
| 不在分支上 | 当前不在分支上，请先切换到一个分支。 |
| 没有上游（拉取） | 这个分支还没有上游，先推送一次。 |
| 没有远程 | 这个仓库没有远程。 |
| 分支没有上游、没有 origin、远程不止一个（推送目标无法确定；拉取同此） | 这个分支没有上游，仓库有多个远程。请在终端里推送一次并设上游（git push -u <远程> <分支>）。界面不出推送按钮 |
| 正在合并、变基等 | 仓库正在合并、变基或应用提交，请先在终端里完成。 |
| LFS | 这个仓库使用 Git LFS，Git 页不能拉取、推送或切换分支，请在终端里操作。 |
| `program` | 仓库的 Git 配置指定了会运行的程序（<键名>），请在终端里拉取和推送。 |
| `localRemote` | 远程是本机目录，Git 页不连接这类远程，请在终端里操作。 |

## main.mjs

- 运行判断：`workspaceBusy(workspaceId)`。
  - 遍历 `activeRequests`，按 `parent ?? session` 在 `workbench.sessions` 或 `workbench.sideChats` 中找到归属（侧边追问自带 `workspace`）。
  - 任一的 `workspace.id` 等于目标即为 true。
  - 排队中的请求也算。
- 处理器：

```js
handle("git-sync", (id, repo = "") => …)                // gitSync + busy
handle("git-branches", (id, repo = "") => …)
handle("git-switch", (id, target, repo = "") => …)       // serializeTaskChange；先查 busy
handle("git-pull", (id, repo = "") => …)                 // 先查 busy；获取后、快进前再查一次
handle("git-push", (id, repo = "") => …)                 // 预览 → 确认框 → pushGit；取消返回 undefined
handle("git-cancel", () => …)
```

- 互斥：同一时间只有一个 `gitNetwork`（`{ controller }`）。
  - 已有时提示「另一个 Git 联网操作正在进行。」；
  - `git-cancel` 调用 `controller.abort()`；
  - 取消落在联网之前的仓库检查或确认框期间时，`gitNetworkRun` 统一返回 `{ ok: false, reason: "cancelled" }`，不把 AbortError 抛给界面（Windows 上仓库检查较慢，实测会落在这里）；
  - 联网期间 `git-switch` 也拒绝。
- 信号：联网操作不使用 `workspaceSelection.signal`，切换会话不会中断推送；渲染层用 `revision` 丢弃旧结果。
- 不走 `serializeTaskChange`：拉取、推送可能持续几分钟，不能阻塞模型和权限修改。切换分支只在本机执行，按暂存的方式串行。
- 确认框：

```
message: 将 2 个提交推送到 origin/main（首次推送：将 feature/x 推送到 origin，并设为上游）
detail:
  仓库：<repo || 工作区名>
  远程：https://github.com/acme/app.git
  （空行）
  修复登录跳转
  更新说明
  还有 N 个提交
  （空行）
  不会运行仓库的推送前检查（.husky/pre-push）。
buttons: ["推送", "取消"]，defaultId 1，cancelId 1
```

## preload.cjs

```js
gitSync: (id, repo = "") => invoke("git-sync", id, repo),
gitBranches: (id, repo = "") => invoke("git-branches", id, repo),
gitSwitch: (id, target, repo = "") => invoke("git-switch", id, target, repo),
gitPull: (id, repo = "") => invoke("git-pull", id, repo),
gitPush: (id, repo = "") => invoke("git-push", id, repo),
gitCancel: () => invoke("git-cancel"),
```

## 界面

### 工具条

```
[git 图标 仓库名 ▾]  [分支图标 main ▾]  12 项变更                       [刷新]
```

- 仓库按钮只写仓库名；只有一个仓库时停用，与现状相同。
- 分支按钮新增（`#git-branch`），点开分支菜单（`#git-branch-menu`，popover）。
- 不在分支上时，分支按钮写「分离于 <短哈希>」。
- 「领先 · 落后」从工具条移到同步行，顺序沿用原来的「领先 N · 落后 M」。

### 同步行（`.git-sync-row`，提交框上方）

```
main → origin/main   领先 2 · 落后 1            [↓ 拉取] [↑ 推送]
Agent 正在这个工作区运行，结束后才能拉取或切换分支。
```

- 状态写法：
  - 没有上游：`main  还没有上游`，按钮为 `[↑ 推送到 origin]`；
  - 没有远程：`这个仓库没有远程`，没有按钮；
  - 不在分支上：`当前不在分支上`，没有按钮。
- 进行中：按钮换成「正在拉取…」或「正在推送…」和 `[取消]`，提交框和暂存按钮停用。
- 结果：成功时同步行下方显示一行结果（如「已拉取 1 个提交，更新了 3 个文件。」），列表重读。
- 失败：
  - 显示错误提示，下方 `<details>`「Git 输出」用等宽字体，最多 20 行；
  - `diverged` 和 `dirty` 附「打开终端」，切到终端页签。
- 停用原因按 R1 写在同步行第二行，用 `.feedback` 的普通字重。
- 窄于 400px 时，按钮只显示图标并保留 `aria-label`、`title`。

### 分支菜单

- 结构：popover 顶部是 `<input type="search">`（「筛选或新建分支」），下面是两组 `menuitemradio`：「本地分支」「远程分支」。
- 键盘：
  - 输入框里按 ↓ 进入列表；
  - 列表沿用 `menus.menuNavigation`；
  - 按 Esc 关闭。
- 筛选：不区分大小写的子串匹配，每组最多显示 50 项，超出时写「还有 N 个，输入名称筛选」。
- 新建：输入非空且没有完全同名的分支时，首项为「新建分支 <名称>」。
- 停用：Agent 运行中、LFS、正在合并时，切换与新建项设 `aria-disabled`，组标题下写原因。
- 结果：切换后关闭菜单、重读仓库清单与 Git 页，状态写「已切换到 <分支>」。

### 运行状态

- `renderer.js` 的 `update(state)` 算出当前会话所在工作区是否有运行中的会话或侧边追问，调用 `workspacePanel.setWorkspaceBusy(busy)`：
  - 会话：`state.sessions` 里 `workspaceId` 相同，且 `busy` 为真或 `indicator` 为 `running`、`approval`（含子代理运行中）的；
  - 侧边追问：`state.sideChats` 里 `busy` 且父会话在该工作区的。
- 面板只更新同步行按钮与分支菜单项的停用状态和原因文字，不重读 Git 页，免得打断正在写的提交说明。

### 图标

`index.html` 新增 `icon-branch`、`icon-pull`、`icon-push` 三个 symbol，线宽与现有图标一致。

## 兼容与回退

- 旧版本没有这些接口，资料目录不新增文件，不涉及迁移。
- WSL 仓库同样经 `wsl.exe` 运行。WSL 内 Git 早于 2.26 时，联网操作显示「Git 版本过旧」。
- 回退：去掉同步行与分支菜单即恢复原状。`GIT_ALLOW_PROTOCOL` 只在 `network` 时放开。

## 风险

- 凭据窗口：Windows 的 Git Credential Manager 在 `GIT_TERMINAL_PROMPT=0` 下应仍能弹图形登录窗口，私有桌面验收无法覆盖。
  - 处理：上线后由用户用真实远程验证一次。
  - 若被禁止，只能在终端里先登录；失败提示已给出这条路。
- SSH 口令与主机指纹：没有终端时，ssh 可能等待输入直到超时。
  - 处理：5 分钟超时，另有「取消」；超时提示引导到终端。
- 停用联网操作的情形：
  - 仓库级 `core.sshCommand`（如为单个仓库指定部署密钥）的仓库不能在 Git 页拉取、推送；
  - 本地路径或 `file://` 远程同样不能。
  - 这两种情况都是 D3 边界的推论，需在 Brief 中标明。
