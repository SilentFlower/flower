# 验收记录：子代理可配置

## 本地

- 运行时（`packages/agent-runtime`）：
  - `test/subagents.test.ts` 新增 4 项：
    - 汇报在主会话运行中排入，下次请求不重复带入；
    - 主会话空闲时，汇报随下次请求带入；
    - 宿主没开汇报时，子会话没有汇报工具；
    - 工作流的依赖顺序与并行、前置结果拼接、记录顺序、前置失败不运行，以及重复编号、未知引用、循环依赖和宿主没开工作流时整批拒绝。
  - 运行时全量 72 项通过，`dual-host` 测试没有改动。
  - 共用这个运行时的 code-reviewer 194 项、release-agent 257 项通过（只运行，没改 release-agent 的文件）。
- Desktop 新增：
  - `agents.test.mjs` 4 项；
  - `wsl-parity.test.mjs` 1 项：工作区子代理清单经 WSL 助手读和逐个访问，结果相同；
  - `composer.test.mjs` 1 项：「@」里子代理分组显示、计划模式只列只读角色、选中后点名；
  - `subagent-config-desktop.test.mjs` 1 项：真实 Main、宿主、worker，加两个回环模型。
- 改动的既有测试：
  - `composer.test.mjs` 的测试替身多传了全局 `Event`，因为点名会派发输入事件；
  - 其余既有测试都没改。子代理、计划模式、目标模式、技能的测试，以及「/」菜单的 11 项，都原样通过。
- 最终结果：
  - Desktop 全量 416 项：414 通过、2 跳过、0 失败；
  - `npm run build`、`npm run typecheck` 退出码 0；Biome 无问题，`git diff --check` 通过。
  - 注意：只重建运行时、没重建其他工程就直接跑 `tsc --build --noEmit`，会报引用工程 TS6310，所以先 `npm run build` 再查类型。

## Windows

### 新验收 `verify-subagent-config-windows.mjs`

**`agent-candidate-1`**（ASAR SHA-256 `e90dc5d65e810b54c9e87ff1df9cad1f32528ba6ef1c55e54760bfc165d73398`，186,747,862 字节）

- 第一次运行在第四步失败，问题出在脚本：草稿首条消息被接受前，会话列表是空的，「全部空闲」因此直接成立。改成先等主服务收到这轮请求，再等会话空闲（脚本里的 `send`）。
- 修好后 8 项全部通过（`sc1-config`）。

**`agent-candidate-2`**（最终候选包：气泡上的角色标签改用独立的类，见下方回归；ASAR SHA-256 `2250a38b18dd557d7dbc25440e6ef8c6475da87c79e0cb7f5ad5b6aa3bee3dce`，186,748,018 字节）

- 8 项全部通过（`scr2-config`）。

| 项 | 结果 |
| --- | --- |
| 管理页 | 「子代理」筛选列出调研、核对、执行，工作区 `.claude/agents/doc-writer.md` 显示为「工作区子代理」。用表单新建 `code-reviewer`（只读、关联网、模型选「快速服务 · fast-model」），详情显示「只读 · MCP · fast-model」 |
| 同步 | 从 Claude Code 同步时，假主目录里的 `researcher.md` 标为「子代理」。装入后为个人角色：只读、可联网，来源「Windows」 |
| 内置角色 | 停用「核对」后不再能点名。「执行」改提示词后显示「提示词已改过」；点「恢复默认提示词」再保存，还原为缺省 |
| 派出 | 主代理派出 `code-reviewer`，两次子请求都发到快速服务，系统提示里有角色提示词；子会话工具里没有写文件、运行命令、读网页，有汇报工具。提问「notes.txt 缺少日期」进了主代理下一步的上下文，卡片上显示「提问」行。用量页按「快速服务 · fast-model」记账 |
| 点名 | 输入「@code」后，「子代理」分组排在文件前；选中后显示「子代理 · @code-reviewer」。发出后气泡标「@code-reviewer」，主代理收到点名说明。计划模式下只列只读角色，「@执行」不出现 |
| 运行策略与工作流 | 「同时运行 1 个」、关闭后台，都即改即存。工作流里「实现」显示「等待前置步骤」，「调研」结束后带着它的结果开始。并行派出两项时逐个运行（同时最多 1 个）；后台方式被拒绝，没有派出 |
| WSL | WSL 工作区里仓库原有的 4 个 trellis agent 直接出现在「@」，首次 443 ms、再次 236 ms 列出（两个候选包相同，耗时主要来自补全的 120 ms 合并与 150 ms 首读等待）；列表显示为可写，跟随主会话 |
| 深色窄窗 | 深色、660 像素宽下，子代理列表、运行策略与表单都没有横向溢出 |

截图：`01-新建子代理.png`、`02-派出与汇报.png`、`03-点名.png`、`04-等待前置步骤.png`、`05-WSL点名.png`、`06-深色窄窗列表.png`、`07-深色窄窗表单.png`。

### 回归

**`agent-candidate-1`**（`scr1-*`）

- 通过：`verify-subagents`、`verify-goal-mode`、`verify-skills-plus`（基线包 `ap-candidate-2`）、`verify-usage`、`verify-write-permission`、`verify-ux-tier3`。
- `verify-plan-mode` 第八步失败：脚本按 `.user-message-mode` 定位唯一的「计划」标签，新加的角色标签也用了这个类，匹配到两个。
  - 改产品代码：角色标签改用独立的类 `user-message-agent`，样式并进同一条规则。脚本不改。
- `verify-settings-pages` 第 12 步失败：多了「子代理 3」页签，「全部」变为 6。这是本任务新增筛选带来的预期变化，同步修改了计数断言（规范要求增删栏目时同步改计数）。
- `verify-slash-instant` 第一阶段失败：脚本期望 7 个命令，实际多一个 `/goal`。
  - 改动前的脚本（`git show HEAD:`）在改动前的 `goal-candidate-4` 上同一处失败（`scr1base-slash`），属于目标模式遗留的既有漂移。
  - 命令表加上 `/goal`，结果文案改为按命令表长度写。

**`agent-candidate-2`**（`scr2-*`）

- `verify-subagent-config`、`verify-plan-mode`、`verify-slash-instant`（WSL 工作区）、`verify-settings-pages` 通过。
- 其余回归沿用候选包 1 的结果：候选包 2 只改了气泡角色标签的类名和对应样式。
- `verify-windows.mjs:458` 与 `verify-management-pages`：工作区菜单的既有漂移（已记入错误矩阵），本次没有重跑。

## Check-All 修复（CHK-001..003）后

- **CHK-001**：读取记录时，内置提示词覆盖改按与表单相同的口径校验（`validPrompt`：多行文字，去掉首尾空白后非空，不超过 16000 字，不含 `\0`）。
  - `agents.test.mjs` 补了多行覆盖的写入与读回。
  - 把读取校验临时换回旧写法，该用例报「子代理记录格式无效。」；换回修复后通过。
- **CHK-002**：点名的是可写角色时，打开计划开关会移除标签，并提示「计划模式下只能点名只读的子代理，已移除「@…」。」。
  - Windows 验收脚本第五步补了「点名执行 → 打开计划开关 → 标签消失并出现提示」。
- **CHK-003**：worker 每次授权改用 `agents.current(workspace)`，一次读出角色与运行策略，去掉重复读取的 `agents.runtime()`。
  - 新增 `verify-wsl-session-open-windows.mjs`，在 WSL 工作区连续测 10 次读历史与读子代理列表（点开会话就是读历史）。

| 调用（中位数 / 最大） | 改动前 `goal-candidate-4`（`sco-base`） | `agent-candidate-3`（`sco-new`） |
| --- | --- | --- |
| 读历史 | 57 / 64 ms | 91 / 95 ms |
| 读子代理列表 | 60 / 61 ms | 91 / 92 ms |

多出约 30 ms，来自授权时经 WSL 助手列一次 `.claude/agents`，在约定的 100 ms 以内。

**`agent-candidate-3`**（修复后最终候选包；ASAR SHA-256 `cc9651dde1e740d9fd122a7883896c19a70e479e915da58370270adfdc28e948`，186,749,172 字节）

- `verify-subagent-config` 8 项全部通过（`scr3-config`，含计划开关移除标签；WSL「@」首次 451 ms、再次 230 ms）。
- `verify-subagents`、`verify-plan-mode`、`verify-goal-mode` 通过（`scr3-*`）：修复动到了 worker 授权与输入框标签。
- 其余回归沿用候选包 1、2 的结果：修复没有动到它们覆盖的代码。
- 本地：Desktop 全量 416 项，414 通过、2 跳过；Biome 通过。
