# 实施计划：WSL 工作区提速与选择

## 顺序（每步完成后跑本地验证，第 1、4、6 步后各打一次候选包实测）

1. 技能目录缓存（`skills.mjs`）：
   - `projectSkills` 拆为扫描与组装；
   - 按 `workspace.id` 缓存扫描结果，以签名判断失效；
   - 单测覆盖：
     - 第二次读取不再读 `SKILL.md`；
     - 改 `SKILL.md` 内容、增删技能文件夹、改启停后结果更新；
     - Main 与 worker 各自缓存互不影响。
   - 候选包：用用户资料副本复测点开会话（`session-load-probe`）。
2. Go 助手（`apps/desktop/wsl-helper/`）：
   - `main.go` 实现 `hello` / `list` / `read` / `resolve`、按编号并发、空闲退出（测试可用参数缩短）；
   - `main_test.go` 覆盖：链接不跟随、非普通文件与超限拒绝、非法 UTF-8 名称跳过、错误请求、并发、空闲退出；
   - `npm run build:wsl-helper` 编译两个架构到 `wsl-helper/bin/`（加入 `.gitignore`）。
3. 客户端 `workbench/wsl-helper.mjs`：
   - `wslLocation`、进程启动（架构选择与 `wslpath` 脚本）、握手、失败归类与 60 秒冷却、空闲退出后重启、`status()`。
   - 单测在 Linux 上注入 `spawn`，直接运行第 2 步编出的本机程序：
     - 握手；
     - 请求并发；
     - 助手被杀后下次请求重启；
     - 启动失败返回 `WslUnavailable` 和原因；
     - 冷却期内不重试。
4. 接入点（design.md 第 4 节）：
   - 涉及 `file-tools.mjs`、`workspace.mjs`、`skills.mjs`；
   - Main 创建助手实例，`init` 帧把程序路径交给 worker；
   - 对拍单测：同一临时目录分别走助手与逐个访问，`searchWorkspace`、`search_files`、`find_files`、@ 补全遍历、`listWorkspaceEntries`、`resolveMentionedPaths`、技能清单结果逐项相同。目录内容包含：
     - 隐藏条目、`node_modules`、链接；
     - `.gitignore` 规则、超过 2 MiB 的文件；
     - GBK、UTF-16 文件，以及数量上限截断。
5. 选择 WSL 目录收尾：
   - 渲染层在状态 `ready` 时读发行版；
   - 没有工作区但有发行版时也弹菜单；
   - 16 个 Windows 脚本兼容菜单（`grep -ln 'by("workspace").click()' testing/*.mjs`）。
6. 诊断页「WSL 加速」：
   - `wsl-acceleration` 接口与 preload；
   - 诊断页一组状态行。
7. 打包与流水线：
   - `package-windows.mjs` 编译助手进 `resources/wsl/`；
   - `desktop-release.yml` 两个 Windows 作业加 `actions/setup-go`；
   - 核对便携版更新与安装包都包含 `resources/wsl/`。
8. 规格：
   - `workbench-contracts.md`：新增 WSL 助手契约（协议、原语、失败与兜底、接入点规则），技能缓存签名，工作区菜单的 WSL 项；
   - `windows-verification.md`：WSL 加速验收与助手不可用的模拟方法。

## 本地验证

- `npm run test -w @flower-ai/flower-desktop`
- `cd apps/desktop/wsl-helper && go vet ./... && go test ./...`
- `npm run build`、`npm run typecheck`
- `npx biome check apps/desktop packages`

## Windows 验收

- 候选包：`npm run package:windows -w @flower-ai/flower-desktop -- <Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/wa-candidate-N --version 0.1.13`。
- 新脚本 `testing/verify-wsl-accel-windows.mjs <EXE> <证据> <Playwright> <用户资料副本> <WSL 工作区>`，只读、不发消息：
  - 点开 3 个 WSL 会话各 ≤ 0.5 秒，记录各 IPC 耗时；
  - 右栏全文搜索 ≤ 0.5 秒，结果与逐个访问一致（脚本先在主进程里关掉助手跑一遍取基准）；
  - 首次「/」菜单技能 ≤ 0.5 秒；
  - 文件树展开一层 ≤ 100 ms；
  - 诊断页显示「已启用」与版本、架构；
  - 模拟助手不可用（主进程里把程序路径改成不存在的位置）：
    - 搜索照常出结果；
    - 诊断页显示原因；
    - 恢复后再次可用；
  - 工作区菜单的 WSL 项：
    - 新资料目录（没有工作区）时也出菜单；
    - 对话框起点正确。
- WSL 测试数据：`/tmp/wa-wsl-ws`（隐藏条目、`node_modules`、链接、`.gitignore`、大文件、GBK、UTF-16，用于对拍），运行前在 WSL 内重建。
- 回归：
  - `verify-skills-plus-windows.mjs`
  - `verify-slash-instant-windows.mjs`
  - `verify-right-panel-windows.mjs`
  - `verify-workspace-panel-windows.mjs`
  - `verify-automation-plus-windows.mjs`
  - `verify-dingtalk-notify-windows.mjs`
  - 第 5 步改过的脚本各至少跑一次。

## 回滚点

- 第 1 步独立：只保留技能缓存即可解决点开会话慢的大部分问题。
- 第 4 步按接入点逐个回退，回退后走逐个访问。
- 第 7 步失败时不发版：打包缺少助手程序会直接报错，不会悄悄发出不带助手的版本。
