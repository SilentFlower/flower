# Desktop 重新回答与快捷键验收

## 候选包

- 最终候选 `candidate-2`：同一命令输出到 `/mnt/d/FlowerRegenerate-QA/candidate-2`，ASAR SHA-256 `e162c7f05a8c0ea87fed2a0804d5f40a1eab373fbc2536f2f5f870c877fc28fb`。它包含 Check-All 修复（FBK-001、FBK-002），在其上重跑 `verify-regenerate-shortcuts-windows.mjs`（`accept-2`）通过。修复只涉及 Main 的 `regenerate-turn` 与渲染层重答失败分支，其余回归脚本沿用 `candidate-1` 的结果。
- `candidate-1`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerRegenerate-QA/candidate-1 --version 0.1.11`，ASAR SHA-256 `9c314be86a385d7c932746503a1e09d187729802c1bec50a244e7c006616fbcc`。版本号 0.1.11 仅用于本地验收，避免启动时从公开频道下载更新。
- 运行方式：经私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py`，Playwright 取自 `D:\FlowerDesktop-UX-tier1\automation`，脚本副本在 `D:\FlowerRegenerate-QA\testing`。

## 验收标准逐条对应

| 验收标准 | Linux 证据 | Windows 证据（`candidate-1`，`accept-1b-regenerate`） |
| --- | --- | --- |
| 最后一轮成功回答显示「重新回答」，更早的轮次和失败轮不显示；点击后同一会话中旧回答消失、新回答生成，侧栏不新增会话 | `regenerate-turn.test.mjs`：更早轮次被拒（「最后一轮成功」），重答后同一会话仍两轮、第二轮换成新请求 | 第一轮按钮隐藏、最后一轮可见（`aria-label`「重新回答」，截图 `重新回答按钮.png`）；选「保留」后旧 `data-request` 节点消失、仍两轮、`sessions.length` 为 1 |
| 带附件和技能的一轮重答后，请求包含原附件与技能，上下文不含旧回答；重启后只有新回答 | `regenerate-turn.test.mjs`：历史中原文、附件、技能 ID 不变；模型请求含「本轮所选工作流技能资料」与附件引用，不含旧回答；重启后请求 ID 与重答后一致。运行时 `context-window.test.ts`「移除后会话回到上一轮结束时的状态…」：同一问题重发时上下文只出现一次提问、不含旧回答 | 重答后发给模型的请求不含旧回答原文；关闭并重开应用后历史请求 ID 与重答后一致 |
| 旧回答写过文件时弹窗：撤销则文件恢复后重答；保留则文件不变；取消则什么都不发生；没写文件时不弹窗；工作区内有其他任务运行时不提供撤销 | `regenerate-turn.test.mjs`：取消返回空、不调用模型；三按钮组、`detail` 含产物路径；保留后产物仍在、被移除轮次的账本目录已删；撤销后上一版产物移走、最初产物保留；同一工作区另一会话运行时只有「取消、保留改动并重新回答」且说明「有任务在运行」 | 取消：弹窗按钮为三项、说明含报告路径、会话与模型调用不变；保留：原报告仍在；撤销：上一版报告移走、最初报告保留，提示「已撤销 1 个文件」；第三问（无文件改动）重答时不弹窗 |
| 运行中、有排队、子代理未结束、正在压缩时按钮不可用；答完后手动压缩过的会话重答后分隔线消失、上下文不含旧回答 | 运行时：运行中/排队时 `removeLastTurn` 拒绝；检查点覆盖这一轮时删除、只覆盖前文时保留；本轮子代理标为已送达。Main：`regenerate-turn.test.mjs` 本机队列有消息时拒绝（「运行和排队」） | 压缩中按钮禁用、提示「正在压缩」；压缩完成后出现分隔线，重答后分隔线消失，请求不含「此前会话的检查点」与旧回答；长任务运行时页面没有可见的重新回答按钮；本机队列有消息时禁用并提示排队，移除后恢复 |
| Windows 上 Ctrl+N/B/J/,/、/K 完成对应操作，在输入框中同样生效；中文输入法组字时不触发；焦点在终端时 Ctrl+B、Ctrl+K 交给终端；macOS Cmd 生效、Ctrl+K 不再截获 | `shortcuts.test.mjs`：Windows 只认 Ctrl、macOS 只认 Cmd（含 Ctrl+K 不命中）；组字、`keyCode 229`、重复、Alt、Shift、已接管的按键不命中；大写键值命中 | 焦点在输入框时 Ctrl+B 两次往返折叠、Ctrl+J 打开再关闭右栏、Ctrl+K 打开搜索并聚焦、Ctrl+, 打开设置、Ctrl+N 从设置页新建会话；合成的组字与重复按键不改变侧栏；`#new-session` 的 `aria-keyshortcuts` 为 `Control+N`；焦点在终端时 Ctrl+B、Ctrl+K 不改变侧栏与搜索 |
| 快捷键帮助可由 Ctrl+/ 打开、Esc 关闭；设置「快捷键」栏目列出同一份清单；两处按平台显示修饰键 | `shortcuts.test.mjs`：按平台写出 `Ctrl`/`⌘` 与 `Control+`/`Meta+` | Ctrl+/ 打开对话框，6 项说明依序一致、修饰键为 `Ctrl`；对话框打开时 Ctrl+B 不触发；Esc 关闭；设置「快捷键」栏目 6 项（截图 `快捷键帮助.png`、`设置-快捷键.png`） |
| 共享运行时测试覆盖「移除最后一轮」，未调用时现有测试全部通过 | `npm test -w @flower-ai/agent-runtime` 57 项通过（新增 4 项）；`npm test -w @flower-ai/flower-code-reviewer` 194 项通过 | — |
| Desktop 全仓测试、类型检查与 Biome 通过；Windows 实机验证（含侧栏回归） | 根 `npm run build && npm run typecheck` 通过；`npx biome check apps/desktop packages/agent-runtime` 无问题；Desktop `npm test` 242 项（240 通过、2 项 Windows 专用跳过） | 见下节 |

## Windows 回归（`candidate-1`）

| 脚本 | 结果 |
| --- | --- |
| `verify-regenerate-shortcuts-windows.mjs`（新） | 通过（`accept-1b`）。首次运行（`accept-1`）停在压缩分隔线：脚本直接调用 preload 的 `compactContext`，绕过了界面压缩按钮完成后重读历史的步骤；改为点击 `#context-compact` 后通过，产品代码未改 |
| `verify-sidebar-windows.mjs`（含 `Control+k`） | 通过（`sidebar-1`）。首次运行停在脚本自身的前置断言 `shared.length > 140`：该脚本要求证据目录足够长以构造 142 字符的共同前缀，换用更长的证据目录名后通过 |
| `verify-ux-tier3-windows.mjs`（会话修订、导出、复制为图片） | 通过 |
| `verify-edit-command-windows.mjs`（撤销账本、回到此处、WSL 工作区） | 通过，「全部通过」 |
| `verify-markdown-windows.mjs` | 通过 |

## 已知限制与观察

- macOS 未实机验证：Cmd 组合与 Ctrl 不截获只有 `shortcuts.test.mjs` 覆盖。
- 输入法组字在 Windows 上用合成的 `isComposing` 按键验证，未用真实中文输入法；判断依据为 `isComposing` 与 `keyCode 229`。
- 子代理未结束时的按钮禁用沿用 `writeModeBusy`（运行中与子代理共用），Main 与运行时各有拒绝分支；没有构造运行中子代理的自动化用例。
- Desktop 全量测试第一次运行时 `file-tools.test.mjs`「账本：编辑可逐字节撤销…」的列表顺序断言失败一次，单独运行与第二次全量运行均通过。该用例覆盖的 `turn-changes.mjs` 列表逻辑本任务未改动（只在文件末尾新增 `discardTurnChanges`），属整套并发时的偶发顺序问题。

## Check-All 修复（第 1 轮）

| 问题 | 修复 | 证据 |
| --- | --- | --- |
| FBK-001 选择撤销后运行时仍可能拒绝移除，留下「文件已撤销、旧回答仍在」 | Main 改为「弹窗 → `remove-last-turn` → 按选择撤销 → 清理账本 → 重发」；撤销抛错时计入未能撤销的文件数，照常重答 | `regenerate-turn.test.mjs`「移除被拒时不撤销文件…」：删去最后一轮的位置标记并重启后选择撤销，调用被拒（「上下文位置无法核对」），产物仍在、历史不变；`candidate-2` 实机保留与撤销流程通过 |
| FBK-002 移除后重发失败时放回原问题会覆盖未发送的草稿 | Main 用 `mergeAttachments` 把原附件并入草稿（超过上限或保存失败时返回 `restored: false`）；渲染层把输入框已有文字接在原问题之后 | 同一用例：草稿已有附件时以 harness 的 `failNextWorkerCall` 让重发失败，返回 `draft`、`restored: true`，草稿附件为「草稿附件.txt、原附件.txt」；Desktop 全量 243 项（241 通过、2 项 Windows 专用跳过） |
