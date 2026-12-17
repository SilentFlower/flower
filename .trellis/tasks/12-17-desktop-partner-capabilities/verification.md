# 验收记录：伙伴专属技能、知识文档、自动化、互发消息与笔记版本（父任务整体验收）

## 整体验收对应

| 整体验收 | 证据 |
| --- | --- |
| 四个子任务都完成、检查通过并推送 | 笔记版本 `0cbd4028`、技能与资料 `ad281105`、自动化 `974c09e2`、委派 `bcb1287f`；四个子任务 `task.json` 都是 completed、closed，各自的 Check-All、Update-Spec 与推送记录在子任务目录 |
| 在同一份候选包上走一遍：从模板建两位伙伴，给其中一位加专属技能与资料，让它执行一项自动化，再让 Flower 把一件事委派给它，最后撤销一次整理 | 本地 `partner-capabilities-journey-desktop.test.mjs` 按这个顺序、全程同一位伙伴走完（含反证）；Windows `pc-candidate-1` 上 `verify-partners`：从模板新建、撤销整理、技能与资料、自动化、委派给一号，以及新增的「七（五续）」委派给同一位代码审查 |
| 没有伙伴的会话，提示词、工具定义与之前逐字相同 | 与基线 `0cb9196a` 逐字节对比（见下）；各子任务测试里「有伙伴→都删掉后与没有伙伴时相同」 |

## 本地

### 集成测试 `partner-capabilities-journey-desktop.test.mjs`

- 真实 Main、worker 与两个回环模型，一个资料目录：
  - 按「代码审查」「测试」模板的字段建两位；代码审查选快速服务，加专属技能 review-checklist 与参考资料「评审规范.md」。
  - 代码审查执行自动化「每日审查」：请求发往快速服务，带它的身份、选用的技能正文与「查阅参考资料」；运行里记下 p1。
  - Flower 交给它查资料：它那边的请求带身份、【委派】说明、含 p1 的【你的笔记】、`skill` 里的 review-checklist 与 `knowledge`；它搜到「暗号青柠」，记下 p2，回复交回 Flower，往来记录可读。
  - 「测试」的私聊没有代码审查的技能、资料与笔记，「交给伙伴」只列代码审查。
  - 重启后整理把两条合成更短的一条，按整理前那一版恢复（伙伴页「撤销整理」）后 p1、p2 都回来，版本历史为「恢复前」「整理前」。
  - 再重启：技能、资料、计划与运行、往来记录、笔记都在，当天不再整理。
- 连跑两次通过。
- 反证：临时让 worker 给被委派的一方不带专属技能与参考资料（`worker.mjs` 的 `skills.tools`/`knowledge.tools` 条件加 `delegated`），测试在「它那边的 `skill` 清单有 review-checklist」处失败；恢复后 `worker.mjs` 无改动。

### 没有伙伴时与之前逐字相同（基线 `0cb9196a`）

- 方法：`git worktree add --detach /tmp/flower-baseline/tree 0cb9196a`，链接现有 `node_modules`（`0cb9196a` 之后只有 `apps/desktop` 与无关的 `apps/release-agent` 有代码改动，`packages/` 未变）。本地脚本 `/tmp/flower-baseline/scripts/capture.mjs`（不提交）分别用基线与当前的 harness 启动各自的 Main 与 worker；回环模型两边都用当前版本，因为基线版还不把工具定义交给回调。资料目录固定为同一路径，没有伙伴。
- 依次跑 Flower 普通对话「你好」、派子代理、Flower 执行的自动化，取三处首个请求的系统提示与工具定义。
- 结果：三处的系统提示（951、656、951 字）与工具定义（17、10、17 个）逐字节相同，两份输出的 SHA-256 都是 `183e43ec36f7ab4a7209a67d6a70a611dfe71908a8ce1b48b5e84ba212758802`。基线 worktree 里没有 `partner-delegation.mjs`，harness 按相对路径加载它自己的 `main.mjs`，确认跑的是基线代码。

### 验收中发现：只在往来里记过笔记的伙伴从不整理笔记

- 现象：伙伴没有自己的对话（只被别人交过事），往来里记了 2 条以上笔记，重启后也不整理。
- 根因：`scheduleTidies` 只看 `entry.partner` 是它的会话；往来记录在发起对话的 `delegates` 里，不在会话列表中。自动化子任务已定「自动化运行有新活动时照常参与每天的笔记整理判断（运行里可能写了笔记）」，委派子任务没有接上。属于跨子任务的集成缺口。
- 修复（`main.mjs`）：
  - `touchSession` 遇到往来记录时，把时间记在发起对话 `delegates` 里那一项的 `activeAt` 上并即时保存，不动发起对话的时间与归档。
  - `storedDelegates` 读盘保留 `activeAt`（非有限正数丢掉）。
  - `scheduleTidies` 计入各会话 `delegates` 里它那一项的 `activeAt`。
  - 旧版读盘时 `delegates` 整个忽略，没有兼容问题。
- 测试：`partner-delegation-desktop.test.mjs` 新增第四项。修复前失败：断言「往来的活动时间没有保存」失败；去掉这条断言只看整理，报「往来里记的笔记没有整理」。修复后通过。
- 规范：`workbench-contracts.md` 会话时间一节的 `touchSession`、伙伴一节的 `scheduleTidies` 两处、委派一节的 `delegates` 签名与测试。

### 验收中发现、超出本任务范围：只在群聊里发言的伙伴也不整理笔记

- 同一原因的另一处：群聊成员的 lane 也不在会话列表里，`scheduleTidies` 不看群的活动。临时探针（`/tmp/flower-probe/group-tidy.test.mjs`，不提交）里，伙伴只在群里被 @ 两次、记了 2 条笔记，重启后 `tidiedAt` 为空、整理请求 0 次。
- 群聊来自更早的父任务 `12-15-desktop-partner-group-chat`，不属于本任务的四个子任务；按 Brief「超出验收范围的另行规划」，这里不改，交给用户决定是否另开任务。修法可参照本次：群有 `activeAt`，`scheduleTidies` 计入它所在的群的 `activeAt`。

### 全量与检查

- 第一次 Desktop 全量 558 项：554 通过、2 跳过、2 失败，两项都与本次改动无关，单独连跑两次都通过：
  - `memory-auto-desktop` 的自动归纳：等待超时。
  - `skills-host` 收尾删临时目录：`ENOTEMPTY`，之前的子任务记录过同样情况。
- 第二次全量 558 项：556 通过、2 跳过、0 失败。
- `npm run build`、`npm run typecheck` 退出码 0；`npx biome check apps/desktop`、`git diff --check` 通过。
- 回跑 `partner-delegation-desktop`（4 项）、`partner-capabilities-journey-desktop`、`partners-desktop`、`partner-automation-desktop`：9 项全部通过。

## Windows

### `pc-candidate-1`（ASAR `2ed48284cda4906173f9f0d3c6c2ab4c14fb1f805db901a583ddd5bc8319751a`，187,510,880 字节，版本 0.1.13）

- 用当前工作区代码打包，含上面的整理修复与 `verify-partners` 新增段；夹具 `D:\FlowerSidebar-QA\psk-fixtures`，基线包 `ap-candidate-2`。
- 私有桌面 `pc1`：`verify-partners` 全部通过，共 15 项结果，`partners-exit=0`。
  - 同一个资料目录里依次走过：从「代码审查」模板新建、重启后整理与「撤销整理」、专属技能与参考资料、它执行「发版巡检」、Flower 交给一号（审批卡、查看过程、停止）。
  - 新增的「七（五续）」：同一条 Flower 对话里交给代码审查，它那边的请求带身份、【委派】说明、review-checklist 与产品手册.pdf，搜到第 28 页，卡片「已回复」，Flower 接着转述（截图 `05n-交给代码审查`）。
- 私有桌面 `pc2`：8 个回归脚本全部退出码 0：`verify-memory`、`verify-local-skills`、`verify-skills-plus`、`verify-automation-plus`、`verify-workbench-automation`、`verify-subagents`、`verify-group-chat`、`verify-sidebar-home`。
- 看截图正常：
  - 往来卡片与转述（`05n`）。
  - 深色窄窗的版本历史与「已撤销整理」（`05c`）。
  - 记忆页「本次用到的记忆」（`pc2-memory/06`）。
  - 深色窄窗的群聊停止与继续（`pc2-group-chat/06`）。
