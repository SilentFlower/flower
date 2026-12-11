# 设计：多目录工作区

## 数据与身份

- 附加目录登记在 `workbench.workspaces[i].folders`：`[{ id, root, name, dev, ino }]`，与工作区对象同形（经 `approveWorkspace` 得到），按添加顺序排列。读取 `workbench.json` 时逐项校验字段，不合法的项丢弃；旧数据没有 `folders`，等同空数组。
- 会话、侧边追问与自动化会话里保存的 `workspace` 不变（仍为主目录）。附加目录只有 `workbench.workspaces` 这一处来源，使用时按 `workspace.id` 现查：
  - Main 新增 `withFolders(workspace)`，返回 `{ ...workspace, folders }`（工作区未登记时为空数组）。`readSelectedWorkspace`、`permissionDecision`、`approvalRequest`、`rememberedRule`、`listTurnChanges` / `undoTurnChanges` 与 worker 的 `register` 都改用它的结果。
  - worker 每次 `register`（每次提交、续跑、压缩、侧边追问前都会调用）用新对象覆盖旧值，ID 不变时允许覆盖；附加目录的增减因此从下一轮起反映到模型。
- 显示名 `label`：取目录名；与主目录或其他附加目录同名时用「上级目录名/目录名」。由 Main 算好放进 `state.workspaces[i].folders: [{ id, label, path }]`，渲染层不自行推算。

## 工作区路径

右栏、@ 补全、附件引用、Git 页的 `repo` 参数里，路径都是字符串。附加目录里的路径加前缀：

| 位置 | 写法 |
| --- | --- |
| 主目录内 | `src/a.js`（不变；根为 `.` 或 `""`） |
| 附加目录根 | `:<folder.id>` |
| 附加目录内 | `:<folder.id>/src/a.js` |

- 真实的相对路径不可能含 `:`（`relativeParts`、`checkName` 都拒绝），所以前缀不会与主目录内的路径冲突；未经拆分直接交给主目录的函数会被拒绝，不会误读主目录。
- `workspace.mjs` 新增：
  - `workspaceRoots(workspace)`：`[workspace, ...folders]`。
  - `splitWorkspacePath(workspace, path)` → `{ root, path }`：拆出所属目录与目录内的相对路径（附加目录根为 `.`）；ID 不在当前清单中时报「这个目录已不在工作区中。」。
  - `joinWorkspacePath(workspace, root, path)`：反向拼接。
  - `workspaceRootOf(workspace, absolute)`：本机绝对路径所属的目录（主目录优先），不在任何目录内时为空。
- 父目录推算沿用「取最后一个 `/` 之前」：`:<id>/src` 的上级是 `:<id>`，`:<id>` 没有上级。
- 附件引用 `file:<工作区路径>` 原样支持前缀；读取时经 `splitWorkspacePath`，目录已移除时附件读取失败并说明。同一目录移除后再添加，ID 相同，旧引用恢复可用。交给模型的附件说明（`readAttachmentEvidence` 的 `label`）对附加目录里的文件写绝对路径，模型可直接再用。

## 权限（B1）

- `permissionDecision` 的 `inside(path)`：路径位于任一「已核对」的目录内。每次裁决前对附加目录逐个 `checkRoot`，失败（移动、删除、无法访问）的不算工作区内；主目录照旧。
- `rememberedRule` 的工作区外判断同样改用全部目录：附加目录内的写入记住为 `{ scope: "workspace" }`，与主目录一致。
- `approvalRequest` 的 `file`（审批卡显示）改用 `workspaceLabel(workspace, path)`：主目录内为相对路径，附加目录内为「label/相对路径」，其余为绝对路径。模型侧的 `displayPath` 不变（附加目录内仍为绝对路径）。
- 审批卡、记住方式与裁决共用同一份核对过身份的清单：`authorizeTool` 先 `liveFolders`，交给 `approvalRequest`、`permissionDecision(owner, request, workspace)` 与 `rememberedRule`，并存进审批项（`approvals` 的 `workspace`）；`decide-approval` 按审批项里的这份清单生成规则。失效的附加目录里的路径因此显示为工作区外，「始终」只记住这个位置（Check-All FBK-001）。
- 凭据目录判断在 `evaluatePermission` 最前面，不受影响。

## 模型（B2、L3）

- 系统提示：`composePrompt` 增加一段「附加目录」，每项为 `label：工具路径`，命令环境不同时追加「命令中用 …」或「命令中不可用」。基本提示第二句改为「工作区文件用相对路径；附加目录与工作区同等对待，其中的文件用绝对路径；其他位置的读写需要用户批准」。
- 命令路径（`shell-runner.mjs` 新增 `commandPath(mainRoot, folderRoot)`）：
  - 主目录为 WSL、附加目录在同一发行版：Linux 路径（工具路径也给 Linux 路径，`toolPath` 已支持）。
  - 主目录为 WSL、附加目录为 Windows 本机盘符路径：`/mnt/<小写盘符>/…`。
  - 主目录为 WSL、附加目录在其他发行版或为网络路径：命令中不可用。
  - 主目录为 Windows 或非 Windows 平台：与工具路径相同。
- `file-tools.mjs`：
  - `inside` 改为任一目录；`allowRead` 对附加目录内的读取不再请求审批，但先 `checkRoot(folder)`，失败按工作区外处理。
  - `search_files` / `find_files` 不给 `path` 时依次搜索主目录与各附加目录，共用同一扫描预算、匹配上限与输出上限；附加目录用自身的 `.gitignore`（`searchScope(folder, found)`）。交给模型的路径：主目录内为相对路径，附加目录内为绝对路径。
- `workspace.mjs` 的 `workspaceTools`：`list_workspace` 的 `directory`、`inspect_excel` / `analyze_excel` 的 `path`、`write_report` 的 `input` 接受附加目录内的绝对路径，经 `folderTarget` 交给对应目录的 `locate`（工具内部的 `source`，其余仍交给 `resolveInput`）。分析产物仍写在主目录的 `Flower-分析-*` 下。worker 的 `resolveInput` 保持只解析对话附件：它也是 `read_text_file` 的第一步，若在那里换成附加目录，失效目录里的读取会直接报错而不是按工作区外请求批准。
- 工具步骤标题：`describeToolCall` 增加可选的 `labelPath(path)`，worker 传入按 `workspaceLabel` 转换的函数，附加目录内的绝对路径显示为「label/相对路径」。
- 「本轮改动」：`turn-changes.mjs` 列出时，附加目录内的记录给出 `path: ":<id>/相对路径"` 与 `label`，不标 `outside`，可在右栏打开；撤销时的恢复副本放在恢复目录的「附加目录/label/相对路径」下。写入账本本身不变（记录绝对路径）。

## Main 的面板接口（B3–B5）

- `readSelectedWorkspace(id, read)` 改为传入 `withFolders` 后的工作区。新增 `readSelectedPath(id, path, read)`：先 `splitWorkspacePath`，对附加目录先 `checkRoot`，再以 `(root, relative, signal, workspace)` 调用。下列接口改用它，函数体把原来的 `workspace` 换成 `root`：`list-workspace-entries`、`preview-workspace-file`、`read-editable-file`、`save-workspace-file`、`create-workspace-entry`、`rename-workspace-entry`、`trash-workspace-entry`、`open-with`、`copy-workspace-path`、`show-path-menu`、`resolve-reply-paths`（只对主目录，见 Out of Scope）。
- `show-path-menu`：附加目录根（`:<id>`）与主目录根一样没有重命名、删除，另加「从工作区移除」，选择交回渲染层（`remove-folder`）。
- `search-workspace`：`searchWorkspace(workspace, …)` 内部依次搜索主目录与仍然有效的附加目录（主目录失效照常报错，附加目录失效时跳过），共用 500 处匹配上限与时间预算，结果路径加前缀；文件名匹配用 Main 的 `allFiles`（各目录 `cachedFiles` 合并、加前缀），按 `workspacePathLabel` 的显示路径排序（`rankPaths` 的 `display` 参数），目录 ID 不参与匹配。
- `cachedFiles`：按目录 ID 缓存；`workspace-files`（@ 补全）用 `allFiles` 合并全部目录的清单，按显示路径排序（`rankWorkspaceFiles` 的 `display` 参数）。改动后的缓存失效按所属目录 ID。
- 拖入与「加入对话」：`addPaths` 用 `workspaceRootOf` 判断，附加目录内的文件按 `file:` 引用（不复制）。
- Git 页：`git-repositories` 合并各目录的仓库清单，附加目录的条目路径加前缀，种类新增 `folder`（附加目录自身所在的仓库）；其余 Git 接口的 `repo` 参数经 `splitWorkspacePath` 交给对应目录。各目录分别判断是否为 WSL，命令照旧在对应环境执行。
- 附加目录 `checkRoot` 失败时：`list-workspace-entries` 报「找不到这个目录。」（文件树在该目录根行下显示说明与「移除」），搜索、@ 补全、Git 清单跳过该目录。`state()` 不做磁盘读取，不另记失效状态。

## 添加与移除（C1、C2、L1）

- `add-workspace-folder(target)`：`target` 为 `{ workspaceId }`（侧栏）或 `{ session }`（右栏，含草稿）。
  - 打开目录选择框（`defaultPath` 为主目录），经 `approveWorkspace` 得到身份后按顺序校验：与主目录或已有附加目录相同、互为上下级（按真实路径，`samePath` / `isChild` 两个方向）、凭据目录（`isCredentialPath`）、数量上限 10。磁盘根由 `approveWorkspace` 拒绝。
  - 草稿的工作区尚未登记时先登记（与首次发送相同的 `{ workspace, title }`）。
  - 经 `serializeTaskChange` 写入并持久化，失败回滚；成功后推送状态。
- `remove-workspace-folder(workspaceId, folderId)`：`workspaceBusy(workspaceId)` 为真时报「请等待此工作区中的任务结束。」；否则移出清单并持久化，清除该目录的文件清单缓存。不动磁盘上的文件，不清理「始终允许」规则（规则按工作区保存，不含目录）。
- 侧栏工作区菜单在「重命名」后加「添加目录…」。

## 渲染层

- `ui/workspace-panel.js`：
  - 树形：有附加目录时，顶层先画主目录根行（`.`，显示工作区名，缺省展开），再画各附加目录根行（`:<id>`，显示 `label`，缺省折叠），子项缩进一级；`readDirectory(":<id>")` 与普通目录同路。没有附加目录时与现在相同。
  - 逐级浏览：主目录根的列表最前面列出附加目录（目录图标加「附加目录」说明），进入后路径栏为「label › …」，「返回上一级」从附加目录根回到主目录根。
  - 路径栏按目录层数映射（附加目录里以目录名代替「工作区名 › :<id>」两节）；搜索结果分组、文件名匹配、标题与 `aria-label` 经 `rootLabel(path)` 把 `:<id>` 换成 `label`。
  - 「新建」菜单加分隔线与「添加目录到工作区…」。附加目录根行右键「从工作区移除」：先 `leave()`（有未保存的修改时按离开确认），再调用接口；被拒时用提示条说明。
  - 状态推送中当前工作区的附加目录清单变化时重读文件树（保留已展开的目录中仍存在的部分）；正在预览或编辑的文件所在目录被移除时退回文件树。
- `ui/turn-changes.js`：附加目录内的改动显示 `label/相对路径`，可在右栏打开。
- `renderer.js`：侧栏菜单项；@ 补全的 `describe` 对带前缀的路径显示 `label` 为所在目录。
- `rootLabel(path, roots)` 放在 `ui/foundation.js`（`window.flowerUI`），面板与 @ 补全（`mentionSource` 的 `label`）共用；「本轮改动」直接用 Main 给出的 `label` 与 `open`。渲染层的附加目录清单取自 `state.workspaces[i].folders`（`renderer.js` 的 `currentRoots`），经 `workspacePanel.setRoots` 交给右栏。

## 兼容与回退

- 没有附加目录时：所有路径都不带前缀，`withFolders` 给出空数组，权限、工具、面板、Git 的行为与现在逐字一致（由既有测试与回归脚本覆盖）。
- 旧版本读取带 `folders` 的 `workbench.json` 会忽略该字段，附加目录失效但不影响其他数据。
- 回退：去掉 `folders` 的读写与各处 `withFolders` 即恢复单目录；已存的附件引用若带前缀，在旧版中读取失败并说明，不会读错文件。

## 取舍

- 前缀路径而不是给每个接口加 `root` 参数：右栏、附件、Git 页的大量代码只把路径当字符串传递，加前缀只需在 Main 的入口统一拆分；`:` 在真实路径中不可能出现，误用会被拒绝而不是读错位置。
- 交给模型的路径对附加目录用绝对路径：若用「目录名/相对路径」，模型再用它调用工具时会按主目录解析，可能读到主目录里同名的文件。显示给用户的位置（审批卡、步骤标题、本轮改动）才换成「目录名/相对路径」。
- 附加目录不读 `FLOWER.md`、`.mcp.json`、技能：沿用 D2，免去逐个目录的信任确认。
