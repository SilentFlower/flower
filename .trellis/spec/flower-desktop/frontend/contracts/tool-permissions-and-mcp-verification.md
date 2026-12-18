# 工具权限与 MCP（校验矩阵与测试）

## Scenario: 工具权限与 MCP（校验、场景与测试）

> 契约与签名见 [工具权限、AI 自动审核与 MCP（契约与签名）](./tool-permissions-and-mcp.md)。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 帧的会话不是当前运行、子代理的父会话不符、工作区不符、类别未接入 | `deny`（工具报「未经批准」） |
| `mcp-call` 的连接键已不存在（服务被停用、编辑或退出） | 「MCP 服务未连接。请稍后重试，或在设置的 MCP 页检查该服务。」不进入审批 |
| MCP 的连接键是 `w:` 开头，但不属于本会话工作区 | `deny` |
| `decide-approval` 收到未知 choice | 「无效的审批选择。」 |
| 命令前缀词数越界（前缀记住方式） | 「无效的命令前缀。」 |
| 规则形状不符：完整命令为空、超过 16000 字或含 `\0`；固定位置不是绝对路径、超过 4096 字或含控制字符；完整命令或固定位置的 `decision` 不是 `allow` | 「无效的权限规则。」 |
| 规则页添加允许规则，或工作区未登记 | 「规则页只能添加拒绝规则。」/「请选择已授权的工作区。」 |
| 自动编辑下命令判断不了是否只读（语法、程序或选项不在清单、路径越界、后台命令） | 审核开启时先交 AI 审核；不放行或关闭审核时照旧询问 |
| AI 审核：模型回 `allow: false`、输出不是合格 JSON、HTTP 错误（401 等不重试的）、20 秒没回、没有可用模型 | 照旧出审批卡，`review` 为 `{ reason }` 或 `{ failed: "模型出错" \| "无法读懂审核结果" \| "超时" \| "没有可用的模型" }` |
| `setWriteMode(session, "ask")`、伙伴或自动化保存 `writeMode: "ask"` | 「无效的会话权限选择。」/「请选择新对话的权限。」/ 表单校验错误 |
| 读盘遇到旧值 `ask`（会话、草稿缺省、伙伴、自动化、首个会话标记） | 读为 `auto`；自动化文件读盘时改写落盘，其余在下次保存时落盘 |
| sed 带 `-i`/`-e`/`-f`、脚本含 `w`/`e`/`r` 或换行、替换带文件或带 `w`/`e` 标记；`{a,b}`、`x{1..3}`、词首 `{`、git 以外或以 `-` 开头的词里的大括号；`--*`、短选项带通配；未加引号的 `^` 开头、`#`、词首 `=` 紧跟命令名 | 不算只读，照旧询问 |
| 禁止的长选项写成缩写（`sort --out=`、`sort --compress-prog=`、`git grep --open-files=`、`date --se=`、`tail --fol`）；git 任一子命令带 `--output` 或其缩写 | 不算只读，照旧询问 |
| 自动编辑下写 `.git` 内的文件 | 询问，审批卡副标题「改 Git 内部文件（.git 目录）需要你确认…」、位置标「Git 内部文件」，记住只记这一个位置 |
| 某个服务的密钥无法解密 | 列表中只有该项为 `failed` 并带错误说明，其余照常；本轮不提供它的工具 |
| 登录被取消 / 超过 5 分钟 | 「已取消登录。」/「登录超时，请重试。」 |

### 5. Scenarios and Examples

- Normal：自动编辑档，模型调用 `mcp__echo__echo` → 审批卡显示「echo · echo」和参数 → 选「始终」→ 规则 `{ category: "mcp", match: { server: "echo", tool: "echo" } }`，同一工作区不再询问。
- Base：旧会话没有 `writeMode` 和 `toolAllows` → 按 `auto` 处理，`write_report` 与升级前一致，命令和 MCP 仍然询问。降级后遇到 `full` → 回落为 `read`。
- Incorrect：在 authorize 里等待 MCP 连接，或在 worker 里缓存工具清单。前者会让读取历史卡住最多 10 秒；后者在切到只读后仍会把工具交给模型。
- Correct：authorize 只取已连接的工具，打开会话时预热；权限档改变后，下一次 authorize 立即反映。
- Incorrect：读取 Claude Desktop 配置时回退成「整份文件是服务表」，会把偏好设置当成几十个无效服务。Correct：导入用 `importMap`，只认 `mcpServers`。
- Incorrect：给复合命令 `mkdir -p /tmp/a && printf x > /tmp/a/b` 记前缀 `mkdir -p`，之后 `mkdir -p x && rm -rf .` 也会被放行。Correct：复合命令只记 `{ command }` 全文，多一个字也重新询问。
- Normal：自动编辑，WSL 工作区里模型运行 `cd /root/project/flower && head -60 apps/desktop/CHANGELOG.md && echo "===" && wc -l README.txt` → `readOnly` 为真，不出审批卡；`rm a.txt` → 询问。
- Incorrect use：只读判定放行 `rg 关键词 *`。模型先在自动编辑下新建文件 `--pre=./x.sh`，通配展开后 rg 把它当成选项执行 x.sh。Correct：以 `*` `?` `[` `^` `-` 开头的通配词不算只读（`src/*.ts`、`./*.md` 可以；`^` 在 zsh 扩展通配里是取反）。
- Normal：`cd /root/project/flower && sed -n '1,12p;60,72p' a.js`、`ls src/*.mjs | sed 's|.*/||'`、`git rev-parse v1^{commit}`、`grep -rn x --include=*.md .` 都不出审批卡。
- Incorrect use：禁止选项按全名或「全名=」匹配。`sort --compress-prog=./x.sh -S 64K -T . 大文件` 会执行 x.sh，`git grep --open-files=sh 关键词` 会用 sh 运行匹配到的文件，都绕过审批。Correct：长选项按前缀比较（`abbreviates`），git 所有子命令禁 `--output`。
- Incorrect use：按「程序名是 sed」放行，或替换只核对前两个分隔符之前的部分。`sed 's/a/b/w ~/.bashrc'` 会写文件，`sed '1e rm -rf .'` 会执行命令。Correct：只认带 `-n` 的按行打印与不带文件的单条替换，标记按白名单核对，其余照旧询问。
- Incorrect use：放行 `git status` 却允许自动编辑直接写 `.git/config`，模型写入 `core.fsmonitor = ./x.sh` 后跑 `git status` 就执行了 x.sh。Correct：写入 `.git` 按固定位置询问。
- Normal：命令等待批准时把档位切到「完全访问」并确认 → `reconsiderApprovals` 放行，命令随即运行；切到「只读」→ 工具收到「当前会话为只读，不能运行命令。」。
- Normal：自动编辑、审核开启，模型运行 `npm test` → 审核回 `{"allow":true,"reason":"只运行测试"}` → 不出卡直接运行，工具步骤标「AI 已审核」（悬停为理由）；同一会话再跑 `npm test` 不再请求审核。
- Base：审核回 `{"allow":false,"reason":"会改全局 npm 配置"}` → 审批卡多一行「AI 审核：没有放行：会改全局 npm 配置」；关闭审核后同一命令出卡、没有该行，也不请求审核模型。
- Incorrect use：把工作区外写入或打开网站也交给 AI，或让 AI 的 `allow: false` 直接拒绝。前者让提示注入能越过工作区边界；后者让误判悄悄拦掉用户要做的事。Correct：只审核原因为 `mode` 的命令与 MCP，AI 只能放行，其余照旧询问。
- Incorrect use：升级后把旧资料里的 `ask` 当作未知值回落只读。原来能改文件的会话、伙伴和自动化突然只读，日报等计划被拦。Correct：读盘先 `migrateWriteMode`（用户决定迁为自动编辑），只有其它未知值回落只读。

### 6. Tests Required

- `testing/readonly-commands.test.mjs`：posix 与 PowerShell 的放行用例（含用户截图里的复合命令、git 各查看子命令、`2>/dev/null`、附加目录）与拒绝用例（写入、重定向、命令替换、变量、子 shell、后台、工作区外路径与 `..`、各禁止选项、`*` 开头的通配词、git 全局选项与写操作、PowerShell 的变量、脚本块、调用运算符、点源、provider 路径）；sed 的放行写法（截图那条、分号连写、`$p`、`10,$p`、`-nE`、`--quiet`、管道里 `s|…|…|`、`s#…#…#2`、`-n s///p`）与拒绝写法（`-i`、`-i.bak`、`--in-place`、`-ni`、`-e`、`-f`、`-s`、缺 `-n` 的打印、`1w`、`;w`、`1e`、`r`、正则地址、多行脚本、双引号或未加引号的 `$`、替换带文件或 `-`、`w`/`e`/`gw` 标记、两位数标记、带地址替换、缺分隔符或多一个分隔符、`y`、反斜杠分隔符）；字面大括号（`HEAD@{1}`、`stash@{0}`、`@{-1}` 放行，`{a,b}`、`a{b,c}`、`x{1..3}`、`{a}`、`x{a b}`、`HEAD@{2.days.ago}`、单独 `}`、git 以外的 `ls x{a}`、`uniq a{bc}`、`rg foo --{p}re=x`、`find . -{e}xec`、`git log -{-}output=x` 询问）；禁止长选项的缩写（`sort --out=`、`--outp`、`--compress-prog=`、`--co=`、`tail --fol`、`--re`、`date --se=`、`rg --pr=` 询问，`sort --reverse`、`tail --lines=5`、`rg --pretty` 放行）；git 写文件与调用程序的选项（`grep --open-files=`、`--open=`，`reflog`/`shortlog`/`blame`/`log` 带 `--output` 或 `--outp`，`status --o=`，`config --unset-a`、`--repl` 询问；`diff --ours`、`reflog -5`、`shortlog -sn`、`blame -L`、`config --get --global` 放行）；zsh 扩展语法（`rg foo ^bar`、`git log ^main HEAD`、`rg foo -^x`、`grep ^foo`、`rg foo x#--pre=y`、`echo a#b`、`cat =ls`、`cat =./x`、`cat .^x/secret` 询问，`echo ===`、`echo =`、`git show HEAD^`、`git diff HEAD~1`、`git rev-parse HEAD^^`、`grep '^foo'`、`grep 'a#b'` 放行）；选项值通配（`--glob=*.ts`、`--exclude=*.min.js` 放行，`--*`、`-*`、`--include=../*`、`--*=x` 询问）；新命令（`tac`、`cksum`、`base64`、`df`、`test`、`type` 放行，`base64 -o/--output` 询问）；awk 与 `for` 循环仍询问；`commandScope` 的 WSL、本机 Windows 与其它平台。
- `testing/readonly-commands-desktop.test.mjs`（真实 Main、worker 与回环模型）：自动编辑下只读复合命令（含 `sed -n '2p'`，输出里有第二行）与 `git status` 不出审批卡；`rm` 出卡；写 `.git/description` 出卡（`git: true`、`remember: "path"`），「本会话内」后同一位置不再问，写其他文件直接放行；`ls` 不请求审核模型、`setWriteMode("ask")` 被拒；群里甲选「本群内」后乙同一命令不出卡，清空记录后重新询问。
- Windows `verify-readonly-commands-windows.mjs`：见 `windows-verification.md`。
- `testing/permissions.test.mjs`：只读命令只在自动编辑放行、拒绝规则与凭据与只读档优先、对 MCP 无效；`.git` 写入各档位、「允许写入工作区」放不过、固定位置能放行、读取不受影响；三档默认表、`migrateWriteMode` 与未迁移的 `ask` 按只读、凭据位置（含项目内 `.npmrc` 不受限）、工作区外、拒绝规则优先于完全访问、复合命令不匹配前缀允许规则、分词与前缀；完整命令多一个字不命中且不作拒绝用；固定位置只放行同一路径（分隔符与大小写不敏感），凭据位置不能借它放行。
- `testing/permission-rules.test.mjs`：按工作区持久化、去重、并发写入、损坏文件抛错；完整命令与固定位置的保存、读回、去重、删除，拒绝形式与相对路径被拒。
- `testing/edit-command-desktop.test.mjs`：复合命令 `remember === "command"` 且无 `prefixes`，本会话内第二次不询问；工作区外写入「始终」得到 `{ path }` 规则，同一路径不询问、另一路径询问；运行中切换档位对等待项的四种结果。
- `testing/permission-approval.test.mjs`（真实 Main、worker 与回环模型）：三档下 `write_report` 的行为与 `setWriteMode("ask")` 被拒；命令（`node --version`）的本会话允许只在本会话生效、始终允许作用于工作区、删除后恢复询问，首张卡 `review` 为 `{ reason: "测试缺省不放行" }`；拒绝规则在完全访问下生效；规则文件损坏时降级为询问。
- `testing/auto-review.test.mjs`：`reviewContext` 的首条 system、环境、工作区、`<user_request>`、`<tool_call>`（命令与 MCP）与截断（命令 4000、用户消息 2000，超出加「…」），没有用户消息时注明；`parseReview` 的纯 JSON、围栏、理由折叠与 120 字、各种不合格输入；`runReview` 的结果、读不懂、error 事件与取消。
- `testing/auto-review-desktop.test.mjs`（真实 Main、worker 与两个回环模型）：放行不出卡、命令运行、审核请求带命令与用户消息且关闭推理、`tool-review` 帧带理由；同命令第二次不再请求审核；不放行、读不懂、401、超时（约 20 秒）各出卡并带对应 `review`；工作区外写入出卡不审核；关闭审核出卡不审核；另选审核模型后请求发给它，删除服务商后 `missing` 为真并回落当前模型；设置校验与重启后保留；旧资料 `ask`（会话、草稿缺省、伙伴、自动化）重启后为 `auto`，自动化文件已改写。
- 回环模型（`testing/mock-model.mjs`）按系统提示含「审核工具调用」识别审核请求，记在 `observations.reviews`，由 `reviewReply(body, model)` 应答，缺省 `{"allow": false, "reason": "测试缺省不放行"}`，既有审批断言因此照旧出卡。
- `testing/mcp.test.mjs`：stdio 连接、关闭后进程退出、密钥不落明文、stderr 失败原因、`.mcp.json` 信任与文件变化、导入只认 `mcpServers`、改名导入、密钥无法解密只标记该项。
- `testing/mcp-oauth.test.mjs`（`fixtures/mcp-oauth-server.mjs`）：需要登录 → 授权 → 调用 → 刷新 → 退出登录；注册、换令牌、调用都经过注入的 fetch；取消登录后不保存令牌；回调在 `openExternal` 返回之前送达时登录仍完成。
- `testing/mcp-desktop.test.mjs`：审批与始终允许、调研子代理只拿只读工具、运行中停用服务报「未连接」、只读档不提供 MCP。
- Windows `verify-mcp-permissions-windows.mjs`：`.cmd` 启动 stdio、DPAPI 无明文、键盘审批、规则删除、`.mcp.json` 信任、660 像素深色、退出后无残留进程。
- Windows `verify-ink-session-windows.mjs`：复合命令「本会话内」后不再询问；多行命令「始终」后规则页显示「完整命令」与首行、删除后再次询问；运行中切到完全访问（菜单内确认）放行等待项；切回自动编辑后命令卡带「AI 审核」一行，切到只读拒绝。
- Windows `verify-auto-review-windows.mjs`：见 windows-verification.md「AI 自动审核」。
