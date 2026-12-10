# 实施计划：自动化增强

## 步骤

1. 启动：Brief 确认后运行 `python3 ./.trellis/scripts/task.py start .trellis/tasks/12-10-desktop-automation-plus`，按 `trellis-route` 在当前会话内实现，不派子代理。
2. 调度（R1）：
   - 新增 `workbench/automation-schedule.mjs`：`intervals`、`parseCron`、`latestScheduleSlot`、`nextRuns`、`scheduleFields`。
   - `automation.mjs` 改从这里导入，并再导出 `latestScheduleSlot`。
   - 测试：改写 `testing/automation-schedule.test.mjs`。
     - 每天、每周：沿用原 `nextRun` 的用例，改测 Main 模块的 `nextRuns`，并补 `latestScheduleSlot`。
     - 间隔：每 45 分钟的零点对齐与跨日；每 12 小时。
     - Cron：
       - 列表、范围、步长、`a/n`、英文缩写、星期 7；
       - 日与星期的「任一满足」及以 `*` 开头视为不限定；
       - `*/30 9-18 * * 1-5` 的前后时刻；
       - `latest` 跨月；
       - 5 年内不会触发；
       - 最短间隔：`*/2`、`0,3 * * * *` 被拒；`0,58 9 * * *` 放行，`0,58 9,10 * * *` 被拒；
       - 错误文案逐条核对；
       - 夏令时：在 `TZ=America/New_York` 下 `30 2 * * *` 跳过切换日。
     - `whenText`、`dayLabel` 的原用例保留，从渲染层脚本读取。
3. 账本（R1、R3、R7）：
   - `automation.mjs`：
     - `planInput` 接入 `scheduleFields` 与 `notify`；
     - `newRun` 复制 `notify`；
     - 按计划保留 50 条；
     - `settled`、`running`、`notePush`、`preview`，视图带 `next`。
   - 测试：在 `testing/automation.test.mjs` 中新增用例。
     - 间隔计划用注入时钟按对齐时刻派发；Cron 计划在不匹配的时刻不派发。
     - 两个计划各写 60 条已结束记录，每个只剩 50 条，未结束的保留，另一个计划不受挤占。
     - `settled` 在 `finish`、启动失败、取消排队时各调用一次；`load` 补算的「已中断」「已错过」不调用；重复的 `finish` 不再调用。
     - `notePush` 写入且不改状态；`running` 的真假；`preview` 返回 3 个时刻，无效输入抛中文错误。
     - 旧格式每天计划读入后照常派发。
4. 推送（R6、R8）：
   - 新增 `workbench/automation-notify.mjs`。
   - 测试：新增 `testing/automation-notify.test.mjs`，用替身 `safeStorage` 与本机 HTTP 服务。
     - 保存与列表：
       - 磁盘上只有密文；
       - `hint` 打码；
       - 编辑时留空保留原值；
       - 企业微信不存 `secret`；
       - 加密不可用（含 `basic_text`）时拒绝；
       - 校验表逐条核对。
     - `channelType` 识别三个官方主机。
     - 企业微信：请求体结构；超长时截断到 4096 字节内并带说明；中文与表情不被截成乱码。
     - 飞书：卡片结构与颜色；签名由测试服务按算法独立校验；序列化后不超过 20000 字节。
     - 错误翻译：93000、45009、19021、19022、19024、11232、其他错误码、HTTP 500。
     - 超时：服务不回应，`timeout: 300` 时报「推送超时」。
     - 网络错误：端口无人监听。
     - 错误文案中不含 Key。
5. Main 与 preload（R2、R3、R6、R7）：
   - `main.mjs`：
     - 创建 `notify`，`settled → pushRun`；
     - 终态处理的自动归档判断，`archiveAutomation`；
     - 在 `touchSession` 与侧栏归档、取消归档时清除标记；
     - 抽出 `forgetSessions`，接入 `pruneAutomationSessions`；
     - 新增 5 个 IPC；`save-automation` 核对渠道。
     - `addAcceptedSession` 记录不变，只依赖已有的 `automation: true`。
   - `preload.cjs`：`automationPreview`、`notifyChannels`、`saveNotifyChannel`、`removeNotifyChannel`、`testNotifyChannel`。
   - 测试：新增 `testing/automation-plus-host.test.mjs`，经真实 Main、preload、worker 与 `mock-model.mjs`，并传入替身 `safeStorage`。
     - 成功的运行：
       - `state.sessions` 中为 `archived: true`；
       - 没有发出系统通知（harness 记录的 `Notification`）；
       - 本机推送服务收到含回复全文的企业微信消息；
       - `automationState().runs[0].push.ok === true`。
     - 选中该会话时运行成功，不归档。
     - 失败的运行（模拟模型报错）：
       - 不归档，有系统通知；
       - 「仅失败时」推送；
       - 「每次结束」在成功时推送，「仅失败时」在成功时不推送。
     - 删除渠道后运行：`push.ok === false`，`message` 为「推送渠道已删除。」。
     - 取消归档后再超出保留期，不删除。
     - 保留期清理：预先写入 `automation.json` 与 `workbench.json`，含 `autoArchived` 会话及其记录文件，但这些会话的 ID 不在账本里。启动后会话与记录文件被删除；没有标记的归档会话保留。
     - IPC：`notifyChannels` 的 `plans` 计数；`save-automation` 引用不存在的渠道被拒；`automationPreview` 的结果与错误。
6. 界面（R1、R2、R4、R5、R6、R7）：
   - `index.html`：
     - 频率分段增加两项；
     - 新增间隔、Cron、推送三行，`#automation-templates` 与模板视图容器；
     - 设置栏目「推送渠道」与 `#notify-settings`；
     - `icon-send`。
   - `ui/workbench-automation.js`：
     - 预览改走 IPC，删除本地 `nextRun`（`window.flowerSchedule` 只留 `whenText`、`dayLabel`）；
     - 推送行与渠道读取；
     - 模板库与 8 个模板；
     - 复制；
     - 计划行写法；
     - 执行记录的「打开会话」与推送失败。
   - 新增 `ui/notify-settings.js`、`ui/notify-settings.css`；`ui/management.js` 登记面板；`renderer.js` 创建页面并传入 `openSession`。
   - 测试：Windows 脚本覆盖界面。渲染层不新增 Node 单测：`workbench-automation.js` 依赖 DOM，现有单测只读取它的纯函数。
7. Linux 验证：
   - `npm test -w @flower-ai/flower-desktop`
   - 根目录 `npm run build && npm run typecheck`
   - `npx biome check apps/desktop`
   - `git diff --check`
8. Windows 候选包：
   - `npm run package:windows -w @flower-ai/flower-desktop -- /mnt/d/FlowerUpdate-QA-Uxelf2/electron/electron-v45.3.2-win32-x64.zip /mnt/d/FlowerUpdate-QA-Uxelf2/electron/SHASUMS256.txt /mnt/d/FlowerSidebar-QA/ap-candidate-1 --version 0.1.12`
   - 经私有桌面运行器运行下表脚本，证据前缀用未使用过的 `ap1-*`。
   - 改动前的基线包用 `gs-candidate-3`。
9. 收尾：
   - 写 `verification.md`；
   - Check-All（按 `trellis-route`）→ Update-Spec：
     - `workbench-contracts.md` 新增「自动化：间隔与 Cron、模板库、自动归档与推送」场景；
     - 修订「主区工具与统一技能扩展目录」中计划菜单「只有编辑与删除计划」的描述；
     - 修订「侧栏会话时间、归档与免打扰」中归档入口的描述；
   - Push：业务提交一个，任务记录提交一个。

## Windows 回归

| 范围 | 脚本 |
| --- | --- |
| 新功能 | 新增 `testing/verify-automation-plus-windows.mjs`，各阶段如下：<br>1. 模板库：没有计划时显示 2 组 8 个，「从模板新建」入口；选「测试巡检」后表单为间隔 2 小时、请求批准，取消后计划数不变。<br>2. 频率：间隔 45 分钟的预览；Cron `*/2 * * * *`、`0 0 31 2 *`、`1 2 3` 的错误文案；`*/30 9-18 * * 1-5` 的预览与保存后的计划行。<br>3. 推送渠道：添加企业微信（指向脚本在本机起的 HTTP 服务，回环地址可用 http）并发送测试，收到 markdown；添加带签名密钥的飞书，服务按算法校验签名；改错密钥后发送测试，显示「签名校验失败」；列表打码；`notify-channels.json` 不含明文地址；编辑时留空保留。<br>4. 推送与归档：计划选企业微信「每次结束」，立即执行（回环模型）成功后，会话不在侧栏、「已归档」计数加 1，「打开会话」能打开，服务收到含回复全文的消息；另一个计划选飞书「仅失败时」，回环模型返回错误，会话留在侧栏，服务收到红色卡片。<br>5. 复制计划得到「（副本）」并保存。<br>6. 删除在用的渠道，确认框写「1 个计划在用」；再运行后，「最近执行」显示「推送失败：推送渠道已删除。」。<br>7. 浅色、深色与 660 像素窄窗下的截图：Cron 表单、模板库、推送渠道页与表单 |
| 自动化既有流程 | `verify-workbench-automation-windows.mjs`：成功的定时运行现在会自动归档，改为点「打开会话」查看结果，并断言重启后 `state.sessions` 中为 `archived: true`，不再从右栏任务列表找 |
| 管理页与设置页 | `verify-management-pages-windows.mjs`（示例改为模板库；同时把 `:252` 返回 Promise 的 `waitForFunction` 改为轮询）、`verify-settings-pages-windows.mjs`（新增栏目；计划菜单多了「复制」）、`verify-local-skills-windows.mjs`（计划表单的技能选用） |
| 整体回归 | `verify-windows.mjs` |

既有失败先在 `gs-candidate-3` 上用同一脚本跑基线，复现即记为既有问题。

## 回退点

- 调度与推送是新模块；账本改动限于 `automation.mjs`；Main 改动集中在终态处理、归档与删除、IPC。
- 自动归档的判断只有一处（终态处理），去掉即恢复「每次运行都进侧栏」。
