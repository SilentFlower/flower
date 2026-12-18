# 伙伴群聊分工（校验矩阵与测试）

## Scenario: 伙伴群聊分工：负责人、计划卡与逐步交接（校验、场景与测试）

> 契约与签名见 [伙伴群聊分工：负责人、计划卡与交接（契约与签名）](./partner-group-division.md)。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 群里有讨论轮次时安排分工、开始计划或改成员 | 「伙伴们还在说，请先停止或等待这一轮结束。」 |
| 拟计划或执行中（含暂停）时安排分工、开始、继续讨论或改成员 | 「分工还在进行，请先停止或等它做完。」 |
| 有草稿时安排分工 | 「已有一份分工计划，请先开始或取消它；在输入框写修改意见会让负责人重拟。」 |
| 调整、取消或开始的计划不是草稿（已开始、已重拟、已取消或不存在） | 「这份计划已经开始、已重拟或已取消。」 |
| 调整为 0 步 / 多于原步数 | 「至少留一步。」/「计划不能加步。」 |
| 调整时某步的伙伴不在群里 / 说明为空或超 300 字 | 「第 N 步的伙伴不在群里，请换人。」/「第 N 步的说明不能为空，最多 300 字。」 |
| 开始时某步的伙伴已不在群里 | 「第 N 步的伙伴已不在群里，请先换人。」 |
| 处理的计划没有失败暂停 / 处理方式不是 retry、skip、stop | 「这份计划没有在等你处理。」/「请选择重试、跳过或停止。」 |
| `propose_division` 的成员名不在群里 / 概述空或超 200 字 / 步数不在 1–6 / 说明空或超 300 字 | 运行时的参数校验或 `checkedDivision` 报错交回负责人，不出卡 |
| 不是拟分工的请求调用 `propose_division` | 「只有群聊分工时可以提交分工计划。」 |
| 改为讨论的计划不是草稿 / 不是自动安排的 | 「这份计划已经开始、已重拟或已取消。」/「只有自动安排的计划可以改为讨论。」 |
| 保存群时 `autoDivide` 不是布尔值 | 「无效的自动安排分工设置。」 |
| 自动判断不分工、读不懂、模型出错（如 401）、10 秒超时、没有可用的模型 | 照常讨论，不提示；日志 `group-auto-division` 的 `decision: "discuss"` 带 `failure` |
| 负责人直接回答、没有调用工具 | 按普通发言贴进群里，不出卡 |
| 某步模型请求失败（如 401） | 步骤 `failed`、计划 `paused`，交接发言写失败原因 |
| 拟计划或执行中群聊记录写盘失败 | 记日志 `group-plan-failed` / `group-division-failed`，尽量停下计划，轮次交还，`state.group.running` 为 false |

### 5. Scenarios and Examples

- Normal：群「审查（只读）、开发与测试（自动编辑，测试先跑要批准的命令）」，负责人设为开发；「安排分工：把 a.txt 改成新版并补测试」→ 开发只读调研后提交 4 步，计划卡「开发 拟 · 4 步」，工作区有 1 个未提交改动时提醒，审查的两步标「只读」；第 2 步换成测试、删第 3 步、改第 4 步说明；发「测试那步也要跑一遍」→ 旧卡「已重拟」，新卡 3 步、`notes` 带这条意见；开始 → 开发写 a.txt 交接「改好了 a.txt」（文件 a.txt）→ 测试等批准时用户补充「别动样式」→ 测试交接（文件 b.txt）→ 审查的提示带前两步交接、文件与「- 测试那步也要跑一遍 / - 别动样式」→ 卡「已完成 · 3 步」，结束行「分工完成」。
- Base：第 1 步请求 401 → 卡「暂停 · 第 1 步失败」，侧栏不显示进行中；重试后第 1 步完成、第 2 步失败，跳过 → 第 3 步提示里第 2 步标「（已跳过）」→ 完成。
- Base：执行中等批准时关掉 Flower → 重启后计划 `stopped`、那步 `interrupted`、交接发言 `interrupted`，不自动继续。
- Normal（自动安排）：负责人为开发，没 @ 人发「把 a.txt 改成新版并补测试」→「开发 正在看要不要分工…」→ 判为要分工，消息标「自动安排分工」，开发只读调研后出卡（`auto`、`source`）→ 发「测试那步也要跑一遍」重拟，新卡仍是 `auto` → 点「改为讨论」，卡收起「已改为讨论」，审查、开发、测试按顺序被问，开发的提示里有原消息、修改意见与审查的回答。
- Base（自动安排）：判断期间又发「@测试 再补一句」→ 判断作罢，只问测试，它看到两条；判断期间停止 → 结束行「这一轮已停止」，没人被问；判为要分工但开发直接回答 → 回答贴进群里（占位原处改为发言），再写「伙伴们说完了」，「继续讨论」后三位都被问。
- Incorrect use：判为要分工后先 `await` 把用户消息改为 `auto`，再换轮次。
- Correct handling：先同步换成拟计划的轮次，再写标签；否则写盘期间发来的消息会落到 `judging` 分支，把已经判完的判断当作被打断。
- Incorrect use：判断期间的插话先 `await` 写记录，写完再并入 `pending` 并中止判断。
- Correct handling：先同步改轮次再写盘；否则判断恰在写盘期间返回时，`judgeTurn` 看不到这条插话，判为要分工时负责人拟计划不带它，判为讨论时它的 @ 不生效。
- Incorrect use：改为讨论只开一轮，不动负责人的 `seen`。
- Correct handling：负责人拟计划时 `seen` 已记到原消息（或修改意见），不退回的话它在讨论里看不到原消息，只会回答「没有新消息」。
- Incorrect use：计划卡标题按 `Math.max(进行中的下标, 第一个等待的下标)` 算当前第几步，有一步进行中、后面还有等待时显示成后一步。
- Correct handling：有进行中的取它，没有（两步之间）才取第一个等待的。
- Incorrect use：`run`、`propose` 的异常只写日志，写盘失败后轮次留在 `rounds`，群一直「分工进行中…」，停止也不起作用（没有正在说的成员，也没有暂停）。
- Correct handling：出错交给 `abandon` 收尾并交还轮次。
- Incorrect use：给 `propose_division` 的 member 加了 enum 后，还指望 `checkedDivision` 宽容的「@名字」能通过工具调用。
- Correct handling：工具调用由运行时按 enum 先校验，宽容写法只在 Main 读回（`divisionPlan` 不带 names）时起作用；测试与提示都用原名。

### 6. Tests Required

- `testing/group-turns.test.mjs`：`checkedDivision`（换原名、各上限与报错文案、不给名字只按结构）；`createDivisionTool`（enum、terminate、非拟分工拒绝）；`divisionPlan`（取最后一次成功、报错的与失败请求与普通回答为空）；`stepFiles`（成功的写入与编辑、报告产物、去重、被拒的不算）；`divisionInput`（群消息段、成员与只读标记、重拟附旧计划与意见）；`stepInput`（原始任务、整份计划与已跳过、交接与文件、补充截断、这一步）。
- `testing/groups.test.mjs`：`leader` 校验；计划读回 `running`/`paused` → `stopped`、步骤 `running` → `interrupted` 并写回，`notes` 补成数组；函数式 `update` 与抛错不改；不合规计划丢弃、`plan-done` 结束行。
- `testing/group-division-desktop.test.mjs`（真实 Main、worker 与回环模型）：负责人缺省、设定与移出后回落；拟计划时停止；直接回答不出卡；分工的工具集（有 `propose_division` 与读取，没有写入、命令、`submit_plan`、`browser`）、系统提示与成员只读标记、名字不在群里时报错后改对、计划卡字段与 `dirty`、有草稿时再安排分工报错；调整的各报错与换人改说明删步；修改意见重拟与 `revision` 提示；取消后恢复讨论；执行中补充、交接与文件、后一步提示、完成与结束行；失败暂停、重试、跳过与已跳过提示、暂停时不能继续讨论；执行中停止与暂停时停止；重启后 `stopped`/`interrupted`；删负责人后回到第一位；执行中把 `groups/<id>.json` 换成同名目录让写盘失败，断言群交还轮次（`running`、`busy` 为 false），删掉目录后还能安排分工。回归：`group-chat-desktop`、`plan-mode-host`、`plan-tool`。
- `testing/group-turns.test.mjs`：`judgePrompt` 含标记、标准与数据声明；`judgeInput`（成员简介截 280 字、最近 12 条且只含用户与说完的发言、每条截 600 字、`<user_request>`、没有群消息时不写那一段）；`parseJudgement`（JSON、围栏、非布尔、乱码、空）。`testing/groups.test.mjs`：`groupFields` 的 `autoDivide`。
- `testing/group-auto-division-desktop.test.mjs`（真实 Main、worker 与回环模型，`divideReply` 应答判断）：判断中 `mode: "judging"` 且「安排分工」报讨论中；判断请求的模型、关闭推理与正文；消息 `auto`、计划 `auto`/`source`/`leader`；修改意见不判断且新卡仍 `auto`；改为讨论的报错、`cancelled` + `discussed`、开放接话顺序、负责人提示含原消息；手动计划没有 `auto`、改为讨论报错。不分工、读不懂、401、超时（11 秒）都开放接话且只有用户消息与结束行；@ 某位、@所有人不判断；判断期间插话与停止；自动触发直接回答后的结束行与「继续讨论」；开关关掉不判断、`workbench.json` 记 `autoDivide: false`、重启保留、打开后字段去掉。回环模型的判断缺省答不分工，既有群聊测试不变。
- Windows `verify-group-division-windows.mjs`：见 `windows-verification.md`。
