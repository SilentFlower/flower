# Implement — 只读命令补充 sed、大括号修订号、选项值通配

## 步骤

- [x] 1. `readonly-commands.mjs`：`posixPrograms` 补 `tac cksum df test false type base64`；新增 `sedReadOnly`、`sedSubstitution`，在 posix 分支里 `sed` 走 `sedReadOnly`；`posixSegments` 认词中间的字面大括号、`--名字=` 值里的通配；更新相关注释。
- [x] 2. `testing/readonly-commands.test.mjs`：放行用例（截图那条、资料里 6 条、`$p`、`1,$p`、`-nE`、`s|a|b|g`、`sgagbg`、`HEAD@{1}`、`--exclude=*.min.js`、新增命令）与拒绝用例（`-i`、`--in-place`、`-e`、`-f`、`1w out`、`1e rm`、`r /etc/passwd`、`s/a/b/w out`、`s/a/b/e`、替换带文件、带地址替换、缺 `-n` 的打印、`"$p"`、多行脚本、`y/a/b/`、`{a,b}`、`a{b,c}`、`{1..3}`、`{ ls; }`、`x{a b}`、`--*`、`-*`、`--include=../*`、`base64 -o`、awk、for）。
- [x] 3. `testing/readonly-commands-desktop.test.mjs`：第一段命令加 `sed -n '2p' a.txt`，断言输出。
- [x] 4. `testing/verify-readonly-commands-windows.mjs`：WSL 段命令加 `sed -n '2p' a.txt`。
- [x] 5. 规范：`workbench-contracts.md` 只读命令契约补 sed、大括号、选项值通配与新命令，测试要求补断言点；`windows-verification.md` 更新 WSL 段命令。
- [x] 6. 验证：定向单测、全量测试、build、typecheck、biome、`git diff --check`；用资料扫描脚本复核 21 条里放行的 6 条与仍询问的其余。
- [x] 7. Windows：打包 `ro-sed-candidate-1`，跑 `verify-readonly-commands-windows.mjs`（含 WSL 工作区）。

## 验证命令

```bash
node --test apps/desktop/testing/readonly-commands.test.mjs apps/desktop/testing/permissions.test.mjs
node --test apps/desktop/testing/readonly-commands-desktop.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

## 回退点

- 只动 `readonly-commands.mjs` 与测试、规范；回退恢复这几个文件即可。
