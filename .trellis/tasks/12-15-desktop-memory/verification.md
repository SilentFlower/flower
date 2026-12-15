# 验收记录：记忆

## 本地

- Desktop 新增：
  - `memory.test.mjs` 12 项：首次加载缺省开启并落盘起点、重启后起点不变；关闭后视图只有开关、重新打开起点改为现在；偏好编号、重复不新增、编号不复用；编辑冲突与条目不存在；每条 200 字、每个范围 1200 字、凭据形态拒绝；资料限长；整理模型引用；摘要写回丢弃条件（删除、清空、关闭）；打码、2000 字截断、200 条淘汰为墓碑；全部清空与删除会话；坏文件与坏条目；累计与凭据检测。
  - `memory-tools.test.mjs` 5 项：视图规范化、提示段格式与顺序、明确要求判定、参数校验、写入先判定再请求 Main。
  - `memory-desktop.test.mjs` 2 项（真实 Main、宿主、worker 加回环模型）：
    - 资料与偏好带编号进系统提示；「记住」写入、无关键词与证据不符被拒、「忘记」删除；同工作区搜索与读取、其他工作区搜不到；侧边追问只能查看；关闭后没有记忆段与工具；重启后随初始化下发。
    - 重启后补做摘要、增量覆盖（只带旧摘要与新对话）、按摘要搜索与读取；逐条删除后不重生成；关掉再打开后旧消息不整理；删除会话后摘要消失；整理模型选非当前服务商时发往它，删除该服务商后回落当前模型并标「已不存在」。
  - `tool-display.test.mjs` 1 项：记忆工具的步骤标题。
- 改动的既有测试：
  - `mock-model.mjs`：系统提示含「生成会话记忆摘要」的请求单独记录在 `observations.memory` 并应答，不计入对话请求（同标题请求的做法）。
  - `usage.test.mjs`：`setup` 里关闭记忆。重启后的摘要异步整理，会让统计的调用次数不确定；摘要的用量由 `memory-desktop.test.mjs` 核对。
  - `verify-settings-pages-windows.mjs`：栏目计数 11 改为 12，标题清单加入 `memory`（规范要求增删栏目时同步改计数）。
- 排查与修复：默认开启后，重启时补做摘要，`skills-host`、`reliability-desktop`、`wsl-helper` 偶发 `ENOTEMPTY`（测试删资料目录时摘要还在写盘）。改动前的代码在独立工作树上各跑 3 次都通过。原因：harness 退出只发 `will-quit`，Main 的代码仍在同一进程运行，退出前已排队的写盘照常执行。修复：
  - `memory.close()`：退出后排队的读写跳过；
  - 退出时取消的整理不再记账、不写回。
  - 修复后 `skills-host` 连跑 6 次通过，全量连跑两次 434 项通过。
- 最终结果：
  - Desktop 全量 436 项：434 通过、2 跳过、0 失败（连跑两次）；
  - `npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop` 无问题；`git diff --check` 通过。

## Windows

### 新验收 `verify-memory-windows.mjs`

**`memory-candidate-1`**（0.1.14，ASAR SHA-256 `0fb460c8150a199fbdaef27aff7ba82931a56a152a00c86ef5af037c93495d3c`，186,828,813 字节）

- 6 项全部通过（`mem1-memory`），第一次运行即通过。

| 项 | 结果 |
| --- | --- |
| 记忆页 | 缺省开启；资料、全局与工作区偏好保存后列出，组内写已用字数；「密码：hunter2」被拒；资料改动未保存时切到「联网」先确认，选「取消」留在原页 |
| 对话写入 | 「记住以后日期写全」保存为 w2，步骤显示「记住 · 日期写全」，折叠后为「使用 1 次记忆」；「以后表格加合计行」被拒；系统提示含【个人资料】；上下文详情「已带入记忆（个人资料、3 条偏好）」 |
| 摘要与回忆 | 重启后补做摘要，记忆页按工作区列出、可展开，累计「已整理摘要 1 次」；新会话说「接着上次」时按摘要找到并读取 |
| 删除与清空 | 逐条删除摘要、清空本工作区（偏好与摘要）、全部清空（含资料与全局偏好）都先确认，并立即生效 |
| 关闭 | 关闭后系统提示不含记忆段、没有 memory 工具；即改即存提示「已保存，…」 |
| 深色窄窗 | 深色、660 像素宽下记忆页没有横向溢出 |

截图：`01-记忆页.png`、`02-对话记住.png`、`03-摘要.png`、`04-深色窄窗.png`。

### 回归

**`memory-candidate-1`**（`memr1-*`、`memr2-usage`）

- 通过：`verify-settings-pages`（12 个栏目，标题清单含「记忆」）、`verify-subagent-config`、`verify-subagents`、`verify-plan-mode`、`verify-goal-mode`、`verify-write-permission`、`verify-ux-tier3`（工作台主流程）。
- `verify-usage` 第一次运行在阶段 5 失败：重启后统计多了 1,200 tokens，费用（美元）$0.0015 变为 $0.0018。
  - 原因：重启时补做了记忆摘要，按 D5 计入所用模型的用量，属于预期变化。
  - 处理：与本地 `usage.test.mjs` 一致，脚本开头关闭记忆，只核对对话、标题与压缩的用量；摘要用量由 `verify-memory-windows.mjs` 核对。
  - 改后重跑通过（`memr2-usage`）。

## Check-All 修复（修复全部）

| 问题 | 修复 | 验证 |
| --- | --- | --- |
| FBK-001 `P1` 记忆文件读取出错或损坏时启动即用缺省值覆盖 | `memory.mjs`：只在文件不存在时写缺省值；内容损坏先改名为 `memory.json.broken-<时间>` 再按空记忆开始；读不出或格式未知时本次按关闭处理，修改与摘要写回都被拒（记忆页显示原因）；摘要文件读不出时抛错而不按空覆盖，记忆页跳过该工作区，删除会话照常清理 | `memory.test.mjs` 新增「读不出或格式未知」「摘要文件读不出」两项，改写「内容损坏」一项 |
| CHK-001 `P2` 工作区偏好编号重启后被复用 | 持久化保留 `next > 1` 的工作区计数；全部清空保留各工作区计数 | `memory.test.mjs` 新增「删光后重启、全部清空后编号不复用」 |
| CHK-002 `P2` 启动补做摘要时重读已整理过的会话全文 | `summarizeSession` 读取前先用带缓存的 `indexedSession(id).span.last` 与下限比较，不超过就返回 | `memory-desktop.test.mjs`：重新打开后重启不发摘要请求（计数不变） |

- 本地：`memory.test.mjs` 15 项、`memory-desktop.test.mjs` 2 项通过；Desktop 全量 439 项：437 通过、2 跳过、0 失败；`npm run build`、`npm run typecheck` 退出码 0，Biome 无问题，`git diff --check` 通过。
- Windows：**`memory-candidate-2`**（ASAR SHA-256 `2c4eeb49b599b75ea59696b6e36af3d13d2a7581de05b642953fe82e99168bed`，186,831,585 字节）上 `verify-memory`（6 项）、`verify-usage`、`verify-settings-pages` 全部通过（`mem2-*`）。
