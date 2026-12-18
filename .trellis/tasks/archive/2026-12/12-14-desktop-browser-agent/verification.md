# 验收记录：Agent 操作右栏浏览器

## 第 0 步探针（Windows，Electron 45.3.2，`D:\FlowerSidebar-QA\browser-probe\probe.mjs`）

用 `web-candidate-4` 与临时资料目录，在 Main 中新建 `WebContentsView`（`persist:flower-probe` 分区、`devTools: false`、`backgroundThrottling: false`，尺寸 1280×800），分「从未显示」与「显示后隐藏」两轮：

| 项 | 结果 |
| --- | --- |
| `debugger.attach("1.3")` 与 `devTools: false` 并存 | 可用 |
| 隐藏时 `Accessibility.getFullAXTree` | 30 个节点，标题、按钮、链接、文本框（以 `<label>` 文字为名）、下拉框都在，带 `backendDOMNodeId` |
| `DOM.focus` + `Input.insertText` | 输入成功 |
| `DOM.getContentQuads` + `Input.dispatchMouseEvent` 单击 | 触发页面 `onclick`（标题变为「已点击 花花」） |
| `Input.dispatchKeyEvent` 回车 | 可用 |
| `DOM.resolveNode` + `Runtime.callFunctionOn` 设下拉框 | 值变为 `sh` |
| `mouseWheel` 滚动 | 生效，但为平滑滚动：200 毫秒时 `scrollY` 仍为 0，800 毫秒时为 640 |
| `Page.captureScreenshot` | 有画面；按 Windows 150% 缩放为 1920 像素宽，`clip` 取 CSS 视口、`scale: 1` 后为 CSS 像素尺寸 |
| 隐藏时 `document.visibilityState` | `visible`，视口 1280×800 |
| `persist:` 分区跨重启 | 第一轮写入的 Cookie 在第二轮启动时仍在 |
| `setWindowOpenHandler` | 拿到 `target=_blank` 的地址，可改为同页打开 |
| 密码框 | 无障碍树里没有 `protected` 属性，需用 `DOM.describeNode` 的 `type="password"` 判断 |

结论：design 2 的「隐藏网页保持尺寸、关闭节流」成立，不需要替代方案。实现调整：滚动后等页面稳定再返回；截图用 `clip` 按 CSS 视口截取；密码框按元素属性判断。

## 实现中的调整（已同步 design.md）

- CDP 连接改为第一次发命令时才建立，且 `navigate` 先加载再连接：`browser-candidate-1` 的 Windows 验收在第一个动作就挂住，原因是网页还没加载过地址时网页进程尚未建立，`debugger.attach` 后的 `DOM.enable` 一直等待（探针是先加载再连接，没暴露）。除 `navigate` 外的动作要求先打开过网页；每条 CDP 命令最多等 15 秒（「网页没有响应，请稍后重试。」）。
- 上限回收跳过正在显示的网页（单测发现按 `lastUsed` 会关掉用户正看着的网页）。
- Main 把 `session`、`WebContentsView` 经 `electron` 选项交给原生面板，不再运行时 `import("electron")`：测试替身只在加载 `main.mjs` 期间挂着替换钩子。
- 点击不做遮挡检测：动作后返回的新快照已能反映结果。
- 密码框用 `DOM.describeNode` 的 `type="password"` 判断（无障碍树没有 `protected`）。
- 浏览器的工具说明与系统提示压到最短；`context-continuity.test.mjs` 的小窗口夹具由 6656 调到 7168（固定的工具与提示多了约 300 token），自动压缩仍照常触发。

## 本地

- 新增：`browser-agent.test.mjs` 4 项、`browser-agent-desktop.test.mjs` 1 项（真实 Main、Host、worker；harness 增加假 `WebContentsView` 与持久分区）、`native-panels.test.mjs` 1 项；`permissions.test.mjs`、`permission-rules.test.mjs` 补 `browser` 类别。
- 调整：`native-panels.test.mjs` 原有一项改为新窗口同页打开、关窗不清空分区；`context-continuity.test.mjs` 窗口 7168。
- 补充：清除浏览数据后给各会话推送空状态（界面不再显示旧地址）；集成测试补子代理没有 `browser`、不支持图片的模型（`deepseek-v4-pro`）请求截图时参数校验不通过；单测补切回原会话显示原网页。worker 中「当前模型不支持图片」的检查走不到（pi 先按枚举校验参数），已删除。
- 补充：CDP 启用失败时断开，下次重新连接（单测「连接时启用失败就断开，下次重新连接并启用」）。
- 最终：Desktop 全量 398 项，396 通过、2 跳过、0 失败；`npm run build`、`npm run typecheck` 退出码 0；Biome 无问题；`git diff --check` 通过。其中一轮全量里联网任务的代搜集成测试（`web-access-desktop.test.mjs` 第 4 项）失败一次，单独连跑 3 次与再跑全量都通过，判断为并发负载下的偶发。

## Windows

### 新验收 `verify-browser-agent-windows.mjs`

- `browser-candidate-1`（ASAR SHA-256 `cbc848f9557e5a465842b564c2763e9038b2b268a774dfd39db2cee7d103cd9e`）：第 1 项超时，原因见上「CDP 连接」。
- `browser-candidate-2`：8 项全部通过（`browser2-agent`）。
- `browser-candidate-3`（最终候选包，含清除后推送空状态；ASAR SHA-256 `1991c49f6bada2200c1be3b97964c4683bc316726cc537e596aa3bb1171033ef`，186,591,773 字节）：8 项全部通过（`browser3-agent`）；验收脚本第 6 项补「切回原会话时右栏显示原会话的地址、只有原会话的网页可见」后重跑仍全部通过（`browser4-agent`）；`verify-native-panels` 通过（`brr3-panels`）。
- `browser-candidate-4`（最终候选包，含 CDP 启用失败即断开重连；ASAR SHA-256 `43b46b1ec76636de8ae7102e12276c29ceaa3887b45396d5b5a38ee122e9c4bd`，186,591,951 字节）：8 项全部通过（`browser5-agent`）。候选包 3 之后只改了 `browser-agent.mjs` 的失败路径，其余回归沿用候选包 2、3 的结果。

| 项 | 结果 |
| --- | --- |
| 打开网站 | 「允许读取网页？」按网站审批；第一次操作时右栏切到「浏览器」，打开慢页期间显示「Agent 正在操作这个网页」，结束后消失，地址栏显示 Agent 打开的网址 |
| 自动编辑 | 输入用户名、密码与点击「登录」不询问；密码框步骤显示「输入密码（已隐藏）」，步骤记录里没有密码原文；登录 Cookie 写入 `persist:flower-browser` |
| 询问档 | 下拉选择弹「允许在网页上操作？」，操作为「在「城市」中选择「上海」」，主按钮「始终允许操作这个网站」；规则页显示「网页操作 · 网站」；`target=_blank` 链接在同一网页打开 |
| 只读档 | 后退与查看照常，点击被拒 |
| 截图 | JPEG 交给模型（`/9j/` 开头） |
| 后台会话 | 提交后切到新会话，原会话的操作照常完成；新会话打开同一网站已登录；再开三个会话后网页数为 4 |
| 重启与清除 | 重启后仍是登录状态；设置 › 联网「清除浏览数据」确认后 Cookie 清空、网站显示未登录 |
| 代理 | 手动代理下打开 `page.flower.test` 成功，代理记录到该请求 |

截图：`自动切到浏览器.png`、`权限规则网页操作.png`、`清除浏览数据.png`、`Agent 截图.jpg`。

### 回归（`browser-candidate-2`，`brr1-*` / `brr2-*`）

- 通过：`verify-right-panel`、`verify-web-access`（9 项）、`verify-write-permission`、`verify-mcp-permissions`、`verify-settings-pages`、`verify-plan-mode`、`verify-subagents`。
- `verify-native-panels`：首轮失败于旧断言（找网页按「地址以本机站点开头」取第一个、断言新会话请求不带 Cookie），这两点正是本任务改变的行为；脚本改为只看正在显示的网页，并断言首页网页隐藏未关闭、Cookie 共用，重跑通过（`brr2-panels`）。
- `verify-management-pages`：失败于「没有工作区时按 Enter 选工作区」后提示不隐藏。用不含本任务改动的 `web-candidate-4` 跑同一脚本同样失败（`brr2-management-baseline`）：装了 WSL 时这个入口先弹工作区菜单，脚本仍按直接弹对话框写，是 WSL 提速任务遗留的脚本问题，不属于本任务。
