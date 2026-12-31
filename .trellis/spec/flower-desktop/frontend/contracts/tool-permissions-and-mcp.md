# 工具权限、AI 自动审核与 MCP（契约与签名）

## Scenario: 工具权限与 MCP

### 1. Scope / Trigger

- 触发：改动 `permissions.mjs`、`permission-rules.mjs`、`auto-review.mjs`、`mcp.mjs`，Main 的 `authorizeVerdict` / `approvalRequest` / `permissionDecision` / `reviewTool` / `reviewTarget` / `rememberedRule` / `reconsiderApprovals` / `set-write-mode` / `set-auto-review` / `mcpTools` / `callMcp` / `warmMcp`，worker 的 `requestApproval` / `hostCall` / `mcpCatalog` / `mcpTool`，Host 的 `approval` / `mcp-*` 帧，审批卡（`renderer.js` 的 `renderApproval`）、`tool-review` 帧，或 `ui/tool-settings.js`。
- 权限只是审批关口，不是系统沙箱：命令或 MCP 工具获批后能做什么不受 Flower 限制。密钥与 OAuth 令牌只在 Main 中解密。

### 2. Signatures

```js
// 会话权限档：writeModes = permissionModes = read | auto（界面名「自动编辑」）| full；未设置为 auto，未知值回落 read
// 「请求批准」（ask）已删除（2026-12-16）：migrateWriteMode(mode) 把读盘得到的 "ask" 换成 "auto"，其余原样
migrateWriteMode(mode) // 会话、草稿缺省（storedWriteMode）、伙伴（storedPartner）、自动化计划与执行（load 时改写落盘）、首个会话标记都先迁移；IPC 保存 ask 一律按无效值拒绝
// AI 自动审核（auto-review.mjs，纯函数）与设置
reviewContext({ request, shell, roots, userText }) // → { messages }：系统提示含「审核工具调用」；<user_request>/<tool_call> 中是数据
parseReview(text) // → { allow: boolean, reason: string(≤120) } | undefined：纯 JSON 或 ```json 围栏
runReview(open, context, signal) // → 结果；模型 error 事件抛出原文，读不懂抛「无法读懂审核结果」
// workbench.json：autoReview: { enabled: boolean（缺省 true）, model?: { serviceId, modelId } }；state().autoReview = { enabled, model: ref|null, missing }
setAutoReview({ enabled?, model?: ref|null }) // IPC set-auto-review；enabled 非布尔「无效的自动审核设置。」，模型不在模型库「请选择模型库里的模型。」
// Main → 渲染层：{ kind: "tool-review", sessionId, toolCallId, reason }（AI 放行的命令）；审批卡数据另有 review: { reason } | { failed }
evaluatePermission({ mode, request, rules, sessionAllows, inside, home }) // → { decision: "allow"|"ask"|"deny"|"read", reason }
// worker → Host → Main
{ kind: "approval", id, session, workspaceId, requestId, runId, category: "read"|"write"|"command"|"mcp"|"web", ...request, subagent? } // read 与文件写入字段见「工作区编辑与命令工具」，web 见「联网」
{ kind: "cancel-approval", id }                                  // Main → worker：{ type: "approval-decision", id, decision }
{ kind: "mcp-tools", id, session /* 父会话或草稿 */, workspaceId } // → { type: "mcp-tools-result", id, result: descriptor[] } | { error }
{ kind: "mcp-call", id, session, workspaceId, requestId, runId, key, tool, args, subagent? } // → { type: "mcp-call-result", id, result: { content, isError } } | { error }
{ kind: "cancel-host-call", id }
// descriptor：{ key: "g:<serverId>"|"w:<workspaceId>:<name>", server, tool, toolName: "mcp__<server>__<tool>", description, inputSchema, readOnly }
// preload
decideApproval(id, "once"|"session"|"always"|"deny", prefixLength?) // 命令前缀只传词数；复合命令忽略
setWriteMode(session, mode) // 运行中也可调用；保存后按新档位重新裁决本会话（含子代理）等待中的审批
// 审批卡数据：remember: "prefix"|"command"|"path"|"workspace"|"host"|"tool"（记住方式；记不成规则或企业要求确认时为空，只给「仅这一次」）；outside：工作区外或 Git 内部的固定位置；prefix、prefixes 只在 remember === "prefix" 时下发
listPermissionRules() / addPermissionRule(workspaceId, { category, match, decision: "deny" }) / deletePermissionRule(workspaceId, id)
listMcpServers() /* → { servers } */ / saveMcpServer(input) / addMcpJson(text) / deleteMcpServer(id) / toggleMcpServer(id, enabled) / refreshMcpServer(id)
importMcpPreview() / importMcp([{ app, name, as? }]) / workspaceMcp(session) / trustWorkspaceMcp(session, sha256)
mcpSignIn(id) / cancelMcpSignIn(id) / mcpSignOut(id)
// state()：approval（当前会话第一项）、approvalCount、mcpRevision；会话条目 toolAllows（不随分叉、编辑重发复制）
// 只读命令（readonly-commands.mjs，纯函数）与命令环境范围（shell-runner.mjs）
readOnlyCommand(command, { shell: "posix" | "powershell", cwd, roots }) // → boolean，判断不了一律 false
commandScope(root, folders, platform) // → { shell, cwd, roots }：Windows 本机工作区为 powershell，其余 posix；WSL 换成 Linux 路径
isGitInternal(path) // 任一段为 .git（不分大小写）
// evaluatePermission 的命令请求可带 readOnly: true（Main 算出），放行时 reason 为 "read-only-command"
// 审批卡数据：写入 .git 内的文件时 git: true，remember 为 "path"
```

### 3. Contracts

- 裁决顺序：
  1. 凭据位置拒绝：任意位置的 `.ssh` / `.aws` / `.gnupg` / `.azure` / `.kube`，以及主目录下的 `.docker/config.json`、`.git-credentials`、`.npmrc`。
  2. 工作区拒绝规则拒绝。
  3. 只读档对写入、命令、MCP、网页操作（`browser`）返回 `read`；读网页（`web`）不在此列，只读档照样按网站询问。改应用自己（`app`）也不在此列：三档都询问，不适用任何规则，见 [应用自管理](./app-control.md)。
  4. 非完全访问的工作区外操作，以及写入 `.git` 内的文件（`isGitInternal`），都询问；只有覆盖全部这类路径的固定位置允许（本会话或规则，`{ path }`）能放行，其它允许规则（含「允许写入工作区」）不能放宽这一条。
  5. 本会话允许或工作区允许规则放行；之后自动编辑下请求带 `readOnly: true` 的命令放行（`read-only-command`）。
  6. 按档位默认值裁决：`auto` 放行工作区内写入与网页操作（含在网页里运行脚本），命令、MCP 与读网页询问；`full` 全部放行；`web` 在 `read`、`auto` 下都是询问；`browser` 与写入同档（`read` → `read`）；`computer` 只读档 `read`，其余放行（开关默认关闭，几类动作另行每次确认），见 [操作电脑](./computer-use.md)。
  7. AI 自动审核（Main `authorizeTool`，裁决之后、发审批卡之前）：只处理 `owner.writeMode === "auto"`、`autoReview.enabled`、类别为 `command`（含后台）、`mcp` 或 `web`（读网页与浏览器打开网站的每一跳）、`permissionDecision` 的原因为 `mode` 的询问。`outside`（工作区外、.git 内）、`rules-unavailable`（规则读不出）、凭据（已拒绝）、规则与本会话允许、只读档与完全访问都不经过审核。
     - 网页先查已知网址（`known-links.mjs`，按父会话记在内存）：用户亲口写的完整网址（只认那一个；只说域名且是常见后缀时认它的 https 首页，免得把 `README.md` 当成网站）、搜索服务返回的网址（本机与内网除外）、已读网页里同源的链接、常用搜索引擎首页与只带搜索词和翻页的结果页。这些不是模型拼的，直接放行（`by: "permission"`，理由 `known-link`），省掉一次几秒的模型调用。用户文字只在 `submitRun` 记，伙伴委派、群里别人的发言与目标续轮不算用户写的，否则可借它们洗白网址。
     - 再查内存里的会话放行记录 `reviewedCalls`（键：命令全文，或 MCP 的服务/工具/参数 JSON；网页按完整网址，不按网站复用，因为路径与参数都能把数据带出去）。审核返回后重新裁决，已离开自动编辑或关掉审核时照常出卡；跳转与点击引起的浏览器导航仍不另审，见 browser-agent.md，命中直接放行并发 `tool-review`（理由「本会话已审核放行过同一调用。」）。
     - 否则 `reviewTool`：模型按「`autoReview.model`（在模型库中）→ 会话实际模型（`partnerTarget(partnerOf(owner))`，伙伴与群成员的固定模型）→ 当前模型」选；上下文带 `commandScope` 的环境与工作区根、`runtime.call("history", { session: owner.id })` 里最后一条有原话的一轮（`spokenWords`：原话加已送达的插话，后说的为准，超长先截原话）；`openModelStream({ purpose: "review", reasoning: undefined, maxTokens: 300 })`，`AbortSignal.any([请求取消, 20 秒])`；用量按 `usageSource` 只计入按天统计。
     - 放行（`allow: true`）：记入 `reviewedCalls`（每会话最多 200 条），有 `toolCallId` 时发 `tool-review`，返回 `allow`。不放行或失败：照常发审批卡，`prompt.review = { reason }` 或 `{ failed: "超时" | "模型出错" | "没有可用的模型" | "无法读懂审核结果" }`。AI 只能放行，不替用户拒绝；审核期间请求取消返回 `deny`。
     - 日志只记 `{ category: "auto-review", kind, decision: "allow" | "ask", failure? }`，不记命令原文。
     - 渲染层：`receiveToolReview` 调 `agentUI.markReviewed(toolCallId, reason)`，记进 `ui/agent.js` 的 `toolReviews`（最多 200 条，只在本次运行中）；`toolSteps` 渲染时按 `toolCallId` 查表：单步在步骤名后加 `.tool-reviewed`「AI 已审核」（`title` 为理由），合并成组时组标题加「AI 已审核」或「AI 已审核 N 条」、展开后每条各带标记。主时间线、群聊面板（`ui/group-chat.js` 同用 `toolSteps`）与读回的历史行共用这张表，不在步骤对象上存标记，所以通知先于步骤到达、本轮结束换成历史行时都不丢。
     - 设置 › 权限规则的「AI 自动审核」组只在 `autoReview` 或模型库（服务 ID、名称、模型 ID）变化时重绘；工作台状态在任务运行时推送频繁，每次都重建会让打开的「审核用的模型」菜单选项被替换、焦点丢失。保存失败时强制按当前状态重绘以复原开关。
     - `reconsiderApprovals` 重新裁决不调用审核。
- 只读命令（自动编辑档的前台命令，Main `permissionDecision` 用 `commandScope(workspace.root, workspace.folders 的 root)` 算出 `readOnly`；后台命令、其它档位不算）：
  - posix：分隔只认 `&&`、`||`、`;`、`|`、换行；重定向只认丢到 `/dev/null` 与 `2>&1`；命令替换、任何 `$`（双引号内也算）、未加引号的 `{` `}` `(` `)`、单个 `&`、`<`、heredoc、任何未加引号的 `#`、词首 `=` 紧跟命令名（`=ls`；`echo ===` 不算）、以 `*` `?` `[` `^` `-` 开头的通配词（会展开成以「-」开头的文件名被当成选项）一律不算只读。macOS/Linux 用登录 shell（可能是 zsh）运行命令，所以按 zsh 也要成立：`^` 是扩展通配的取反（`^bar` 展开出除 bar 外的所有文件）、`x#` 是扩展通配、词首 `=ls` 换成命令路径（`===` 在 zsh 里找不到名为 `==` 的命令，只会报错）。两个例外：`git` 段里不以 `-` 开头的词中间、内容只含字母数字下划线连字符的大括号按字面（`v1^{commit}`、`HEAD@{1}`；bash 只在有逗号或 `..` 时展开，`{` 作为独立词才是复合命令；zsh 的 BRACE_CCL 会把它拆成单个字符，限在 git 修订号里、不拼选项才无害）；以 `--名字=` 开头的词值里可带通配（`--include=*.md`，展开后只能是同名选项换了值）。禁止的长选项按前缀比较（`abbreviates`）：`=` 前的部分是某个禁止全名的前缀（至少 `--` 加一个字母）就算命中，因为 GNU 工具与 git 都接受唯一前缀（`sort --compress-prog=` 即 `--compress-program=`）。每段首词在查看清单里（`cd` 只能进工作区内目录，`pwd` `echo` `printf` `true` `false` `test` `type` `ls` `cat` `tac` `head` `tail` `wc` `nl` `file` `stat` `du` `df` `tree` `find` `grep` `egrep` `fgrep` `rg` `sort` `uniq` `cut` `tr` `column` `diff` `cmp` `basename` `dirname` `realpath` `readlink` `which` `md5sum` `sha1sum` `sha256sum` `cksum` `base64` `whoami` `id` `uname` `date`、`sed`、`git`），且不带各自的禁止选项（`tail -f/-F/--follow`、`tree -o`、`find -exec/-execdir/-ok/-okdir/-delete/-fprint*/-fls`、`rg --pre`、`sort -o/--output/--compress-program`、`uniq` 第二个操作数、`base64 -o/--output`、`date -s/--set`）。
  - `sed`（`sedReadOnly`）：选项只认可连写的 `-n -E -r -z` 与 `--quiet` `--silent` `--regexp-extended` `--zero-terminated` `--posix`；第一个操作数是脚本，不能含换行。带 `-n`（或 `--quiet`/`--silent`）时脚本按 `;` 拆开每条匹配 `/^(?:\$|\d+(?:,(?:\d+|\$))?)?p$/` 即放行，可带文件；否则只在不带文件时认单条 `s` 替换（`sedSubstitution`）：分隔符任意（不能是 `\`），跳过转义找到两个分隔符即停，剩下的标记匹配 `/^[gpimIM]*[1-9]?[gpimIM]*$/`。`-i`、`-e`、`-f`、`w`/`e`/`r` 命令与标记、带地址的替换、替换带文件、正则地址都不算只读。`$` 只能写在单引号里（分词在其它位置遇到 `$` 一律判为非只读）。
  - `git`：全局选项只允许 `--no-pager`；子命令 `status`、`diff`、`log`、`show`、`blame`、`rev-parse`、`ls-files`、`describe`、`shortlog`、`cat-file`、`grep`（不带 `-O`、`--open-files-in-pager` 及其缩写）、`reflog`（无子命令或 `show`）、`branch`/`tag`（只列出）、`remote`（无参数或 `-v`）、`config`（只读取，写操作按前缀比较）、`stash list`；所有子命令都不能带 `--output` 及其缩写（log、diff、show、blame、shortlog、reflog 都认它写文件）。git 读的 `.git/config` 能执行程序（`core.fsmonitor` 等），所以写入 `.git` 一律询问（裁决第 4 条）。
  - PowerShell：`$`、反引号、`(` `)` `{` `}` `[` `]`、`@`、`&`、`<`、`#`、点源、`&&`/`||` 不算只读；弯引号（PowerShell 也当引号，看着在引号里的 `;` 会断开命令）出现在任何位置、长横线与全角空格出现在引号外也不算；重定向只认 `2>&1`；清单为 `Get-ChildItem`、`Get-Content`（不带 `-Wait`，参数名按前缀判断）、`Get-Item`、`Get-Location`、`Set-Location`（只能进工作区内目录）、`Select-String`、`Measure-Object`、`Select-Object`、`Sort-Object`、`Test-Path`、`Resolve-Path`、`Get-FileHash`、`Write-Output`、`Format-Table`、`Format-List`、`Out-String`、`Get-Date` 及其常用别名，以及 `git`（同上）。
  - 路径：以根、`~`、盘符、`\\` 开头，带 provider 前缀（`HKLM:`）或含 `..` 段的词，以及选项值（`--file=`、`-Path:`、`-f/…`）里的路径，解析后都要落在工作区或附加目录内；`~` 一律算工作区外。
  - 凭据位置、拒绝规则、只读档仍在前，命中时只读命令也被拒绝或只读。
- 规则按工作区保存在 `<资料目录>/permission-rules.json`（`schemaVersion: 1`）。`match` 按类别：
  - 命令：`{ prefix: string[] }`（≤8 词），或完整命令 `{ command: string }`（≤16000 字，只能是允许，全文一字不差才命中，复合命令也可用）。
  - 读取与写入：工作区写入 `{ scope: "workspace" }`，或固定位置 `{ path: <绝对路径> }`（≤4096 字，只能是允许；请求的每个路径都与之相同才命中，统一分隔符并忽略大小写）。
  - MCP：`{ server, tool }`。
  - 网站（`web`）与网页操作（`browser`）：`{ host }`，允许与拒绝都可；`webHost` 规范化为 URL 的 `host`（小写、中文域名转 punycode、非默认端口带端口号），与请求的 `host` 完全相同才命中。两个类别的规则互不通用：允许读取某网站不等于允许在上面操作。
  - 含 `;`、`&&`、`||`、`|`、重定向、换行、反引号、`$(` 的命令不匹配前缀允许规则。拒绝规则只按前缀，对每一段都生效。
  - 规则文件不升版本：降级到不认识新形状的旧版时，旧版把整份规则文件判为无法读取（降级为询问）；会话允许项（`workbench.json` 的 `toolAllows`）中不认识的形状被静默丢弃。
  - 文件损坏时 `list` 抛错，Main 把非读取的放行降级为询问，不能当作没有拒绝规则。
- 审批卡：审批提供「仅这一次 / 本会话内 / 始终」（记不成规则的，如前缀里有超过 200 字的词，只给「仅这一次」），记住方式由 `rememberedRule(request, workspace, prefixLength)` 决定：简单命令按卡片选的前缀（`prefix`），复合命令按完整命令（`command`），工作区外的读写按第一个工作区外路径（`path`），工作区内写入按 `workspace`，MCP 按服务与工具（`tool`）。界面无法传入词数以外的规则内容。允许规则只能来自审批卡，规则页只添加拒绝规则（显示「完整命令」时只显示首行，悬停看全文），且只列出已登记（收到过消息）的工作区。
- 运行中切换权限：`set-write-mode` 不再因 `sessionBusy` / `subagentsBusy` 拒绝。每次工具调用都按父会话当时的 `writeMode` 裁决，所以改动从下一个操作起生效，运行中的命令不中断。保存成功后 `reconsiderApprovals(owner)` 对 `prompt.session === owner.id` 的每个等待项重跑 `permissionDecision`，结果不是 `ask` 就以该结果结束等待（完全访问放行、只读返回 `read`、命中拒绝规则 `deny`），裁决出错按继续等待处理。渲染层切到「完全访问」先在菜单内确认；`state().writeModeBusy` 仍保留，供「重新回答」说明禁用原因。
- MCP 在 Main 中运行：
  - 全局服务保存在 `mcp-servers.json`，`secret`（环境变量、请求头、clientSecret）与 `oauth` 用 `safeStorage` 加密，加密不可用时拒绝保存。
  - 工作区 `.mcp.json` 按 sha256 记在 `mcp-trust.json`，哈希不一致即视为未信任、不启动。信任后立即后台连接。
  - 运行时读取历史、估算用量时也会调用 authorize，所以 `mcpTools` 用 `tools(workspace, { wait: false })`：只返回已连接的服务，打开或切换会话时由 `warmMcp` 预先连接。worker 不缓存清单。
  - 只读档返回空清单；侧边追问不请求；只读角色的子代理只保留 `readOnly` 的工具。MCP 工具 `executionMode: "sequential"`。
  - 导入外部文件只认显式的 `mcpServers`；粘贴 JSON 还接受 `servers` 或直接的服务表。
  - 正式应用注入 `net.fetch`：HTTP 传输、令牌刷新和登录都经过它。登录用 `McpOAuthProvider` + `OAuthCallbackServer` + `authorizeMcp(provider, { fetch })`，不用写死全局 fetch 的 `startMcpSignIn`。「已登录」以持有 `tokens.access_token` 为准。
  - 登录顺序：`authorizeMcp` 返回 `REDIRECT` 后，先 `provider.state()`，再 `callback.waitForCallback(state)` 登记等待，最后 `openExternal`。`OAuthCallbackServer` 不缓存未登记的 state，早到的回调会收到 400，登录会挂到 5 分钟超时；已登录的身份服务会立刻跳回。等待与取消用的 Promise 都先 `.catch(() => {})`，因为登录完成后超时信号仍会触发。
  - `will-quit` 调用 `mcp.closeAll()`，stdio 进程树由 `pi-mcp` 结束（Windows 上 `taskkill /T /F`）。
