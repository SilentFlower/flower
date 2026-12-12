# 实施计划 — 右栏：文件、Git、终端、浏览器、任务与侧边追问

开工前按 `trellis-before-dev` 读：
- `.trellis/spec/flower-desktop/frontend/index.md` 的 Pre-Development Checklist（墨刻 token、`hidden` 与 `display` 冲突、`softScroll`、popover 状态、`@container` 版式、假 electron 导出列表与 preload 全局）；
- `workbench-contracts.md` 的快捷键（焦点在终端 iframe 时按键交给它）、侧边追问、子代理右栏原位归并、网络代理（浏览器分区）；
- `windows-verification.md` 全文。

## 1. 面板框架（P1–P3、C1、R1）

- [x] `index.html`：
  - 页签改为 `#panel-files` `#panel-git` `#panel-terminal` `#panel-browser` `#panel-tasks` `#panel-side`（图标 + 文字 + `aria-label`）；
  - 删除 `#panel-more-tools`、`#panel-tool-menu`、`#panel-current-tool`；
  - 侧边追问页头改为工具条加 `#side-chat-more` 与 `#side-chat-menu`。
- [x] `ui/workspace-panel.js`：
  - `setMode` 同步六个页签，`subagent` 时 `#panel-tasks` 为按下；
  - 删除工具菜单代码；
  - 拖动幻影取当前页签的图标与文字。
- [x] `ui/background-tasks.js`：工具条替代 `h3`；「进行中 / 已结束」分组；行首状态位、主文字、次行、结果行；悬停出现停止或取消图标按钮。
- [x] `ui/side-chat.js`：新建与关闭由菜单项触发，没有侧边追问时隐藏 `#side-chat-more`。
- [x] CSS：
  - `ui/workspace-panel.css`：
    - 页签沿用第 2 批文字页签的样式；
    - `#workspace-panel { container-type: inline-size }`，399px 以下只留图标；
    - `.panel-bar`；
    - 方角图标按钮；
    - 删除 `#panel-tool-menu` 规则。
  - `ui/background-tasks.css`：重写行布局与状态位（复用 `components.css` 的转动圆环与减弱动效写法）。
  - `ui/subagents.css`：插话按钮改为圆形图标按钮。

## 2. 文件（F1、F3、F4）

- [x] `ui/workspace-panel.js`：
  - 状态：`fileView`（读写 `flower.workspace-panel.files-view`）、`expanded`、`treeEntries`、`treeScroll`；
  - 抽出 `fileRow()`，树形与逐级浏览共用；
  - `renderTree()`：按需读取目录，读取中与失败时原位显示，`truncated` 时在该目录下「显示更多」；
  - 键盘：↑↓、Home、End、→、←、Enter、Space；
  - 工具条：全部折叠、视图切换、刷新；刷新时重读已展开的目录；
  - 预览返回时恢复滚动位置与焦点；`setSession` 时清空树状态。
- [x] CSS：
  - 树行缩进与箭头；
  - 删除类型着色（F1-A），文件夹为实心灰；
  - 去掉预览外框（F3）。

## 3. 源码与差异查看（F6、G4 的显示部分）

- [x] 依赖：`npm install monaco-editor@0.58.0 -w @flower-ai/flower-desktop --save-exact`，提交 `package.json` 与 `package-lock.json`。
- [x] 新增：
  - `ui/code-viewer.html`：自带 CSP；先加载 `zh-cn.js`，再加载 `loader.js`、`code-viewer.js`。
  - `ui/code-viewer.css`：字体与满屏布局。
  - `ui/code-viewer.js`：
    - 端口握手；
    - `getWorkerUrl` 映射；
    - 关闭诊断；
    - `flower-ink` 主题；
    - 处理 `code`、`diff`、`wrap`、`layout`、`theme` 消息；
    - 上报 `line`。
- [x] `ui/workspace-panel.js`：
  - `showCode()`、`showDiff()` 按需创建并复用内嵌页；
  - 8 秒内未就绪或报错时退回 `pre.panel-text`；
  - 主题变化时重发配色；
  - 预览工具条加「换行」，差异工具条加「左右对照」。
- [x] `workspace.mjs`：新增 `previewTextLimit = 1024 * 1024`，只用于文本预览分支。截断提示改为「文件超过 1 MiB，只显示开头部分。」，并在旁边放「用编辑器打开」。
- [x] 打包：
  - `scripts/package-windows.mjs` 与 `scripts/release-macos.mjs` 的 `runtimeFiles` 加 `"monaco-editor": ["LICENSE", "ThirdPartyNotices.txt", "package.json", "min/vs"]`；
  - 复制后删除 `min/vs/nls/lang` 下 zh-cn 以外的文件；
  - `access` 检查 `loader.js`、`editor/editor.main.js`、`editor/editor.main.css`、`nls/lang/zh-cn.js` 与 `code-viewer.js` 引用的各 worker 文件。

## 4. 打开方式（F5）

- [x] 新增 `open-with.mjs`：`detectEditors`、`editorLaunch`、`runsOnOpen`；启动时过滤环境变量，`shell: false`。
- [x] `workspace.mjs`：导出 `workspaceDirectory(workspace, path)`，供第 5 步使用。
- [x] `main.mjs`：
  - `list-editors`、`open-with`、`copy-workspace-path` 处理器；
  - `show-path-menu` 插入编辑器与「用默认程序打开」；
  - 新增的 electron 具名导入要同步到 `testing/workspace-panel.test.mjs` 与 `testing/desktop-harness.mjs` 的假模块。
- [x] `preload.cjs`：`listEditors`、`openWith`、`copyWorkspacePath`。
- [x] `ui/workspace-panel.js`：
  - 分体按钮 `#panel-open-with` 与 `#panel-open-with-menu`；
  - 记住所选方式；
  - 源码带上查看页上报的行号；
  - 目录列表处传 `"."`。
- [x] 单测 `testing/open-with.test.mjs`：
  - 各平台候选路径与通配目录取舍；
  - 文件、目录、行号的参数；
  - `runsOnOpen` 的扩展名；
  - 环境变量过滤。
- [x] `testing/workspace-panel.test.mjs`：`open-with` 处理器拒绝非当前会话、越界路径、未知编辑器 ID、对可执行文件用「默认程序」。

## 5. Git（G1–G4、G6–G8）

- [x] `workspace-git.mjs`：
  - `repository(workspace, signal, repo)`；
  - `gitScope` 增加「子仓库必须是仓库根」；
  - 公开函数加 `repo` 参数；
  - `gitChanges`：过滤以 `/` 结尾的未跟踪目录项，解析 `upstream`、`ahead`、`behind`；
  - `gitDifference`：返回 `original` 与 `modified` 全文，或 `tooLarge`、`binary`、`preview`；
  - 新增 `gitRepositories`：子模块、独立仓库、非仓库工作区的有界遍历，每个仓库的分支、领先落后与变更数，最多 20 个。
- [x] `main.mjs`：
  - 新增 `git-repositories` 处理器；
  - 四个 Git 处理器透传并校验 `repo`；
  - 提交确认框加「仓库：<名称>」。
- [x] `preload.cjs`：Git 方法加 `repo` 参数与 `gitRepositories`。
- [x] `ui/workspace-panel.js`：
  - 仓库切换按钮与菜单，领先落后（G8）；
  - 页顶提交框（G3），删除 `#git-commit-dialog`；
  - 路径一行（G6）、悬停暂存按钮（G2）、状态文字（G1）；
  - 「子模块与其他仓库」一组；
  - 差异交给查看页（G4）。
- [x] `index.html`：删除 `#git-commit-dialog`。
- [x] 单测：
  - `testing/workspace-git-write.test.mjs` 或新增 `testing/workspace-git-repos.test.mjs`，用真实 `git` 建：
    - 带子模块（`protocol.file.allow=always`）的仓库；
    - 内含独立仓库的仓库；
    - 不是仓库、下面有两个仓库的目录。
  - 断言：
    - 仓库清单与类型、`moved`；
    - 文件列表不含以 `/` 结尾的项；
    - 子仓库暂存与提交只改该仓库；
    - `repo` 指向越界、链接、非仓库根时被拒；
    - 领先落后解析；
    - `gitDifference` 的全文、`tooLarge`、`binary`。
  - 同步 `testing/workspace-panel.test.mjs` 中 `gitDifference` 的旧断言。

## 6. 终端与浏览器（T1–T3、B1）

- [x] `ui/native-panels.js`：
  - 拆出 `close()`，`hide()` 不再结束终端；
  - `show()` 对同一会话只显示并 `fit`；
  - `receive()` 隐藏期间照常写入；
  - 新调色板；
  - 工具条改为路径、状态点、中断、结束、重新打开；
  - 删除常驻提示；
  - 删除「打开」按钮，加进度线，居中显示空白与错误说明。
- [x] `ui/workspace-panel.js`：只在换会话时 `native.close()`。
- [x] `ui/native-terminal.js` 与 `ui/native-terminal.css`：字体加载后再开、`fit` 消息、背景随主题。
- [x] 在 Windows 候选包上定位底部黑条，修掉并记录原因。
- [x] `testing/native-panels.test.mjs` 不涉及 Main 变更；若改动 Main 再补断言。

## 7. 验证

- [x] Linux：
  - `cd apps/desktop && npm test`；
  - `npx biome check apps/desktop`（看退出码）；
  - 根 `npm run build && npm run typecheck`。
- [x] 同步 Windows 脚本中的旧选择器（清单见 design.md「兼容与迁移」，以 `grep` 结果为准）。
- [x] 新增 `testing/verify-right-panel-windows.mjs`：仿 `verify-sidebar-home-windows.mjs`，用本机假模型、私有桌面运行，Git 夹具用真实 `git.exe`。覆盖：
  - 页签：常驻、窄面板只留图标且有名称、子代理记录时「任务」选中；
  - 工具条：无页内大标题、无假按钮，图标按钮为方角；
  - 文件树：
    - 展开两层、预览后返回状态不变、键盘操作、全部折叠；
    - 切换逐级浏览后重启保持；
    - 单色图标；
  - Monaco：
    - 行号、语言、中文查找框、换行、深浅主题底色；
    - 主文档无新增 CSP 违规（监听 `securitypolicyviolation`）；
    - 64 KiB 与 1 MiB 两档文件；
  - 打开方式：
    - 启动时把 `LOCALAPPDATA` 指向夹具目录，内放 `Programs\Microsoft VS Code\Code.exe` 占位文件；
    - 用 `app.evaluate` 经 `process.getBuiltinModule("node:child_process")` 与 `syncBuiltinESMExports()` 替换 `spawn` 记录参数，替换 `shell.openPath` 与 `shell.showItemInFolder`；
    - 断言：菜单项、带行号的参数、目录参数、`.ps1` 默认程序停用、右键菜单项；
  - Git：
    - 状态文字、路径一行、悬停暂存、`Ctrl Enter` 提交（替换 `dialog.showMessageBox` 自动确认，并核对其中的仓库行）；
    - Monaco 差异与左右对照；
    - 领先落后；
    - 子模块、独立仓库的切换、暂存与提交；
    - 非仓库工作区；
  - 终端：
    - 运行持续输出的命令，切到文件再切回仍在运行且输出连续；
    - 收起再打开保留；换会话关闭；
    - 墨色底与字体；底部无黑条；
  - 浏览器：无「打开」、回车打开、错误居中；
  - 任务：分组、状态位、悬停停止；
  - 侧边追问菜单；
  - 深浅主题截图各一组、660 宽无横向滚动。
- [x] 打包候选：

  ```
  npm run package:windows -w @flower-ai/flower-desktop -- <Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/b3-candidate-N --version 0.1.12
  ```

  在候选包上跑新脚本，以及：
  - `verify-workspace-panel`、`verify-workbench-git`、`verify-panel-layout`；
  - `verify-subagents`、`verify-native-panels`；
  - `verify-ux-tier1`、`verify-ux-tier2`、`verify-windows`；
  - `verify-management`、`verify-attachments`、`verify-edit-command`、`verify-general-agent`、`verify-regenerate-shortcuts`；
  - `verify-workbench-visual`、`verify-management-pages`、`verify-workbench-automation`；
  - `verify-sidebar-home`。

  对照基线 `D:\FlowerSidebar-QA\b3base-*`。
- [x] 结果写进 `verification.md`，记录：候选包 ASAR 哈希、安装包体积变化、黑条原因。截图交用户在候选包上复验。
- [x] `ui/README.md` 更新右栏、文件面板、侧边追问、子代理等行。

## 回滚点

- 第 1、2、6 步只改渲染层，可按区域单独回退。
- 第 3 步：删除依赖与 `ui/code-viewer.*`，`renderPreview` 回到 `pre.panel-text`。
- 第 4 步：删除 `open-with.mjs`、IPC 与菜单项即可，不留数据。
- 第 5 步：渲染层回退后，`repo` 缺省为 `""` 的旧调用仍可用；`gitDifference` 的返回格式需与渲染层一同回退。
