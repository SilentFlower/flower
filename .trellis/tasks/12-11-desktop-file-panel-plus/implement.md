# 实施计划：文件面板增强

## 顺序

1. `text-codec.mjs`：从 `file-tools.mjs` 移出 `decodeText` / `encodeText`，`file-tools.mjs` 改为导入；`previewWorkspaceFile` 的文本与 Markdown 改用 `decodeText`（截断时 UTF-8 仍用 `StringDecoder`）。
2. `file-tools.mjs` 搜索重构：导出 `searchScope`、`matchFiles`、`writableTarget`、`readChecked`；匹配线程返回命中范围（每行最多 20 段）；`search_files` / `find_files` 改为调用它们，输出逐字不变。先跑 `testing/file-tools.test.mjs` 确认无回归。
3. `workspace-files.mjs`：`readEditable`、`saveEditable`、`entryName`、`createEntry`、`renameEntry`、`trashEntry`、`searchWorkspace`。
4. Main 与 preload：七个新 IPC（见 design），`show-path-menu` 的 `edit` 参数，`fileLists` 缓存失效，关闭确认合入 `unsavedEdit`，搜索的中止控制器。
5. 内嵌页 `ui/code-viewer.js`：`editable`、`edit`、`request-save`、`saved` 消息，`dirty`、`save` 回报，Ctrl+S。
6. `renderer.js`：确认框第三个按钮与 `chooseAction`；`goToConversation`、前进后退串联 `workspacePanel.release`；`setUnsavedEdit`。
7. `ui/workspace-panel.js`：编辑状态、「编辑」「保存」按钮、圆点、冲突处理、`release`、换会话草稿；新建与改名输入行、删除、右键菜单项、F2 / Delete；自身操作后刷新。
8. `ui/file-search.js` 与 `index.html`（新按钮、搜索栏、确认框第三个按钮）、`workspace-panel.css` 样式；`ui/README.md` 补组件说明。
9. 测试：
   - `testing/workspace-files.test.mjs`（新）：编码往返（UTF-8、BOM、UTF-16LE、CRLF）、GBK 与二进制只读、1 MiB 上限、`changed` / `missing` 冲突与 `force`、链接与越界被拒、名称校验矩阵（各平台同一套规则）、新建重名、大小写改名、改名到已有名称、`trashEntry` 注入失败的说明、搜索（字面与正则、大小写、glob、`.gitignore`、`node_modules`、二进制、500 处上限、片段截断后的范围、超时与取消、命中范围、文件名匹配）、预览的 GBK / UTF-16LE / 截断 UTF-8 解码。
   - `search_files` 重构后的输出：既有 `testing/file-tools.test.mjs` 覆盖跳过规则、glob、上下文与超时；另用改动前的 `file-tools.mjs` 副本对 8 种搜索（大小写、上下文、glob、limit、子目录起点、无匹配、无效正则）逐字对照一次，结果相同。该对照依赖 `git show HEAD:` 副本，不留作常设测试。
   - `testing/file-panel-host.test.mjs`（新，`desktop-harness`，harness 另记录 `Menu.buildFromTemplate` 的菜单项与 `shell.trashItem`）：新 IPC 拒绝非当前会话与越界路径；新建、改名、删除后 @ 补全立即反映；模型 `edit_file` 改动后保存得到冲突；`show-path-menu` 带 `edit` 时的菜单项与选择；关闭确认含未保存文件名；只读权限档下面板操作可用，模型那一轮的「本轮改动」只有模型改的文件。
   - Windows `testing/verify-file-panel-windows.mjs`（新）：AC1–AC9；GBK 预览；回收站（`shell.trashItem` 实际调用并在回收站核对）；WSL 工作区删除的失败说明（有 WSL 时）；660 深色截图。
10. 文档：`ui/README.md`；任务 `verification.md`。

## 验证命令

```bash
cd apps/desktop && npm test
npx biome check apps/desktop
npm run build && npm run typecheck   # 根目录，先 build 再 typecheck
git diff --check
```

- Windows：打包候选包，私有桌面运行 `verify-file-panel-windows.mjs`；回归 `verify-right-panel-windows.mjs`、`verify-workspace-panel-windows.mjs`、`verify-panel-layout-windows.mjs`（`:196` 为环境相关漂移，需在改动前候选包上跑基线）、`verify-wsl-workspace-windows.mjs`、`verify-workbench-visual-windows.mjs`、`verify-windows.mjs`。
- 证据前缀先 `ls -d` 确认未用过。

## 风险与回退点

- 第 2 步的搜索重构影响模型工具：单独验证后再继续；不通过时退回原实现，面板搜索改为复制最少的遍历代码。
- 第 6、7 步的离开确认串联：确保没有未保存修改时切换路径与现状完全相同（同步切换，焦点顺序不变）。
- 关闭确认改动影响退出与更新重启：Linux harness 覆盖确认框文案，Windows 回归 `verify-windows.mjs`。
