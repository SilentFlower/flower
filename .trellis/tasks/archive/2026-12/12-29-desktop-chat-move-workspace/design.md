# 技术方案：直接对话移到工作区

## 1. 现有约束与真实锚点

- 会话记录 `<id>.json` 的 `workspaceId` 与每条 `requests[].workspaceId` 必须一致：`packages/agent-runtime/src/index.ts` 的 `restore`、`assertWorkspace`、子会话的 `parentWorkspace`；`main.mjs` 的 `selectedSnapshot`、`ownedTurn`；`background-tasks.mjs` 的 `mergeBackground`；`first-session.mjs` 的 `acceptedFirst`；侧边追问快照。
- worker 的 `register` 不允许同一会话换 `workspace.id`（「会话工作区已绑定」）。
- 改动账本（`turn-changes.mjs`）每条记着写入时的 `workspaceId`；文件改动记绝对路径，分析产物记相对路径。
- 历史里的相对路径：`artifacts`、`file:<路径>` 附件、回复正文里的路径。
- 附加目录按工作区共用（`withFolders` ← `folderHolders`），直接对话的记在 `owner.folders`。
- 直接对话的编号永远是 `directId`，位置在 `owner.workspace.root`。

## 2. 方案对比

| 维度 | A：不改历史，会话记着「从哪来」（采用） | B：移动时把记录、账本里的编号全改成新的 |
| --- | --- | --- |
| 写盘 | 只改 `workbench.json` 一次，原子 | 要改会话记录、子会话、侧边追问、账本多个文件，中途退出会对不上，打不开 |
| 分得清哪轮在哪个文件夹 | 账本里的旧编号与时间就是依据 | 改完就丢了，相对路径会落到新工作区的同名文件上 |
| 共享运行时 | 不动 | 不动 |
| 代价 | 归属比较处改用 `recordId`（约 7 处） | 迁移与恢复代码 |

不放宽共享运行时的一致性检查：它是其它宿主也依赖的边界。

## 3. 契约

### 3.1 数据

```js
owner.workspace = {
	id, root, name, dev, ino,        // 新工作区，与侧栏登记的相同
	from: {                           // 只有移过来的才有；分叉、回退、编辑重发、侧边追问带走，新建对话与侧栏登记不带
		id: directId, direct: true, root, name, dev?, ino?, // 原来的工作区对象
		at, last?,                     // 移动时刻与当时最后一轮的编号
		folder?: { id, root, name, dev, ino }, // 原文件夹作为附加目录的身份，移动时有文件才有；用户移除后删掉
		folders?: [...],               // 这条对话自己加过的附加目录（最多 10 个）
	},
}
```

- `recordId(workspace) = workspace.from?.id ?? workspace.id`：会话记录里的归属编号，一条对话一辈子不变。只用于与会话记录比较，以及 worker 交给共享运行时的 `workspaceId`。权限、记忆、MCP、技能、审批仍用 `workspace.id`。
- `plainWorkspace(workspace)` 去掉 `from`。新建对话、登记到侧栏都用它，原文件夹的权限不会带给别的对话。
- `earlierCount(requests, from)`：开头有多少轮属于原文件夹，到「编号是 `last` 或开始时刻早于 `at`」的最后一轮为止。只看时刻不够，排队中被中断的没有时刻；只看编号也不够，那一轮可能被重新回答移除。

### 3.2 路径

- `withFolders(workspace)`：工作区共用的目录 + `from.folder` + `from.folders`，去掉已被别的目录完整覆盖的（包含工作区的上级目录保留）。worker、权限、右栏、@ 补全都从这里取，自动只对这条对话有效。工作区的 10 个上限只数共用的。
- `earlierPrefix(workspace)`：原文件夹里的相对路径在现在怎么打开，`":<目录 ID>/"`；原文件夹在工作区里面时是相对前缀；已移除时为空，此时明确报「找不到」，不落到工作区的同名文件上。
- 文件改动账本记着绝对路径：凡是移动前的记录都按绝对路径算 `open` 与 `label`。分析产物组以 `from` 为根核对与撤销。
- 分析产物的文件夹名带 UUID，全局唯一：读取、打开、元信息先看工作区，没有就看原文件夹。
- `file:` 附件：预览、编辑重发、重新回答、重试、恢复成草稿都按那一轮在哪个文件夹换算；历史快照不改。移动时没发出的草稿附件直接换算。
- 回复正文里的路径：历史行带 `earlier`，界面按原文件夹解析后加前缀；`resolve-reply-paths` 支持带前缀的路径。

### 3.3 Main

- `move-session(id, { workspaceId } | { wsl? })`：后者先开文件夹对话框，取消返回 `undefined`。在 `serializeTaskChange` 里：
  1. 只接受直接对话；目标不能是「对话」，`checkRoot` 要通过。
  2. 空闲检查：`sessionBusy`、排队、`subagentsBusy`、侧边追问、往来伙伴、`goal.status === "active"`、这条对话及其往来的运行中后台命令。
  3. 目标与原文件夹相同或在原文件夹里时拒绝（那就是对话自己的文件夹）。
  4. 改 `owner.workspace`、删 `owner.folders`、同步 `sideChats` 里它的那一项，目标没登记过就登记到侧栏；`persistChange`。
  5. 保存成功后：丢掉往来的旧登记帧；选中时关掉终端、作废进行中的读取、预热 MCP；记忆摘要从「直接对话」移到新工作区（失败不影响移动）；原文件夹是空的就清掉。
- `directTaken`、`recyclableFolder` 把 `from.root` 算作占用；`direct-session-folder`、删除时的「一并移到回收站」对移走的对话用 `from`。
- `remove-workspace-folder`：先看工作区共用的，再看这条对话自己的。
- `sessionView`：有 `from` 时给 `folders` 与 `moved: { path, prefix? }`。
- 撤销移动前的改动时，原文件夹有别的对话在跑也算忙。

### 3.4 worker

- `register`：比较 `recordId`。`authorize` 两处返回 `workspaceId: recordId(workspace)`。
- `folderNotes`：原文件夹还列着时加一句：这条对话之前在它里面做事，此前消息里的相对路径以它为准，现在的相对路径与命令都在工作区里。

### 3.5 界面

- 侧栏会话菜单（直接对话）：「移到工作区…」，打开现有的工作区菜单。
- 已发过消息的直接对话里 `openWorkspaceMenu` 选定后先确认：「移到「X」？」，说明下一条起在 X 里做、之前的文件留在原处仍能读、移过去后不能移回；按钮「移过去」「新开对话」「取消」。
- 移动前先过右栏编辑器的保存确认；移动后右栏、历史、回复路径与图片缓存全部按新会话重来。
- 「+」菜单在这种对话里叫「移到工作区…」。移完给一条提示。

## 4. 失败与并发

- 选择对话框开着时对话被删、开始运行：进队列后重新检查。
- 保存失败：`persistChange` 整体还原，磁盘上没有别的改动。
- 原文件夹后来被移走：`liveFolders` 按工作区外处理，历史里的文件提示找不到；对话照常。
- 目标工作区后来从侧栏移除：与普通会话相同，对话随之删除，原文件夹的文件留着。
- 降级到 0.1.31：移过的对话提示归属不一致，打不开但不丢；升回来恢复。

## 5. 验证

- `turn-changes`、`workspace` 单元：`earlierPath`、两种编号、同名文件互不影响。
- 真实 Main、worker 与回环模型（`direct-chat-desktop.test.mjs`）：验收标准逐条；重启；保存失败还原；同名新对话；别的对话看不到原文件夹。
- 界面用例：菜单、确认框三个按钮、忙碌时的说明。
- Windows：加到 `verify-direct-chat-windows.mjs`。
- 写后红队 `--mode diff`。

## 6. 写前评审

2026-12-29 只读红队一轮（`rt-my805yc9-8ec581`，REVISE）：7 条 P1 全部核对属实并采纳，已并入上文：新建对话会继承 `from`；右栏编辑器会把旧文件存到新工作区的同名文件；编辑重发、重新回答、重试读到同名的另一份附件；产物打开接口只认固定格式；换算失败时不能退回工作区；原文件夹在工作区里面时改动卡指错文件；11 个目录与上级目录会被截掉。
