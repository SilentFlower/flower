# 验收记录：「/」菜单即时弹出与技能缓存

## 候选包

- `si-candidate-3`（最终，Check-All CHK-001 修复后）：ASAR SHA-256 `3c4a479ea01d4bb9eb33be6690bbeef201a17856f550e08685951b3bc73b95de`，181,069,503 字节。打包命令同下。
- `si-candidate-2`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/si-candidate-2 --version 0.1.13`。ASAR SHA-256 `4ca41a366292284771fdcd3ea8486bbe895c899142b1d13b33491b95b4c07473`，181,068,826 字节。版本号 0.1.13 仅用于本地验收。
- `si-candidate-1`：第 6 阶段发现保持高亮时跳过了停用项（草稿里的 `/compact` 停用，方向键可以停在上面，技能补入后高亮跳回 `/new`）。改为按名称找回、不论是否可选（`ui/agent.js` 的 `show`），单测的 `/compact` 改为停用以覆盖，重新打包为 `si-candidate-2`。

## 本地

- `npm run test -w @flower-ai/flower-desktop`：351 项，349 通过、2 跳过、0 失败（新增 5 项「/」用例，含 CHK-001 的两项）。
- `npm run build`、`npm run typecheck`：退出码 0。
- `npx biome check apps/desktop packages`：无问题。

## Windows

WSL 测试工作区 `\\wsl.localhost\ubuntu\tmp\si-wsl-ws`：从仓库复制 `.claude/skills`（24 个技能，87 个文件），另有内置「创建技能」，共 25 个。`/tmp` 不保留，运行前在 WSL 内重建（命令见脚本头注释）。

### 新验收 `verify-slash-instant-windows.mjs`

| 阶段 | `si-candidate-2`（`si5`） | `pm-candidate-4`（0.1.12 同代码，`si5base`） |
| --- | --- | --- |
| 1 首页未选工作区 | 232 ms 列出 7 个命令 | 通过 |
| 2 WSL 工作区首次 | 217 ms 列出 7 个命令与「正在读取技能…」，2113 ms 后自动补入 25 个技能 | **失败：1859 ms 才出菜单** |
| 3 再次打开与新草稿 | 226 ms、226 ms，命令与技能同时出现 | — |
| 4 读取中 Esc | 8 秒后仍关闭，输入框保留「/」 | — |
| 5 读取中「/com」、只匹配技能 | 「/com」立即列出 `/compact` 与占位行；「/trellis-brai」先占位后列出技能；「/zzz」读完收起 | — |
| 6 高亮保持 | 停在停用的 `/compact` 上，技能补入后仍在 | — |
| 7 技能页停用 | 停用 `trellis-brainstorm` 后不再列出 | — |

结论与截图在 `D:\FlowerSidebar-QA\si5-slash-instant`（`「斜杠」菜单验收.json`、`01`～`04` 截图）。

脚本调试中的两处测试数据修正（不涉及产品代码）：读取中「/com」本应带占位行（没有缓存时可能有技能匹配）；「/trellis-br」同时匹配 `trellis-brainstorm` 与 `trellis-break-loop`，改用「/trellis-brai」。

### 回归 `verify-skills-plus-windows.mjs`（`si7`，第四个参数为技能升级前的 `ap-candidate-2`）

- 首次运行（`si6`）在「阶段 4：「/」菜单」失败：离开技能页后缓存被清空，「/com」先显示命令与技能分组的占位行，原断言只认「命令」分组。这是本任务有意的行为变化（PRD R2、R5）；旧版要等技能读完才弹出，原断言核对的就是读完后的结果。
- 将脚本的 `slash()` 改为等「正在读取技能…」消失后再核对，重跑 8 个阶段全部通过：升级迁移、文件夹技能与脚本、工作区覆盖、「/com」执行压缩、「/权限」、「/qa」选用技能并带正文、新建与编辑、让 AI 帮我写、从 Claude Code 同步（WSL 列出 6 个技能）、深色窄窗不溢出。

## Check-All CHK-001 修复（`si-candidate-3`）

- 问题：没有缓存时占位行抢在快速读取前显示，`update()` 又多等 120 ms 输入合并；本地工作区第一次打「/」技能比 0.1.12 晚约 120 ms 并闪占位行。
- 修复：`fresh` 且没有缓存时等读取最多 150 ms（`skillGrace`）；`update()` 立即重查。
- 本地工作区逐帧时间线（`D:\FlowerSidebar-QA\chk-local`，探测脚本只读）：

| 打开 | 0.1.12（`pm-candidate-4`） | `si-candidate-2`（修复前） | `si-candidate-3`（修复后） |
| --- | --- | --- | --- |
| 第一次 | 144 ms 完整菜单 | 138 ms 占位 → 272 ms 技能 | 141 ms 完整菜单 |
| 第二次（缓存） | 135 ms | 139 ms | 137 ms |
| 进出技能页后 | 135 ms | 135 ms 占位 → 255 ms 技能 | 134 ms 完整菜单 |

- `verify-slash-instant-windows.mjs`（`si8`）：7 个阶段全部通过；WSL 首次 329 ms 列出命令与占位行（含 150 ms 等待），2019 ms 后补入 25 个技能；再次 224 ms、新草稿 231 ms。
- `verify-skills-plus-windows.mjs`（`si9`）：8 个阶段全部通过。
- 本地：全量测试 351 项（349 通过、2 跳过）、构建、类型检查、`biome check apps/desktop packages` 通过。

## Check-All CHK-002 修复（验收脚本约定）

- 问题：`verify-slash-instant-windows.mjs` 启动时 `rm` 掉已有证据目录，三处 `app.evaluate` 没有包 20 秒超时（`windows-verification.md` 第 3 节）。
- 修复：开头非递归 `mkdir(evidence)`，前缀重复时报 `EEXIST`；`app.evaluate` 统一经 `host()` 包 `limit`。
- 用已存在的前缀 `si8` 运行：报 `EEXIST: file already exists, mkdir 'D:\FlowerSidebar-QA\si8-slash-instant'`，旧证据 7 个文件保留。
- 新前缀 `si10`（`si-candidate-3`）：7 个阶段全部通过；WSL 首次 331 ms 列出命令与占位行，2140 ms 后补入 25 个技能；再次 219 ms、新草稿 227 ms。
