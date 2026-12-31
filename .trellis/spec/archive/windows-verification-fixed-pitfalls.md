# Windows 验收：已修复的脚本问题（归档）

2027-01-01 从 `flower-desktop/frontend/windows-verification-pitfalls.md` 移出。脚本都已改好，只供查历史，不再作为现行规范。

| 现象 | 原因 | 处理 |
|---|---|---|
| `verify-wsl-workspace-windows.mjs:35` 选目录后 `state.draft` 为空 | 已修复（2026-12-10，`12-10-desktop-git-sync`）。原因：`page.waitForFunction(() => window.flower.state().then(...))` 不等待（见下一行），WSL 目录约 300 毫秒后才有草稿 | 脚本改为自行轮询；WSL 测试目录 `\\wsl.localhost\ubuntu\tmp\sh-build\wsl-ws` 在 `/tmp` 下不保留，运行前在 WSL 内重建（含 `项目说明.md`，内容为 `# WSL 工作区`）。要覆盖 Git，建成带上游、领先 1 个提交的仓库，远程用 WSL 内的 `git daemon`；每次推送后再加一个本地提交 |
| `verify-ux-tier3-windows.mjs:379`「非 Git 工作区撤销」等「已撤销」超时 | 已修复（2026-12-11，`12-10-desktop-skills-plus`）。原因：自 `ef7edb54` 起变更卡在卡片内确认（「撤销变更」按钮），脚本仍按原生确认框流程；修好后 `:393` 又因 `recoveryPath` 已是绝对路径而拼错 | 点「撤销本轮文件…」后核对 `.turn-changes-question`，再点「撤销变更」；恢复副本直接用 `join(recoveryPath, 文件名)`，不要再拼工作区 |
| `verify-attachments-windows.mjs` 等 `#write-files` 超时后日志停住，node 与 Electron 不退出 | 已修复（2026-12-14）。审批卡的文件清单已改为 `#write-details`；脚本原先没有替换关窗确认，失败后 `finally` 关窗时任务仍在运行，停在「仍然关闭 / 取消」 | 断言读 `#write-details`；`boot()` 里 `dialog.showMessageBox` 固定答 `{ response: 0 }` |
| `verify-model-catalog-restart-windows.mjs:124` 换 Key 后重新读取模型列表，档位为 `low` 而不是 `default` | 已修复（2026-12-14）。第 4 批起未选档位落到最左档（`model-library.mjs` 的 `selection`），脚本断言没有更新；2026-12-10 改动前的 `vu-candidate-1` 上同样失败（`uc0base-model-catalog-restart`） | 重新读取后断言最左档 `low`（模拟服务声明 `["low", "high"]`，不能关闭思考） |
