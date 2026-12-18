# 验收记录：伙伴群聊（父任务整体验收）

## 整体验收对应

| 整体验收 | 证据 |
| --- | --- |
| 第 2 个子任务完成后：新建伙伴、私聊、拉 2 位以上进群，@ 点名或不点名都有伙伴接话，后发言的看得到前面的回答，可随时插话、停止；伙伴各自记得自己参与过的事 | 子任务 1、1b、2 的验收（`12-15-desktop-partners`、`12-15-desktop-partner-sidebar`、`12-15-desktop-group-chat` 的 `verification.md`）；本次 `partner-group-journey-desktop.test.mjs`（私聊笔记带进群里只给自己、群里记的进自己的笔记并回到私聊、后发言的看到前面的回答）；Windows `verify-partners`、`verify-sidebar-home`、`verify-group-chat` |
| 第 3 个子任务完成后：负责人拆分工，用户确认后逐步交接执行，产物与交接说明留在群里 | 子任务 3 的验收（`12-15-desktop-group-division/verification.md`）；本次集成测试的分工段（负责人带着自己的笔记拟计划、执行后文件写入工作区、交接带文件名、「分工完成」、重启后都在）；Windows `verify-group-division` |
| 现有子代理、计划模式、目标模式、记忆行为不变（子任务 1 的 D5 另有决定：子代理编辑器只改内置角色的模型） | Desktop 全量测试；Windows `verify-subagents`、`verify-subagent-config`、`verify-plan-mode`、`verify-goal-mode`、`verify-memory` |

## 本地

- 新增 `partner-group-journey-desktop.test.mjs`（1 项、4 段，真实 Main、worker 与回环模型，一个资料目录走完全程）：审查在私聊里记笔记；群里 @所有人时审查的提示带着这条笔记、开发的没有，开发在群里记的只进开发的笔记，再问审查时提示里没有开发的笔记；负责人开发拟计划时带自己的笔记、没有审查的，执行后写出 out.txt，交接带文件名，结束行「分工完成」；重启后两位的笔记、私聊、群聊记录与计划卡都在，开发的私聊提示里有它在群里记的笔记、没有审查的。连跑两次通过。
- 反证：临时把 `memoryPrompt` 改成带上所有伙伴的笔记，这项测试失败（「开发」的群聊提示里出现了审查的笔记）；恢复后 `memory-tools.mjs` 无改动。
- Desktop 全量 488 项：486 通过、2 跳过、0 失败；`npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop`、`git diff --check` 通过。

## Windows

### `pa-candidate-1`（ASAR `9e3d0c87…`，187,258,989 字节，代码为 `897cdad8`）

- 私有桌面 `pa1-*` 9 个脚本全部通过：`verify-partners`、`verify-sidebar-home`、`verify-group-chat`、`verify-group-division`、`verify-subagents`、`verify-subagent-config`、`verify-plan-mode`、`verify-goal-mode`、`verify-memory`。
- 看截图：计划模式的计划卡与批准按钮、记忆的「使用 1 次记忆」与上下文里的「已带入记忆」、子代理的后台任务、插话停止续跑与右栏记录、群聊与分工各步都正常。

### 验收中发现：空群一直显示「正在读取群聊…」

- 用户实机反馈（2026-12-16，群「SRM审核」）：打开群一直显示「正在读取群聊…」。
- 根因：`ui/group-chat.js` 的 `reload` 读完记录后先 `render()`（此时 `reading` 还是这次的读取，空群判断为「读取中且没有记录」），之后在 `finally` 清掉 `reading` 却没有再刷新提示；群里有消息时提示本就隐藏，所以只有新建或清空过的空群会一直显示，直到别的状态变化触发重绘。属于子任务 2 交付的群聊面板。
- 复现：`verify-group-chat-windows.mjs` 第一段在进入新建的空群后加断言「读完记录后不显示『正在读取群聊…』」，在 `pa-candidate-1` 上失败（`pa1-repro`）。
- 修复：提示的显示抽成 `syncStatus()`，`render` 与读取结束（含读失败）的 `finally` 都调用它。

### `pa-candidate-2`（ASAR `ae460bde…`，187,259,286 字节，含上面的修复）

- 私有桌面 `pa2-*`：`verify-group-chat`（含新断言）、`verify-group-division` 通过。其余 7 个脚本沿用 `pa-candidate-1` 的结果（这次只改了群聊面板的读取提示）。
