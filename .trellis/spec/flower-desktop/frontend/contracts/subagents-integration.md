# 子代理接入契约

## Scenario: 子代理接入

### 1. Scope / Trigger

- 触发：改动 worker 的 `authorize` / `subagentPolicy` / `subagent*` 命令、`request-history.mjs` 的 `store.save`、Main 的 `onEvent` 子会话分支、`authorizeTool`、`subagentsBusy`、`manage-sidebar` 删除分支与 `retiredSubagents`，或 `ui/subagents.js`。运行时侧契约见 `.trellis/spec/agent-runtime/backend/subagents.md`。

### 2. Signatures

```js
// Main → worker
{ type: "register", session, workspace, readOnly?, subagents?: "full" | "inline" } // 普通会话 full，自动化 inline，侧边追问不传
{ type: "subagents", session }                    // → 行：{ childId, runId, toolCallId, role, title, task（完整原文，运行时已限长）, mode, status, requestId, delivered, createdAt, endedAt?, result(≤240), failure?, waiting?: true（排队且有未结束的前置步骤）, reports?: 最近 3 条 { kind, text(≤240), at } }
{ type: "subagent-history", session, child }      // → 与 history 同形的行
{ type: "subagent-control", session, control }    // control: { action: "stop", childId? } | { action: "steer", childId, steerId, message } | { action: "resume", childId, message }
// worker → Main 审批帧（子会话），字段见「工具权限与 MCP」
{ kind: "approval", session: childId, requestId, runId, category, ...request, subagent: { parent, childId, role } }
// preload（subagent-control 校验当前选中会话，调用超时 40 秒）
subagents(session) / subagentHistory(session, child) / controlSubagent(session, control)
// history 行（仅父会话本轮开头带入了子代理结果时出现）
subagentResults?: string[]
// state().approval 来自子代理时
{ session: parentId, child: childId, subagent: { childId, role }, requestId, runId, ... }
```

### 3. Contracts

- 授权：`owner = scope.parent?.sessionId ?? scope.sessionId`，工作区、只读、附件（先父请求本轮引用，再父会话已成功请求）与 `resolveStoredSource` 都按 owner。角色按 `agents.effective(workspace)` 当场查找（见「子代理可配置」）：只读角色写入回调固定 `"read"` 并去掉 `write_report`、`edit_file`、`write_file` 与运行命令，可写角色走 `approveWrite`；角色关掉联网或 MCP 时不给对应工具。子会话不加提问工具、不声明 `subagents`，模型按角色所选，缺省同父会话。不在生效目录里的角色返回 `undefined`。
- 存储：子会话请求由运行时追加，`store.save` 对带 `parent` 的快照跳过「请求数增加必有桌面原话」的关联，否则派发即以存储错误失败。
- 事件：Main 对带 `parent` 的事件只登记 `activeRequests`（带 `parent`）、收回审批、在父会话空闲且状态非取消时标未读并提醒「子代理已完成 / 未完成：原因」，并转发界面；不进入队列、草稿、侧边追问、自动化与 `noticeTerminal`。渲染层 `receive` 遇到 `parent` 交给 `receiveSubagent`，不建会话时间线。
- 审批：`authorizeTool` 以 `subagent.parent` 取 owner 的权限档与规则，并要求该子请求的 `activeRequests.parent === owner.id`；`isCurrentRun` 用 `child ?? session` 核对运行。审批的「取消任务」对子代理改为 `controlSubagent` 停止。回执记入 owner 账本、`SubagentRecord.requestId` 那一轮。
- 忙碌：`subagentsBusy(id)` 只约束修订、移除工作区（「请先停止或等待此工作区中的子代理结束。」）、撤销与侧栏状态点；`sessionBusy` 不变，父会话照常发消息、排队、压缩。`activeRequests.size` 包含子请求，退出确认、更新忙碌、模型设置锁定随之覆盖子代理。
- 删除单个会话：先 `subagent-control` 全部停止，再从父快照读子会话 ID 一并删除。停止返回后仍有活动子请求的父会话，在删除保存成功后登记 `retiredSubagents`；其子代理全部终态后先经 worker `subagents` 走一次父会话串行区，再删除父、子记录；登记时已结束的立即回收，工作进程退出时直接清理。
- 卡片：按 `toolCallId` 归到派发它的回复；更新时只在位置不符时 `insertBefore`，带入列表只在 ID 或名称变化时重建。`append` 已在原位的节点也会先移除再插入，焦点会丢失。被卡片展示的派发步骤（`toolName === "subagent"` 且 `toolCallId` 在行中）不再进入 `toolSteps`，未结束时步骤标题传 `waiting`「等待子代理回报」；模型的查看、停止等控制步骤照常列出。行尾只有停止；插话与续跑在右栏记录底部同一输入框（运行中 `steer`，结束后 `resume`），右栏任务原文取行的完整 `task`。
- 右栏记录：子会话事件经 `workspacePanel.receiveSubagent(event, applyEvent)` 原位归并到读回的同一轮（`text_delta`、`tool_started`、`tool_result`、`steered` 与推理预览），新一轮和终态才重新读取 `subagent-history`；读回结果整体替换本地轮次，不与已收到的事件合并。
- 带入标签：worker 读 `messages[userMessageIndex - 1]` 的 `flowerSubagentResult`，按行首 `## … childId=<id> 批次=` 提取，并只保留父快照 `subagents` 中的 ID。派生会话不拷贝 `subagents`，因此无标签、无卡片，对原子代理的控制返回「当前会话没有子代理」。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 子会话角色不在生效的角色目录里（未知、已停用、被删除） | 授权为空，子会话按无权限失败 |
| 控制的 `childId` 或 `steerId` 不是 UUID、说明为空或超 16000 字 | `RuntimeError("invalid-input")`「无效的子代理。」/「请填写不超过 16000 字的说明。」 |
| 非当前选中会话调用 `controlSubagent` | 「会话已切换，请在当前会话操作。」 |
| 子代理运行中修订、改写入权限 | 「请先停止或等待此会话的子代理结束。」 |
| 子代理运行中移除工作区 | 「请先停止或等待此工作区中的子代理结束。」，会话保留 |
| 子代理写入帧的父会话与活动子请求的 `parent` 不符 | 审批返回 `deny` |
| 自动化计划以 `background` 派发 | pi 参数校验失败，不创建子代理 |

### 5. Scenarios and Examples

- Normal：前台派出调研与核对，卡片显示「已读取 …」，父回复引用结果；后台执行子代理跑命令时按父会话的自动编辑在父会话审批，结束后父会话未读并通知，下一轮回复头「已带入 1 个子代理结果」，派发轮变更卡可撤销该报告。
- Base：重启后运行中的子代理为 `interrupted`，卡片不显示待交付提示，续跑后完成。
- Incorrect use：卡片每次更新 `list.append(view.node)`，同一子代理的工具事件就让插话输入框失焦（Check-All CHK-002）。
- Correct handling：`if (list.children[index] !== view.node) list.insertBefore(view.node, list.children[index] ?? null)`。
- Incorrect use：删除父会话时只调用一次停止就清理，停止等待超时的子代理稍后进入终态，把已删除的父、子快照重新写回 sessions 目录（FBK-001）。
- Correct handling：保存删除后登记 `retiredSubagents`，在其终态后经父会话串行区再清理一次。

### 6. Tests Required

- `testing/subagents.test.mjs`（真实 Main、worker 与回环模型）：主会话与子代理请求的工具清单、角色提示、侧边追问无 `subagent`、指定模型被拒；后台审批的 `approval.subagent`、账本归属、`subagentResults`、`delivered`；运行中修订、改权限、移除工作区被拒；派生会话无子代理且控制被拒；插话、停止、续跑、重启中断；删除父会话后父、子记录文件不存在；经 `desktop.injectWorkerMessage` 注入停止后仍运行的子代理，删除后模拟重新写出记录，终态后两份记录都被清理；自动化以后台派发被拒。
- `testing/automation.test.mjs`：`summarizeSubagents` 只列后台方式，`mergeSubagents` 校正运行中、待批准、中断。
- `testing/tool-display.test.mjs`：`subagent` 派发写明数量或标题，控制动作写明操作。
- Windows `verify-subagents-windows.mjs`：AC1–AC5 与 660 像素深色；输入插话期间放行一次工具调用后焦点与内容保持。
