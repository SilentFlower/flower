# 验收记录：群聊负责人分工

## 本地

- 测试：
  - `group-turns.test.mjs`（17 项，新增 6 项）：`checkedDivision` 换原名、各上限与报错；`createDivisionTool` 的 enum、terminate 与非拟分工拒绝；`divisionPlan` 取最后一次成功的提交；`stepFiles` 取成功的写入、编辑与报告产物；`divisionInput` 群消息段、成员只读标记与重拟；`stepInput` 原始任务、整份计划、交接与文件、补充截断。
  - `groups.test.mjs`（5 项，新增 1 项并扩充字段校验）：`leader` 校验；计划读回 running / paused → stopped、步骤 running → interrupted 并写回；函数式 `update`；不合规计划丢弃、`plan-done` 结束行。
  - `group-division-desktop.test.mjs`（1 项、12 段，真实 Main、worker 与回环模型）：负责人缺省、设定与移出回落；拟计划时停止；直接回答不出卡；分工的工具集、系统提示、成员只读标记、名字不在群里报错后改对、计划卡字段与 `dirty`；调整的报错与换人改说明删步；修改意见重拟；取消后恢复讨论；执行中补充、交接与文件、后一步提示、完成；失败暂停、重试、跳过；执行中停止与暂停时停止；重启后 stopped / interrupted；删负责人回到第一位。
  - 相邻回归：`group-chat-desktop`、`plan-mode-host`、`plan-tool`、`partners-desktop`、`request-history`、`permission-approval`、`ask-user` 共 44 项（含上面三个文件）通过。
- 结果：Desktop 全量 487 项：485 通过、2 跳过、0 失败；`npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop` 无问题。

## Windows

### `gd-candidate-1`

- 一至四段通过；第五段卡头「进行中 · 第 3 / 3 步」应为第 2 步：进度按 `Math.max(进行中, 第一个等待)` 计算 → 改为有进行中的取它，没有才取第一个等待的。
- 看截图：草稿卡上成员名与「换人」下拉重复 → 成员名本身改为换人的主题下拉（与样稿一致）。

### `gd-candidate-2`

- 第五段验收脚本期望漏了重拟时的修改意见（程序把它与执行中的补充一起带给第 3 步，符合设计）→ 改脚本后 `gd2b` 9 段全部通过。
- 看截图：失败那步的发言也标「第 N 步交接」→ 没做完的只标「第 N 步」；深色窄窗「开始」看着像停用 → 加断言确认可用（深色主题主按钮配色）。

### `gd-candidate-3`（ASAR `4a80e230…`，187,257,710 字节）

- 私有桌面 `gd3-*`：`verify-group-division`（9 段）、`verify-group-chat`（11 项）、`verify-partners`、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages` 全部通过。
- 看截图：计划卡（负责人、未提交改动提醒、只读标记、成员名下拉、改与删）、执行中的审批卡与状态行、交接发言的「第 N 步交接」与文件标签、「分工完成」结束行、失败暂停的「重试这一步 / 跳过 / 停止」、重启后「已中断」、深色 660 计划卡换行与操作下移都正常。

### Check-All 修复（CHK-001、FBK-001）与 `gd-candidate-4`（ASAR `ee7eb5ef…`，187,258,765 字节）

- CHK-001：计划卡的失败步骤状态、暂停卡头与提示从「没完成」改为「失败」（PRD R4），提醒文案改为「分工有一步失败」；成员发言的「未完成」沿用群聊讨论原样。
- FBK-001：`proceed`、`propose`、`settleOn` 的分工分支、暂停时停止的 `closePlan` 出错时交给 `abandon`：停下正在说的成员、尽量把计划标已停止或把拟计划收尾，收尾再出错也交还轮次。复查时一并补上：`speak` 提交成功后写记录出错，先取消这条 lane，不让没人跟踪的请求在后台接着跑。
- 本地：`group-division-desktop.test.mjs` 新增第十三段（执行中把 `groups/<id>.json` 换成同名目录让写盘失败，断言群交还轮次、删掉目录后还能安排分工）；临时去掉 `settleStep` 的收尾时这段失败（等不到群空闲），恢复后通过。定向 25 项通过；Desktop 全量连跑两次均为 487 项：485 通过、2 跳过、0 失败；build、typecheck 退出码 0；`biome check apps/desktop`、`git diff --check` 通过。
- 私有桌面 `gd4-*`：`verify-group-division`（9 段，失败卡头断言改为「暂停 · 第 1 步失败」「暂停 · 第 2 步失败」）、`verify-group-chat`（11 项）全部通过；截图里失败步骤、卡头与提示都写「失败」。`speak` 的取消补在 `gd-candidate-4` 之后，只走写盘失败的出错路径，Windows 验收触发不到，由本地测试覆盖。
