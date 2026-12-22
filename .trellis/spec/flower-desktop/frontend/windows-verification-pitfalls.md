# Windows 验收排查与已知漂移矩阵

> 承接 [Windows Verification](./windows-verification.md) 的 Validation & Error Matrix。

### 4. Validation & Error Matrix

| 现象 | 原因 | 处理 |
|---|---|---|
| 参数整体错位、`Cannot find module 'playwright'` 指向证据目录 | EXE 路径中的空格在 `cmd /c` + python 转发时被拆开 | 用批处理文件传参 |
| `CreateProcessW` 报 WinError 123 | 运行器以相对路径启动，工作目录为空 | 用绝对路径调用运行器 |
| 日志停在某一步、看门狗没触发 | 出错后 `finally` 先清看门狗，`app.close()` 被关窗确认挡住 | 按第 3 节收尾顺序 |
| 私有桌面里 `minimize()` 后 `isFocused()` 仍为 true | 非输入桌面没有真实前台切换 | 在主进程替换 `BrowserWindow.prototype.isFocused` 模拟后台，并在验收记录中注明「模拟」 |
| 打开侧栏后窗口不外扩 | 侧栏已被前面的路径预览打开，再点开关是关闭 | 先确认 `#workspace-panel` 隐藏再打开 |
| 打开右栏（如后台任务）后，切换工作区或发送消息时点击超时 | 窄窗口下右栏覆盖会话区，主区域不可交互 | 用完右栏先点 `#workspace-panel-close` 收起，再操作会话区 |
| `verify-panel-layout-windows.mjs` 第 15 步「重启后左侧展开」`composerWidth` 前后不等 | 时序竞态：重启后会话历史尚在读取时 `data-home="false"`，读完空会话翻为首页版式，两次快照落在翻转两侧 | 同一候选包重跑一次；仍失败时在快照里加记 `data-home` 与 `.composition` 内边距判断是否跨版式，并用改动前候选包跑基线，不要据此改布局。`verify-markdown-windows.mjs` 原有的 `data-path-pending` 竞态已在脚本中改为比对前等待核对完成（`pathsSettled`） |
| `verify-panel-layout-windows.mjs:196`「右侧展开」窗口外扩宽度不等于面板宽度 | 2026-12-08 改动前的候选包（可靠性与诊断任务的 `candidate-3`）上同样失败；2026-12-10 未改脚本，`uc-candidate-4`（`gs0-layout-base`）与 `gs-candidate-2`（`gs5-panel-layout`）上都通过，失败与运行环境有关，不是断言过期 | 先按下方「显示缩放不是 100%」一行核对私有桌面缩放；与面板外扩无关的改动，在改动前候选包上同样失败即可判为环境问题，并在验收记录中注明基线结果 |
| `verify-preview-windows.mjs` 启动后等待 `#start` 超时，报错引用 `#core-status` | 该脚本验收的是 `testing/preview` 样例应用（`h1`「本地隔离演示」、`window.flowerPreview`），工作台没有这些元素 | 不要把它列入工作台回归；右栏文件预览用 `verify-markdown-windows.mjs`（含 `.md` 预览）等工作台脚本验收 |
| 就绪等待 `#workspace:not(:disabled)` 超时（重启后回到已有会话时） | `#workspace` 已是首页输入框的工作区标签，只在首页或未发送草稿时显示 | 就绪信号改用 `#new-session:not(:disabled)`；需要进入某个目录的草稿时调 `window.flower.chooseWorkspace()`，或在首页经标签菜单「选择其他文件夹…」 |
| 首发时「选目录后再按一次发送」卡住或多发一次 | 没有工作区时发送会先选工作区，选定后接着发送；还没有模型时直接进入模型设置 | 选定目录后等 `#model-dialog`，不要再点发送 |
| `verify-wsl-workspace-windows.mjs:35` 选目录后 `state.draft` 为空 | 已修复（2026-12-10，`12-10-desktop-git-sync`）。原因：`page.waitForFunction(() => window.flower.state().then(...))` 不等待（见下一行），WSL 目录约 300 毫秒后才有草稿 | 脚本改为自行轮询；WSL 测试目录 `\\wsl.localhost\ubuntu\tmp\sh-build\wsl-ws` 在 `/tmp` 下不保留，运行前在 WSL 内重建（含 `项目说明.md`，内容为 `# WSL 工作区`）。要覆盖 Git，建成带上游、领先 1 个提交的仓库，远程用 WSL 内的 `git daemon`；每次推送后再加一个本地提交 |
| `verify-ux-tier3-windows.mjs:379`「非 Git 工作区撤销」等「已撤销」超时 | 已修复（2026-12-11，`12-10-desktop-skills-plus`）。原因：自 `ef7edb54` 起变更卡在卡片内确认（「撤销变更」按钮），脚本仍按原生确认框流程；修好后 `:393` 又因 `recoveryPath` 已是绝对路径而拼错 | 点「撤销本轮文件…」后核对 `.turn-changes-question`，再点「撤销变更」；恢复副本直接用 `join(recoveryPath, 文件名)`，不要再拼工作区 |
| 技能页断言过期：没有工作区时的空状态、「查看格式与示例」空状态按钮、页签数量 | 内置技能「skill-creator」总会列出（2026-12-11 起），没有工作区时列个人与内置技能并显示 `#extension-scope-note`，列表不再为空；页签数量包含内置技能 | 等 `skill-creator` 行或 `#extension-scope-note`；格式说明从 `#extension-import-more` › `#extension-format-open` 打开；数量断言按「全部 N+1、技能 M+1」写，或先在技能页停用内置技能 |
| 确认框点「放弃」或「删除」后，紧接着的 `assert(await locator.isVisible())` 偶发为 false（`verify-workbench-visual-windows.mjs` 曾在 `:47`、`:50` 失败，2026-12-10 的三个子任务都遇到过） | 确认后关闭对话框、切回列表都是异步的，`isVisible()` 只读当下状态、不等待 | 确认后要等的界面用 `locator.waitFor()`（2026-12-10 已改该处）；只有断言「此刻不可见」时才用 `isHidden()`。同类断言在改到相关脚本时一并替换 |
| `verify-wsl-workspace-windows.mjs` 拉取返回 `reason: "network"`，输出含 `unable to connect to 127.0.0.1` / `Connection refused` | WSL 内提供远程的 `git daemon`（`127.0.0.1:19418`，`--base-path=/tmp/sh-build/wsl-git`）已随先前会话退出；`git -C <仓库> fetch` 同样被拒 | 在 WSL 内重新启动 `git daemon --reuseaddr --export-all --enable=receive-pack --base-path=/tmp/sh-build/wsl-git --listen=127.0.0.1 --port=19418`，`fetch` 成功、`status -sb` 为 `[ahead 1]` 后重跑 |
| `page.waitForFunction(fn)` 立即返回，后续读到旧状态 | Playwright（1.65 源码）只按 `fn` 返回值的真假判断；返回 Promise 时 Promise 本身为真，不等待它的结果 | 异步条件用脚本里的 `until()` 轮询 `page.evaluate(...)`；`waitForFunction` 只放同步判断（如 `() => innerWidth === 660`）。仓库里还有同类写法（如 `verify-panel-layout-windows.mjs:178`、`verify-management-windows.mjs:47`），改到这些脚本时一并替换 |
| 在右栏文件页按 `getByRole("button", { name: "预览文件：x" })` 找文件行超时 | 文件页缺省为树形（`12-09-desktop-right-panel` 起），文件行是 `treeitem`，不是 `button`；只有逐级浏览时才是按钮 | 按 `#panel-content .panel-file-row[data-path="<相对路径>"]` 定位，两种视图都适用（`verify-attachments-windows.mjs` 已改为 `fileRow(path)`，2026-12-14） |
| `verify-attachments-windows.mjs` 等 `#write-files` 超时后日志停住，node 与 Electron 不退出 | 已修复（2026-12-14）。审批卡的文件清单已改为 `#write-details`；脚本原先没有替换关窗确认，失败后 `finally` 关窗时任务仍在运行，停在「仍然关闭 / 取消」 | 断言读 `#write-details`；`boot()` 里 `dialog.showMessageBox` 固定答 `{ response: 0 }` |
| `verify-attachments-windows.mjs` 没有测试目录，历次回归都未运行 | 第四个参数要一个目录，内含 `采购预算.xlsx`（工作表「年度预算」，首行「项目」「预算单价」，第 7 行 `Q-274`、`320`）与 `采购说明.docx`（正文含「交付时间为周五。」）；报价 PDF 和图片由脚本生成，目录里的预算表会被脚本删掉 | 每次运行前新建目录，用 Desktop 依赖里的 `exceljs` 与 `jszip` 生成这两个文件（2026-12-14 的 `attach-ws4`），不要重用跑过的目录 |
| 脚本向本机 `git-daemon.exe` 推送时卡住，`receive-pack` 与 `pack-objects` 进程都在等待，看门狗也不触发 | Git for Windows 经 `git://` 推送时边带通道死锁；同步的 `execFileSync` 挡住了事件循环 | 测试仓库设 `sendpack.sideband=false`；脚本里的每条 Git 命令设 `timeout`；只为测试远程这样设，产品不改。卡住时按根 node 进程 PID `taskkill /T /F`，`git-daemon.exe` 与其子进程随之结束 |
| `verify-model-catalog-restart-windows.mjs:124` 换 Key 后重新读取模型列表，档位为 `low` 而不是 `default` | 已修复（2026-12-14）。第 4 批起未选档位落到最左档（`model-library.mjs` 的 `selection`），脚本断言没有更新；2026-12-10 改动前的 `vu-candidate-1` 上同样失败（`uc0base-model-catalog-restart`） | 重新读取后断言最左档 `low`（模拟服务声明 `["low", "high"]`，不能关闭思考） |
| 在服务商编辑页点「读取模型列表」（`#settings-discover`）超时 | 该按钮在 `#model-editor` 里，服务商编辑页隐藏整个模型编辑器（`kind === "service"`） | 先点当前服务商模型区的「添加模型」（`#settings-add-model`）再读取；「添加服务商」表单里服务未保存时按钮停用，先保存 |
| `verify-settings-pages-windows.mjs` 断言设置栏目数（`[data-setting]`）不符 | 设置侧栏新增了栏目（2026-12-10 加「用量」后为 9 个，之后加「推送渠道」为 10 个，2026-12-14 加「联网」为 11 个，2026-12-15 加「记忆」为 12 个） | 增删栏目时同步改这两处计数断言，并把新栏目加进「页头标题与栏目同名」的清单 |
| 本机没有官方 Electron zip，`package:windows` 无法运行 | 打包脚本要校验官方 zip 的 SHA-256 | 验收时可按打包脚本的同一步骤组装（`npm ci --os=win32`、组装 `workbench` 与 `agent-runtime`、`@electron/asar` 打包），Electron 运行时复制自已验收候选包并核对 `version` 为 45.3.2；在 `verification.md` 写明来源与 ASAR 哈希。正式发版仍用 `package:windows` |
| `verify-model-presets-windows.mjs:53` 等待 `innerWidth === 1282 && innerHeight === 801` 超时；不带 `--force-device-scale-factor=1` 的脚本截图是 CSS 尺寸的 1.5 倍（如 1923×1203） | 私有桌面的显示缩放不是 100%（2026-12-10 为 150%）：801 CSS 像素换不成整数物理像素，`setContentSize(1282, 801)` 后窗口内高度落在 802 | 先看截图像素尺寸判断缩放；在改动前的候选包上跑同一脚本，同样失败就是环境问题，在验收记录中注明（2026-12-10 `b4-candidate-4` 上的 `vu1base-model-presets`）；只为截图核对的临时脚本启动时加 `--force-device-scale-factor=1`（同 `verify-workbench-visual-windows.mjs`）；要让脚本本身通过，先把私有桌面的显示缩放调回 100% |
| 脚本报 `TypeError: Promise.withResolvers is not a function` | Windows 上运行验收脚本的 Node 比 WSL 里的旧，没有 `Promise.withResolvers`（`verify-plan-mode-windows.mjs` 曾因此在第七步失败） | 脚本里用 `let release; const gate = { promise: new Promise((resolve) => (release = resolve)), resolve: () => release() }`；Linux 的 `node --test` 不受影响 |
| 失败后日志停在报错行，node 与 Electron 进程一直不退出 | `dialog.showMessageBox` 替身答错按钮序号：关窗确认的按钮是 `["仍然关闭", "取消"]`，答 `1` 等于取消，`app.close()` 一直等；超时后 kill 了 Electron，Playwright 的连接仍让 node 留在事件循环里 | 关窗确认答 `{ response: 0 }`；已经卡住时按命令行确认属于本次证据目录，按根 node PID `taskkill /T /F` |
| 发消息后立即断言模型调用或文件，读到空的 `fixture.observations.tools` | 只等「会话不忙」：点发送后请求还没开始，`sessions[].busy` 仍为假，等待立即返回 | 先等 `#timeline .task` 数量增加，再等最后一轮的 `data-status` 进入 `succeeded`/`failed`/`cancelled`，最后等会话不忙 |
| 重启（`app.close()` 后再 `boot()`）后操作报 `Target page, context or browser has been closed` | 定位器绑定在创建它的页面上，重启前取的 `page.locator(…)` 仍指向旧页面 | 重启后按新页面重新取定位器；只在重启前用的变量不要跨过 `boot()` |
| `verify-skills-plus-windows.mjs`「阶段 1：升级迁移」断言 `'个人技能' !== '工作区技能'` | 第四个参数应是技能体系升级前的候选包，传了更新的候选包（已是新存储格式），没有可迁移的旧技能 | 传 `D:\FlowerSidebar-QA\ap-candidate-2\Flower Desktop.exe`（`12-10-desktop-skills-plus` 的改动前基线） |
| `verify-skills-plus-windows.mjs`「阶段 4：「/」菜单」断言分组为 `["命令"]`，实际多一个「技能」 | 2026-12-13 起「/」先列命令，没有缓存（如刚离开技能页）且读取超过 150 ms 时，技能分组先显示占位行「正在读取技能…」 | 脚本的 `slash()` 等 `getByText("正在读取技能…")` 变为 `detached` 再核对候选（已改）；新脚本断言首屏时把占位行算进期望 |
| 想在同一工作区建第二个草稿，`chooseWorkspace()` 却返回当前草稿标识 | Main 的 `choose-workspace` 在当前草稿已是同一工作区时直接返回它（`main.mjs` `drafts.get(workbench.selected)?.workspace.id === workspace.id`） | 先让对话框返回另一个目录选一次，再选回原目录，得到同一 `workspaceId` 的新草稿（`verify-slash-instant-windows.mjs` 的 `chooseFolder`） |
| 批处理循环里某脚本 `-exit=1`，日志为 `EEXIST: file already exists, mkdir '<证据目录>'` | 前缀与早先的运行重复，脚本拒绝覆盖已有证据目录，没有执行任何步骤 | 运行前 `ls -d <前缀>*` 确认前缀未用过，换新前缀重跑；已有证据不会被覆盖，但运行器日志 `<前缀>.log` 会被替换 |
| 管理页开关点击后断言 `aria-checked` 时有时失败 | 即改即存的开关先在本地翻转，保存后整行或详情重绘，失败时再翻回 | 等可观察的结果：主操作停用或恢复、状态标签变化或「已保存，…」提示，不要只读开关自身的 `aria-checked` |
| `verify-windows.mjs:458` 等「directoryPicks === 1」超时；`verify-management-pages-windows.mjs` 等 `#extension-scope-note` 隐藏超时 | 装了 WSL 时没有工作区就点发送或选工作区，先弹工作区菜单而不是目录对话框，这两个脚本仍按直接弹对话框写（WSL 提速任务遗留）；2026-12-14 在改动前的 `web-candidate-4`、`browser-candidate-4` 上同样失败 | 判为既有漂移，在验收记录中注明基线结果；修脚本时改用 `testing/workspace-chip.mjs` 的 `clickSend`/`chooseFolder` |
| `verify-management-windows.mjs` 第二次进 Git 页签时等「未暂存：项目计划.md，修改」按钮超时 | 右栏会恢复上次看的差异视图，文件行不在列表里，脚本仍按回到列表写；2026-12-22 在 0.1.17 基线（`base-0117`）上同样失败 | 判为既有漂移，验收记录注明基线结果；修脚本时先点差异视图的返回再找文件行 |
| `verify-native-panels-windows.mjs` 等「Ctrl+C 中断后执行下一条命令」超时 | 只在整套脚本连续跑时偶发（2026-12-22 在 1b、2b 候选包上各一次），单独重跑通过 | 判为偶发，单独重跑确认；连续两次单独失败再当回归查 |
| `verify-windows.mjs` 未选工作区时发送，等「选择目录」被调用一次超时（第 458 行附近） | 2026-12-22 在 UI 调整 1a 候选包（`cand-1a-2`，用当时版本的脚本）上同样失败，与主题服务无关 | 判为既有漂移，验收记录注明基线结果；跑这个脚本要附带样例工作簿 `orders.xlsx`（含部门、金额两列即可） |
| 脚本在早期断言失败，后续步骤全部未执行 | 产品文案或默认值变化后脚本断言过期；也可能是改动前就存在的漂移 | 逐处修正后重跑直到退出码为 0；判断是否为既有漂移时，用 `git show HEAD:<脚本>` 的旧版本对改动前的候选包跑一次基线，同样失败即为既有漂移 |
