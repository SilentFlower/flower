---
applies_to: [apps/desktop/workbench/direct-chat.mjs, apps/desktop/workbench/ui/direct-settings.js]
triggers: [直接对话, 不选工作区, 对话文件夹]
---
# 直接对话：不选工作区也能用

## Scenario: 新用户打开就能打字发送，每条对话用自己的文件夹

### 1. Scope / Trigger

- 触发：改动 `direct-chat.mjs`；`workspace.mjs` 的 `checkRoot` / `ensureRoot` / `unopened` / `sameWorkspace` / `workspaceKey`；Main 的 `placeDirect` / `settleDraft` / `tidyDirect` / `recyclableFolder` / `folderHolders` / `homeWorkspace`；任何按 `workspace.id` 比较、缓存或查找的代码。
- 直接对话仍有真实的工作区对象与文件夹，工具、权限、右栏照常；不同的只有三点：编号全都一样、文件夹可能还没建立、附加目录记在对话上。

### 2. Signatures

```js
directId = storageKey(["direct"])           // 固定编号，写进会话记录后不能变
owner.workspace = { id: directId, direct: true, root, name, dev?, ino? } // dev/ino 在文件夹有内容后记下，只用来核对能不能移到回收站
owner.folders?: [...]                        // 附加目录，结构与工作区的相同；群聊相同
workbench.directFolder?: string              // 用户选的基准位置，没有时为「文档/<产品名>」
workbench.homeWorkspace?: string             // 上次新对话用的工作区编号
createDirectFolders({ documents, product, fallback, custom }) → { path, draft, place(title, taken), info, prune(workspace) }
// workspace.mjs
checkRoot(workspace)     // direct：只认路径；还没建立时返回登记的路径，中间有链接就拒绝
ensureRoot(workspace)    // 要当工作目录用（命令、终端、右栏新建、报告产物）时先建出来
unopened(workspace)      // direct 且文件夹还没有：列目录、搜索、Git 都按空处理
workspaceKey(workspace)  // 按工作区缓存时的键：direct 用路径，其余用编号
sameWorkspace(a, b)      // direct 比路径，其余比编号
// preload
directSessionFolder(id) → { path, exists, recyclable } | undefined
manageSidebar("session", id, "delete", { trash: true })
removeWorkspaceFolder(workspaceId, folderId, session) // direct 按会话找
```

### 3. Contracts

- 位置：`<基准>/<本地日期>/<对话名>`，与登记过的、磁盘上的重名都加「 2」「 3」。首条消息发出时按它命名并定下来，此后重试、恢复、分叉、编辑重发都沿用。草稿里要开终端或新建文件时提前定为「新对话」。
- 写第一个文件才建文件夹。命令、终端为了有工作目录会先建出来，一轮、一条命令或终端结束后 `tidyDirect` 用不递归的 `rmdir` 清掉空的；自选的基准位置不清。
- 「文档」没有、写不了，或自选的位置不见了，改放应用资料目录的 `对话文件/`，并用 notice 说明实际位置，同一原因每次运行只说一次。
- `workbench.workspaces` 固定有 `directId` 一项（载入时补上），只能新建与置顶；`state().workspaces` 里排第一，带 `direct: true`。显示名字用 `flowerUI.workspaceName`（选工作区处叫「直接对话」，侧栏分组叫「对话」）。
- 没有选中的会话时进入草稿：沿用 `homeWorkspace`；没有记录的老用户用第一个工作区，新用户是直接对话。正常情况下不再有「什么都没选」的首页。
- 新开对话（新建、伙伴、换工作区、自动化每次运行、建群）一律经 `freshWorkspace` / `placeDirect` 另给文件夹；只有分叉、编辑重发、侧边追问与主对话共用。
- 直接对话不读文件夹里的项目配置（MCP、项目技能、项目角色），也不能把技能、扩展装进去；Git 页与技能页给「选择工作区…」，菜单里不列直接对话。技能页按没选工作区显示，但个人、插件与内置的照样能看详情、选用、复制与删除；页面里比对会话一律用 `libraryOwner()`，拿原会话去比永远对不上、点了没反应。
- 记忆与「始终允许」规则按 `workspace.id` 存，所以全部直接对话共用一份，与同一工作区里的对话一致。
- 删除对话缺省留着文件并写明位置。可以勾选移到回收站的条件：`dev`/`ino` 与记下的相同，且与别的会话、草稿、群、工作区及附加目录不相同、不互相包含。先保存删除、停下这个文件夹里的命令（含交给伙伴的往来），再 `shell.trashItem`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 文件夹或上级被换成链接 | `checkRoot` 拒绝，不写到别处 |
| 对「对话」一组改名、移除、加目录 | 「无效的侧栏操作或名称。」/「请选择已授权的工作区。」 |
| 自选位置在某条直接对话的文件夹里 / 是凭据目录 | 「这是某条对话自己的文件夹，请选别的位置。」/「凭据目录不能用来放文件。」 |
| 没有文件时打开文件夹 | 「这条对话还没有文件。」 |
| 用户移走原文件夹、放了同名的另一个 | `recyclable: false`，勾选了也不移 |
| 移到回收站失败（重试 4 次） | 对话已删，提示文件还在哪里 |

### 5. Scenarios and Examples

- Incorrect：按 `workspace.id` 判断忙碌、缓存 @ 列表或 `FLOWER.md`。所有直接对话编号相同，一条在跑时别的不能撤销，@ 列出的是上一条的文件。Correct：用 `sameWorkspace` / `workspaceKey`；渲染层的 `workspaceBusy` 同样要比 `path`。
- Incorrect：用 `approveWorkspace(root).id === workspace.id` 核对直接对话。文件夹还没有，编号也不是按路径算的。Correct：直接对话用 `checkRoot`。
- Incorrect：为了确认能写，每次都在「文档」里建文件夹。Correct：每个基准位置每次运行试写一次，试完连同顺带建出的一起删掉；Mac 只看访问权限，不触发系统授权询问。

### 6. Tests Required

- `testing/direct-chat.test.mjs`：命名、重名、备用位置、只清空的、文件夹还没有时各处按空处理、链接被拒、报告先建文件夹。
- `testing/direct-chat-desktop.test.mjs`（真实 Main、worker 与回环模型）：全新资料直接发送；同名互不覆盖；附加目录不串、随分叉与恢复带走；删除的三种情况；伙伴、自动化、群聊；换位置；@ 列表各看各的；往来里的后台命令随删除停下。
- Windows `verify-direct-chat-windows.mjs`：没有选文件夹的窗口、路径可点开、「+」加文件夹、侧栏、真的移到回收站、设置页深色 660 宽。「文档」换成证据目录，不碰真实的。
