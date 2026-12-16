# Brief — Desktop：只读命令补充 sed 打印与替换、git 大括号修订号、选项值通配

## Goal

- 「自动编辑」下，`sed -n '30,32p' 文件` 这类按行查看、管道里的 sed 替换、`git rev-parse 标签^{commit}`、`grep --include=*.md` 也直接运行，不再弹审批卡。

## Scope

- 只读命令判定（`readonly-commands.mjs`）补四类写法：sed 按行打印与管道替换、词中间的字面大括号、长选项值里的通配、几个查看命令（tac、cksum、df、test、false、type、base64）。
- 单测、集成测试、Windows 验收（WSL 段加 sed）与规范。

## Non-Goals

- AI 自动审批（像 Cindy「自动审批」、Orca「Approve for me」那样，把判断不了的命令交给模型审）不在本任务；你这次选了先补静态规则。
- awk、`for` 循环、`node -e`、`curl`、`python3`、`xargs` 仍会询问；你资料里还会弹的 21 条里，这几类占大头。
- PowerShell 的清单、权限档位、裁决顺序、群内允许都不变。

## Technical Overview

- sed：带 `-n` 时，脚本只能是分号连接的按行打印（`p`、`30p`、`30,32p`、`30,$p`），可以带文件；不带文件、从管道读入时，脚本可以是单条 `s` 替换（分隔符任意，标记只能是 `g p i I m M` 和一个数字）。其余写法（`-i` 改文件、`w` 写文件、`e` 执行、`r` 读文件、`-e`/`-f`、多行脚本）照旧询问。
- 大括号：词中间、里面没有逗号和 `..` 的按字面认（`^{commit}`、`HEAD@{1}`）；`{` 开头、`{a,b}`、`{1..3}` 照旧询问。
- 通配：`--名字=值` 的值里可以带 `*`，选项名不会因展开改变；值里的路径仍要在工作区内。

## Context & Decisions

- 你在「SRM审核」里截图：伙伴「文档」跑 `cd /root/project/flower && sed -n '30,32p' …README.md` 仍弹卡。你资料里伙伴跑过的 38 条命令，按现行判定有 21 条询问；其中 6 条其实只读（3 条 `sed -n`、1 条管道 sed 替换、1 条 `^{commit}`、1 条 `--include=*.md`）。
- 三家做法：Cindy 自己判定，放行 `sed -n` 加单个按行打印，判断不了的交给 AI 审；Orca 交给 Claude Code / Codex，Claude Code 放行 sed 打印（可分号连写）与管道里的安全替换，Codex 用沙箱；QoneAgent 本机命令一律询问。调研记录在 `research/peer-approvals.md`。
- **【关键决定】sed 规则照 Claude Code 的写法（按行打印可分号连写、管道替换只认安全标记），再加 Cindy 认的 `$` 结尾行号与任意分隔符；判断不了的一律照旧询问。**
- **【重要限制】改完后你资料里 21 条只少 6 条（加上你截图那条）；awk、`for` 循环、`node -e`、`curl`、`python3` 仍会弹卡。想再少弹，得做 AI 自动审批，另开任务。**
- **【重要限制】`'30,$p'` 只有写在单引号里才放行；写在双引号里或不加引号，`$` 会被当成变量，照旧询问。**

## Risks

- **【交付风险】只读判定是安全边界：sed 的 `w`、`e`、`r` 与 `-i` 都能写文件或执行命令，替换的分隔符解析错位会放过 `w` 标记。每个禁止写法都写单测，解析不确定时返回「不是只读」。**

## Acceptance

- 截图那条 `cd /root/project/flower && sed -n '30,32p' …` 在 WSL 工作区的自动编辑下不出审批卡。
- 资料里那 6 条按新判定放行；awk、`for`、`node -e`、`curl`、`python3` 的仍询问。
- sed、大括号、通配的每个禁止写法都有单测；集成测试里含 `sed -n` 的复合命令直接运行。
- Windows：WSL 工作区里 `cd <Linux 路径> && sed -n '2p' a.txt && …` 不出卡，本机 PowerShell 段回归通过。

## Next Step

- 在 `readonly-commands.mjs` 写 `sedReadOnly` 与逐项单测。
