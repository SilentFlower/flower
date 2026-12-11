# Desktop 侧栏会话管理验收

## 候选包

- `candidate-1`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/candidate-1 --version 0.1.11`，ASAR SHA-256 `a71d2657e5e4da9052f94e20db98a53fc9e2fd57977bd3d689938842a444cac1`。版本号 0.1.11 仅用于本地验收，避免启动时从公开频道下载更新。
- 运行方式：经私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py`，Playwright 取自 `D:\FlowerDesktop-UX-tier1\automation`，脚本副本在 `D:\FlowerSidebar-QA\testing`。

## 验收标准逐条对应

| 验收标准 | Linux 证据 | Windows 证据（`candidate-1`，`accept-4-sessions`） |
| --- | --- | --- |
| 今天、昨天、5 天前、30 天前分入四组，组内按最近活动；置顶在「置顶」组；切到创建时间后顺序变化，重启后偏好保留（R1、R3、R5） | `session-list.test.mjs`：四组划分与组内顺序、置顶成组、按创建时间时分组与顺序随之变化、无时间排最后、未来时刻归今天、零点前后分属两天（另在 `TZ=America/New_York` 下通过） | 改写 `workbench.json` 与记录文件的时间后重开，列表依次为「置顶 / 今天 / 昨天 / 近 7 天 / 更早」及对应会话（截图 `日期分组.png`）；切到「按创建时间」后创建于 40 天前的「今天会话」移到「更早」末尾，按钮提示「排序：创建时间」；重启后提示与顺序保留 |
| 工作区视图组内按所选排序、置顶在前，没有日期标题（R2） | — | 切到工作区视图后无 `.session-section`，组内顺序与平铺视图一致 |
| 在旧会话中发消息后移到「今天」最前（R3） | `sidebar-sessions.test.mjs`：在较早会话发消息后其 `activeAt` 晚于另一会话，`createdAt` 不变 | 「三十天前会话」发消息完成后位于「今天」组第一行 |
| 升级前的会话按历史请求时间归入正确分组（R4） | `session-times.test.mjs`：回填缺失、保留已有创建时间、修订会话不倒退；`sidebar-sessions.test.mjs`：删去时间并改写请求时间后重启，回填为请求时间并写回 `workbench.json` | 「旧版会话」删去时间字段、请求时间改为 3 天前，重开后归入「近 7 天」，`createdAt` 等于最早请求时间 |
| 归档：从列表、中断提示与右栏后台任务中消失；搜索正文命中并标「已归档」；「已归档」筛选中取消归档；在已归档会话中发消息后回到列表；运行中不可归档；归档当前会话后改选（R6–R8、R11） | `sidebar-sessions.test.mjs`：运行中拒绝、工作区类型无效；运行中重启造出中断后归档，`interrupted` 与 `backgroundTasks()` 不再含它、`searchSessions` 仍命中、选中改为同工作区未归档会话、`workbench.json` 持久化；取消归档后中断提示恢复；再次归档后发消息，`archived` 消失 | 运行中归档提示「请先结束此会话正在运行或排队的任务。」；运行中关闭后重开，中断横幅列出该会话，归档后横幅隐藏、`backgroundTasks()` 不含它，提示「已归档「五天前会话」，可在搜索的筛选条件中查看。」；搜索「长任务」命中正文片段，行上标「已归档」（截图 `搜索已归档.png`）；搜索条件「已归档」只列出它（截图 `已归档筛选.png`），菜单「取消归档」后回到列表且横幅恢复；再次归档后从搜索结果打开并发消息，回到「今天」最前 |
| 移除含已归档会话的工作区：确认框数量包含已归档，移除后一并删除（R9） | `sidebar-sessions.test.mjs`：成员数传 1 被拒（「会话数已变化」），传 2 成功，两个记录文件都不存在 | 确认框写「及其 6 条会话（含 1 条已归档）」，确认后会话清空、6 个记录文件删除 |
| 免打扰：完成无系统通知与任务栏闪烁、侧栏仍标未读；等待批准仍提醒；取消后恢复（R12–R13） | `sidebar-sessions.test.mjs`（harness 失焦替身）：完成时 `notices`、`flashes` 为空且 `indicator` 为 `done`；等待批准产生 1 条「需要你批准」通知与一次闪烁；取消后完成通知「任务已完成」 | 模拟后台（替换 `BrowserWindow.prototype.isFocused`）：行内显示静音图标（截图 `免打扰.png`），完成后通知与闪烁计数不变、状态点为未读；写入审批时新增「需要你批准」通知并闪烁；取消免打扰后完成通知「任务已完成」 |
| Desktop 全仓测试、类型检查与 Biome 通过；Windows 实机验证（含侧栏回归） | 根 `npm run build && npm run typecheck` 通过；`npx biome check apps/desktop` 无问题；Desktop `npm test` 250 项（248 通过、2 项 Windows 专用跳过） | 见下节 |

## Windows 回归（`candidate-1`）

| 脚本 | 结果 |
| --- | --- |
| `verify-sidebar-sessions-windows.mjs`（新） | 通过（`accept-4`）。前三次运行停在脚本自身：新建会话的草稿没有历史（`accept-1`）、被中断会话的较早一轮保持「已中断」而脚本要求全部成功（`accept-2`）、移除工作区后记录文件清理晚于界面更新（`accept-3`，事后核对文件已删除）。均改脚本，产品代码未改 |
| `verify-sidebar-windows.mjs`（含 `Control+k`、工作区分组与定位） | 通过（`regress-1`） |
| `verify-ux-tier1-windows.mjs`（系统通知与闪烁、`.session-row` 首行） | 通过 |
| `verify-ux-tier2-windows.mjs`（删除会话确认） | 通过 |
| `verify-regenerate-shortcuts-windows.mjs`（按首行取会话） | 通过 |
| `verify-management-windows.mjs` | 未通过，既有问题：选定 WSL 工作区后 `keepDraft` 等不到可用的发送按钮（`:48`，调用处 `:123`）。改动前的候选包 `FlowerRegenerate-QA/candidate-2` 用同一脚本基线同样失败（`baseline-1`）。失败点之前的侧栏工作区重命名与置顶菜单（`:120-121`）已执行通过 |
| `verify-write-permission-windows.mjs` | 未通过，既有漂移：`:141` 断言权限档为 3 个，实际已是四档（下一行即列出四档名称）；临时改为 4 后又停在 `:272` 读取 `#write-workspace`，该元素在 `2801514b`（四档工具权限）中已删除。改动前的 `candidate-2` 同样在 `:141` 失败（`baseline-1`）。修复该脚本不在本任务范围，临时改动已撤回。注意：脚本 `:234-235` 按 `.session-row` 的首末位置取会话，默认改按最近活动排序后，修复脚本时须改为按标题定位 |

## 已知限制与观察

- macOS 未实机验证；改动不涉及平台分支。
- 免打扰的后台状态在私有桌面中以替换 `isFocused` 模拟，系统通知以替换 `Notification.prototype.show` 记录，没有弹出真实通知。
- 升级后首次启动时，旧会话的时间由后台扫描补齐，补齐前暂排在「更早」末尾。
