# 实施计划：「/」菜单即时弹出与技能缓存

## 改动

1. `workbench/ui/agent.js`
   - `completionPicker` 的返回值增加 `update()`：列表开着且当前来源仍命中时，按当前输入重新查询（`fresh` 为 false）；列表关闭时什么也不做。重绘时按 `describe(item).name` 找回原高亮项，找不到再落到第一个可选项。
   - 新增 `slashSource({ commands, workspace, loadSkills, onSkills, pick })`，从 `renderer.js` 移入现有「/」来源的筛选、`describe`、`pick`，并加入：
     - 按 `workspace()` 返回的 `workspaceId` 保存 `{ list, loading }`；`fresh` 或没有条目时发起 `loadSkills()`，同一工作区只保留一个进行中的读取；成功替换 `list`，失败保留旧 `list`；结束后调用 `onSkills()`。
     - 返回 `{ ...source, clear() }`。
     - 打开菜单（`fresh`）时没有缓存，先等读取最多 150 ms（`skillGrace`），读完直接带技能返回。
     - 没有缓存且仍在读取时，技能分组放一行占位项（`describe` 为停用的「正在读取技能…」）。
     - 返回值规则见 PRD R4。
   - `update()` 重查不经 120 ms 输入合并（`refresh(keep, 0)`）。
2. `workbench/renderer.js`
   - 用 `agentUI.slashSource` 替换 `slashSkills` 与内联来源：`workspace` 取当前草稿或会话的 `workspaceId`；`loadSkills` 调 `ui.composerSkills(session)`；`onSkills` 调补全器的 `update()`。
   - `by("workbench")` 监听 `managementchange`，调用 `slashSource.clear()`。
3. 规格：`workbench-contracts.md`「技能」契约的「/」菜单段落，补「命令不等技能、按工作区缓存与后台重读、占位项、`update()`、`managementchange` 清空」。

## 测试

- `testing/composer.test.mjs` 新增用例（沿用现有 vm 加载与 `node()` 替身）：
  - 技能读取挂起时，命令先出现，并带占位项；读取完成后自动替换为技能。
  - 读取中关闭列表后，读取完成不重新打开。
  - 第二次打开直接显示缓存；后台读取失败保留缓存；同一工作区不并发重复读取。
  - 只匹配技能的查询：读取中显示占位项，读完无匹配时收起。
  - `update()` 保留原高亮项。
  - `clear()` 后回到「没有缓存」。
- 本地：`npm run test -w @flower-ai/flower-desktop`、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop packages`。

## Windows 验收

- 打候选包（`npm run package:windows`，见 `windows-verification.md`）。
- `verify-skills-plus-windows.mjs` 回归。
- 在同一脚本中新增阶段（或新脚本 `verify-slash-instant-windows.mjs`）：WSL 工作区 `\\wsl.localhost\ubuntu\…`，放入 24 个技能；断言首次「/」在 500 ms 内出现命令与占位项，随后技能自动出现；第二次与新草稿立即出现；Esc 后不重开；技能页停用后不出现。

## 回滚点

- 改动集中在 `ui/agent.js` 的补全器与新来源、`renderer.js` 的接线；整体回退这两处即恢复 0.1.12 行为，不涉及 Main、存储与 IPC。
