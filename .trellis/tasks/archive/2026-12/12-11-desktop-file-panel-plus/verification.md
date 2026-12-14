# 验证记录：文件面板增强

## 候选包

- `fp-candidate-5`（Check-All 修复后）：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/fp-candidate-5 --version 0.1.12`。
  - ASAR SHA-256 `332b48b7ec59f54bb661289949ac60996d7100fa0d6c31d8c747ccae2d0bc021`，180,977,426 字节。版本号 0.1.12 仅用于本地验收。
  - 打包后业务代码未再改动。
- `fp-candidate-4`（Check-All 前）：ASAR SHA-256 `fbf8f9c309d9a12caea08def9dc6cf8621283a3fe74d8e1ae981f15528d1c1fc`，180,977,034 字节；下文「Windows」与「回归」两节的结论在它上面得出，修复后在 `fp-candidate-5` 上重跑新验收与受影响的回归。
- 更早的三个候选包各有一处问题，修正后重打：
  - `fp-candidate-1`（`fp1`～`fp4`）：搜索栏有两个输入框、没有提交按钮，浏览器不做隐式提交，回车不搜索。改为两个输入框各自处理回车。
  - `fp-candidate-2`（`fp5`）：
    - 验收通过，但搜索结果的行号与片段被挤到右侧：文件行原有的 `.panel-file-row > span { flex: 1 }` 让行号也占半行宽，改为更具体的选择器。
    - 编辑时 1282 宽窗口下路径被挤成「工… › s… › a…」：编辑中隐藏「加入对话」与「打开方式」，预览时「编辑」只显示铅笔图标。
  - `fp-candidate-3`（`fp6`、`fp7` 通过，`fp8` 回归）：`verify-workbench-visual-windows.mjs` 抓到页面错误「Cannot read properties of undefined (reading 'path')」。原因是没有选中会话时，`setSession` 里 `draft?.session === next?.id` 两边都是 `undefined`，接着读 `draft.path`；改为先判断草稿存在。

## Linux

- `npm test -w @flower-ai/flower-desktop`：332 项，330 通过，2 项 Windows 专用跳过。
  - 新增 `testing/workspace-files.test.mjs` 6 项：
    - 编码往返：UTF-8、UTF-8 BOM + CRLF、UTF-16LE。GBK、二进制与超过 1 MiB 的文件只读，保存超过 1 MiB 被拒。
    - 冲突：改动后为 `changed`、删除后为 `missing`，`force` 覆盖与重建；上级目录已删除时说明原因。链接与越界被拒，外部文件不变。
    - 名称校验矩阵；新建与重名；改名到已有名称被拒、只改大小写可改；目录改名；回收站失败的说明，且原文件仍在。
    - 搜索：字面与正则、大小写、glob、`.gitignore`、`node_modules`、二进制、同一行多处命中的范围、500 处上限、300 字片段截断后的范围、文件名匹配、病态正则超时与取消。
    - 预览按 GB18030、UTF-16LE 解码，截断的 UTF-8 不出现乱码。
  - 新增 `testing/file-panel-host.test.mjs` 1 项（真实 Main、preload、worker 与回环模型）：
    - 只读权限档下读取、保存、新建、改名、删除照常；新建与改名后 @ 补全立即反映，删除经 `shell.trashItem`。
    - 搜索结果带命中范围；模型 `edit_file` 改过后以旧摘要保存得到 `changed`；模型那一轮的「本轮改动」只有 `notes.txt`。
    - `show-path-menu` 带 `edit` 时目录末尾为「新建文件、新建文件夹、重命名、删除」，工作区根没有重命名与删除，不带时没有这些项。
    - 非当前会话、越界路径、删除工作区本身被拒；关闭确认为「「外部.txt」有未保存的修改」，清除后不再询问。
  - `search_files` 重构：既有 `file-tools.test.mjs` 通过；另用 `git show HEAD:` 的旧 `file-tools.mjs` 对 8 种搜索逐字对照，输出相同。
- 全量运行曾有一次 `gateway-retry.test.mjs`「持续输出的长回复按空闲计时…」失败，单独连跑 3 次都通过，与多协议服务商任务记录的计时偶发相同；最后一次全量 330 通过、2 项跳过。
- 根目录 `npm run build && npm run typecheck`：通过。
- `npx biome check apps/desktop`：通过。
- `git diff --check`：通过。

## Windows（私有桌面，`fp-candidate-4`）

新验收脚本 `verify-file-panel-windows.mjs`：通过（`D:\FlowerSidebar-QA\fp9-file-panel`，结论在 `文件面板验收.json`）。模型由回环服务应答。

| 验收标准 | 结论 | 证据 |
| --- | --- | --- |
| AC1 编辑 | 源码键入后出现未保存圆点，Ctrl+S 后消失，磁盘只多出键入的一行；UTF-8 BOM + CRLF、UTF-16LE 文件保存后字节与预期一致；Markdown 与 CSV 编辑源文本，「完成」后预览为新内容；编辑中隐藏「打开方式」「加入对话」，退出后恢复 | `02-编辑中未保存.png`、`03-CSV-保存后预览.png` |
| AC2 离开确认 | 返回（取消后仍在编辑）、换到 Git 页（不保存，磁盘不变）、收起右栏（保存）、侧栏换会话（取消留下、保存后切换）都弹「保存修改？」；退出应用的确认框为「「app.js」有未保存的修改」/「关闭后修改会丢失。」，选取消后仍在编辑 | `04-离开确认.png`、`dialogs.log` |
| AC3 冲突 | 编辑期间模型 `edit_file` 改了 notes.txt：「取消」保留编辑，「重新载入」显示「模型改过」；外部改动后「覆盖」写入我的内容；文件被删除时提示「文件已被删除」、没有「重新载入」，「覆盖」重建 | `05-冲突后.png` |
| AC4 编码与大小 | GBK 文件预览为「中文内容」，「编辑」停用并说明不是 UTF-8 编码；超过 1 MiB 只预览开头且不能编辑；图片没有「编辑」 | `06-GBK-只读.png` |
| AC5 新建 | 工具条新建文件，`a:b.md` 原位说明不能包含的字符；新文件直接进入编辑并保存，@ 补全立即找到；目录右键菜单末尾为「新建文件、新建文件夹、重命名、删除」，在 src 下新建文件夹，重名原位说明 | `07-名称非法.png` |
| AC6 改名与删除 | F2 与右键「重命名」原位改名；Delete 与右键「删除」分别给出文件、文件夹的确认文字，确认后从文件树消失，PowerShell 读系统回收站能看到两项 | `08-删除后.png` |
| AC7 搜索 | 「待办」按文件分组、高亮命中，不含 node_modules 与 .gitignore 列出的 build；点结果在 Monaco 定位到第 3 行，返回仍是结果；`*.md` 筛选、区分大小写、无效正则说明生效；文件名匹配列在顶部；Esc 回到文件树 | `09-搜索结果.png` |
| AC8 权限 | 只读权限档下编辑保存照常；模型那一轮的「本轮改动」只有 notes.txt | 阶段 8 |
| AC9 深色与窄窗 | 660 像素深色下搜索结果、新建输入行、编辑工具条没有横向溢出 | `10`～`12` |

- WSL 工作区（`\\wsl.localhost\ubuntu\tmp\fp-wsl-ws`）删除时 `shell.trashItem` 失败，显示「无法移到回收站，请在系统的文件管理器中删除。」，文件仍在。这是 Brief 列出的交付风险，按设计不改为永久删除。
- `fp1`～`fp4` 中脚本自身的问题：
  - Monaco 首次加载完成前读取编辑器会抛错；
  - 切回「文件」页签时仍显示上次预览的文件；
  - 返回后文件树尚未画好就去找行；
  - WSL 目录里留着上次移不到回收站的文件，导致重名。
  - 均已在脚本中修正。

### 回归（`fp10-*`，WSL 补跑 `fp11`）

| 脚本 | 结论 | 说明 |
| --- | --- | --- |
| `verify-right-panel-windows.mjs` | 通过 | 文件行右键菜单的断言补上「—、重命名、删除」 |
| `verify-workspace-panel-windows.mjs` | 通过 | |
| `verify-panel-layout-windows.mjs` | 通过 | `:196` 本次未复现 |
| `verify-workbench-visual-windows.mjs` | 通过 | `fp8` 在 `fp-candidate-3` 上抓到上述页面错误，修正后通过 |
| `verify-edit-command-windows.mjs` | 通过 | 覆盖模型搜索工具（含搜索超时） |
| `verify-windows.mjs` | 通过 | |
| `verify-wsl-workspace-windows.mjs` | 通过（`fp11`） | `fp8` 因 WSL 测试仓库已无领先提交、`fp10` 因本机 git daemon 已退出而失败，都是夹具问题：按此前做法补一个本地提交、重启 `git daemon --port=19418` 后通过 |

## Check-All 修复（CHK-001、FBK-001）

- CHK-001：文件行的右键菜单也有「新建文件」「新建文件夹」，建在该文件所在的目录（Main 对文件与目录都追加，渲染层把文件行换成上级目录）。
- FBK-001：
  - 开始搜索时清空结果区，进度、结果与错误说明紧接在搜索栏下；
  - 移到回收站失败改用工作台的提示条（toast），不再写在文件树末尾的状态行。
- Linux：`file-panel-host.test.mjs` 补断言文件行菜单为「新建文件、新建文件夹、重命名、删除」且选择交回；全量 332 项，330 通过、2 项跳过；`npx biome check apps/desktop`、`git diff --check` 通过。
- Windows（`fp-candidate-5`）：
  - `fp12-file-panel` 新验收通过，本轮补了三项：
    - 在 `src/app.js` 上右键「新建文件」，新文件位于 `src/` 并进入编辑；
    - 根目录多放 40 个文件使文件树超过一屏，输入无效正则后说明在视野内（`09a-无效正则.png`）；
    - WSL 工作区经右键删除，提示条显示「无法移到回收站，请在系统的文件管理器中删除。」，文件仍在（`13-WSL-删除失败提示.png`）。
  - `fp13` 回归：`verify-right-panel-windows.mjs`（文件行菜单断言补上新建两项）、`verify-workspace-panel-windows.mjs`、`verify-workbench-visual-windows.mjs` 通过。

## 上线后验证

- 回收站：Windows 本机目录已验证；WSL 工作区移不到回收站，只给说明。macOS 的废纸篓未验证，需要在 macOS 上新建并删除一次文件，确认出现在废纸篓。
