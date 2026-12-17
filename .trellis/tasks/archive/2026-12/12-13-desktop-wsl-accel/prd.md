# WSL 工作区提速与选择

## Goal

在 WSL 工作区里用 Flower 和本地目录一样顺手：
- 点开会话、搜索、展开文件树、读技能都在 1 秒内；
- 选 WSL 目录作为工作区不用再去对话框里找。

## Background

- 来源（2026-12-13～14 用户反馈）：
  - WSL 工作区「确实卡卡的」；
  - 点开 WSL 会话「很慢很卡」，截图停在「正在读取会话…」；
  - 选择工作区时 WSL 目录不好选：对话框从本地目录打开时，左栏不展开「Linux」和盘符。
- 根因：Windows 侧 Node 经 `\\wsl.localhost\<发行版>\…`（9P）逐个访问 WSL 文件。
  - 单次访问 3～23 ms：`realpath` 根目录约 23 ms，`stat` 约 4 ms。
  - 扫描类操作一次要成百上千次，而且反复执行。
- Git 页已经经 `wsl.exe --distribution <发行版> --exec /usr/bin/git` 在 WSL 内执行（`workspace-git.mjs:53-66`）；@ 补全与提及解析在 Git 仓库里用 `trackedFiles`（`git ls-files`），已经不慢。
- 慢的位置（实测：用户的 Ubuntu，`/root/project/flower`，24 个技能，556 个可搜索文件）：

| 场景 | 现状代码 | 现在 |
| --- | --- | --- |
| 点开 WSL 会话 | 运行时每次访问会话（读历史、算上下文用量、发消息）都重新组装工具，`worker.mjs:801` 的 `skills.tools(workspace)` 重扫技能；`skills.mjs:357` 的 `projectSkills` 对每个技能调用 `workspaceDirectory`（每次 `checkRoot` 并 `realpath`）再读 `SKILL.md`。这些调用和 `select-session` 都在 `serializeTaskChange` 串行队列里 | 6～10 秒：`context-usage` 约 2.6 秒，`history` 排在其后自身约 2.5 秒。本地工作区 0.13 秒 |
| 「/」菜单、技能页读技能 | 同上（`composer-skills`） | 约 2.5 秒 |
| 右栏全文搜索、模型 `search_files` / `find_files` | `file-tools.mjs:400-500` 的 `walkFiles` / `matchFiles`：广度优先 `opendir`，逐个 `stat` + `readFile` | 4.8 秒 |
| 非 Git 目录的 @ 补全、提及解析 | `workspace.mjs:373` 的 `walkFiles` | 遍历 2691 项约 3.1 秒 |
| 右栏文件树展开一层 | `workspace.mjs:638` 的 `listWorkspaceEntries`：两次 `locate` 加 `opendir` | 0.1～0.4 秒 |
| 回复里的路径变成链接 | `resolve-reply-paths`（`main.mjs:3230`）逐个 `locate` | 约 0.8 秒，不挡显示 |

- WSL 内常驻助手实测（`D:\FlowerSidebar-QA\wsl-resident`、`/tmp/wsl-go-proto`）：

| 操作 | UNC 逐个访问 | 每次启动 `wsl.exe` | 常驻助手（python3 / Go 静态程序） |
| --- | --- | --- | --- |
| 启动 | — | 每次约 0.15 秒 | 首次约 0.12 秒 |
| 读一层目录（62 项，含 stat） | 401 ms | 151 ms | 0.7～0.8 ms |
| 全文搜索 556 个文件（12.3 MB） | 4.8 秒 | `grep` 0.16 秒 | 整批传回、Windows 侧匹配 0.21 秒；WSL 内先筛 0.015～0.03 秒 |

- Go 静态程序原型：
  - linux/amd64 1.7 MB（gzip 0.8 MB），linux/arm64 1.8 MB；`CGO_ENABLED=0`，不依赖发行版里的任何程序；
  - 放在 Windows 盘上，可直接经 `wsl.exe --exec /mnt/d/…` 运行。
- 工具链：本机有 Go 1.22；Windows 发版在 `windows-2022` runner 上执行 `package-windows.mjs`（`desktop-release.yml:53`、`:108`），可加 `actions/setup-go`。
- 用户机器上的 node 由 nvm 安装，只有交互式 bash 能找到，`wsl.exe --exec` 找不到。
- 发行版列表：`wsl.exe --list --quiet`（UTF-16LE）；用户机器上只有 `ubuntu`。
- 已做的原型（未提交，归入本任务）：
  - `main.mjs` 的 `wsl-distros` 与 `choose-workspace({ wsl })`；`preload.cjs` 的接口；
  - `workspace.mjs` 的 `wslDistros` / `wslHome`；
  - `renderer.js` 首页工作区菜单的「选择 WSL 文件夹…」；
  - Windows 上核对：菜单第一次打开即列出，对话框从 `\\wsl.localhost\ubuntu\root` 打开，选回 flower 进入草稿（`D:\FlowerSidebar-QA\wsl-pick-check`）。

## Decisions

- D1 WSL 工作区必须加速，不接受「缺依赖就退回慢速」作为常规体验（2026-12-14 用户）。
- D2 0.1.13 等本任务完成后，与「/」菜单、钉钉推送一起发布（2026-12-14 用户；父任务 D3）。
- D3 加速方式：Flower 自带 WSL 助手，用 Go 编译为静态 Linux 程序随安装包分发，WSL 里不需要安装任何东西（2026-12-14 用户确认）。
  - 放弃 python3：依赖发行版自带。
  - 放弃每次启动 `wsl.exe` 调 `find` / `grep`：每次 0.15 秒。
  - 放弃打包 Linux 版 Node：约多 40 MB。
- D4 选择 WSL 目录：首页工作区菜单加「选择 WSL 文件夹…」，打开系统文件夹对话框，起点为该发行版默认用户的主目录（2026-12-14 用户确认）。
  - 只有一个发行版时不写名称，多个时每个发行版一项「选择 WSL 文件夹（名称）…」；没装 WSL 时不显示。
  - 本机装了 WSL 时，一个工作区都没有也先弹出菜单（只有「选择其他文件夹…」与 WSL 项）；没装 WSL 时仍直接打开对话框。
  - 添加附加目录的两个入口不变：它们从当前工作区位置打开，WSL 工作区本来就在 WSL 里。
- D5 助手不可用时：
  - 例如 `/etc/wsl.conf` 关闭了 Windows 盘自动挂载或以 `noexec` 挂载，或发行版启动失败（实施时按启动方式确认：助手由 Windows 侧经 `wsl.exe` 启动，不经 Windows 互操作，关闭互操作不影响；未在关闭互操作的发行版上实测）。
  - 这时退回逐个访问，保证功能可用。
  - 设置 › 诊断显示 WSL 加速状态和原因，不悄悄变慢。

## Requirements

- R1 点开 WSL 会话不再重扫技能：
  - 技能目录按工作区缓存，以技能文件夹与 `SKILL.md` 的修改时间、大小作为签名，签名不变时复用。
  - 技能页增删、启停、编辑后立即失效。
  - 本地工作区同样生效。
- R2 WSL 助手（每个发行版一个，按需启动）：
  - 只读原语：列目录（不跟随链接，带类型、大小、修改时间、设备号与 inode）、批量列目录、批量读文件（大小上限，拒绝链接与非普通文件）。
  - 请求带编号，可并发；空闲 5 分钟自动退出（不长期占住 WSL 虚拟机）；退出或出错后下次请求重新启动。
  - 支持 linux/amd64 与 linux/arm64。
- R3 以下操作在 WSL 工作区改走助手，其余逻辑（工作区边界、链接与凭据位置、`.gitignore` 子集规则、数量与时间上限、编码识别、JS 正则逐行匹配）仍在 Windows 侧执行，结果与现在一致：
  - 右栏全文搜索与模型 `search_files`、`find_files`；
  - 非 Git 目录的 @ 补全与提及解析遍历；
  - 技能扫描（工作区 `.claude/skills`）；
  - 右栏文件树读目录；
  - `resolve-reply-paths` 的路径检查。
- R4 写入类操作（编辑、保存、新建、重命名、删除、工具写文件）仍经 UNC，行为不变。
- R5 选择 WSL 目录按 D4。
- R6 设置 › 诊断显示每个 WSL 发行版的加速状态：
  - 可用：版本与架构；
  - 不可用：原因与改法（例如「在 /etc/wsl.conf 打开 interop」）。
- R7 打包：
  - `package-windows.mjs` 编译助手放入 `resources/wsl/`；
  - Windows 发版流水线安装 Go；
  - 本地 Desktop 验证加 `go vet`、`go test`。
  - macOS 包不带助手。

## Acceptance Criteria

- [ ] 用户资料副本、WSL 工作区 flower：
  - 依次点开 3 个会话，每个点开到显示 ≤ 0.5 秒（现在 6～10 秒）；
  - 不再出现 `context-usage` 2 秒级耗时。
- [ ] WSL 工作区上的速度（现在 → 目标）：
  - 右栏全文搜索：4.8 秒 → ≤ 0.5 秒；
  - 首次「/」菜单技能：约 2.5 秒 → ≤ 0.5 秒；
  - 文件树展开一层：≤ 100 ms（目录身份核对仍走 UNC，见 design.md「取舍」）；
  - 非 Git 目录 @ 补全首次 ≤ 0.5 秒。
- [ ] 同一组查询分别走助手与逐个访问，搜索、遍历、技能清单、文件树结果逐项一致。测试数据包含：
  - 隐藏条目、`node_modules`、链接、`.gitignore` 规则；
  - 大于 2 MiB 的文件，GBK、UTF-16 文件。
- [ ] 本地工作区的行为与耗时不变。
- [ ] 让助手无法启动（改名或模拟启动失败）时：功能照常（变慢），诊断页写明原因；恢复后下次请求重新启用。
- [ ] 首页工作区菜单：
  - 装了 WSL 时有「选择 WSL 文件夹…」，对话框从 WSL 主目录打开，选回目录进入草稿；
  - 没有工作区时也先出菜单；
  - macOS、未装 WSL 时不出现。
  - 依赖「点一下直接打开对话框」的 Windows 验收脚本改为兼容菜单。
- [ ] Desktop 全量测试、`go vet`、`go test`、构建、类型检查、`biome check apps/desktop packages` 通过；Windows 候选包完成新验收，并回归技能、右栏、搜索、自动化相关脚本。

## Out of Scope

- 读写单个文件（预览、编辑、保存）的提速：单次访问，差距不明显。
- WSL 里命令的执行方式（已经经 `wsl.exe` 在 WSL 内执行）。
- Linux、macOS 上的行为。
