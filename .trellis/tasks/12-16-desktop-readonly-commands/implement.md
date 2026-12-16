# 实施计划

- [x] 1. `readonly-commands.mjs` 与单测 `testing/readonly-commands.test.mjs`：posix 与 powershell 的放行与拒绝用例（含用户截图里的命令、git 各子命令、路径越界、各禁止选项与语法）。
- [x] 2. `permissions.mjs`：`readOnly` 放行、`gitInternal` 与 `.git` 写入按固定位置；`testing/permissions.test.mjs` 补用例（各档位、拒绝规则优先、凭据优先、完全访问不变）。
- [x] 3. Main：`permissionDecision` 计算 `readOnly`（shell、cwd、roots 取自工作区与附加目录，WSL 用 `commandPath`）；`rememberedRule` 与审批 prompt 的 `.git`；群的 `toolAllows`（`group-chat.mjs` 的 `storedGroup`、`laneOwner`、`clear`）。
- [x] 4. 渲染层：审批卡的「本群内」与 `.git` 副标题。
- [x] 5. 集成测试：自动编辑会话里只读复合命令直接运行、`rm` 出卡、写 `.git/config` 出卡且「本会话内」后不再问；群里 A 选「本群内」后 B 同一命令不问、清空后重新问；回归 `permission-approval`、`group-chat-desktop`、`edit-command` 等相关测试。
- [x] 6. Windows 验收 `testing/verify-readonly-commands-windows.mjs`：WSL 或本机工作区的只读命令不出卡、写命令出卡；PowerShell 本机工作区的 `Get-ChildItem | Measure-Object` 放行；群里「本群内」；`.git/config` 写入出卡；回跑 `verify-write-permission`、`verify-group-chat`。
- [x] 7. 规范：`workbench-contracts.md` 的工具权限一节与伙伴群聊一节，`windows-verification.md`。

## 验证

```bash
node --test apps/desktop/testing/readonly-commands.test.mjs apps/desktop/testing/permissions.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

## 风险与回滚点

- 第 1 步是安全边界：清单与禁止选项偏保守，判断不了一律询问；单测覆盖每个禁止项。
- 回滚：还原本任务提交。
