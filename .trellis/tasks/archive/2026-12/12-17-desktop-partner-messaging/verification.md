# 验收记录：伙伴之间当场委派

## 候选包

- `pdm-candidate-3`（最终）：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/pdm-candidate-3 --version 0.1.13`。
  - ASAR SHA-256 `b0397615cfaa7776aacf99e17b6616443ae50aac4b6a9a814243f17e94daae3d`，187,510,116 字节。
  - 版本号 0.1.13 仅用于本地验收，避免启动时从公开频道下载更新。
  - 打包历史：candidate-1 上跑过两轮（`pdm1`、`pdm2`）；之后右栏「Flower 交给一号」在英文名后加空格、验收脚本改为关右栏后再看窄窗卡片，打 candidate-2（ASAR `4dcc2810…d820`，跑了 `pdm3` 与回归 `pdm4`）；Check-All 修复（CHK-001、FBK-001、FBK-002，都在 Main）后打 candidate-3（`pdm5`）。candidate-1 已删除。

## 本地

- 新增测试：
  - `partner-delegation.test.mjs`（3 项）：帧字段核对、参数校验、工具说明与名单、交给 Main 的字段、回复截断；往来卡片的 `split` 与 `waiting`。
  - `partner-delegation-desktop.test.mjs`（3 项，真实 Main、worker 与两个回环模型）：主流程（身份、模型、技能、资料、笔记可写偏好被拒、文件、回复交回、变更卡、往来记录、审批归属与「本会话允许」、「取消任务」只停对方、同一对话连续与跨对话隔离、删对话清理）；上限与不提供的场合（第 6 次被拒、名字不在名单、私聊不列自己、群聊成员、自动化、子代理没有工具、没有伙伴时逐字相同）；删伙伴停止与重启中断。
  - `tool-display.test.mjs` 新增 `ask_partner` 的目标。
- 回跑 `subagents`、`group-chat-desktop`、`partners-desktop`、`partner-automation-desktop`、`partner-group-journey-desktop`、`request-history`、`tool-display`、`memory-tools`：36 项全部通过。
- `npm test -w @flower-ai/flower-desktop` 跑了两次，都是 556 项、552 通过、2 跳过、2 失败，两次失败的项不同：
  - 第一次：`reasoning-preview`（推理预览少收一条）、`skills-host`（清理临时目录 ENOTEMPTY）；
  - 第二次：`goal-mode-desktop`（清理临时目录 ENOTEMPTY）、`web-access-desktop`（首个请求的系统提示结尾不是搜索提示）。
  - 这四个文件单独重跑（各 2–4 次）都通过，测试里没有伙伴、不会挂委派工具；判断为全量并发下的时序与清理问题，与本次改动无关。
- `npm run build`、`npm run typecheck`：退出码 0。`npx biome check apps/desktop`：退出码 0。

### Check-All 修复后

- CHK-001（往来的调用被记成子代理调用）、FBK-001（提交往返期间取消时对方照常干活）、FBK-002（往来记录读盘截前 30 项）都在 `main.mjs` 修复；测试夹具加 `holdNextWorkerCall`（扣住一次 Main→工作进程调用，放行后才送达）。
- `partner-delegation-desktop.test.mjs` 新增三处断言：这一轮用量的 `subagentCalls` 为 0；扣住往来记录的 `submit`、期间停止发起方再放行，对方这次为 `cancelled`；`workbench.json` 里 31 项往来排在前面后重启，后面的往来仍能找到。三处都在临时撤回修复后失败（`subagentCalls` 为 4；等不到 `cancelled`；「这次往来的记录不在当前会话里。」），恢复修复后通过。
- 回跑 `partner-delegation`、`subagents`、`subagent-config-desktop`、`usage`：16 项全部通过。
- `npm test -w @flower-ai/flower-desktop`：556 项，554 通过、2 跳过、0 失败。Biome、类型检查、`git diff --check` 退出码 0。

## Windows

### `verify-partners-windows.mjs`（`pdm5`，`pdm-candidate-3`；修复前为 `pdm3`，`pdm-candidate-2`；夹具 `D:\FlowerSidebar-QA\psk-fixtures`）

- 全部 14 项通过，新增「七（四续）」：Flower 交给「一号」时审批卡出现在这条 Flower 对话、标题「允许「一号」新建文件？」；往来卡片「正在处理 · …」可停止；批准后「已回复」，交接.txt 进这一轮的变更卡；「查看过程」打开右栏「伙伴往来」，「Flower 交给一号」与回复；再交一件事时点停止，卡片写「「一号」的处理已停止。」，开着的右栏追加第二次往来（已停止）；深色 660 下往来卡片不溢出。截图 `05k`～`05m`。
- 证据：`D:\FlowerSidebar-QA\pdm5-partners`（`伙伴验收.json`）；`pdm3-partners` 为修复前同一轮。
- 第一轮（`pdm1`）停在「等待「一号」回复」：它写在步骤标题里，这一轮除往来卡片外没有别的步骤，步骤列表不显示（与子代理的「等待子代理回报」相同）。界面不改，PRD 与 design 写清，脚本改为只核对已生成；第二轮（`pdm2`）通过。

### 回归（`pdm4`，`pdm-candidate-2`）

- 修复只改 Main 的用量判定（多排除往来记录）、往来的取消与读盘，子代理与群聊的路径不变，沿用 candidate-2 上的结果。

- `verify-subagents-windows.mjs`：通过（子代理卡片、审批、右栏记录与后台送达）。
- `verify-group-chat-windows.mjs`：全部通过（群成员审批卡的 `member`、停止与继续讨论）。
