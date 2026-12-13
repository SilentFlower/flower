# 验证记录：自动化增强

## 候选包

- `ap-candidate-2`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/ap-candidate-2 --version 0.1.12`。
  - ASAR SHA-256 `073d328d2fcbc895a5169a97933aa7a7b8e3940956183dd8337170b1e162d0da`，180,820,478 字节，比改动前的 `gs-candidate-3`（180,763,353 字节）多约 57 KB。
  - 版本号 0.1.12 仅用于本地验收。
- `ap-candidate-1`：重新打开计划表单时，上一个表单的预览文字留到新预览到达前（验收脚本的正则先匹配到了旧的「每 2 小时」预览）。改为打开表单时先清空预览后打成 `ap-candidate-2`。

## Linux

- `npm test -w @flower-ai/flower-desktop`：307 项，305 通过，2 项 Windows 专用跳过。
  - `testing/automation-schedule.test.mjs` 改写为测 Main 的调度模块，共 9 项：
    - 每天、每周、间隔的到期与下次时刻；
    - Cron 的列表、范围、步长、缩写、星期 7，日与星期的「任一满足」；
    - 最短间隔、5 年内不执行、各段错误文案；
    - 四种频率的字段规范化；
    - 纽约时区子进程中夏令时跳过的钟点。
  - `testing/automation.test.mjs` 新增 3 项：
    - 间隔与 Cron 按对齐时刻派发，视图带下次执行时刻，预览与保存同一套校验；
    - 按计划各保留 50 条，旧格式计划照常派发；
    - 运行结束、启动失败、取消排队各回调一次，启动补记不回调；`notePush`、`running`。
  - 新增 `testing/automation-notify.test.mjs` 6 项，用本机 HTTP 服务模拟两个平台，飞书签名由服务端独立计算比对：
    - 保存与列表：密文落盘、打码、留空沿用、企业微信不存密钥；
    - 校验表与凭据保护不可用；
    - 两个平台的消息格式与按码点截断；
    - 错误码、HTTP 状态、无法识别的响应、超时与连不上，都不含 Key；
    - 加密不可用时读不出。
  - 新增 `testing/automation-plus-host.test.mjs` 1 项，经真实 Main、preload、worker 与回环模型：
    - 成功的运行自动归档、不提醒，企业微信收到回复全文；
    - 「仅失败时」成功不推、失败推红色卡片，失败的留在侧栏并提醒；
    - 正打开的不归档；
    - 删除渠道后推送失败记在执行记录上；
    - 重启后清理被挤出执行记录的自动归档会话及记录文件，取消归档过的保留。
  - `testing/automation.test.mjs` 既有的「真实宿主与 pi 执行」改为：先断言已归档、右栏不列，取消归档后再核对右栏任务行。
- 根目录 `npm run build && npm run typecheck`：通过。
- `npx biome check apps/desktop`：通过。
- `git diff --check`：通过。

## Windows（私有桌面，`ap-candidate-2`）

新验收脚本 `verify-automation-plus-windows.mjs`：通过（`D:\FlowerSidebar-QA\ap5-automation-plus`，结论在 `自动化增强验收.json`）。企业微信、飞书由脚本在本机起的 HTTP 服务模拟，飞书签名由服务端独立计算比对。

| 验收标准 | 结论 | 证据 |
| --- | --- | --- |
| 模板库 | 没有计划时列表区显示「日常工作」「开发」2 组 8 个模板；「从模板新建」进入模板库；选「测试巡检」预填间隔 2 小时、请求批准，取消后计划数为 0 | `01-没有计划时的模板库.png` |
| 间隔与 Cron | 间隔 45 分钟预览的三个时刻相邻差 45 分钟，且从零点对齐；`*/2 * * * *`、`0 0 31 2 *`、`1 2 3`、`0 24 * * *` 的预览写明原因（错误色），保存同样被拒；`*/30 9-18 * * 1-5` 预览「明天 09:00、09:30、10:00」，计划行写「Cron */30 9-18 * * 1-5 · 下次 …」 | `02-Cron错误说明.png`、`03-Cron预览.png` |
| 推送渠道 | 粘贴官方地址自动选中类型；企业微信、飞书（带签名）发送测试成功；列表只显示「127.0.0.1 · ••••1234」；编辑时地址为空、占位写「留空保留 …」，改错密钥后发送测试提示「签名校验失败，请检查签名密钥。」；`notify-channels.json` 不含地址与密钥原文（DPAPI 密文） | `04-添加企业微信渠道.png`、`05-推送渠道列表-浅色.png`、`06-签名错误.png` |
| 推送与自动归档 | 「每次结束」的计划成功后会话归档：侧栏没有该行，「已归档（1）」；企业微信收到 markdown，含工作区与回复全文；「打开会话」打开并显示回复。「仅失败时」的计划在模型返回 401 时失败，会话留在侧栏，飞书收到红色卡片且签名通过 | `07-计划推送行.png`、`08-打开自动归档的会话.png` |
| 复制计划 | 「⋯ › 复制」打开新建表单，名称「每日巡检（副本）」，推送设置相同；保存后多一个启用的计划 | 阶段 5 |
| 删除在用渠道 | 确认框「删除「运维群」？」「2 个计划在用，删除后这些计划的推送会失败。」；之后的运行在「最近执行」显示「推送失败：推送渠道已删除。」，计划行写「推送到 已删除的渠道」 | `09-删除在用渠道.png`、`10-推送失败.png` |
| 深色与窄窗 | 660 像素深色下模板库、Cron 表单（含推送行）、推送渠道页与表单都没有横向溢出 | `11`～`14` |

### 回归（`ap3-*`，补跑 `ap5-*`、`ap8-*`）

| 脚本 | 结果 | 说明 |
| --- | --- | --- |
| `verify-automation-plus-windows.mjs` | 通过（`ap5-automation-plus`） | 见上表；`ap2` 也通过，之后把下拉改为经主题下拉选择，截图显示实际选中的值 |
| `verify-workbench-automation-windows.mjs` | 通过（`ap3`） | 成功的定时运行改为等它归档，从「最近执行」点「打开会话」查看；重启后断言仍归档、不在右栏任务 |
| `verify-management-pages-windows.mjs` | 修改后通过（`ap5`） | 首轮 `:391` 在右栏任务里等技能计划的结果超时：成功运行已自动归档，右栏不列。改为等归档后从「最近执行」打开会话。示例网格有两组，取第一组核对列数；`:252` 返回 Promise 的 `waitForFunction` 改为轮询 |
| `verify-settings-pages-windows.mjs` | 通过（`ap3`） | 设置栏目由 9 个改为 10 个，标题核对与 660 宽检查加入「推送渠道」 |
| `verify-local-skills-windows.mjs` | 通过（`ap3`） | 计划表单的技能选用不变 |
| `verify-workbench-visual-windows.mjs` | 修改后通过（`ap8` 连跑两次） | 见下文 |
| `verify-windows.mjs` | 通过（`ap3`） | |

`verify-workbench-visual-windows.mjs`：

- `ap3`、`ap6`（连跑两次）在 `:50` 失败，`ap5` 通过。
- `:50` 是按 Esc 放弃表单、点确认框「放弃」后立即 `assert(isVisible())` 计划列表的「新建计划」。确认后返回列表是异步的，立即断言会偶发失败。
- 这就是 `12-10-desktop-usage-cost`、`12-10-desktop-git-sync` 记录的 `:47` 偶发时序：本次在它之前加了 3 行，行号变为 `:50`。
- 两次按同样步骤的调试都确认窄窗表单没有溢出（`scrollWidth` 与 `clientWidth` 都是 400）。
- 改为 `await by("automation-new").waitFor()` 后，`ap8` 连跑两次都通过。

## 未覆盖

- 真实企业微信、飞书服务器：消息格式、签名算法与错误码按公开文档实现，只用本机模拟服务验证（Brief 交付风险）。
- `verify-ux-tier3-windows.mjs:379` 不在本任务回归范围（PRD Out of Scope）。
