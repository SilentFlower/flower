# 实施计划：Desktop 侧栏会话管理

> 设计见 `design.md`；需求与验收见 `prd.md`。按顺序实施，每步完成后跑对应的定向验证。路径相对 `apps/desktop/`。

## 1. 会话时间（design A）

- [x] 新 `workbench/session-times.mjs`：`requestSpan(snapshot)`、`reconcileTimes(owner, span)`，带 JSDoc。
- [x] `workbench/main.mjs`：
  - `indexedSession` 缓存条目增加 `span`（文件不存在时 `{}`）；
  - `addAcceptedSession` 写 `createdAt`/`activeAt`，会话修订的 `workbench.sessions.unshift`（`:2744`）改走 `addAcceptedSession`；
  - 新 `touchSession(id, accepted)`，在 `onEvent` 中对主会话的 `added` 与 `terminal` 调用；
  - 启动后台扫描改用 `indexedSession`，调用 `reconcileTimes`，有改动时保存一次；
  - `state().sessions` 下发 `createdAt`、`activeAt`、`archived`、`muted`。
- [x] 新 `testing/session-times.test.mjs`（design F 第一行）。
- 验证：`cd apps/desktop && node --test testing/session-times.test.mjs testing/session-title-flow.test.mjs testing/queue-side-chat.test.mjs`

## 2. 归档与免打扰的 Main 处理（design C.1–C.3、D）

- [x] `manage-sidebar`：`archive`（C.3 拒绝条件，含后台命令；当前会话被归档时改选）、`mute`；工作区类型落到现有「无效的侧栏操作或名称。」。
- [x] `state().interrupted` 过滤已归档；`backgroundRows` 的会话行、自动化行、后台命令行排除已归档会话。
- [x] `noticeTerminal`、`noticeSubagent` 在标记未读后对免打扰会话跳过 `remind`。
- [x] `testing/desktop-harness.mjs`：假窗口 `flashFrame` 记录到 `desktop.flashes`；`desktop.focus(false)` 让窗口失焦并启用假 `Notification`（`show()` 记录到 `desktop.notices`）；缺省行为不变。
- [x] 新 `testing/sidebar-sessions.test.mjs`（design F 第三行）。运行中用 `startMockModel` 的 `attachmentReply` 按提问挂起到放行（`queue-side-chat.test.mjs:20-36` 的 `replies` 写法）；中断用「运行中重启」构造，与该文件 `:218-236` 的中断用例相同；等待批准沿用 `edit-command-desktop.test.mjs` 的写入审批构造。
- 验证：`cd apps/desktop && node --test testing/sidebar-sessions.test.mjs testing/subagents.test.mjs testing/edit-command-desktop.test.mjs`

## 3. 渲染层分组与排序（design B）

- [x] `ui/agent.js`：新纯函数 `arrangeSessions(items, sort, now)` 导出到 `window.agentUI`；`sessionList` 平铺模式支持 `sections` 日期标题，行内静音图标与「已归档」标记（改为保存子元素引用）。
- [x] `renderer.js`：排序偏好 `flower.desktop.sidebar.sort`；`renderSessions` 改用 `arrangeSessions`；`#sessions-sort` 排序菜单（`menuitemradio`）；跨零点重绘 `scheduleDayChange`。
- [x] `index.html`：`#sessions-sort` 按钮；新图标 `icon-sort`、`icon-archive`、`icon-mute`。
- [x] 样式：`.session-section` 标题、`.sidebar-muted`、`.session-archived` 放 `style.css` 侧栏规则附近（`.managed-row` 一带，`:1971` 起）；带 `display` 的新元素补 `[hidden]` 规则。
- [x] 新 `testing/session-list.test.mjs`（design F 第二行）。
- 验证：`cd apps/desktop && node --test testing/session-list.test.mjs testing/navigator.test.mjs testing/composer.test.mjs`

## 4. 渲染层归档与免打扰（design C.4）

- [x] `renderer.js`：状态筛选「已归档」；`matchingSessions` 的归档规则；会话菜单「免打扰 / 取消免打扰」「归档 / 取消归档」；归档成功提示；移除工作区文案含已归档数；空列表提示。
- [x] `ui/README.md`：侧栏会话行的组件说明补充分组标题、静音与归档标记。
- 验证：`cd apps/desktop && npm test`

## 5. 全量验证

```bash
npm run build && npm run typecheck
cd apps/desktop && npm test
npx biome check apps/desktop
```

## 6. Windows 实机验收

- [x] 新 `testing/verify-sidebar-sessions-windows.mjs`，参照 `verify-regenerate-shortcuts-windows.mjs` 的启动、本机模型与收尾，通知与闪烁替身参照 `verify-ux-tier1-windows.mjs:95-120`、失焦参照其 `:264-291`。覆盖：
  - 关闭应用后改写 `workbench.json` 的时间，造出今天、昨天、5 天前、30 天前与置顶会话，重开后核对四个日期组与「置顶」组、组内顺序；切到「按创建时间」后顺序变化，重启后偏好保留；
  - 删去一个会话的时间并改写其记录文件的请求时间，重开后归入对应日期组；
  - 在旧会话发消息后它移到「今天」最前；
  - 归档：从列表消失、不在中断横幅与右栏后台任务中；搜索正文命中并标「已归档」；「已归档」筛选中取消归档；在已归档会话中发消息后回到列表；运行中归档被拒并提示；
  - 移除含已归档会话的工作区：确认框数量含已归档，移除后记录文件不存在；
  - 免打扰：失焦时完成无通知、无闪烁；等待批准仍有通知；取消免打扰后完成有通知。
- [x] 打包：`npm run package:windows -w @flower-ai/flower-desktop -- /mnt/d/FlowerUpdate-QA-Uxelf2/electron/electron-v45.3.2-win32-x64.zip /mnt/d/FlowerUpdate-QA-Uxelf2/electron/SHASUMS256.txt /mnt/d/FlowerSidebar-QA/candidate-N --version 0.1.11`（输出路径用 `/mnt/d` 形式）。
- [x] 经私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py` 运行新脚本与回归：`verify-sidebar-windows.mjs`（证据目录名要足够长）、`verify-ux-tier1-windows.mjs`（通知与 `.session-row` 首行）、`verify-ux-tier2-windows.mjs`（删除确认）、`verify-management-windows.mjs`（侧栏菜单置顶）、`verify-write-permission-windows.mjs` 与 `verify-regenerate-shortcuts-windows.mjs`（按行位置取会话）。默认改为按最近活动排序后，按位置取行的脚本若依赖创建顺序，改为按标题定位，并在 `verification.md` 记录。（结果：tier1 与 regenerate 按首行取会话仍通过；management 与 write-permission 有改动前即存在的失败，见 `verification.md`。）
- [x] 结果写入 `verification.md`：逐条对应验收标准。

## 回退点

- 第 1 步独立：只增加字段与下发，渲染层不使用时列表不变。
- 第 2 步的 `archive`/`mute` 分支与提醒判断可单独撤除；没有界面入口时无人调用。
- 第 3、4 步是渲染层：恢复 `renderSessions` 的 `pinnedFirst` 排序与原菜单即回到原列表。

## 开工前检查

- [x] 读 `.trellis/spec/flower-desktop/frontend/index.md` Pre-Development Checklist（harness 约定、`[hidden]` 规则、共用选择器、`softScroll`）。
- [x] 读 `.trellis/spec/flower-desktop/frontend/workbench-contracts.md`「正文索引、会话搜索与中断恢复」「删除会话先确认」。
- [x] 读 `.trellis/spec/flower-desktop/frontend/windows-verification.md`。
