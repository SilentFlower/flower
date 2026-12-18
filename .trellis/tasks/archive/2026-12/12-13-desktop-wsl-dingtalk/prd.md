# Desktop：WSL 工作区提速与钉钉推送

## Goal

在 WSL 工作区里用 Flower 不再发卡，自动化结果能推到我们实际在用的钉钉群。

## Background

- 来源：2026-12-13 用户反馈 0.1.12 的「/」菜单「没反应」，WSL 工作区「确实卡卡的」；自动化推送渠道只有企业微信和飞书，团队用的是钉钉。
- 「/」菜单复现（`D:\FlowerSidebar-QA\slash-repro`，候选包 `pm-candidate-4`，渲染层与 0.1.12 一致）：
  - 首页未选工作区、Windows 本地工作区：1.5 秒内弹出。
  - WSL 工作区 `\\wsl.localhost\ubuntu\root\project\flower`（`.claude/skills` 24 个技能）：1.5 秒时没有菜单，9.5 秒时有 7 个命令和 25 个技能；`composer-skills` 单次 2.6 秒。
  - 原因：`renderer.js:841-850` 的「/」来源先等 `ui.composerSkills` 返回再列出命令；每次重新打开（`fresh`）都重读。
  - Windows 验收 `verify-skills-plus-windows.mjs:205` 只在 Windows 本地目录的已有会话中测过「/」菜单。
- WSL 访问实测（`D:\FlowerSidebar-QA\wsl-bench`，Windows 侧 Node，两轮一致）：

| 操作 | Windows 侧经 `\\wsl.localhost` 逐个访问 | `wsl.exe` 在 WSL 内一次做完 |
| --- | --- | --- |
| 扫描 24 个技能（87 个文件） | 约 990 ms | 约 160 ms |
| 遍历整个仓库（2691 项） | 约 3100 ms | 约 160 ms |
| `wsl.exe` 启动一次 | — | 约 175 ms |

- 现状：Git 页在 WSL 工作区已经经 `wsl.exe` 执行（`workspace-git.mjs:53-55`）；右栏文件树、全文搜索与文件名搜索、@ 补全、技能扫描，以及模型的 `search_files` / `find_files`（与面板搜索共用遍历）都经 UNC 逐个访问。
- 钉钉：`automation-notify.mjs:4` 只有 `wecom`、`feishu`；`12-10-desktop-automation-plus` 当时把钉钉列为非目标。

## Decisions

- D1 范围与发版（2026-12-13 用户确认）：三项都做。「/」菜单即时弹出与钉钉推送随 0.1.13 发布；WSL 工作区加速单独规划，完成后再发版。
- D3 发版调整（2026-12-14 用户）：0.1.13 等 WSL 工作区加速完成后，与「/」菜单、钉钉推送一起发布，取代 D1 中「WSL 加速之后单独发版」。
- D2 企业微信、飞书真实群验证不再需要：团队不用这两个平台（2026-12-13 用户说明）。

## Child Tasks

| 子任务 | 交付 | 发版 | 状态 |
| --- | --- | --- | --- |
| [「/」菜单即时弹出与技能缓存](../12-13-desktop-slash-instant/prd.md) | 「/」先列命令，技能读完再补入；技能按工作区缓存、打开时后台刷新 | 0.1.13 | 已交付 `9e5dc5c2`，随 0.1.13 发版 |
| [自动化推送支持钉钉](../12-13-desktop-dingtalk-notify/prd.md) | 推送渠道新增钉钉自定义机器人 | 0.1.13 | 已交付 `8f7ad304`，随 0.1.13 发版 |
| [WSL 工作区加速](../12-13-desktop-wsl-accel/prd.md) | 遍历、搜索、技能扫描等批量文件访问改在 WSL 内执行 | 0.1.13（D3） | 已交付 `3e723ba6`，随 0.1.13 发版 |

## Cross-Child Acceptance

- [x] 每个子任务完成后，Desktop 全量测试、根目录构建与类型检查、`biome check apps/desktop packages` 通过，并在 Windows 候选包上完成新验收与相关回归（见各子任务 `verification.md`）。回归中两个过时的验收脚本（`verify-model-catalog-restart`、`verify-attachments`）已在 `541c8e61` 修复，`wa-candidate-8` 上实跑通过。
- [x] 0.1.13 发版前，在 WSL 工作区上做一次「/」菜单与钉钉推送的 Windows 回归：「/」见 WSL 加速验收 `wa13`（`wa-candidate-8`，首次 394 ms），钉钉推送见 `verify-dingtalk-notify-windows.mjs`（`wa-candidate-7`，真实测试群）；8 号只多文件树根目录核对，不涉及推送。
- [x] 全部子任务完成后，本 PRD 逐项标注已交付、调整或暂缓的理由：三项均已交付，0.1.13 更新说明 `69776f9b`，标签 `flower-desktop-v0.1.13`。

## Out of Scope

- 模型内置联网、网页读取（另行立项）。
- Goal 目标模式、自定义子代理、记忆（路线图第三节剩余项，另行推进）。
