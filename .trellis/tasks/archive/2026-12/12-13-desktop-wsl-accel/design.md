# 设计：WSL 工作区提速与选择

## 总体

- 三层：
  1. 技能目录缓存：少做。
  2. WSL 助手：在 WSL 里一次做完。
  3. 逐个访问：兜底。
- 助手只提供只读原语，判断逻辑全部留在 Windows 侧现有代码里：
  - 工作区边界、链接与凭据位置、`.gitignore` 子集规则；
  - 数量与时间上限、编码识别、JS 正则。
  - 这样结果与现在一致，也不必在 Go 里重写一遍规则。
- 写入类操作不变，仍经 UNC。

## 1. 技能目录缓存（`skills.mjs`）

- `projectSkills(workspace, disabled)` 拆成两步：
  - 扫描：读 `.claude/skills` 下的文件夹与 `SKILL.md`，解析出条目，不含启用状态；
  - 组装：按 `disabled` 标出启用状态。
- 扫描结果按 `workspace.id` 缓存在 `createSkills` 实例里，带签名。
  - 签名：`.claude/skills` 下各子目录名（排序），以及各自 `SKILL.md` 的 `mtimeMs`、`size`；没有该目录时签名为空。
  - 每次 `catalog` 先算签名（一次列目录，加每个 `SKILL.md` 一次 `lstat`；WSL 上走助手，一次请求），相同就复用解析结果。
  - 用户在技能页编辑、增删技能文件夹，或模型直接改 `SKILL.md`，都会改变签名，下一次读取即重扫。
- `catalog` 里每次的 `checkRoot(workspace)` 保留：工作区身份核对约 27 ms，不影响体验。
- Main 与 worker 各有一个 `createSkills` 实例、各自缓存；靠签名判断失效，不需要跨进程通知。

## 2. WSL 助手（`apps/desktop/wsl-helper/`，Go）

- Go 模块 `flower-wsl`，只用标准库。
  - 编译参数：`CGO_ENABLED=0`、`-trimpath -ldflags "-s -w -X main.version=<应用版本>"`。
  - 产物：`flower-wsl-amd64`、`flower-wsl-arm64`。
- 协议：stdin 每行一个 JSON 请求 `{ id, op, ... }`；stdout 每行一个响应 `{ id, result }` 或 `{ id, error }`。
  - 每个请求一个 goroutine，写 stdout 加锁。
  - stdin 关闭即退出；空闲 5 分钟（没有进行中的请求）自动退出，以免长期占住 WSL 虚拟机。
- 原语（路径都是 Linux 绝对路径，助手不做权限裁决）：

| op | 参数 | 结果 |
| --- | --- | --- |
| `hello` | — | `{ version, arch }` |
| `list` | `paths: string[]` | 每个路径 `{ entries: [{ name, type, size, mtimeMs }], skipped?, dev, ino }` 或 `{ error }`。`type` 为 `file` / `directory` / `symlink` / `other`，按 lstat 判断，不跟随链接；不是合法 UTF-8 的名称跳过并计数；`dev`、`ino` 为目录自身的（十进制文字） |
| `read` | `paths: string[]`, `limit`，可选 `text`、`contains`、`fold` | 每个路径 `{ size, mtimeMs, data }`（base64），或 `{ error: "too-large" / "not-file" / "binary" / "no-match" / <系统错误> }`。以 `O_NOFOLLOW` 打开，打开后 fstat 必须是同一个普通文件。`text` 时按 `decodeText` 的规则认定的二进制不传内容；`contains` 时合法 UTF-8 文件里找不到该文字（`fold` 只折叠 ASCII）的不传内容 |
| `resolve` | `paths: string[]` | 每个路径 `{ real, type, dev, ino }`（`filepath.EvalSymlinks` 加 lstat）或 `{ error }` |

## 3. Windows 侧客户端（`workbench/wsl-helper.mjs`）

```js
wslLocation(path)       // \\wsl.localhost\<发行版>\… 或 \\wsl$\… → { distro, linux }；其他路径或非 Windows → undefined
createWslHelpers({ binaries, spawn?, start? = 15000 })
  .request(distro, op, args, signal?)   // → 结果；助手不可用时抛出 WslUnavailable（调用方退回逐个访问）
  .status()                              // → [{ distro, state: "ready" | "failed" | "idle", version?, arch?, reason? }]
  .close()
wslHelpers()            // 进程内单例：Main 用 process.resourcesPath，worker 用 init 帧带来的路径
```

- 启动：`wsl.exe --distribution <发行版> --exec /bin/sh -c <脚本> sh <amd64 的 Windows 路径> <arm64 的 Windows 路径>`。
  - 脚本：先按 `uname -m` 选择对应架构的程序，再用 `wslpath -u` 换成 Linux 路径，最后 `exec` 启动。
  - 这样不假定 Windows 盘挂在 `/mnt`。
- 启动后先发 `hello`，15 秒内没有回应即判定失败（发行版冷启动要几秒）。
  - 失败时记录原因，60 秒内不再尝试，期间直接抛 `WslUnavailable`。
  - 失败原因按退出码、输出归类（实施时按启动方式确认：助手由 Windows 侧经 `wsl.exe` 启动，不经 Windows 互操作，关闭互操作不影响；未在关闭互操作的发行版上实测）：
    - 架构不支持（脚本退出码 90）；
    - 关闭了 Windows 盘自动挂载（`wslpath` 失败 91，或看不到安装目录 92）；
    - Windows 盘以 `noexec` 挂载（126）；
    - 其他（没有这个发行版等），带 `wsl.exe` 或 sh 的输出；
    - 超时。
- 助手空闲退出或崩溃：进行中的请求以 `WslUnavailable` 失败；下一次请求重新启动。
- 安装包里找不到程序时（开发环境未编译），状态为 failed，原因「没有找到 WSL 助手程序」。

## 4. 接入点

- 统一形态：WSL 工作区且助手可用时走助手；`WslUnavailable` 时退回原来的逐个访问。
- 两条路径共用同一套判断代码，只替换「列目录」「读文件」「解析路径」三个动作。

| 位置 | 现在 | 改为 |
| --- | --- | --- |
| `file-tools.mjs` 的 `walkFiles` | 队列逐个 `opendir` | 按广度优先逐层：同一层的目录一次 `list`，按原队列顺序处理结果。预算、`skippedNames`、`.gitignore`、凭据位置判断不变，遍历顺序与数量上限的截断点与逐个访问相同 |
| `file-tools.mjs` 的 `matchFiles` | 每 16 个文件一批，各自 `stat` + `readFile` | 每批一次 `read`（上限 `searchFileLimit`，`text: true`；右栏字面搜索另带 `contains`），没有内容的项跳过；之后照旧 `decodeText` 和逐行匹配 |
| `workspace-files.mjs` 的 `searchWorkspace` | 正文搜索完再取文件名清单 | 文件名清单（WSL 要经 `wsl.exe` 调 Git）与正文搜索同时进行（实施时补充） |
| `workspace-git.mjs` 的 `trackedFiles` | 先读过滤器配置再 `ls-files` | `ls-files` 不调用过滤器，省去这次读取：WSL 工作区每条 Git 命令要启动一次 `wsl.exe`，约 0.2 秒（实施时补充） |
| `workspace.mjs` 的 `walkFiles` | 同上 | 同 `file-tools.mjs` 的逐层 `list` |
| `workspace.mjs` 的 `listWorkspaceEntries` | 两次 `locate` 加 `opendir` | `checkRoot`（UNC，核对根目录身份）+ 一次 `resolve` + 一次 `list` + 再 `checkRoot`：`real` 等于请求路径、类型为目录，`list` 与 `resolve` 的 `dev`、`ino` 相同（中途没被换掉），列出后根目录身份不变（Check-All FBK-001）；任何一步不符照常两次 `locate` 加 `opendir`（实施时调整：两次 `locate` 经 UNC 约 110 ms，超出 100 ms 目标） |
| `workspace.mjs` 的 `workspaceDirectory`、`workspaceEntryPath` | `locate`（UNC 约 54 ms） | `locatePath`：`checkRoot` + 一次 `resolve`，规则同上；`ENOENT`/`ENOTDIR` 报「文件不存在或已被移动」，其余不符照常 `locate`。技能目录与 FLOWER.md 每次组装工具都要解析（实施时补充） |
| `workspace.mjs` 的 `resolveMentionedPaths` | 逐个 `locate` | 根目录 `checkRoot` 一次，候选路径一次 `resolve`：`real` 必须等于请求路径且在根目录内、类型为文件，与 `locate` 的规则相同 |
| `skills.mjs` 的扫描与签名 | 逐个 `workspaceDirectory` 加读 `SKILL.md` | 基础目录 `workspaceDirectory` 一次；子目录一次 `list`（链接跳过，与 `locate` 拒绝链接一致）；`SKILL.md` 一次 `read`（256 KiB，UTF-8 校验沿用 `readBoundedText` 的规则） |

- 助手返回的条目包装成与 `Dirent` 相同的 `isFile()` / `isDirectory()` / `isSymbolicLink()`，让现有判断原样复用。
- worker：
  - Main 在 `init` 帧里带上两个程序的路径；
  - worker 里的 `search_files`、`find_files`、技能扫描用 worker 自己的助手实例；
  - 进程退出时 stdin 关闭，助手随之退出。

## 5. 选择 WSL 目录（已有原型，补完）

- Main：
  - `wsl-distros` 读 `wsl.exe --list --quiet`（UTF-16LE），只保留 `[\w.-]+` 的名称；
  - `choose-workspace({ wsl })` 先核对名称在列表里，再用 `wslHome` 取默认用户主目录（`printenv HOME`）作为对话框起点，取不到时用发行版根目录。
- 渲染层：
  - 状态首次 `ready` 时读一次发行版，每次打开工作区菜单后台重读，有变化且菜单还开着时重绘；
  - `openWorkspaceMenu` 在「没有工作区且没有发行版」时才直接打开对话框。
- 依赖「点工作区标签直接打开对话框」的 Windows 脚本：改用共用的 `testing/workspace-chip.mjs` 的 `chooseFolder(page)`，点标签后如果出现菜单，就点「选择其他文件夹…」。共 15 个（`verify-right-panel-windows.mjs` 原本就处理菜单，不改）。

## 6. 诊断页

- 设置 › 诊断加「WSL 加速」一组：
  - Main 的 `wsl-acceleration` 接口返回 `wslDistros()` 与 Main 助手的 `status()`；
  - 每个发行版一行：已启用（版本、架构；空闲退出后注明下次自动启动）/ 正在启动 / 尚未使用 / 不可用（原因与改法）。
- 打开诊断页不主动启动发行版。

## 7. 打包与流水线

- `package-windows.mjs`：在组装 `resources` 时运行 `go build` 两次，输出到 `resources/wsl/`。
  - 找不到 `go` 时报错「打包需要 Go 1.22 以上」，不静默跳过。
- `desktop-release.yml` 的两个 Windows 作业在打包前加 `actions/setup-go`（固定提交哈希，Go 1.22）。
- 更新载荷：核对便携版更新（`portable-update-install.mjs`）与安装包包含 `resources/wsl/`。
- 开发环境：`npm run build:wsl-helper -w @flower-ai/flower-desktop` 编译到 `wsl-helper/bin/`（gitignore），`wslHelpers()` 在未打包时从这里找。
- macOS 打包不编译、不携带。

## 取舍

- 选 Go 而不是 C 或 Rust：标准库就有 JSON、目录遍历和交叉编译，静态程序 1.7 MB，代码量最小。
- 不在助手里实现 `.gitignore`、正则与编码识别：两套实现容易不一致；把内容整批传回 Windows 侧匹配，556 个文件只要 0.21 秒。
- 不在助手里做正则匹配：结果会依赖两种正则引擎。
- 但助手按字节筛掉必然用不上的内容（实施时调整）：用户的 flower 仓库实测 2108 个可搜索文件、约 22 MB（规划时的 556 个、12.3 MB 已过时），整批传回再匹配在 Windows 上要 1.4 秒。
  - `text`：按 `decodeText` 的规则认定的二进制（字体、图片等）不传内容，判定与 `decodeText` 完全相同。
  - `contains`：只用于右栏字面搜索。区分大小写时一律先筛；忽略大小写时只在关键字全为可见 ASCII 与汉字、假名、谚文、CJK 标点时先筛，并且只对合法 UTF-8 文件下结论。JS 正则（非 u 模式）的 `i` 只让 ASCII 字母互相匹配，这些文字没有大小写，按字节比较（只折叠 ASCII）与正则结果一致，不会漏掉；GBK、UTF-16 一律传回由 Windows 侧解码判断。
  - 正则搜索（含模型的 `search_files`）只有 `text` 筛选。
  - 效果：传回的数据从约 30 MB 降到 0.9 MB，Windows 上右栏搜索 0.27～0.48 秒；正则搜索约 0.45 秒。
- 目录身份核对（`checkRoot`、`locate`）仍走 UNC：
  - UNC 与 Linux 上的设备号不同，无法用助手的结果核对已保存的身份；
  - 每次约 27 ms，可以接受。
  - 文件树展开一层因此约 60～100 ms，验收目标按 ≤ 100 ms 计。
- 空闲 5 分钟退出：
  - 常驻助手会让 WSL 虚拟机保持运行，退出后虚拟机可按 WSL 的空闲规则停止；
  - 代价是隔久了第一次操作多约 0.12 秒的启动时间。

## 兼容与回滚

- 助手不可用时全部退回逐个访问，与 0.1.12 行为相同。
- 回滚：去掉 `wsl-helper.mjs` 的接入点即恢复原路径；技能缓存可单独保留。
- `notify-channels.json`、会话记录等存储不变。
