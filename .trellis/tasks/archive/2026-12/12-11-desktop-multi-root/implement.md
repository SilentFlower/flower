# 实施计划：多目录工作区

## 顺序

1. `workspace.mjs`：`workspaceRoots`、`splitWorkspacePath`、`joinWorkspacePath`、`workspaceRootOf`、`workspaceLabel`；`workspaceTools` 的 `list_workspace`、`inspect_excel`、`analyze_excel` 经 `workspaceRootOf` 接受附加目录内的绝对路径。
2. `shell-runner.mjs`：`commandPath(mainRoot, folderRoot)`（WSL 与 Windows 的换算，见 design「模型」）。
3. `file-tools.mjs`：`inside` 与 `allowRead` 覆盖附加目录（先 `checkRoot`）；`search_files`、`find_files` 不给 `path` 时依次搜索全部目录，共用预算与上限。先跑 `testing/file-tools.test.mjs` 确认没有附加目录时输出不变。
4. `worker.mjs`：`register` 允许同 ID 覆盖；`composePrompt` 加「附加目录」段与基本提示的路径说明；`resolveInput` 识别附加目录；`describeTool` 传入 `labelPath`。`tool-display.mjs` 的 `describeToolCall` 增加可选参数。
5. `turn-changes.mjs`：列出与撤销时识别附加目录（路径前缀、`label`、恢复副本位置）。
6. `workspace-files.mjs`：`searchWorkspace` 依次搜索全部目录；`workspace-git.mjs` 保持以单个目录为参数，Git 仓库清单的合并放在 Main。
7. Main：
   - `folders` 的读取校验与持久化；`withFolders`；`state.workspaces[i].folders`（含 `label`）。
   - 权限：`permissionDecision`、`rememberedRule`、`approvalRequest` 改用全部目录。
   - `readSelectedPath` 与各面板接口；`cachedFiles` 按目录、`allFiles` 合并；`workspace-files`、`git-*` 合并多目录；`addPaths` 识别附加目录。
   - `add-workspace-folder`、`remove-workspace-folder`；`show-path-menu` 的「从工作区移除」；`getSessionRuntime`、侧边追问与首次提交的 `register` 传 `withFolders`。
   - preload 两个新接口。
8. 渲染层：`ui/foundation.js` 的 `rootLabel`；`ui/workspace-panel.js` 多根树形、逐级浏览、路径栏、新建菜单、移除、状态变化后重读；`ui/file-search.js` 结果分组显示；`ui/turn-changes.js`；`renderer.js` 侧栏菜单与 @ 补全；`index.html` 新菜单项；样式。
9. 测试（实际集中在两个新文件，未分散到既有测试文件）：
   - `testing/workspace-roots.test.mjs`（新）：路径拆分与拼接、未知 ID、前缀路径交给主目录函数被拒；`workspaceRootOf`、`workspaceLabel`、`folderTarget`、同名显示名、按显示路径排序；添加的校验矩阵（主目录、重复、上下级两个方向、凭据、磁盘根、不存在、上限）；`commandPath` 的 WSL 与 Windows 组合；模型文件工具在附加目录内读取不审批、写入经审批、`search_files` / `find_files` 无起点时覆盖附加目录并用各自的 `.gitignore`、模型看到绝对路径，目录换成另一个后按工作区外询问；「本轮改动」的显示名、打开路径与撤销位置；右栏 `searchWorkspace` 的多目录结果与跳过失效目录。
   - `testing/multi-root-host.test.mjs`（新，`desktop-harness`）：草稿中添加并登记工作区、重叠与凭据被拒；面板接口对 `:<id>` 路径的列出、预览、保存、新建、改名、删除、搜索、@ 补全、加入对话与 Git 清单；路径菜单的「从工作区移除」；附件说明的绝对路径、系统提示列出附加目录且附加目录的 FLOWER.md 不生效；自动编辑档修改不询问、请求批准档审批卡显示目录名且记住方式为工作区；运行中移除被拒；同一工作区新会话同样生效；重启后保持；目录移走后的说明与跳过；移除后按工作区外询问。
   - 回归：既有 `file-tools`、`workspace-files`、`turn-changes`、`file-panel-host`、`workspace-panel`、`permission-approval`、`workspace-git-host` 等测试不改动即通过，证明没有附加目录时行为不变。
   - Windows `testing/verify-multi-root-windows.mjs`（新）：AC1–AC7；WSL 主目录加 Windows 附加目录，及 Windows 主目录加 WSL 附加目录。
10. 文档：`ui/README.md`；任务 `verification.md`。

## 验证命令

```bash
cd apps/desktop && npm test
npx biome check apps/desktop
npm run build && npm run typecheck   # 根目录，先 build 再 typecheck
git diff --check
```

- Windows：打包候选包，私有桌面运行 `verify-multi-root-windows.mjs`；回归 `verify-file-panel-windows.mjs`、`verify-right-panel-windows.mjs`、`verify-workspace-panel-windows.mjs`、`verify-write-permission-windows.mjs`、`verify-workbench-git-windows.mjs`、`verify-wsl-workspace-windows.mjs`、`verify-workbench-visual-windows.mjs`、`verify-windows.mjs`。
- 证据前缀先 `ls -d` 确认未用过。

## 风险与回退点

- 第 3 步改动模型工具：没有附加目录时输出必须逐字不变，先单独跑 `file-tools.test.mjs`。
- 第 7 步的权限改动：附加目录失效（`checkRoot` 失败）时必须退回工作区外的询问，测试覆盖。
- 右栏多根树形改动面大：没有附加目录时由既有 `workspace-panel.test.mjs` 与 Windows 回归保证不变。
