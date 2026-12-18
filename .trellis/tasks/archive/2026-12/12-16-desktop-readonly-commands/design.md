# 设计：自动编辑放行只读命令、群里批准一次全群生效

## 只读命令判定（新模块 `workbench/readonly-commands.mjs`，纯函数）

```js
readOnlyCommand(command, { shell: "posix" | "powershell", cwd, roots }) → boolean
```

- `cwd` 为命令起始目录、`roots` 为工作区与附加目录在命令环境里的写法（WSL 用 `commandPath` 换成 Linux 路径；PowerShell 为 Windows 路径，不分大小写）。判断不了一律 `false`。
- posix（登录 shell、WSL bash）：
  - 词法：按单引号、双引号、反斜杠切词与分段；分隔只认 `&&`、`||`、`;`、`|`、换行。出现命令替换（`$(`、反引号）、任何 `$`（双引号内也算）、未加引号的 `{` `}` `(` `)`、单个 `&`、`<`、heredoc，返回 false。重定向只认 `2>/dev/null`、`>/dev/null`、`2>&1`。
  - 每段首词在清单里，选项不在该程序的禁止集合里：`cd`（必须带一个工作区内目录）、`pwd`、`echo`、`printf`、`true`、`ls`、`cat`、`head`、`tail`（禁 `-f`/`-F`/`--follow`）、`wc`、`nl`、`file`、`stat`、`du`、`tree`（禁 `-o`）、`find`（禁 `-exec`、`-execdir`、`-ok`、`-okdir`、`-delete`、`-fprint*`、`-fls`）、`grep`/`egrep`/`fgrep`、`rg`（禁 `--pre`）、`sort`（禁 `-o`、`--output`、`--compress-program`）、`uniq`（至多一个操作数）、`cut`、`tr`、`column`、`diff`、`cmp`、`basename`、`dirname`、`realpath`、`readlink`、`which`、`jq`、`md5sum`、`sha1sum`、`sha256sum`、`whoami`、`id`、`uname`、`date`（禁 `-s`/`--set`）、`git`（见下）。
  - `git`：全局选项只允许 `--no-pager`；子命令 `status`、`diff`、`log`、`show`（三者禁 `--output`）、`blame`、`rev-parse`、`ls-files`、`describe`、`shortlog`、`cat-file`、`grep`（禁 `-O`/`--open-files-in-pager`）、`reflog`（无子命令或 `show`）、`branch`/`tag`（只认列出用的选项、无名字参数）、`remote`（无参数或 `-v`）、`config`（只认 `--get`、`--get-all`、`--list`/`-l`）、`stash list`。
  - 路径：以 `/`、`~` 开头的词，`=` 后以 `/`、`~` 开头的值，以及含 `..` 段的词，按当前目录解析后必须落在某个 root 内；`~` 一律视为工作区外。`cd` 改变后续段的当前目录。
- powershell（Windows 本机工作区）：
  - 词法：出现 `$`、反引号、`(` `)` `{` `}` `[` `]`、`@`、`&`、`<`、单独的 `.` 段（点源）、`&&`/`||`，返回 false；重定向只认 `2>&1`。分隔认 `;`、`|`、换行。命令名不分大小写。
  - 清单：`Get-ChildItem`/`gci`/`ls`/`dir`、`Get-Content`/`gc`/`cat`/`type`（禁 `-Wait`）、`Get-Item`/`gi`、`Get-Location`/`gl`/`pwd`、`Set-Location`/`cd`/`sl`/`chdir`（必须带工作区内目录）、`Select-String`/`sls`、`Measure-Object`/`measure`、`Select-Object`/`select`、`Sort-Object`/`sort`、`Test-Path`、`Resolve-Path`、`Get-FileHash`、`Write-Output`/`echo`/`write`、`Format-Table`/`ft`、`Format-List`/`fl`、`Out-String`、`Get-Date`、`git`（同上）。
  - 路径：盘符路径（`X:`）、UNC（`\\`）、`~`、含 `..` 段的词按 Windows 规则解析后必须在 root 内；其它带 `:` 的 provider 路径（`HKLM:`、`Env:`）视为工作区外。

## 裁决接入

- `evaluatePermission`：请求带 `readOnly: true` 且档位为 `auto`、类别为 `command` 时，在档位默认值之前返回 `{ decision: "allow", reason: "read-only-command" }`。凭据、拒绝规则、只读档的判断仍在前。
- Main `permissionDecision`：命令请求在档位为自动编辑且不是后台命令时，用工作区（`liveFolders` 后的主目录与附加目录）算出 `shell`、`cwd`、`roots`，调用 `readOnlyCommand` 填 `readOnly`；其余情况不算。子代理按父会话档位，同样适用。

## `.git` 保护（D3）

- `gitInternal(path)`：规范化后路径里有一段（不分大小写）等于 `.git`。
- `evaluatePermission`：类别为 `write` 且有 `gitInternal` 路径时，与工作区外路径同样处理——完全访问以外，只有记住这一个位置的允许能放行，否则询问。
- `rememberedRule`：写入 `.git` 内路径时按固定位置记住。审批 prompt 加 `git: true`，审批卡副标题写「改 Git 内部文件（.git 目录）需要你确认」。

## 群内共享「本会话内」（D2）

- 允许项改记在群上：`group.toolAllows`（随 `workbench.json` 保存，最多 100 条）；`laneOwner().toolAllows` 读写它。读盘 `storedGroup` 把旧数据里成员的 `toolAllows` 并入群并去重；`clear` 换 lane 时清掉。
- 成员仍按各自伙伴的权限档裁决（`laneOwner().writeMode`），只读成员不会因群内允许而写入（只读档的判断在允许之前）。
- 审批卡：prompt 带 `group` 时，「本会话内」选项写「本群内 · 这个群的伙伴都不再询问」，规则说明写「本群内，…自动允许；清空群聊记录后失效。」，主按钮「本群允许」。

## 兼容与回滚

- 新字段都可选；旧版读到 `group.toolAllows` 会忽略。回滚即还原本任务提交。
