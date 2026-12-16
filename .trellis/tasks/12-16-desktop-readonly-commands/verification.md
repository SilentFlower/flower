# 验收记录：自动编辑放行只读命令、群里批准一次全群生效

## 本地

- `readonly-commands.test.mjs`（4 项）：posix 放行 43 条（含用户截图里的复合命令、git 各查看子命令、`2>/dev/null`、`2>&1 | head`、附加目录、`cd src && cat ../package.json`）、拒绝 87 条（写入与重定向、命令替换与变量、子 shell 与后台、工作区外与 `..`、各禁止选项、`*` 开头的通配词、git 全局选项与写操作、解析不了的引号）；PowerShell 放行 13 条、拒绝 30 条；`commandScope` 的 WSL、本机 Windows、macOS。
- `permissions.test.mjs` 新增 2 项：只读命令只在自动编辑放行，拒绝规则、凭据、只读档优先，对 MCP 无效；`.git` 写入在自动编辑与请求批准下询问，「允许写入工作区」放不过，固定位置能放行，完全访问不变，读取不受影响。
- `readonly-commands-desktop.test.mjs`（真实 Main、worker 与回环模型）：自动编辑下 `cd <工作区> && head -1 a.txt && wc -l a.txt && git status --short` 不出审批卡直接运行；`rm a.txt` 出卡，拒绝后文件还在；写 `.git/description` 出卡（`git: true`、`remember: "path"`），「本会话内」后同一位置不再问；写 b.txt 直接放行；请求批准档 `ls` 出卡；群里甲的 `touch c.txt` 选「本群内」后乙同一命令不出卡，清空记录后乙重新询问。连跑两次通过。
- 相邻回归：`permission-approval`、`group-chat-desktop`、`group-division-desktop`、`edit-command-desktop` 通过。
- Desktop 全量 495 项：493 通过、2 跳过、0 失败；build、typecheck 退出码 0；`biome check apps/desktop`、`git diff --check` 通过。

## Windows：`ro-candidate-1`（ASAR `95b5298d…`，187,282,262 字节）

- 私有桌面 `ro1-*`：`verify-write-permission`、`verify-group-chat`、`verify-group-division` 通过。
- `verify-readonly-commands`（5 段）：第一次 `ro1` 在「Count 2」的断言上失败——Windows 上 `.git` 是隐藏目录，`Get-ChildItem` 只数到 a.txt，命令确实没出审批卡；断言改为 Count 1 后 `ro1b` 5 段全部通过（含 WSL 工作区 `\\wsl.localhost\Ubuntu\tmp\flower-ro-qa` 的 `cd … && head … && echo … && wc -l …`）。
- `verify-edit-command`：
  - 脚本本身坏了：`clickSend` 的 import 被误插进它写出的 `server.mjs` 模板字符串，顶部反而没有导入，运行即报 `clickSend is not defined`（`3e723ba6` 起）。已移回顶部。
  - 修好后 `ro1c` 前 11 步全部通过（含「自动编辑档：编辑不询问；命令询问，始终允许 npm test 后不再询问」、子代理审批在父会话）。最后一步在深色窄窗（约 640 像素宽、侧栏展开）首页点发送时超时：输入框左侧的「联网」按钮盖住了发送按钮。
  - 用本任务之前的包 `pa-candidate-1` 跑同一脚本，同样 11 步通过、在同一处超时，确认是首页窄窗输入框的既有问题，与本任务无关，另行处理。
- 看截图：群里审批卡「本群内 · 这个群的伙伴都不再询问」、按前缀记住的说明「本群内，以…开头的命令自动允许；这个群的伙伴都适用，清空群聊记录后失效」、主按钮「本群允许」；`.git/description` 的审批卡副标题与「Git 内部文件」标记；只读命令的结果直接出现在回复里，没有审批卡。

## 检查前补漏：以点开头的通配段

- 自查时发现：bash 的 `.*` 会展开出 `..`（如 `ls .*` 列出上级目录、`cat .*/x`），绕过「路径在工作区内」的核对。改为任一段以点开头又带通配符的词不算只读（posix 与 PowerShell 都是），单测补 6 条拒绝用例。
- 之后：Desktop 全量 495 项：493 通过、2 跳过、0 失败；build、typecheck、biome 通过。`ro-candidate-2`（ASAR `1be8aabf…`，187,282,773 字节）上 `verify-readonly-commands`（`ro2`）5 段全部通过。
