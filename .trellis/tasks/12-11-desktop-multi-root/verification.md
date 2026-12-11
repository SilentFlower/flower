# 验证记录：多目录工作区

## 候选包

- `mr-candidate-3`（最终，Check-All 修复后）：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/mr-candidate-3 --version 0.1.12`。
  - ASAR SHA-256 `3719a90425167aad47dc854135e8ac9f136770e18cbe7e7537bd773d900fc837`，181,010,253 字节。版本号 0.1.12 仅用于本地验收。
  - 打包后业务代码未再改动。
- `mr-candidate-2`（Check-All 前）：ASAR SHA-256 `d856f8ab8bdf2a29f88f2de49c4ce1adb6d1cd2297f438ae7854998e66fe910e`，181,009,724 字节。
- `mr-candidate-1`：ASAR SHA-256 `1ce40917d734fd18593f9e26a22bf1b9d34bbf8a3de112391aa065cb7b100637`，181,008,940 字节。新验收（`mr4`）与全部回归（`mr5`）在它上面通过。
  - 之后发现一处问题并修正：Git 页选中附加目录的仓库后，在文件页移除该目录，再回到 Git 页会报「这个目录已不在工作区中。」。`setRoots` 改为目录变化时重读仓库清单，选中的仓库所在目录已移除时回到工作区自身。
  - 这处改动只在附加目录清单变化时执行，没有附加目录时不经过。在 `mr-candidate-2` 上重跑新验收（补了这一步）与右栏、Git、文件面板三项回归（`mr6`）。
- `mr1`～`mr3` 是验收脚本自身的问题，均已修正：
  - 侧栏菜单项按 `button` 角色查找，实际是菜单项；
  - 读右键菜单记录时没等 Main 建好菜单；
  - Playwright 的 `app.evaluate` 第一个参数是 Electron 模块，取下标时写错。

## Linux

- `npm test -w @flower-ai/flower-desktop`：338 项，336 通过，2 项 Windows 专用跳过。
  - 新增 `testing/workspace-roots.test.mjs` 5 项：
    - 路径拆分与拼接、未知目录 ID、带前缀的路径交给主目录的函数被拒；
    - 同名目录显示名、按显示路径排序（目录 ID 不参与匹配）；
    - 添加的校验：主目录、重复、上下级两个方向、凭据目录、磁盘根、不存在、10 个上限；
    - `commandPath` 的 WSL 与 Windows 组合；
    - 模型文件工具在附加目录内读取不审批、写入经审批；无起点的 `search_files` / `find_files` 覆盖附加目录并用各自的 `.gitignore`，模型看到绝对路径；目录换成另一个后读取改为询问；
    - 「本轮改动」的显示名、打开路径与撤销副本位置（`附加目录/数据/表.csv`）；
    - 右栏搜索的多目录结果与跳过失效目录。
  - 新增 `testing/multi-root-host.test.mjs` 1 项（真实 Main、preload、worker 与回环模型）：
    - 草稿中添加并登记工作区；重叠、主目录、凭据目录被拒；
    - 面板接口对 `:<目录 ID>` 路径的列出、预览、保存、新建、改名、删除、搜索、@ 补全、加入对话与 Git 清单；路径菜单的「从工作区移除」；
    - 附件说明给出绝对路径；系统提示列出附加目录，附加目录的 `FLOWER.md` 不生效；
    - 自动编辑档修改不询问；请求批准档审批卡显示「数据/表.csv」，记住方式为工作区；运行中移除被拒；
    - 同一工作区新开的会话同样生效；重启后保持；
    - 目录移走后右栏说明原因、@ 补全跳过；移除后修改按工作区外询问，记住方式为固定位置。
  - 既有测试（`file-tools`、`workspace-files`、`turn-changes`、`file-panel-host`、`workspace-panel`、`permission-approval`、`workspace-git-host` 等）不改动即通过，证明没有附加目录时行为不变。
- 全量运行曾有一次 `gateway-retry.test.mjs`「持续输出的长回复按空闲计时…」失败，单独连跑 2 次都通过，与此前任务记录的计时偶发相同；最后一次全量 336 通过、2 项跳过。
- 根目录 `npm run build && npm run typecheck`：通过。
- `npx biome check apps/desktop`：通过。
- `git diff --check`：通过。

## Windows（私有桌面）

新验收脚本 `verify-multi-root-windows.mjs`：在 `mr-candidate-2`（`D:\FlowerSidebar-QA\mr6-multi-root`）与修复后的 `mr-candidate-3`（`mr7-multi-root`）上通过，结论在 `多目录验收.json`。模型由回环服务应答。

| 验收标准 | 结论 | 证据 |
| --- | --- | --- |
| AC1 添加与移除 | 右栏「新建 › 添加目录到工作区…」在草稿中添加，工作区随之登记，文件树顶层为主目录（展开）与「数据」；重复添加用提示条说明；侧栏工作区右键「添加目录…」添加「资料」；右键「从工作区移除」后回到单根，文件仍在。重启后保持由 Linux 整合测试覆盖 | `01-多根文件树.png` |
| AC2 权限 | 自动编辑档下模型以绝对路径修改附加目录里的表格，不弹审批；请求批准档审批卡显示「数据/表.csv」，拒绝后文件不变 | `04-本轮改动.png`、`05-审批卡.png` |
| AC3 模型 | 系统提示列出附加目录，附加目录的 `FLOWER.md` 不生效；「本轮改动」显示「数据/表.csv」 | `多目录验收.json` |
| AC4 右栏文件页 | 附加目录里预览、编辑保存、右键新建、F2 改名；路径栏与搜索分组显示「数据/表.csv」，没有目录 ID；附加目录根的菜单有「从工作区移除」、没有重命名；逐级浏览时列在主目录最前并标「附加目录」；目录移走后显示「找不到这个目录」与「重试」「移除」 | `02-搜索-附加目录.png`、`03-逐级浏览-附加目录.png`、`07-目录失效.png` |
| AC5 Git 页与 @ 补全 | 主目录不在仓库中时 Git 页直接显示「数据」的仓库与 3 项变更；移除该目录后回到 Git 页不报错；@ 补全列出「表.csv」并标出「数据」，选中后按工作区文件引用加入 | `06-Git-附加目录.png` |
| AC6 WSL | WSL 主目录加 Windows 附加目录：右栏可列出，系统提示给出 `/mnt/d/FlowerSidebar-QA/mr6-multi-root/数据`；Windows 主目录加 WSL 附加目录：右栏可列出 | `多目录验收.json` |
| AC7 只认主目录与无附加目录 | 附加目录的 `FLOWER.md` 不生效（AC3）；没有附加目录时文件树没有主目录行，与现在相同；下列回归全部通过 | 回归表 |
| 深色与窄窗 | 660 像素深色下多根文件树没有横向溢出 | `08-多根-深色窄窗.png` |

### 回归

| 脚本 | `mr-candidate-1`（`mr5`） | `mr-candidate-2`（`mr6`） |
| --- | --- | --- |
| `verify-file-panel-windows.mjs` | 通过（含 WSL 删除说明） | 通过 |
| `verify-right-panel-windows.mjs` | 通过 | 通过 |
| `verify-workbench-git-windows.mjs` | 通过 | 通过 |
| `verify-wsl-workspace-windows.mjs` | 通过 | — |
| `verify-workspace-panel-windows.mjs` | 通过 | — |
| `verify-panel-layout-windows.mjs` | 通过（`:196` 本次未复现） | — |
| `verify-workbench-visual-windows.mjs` | 通过 | — |
| `verify-edit-command-windows.mjs` | 通过（模型搜索工具） | — |
| `verify-write-permission-windows.mjs` | 通过 | — |
| `verify-windows.mjs` | 通过 | — |

- WSL 回归前按此前做法给 `/tmp/sh-build/wsl-ws` 补了一个本地提交（「WSL 本地提交 6」），上次回归已把它推到本机 `git daemon`。

## Check-All 修复（CHK-001、FBK-001）

- FBK-001：附加目录失效后，审批卡与「始终允许」仍把其中路径当作工作区内。
  - `authorizeTool` 改为先 `liveFolders`，同一份已核对的清单交给 `approvalRequest`、`permissionDecision` 与 `rememberedRule`，并存进审批项；`decide-approval` 按这份清单生成规则。
  - 修复时还发现：为分析工具在 worker 的 `resolveInput` 里换附加目录，会让 `read_text_file` 读失效目录时直接报「工作区位置已变化」，而不是请求批准。`resolveInput` 改回只解析对话附件，附加目录的换算移到 `workspaceTools` 内部（`inspect_excel`、`analyze_excel`、`write_report` 的输入）。
- CHK-001：`multi-root-host.test.mjs` 补了三段：
  - 回环模型以绝对路径对附加目录里的工作簿调用 `inspect_excel`，结果含工作表「报价」；
  - 同一工作区的自动化计划在自动编辑档下立即运行，修改附加目录里的文件，没有审批且运行成功；
  - 附加目录被换成同名的另一个目录后，请求批准档下写入与读取的审批卡都显示绝对路径，记住方式为固定位置。
- Linux：全量 338 项，336 通过、2 项跳过；根目录构建与类型检查、`npx biome check apps/desktop`、`git diff --check` 通过。
- Windows（`mr-candidate-3`，`mr7`）：`verify-multi-root-windows.mjs` 新验收，以及受修复影响的 `verify-write-permission-windows.mjs`、`verify-edit-command-windows.mjs`、`verify-workspace-panel-windows.mjs`（工作簿分析）、`verify-windows.mjs` 全部通过。修复不涉及右栏、Git 页与文件面板，它们沿用 `mr6` 的结论。

## 上线后验证

- macOS：附加目录在 macOS 上未实机验证。代码不区分平台，但目录选择框与访达路径需要在 macOS 上添加并移除一次附加目录确认。
