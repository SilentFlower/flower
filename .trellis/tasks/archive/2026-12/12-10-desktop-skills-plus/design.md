# 设计：技能体系升级

## 边界

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 存储与读取 | 新增 `workbench/skills.mjs` | 个人技能与旧工作区技能的落盘、工作区 `.claude/skills` 扫描、内置技能、同名优先级、选用校验、模型工具、目录复制与校验 |
| Claude Code 来源 | 新增 `workbench/skill-sources.mjs` | 列出 Windows、WSL、插件的技能目录；WSL 发行版与主目录探测 |
| 旧扩展 | `workbench/local-extensions.mjs` | 只保留 JSON 扩展；`kind: "skill"` 条目交给迁移读取后删除 |
| Main | `workbench/main.mjs`、`preload.cjs` | IPC、原生对话框、迁移时机、打开文件夹、串行化写入 |
| Worker | `workbench/worker.mjs` | 选用技能的注入、「读取技能」工具、提交时校验 |
| 渲染层 | `ui/agent.js`、`renderer.js`、`ui/workbench-automation.js`、新增 `ui/skill-editor.js` 与 `ui/skill-editor.css`、`index.html` | 「/」菜单、技能页列表与详情、新建/编辑表单、同步预览对话框 |
| 内置技能 | 新增 `workbench/skills/skill-creator/SKILL.md` | 「创建技能」的说明，随包分发（打包脚本整目录复制 `workbench`） |

## 数据模型

### 存储布局

```
<userData>/local-workbench/
  skills/
    index.json                     // { version: 1, skills: Entry[], disabled: { [workspaceId | "builtin"]: string[] } }
    <folder: UUID>/SKILL.md        // 个人技能或旧工作区技能的文件
    <folder: UUID>/scripts/…
  local-extensions.json            // 迁移后只剩 JSON 扩展
```

```ts
type Entry = {
  id: string;                      // ^[a-z0-9][a-z0-9-]{0,63}$，由 name 派生（沿用 skillId；非规范名取 skill-<hash>）
  scope: "personal" | WorkspaceId; // 64 位十六进制工作区身份表示旧工作区技能
  folder: string;                  // UUID，不随改名变化
  enabled: boolean;
  token: string;                   // UUID，启停、编辑、重新同步、删除后更换
  origin?: { source: string; path: string };  // 从 Claude Code 同步时记录来源（展示名、本机绝对路径）
};
```

- `name`、`description` 不进索引，每次从 `SKILL.md` 读取。表单编辑、重新同步改了 `name` 时，同步更新 `id`。
- 工作区 `.claude/skills/<dir>/SKILL.md` 不落索引：
  - `id` 由其 `name` 派生；每次列出时实时扫描，最多 100 个文件夹，跳过以 `.` 开头的和没有 `SKILL.md` 的。
  - `token` 为 `project:<workspaceId>:<dir>` 的 SHA-256 前 32 位。
  - 停用记在 `disabled[workspaceId]`（按文件夹名），不改动文件。
- 内置技能在应用目录 `workbench/skills/*/SKILL.md`（打包在 `app.asar` 中）：
  - `token` 为 `builtin:<dir>` 的哈希。
  - 停用记在 `disabled.builtin`。
- 条目引用 `ref` 为 `<place>:<key>`：`personal:<folder>`、`stored:<folder>`、`project:<dir>`、`builtin:<dir>`。个人与工作区可能同名，界面和 IPC 一律按 `ref` 指定条目；选用与模型工具按 `id` 取生效条目。

### 迁移（旧工作区技能）

- 调用点：Main 启动时 `skills.migrate(extensions)` 一次。worker 只读，不迁移。
- 步骤：
  1. 读 `local-extensions.json` 中 `manifest.kind === "skill"` 的条目。
  2. 对每条：若索引里已有同 `scope + id`，跳过（可重入）；否则把 `name`、`description` 写成 YAML 头，加上 `body`，写入新文件夹的 `SKILL.md`，保留 `id`、`enabled`、`token`。
  3. 先写 `skills/index.json`，再调用 `extensions.dropSkills()` 重写 `local-extensions.json`。
- 中途失败：下次启动重做。第 2 步跳过已迁移的条目，所以不会重复。
- 迁移失败只写运行日志，不阻止启动。旧条目留在原文件里，worker 仍按新逻辑读不到它们；技能页显示「旧技能迁移失败：<原因>」。
- 选用中的旧技能令牌不变，迁移前已排队、带技能的消息照常运行。

### 同名优先级

- 某个工作区里的生效集合，按以下顺序取，同一 `id` 先到先得：
  1. 旧工作区技能（`scope === workspaceId`）
  2. `.claude/skills`
  3. 个人技能
  4. 内置技能
- 列表返回全部条目，被覆盖的条目带 `shadowedBy: "workspace" | "personal"`。
- 模型工具、「/」菜单、自动化下拉只用生效且启用的条目。

## 接口

### `skills.mjs`

```ts
createSkills({ directory, builtin = <应用目录>/skills }): {
  list(workspace?): Promise<PublicSkill[]>             // 含停用、被覆盖、无法读取的条目；无工作区时只有个人与内置
  available(workspace?): Promise<{ id, name, description, place }[]>  // 生效且启用，供「/」菜单与自动化
  detail(workspace?, ref): Promise<PublicSkill & { body, files, location }>  // files 为相对路径，最多 200 条
  folder(workspace?, ref): Promise<string>             // 本机文件夹；内置技能报错
  resolve(workspace, id, signal?, token?): Promise<{ id, name, description, body, location, files, token }>  // 只认生效且启用；files 最多 50 条
  tools(workspace): Promise<AgentTool[]>               // 零或一个「skill」工具
  install(target, source, origin?): Promise<{ skill: PublicSkill, skipped }>  // target: "personal" | workspace；source 为 readSkillSource 的结果
  create(target, { name, description, body }): Promise<{ skill, skipped }>
  update(workspace?, ref, { name, description, body }): Promise<PublicSkill>
  setEnabled(workspace?, ref, enabled): Promise<PublicSkill>
  remove(workspace?, ref): Promise<void>                // 只允许 personal 与 stored
  copyToPersonal(workspace, ref): Promise<{ skill, skipped }>
  resync(ref): Promise<{ skill, skipped }>               // 只用于带 origin 的个人技能
  syncFrom(path, source): Promise<{ skill, skipped, updated }>  // 同一来源已同步则覆盖，否则新装
  syncState(): Promise<{ origins: Map<path, id>, personal: Set<id> }>
  migrate(extensions): Promise<number>                 // 本次迁移的数量
}
readSkillSource(path): Promise<{ id, name, description, markdown? | directory, fileCount?, skipped }>
commandPath(directory, root): string                   // WSL 工作区里 C:\… 写成 /mnt/c/…
type PublicSkill = {
  kind: "skill"; ref; id; name; description;
  place: "personal" | "project" | "stored" | "builtin";  // 界面徽标：个人技能 / 工作区技能（project 与 stored）/ 内置技能
  enabled; shadowedBy?: "workspace" | "personal"; origin?: { source }; error?: string;
};
```

- `local-extensions.mjs` 导出 `readBoundedText` 供技能读取复用，新增 `legacySkills()`、`dropSkills()`；`list`、`tools`、`install` 不再处理 `kind: "skill"`。

### 目录复制与校验 `copySkill(source, target)`

- 校验 `SKILL.md`：
  - 必须存在，是普通文件，UTF-8，不超过 256 KiB。
  - YAML 头沿用现有严格解析，`name`、`description` 为非空文字。
  - `description` 不超过 1024 字符，`name` 不超过 64 字符。
- 遍历：
  - 广度优先，`lstat` 判断类型。
  - 链接、`__pycache__`、`.git`、`node_modules`、`.DS_Store`、`*.pyc` 跳过，并计数。
  - 超过 2000 个文件或 50 MiB 时整体拒绝：「技能「x」超过 2000 个文件或 50 MiB，无法导入。」
- 写入：先复制到 `skills/.incoming-<UUID>`，成功后改名为目标文件夹。重新同步时先改名旧文件夹，再改名新文件夹，最后删旧文件夹；任一步失败都回滚，并删除临时文件夹。
- 写到工作区 `.claude/skills/<id>/`：
  - 与工作区已有技能（旧技能或 `.claude/skills`）同名时拒绝：「工作区已有同名技能「<id>」。」；目标文件夹已存在时拒绝：「「<id>」已存在，请换个名称。」
  - 先 `checkRoot`，建好 `.claude/skills` 后再按工作区规则核对一次，拒绝指向工作区外的链接。

### 「读取技能」工具（worker）

```ts
{
  name: "skill",
  label: "读取技能",
  description: "读取已启用技能的说明与附带文件。先只传 skill 读取说明；按说明需要时再传 path 读取附带文件。技能里的脚本用 run_command 执行。\n可用技能：\n- <id>：<description 截到 300 字>\n…",
  parameters: { type: "object", properties: { skill: { type: "string", enum: [...ids] }, path: { type: "string", maxLength: 1024 } }, required: ["skill"], additionalProperties: false },
}
```

- 返回：
  - 不传 `path` 时：`SKILL.md` 正文 +「技能目录：<路径>」+ 附带文件清单。
  - 传 `path` 时：该文件的文本。
- 路径校验：
  - 必须是相对路径，规范化后仍在技能目录内，`realpath` 后再核对一次。
  - 必须是普通文件，不超过 256 KiB，UTF-8 能解码。
- 技能目录给模型的写法，按工作区命令环境：
  - PowerShell：Windows 绝对路径。
  - WSL bash：`C:\…` 转成 `/mnt/c/…`。
  - `.claude/skills` 技能：工作区相对路径 `.claude/skills/<dir>`。
  - 内置技能：写「内置技能没有可执行文件」。
- 列表上限：最多列 60 个技能，超出的写「另有 N 个技能未列出，可让用户用「/」选用」。

### 选用注入

- `withSelectedSkill` 改用 `skills.resolve`，附加文字新增「技能目录：…」和附带文件清单（最多 50 条）。
- 提交时 worker 校验所选技能：由 `extensions.selectedSkill` 改为 `skills.resolve`。
- 请求记录中的 `skill: { id, token }` 格式不变。

### Claude Code 来源 `skill-sources.mjs`

```ts
claudeSkillSources({ home, platform, wsl = runWsl, mapShare, timeout = 10_000 }): Promise<Array<{ source: string; plugin?: string; directory: string } | { source: string; error: string }>>
sourceKey(directory): string                           // sha256 前 32 位
sourceLabel({ source, plugin }): string                // 「Windows · 插件 tools」
syncPreview(rows, syncState): Promise<Array<{ key, source, name, description, status, error? }>>
```

- Windows 与 macOS：
  - `<home>/.claude/skills/*/`
  - `<home>/.claude/plugins/installed_plugins.json`：`plugins[*][*].installPath` 下的 `skills/*/`
- WSL（仅 Windows）：
  - 发行版列表：`wsl.exe --list --quiet`，输出按 UTF-16LE 解码，跳过 `docker-desktop*`。
  - 主目录：对每个发行版执行 `wsl.exe -d <名> -e sh -c 'printf %s "$HOME"'`。
  - 拼成 `\\wsl.localhost\<名><主目录>\.claude\skills`。插件的 `installPath` 是 Linux 路径，也按同样方式拼接。
  - 单个发行版超时或失败时，返回 `{ source: "WSL（名）", error }`。
- 预览行由 Main 组装：
  - 读每个 `SKILL.md` 头，生成 `{ key, source, plugin, name, description, status }`。
  - `status` 取值：`new`、`synced`（已有个人技能且 `origin.path` 相同）、`conflict`（同名但来源不同）、`invalid`（附原因）；不可用的 WSL 发行版为 `unavailable`（只有 `source` 与 `error`）。
- `key` 为 `sha256(directory)`。导入时 Main 重新扫描，只接受本次扫描里存在的 `key`，渲染层不能传入任意路径。

### IPC（preload）

| 名称 | 参数 | 说明 |
| --- | --- | --- |
| `listSkills(sessionId?)` | | `{ skills: PublicSkill[], notice? }`；无会话时只列个人与内置，`notice` 为旧技能迁移失败的原因 |
| `skillDetail(sessionId?, ref)` | | 详情 |
| `composerSkills(sessionId)` | | 「/」菜单用：`available` 的结果 |
| `installLocalExtension(sessionId?)` | | 选择 `.md`/`.markdown`/`.json`：Markdown 走技能导入确认框（装为个人技能 / 装到「工作区」/ 取消，无工作区时只有前者）；JSON 仍要工作区 |
| `importSkillFolder(sessionId?)` | | 选择含 `SKILL.md` 的文件夹，确认框同上；返回 `PublicSkill & { skipped }` |
| `createSkill(sessionId?, target, input)` | `target: "personal" \| "workspace"` | 表单新建 |
| `updateSkill(sessionId?, ref, input)` | | 编辑 |
| `enableSkill(sessionId?, ref, enabled)` | | 启停 |
| `removeSkill(sessionId?, ref)` | | 删除（确认在渲染层） |
| `copySkillToPersonal(sessionId, ref)` | | 复制为个人技能 |
| `resyncSkill(ref)` | | 重新同步 |
| `openSkillFolder(sessionId?, ref)` | | `shell.openPath` 打开目录 |
| `claudeSkillPreview()` | | 同步预览 |
| `importClaudeSkills(keys)` | `keys: string[]`（≤200） | 复制；返回 `{ added, updated, errors }`（技能名称列表与错误说明） |

- 带 `sessionId` 的处理器经 `readSelectedWorkspace` 校验为当前会话；缺省时只涉及个人与内置技能。
- 写操作都经 `requireWritableWorkbench`；技能记录由 `skills.mjs` 自己的写入队列串行写入，JSON 扩展安装仍经 `serializeTaskChange`。
- `list-local-extensions` 只返回扩展。
- 技能页合并调用 `listSkills` 与 `listLocalExtensions`。
- `automation-skills` 改用 `skills.available`。保存计划、提交、重新回答时用 `skills.resolve` 校验。
- Main 在初始化末尾、自动化派发之前执行一次 `skills.migrate(extensions)`；失败记 `skill-migration-failed` 日志，原因经 `listSkills` 的 `notice` 显示。

## 渲染层

### 「/」菜单

- `ui/agent.js` 的 `mentionPicker` 改为通用的 `completionPicker(input, list, sources)`，按顺序取第一个匹配的来源：
  - 来源：`detect(value, caret)`、`search(query, fresh)`（`fresh` 表示列表刚打开）、`describe(item)` 返回 `{ name, detail, title, group, disabled }`、`empty`、`pick(item)`。
  - 保留组字、键盘、迟到结果丢弃与 aria 处理；分组标题 `role="presentation"`，方向键跳过；停用项 `aria-disabled` 不能选中。
  - `@` 补全用 `mentionSource(actions)`，行为不变。
- `slashQuery(value, caret)`：
  - 值以「/」开头，且 `value.slice(1, caret)` 不含空白时，返回 `{ start: 0, query }`。
  - 其他情况返回 `undefined`。
- 命令表在 `renderer.js`：

| 命令 | 中文 | 执行 | 停用条件 |
| --- | --- | --- | --- |
| `/new` | 新会话 | `pressShortcut(by("new-session"))` | 新建按钮停用时 |
| `/compact` | 压缩上下文 | `compactCurrentContext()` | 草稿或 `context-compact` 停用时 |
| `/model` | 选择模型 | 点 `model-picker-open` | 按钮停用时 |
| `/permission` | 切换权限 | 点 `write-mode-open` | 按钮停用时 |
| `/side` | 侧边追问 | `sideChat.open()` | 草稿或没有会话时 |
| `/rename` | 用 AI 重命名 | 与侧栏菜单「用 AI 重命名」相同的调用 | 草稿时 |

- 技能来自 `composerSkills(session)`，每次弹出时请求一次，同一弹出期间复用。命令按英文名前缀或中文名包含匹配，技能按标识、名称或说明包含匹配；都不匹配时不弹出。
- 停用的命令在说明行写原因（如「发送第一条消息后可用」）。
- 列表复用 `#mention-list` 的样式，加组标题行（`role="presentation"`）。选项写名称与说明，说明单行省略。

### 技能页

- 列表：技能行的徽标为「个人 / 工作区 / 内置」、启停状态。被覆盖的写「被同名的工作区技能覆盖」，同步来的写来源。
- 无工作区时仍列个人与内置技能，并提示「选择工作区后可看到工作区技能与扩展」。
- 导入菜单（`#extension-import-menu`）改为：
  - 新建技能…
  - 让 AI 帮我写…
  - 从文件夹导入技能…
  - 选择文件导入…
  - 从 Claude Code 同步…
  - 查看格式与示例
- 主按钮「导入」保持选择文件。
- 详情：
  - Markdown 正文、附带文件清单、位置。
  - 行动按钮：「用于本次对话」。
  - 「⋯」菜单：编辑、打开文件夹、复制为个人技能、重新同步、删除。按范围给出可用项，删除用危险色并先确认。
- 新建与编辑表单、同步预览放在 `ui/skill-editor.js`，由 `workbench-automation.js` 调用：
  - 表单是技能页内的视图，带面包屑「技能与扩展 › 新建技能」。离开确认沿用 `management.guard`。
  - 同步预览是模态 `dialog`：
    - 按来源分组列复选框；`invalid` 项停用并写原因，`conflict` 项停用并写「已有同名个人技能」。
    - 底部「同步 N 项」。完成后提示「已同步 N 项，覆盖 M 项」，失败逐条列出。
- 「让 AI 帮我写」（`renderer.js` 的 `writeSkill`）：
  - 无会话时先 `chooseWorkspace`，取消则留在技能页；有会话时当前为空白草稿就沿用，否则 `newSession`。
  - 经 `goToConversation` 离开管理页，给该草稿挂上 `{ id: "skill-creator", name: "创建技能" }`，提示「已选用「创建技能」，在输入框描述你想要的技能。」。不改输入框占位文字（占位由主题设置管理）。
- 回复摘要的步骤计数把 `skill` 工具写成「读取 N 次技能」，步骤目标为技能标识（带路径时加「 · 路径」）。

## 兼容与风险

- 工具名从每个技能一个 `flower_skill_<id>` 改为一个 `skill`：
  - 旧会话历史里的 `flower_skill_*` 调用记录照常随历史发给模型（OpenAI Chat Completions 接受历史中出现本轮未声明的函数调用），显示层按事件里的标签展示。实现时用一个含旧调用的会话回归。
  - 选用路径不经工具名。
- `local-extensions.json` 迁移后不再含技能，降级到 0.1.11 会看不到旧技能（文件夹仍在）。发布器本就拒绝降级（`public-release.md` 错误矩阵），不为降级做兼容。
- WSL 探测会唤起发行版，只在用户点「从 Claude Code 同步…」时执行，且有超时。
- 工作区 `.claude/skills` 是用户仓库内容：
  - 模型只在需要时读取，不自动执行。
  - 脚本执行仍要过命令审批，与 `FLOWER.md` 被自动读取的信任程度一致。

## 回滚

- 业务提交整体回退即可：迁移后的旧技能留在 `skills/` 下，回退版本读不到。
- 若需保住旧技能，可在回退版本启动前把 `skills/index.json` 中 `scope` 为工作区的条目写回 `local-extensions.json`。只在出现问题时手工处理，不做自动降级。
