# 实施计划：技能体系升级

## 顺序

1. **存储模块** `workbench/skills.mjs`
   - 存储与 `copySkill`：`SKILL.md` 校验、跳过规则、2000 个文件或 50 MiB 上限、临时目录加改名。
   - 范围与优先级：`list`、`detail`、`resolve`；`.claude/skills` 扫描与内置技能；`projectDisabled`。
   - 写操作：`install`、`create`、`update`（用 `yaml` 文档对象只改 `name`、`description`，其余头字段保留）、`setEnabled`、`remove`、`copyToPersonal`、`resync`。
   - `tools(workspace)`：单一「读取技能」工具、路径校验、Windows 与 WSL 路径写法。
   - `migrate(extensions)`。
   - 同步改 `local-extensions.mjs`：
     - 去掉 `kind: "skill"` 的解析、列表、工具与 `selectedSkill`。
     - 读取时容忍旧技能条目，只对外隐藏；新增 `legacySkills()` 与 `dropSkills()`。
     - `readLocalExtensionPackage` 只收 `.json`。`.md` 改由 `skills.mjs` 的 `readSkillSource` 处理。
2. **Claude Code 来源** `workbench/skill-sources.mjs`：用户目录、插件 `installPath`、WSL 发行版与主目录（可注入 `wsl` 执行器与超时，便于测试）。
3. **Worker**：
   - `createSkills` 只读实例。
   - `withSelectedSkill` 与提交校验改用 `resolve`，附加目录与文件清单。
   - 工具列表加 `skills.tools(workspace)`。
4. **Main 与 preload**：
   - 启动迁移。
   - 设计中的 IPC 表；改 `install-local-extension` 为只收 JSON 扩展；`automation-skills` 与保存计划的校验改用新模块。
   - 打开文件夹用 `shell.openPath`。
5. **内置技能** `workbench/skills/skill-creator/SKILL.md`：
   - 引导用户说清用途与触发场景。
   - 按 Agent Skills 格式写 `.claude/skills/<名称>/SKILL.md`，名称用小写英文与连字符；需要脚本时放 `scripts/` 并在正文写清用法。
   - 写完提示用户去技能页查看或复制为个人技能。
   - 只读权限时提示切换权限。
6. **渲染层**：
   - `ui/agent.js` 抽出 `completionPicker`，`mentionPicker` 改为调用它。
   - `renderer.js`：`slashPicker` 接到 `#prompt`，加命令表与技能列表。
   - `ui/skill-editor.js`、`ui/skill-editor.css`：新建/编辑表单、同步预览对话框。
   - `ui/workbench-automation.js`：
     - 技能页合并技能与扩展列表，加范围徽标与被覆盖说明。
     - 详情「⋯」菜单，导入菜单新增各项，无工作区时也列个人与内置技能。
     - 「让 AI 帮我写」。
   - `index.html`：导入菜单、表单视图、同步对话框、图标；`ui/README.md` 记新增模块。
7. **测试**（Linux）：
   - 新增 `testing/skills.test.mjs`，覆盖：
     - 复制校验与跳过计数、超限拒绝、链接跳过。
     - 优先级与被覆盖标记、`.claude/skills` 实时扫描与停用。
     - 编辑保留其他 YAML 头字段、改名换 id。
     - 迁移可重入、令牌不变。
     - 工具的说明列表、读取附带文件、越界与二进制拒绝、WSL 路径写法。
     - 重新同步覆盖与来源缺失。
   - 新增 `testing/skill-sources.test.mjs`：用假 `wsl` 执行器覆盖 UTF-16 发行版列表、`docker-desktop` 跳过、超时只跳过该来源、插件 `installPath` 转换。
   - 新增 `testing/skills-host.test.mjs`，经真实 Main、preload、worker 与回环模型：
     - 个人技能在两个工作区可用。
     - 模型调用 `skill` 工具读取正文与附带文件。
     - 选用注入带技能目录。
     - 旧技能迁移后自动化计划照常执行。
     - 工作区技能覆盖个人技能。
     - 复制为个人技能。
     - 含旧 `flower_skill_*` 调用的会话继续对话。
   - 更新 `testing/local-extensions.test.mjs`：技能部分移到新测试，扩展部分不变。
   - 更新 `testing/automation.test.mjs`：涉及技能的用例改用新接口。
8. **Windows 验收**：
   - 新增 `testing/verify-skills-plus-windows.mjs`：
     - 从文件夹导入带脚本的技能，模型运行脚本并出现审批卡。
     - `.claude/skills` 识别与停用。
     - 同名覆盖。
     - 「/」菜单的命令与技能。
     - 新建与编辑表单。
     - 「让 AI 帮我写」：回环模型按脚本写出 `SKILL.md`。
     - 从 Claude Code 同步：用临时 `USERPROFILE` 下的 `.claude` 模拟，不碰真实主目录。
     - 0.1.11 资料升级迁移。
     - 深色与 660 宽。
   - 回归：`verify-local-skills-windows.mjs`、`verify-management-pages-windows.mjs`、`verify-workbench-automation-windows.mjs`、`verify-settings-pages-windows.mjs`、`verify-workbench-visual-windows.mjs`、`verify-windows.mjs`。
   - 修漂移脚本 `verify-ux-tier3-windows.mjs:379`：先在改动前的候选包上复现，再定位修复；修不了的记入验证记录。
9. **规格**：`workbench-contracts.md` 更新「主区工具与统一技能扩展目录」，新增技能场景（六段）；`index.md` 索引。

## 验证命令

```bash
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
# Windows 候选包
npm run package:windows -w @flower-ai/flower-desktop -- /mnt/d/FlowerUpdate-QA-Uxelf2/electron/electron-v45.3.2-win32-x64.zip /mnt/d/FlowerUpdate-QA-Uxelf2/electron/SHASUMS256.txt /mnt/d/FlowerSidebar-QA/sk-candidate-1 --version 0.1.12
```

## 风险点与回滚

- `local-extensions.mjs` 与 `worker.mjs` 的技能路径改动面大，先跑完 Linux 全量测试再接渲染层。
- 迁移只在 Main 启动时做一次，并且可重入。验收用 0.1.11 的真实资料副本，不碰用户资料。
- WSL 探测：测试注入假执行器。Windows 验收只在私有桌面会话运行，结束后不留子进程。
- 回滚：业务提交整体回退（见设计「回滚」）。
