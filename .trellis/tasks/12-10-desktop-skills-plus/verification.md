# 验证记录：技能体系升级

## 候选包

- `sk-candidate-3`（最终）：修复 Check-All 的 CHK-001、CHK-002 后重新打包。
  - ASAR SHA-256 `891170ecd2cf5c6fede79b91f74246e9f075b97e29ea247532ad196c97e40217`，180,902,157 字节。
  - 打包后业务代码未再改动。在它上面复测了新验收、`verify-ux-tier2-windows.mjs`、技能页与技能选用回归（见「Check-All 修复复测」）。
- `sk-candidate-2`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/sk-candidate-2 --version 0.1.12`。
  - ASAR SHA-256 `6788554ec776b076b74900e8fff59e78c89d460904163838c8cb8e998e5f911c`，180,901,326 字节，比改动前的 `ap-candidate-2`（180,820,478 字节）多约 81 KB。
  - 打包后业务代码未再改动，之后只改了验收脚本。版本号 0.1.12 仅用于本地验收。
- `sk-candidate-1`：回复摘要把 `skill` 工具计为「另外 1 项」。给步骤计数补上「读取 N 次技能」后打成 `sk-candidate-2`。

## Linux

- `npm test -w @flower-ai/flower-desktop`：317 项，315 通过，2 项 Windows 专用跳过（含 Check-All 修复补的 2 项）。
  - 新增 `testing/skills.test.mjs` 7 项：
    - 文件夹技能装为个人技能：跳过缓存与链接并计数，各工作区可用，`skill` 工具读正文与附带文件，越界、二进制、缺文件、链接逃逸拒绝；停用后工具拒绝。
    - 单个 Markdown 导入；超 2000 个文件、缺 `SKILL.md`、无 YAML 头、说明超 1024 字、超 256 KiB 的拒绝说明。
    - 工作区 `.claude/skills` 实时生效、同名覆盖个人技能、停用只记在资料里、不能删除；复制为个人技能；表单新建到工作区与个人，名称、说明、正文与同名校验。
    - 编辑保留 YAML 头其他字段，改名换标识；内置技能不能编辑、可停用。
    - 旧技能迁移：范围、启用状态与令牌不变；中断后重跑不重复迁移，只补清理；迁移前旧技能就不再作为扩展列出。
    - 同步来的技能再同步覆盖、来源缺失时保留副本，非同步技能拒绝重新同步。
    - WSL 工作区里技能目录换成 `/mnt/<盘符>/…`。
  - 新增 `testing/skill-sources.test.mjs` 1 项：用户目录与插件技能；WSL 发行版列表按 UTF-16LE 解码，跳过 `docker-desktop`，超时只跳过该发行版；没装 WSL 只列 Windows；预览的新、已同步、同名、无法导入、不可用五种状态。
  - 新增 `testing/skills-host.test.mjs` 1 项，经真实 Main、preload、worker 与回环模型：
    - 0.1.11 格式的旧技能迁移后留在原工作区，选用它的计划照常运行且请求带技能正文。
    - 文件夹导入的确认框按钮与跳过说明。
    - 个人技能在另一个工作区可用，模型调用 `skill` 读附带脚本。
    - 历史里留有已不存在的 `flower_skill_*` 调用时，下一轮照常发出。
    - 工作区技能覆盖个人技能，打开文件夹，表单新建到工作区并复制为个人技能。
    - 从 Claude Code 同步、再同步覆盖、来源已变化的编号报错；选用注入带技能目录与附带文件；重启不重复迁移。
  - `testing/local-extensions.test.mjs` 去掉 Markdown 技能用例（移入上面的新测试），真实 worker 用例改为工作区技能与统一的 `skill` 工具；`.md` 交给 JSON 扩展读取时拒绝。
  - `testing/composer.test.mjs` 新增「/」查询 1 项；`testing/regenerate-turn.test.mjs` 改用 `enableSkill` 停用技能。
- 第一次全量运行时 `reasoning-preview.test.mjs` 的「回环网关的推理转为瞬时预览」1 项失败（第二段推理没有单独成帧）。它依赖 1.1 秒的分片间隔，单独连跑 3 次都通过，之后的全量运行也通过，判为整套并发时的计时偶发，与本改动无关。
- 根目录 `npm run build && npm run typecheck`：通过。
- `npx biome check apps/desktop`：通过。
- `git diff --check`：通过。

## Windows（私有桌面，`sk-candidate-2`）

新验收脚本 `verify-skills-plus-windows.mjs`：通过（`D:\FlowerSidebar-QA\sk3-skills-plus`，结论在 `技能体系升级验收.json`）。

- 升级迁移用改动前的 `ap-candidate-2` 按旧方式导入技能并保存计划，再用新候选包打开同一份资料。
- Claude Code 的 Windows 用户目录用证据目录下的假主目录（替换 Main 的 `app.getPath("home")`），WSL 按本机实际情况只读列出，不导入。

| 验收标准 | 结论 | 证据 |
| --- | --- | --- |
| AC4 升级 | 旧技能显示为「工作区技能」「已启用」，`local-extensions.json` 不再含技能；选用它的计划成功，请求带技能正文；乙工作区看不到它 | `01-迁移后的旧技能.png` |
| AC1 文件夹技能与脚本 | 「从文件夹导入技能…」确认框为「装为个人技能 / 装到「乙工作区」/ 取消」，写明「共 2 个文件，跳过 1 项」；详情列出 `scripts/report.cmd` 与位置；乙工作区里模型读取技能后经命令审批运行脚本，回复含输出 | `02-文件夹技能详情.png`、`03-脚本命令审批.png` |
| AC2、AC3 工作区技能与覆盖 | 放入 `.claude/skills/qa-report` 后列为「工作区技能」，同名个人技能写「被同名的工作区技能覆盖」；停用后「/」菜单与选用取个人技能，再启用恢复；菜单只有编辑、打开文件夹、复制为个人技能 | `04-工作区技能覆盖个人技能.png` |
| AC5「/」菜单 | 「/com」选 /compact 执行压缩；「/权限」选 /permission 打开权限选择；「/qa」选技能后出现「技能 · qa-report」，请求带技能正文与 `.claude/skills/qa-report`；「请看 /com」不弹出；Esc 关闭后文字保留 | `05-斜杠菜单-命令.png`、`06-斜杠菜单-技能.png` |
| AC6 新建与编辑 | 「Bad Name」提示名称规则；存到当前工作区后文件出现；编辑说明后详情更新；同名提示「工作区已有同名技能」；有未保存修改时 Esc 先确认 | `07-新建技能表单.png` |
| AC7 让 AI 帮我写 | 新开草稿并挂「技能 · 创建技能」，草稿里 /rename 停用并写「发送第一条消息后可用」；AI 写出 `.claude/skills/meeting-notes/SKILL.md`（自动编辑档，没有审批），列为工作区技能，复制为个人技能后不选工作区也列出 | 阶段 6 |
| AC8 从 Claude Code 同步 | Windows 用户目录与插件技能勾选同步为个人技能；本机 WSL（ubuntu）列出 6 个技能（5 个个人技能、1 个插件技能）；来源改动后再同步「覆盖 1 项」；编辑后 `allowed-tools` 保留；来源删除后重新同步写「来源已不存在」并保留副本 | `08-同步预览.png` |
| AC9 深色与窄窗 | 660 像素深色下技能列表、详情、表单、同步预览、「/」菜单没有横向溢出 | `09`～`12` |

- `sk1`、`sk2` 失败在脚本：阶段 7 在详情页找导入按钮（导入只在列表显示），阶段 8 等已被阶段 7 删除来源的「Windows」分组。改脚本后 `sk3` 通过。

### 回归（`sk4-*`，补跑 `sk5-*`）

| 脚本 | 结果 | 说明 |
| --- | --- | --- |
| `verify-workbench-automation-windows.mjs` | 通过 | |
| `verify-management-pages-windows.mjs` | 修改后通过 | 导入对话框的类型核对改为「含 md 与 json」（新增 `.markdown`）；没有工作区时列内置技能与提示，不再是空状态；类型徽标「技能」改为「个人技能」；个人技能在隔离工作区仍可见；技能的「⋯」为「删除」 |
| `verify-settings-pages-windows.mjs` | 修改后通过 | 页签数量含内置技能：「全部3 技能2 扩展1」 |
| `verify-local-skills-windows.mjs` | 修改后通过 | 个人技能的「⋯」为「删除」 |
| `verify-workbench-visual-windows.mjs` | 修改后通过（`sk5` 连跑两次） | `:63` 依赖没有工作区时的空状态按钮「查看格式与示例」；内置技能总会列出，改为从导入菜单打开格式说明 |
| `verify-windows.mjs` | 通过 | |
| `verify-automation-plus-windows.mjs` | 通过 | |

### 漂移脚本 `verify-ux-tier3-windows.mjs`（`sk6`、`sk7`）

- `:379`「非 Git 工作区撤销」等「已撤销」超时：变更卡的撤销自 `ef7edb54` 起在卡片内确认（「撤销变更」按钮），脚本仍按原生确认框流程。改为核对确认文字后点「撤销变更」。
- 修好后 `:393` 失败：撤销结果的 `recoveryPath` 已是绝对路径（`workbench-contracts.md`「工作区编辑与命令工具」），脚本仍拼在工作区下。改为直接使用。
- 两处修改后 `sk7` 退出码 0。

## Check-All 修复复测（`sk-candidate-3`）

- CHK-001「/」菜单在列表刚打开时连续输入会丢掉读取技能的那次查询：
  - 补全器把「列表刚打开」标记保留到真正执行查询时才清除；技能列表按会话保存读取中的 Promise，读取未返回时继续输入会等待同一次读取，换会话重新读取。
  - `testing/composer.test.mjs` 新增 1 项：「/」后 40 毫秒再输入「q」，合并后的查询仍标记为打开后的第一次。改回旧写法时这项失败。
  - Windows 新验收的阶段 4 改为逐字输入「/qa」（每字 30 毫秒），技能照常列出。
- CHK-002 工作区已有 100 个以上技能文件夹时新建到工作区报错：回查不到时按刚写入的内容返回。`testing/skills.test.mjs` 新增 1 项，造 100 个排在前面的技能文件夹后新建，返回正常。
- Windows（`sk8`）：`verify-skills-plus-windows.mjs`、`verify-ux-tier2-windows.mjs`（「@」补全共用同一补全器）、`verify-management-pages-windows.mjs`、`verify-local-skills-windows.mjs` 都通过。
- Linux 全量、构建、类型检查、Biome、`git diff --check` 通过。

## 未覆盖

- 中文输入法组字时不弹出「/」菜单：Playwright 无法模拟输入法，沿用与「@」补全同一处组字判断（`completionPicker`）。
- macOS：只扫描用户目录与插件，没有实机验证。
