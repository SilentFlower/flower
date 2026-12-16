# Verification — 只读命令补充 sed、大括号修订号、选项值通配

## 本地（2026-12-16）

- `node --test apps/desktop/testing/readonly-commands.test.mjs`：5 项通过（新增 sed、字面大括号、选项值通配、新命令一项，放行 27 条、拒绝 43 条）。
- `node --test apps/desktop/testing/readonly-commands-desktop.test.mjs apps/desktop/testing/permissions.test.mjs`：13 项通过（集成测试第一段含 `sed -n '2p' a.txt`，输出有「第二行」，未出审批卡）。
- Desktop 全量 496 项：494 通过、2 跳过、0 失败；`npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop`、`git diff --check` 通过。
- 用户资料复核（`Flower Desktop Open` 里 38 条命令，WSL 工作区 `/root/project/flower` 范围）：仍询问由 21 条降到 15 条。放行的 6 条是 3 条 `sed -n`、1 条 `ls … | sed 's|.*/||' | tr …`、1 条 `git rev-parse … ^{commit}`、1 条 `grep … --include=*.md`。仍询问的是 awk、`for` 循环、`node -e`、`curl`、`python3`、`export PATH=…`、`sed -i`、`mkdir`/`cp`。

## Windows（2026-12-16）

- 候选包 `D:\FlowerSidebar-QA\ro-sed-candidate-1`（0.1.15）。
- `verify-readonly-commands-windows.mjs`（证据 `D:\FlowerSidebar-QA\rsed1-readonly`，私有桌面运行，带 Git 与 WSL 工作区 `\\wsl.localhost\Ubuntu\tmp\flower-ro-qa`）5 段全部通过：
  - 本机 PowerShell 查看命令与 `git status --short` 不出卡；
  - `Remove-Item` 出卡、拒绝后文件还在；
  - 写 `.git/description` 出卡、标「Git 内部文件」，写 b.txt 直接放行；
  - 群里「本群内」批准后乙同一命令不出卡；
  - WSL 工作区 `cd /tmp/flower-ro-qa && head -1 a.txt && echo "===" && sed -n '2p' a.txt && wc -l a.txt` 不出卡、结果直接返回。

## Check-All 修复（2026-12-16，后台确认到期按「修复全部」执行）

- FBK-001：禁止的长选项改为按前缀比较（`abbreviates`）；git 所有查看子命令禁 `--output` 及缩写（修复时实测 `git reflog/shortlog/blame --output=` 也会写文件，同一根因一并处理）；`git config` 写操作按前缀比较。
  - 修复前在临时目录实测：`sort --out=` 写出文件，`sort --compress-prog=./x.sh -S 64K -T . big.txt` 执行了 x.sh，`git grep --open-files=echo foo` 运行了 echo；修复后这些写法与 `date --se=`、`tail --fol` 都判为询问。`git diff/log --outp=` 被 git 拒绝（不接受缩写）。
- FBK-002：字面大括号只在 `git` 段、且词不以 `-` 开头时认。
- FBK-003：未加引号的 `^` 算通配符（词首 `^` 询问），任何未加引号的 `#` 询问，词首 `=` 紧跟命令名（`=ls`）询问。第一版拦了所有词首 `=`，资料复核发现伙伴常用的 `echo ===` 被误拦（5 条），收窄后恢复。`git log ^main HEAD` 有意改为询问。
- 验证：`readonly-commands.test.mjs` 6 项通过；集成测试与权限测试 13 项通过；Desktop 全量 497 项：495 通过、2 跳过、0 失败；build、typecheck、biome、`git diff --check` 通过。
- 资料复核：仍询问 15 条，与修复前一致；没有一条是修复前放行、修复后才询问的。
- Windows：候选包 `D:\FlowerSidebar-QA\ro-sed-candidate-2`，`verify-readonly-commands-windows.mjs`（证据 `D:\FlowerSidebar-QA\rsed2-readonly`）5 段全部通过。
