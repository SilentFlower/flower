# 目录型技能、范围同步与「/」菜单

## Scenario: 技能：目录型技能、范围、同步与「/」菜单

### 1. Scope / Trigger

- 触发：改动 `workbench/skills.mjs`、`skill-sources.mjs`，`local-extensions.mjs` 的旧技能读取，Main 的技能 IPC 与启动迁移，worker 的 `skill` 工具与选用注入，渲染层的 `completionPicker`、「/」命令表、技能页与 `ui/skill-editor.js`，或内置技能 `workbench/skills/*/SKILL.md`。
- 原因：技能记录从 `local-extensions.json` 迁到 `skills/index.json`（持久化迁移），模型工具从每个技能一个改为统一的 `skill`，跨 Main、worker、渲染层。

### 2. Signatures

```js
// skills.mjs：createSkills({ directory /* <资料>/local-workbench */, builtin? /* 缺省 <应用>/workbench/skills */, log? })
list(workspace?) / available(workspace?, partner?) / detail(workspace?, ref) / folder(workspace?, ref)
resolve(workspace, id, signal?, token?, partner?)   // → { id, name, description, body, location, files, token }，只认生效且启用
tools(workspace, partner?)                          // → [] 或 [skill 工具]；partner 为伙伴对话所属伙伴，带上它的专属技能（见伙伴一节）
install(target /* "personal" | workspace */, source, origin?)  create(target, { name, description, body })
update(workspace?, ref, input) / setEnabled(workspace?, ref, enabled) / remove(workspace?, ref)
copyToPersonal(workspace, ref) / resync(ref) / syncFrom(path, source) / syncState() / migrate(extensions)
readSkillSource(path)        // .md/.markdown 文件或含 SKILL.md 的文件夹
commandPath(directory, root) // WSL 工作区里 C:\… → /mnt/c/…
// skill-sources.mjs
claudeSkillSources({ home, platform?, wsl?, mapShare?, timeout = 10_000 }) / sourceKey(directory) / sourceLabel(row) / syncPreview(rows, syncState)
// local-extensions.mjs：readBoundedText(file, limit, message, optional?)、legacySkills()、dropSkills()
// preload（带 sessionId 的经 readSelectedWorkspace 校验为当前会话；缺省时只涉及个人与内置技能）
listSkills(id?) → { skills, notice? }   skillDetail(id?, ref)   composerSkills(id)
installLocalExtension(id?)   importSkillFolder(id?)   createSkill(id?, "personal" | "workspace", input)
updateSkill(id?, ref, input)   enableSkill(id?, ref, enabled)   removeSkill(id?, ref)
copySkillToPersonal(id, ref)   resyncSkill(ref)   openSkillFolder(id?, ref)
claudeSkillPreview()   importClaudeSkills(keys /* ≤200 */) → { added, updated, errors }
// ui/agent.js
completionPicker(input, list, sources)  // 来源 { detect, search(query, fresh), describe(item), empty, pick }
slashQuery(value, caret) / mentionSource(actions)
```

### 3. Contracts

- 存储：`<资料>/skills/index.json` 为 `{ version: 1, skills: [{ id, scope: "personal" | <工作区 64 位>, folder: UUID, enabled, token: UUID, origin?: { source, path } }], disabled: { [workspaceId | "builtin"]: string[] } }`。文件在 `skills/<folder>/`；`name`、`description` 每次从 `SKILL.md` 读。
- 范围与 `ref`：
  - `place` 为 `personal`、`stored`（升级前按工作区导入）、`project`（工作区 `.claude/skills/<dir>`，实时扫描，最多 100 个文件夹，停用记在 `disabled[workspaceId]`，不改文件）、`builtin`。
  - `project` 的解析结果按 `workspace.id` 缓存在各自的 `createSkills` 实例里（Main 与 worker 各一份）：签名为 `JSON.stringify([技能目录, 文件夹名（排序后前 100 个）, 各 SKILL.md 的 [修改时间, 大小]])`（WSL 经助手时为 `[类型, 修改时间, 大小]`），每次读取先算签名，相同就复用，启用状态每次按 `disabled` 重新标出。签名在扫描之前取，扫描期间文件变化会在下一次读取时重扫。技能文件夹按列目录的结果（链接不算目录）直接拼路径，不再逐个 `workspaceDirectory`。点开会话、发消息时运行时都会重新组装工具，WSL 工作区每次重扫 24 个技能要 2.5 秒，这是 0.1.12 点开会话要 6～10 秒的主因。
  - `ref` 为 `<place>:<folder 或 dir>`。界面与 IPC 按 `ref` 指定条目，选用与模型工具按 `id` 取生效条目。
- 同名优先级：`stored` → `project` → `personal` → `builtin`，先到先得；停用与无法读取的条目不参与。被覆盖的条目带 `shadowedBy: "workspace" | "personal"`，不进 `available`、`tools` 与「/」菜单。
- 伙伴专属技能（`place: "partner"`，`ref` 为 `partner:<folder>`）：只在 `available`/`resolve`/`tools` 传了伙伴时排在最前（同名胜出，被盖住的带 `shadowedBy: "partner"`）；不传伙伴时这三个方法的结果与改动前逐字相同。`list`/`detail`/`folder`/`update`/`setEnabled`/`remove` 走 `catalog(workspace)`，看不到伙伴技能（按 `ref` 找时报「技能不存在或已移除。」），所以技能与扩展页不列、不能改。记录、上限与管理方法见「伙伴」一节。
- `PublicSkill`：`{ kind: "skill", ref, id, name, description, place, enabled, shadowedBy?, origin?: { source }, error? }`；`detail` 另有 `body`、`files`（相对路径，最多 200 条）、`location`。
- `id`：规范名（小写英文、数字、连字符，≤64）原样使用，否则 `skill-<sha256 前 20 位>`。表单新建只收规范名；编辑时保留原名可以不规范。改名后 `id` 变化，`ref` 不变。
- 令牌：`stored`/`personal` 为 UUID，迁移时沿用旧记录的令牌，启停时更换；`project` 为 `sha256("project:<workspaceId>:<dir>")` 前 32 位，`builtin` 为 `sha256("builtin:<dir>")` 前 32 位。请求记录保存 `{ id, token }`，运行中复核。
- 模型工具：
  - 名称 `skill`，参数 `{ skill: enum(生效 id), path?: string ≤1024 }`。
  - 说明列出生效技能 `- <id>：<说明前 300 字>`，最多 60 个，超出写「另有 N 个技能未列出」。
  - 不传 `path` 时返回正文、「技能目录：<location>」与附带文件（最多 50 条）；传入时返回该文件文本。
  - `location`：`project` 为 `.claude/skills/<dir>`，其余为 `commandPath(本机目录, 工作区根)`，`builtin` 没有。
- 选用注入：`withSelectedSkill` 在本轮首条用户消息后附「【本轮所选工作流技能资料】…技能目录：…附带文件：…【技能资料结束】」，只改出站副本。
- 导入：
  - 文件夹复制跳过链接、`__pycache__`、`.git`、`node_modules`、`.DS_Store`、`*.pyc` 并计数，先写 `.incoming-<UUID>` 再改名。
  - 写到工作区时先 `checkRoot`，建好 `.claude/skills` 后再用 `workspaceDirectory` 核对。
  - 确认框按钮为 `["装为个人技能", "装到「<工作区>」", "取消"]`（无工作区时没有中间项），`detail` 写「共 N 个文件，跳过 M 项缓存、版本库或链接。」。
- 迁移：Main 初始化末尾、自动化派发前执行 `skills.migrate(extensions)` 一次。
  - 已有同 `scope + id` 的跳过；写完 `index.json` 才 `dropSkills()`，可重入。
  - 失败记 `skill-migration-failed` 日志，原因经 `listSkills` 的 `notice` 显示。
  - 迁移前 `local-extensions.mjs` 的 `list`、`tools`、`run` 已不返回技能条目。
- Claude Code 来源：
  - 扫描 `<home>/.claude/skills/*/` 与 `installed_plugins.json` 各 `installPath/skills/*/`。
  - Windows 另经 `wsl.exe --list --quiet`（UTF-16LE）与 `-d <名> -e sh -c 'printf %s "$HOME"'` 读各发行版，跳过 `docker-desktop*`，每次调用超时 10 秒。
  - 预览 `status` 为 `new`、`synced`、`conflict`、`invalid`、`unavailable`。
  - 导入时 Main 重新扫描，只接受 `sourceKey` 匹配的行；已同步（`origin.path` 相同）的覆盖，其余装为个人技能并记 `origin`。
- 「/」菜单：
  - `slashQuery` 只在值以「/」开头、光标前没有空白或第二个「/」时命中。
  - 命令 `new`、`compact`、`model`、`permission`、`plan`、`side`、`rename` 按英文前缀或中文名包含匹配；技能按 `id`、名称、说明包含匹配；都不匹配时不弹出。
  - 停用命令 `aria-disabled="true"` 并在说明行写原因。
  - `completionPicker` 的 `fresh` 是「列表打开后的第一次实际查询」，连续按键合并查询时保留到执行的那次。
  - 来源是 `agentUI.slashSource({ commands, workspace, loadSkills, onSkills, pick })`（`ui/agent.js`）：命令不等技能读取，立即返回。WSL 工作区读一次技能要 1～3 秒，0.1.12 曾因先等技能而在 1.5 秒内不弹菜单。
  - 技能按 `workspaceId`（`currentOwner()` 的草稿或会话）缓存 `{ list, loading }`：`fresh` 或没有条目时后台读取，同一工作区不并发；成功替换 `list`，失败保留旧 `list`。`fresh` 且没有 `list` 时先 `Promise.race` 等读取最多 `skillGrace`（150 ms）：本地工作区几十毫秒读完，首屏直接带技能、不闪占位项（不等时本地首次比 0.1.12 晚约 120 ms）。仍在读取且没有缓存、或缓存中没有任何匹配时，末尾追加停用的占位项「正在读取技能…」（分组「技能」）。
  - 读取结束调用 `completionPicker` 返回的 `update()`：列表开着就立即按当前输入重新查询（`refresh(keep, 0)`，不经 120 ms 输入合并），并按 `describe(item).name` 找回原高亮项（含停用项，方向键可以停在停用项上）；列表已关闭不重新打开。
  - `#workbench` 的 `managementchange`（进出任一管理页）调用 `slashSource.clear()`，技能页改动后不显示旧列表。
  - Windows 验收：`verify-slash-instant-windows.mjs` 用 WSL 工作区，并在主进程给 `composer-skills` 加 2 秒延迟复现慢读取，断言首次「/」500 ms 内列出命令与占位项；`verify-skills-plus-windows.mjs` 的 `slash()` 等占位项消失后再核对候选。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `SKILL.md` 无 YAML 头 / 头部无效 / name 或 description 不是文字 | 「技能文件须以 YAML 头部声明 name 和 description，并包含 Markdown 正文。」/「技能文件的 YAML 头部无效。」/「技能文件须声明文字类型的 name 和 description。」 |
| 名称 >64、说明 >1024 或为空；正文为空 | 「技能名称最多 64 个字符，说明最多 1024 个字符，且不能为空。」/「技能的 Markdown 正文不能为空。」 |
| `SKILL.md` 或附带文本 >256 KiB、非 UTF-8、是链接 | 「技能文件须为不超过 256 KiB 的普通 UTF-8 文本。」；工具读取时「只能读取不超过 256 KiB 的 UTF-8 文本文件。」 |
| 文件夹超过 2000 个文件或 50 MiB | 「技能「<名称>」超过 2000 个文件或 50 MiB，无法导入。」，整体拒绝 |
| 文件夹里没有 `SKILL.md` | 「所选文件夹里没有 SKILL.md。」 |
| 表单名称不规范 / 说明为空 / 正文为空 | 「名称只能用小写英文、数字和连字符，最多 64 个字符。」/「请填写说明，最多 1024 个字符。」/「请填写技能正文。」 |
| 与个人技能同名 / 与工作区技能同名 / 目标文件夹已存在 | 「已有同名的个人技能「<id>」。」/「工作区已有同名技能「<id>」。」/「「<名>」已存在，请换个名称。」 |
| 删除 `project` 或 `builtin` | 「工作区 .claude/skills 与内置技能不能在 Flower 里删除，可以停用。」 |
| 编辑内置技能 | 「内置技能不能编辑。」 |
| 选用、提交或工具调用时技能停用、被覆盖或令牌变化 | `resolve`：「技能已停用或安装状态已变化。」；worker 提交：「所选技能未启用或已失效，请重新选择。」；重新回答：「这一轮使用的技能已停用或卸载，无法按原技能重新回答。」 |
| 工具 `path` 为绝对路径或含 `..` / 链接逃出技能目录 / 文件不存在 | 「请提供技能目录内的相对路径。」/「只能读取技能目录内的文件。」/「技能里没有 <path>。」 |
| 重新同步时来源不存在 / 不是同步来的 | 「来源已不存在：<path>，已保留 Flower 里的副本。」/「这个技能不是从 Claude Code 同步来的。」 |
| 同步时编号不在本次扫描中 | `errors` 含「有来源已变化，请重新打开同步。」 |
| 没装 WSL / 某发行版超时或失败 | 只列 Windows 来源 / 该发行版一行 `unavailable`，「启动超时，已跳过。」或「无法读取，已跳过。」 |
| `index.json` 损坏 | 「技能记录无法读取。」/「技能记录格式无效。」；worker 组工具时忽略，保留其他工具 |
| 无工作区时导入 JSON 扩展 / 新建到工作区 | 「请先选择工作区，JSON 扩展按工作区安装。」/「请先选择工作区。」 |

### 5. Scenarios and Examples

- Normal：从文件夹导入 `qa-report`（含 `<skill-dir>/scripts/report.cmd`、`__pycache__`）为个人技能，确认框写「共 2 个文件，跳过 1 项」。在另一个工作区，模型调用 `skill({ skill: "qa-report" })` 得到「技能目录：<资料>\skills\<UUID>」，再经 `run_command` 审批运行脚本。
- Normal：工作区放入 `<workspace>/.claude/skills/qa-report/SKILL.md` 后，技能页列为「工作区技能」，同名个人技能写「被同名的工作区技能覆盖」，`available` 取 `place: "project"`；停用后个人技能接替。
- Base：0.1.11 按工作区导入的 `weekly-report` 启动后成为 `place: "stored"`，标识、启用状态、令牌不变，选用它的计划照常运行；其他工作区看不到。
- Base：编辑同步来的技能只改 `name`、`description` 与正文，`allowed-tools` 等其他 YAML 头字段原样保留（`parseDocument` 后 `document.set`）。
- Incorrect use：把「列表刚打开」在按键时算好再交给防抖后的查询。

  ```js
  const fresh = current?.source !== source;   // 第二次按键时已为 false
  timer = setTimeout(() => source.search(next.query, fresh), 120);
  ```

  「/」后 120 毫秒内再按键，第一次定时被清掉，读取技能的那次查询丢失，「/q」不列技能，或列出上一个会话的技能。
- Correct handling：打开时置位 `opening`，在定时回调里取出并清除；来源按会话保存读取中的 Promise，读取未返回时的后续查询等待同一次读取。
- Incorrect use：工作区写入后用有上限的 `catalog()` 回查刚写的文件夹并直接 `publicSkill(entry)`，超过 100 个文件夹时抛 TypeError。
- Correct handling：回查不到时按刚写入的名称、说明构造返回值。

### 6. Tests Required

- `testing/skills.test.mjs`：
  - 文件夹复制的跳过计数与超限拒绝。
  - 个人技能跨工作区；`skill` 工具读正文、附带文件，越界、二进制、缺文件、链接逃逸拒绝。
  - `.claude/skills` 实时生效、覆盖、停用不改文件、不能删除；表单校验与同名。
  - 编辑保留其他 YAML 头字段、改名换 `id`；内置技能不能编辑、可停用。
  - 工作区技能缓存：内容改了但修改时间与大小不变时沿用（证明没有重读），另一个实例读到现状；修改时间变化、启停、增删文件夹、改坏再修好、删除技能目录都在下一次读取时反映。
  - 迁移可重入与令牌保持；重新同步覆盖与来源缺失；`commandPath`；100 个以上工作区技能时新建仍正常返回。
  - 伙伴专属技能：不传伙伴时 `tools` 的名称、说明、参数与改动前相同（比较时去掉 `execute`，函数引用每次不同）且不建记录文件；只在传了对应伙伴时出现、排最前、同名胜过个人技能；`list`/`detail` 看不到；停用换令牌、旧令牌失效、个人技能接替；`skills/index.json` 只有个人条目。
- `testing/skill-sources.test.mjs`：
  - 用户目录与插件；UTF-16LE 发行版列表、`docker-desktop` 跳过、超时只跳过该发行版、没装 WSL。
  - 预览的五种状态。
- `testing/skills-host.test.mjs`（真实 Main、worker、回环模型）：
  - 迁移后计划照常运行且请求带技能正文；导入确认框按钮与跳过说明；跨工作区读附带脚本。
  - 历史里留有已不存在的 `flower_skill_*` 调用时下一轮照常发出。
  - 覆盖、打开文件夹、表单新建到工作区与复制为个人技能；同步与再同步、未知编号；选用注入带技能目录；重启不重复迁移。
- `testing/composer.test.mjs`：`slashQuery` 的命中范围；`completionPicker` 在「/」后 40 毫秒再按键时，合并后的查询 `fresh === true`，关闭后重开再次为 `true`。
- Windows `verify-skills-plus-windows.mjs`（参数第 4 个为改动前的候选包）：升级迁移、文件夹技能与脚本审批、工作区覆盖与停用、「/」菜单（逐字输入「/qa」）、新建与编辑、让 AI 帮我写、从 Claude Code 同步（假主目录，WSL 只读列出）、深色 660 宽。回归 `verify-ux-tier2-windows.mjs`（「@」补全共用补全器）、`verify-management-pages-windows.mjs`、`verify-local-skills-windows.mjs`、`verify-settings-pages-windows.mjs`。
