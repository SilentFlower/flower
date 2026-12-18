# WSL 助手：批量读取与诊断

## Scenario: WSL 助手：WSL 工作区的批量读取与诊断

### 1. Scope / Trigger

- 触发：改动 `wsl-helper/`（Go）、`workbench/wsl-helper.mjs`，或 `file-tools.mjs` 的 `walkFiles` / `matchFiles`、`workspace.mjs` 的 `walkFiles` / `locatePath` / `listWorkspaceEntries` / `resolveMentionedPaths`、`skills.mjs` 的工作区技能扫描、Main 的 `wsl-acceleration` 与助手配置、worker 的 `init` 帧，或打包脚本中的 `resources/wsl`。
- 原因：Windows 侧经 `\\wsl.localhost\…`（9P）逐个访问 WSL 文件，每次 3～23 ms；扫描类操作一次要上千次。助手在发行版内一次做完一批，只返回目录列表与文件内容，判断逻辑仍在 Windows 侧，结果须与逐个访问逐项相同。

### 2. Signatures

```js
// workbench/wsl-helper.mjs（Main 与 worker 共用，不导入 workspace.mjs）
wslExe() / wslDistros() → string[] / wslHome(distro) → "\\\\wsl.localhost\\<发行版>\\<HOME>"
wslLocation(path) → { distro, linux } | undefined      // 只认 Windows 上的 \\wsl.localhost\ 与 \\wsl$\
wslBinaries(directory) → { amd64, arm64 }              // <目录>/flower-wsl-amd64、flower-wsl-arm64
createWslHelpers({ binaries, spawn?, start = 15000, location = wslLocation })
	→ { location, request(distro, op, args, signal?), batch(op, paths, extra?, signal?), status(), close() }
configureWslHelpers(options?) / wslHelpers() / wslBatch(op, paths, extra?, signal?) → results | undefined
listDirectories(directories, signal?) // AsyncGenerator：同一发行版一次 list，否则逐个 opendir（用到时才打开）
wslEntries(listing) // → 带 isFile / isDirectory / isSymbolicLink 的条目，供现有遍历代码复用
class WslUnavailable extends Error
// file-tools.mjs
matchFiles({ ..., literal? }) // 字面搜索时的关键字，助手据此先筛
// Main / preload
wslAcceleration() → [{ distro, state: "ready" | "starting" | "idle" | "failed", version?, arch?, reason? }]
// runtime-host.mjs：createRuntimeHost({ ..., wsl }) → init 帧带 { wsl: { amd64, arm64 } }
```

```text
# Go 助手协议：标准输入每行 { id, op, paths?, limit?, text?, contains?, fold? }，标准输出每行 { id, result } 或 { id, error }
hello                    → { version, arch }
list    paths            → [{ entries: [{ name, type, size, mtimeMs }], skipped?, dev, ino } | { error }]
read    paths, limit     → [{ size, mtimeMs, data(base64) } | { error }]，可选 text / contains / fold
resolve paths            → [{ real, type, dev, ino } | { error }]
# type：file | directory | symlink | other（lstat，不跟随链接）；dev、ino 为十进制文字
# error：ENOENT ENOTDIR EACCES EPERM ELOOP EISDIR、not-absolute、not-file、too-large、binary、no-match，或系统错误原文
# 整个请求的 error：bad-request（JSON 无效或 read 缺 limit）、unknown-op
```

### 3. Contracts

- 进程：
  - `wsl.exe --distribution <发行版> --exec /bin/sh -c <脚本> sh <amd64 的 Windows 路径> <arm64 的 Windows 路径>`，脚本按 `uname -m` 选程序、`wslpath -u` 换成 Linux 路径后 `exec`；环境带 `WSL_UTF8=1`。
  - 启动前 `access` 两个程序；15 秒内 `hello` 不回即结束进程。
  - 启动失败记原因，60 秒内同一发行版直接抛 `WslUnavailable`，不反复拉起；之后的请求重新尝试。
  - 运行中退出（空闲退出、被结束）时，进行中的请求以 `WslUnavailable` 失败，`request` 重新启动并重试一次。
  - 助手空闲（没有进行中的请求）5 分钟或标准输入关闭即退出；Main 与 worker 各一个实例，进程退出时随之退出。
- 程序位置：安装包 `resources/wsl/`（`process.resourcesPath`）；开发环境 `wsl-helper/bin/`（`npm run build:wsl-helper -w @flower-ai/flower-desktop`，gitignore）。只在 Windows 上 `configureWslHelpers`。
- `batch` 只在全部路径属于同一发行版时请求；助手不可用或出任何错误时返回 `undefined`（取消信号已触发时抛出取消原因），调用方照原样逐个访问。
- 接入点（WSL 工作区且助手可用时）：

| 位置 | 做法 | 与逐个访问保持一致的规则 |
| --- | --- | --- |
| `file-tools.mjs` / `workspace.mjs` 的 `walkFiles` | 逐层 `listDirectories`：一层一次 `list` | 层内按原队列顺序处理，预算、跳过规则与截断点不变 |
| `matchFiles` | 每 16 个文件一次 `read`（`limit` 2 MiB、`text: true`） | 没有 `data` 的项（超限、非普通文件、`binary`、`no-match`、读取失败）跳过，与 `decodeText` / 逐行匹配跳过的相同 |
| 右栏全文搜索 | `literal` 为关键字（正则模式为空） | 区分大小写时一律先筛；忽略大小写时只在关键字全为可见 ASCII 与汉字、假名、谚文、CJK 标点时先筛（JS 非 u 模式的 `i` 只让 ASCII 字母互相匹配） |
| `locatePath`（`workspaceDirectory`、`workspaceEntryPath`） | `checkRoot`（UNC）后一次 `resolve` | `real` 须与请求的 Linux 路径完全相同、类型相符；`ENOENT` / `ENOTDIR` 报「文件不存在或已被移动」；其余不符照常 `locate`，错误相同 |
| `listWorkspaceEntries` | `checkRoot` + `resolve` + `list` + `checkRoot` | `list` 的 `dev`、`ino` 须与 `resolve` 相同（中途没被换掉）；列出后再核对一次根目录身份，被换掉时报「工作区位置已变化，请重新选择」，与逐个访问列出后再 `locate` 一致；其余不符照常两次 `locate` 加 `opendir` |
| `resolveMentionedPaths` | 候选路径一次 `resolve` | 同 `locatePath` 的文件规则，按原顺序取前 20 个 |
| `skills.mjs` 工作区技能 | 技能目录与各技能文件夹各一次 `list` 作签名，变化时一次 `read`（256 KiB） | `SKILL.md`：`ENOENT` 跳过，空文件、超限、链接、非 UTF-8 报「技能文件须为不超过 256 KiB 的普通 UTF-8 文本。」 |

- 助手的 `binary` 与 `decodeText` 相同：没有 `EF BB BF` / `FF FE` 开头且前 8000 字节有 NUL。`no-match` 只对合法 UTF-8 下结论（`FF FE` 开头不是合法 UTF-8），`fold` 只折叠 ASCII。
- 写入类操作（编辑、保存、新建、改名、删除、工具写文件）、单个文件的预览与读取、Git 都不走助手。
- 诊断：Main 的 `wsl-acceleration` 用 `wslDistros()` 加 Main 助手的 `status()`，不主动启动发行版。设置 › 诊断「WSL 加速」（`#diagnostics-wsl`，没装 WSL 时隐藏）每个发行版一行：
  - `ready` 或带版本的 `idle`：「已启用」，提示「助手 <版本> · <架构>」；后者另写「空闲时已退出，下次使用时自动启动」；
  - `starting`：「正在启动」；
  - 没有版本的 `idle`：「尚未使用」；
  - `failed`：「不可用」，提示为原因加「现已退回逐个读取，结果相同但较慢。」。
  - 进入页面时先显示上次的行，读到新状态再替换。
- 打包：`package-windows.mjs` 调 `buildWslHelper(<resources>/wsl, version)`（`CGO_ENABLED=0 GOOS=linux`，`-trimpath -buildvcs=false -ldflags "-s -w -X main.version=<版本>"`）；`release-windows.mjs` 要求载荷含两个程序；发版流水线两个 Windows 作业装 Go（`actions/setup-go`，`go-version-file: apps/desktop/wsl-helper/go.mod`）。macOS 不带。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 找不到 Go 或低于 1.22 | 打包报「编译 WSL 助手需要 Go 1.22 以上…」，不生成载荷 |
| 载荷缺 `resources/wsl/flower-wsl-*` | `release-windows.mjs` 报「版本载荷缺少完整文件 …」 |
| 安装目录里没有程序 | `failed`：「没有找到 WSL 助手程序，安装包可能不完整，请重新安装 Flower。」 |
| 架构不是 x86_64 / arm64（退出码 90） | 「这个发行版的处理器架构不受支持…」 |
| `wslpath` 失败（91）/ 看不到安装目录（92） | 指向 `/etc/wsl.conf` 的 `[automount]`，改后 `wsl --shutdown` |
| 程序不能执行（126） | 「Windows 盘以 noexec 挂载…」 |
| 其他退出 | 「发行版无法启动 WSL 助手：<wsl.exe 或 sh 的输出>」或带退出码 |
| 15 秒没有握手 | 「WSL 助手 15 秒内没有响应，发行版可能启动过慢或卡住。」 |
| 上述任一 | 60 秒内直接视为不可用；所有接入点退回逐个访问 |

### 5. Scenarios and Examples

- Normal：用户的 flower 工作区（2108 个可搜索文件）在 Windows 上：点开会话 0.26～0.34 秒（原 6～10 秒），首次「/」技能 0.38 秒，文件树一层 30～40 ms，右栏全文搜索 0.34 秒（原 4.8 秒以上；逐个访问现已用满 15 秒上限）。
- Base：助手不可用时功能照常，结果与经助手相同，只是慢；诊断页写明原因。
- Incorrect use：忽略大小写时对任意关键字按字节先筛。「äöü」在 JS 的 `i` 下匹配「ÄÖÜ」，按字节比较漏掉，搜索结果少了文件。
- Correct handling：只在关键字全为可见 ASCII 或没有大小写的文字时按字节比较，只折叠 ASCII；GBK、UTF-16 等非 UTF-8 文件一律传回。
- Incorrect use：拿助手的 `dev`、`ino` 与 Windows 侧 `stat` 的结果比，判断目录有没有被换掉。两边编号不同，永远不等。
- Correct handling：根目录身份经 UNC `checkRoot`；目录前后是否同一个，用助手 `resolve` 与 `list` 各自的 `dev`、`ino` 比。
- Incorrect use：文件树快路径只在列目录之前 `checkRoot`。根目录在列出期间被换成同一路径下的另一个真实目录时，助手前后结果一致，照常返回别的目录的条目。
- Correct handling：列出之后再 `checkRoot` 一次（UNC 约 27 ms，文件树一层仍在 60～80 ms）。
- Incorrect use：把逐个访问换成整层 `readdir` 并行。WSL 以外的工作区多读不需要的目录，遍历到上限时也比原来慢。
- Correct handling：`listDirectories` 只在 WSL 时整层请求，其余仍逐个 `opendir`。

### 6. Tests Required

- `wsl-helper/main_test.go`（`go vet`、`go test -race`）：`hello`；`list` 的类型（链接、管道为 `other`）、非 UTF-8 名称计数、错误代号；`read` 拒绝链接、管道（不阻塞）、目录与超限，`binary` / `no-match` 的判定与 BOM、GBK、UTF-16；`resolve` 与 `list` 的 `dev`、`ino` 一致；坏请求、未知操作、50 个并发请求、空闲退出、输入关闭退出。
- `testing/wsl-helper.test.mjs`（本机编译的助手代替 `wsl.exe`，没有 Go 时跳过）：握手与并发、`status`；空闲退出与被结束后自动重启；退出码 91 的原因与 60 秒冷却（不再启动）、`wsl.exe` 输出写进原因、没有程序时不启动；握手超时结束进程；取消抛取消原因；跨发行版不批量；`wslLocation` 的写法。
- `testing/wsl-parity.test.mjs`（同一目录分别逐个访问与经助手，结果 `deepEqual`）：右栏搜索（字面、ASCII 忽略大小写、区分大小写、德文字母、正则）、`search_files`、`find_files`；21000 个文件时遍历与搜索的截断点；@ 补全遍历、文件树、回复路径核对；`workspaceDirectory` / `workspaceEntryPath` / `listWorkspaceEntries` 的结果与报错；工作区技能清单；文件树经助手列出期间根目录被换掉时报「工作区位置已变化」。
- Windows `verify-wsl-accel-windows.mjs`：见 windows-verification.md「WSL 加速」。

---
