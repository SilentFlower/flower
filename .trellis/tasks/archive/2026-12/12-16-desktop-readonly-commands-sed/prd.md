# Desktop：只读命令补充 sed 打印与替换、git 大括号修订号、选项值通配

## Goal

「自动编辑」下，伙伴常用的 `sed -n '30,32p' 文件` 这类按行查看、管道里的 sed 替换、`git rev-parse 标签^{commit}`、`grep --include=*.md` 也直接运行，不再弹审批卡。

## Background

- 上个任务（`12-16-desktop-readonly-commands`）已让查看、搜索、git 查看类命令在自动编辑下直接运行。用户随后截图：群「SRM审核」里伙伴「文档」跑 `cd /root/project/flower && sed -n '30,32p' apps/desktop/workbench/ui/README.md` 仍弹卡，觉得审批太频繁。
- 用户资料（`Flower Desktop Open`）里伙伴与会话跑过 38 条命令，按现行判定仍有 21 条询问。其中只读却被拦的：
  - `sed -n 'N,Mp'`（含 `'1,12p;60,72p;98,110p'`）3 条；
  - `ls … | sed 's|.*/||' | tr …` 1 条；
  - `git rev-parse --short 标签^{commit}` 1 条；
  - `grep -rn … --include=*.md --include=*.txt …` 1 条；
  - 另有 awk、`for` 循环、`node -e`、`curl`、`python3` 等。
- 同类产品的做法（只读调研，2026-12-16，见 `research/peer-approvals.md`）：
  - Cindy 自有命令分类，sed 只放行 `-n` 加单个 `N[,M|$]p`，git `^{commit}` 这类不带逗号的大括号也认；判断不了的在「自动审批」档交给 AI 审。
  - Orca 交给 Claude Code / Codex：Claude Code 放行 `sed -n` 加分号连写的打印、管道里只带安全标记的 `s/…/…/`；Codex 用沙箱。
  - QoneAgent 本机命令在「帮我批准」下一律询问。
- 用户选择「先补静态规则」；AI 自动审批不在本任务。

## Requirements

- R1 sed 按行打印：带 `-n`（或 `--quiet`/`--silent`）时，脚本由分号连接的打印命令组成（`p`、`Np`、`N,Mp`、`N,$p`、`$p`），可以带文件；只允许 `-n -E -r -z` 及其长写法与 `--posix`。
- R2 sed 替换：不带文件（从管道读入）时，脚本是单条 `s` 命令，分隔符任意（`/`、`|` 等），标记只能是 `g p i I m M` 与至多一个 1–9 的数字。
- R3 sed 其余写法照旧询问：`-i`/`--in-place`、`-e`/`-f`、`w`/`W` 写文件、`e` 执行、`r`/`R` 读别的文件、带地址的替换、替换带文件、脚本含换行。
- R4 词中间不带逗号与 `..` 的大括号按字面处理：`v1^{commit}`、`HEAD@{1}`、`stash@{0}` 等可放行；`{` 开头的词、`a{b,c}`、`{1..3}`、单独的 `}` 照旧询问。只对 posix（bash、WSL）生效，PowerShell 不变。
- R5 长选项的值里带通配符可放行（`--include=*.md`、`--exclude=*.min.js`）：选项名部分不能有通配符，值里的路径仍按工作区核对；`-*`、`--*`、短选项带通配仍询问。
- R6 补充查看命令：`tac`、`cksum`、`df`、`test`、`false`、`type`、`base64`（不带 `-o`/`--output`）。
- R7 awk、`for` 循环、`node -e`、`curl`、`python3`、`xargs` 等仍询问；其它档位、裁决顺序与群内允许不变。
- R8（Check-All 修复）禁止的长选项按前缀比较（GNU 与 git 接受缩写，`sort --compress-prog=`、`git grep --open-files=` 能执行程序）；git 所有查看子命令禁 `--output`；按 zsh 语义拦 `^` 开头的通配、未加引号的 `#`、词首 `=命令名`；字面大括号限 git 段、词不以 `-` 开头。

## Acceptance Criteria

- [ ] 截图里的 `cd /root/project/flower && sed -n '30,32p' apps/desktop/workbench/ui/README.md` 在 WSL 工作区的自动编辑下不出审批卡。
- [ ] 资料里那 6 条（3 条 `sed -n`、1 条管道 sed 替换、1 条 `^{commit}`、1 条 `--include=*.md`）按新判定放行；awk、`for`、`node -e`、`curl`、`python3` 的仍询问。
- [ ] R3、R4、R5 的每个禁止写法都有单测，判定为「不是只读」。
- [ ] 集成测试：自动编辑会话里含 `sed -n` 的复合命令直接运行。
- [ ] Windows：WSL 工作区里 `cd <Linux 路径> && sed -n '2p' a.txt && …` 不出卡；本机 PowerShell 段回归通过。
