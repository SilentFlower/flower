# 验证记录：计划模式

## 候选包

- `pm-candidate-4`（最终，Check-All 修复后）：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/pm-candidate-4 --version 0.1.12`。
  - ASAR SHA-256 `dab7ac51faddd1f1d840c0889400f3995b1f72c89b7ff71f7e220f997f1c6ecd`，181,044,296 字节。
  - 版本号 0.1.12 仅用于本地验收。打包后业务代码未再改动。
- `pm-candidate-3`（Check-All 前）：ASAR SHA-256 `317ceb57ba5ad6ae8972d4bd2fd617b743813683eea17cf33e8e73e70a6a87da`，181,043,571 字节。
- `pm-candidate-2`：ASAR SHA-256 `397f718749824edbfe23a8400643a539de5e37c6c711e8d854d3de556eb01e10`，181,043,300 字节。新验收（`pm5`）与全部回归（`pm6`）在它上面通过。
  - 之后自查补了两处，重新打包为 `pm-candidate-3`：
    - 启动后「全部继续」中断的计划消息会丢掉计划标记，按普通消息运行。改为沿用原请求的标记，与重试、重新回答一致。
    - `worker.mjs` 中三个函数的位置挪到 `historyRows` 的 JSDoc 之前，行为不变。
  - 在 `pm-candidate-3` 上重跑新验收与受影响的 `verify-ux-tier2-windows.mjs`（含运行中关闭后重启、继续任务）（`pm7`）。
- `pm-candidate-1`：ASAR SHA-256 `6ccc7fdeaeec695301979a030c26fc8fc51956c59a98d54d479bf9b257a5c0d2`，181,043,247 字节。截图里计划正文的第一个标题紧贴分隔线，于是加大正文上边距（`plan-card.css`）。
- `pm1`～`pm4` 是验收脚本自身的问题，均已修正：
  - `send()` 在请求开始前就判定空闲：改为等新一轮出现并进入终态；
  - 关窗确认的「仍然关闭」是第 0 个按钮，替身写成了 1，收尾被挡住、node 不退出（已按根 PID 结束本次的进程）；
  - 按标题子串找卡片，「整理说明」命中了「整理说明（修订）」：改为精确匹配；
  - 重启前建的定位器绑在旧页面上：重启后重新取；
  - Windows 上的 Node 没有 `Promise.withResolvers`：改用普通 Promise。

## Linux

- `npm test -w @flower-ai/flower-desktop`：346 项，344 通过，2 项 Windows 专用跳过。
- 新增 `testing/plan-tool.test.mjs` 5 项：
  - 提交计划只在计划消息中可用，校验标题与正文，结果带 `terminate`；
  - `planCalls` 只取参数合法的调用；
  - `planStates` 的待批准、被取代、已批准，以及先批准再出新计划；
  - `pendingPlan` 的三种报错；
  - `approvedNote` 的全文格式。
- `testing/request-history.test.mjs` 1 项：计划与批准标记随原话保存并带出；批准附上的计划全文只进模型提示，不进桌面原话。
- `testing/session-queue.test.mjs` 1 项：
  - 标记随排队保存和派发，行内编辑保留标记；
  - 两种消息插话被拒，批准消息不能编辑；
  - 标记不合法的排队项丢弃。
- 新增 `testing/plan-mode-host.test.mjs` 1 项（真实 Main、preload、worker、回环模型与 MCP 回声服务）：
  - 开关的校验与保存；
  - 完全访问档下计划消息的工具清单（没有写入、命令与 `write_note`，有 `submit_plan` 与 `echo`）与系统提示；
  - 计划消息派出的执行子代理改文件、运行命令、调用 `write_note` 分别被拦下，文件不变、没有审批；
  - 提交计划后本轮成功结束、出现待批准的卡；
  - 卡上修改意见重新打开开关，旧卡被取代并拒绝批准；
  - 重新回答计划消息仍按计划模式；
  - 重启后开关与卡片保留；
  - 会话忙时批准排队、开关关闭、重复批准与插话被拒；执行时模型收到计划全文，按自动编辑档改好文件；
  - 批准后执行的工具与系统提示和开关关闭时逐字相同；
  - 运行中退出的计划消息，重启后「全部继续」仍按计划模式运行。
- 实施中的发现：
  - 最初按设计在 `streamFn` 里按请求投影工具，`context-continuity.test.mjs` 因上下文窗口估算多算了 `submit_plan` 而失败。
  - 改为授权时按最近提交的消息决定（见 design「计划消息的授权」）后，既有测试不改动即通过。
- 全量运行时 `gateway-retry.test.mjs`「持续输出的长回复按空闲计时…」失败一次，单独连跑 2 次都通过，与此前任务记录的计时偶发相同。
- 根目录 `npm run build && npm run typecheck`：通过。
- `npx biome check apps/desktop`：通过。
- `git diff --check`：通过。

## Windows（私有桌面）

新验收脚本 `verify-plan-mode-windows.mjs` 在 `pm-candidate-2`（`pm5`）与 `pm-candidate-3`（`pm7`）上通过，结论在 `计划模式验收.json`。模型由回环服务应答。

| 验收标准 | 结论 | 证据 |
| --- | --- | --- |
| AC1 开关 | 工具栏「计划」按钮与「/plan」切换同一开关，`aria-pressed` 与 `state.planMode` 一致；草稿可先打开，发出第一条后保留；重启后保持 | `计划模式验收.json` |
| AC2 计划阶段只读 | 完全访问档下让模型改文件：计划消息拿不到写入与命令工具，文件不变、不弹审批；提问气泡标「计划」。执行子代理与 MCP 的兜底由 Linux 宿主测试覆盖 | `计划模式验收.json` |
| AC3 提交与审阅卡 | 只是提问时没有卡；提交计划后卡片展开，正文按 Markdown 渲染（标题、行内代码、列表），写明「将按完全访问执行」，有三个按钮；只读档提示「只读档下执行时不能修改文件」；卡上「更改」打开权限菜单，改档后说明随之更新；「复制」写入「# 标题」加正文 | `01-计划卡.png`、`02-只读提示.png` |
| AC4 批准 | 重启后点「批准并执行」：出现「已批准计划，开始执行」，开关关闭，模型拿到计划全文，按自动编辑档改好文件，卡片标「已批准」；会话忙时批准消息排队，标「批准计划」，没有插话与编辑按钮，结束后按请求批准档弹出审批，允许后文件才改 | `04-已批准.png`、`05-排队批准.png` |
| AC5 修改 | 卡内提修改意见后出现修订版的新卡，旧卡收起并标「已被新计划取代」，没有批准按钮 | `03-修改后.png` |
| AC6 不影响现状 | 开关关闭时发出的消息不标「计划」，工具含写入与命令、没有 `submit_plan`，系统提示没有计划段；下列回归全部通过 | 回归表 |
| AC7 深色与窄窗 | 深色主题、660 像素窄窗下计划卡与会话区没有横向溢出 | `06-深色窄窗.png` |

### 回归

| 脚本 | `pm-candidate-2`（`pm6`） | `pm-candidate-3`（`pm7`） |
| --- | --- | --- |
| `verify-windows.mjs` | 通过 | — |
| `verify-write-permission-windows.mjs` | 通过 | — |
| `verify-subagents-windows.mjs` | 通过 | — |
| `verify-ux-tier1-windows.mjs` | 通过 | — |
| `verify-ux-tier2-windows.mjs`（排队、插话、侧边追问、中断续跑） | 通过 | 通过 |
| `verify-ux-tier3-windows.mjs`（向用户提问） | 通过 | — |
| `verify-skills-plus-windows.mjs`（「/」菜单） | 第四个参数误用了已是新格式的 `mr-candidate-3`，「升级迁移」阶段断言不符 | 改用技能体系升级前的 `ap-candidate-2` 后通过 |
| `verify-mcp-permissions-windows.mjs` | 通过 | — |
| `verify-workbench-visual-windows.mjs` | 通过 | — |

- `pm-candidate-3` 相对 `pm-candidate-2` 只改了「全部继续」的标记沿用与函数位置，其余回归沿用 `pm6` 的结论。

## Check-All 修复（CHK-001、CHK-002、FBK-001）

- CHK-001：计划消息的子代理声明只给调研与核对角色（`subagentPolicy(scope, plan)`），运行时拒绝派出执行子代理；计划段改为「可派调研或核对子代理，不能派执行子代理」。
- CHK-002：计划卡操作失败时先去掉 IPC 前缀，只显示 Main 的说明，与变更卡一致。
- FBK-001：子代理是否只读，先看父会话当前是否在运行计划消息，再看派出它的请求。模型对运行中的子代理插话或追加任务不改变归属；不这样拦，计划消息能让更早派出的后台执行子代理改文件或运行命令。
- `plan-mode-host.test.mjs` 相应改写：
  - 计划消息以 `agent: "worker"` 派发时工具报错，没有子代理调用；
  - 完全访问档下先派出后台执行子代理并让它停住，在计划消息运行期间放行，它的改文件、运行命令、调用 `write_note` 分别被拦下，文件不变、没有审批。
  - 临时撤掉 FBK-001 的修复后，这段测试失败（子代理改动了文件），恢复后通过。
- Linux：全量 346 项，344 通过、2 项跳过；根目录构建与类型检查、`npx biome check apps/desktop`、`git diff --check` 通过。
- Windows（`pm-candidate-4`，`pm8`）：
  - `verify-plan-mode-windows.mjs` 新增第九步：同一份计划已有排队的批准时再点卡上的批准，卡内只显示「这份计划已批准。」（`07-卡内报错.png`），排队的批准照常执行；
  - 以上与 `verify-subagents-windows.mjs` 都通过。修复不涉及其余回归覆盖的路径，它们沿用 `pm6`、`pm7` 的结论。
