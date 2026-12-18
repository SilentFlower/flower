# 实施计划：Agent 操作右栏浏览器

## 步骤

0. 探针（Windows，Electron 45.3.2，独立脚本放 `D:\FlowerSidebar-QA\browser-probe`）：隐藏 `WebContentsView` 下 `debugger.attach`、`Accessibility.getFullAXTree`、`Input.dispatchMouseEvent`、`Input.insertText`、`Page.captureScreenshot` 是否可用；`devTools: false` 是否影响 `debugger`；`persist:` 分区跨重启保留 Cookie。结论写入 `verification.md`，不成立时按 design 8 的替代方案调整后再继续。
1. 网页与分区（`native-panels.mjs`）
   - 持久分区 `persist:flower-browser`，保护照旧；`pages` 按会话保存，上限 4，按 `lastUsed` 回收（不回收进行中的 Agent 操作）。
   - 切换会话只切显示；会话删除、窗口关闭时关闭网页；隐藏网页保持尺寸并关闭后台节流。
   - 新窗口在同一网页打开；`clearBrowserData()`；状态事件带 `session` 与 `agent`。
   - Main：`selectWorkspaceSession` 不再关闭浏览器（终端照旧）；会话删除时关闭对应网页；`clear-browser-data` IPC 与 preload。
   - 单测 `native-panels.test.mjs`：按会话保留与切换显示、上限回收、新窗口同页打开、清除数据、代理同步。
2. Agent 操作（新 `browser-agent.mjs`）
   - CDP 连接、每页队列、稳定等待、快照与编号、九个动作、截图压缩。
   - 单测 `browser-agent.test.mjs`：以假的 `debugger`（记录命令、返回固定无障碍树）验证快照格式与截断、编号失效、点击坐标、输入序列、按键白名单、`select` 校验、等待超时与取消。
3. 权限
   - `permissions.mjs`：`browser` 类别与缺省；`permission-rules.mjs`：`{ host }` 规则；`approvalActions`。
   - 渲染层审批卡文案与按钮、权限规则页「网页操作」、拒绝规则可选「网页操作」。
   - 单测：`permissions.test.mjs`、`permission-rules.test.mjs` 各档位与规则。
4. 工具接入
   - worker：`browser` 工具（主会话，子代理与侧边追问不提供；图片能力决定 `screenshot`）；`webPrompt` 补浏览器说明；`describeToolCall` / `tool-display.mjs` 的步骤文字（密码隐藏、输入截 60 字）。
   - Main：host call `browser` → 审批（`navigate` 走 `authorizeWeb`，操作走 `browser` 类别）→ `browserAgent.run`；`agent-reveal` 与忙碌状态推送。
   - 渲染层：右栏按会话显示网页、「Agent 正在操作这个网页」、首次自动切到浏览器页签。
   - 设置 › 联网「内置浏览器」与「清除浏览数据」。
   - 集成测试 `browser-agent-desktop.test.mjs`（真实 Main、Host、worker，本机 HTTP 夹具与模拟模型）：打开网站按网站审批、点击与输入在「自动编辑」放行、只读拒绝、快照与点击结果、后台会话操作、侧边追问与子代理没有 `browser`。
5. 规格：`workbench-contracts.md` 新增「内置浏览器与 Agent 操作」场景（6 节），更新「工具权限与 MCP」（`browser` 类别）、「网络代理」（持久分区）、设置「联网」；`windows-verification.md` 记新验收；`index.md` 索引。
6. 验证
   - `npm run test -w @flower-ai/flower-desktop`、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop packages`。
   - 打包候选包（`package:windows … --version 0.1.14`）。
   - 新验收 `testing/verify-browser-agent-windows.mjs`：本机夹具（登录页写 Cookie、表单、按钮、下拉框、`target=_blank` 链接）、模拟模型驱动 `browser`；核对打开审批与「始终」、自动编辑下点击输入放行、只读拒绝、首次自动切到浏览器页签与「Agent 正在操作」、后台会话操作、第 5 个会话回收最久的网页、截图图片交给模型、重启后仍登录、清除后需要重新登录、手动代理生效。
   - 回归：`verify-native-panels`、`verify-right-panel`、`verify-management-pages`、`verify-web-access`、`verify-write-permission`、`verify-mcp-permissions`、`verify-settings-pages`、`verify-plan-mode`、`verify-subagents`。
7. Check-All → Update-Spec → Push；发版另行确认。

## 回退点

- 第 1 步改变右栏浏览器的生命周期与分区，单独可撤回：撤回后回到每窗口一个、内存分区。
- 第 2、4 步的 `browser` 工具与 `browser-agent.mjs` 为新增，撤回工具注册即停用。
- 第 3 步新增权限类别：撤回时旧规则文件中的 `browser` 规则被忽略。

## 高风险文件

- `workbench/native-panels.mjs`（网页生命周期与隔离）、`workbench/permissions.mjs`（所有审批）、`workbench/worker.mjs`（工具组装）、`workbench/main.mjs`（会话切换与 host call）。
