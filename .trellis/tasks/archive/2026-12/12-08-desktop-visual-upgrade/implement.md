# 实施计划：父任务收尾

## 步骤

1. 启动父任务：Brief 确认后运行 `python3 ./.trellis/scripts/task.py start .trellis/tasks/12-08-desktop-visual-upgrade`，按 `trellis-route` 在当前会话内实现，不派子代理。
2. 旧样式收口（R1）：按 `design.md`「逐处对照」逐行修改 38 处，每处只改该行的值。
3. 核对残留：
   - 用 `design.md` 的规则再跑一遍扫描（字号、圆角、阴影，排除 `tokens.css` 与 `code-highlight.css`）。
   - 剩下的阶梯外值只能是第 2～4 批写入的值，或 3 处图标字形与 1～2px 细条；逐个对上 `git blame`。
4. Linux 验证：
   - `npm test -w @flower-ai/flower-desktop`
   - 根目录 `npm run build && npm run typecheck`
   - `npx biome check apps/desktop`
   - `git diff --check`
5. Windows 候选包：
   - 用 `npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/vu-candidate-1 --version 0.1.12` 打 `vu-candidate-1`。
   - 经私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py` 运行下表脚本。证据前缀用未使用过的 `vu1-*`，避免 `EEXIST`。
6. 截图核对：
   - 在脚本产出的截图中查看改动处，重点是 3 处缩小的标题（快捷键对话框、确认框、右栏 Markdown 预览）有没有换行变化。
   - 脚本没有覆盖到的改动处在候选包上补截图，浅深两种主题都要。
   - 有错位就回到第 2 步，重打候选包。
7. 收尾文档（R2、R3）：
   - 写 `verification.md`，内容包括候选包、Linux 与 Windows 结果、截图核对；
   - 在 `prd.md` 写「交付对照」与跨批验收，逐条勾选验收标准；用户尚未复验的事项如实标注；
   - 子任务表第 4 行改为最终状态。
8. Check-All（light）→ Update-Spec → Push：
   - 业务提交只含 CSS；
   - 任务记录提交含父任务目录的全部文件，用 `task_progress.py write --complete` 写入 completed 与 Close。

## Windows 回归

| 改动处 | 脚本 |
| --- | --- |
| 管理页卡片、徽标、空状态、扩展结果、工具设置块、确认框、迷你工作台状态标 | `verify-settings-pages-windows.mjs`、`verify-management-pages-windows.mjs`、`verify-mcp-permissions-windows.mjs` |
| 模型档位分段与档位按钮、档位滑条 | `verify-model-suite-windows.mjs`、`verify-model-presets-windows.mjs` |
| 输入区技能标、自动化示例卡 | `verify-local-skills-windows.mjs`、`verify-workbench-automation-windows.mjs` |
| 多选条、询问卡、「回到此处」对话框 | `verify-ux-tier3-windows.mjs`（第 379 行为既有漂移，之前的步骤须通过）、`verify-markdown-windows.mjs` |
| 快捷键对话框标题 | `verify-regenerate-shortcuts-windows.mjs` |
| 拖放区、拖动卡、窄窗口抽屉、PDF 与 Markdown 预览 | `verify-workspace-panel-windows.mjs`、`verify-panel-layout-windows.mjs`、`verify-attachments-windows.mjs` |
| 子代理详情标题 | `verify-subagents-windows.mjs` |
| 弹出操作菜单 `.tier3-menu`（11 处）及脚本截图里看不到的改动处 | 临时截图脚本 `D:\FlowerSidebar-QA\testing-vu\vu-shots*.mjs`（不进仓库），浅深两种主题各一张 |
| 整体回归与深色窄窗截图 | `verify-windows.mjs`、`verify-workbench-visual-windows.mjs`、`verify-ink-session-windows.mjs` |

既有漂移以子任务 `verification.md` 的记录为基线：`verify-ux-tier3-windows.mjs:379`、`verify-wsl-workspace-windows.mjs:35`。新出现的失败要在改动前的 `b4-candidate-4` 上复跑同一脚本，区分是本次改动引起的还是既有问题。

## 回退点

- 业务改动只有 CSS，回退时还原该提交即可。
- 候选包放在 D 盘，不覆盖已有的 `b4-candidate-4`，供对比。
