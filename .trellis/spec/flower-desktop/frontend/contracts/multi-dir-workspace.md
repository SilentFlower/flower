# 多目录工作区与附加目录权限

## Scenario: 多目录工作区：附加目录、工作区路径与权限

### 1. Scope / Trigger

- 触发：改动 `workbench.workspaces[i].folders` 的读写，Main 的 `withFolders` / `liveFolders` / `readSelectedPath` / `gitTarget` / `allFiles`、`add-workspace-folder` / `remove-workspace-folder`，`workspace.mjs` 的 `workspaceRoots` / `splitWorkspacePath` / `joinWorkspacePath` / `workspaceRootOf` / `workspaceLabel` / `workspacePathLabel` / `folderTarget` / `approveFolder` / `labelFolders`，worker 的 `folderNotes` / `folderPathLabel`，或右栏的 `setRoots` / `rootLabel`。
- 附加目录挂在工作区上（侧栏分组），该工作区下全部会话、侧边追问、子代理与自动化共用。主目录决定工作区 ID、侧栏分组、命令工作目录、终端、`FLOWER.md`、`.mcp.json`、本地扩展与技能；附加目录不读取这些配置。

### 2. Signatures

```js
// 持久化：workbench.json 的工作区条目；旧数据没有 folders，读取时 storedFolders 逐项校验、去重、截到 folderLimit（10）
{ workspace, title, pinned?, folders?: [{ id /* 64 位十六进制，同 approveWorkspace */, root, name, dev, ino }] }
// state()
workspaces[i].folders: [{ id, label, path }]   // label 由 labelFolders 算好：同名时为「上级目录名/目录名」
// preload
addWorkspaceFolder({ workspaceId } | { session })   // → { id } | undefined（取消选择）；session 须为当前会话，草稿的工作区随之登记
removeWorkspaceFolder(workspaceId, folderId)          // 只解除关联，不动文件与权限规则
// 工作区路径（右栏、附件引用 file:<路径>、@ 补全、Git 的 repo 参数）
"src/a.js"            // 主目录内，不变
":<folder.id>"        // 附加目录本身（拆分后相对路径为 "."；Git 的 repo 为 ""）
":<folder.id>/src/a.js"
splitWorkspacePath(workspace, path) // → { root, path }；未知 ID 抛「这个目录已不在工作区中。」
// worker register：每次都带上当前清单，同一工作区 ID 允许覆盖
{ type: "register", session, workspace: withFolders(session.workspace), ... }
// 审批
permissionDecision(owner, request, workspace?)  // workspace 缺省时 liveFolders(owner.workspace)
approvals.set(id, { prompt, request, workspace, finish }) // decide-approval 用 entry.workspace 生成记住的规则
```

### 3. Contracts

- 附加目录只登记在 `workbench.workspaces`，会话里保存的 `workspace` 不含它们；用时 `withFolders` 按工作区 ID 现查。添加后权限立即生效；模型从下一次 `register`（下一轮）起看到。
- 权限：`inside(path)` 为「路径位于任一目录内」，但只认 `liveFolders` 核对身份通过的附加目录。`authorizeTool` 先算一份 `liveFolders`，交给 `approvalRequest`（`file` 用 `workspaceLabel`）、`permissionDecision` 与 `rememberedRule`，并存进审批项。失效目录里的路径因此显示为工作区外，「始终」记为 `{ path }`。附加目录内的写入记为 `{ scope: "workspace" }`。
- 交给模型的路径：主目录内为相对路径，附加目录内为绝对路径（`displayPath` 不变）。只在给用户看的位置显示「目录名/相对路径」：审批卡、工具步骤标题（`describeToolCall` 的第 4 个参数 `labelPath`）、「本轮改动」（`label` 与右栏可打开的 `open`）。附件说明（`readAttachmentEvidence` 的 `label`）对附加目录里的文件写绝对路径。
- 系统提示有附加目录时追加一段「附加目录：…」，每项 `- <label>：<root>`；命令环境不同时附「（命令中用 <commandPath>）」或「（命令环境中无法访问）」。`commandPath` 规则：
  - WSL 主目录下，同一发行版的目录为 Linux 路径；
  - WSL 主目录下，Windows 盘符目录为 `/mnt/<小写盘符>/…`；
  - WSL 主目录下，其他发行版与网络路径为空；
  - 其余情况与工具路径相同。
- 模型工具：
  - `read_text_file` 等文件工具经 `allowRead` 判断。附加目录内且 `checkRoot` 通过时不审批；失效时按工作区外询问。
  - 无 `path` 的 `search_files` / `find_files` 依次搜索主目录与有效附加目录，共用预算与上限，附加目录用自身的 `.gitignore`。
  - `inspect_excel` / `analyze_excel` / `write_report` / `list_workspace` 在 `workspaceTools` 内部用 `folderTarget` 换成所属目录。worker 的 `resolveInput` 只解析对话附件。
- 右栏与 Git：
  - 面板接口经 `readSelectedPath` 拆分路径，附加目录先 `checkRoot`，失败时报「找不到这个目录。」。改动类接口返回的路径用 `joinWorkspacePath` 换回带前缀的工作区路径，文件清单缓存按目录 ID 失效。
  - `searchWorkspace` 依次搜索各目录：主目录失效照常报错，附加目录失效时跳过。文件名匹配与 @ 补全按 `workspacePathLabel` 的显示路径排序，目录 ID 不参与匹配。
  - `git-repositories` 合并附加目录的仓库：路径带前缀，附加目录自身所在的仓库 `kind: "folder"`，名称加目录显示名。
  - 渲染层 `setRoots` 在清单变化时重读文件页与仓库清单；选中的仓库或正在看的文件所在目录已移除时，退回工作区自身与文件树。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 已有 10 个附加目录（选择框打开前即检查） | 「每个工作区最多添加 10 个目录。」 |
| 选的是主目录 / 已添加的目录 | 「这是工作区的主目录。」/「这个目录已在工作区中。」 |
| 在主目录或某个附加目录之内 / 包含它们 | 「这个目录在主目录之内，不需要另外添加。」（附加目录为「在「<label>」之内」）/「这个目录包含主目录，不能添加。」 |
| 凭据目录（`isCredentialPath`）/ 磁盘根 | 「凭据目录不能加入工作区。」/「请选一个具体的工作目录」 |
| `addWorkspaceFolder` 的工作区未登记或会话不是当前会话 | 「请选择已授权的工作区。」 |
| 工作区有会话、侧边追问或子代理在跑时移除 | 「请等待此工作区中的任务结束。」 |
| 移除时目录已不在清单 / 路径前缀的 ID 未知 | 「这个目录已不在工作区中。」 |
| 面板或 Git 访问的附加目录移动、删除或无法访问 | 「找不到这个目录。」；搜索、@ 补全、Git 清单跳过它，权限按工作区外 |
| 选择框打开期间清单变化 | 在 `serializeTaskChange` 内按最新清单再跑一次 `approveFolder` |

### 5. Scenarios and Examples

- Normal：右栏「新建 › 添加目录到工作区…」选 `D:\数据`。返回 `{ id }`，`state().workspaces[i].folders` 为 `[{ id, label: "数据", path: "D:\\数据" }]`。
  - 右栏 `listWorkspaceEntries(session, ":<id>", 0)` 列出该目录；
  - 自动编辑档下模型 `edit_file({ path: "D:\\数据\\表.csv" })` 不询问；
  - 「本轮改动」显示「数据/表.csv」，`open` 为 `:<id>/表.csv`。
- Base：没有附加目录时，所有路径不带前缀，`withFolders` 给出空数组，系统提示没有「附加目录」段，文件树没有主目录行，行为与单目录相同。
- Base：同一目录移除后再添加，ID 相同，历史里的 `file::<id>/…` 引用恢复可用。
- Incorrect：在 worker 的 `resolveInput` 里把附加目录内的绝对路径换成所属目录。`read_text_file` 第一步就调用它，目录失效时会直接报「工作区位置已变化」，不再按工作区外询问。Correct：换算只放在 `workspaceTools` 内部（`folderTarget`），文件工具走 `allowRead`。
- Incorrect：审批卡与记住方式用 `withFolders`、裁决用 `liveFolders`。失效目录里的读取被询问后，卡片显示「数据/x.txt」，「始终」保存了工作区写入规则。Correct：三者共用 `authorizeTool` 算出的同一份 `liveFolders`，并随审批项保存。
- Incorrect：把「目录名/相对路径」交给模型。模型再用它调用工具时按主目录解析，可能读到主目录里同名的文件。Correct：模型只看绝对路径，显示名只给用户。

### 6. Tests Required

- `testing/workspace-roots.test.mjs`：
  - 拆分与拼接、未知 ID、前缀路径交给主目录函数被拒（「只接受工作区内的相对路径」）；
  - 同名显示名；排序不匹配目录 ID；
  - `approveFolder` 的全部拒绝分支与上限；`commandPath` 各组合；
  - 文件工具在附加目录内读取不审批、写入经审批；无起点搜索覆盖附加目录并用其 `.gitignore`，结果为绝对路径；目录换成另一个后读取要批准；
  - 「本轮改动」的 `label`、`open` 与撤销副本在 `附加目录/<label>/` 下；
  - 右栏搜索跳过失效目录。
- `testing/multi-root-host.test.mjs`（真实 Main、worker 与回环模型）：
  - 草稿添加并登记；面板各接口对 `:<id>` 路径可用；路径菜单有「从工作区移除」；
  - 附件说明为绝对路径；系统提示列出附加目录、附加目录的 `FLOWER.md` 不生效；
  - 自动编辑不询问；附加目录被换成另一个后读写按工作区外询问，审批卡 `file` 为绝对路径、`remember === "path"`，等批准时不能移除附加目录；
  - `inspect_excel` 读附加目录的工作簿；同一工作区的新会话与自动化同样生效；
  - 目录被换成同名的另一个目录后，读写审批卡的 `file` 为绝对路径、`remember === "path"`；
  - 运行中移除被拒；重启后保持；移除后按工作区外询问。
- Windows `verify-multi-root-windows.mjs`：
  - 右栏与侧栏添加、多根树与逐级浏览、附加目录里编辑新建改名搜索、@ 补全；
  - 两档权限、Git 页切到附加目录的仓库；
  - 失效目录的「找不到这个目录」与「移除」，移除后 Git 页不报错；
  - 660 深色窄窗；WSL 与 Windows 目录混用。

---
