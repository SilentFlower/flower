# 自动化调度、模板库与推送（契约与签名）

## Scenario: 自动化：间隔与 Cron、模板库、自动归档与推送

### 1. Scope / Trigger

- 触发：改动 `automation-schedule.mjs`、`automation.mjs` 的 `planInput`/`save`/`settled`/`preview`/`running`/`notePush`/`executor`/`removePartner`、`automation-notify.mjs`；Main 的 `requireExecutor`、`launchAutomation` 的伙伴字段、`automation-skills` 的执行者参数；Main 的终态处理（`archiveAutomation`、`noticeTerminal` 分支）、`pushRun`、`forgetSessions`、`schedulePrune`/`pruneAutomationSessions`、`touchSession` 与 `manage-sidebar` 的归档分支；IPC `automation-preview`、`notify-channels`、`save-notify-channel`、`remove-notify-channel`、`test-notify-channel`；渲染层 `ui/workbench-automation.js`（含「执行」下拉、计划行执行者、`openPlan`）、`ui/notify-settings.js`。
- 持久化：`automation.json` 的计划字段与执行记录、`workbench.json` 会话的 `autoArchived`、新文件 `notify-channels.json`（`safeStorage` 密文）；出站请求经 Main 网络栈。

### 2. Signatures

```js
// automation-schedule.mjs（Main 与表单预览共用，渲染层不再自己算下次时刻）
intervals                                  // [5,10,15,20,30,45,60,120,180,240,360,480,720] 分钟，都能整除一天
parseCron(text)                            // → { minutes, hours, days, months, weekdays: Set<number>, anyDay, anyWeekday }
latestScheduleSlot(plan, now)              // → { at, valid }；Cron 5 年内没有到期为 { at: 0, valid: false }；automation.mjs 再导出
nextRuns(plan, now, count = 1)             // → number[]，严格晚于 now
scheduleFields(input, now)                 // → 只含所选频率字段的对象，无效时抛中文错误
// 计划时间字段
{ frequency: "daily", time, weekday: 0 } | { frequency: "weekly", time, weekday }
{ frequency: "interval", every }           | { frequency: "cron", cron }   // cron 去首尾空白、连续空白压成一个，≤ 100 字
// automation.mjs
createAutomation({ …, settled?(run) })     // 运行首次从未结束变为结束并写盘后调用，参数为副本；load 补记的「已中断」「已错过」不调用
automation.preview(input)                  // → 接下来 3 个时刻
automation.running(id)                     // 同步：id 是否为未结束的运行（运行 ID 即会话 ID）
automation.notePush(id, { ok, message?, at })
automation.view().plans[].next             // 启用时为下一次时刻（5 年内没有时为 null），暂停为 null
// 由伙伴执行（2026-12-17）
createAutomation({ …, executor?(partner) })  // 执行者不可用时抛中文原因；savePlan（有 partner）、runNow 与 enable(true)（计划有 partner）调用
plan.partner? / run.partner?               // 伙伴 UUID；没有时不带这个键（Flower 执行，与之前逐字相同）；newRun 复制
automation.removePartner(partner) → number // 把它执行且启用的计划改为暂停（cursor 同 enable），保留 partner，返回个数
// Main
requireExecutor(id)                        // partners.get 为空时抛「执行这项自动化的伙伴已删除，请重新选择。」，伙伴目录读不出时抛「伙伴资料暂时无法读取，不能由伙伴执行；重启 Flower 后再试。」
plan.notify / run.notify = { channel, when: "always" | "failure" }   // 运行复制开始时的设置
run.push = { ok, message?, at }
// automation-notify.mjs
createNotifyChannels({ path, safeStorage, fetch, clock?, timeout? = 10000 })
  .list()            // → [{ id, name, type: "wecom"|"feishu"|"dingtalk", hint }]，不含地址与密钥
  .save(id?, { name, type, url?, secret? })  // → id；编辑时 url、secret 为空表示沿用
  .remove(id) / .test(id?, input?) / .send(id, { title, status, workspace, at, text })
channelType(url) / noticeBody(type, notice, { secret, now })
// preload
automationPreview(input) · notifyChannels() → [{ …list(), plans }] · saveNotifyChannel(id, input) · removeNotifyChannel(id) · testNotifyChannel(id, input)
automationSkills(workspace, partner?)      // 带执行者时 skills.available(workspace, partners.get(partner)?.id)；伙伴已删除时只列本机技能
// 渲染层
window.flowerSchedule = { whenText, dayLabel, timingText }   // timingText(plan)：「每天 09:00」「每周五 09:00」「每 30 分钟」「Cron …」，伙伴页共用
automationSettings.openPlan({ plan?: id, partner?: { id, writeMode } }, trigger)  // management.show("automation") 后编辑已有计划或新建由它执行的计划
```

### 3. Contracts

- 调度：
  - 每天、每周沿用原规则：恰好等于 now 的钟点已到期，下一次顺延一个周期。
  - 间隔从本机零点起对齐，第 k 个时刻为 `new Date(y, m, d, 0, k * every)`，最后一个之后接次日零点。
  - Cron 五段按本机时间：`*`、`n`、`a-b`、`a,b`、`*/n`、`a-b/n`、`a/n`（等同 `a-最大值/n`），月份与星期支持英文缩写，星期 7 为周日。日与星期两段都有限定时任一满足；以 `*` 开头的段视为不限定，此时两段都要满足。
  - 本机不存在的钟点（夏令时跳过的一小时）不触发；向前、向后各查 5 × 366 天。
  - 最短间隔：分钟集合相邻差 ≥ 5；小时集合有相邻两个钟点（含 23 与 0）时，`首项 + 60 − 末项` ≥ 5。
  - 到期、错过、「上一次还没结束」与 60 秒窗口的规则不变。
- 账本：
  - 执行记录按 `plan` 分组，各保留最近 50 条已结束的，未结束的全部保留；替换原来的合计 200 条。
  - `settled` 覆盖 `finish`、启动失败、取消排队三种来源；重复 `finish` 不再调用。
- 自动归档（终态事件里同步判断，在 `automation.finish` 之前，`running(id)` 仍为真）：
  - 条件：`event.status === "succeeded"`、会话 `automation`、`running(id)`，且不是当前选中会话、不 `sessionBusy`、本机队列为空、没有运行中的子代理与后台命令。
  - 满足时设 `archived`、`autoArchived`，`void record()`，不调用 `noticeTerminal`（不标未读、不提醒）；否则照常 `noticeTerminal`。
  - 右栏任务仍不列已归档会话；「最近执行」对已归档运行显示「打开会话」，与点击系统通知回到会话同一路径。
- 保留期清理：
  - `schedulePrune` 在账本 `changed` 与启动 `load` 后排一次 `serializeTaskChange`，排队未开始时不重复排。
  - 候选：`automation && autoArchived && archived`、不是当前选中、ID 不在执行记录中、不 `sessionBusy`、无运行中子代理。
  - 删除复用 `forgetSessions`（侧栏删除同用：子会话 ID、侧边追问、正文索引、`interrupted`、`deletions`），再 `persistChange`、`shells.stopSession`、`cleanDeleted`。
- 推送：
  - 只推 `succeeded`、`failed`、`denied`、`interrupted`；`when === "failure"` 时不推 `succeeded`；已取消、已错过不推。
  - 正文取 `indexedTurns(run.id)` 中 `requestId === run.request` 的 `text`，没有时用 `run.result`，都空时写「没有回复内容。」。
  - 失败只写 `run.push` 与日志 `automation-push-failed`（渠道 ID 与中文原因），不改运行状态，不重试。
  - `fetch(url, { method: "POST", body, signal: AbortSignal.timeout(timeout), redirect: "error" })`；正式应用为 `net.fetch`（超时抛信号的 `TimeoutError`），开发与测试为 Node `fetch`。
  - 企业微信：`{ msgtype: "markdown", markdown: { content } }`，正文 UTF-8 ≤ 4096 字节；成功要求 `errcode === 0`。
  - 飞书：`interactive` 卡片，标题「<计划名> · <状态>」，`template` 已完成 `green`、测试 `grey`、其余 `red`；序列化后 ≤ 20000 字节；有密钥时顶层加 `timestamp`（秒，字符串）与 `sign = base64(HMAC-SHA256(key = "<timestamp>\n<secret>", message = ""))`；成功要求 `code === 0`（旧格式 `StatusCode === 0`）。
  - 钉钉（自定义机器人）：
    - 请求体 `{ msgtype: "markdown", markdown: { title: "<计划名> · <状态>", text } }`，`text` 为 `#### <标题>`、`> 工作区：…`、`> 开始：…`、回复，段落之间空一行（钉钉对单个换行处理不稳定）。
    - `text` 末尾固定「\n\n——来自 Flower 自动化」：机器人用「自定义关键词」时把关键词设为 Flower 即可，表单不收关键词。截断提示在落款之前，落款始终保留。
    - 序列化后 ≤ 20000 字节（超过时钉钉返回 460101）；不加状态颜色。
    - 有密钥时签名放在地址上：`timestamp` 为毫秒，`sign = base64(HMAC-SHA256(key = secret, message = "<timestamp>\n<secret>"))`，两者用 `URL.searchParams.set` 写入（由它编码 `+`、`/`、`=`）。没有密钥时地址原样发送。
    - 与企业微信同为 `{ errcode, errmsg }`，成功要求 `errcode === 0`。
  - 超长时按码点二分截断回复，接「\n\n……内容过长，完整内容请在 Flower 中查看。」。
- 渠道存储：`{ version: 1, channels: [{ id, name, type, hint, sealed }] }`，`sealed = base64(safeStorage.encryptString(JSON.stringify({ url, secret? })))`；`hint` 为「主机名 · ••••末 4 位」（企业微信取 `key`，钉钉取 `access_token`，飞书取路径最后一段）。加密可用的判断与模型 Key 相同，`basic_text` 视为不可用。企业微信不保存 `secret`，飞书、钉钉保存，编辑留空沿用。
- 设置表单：类型单选为企业微信、飞书、钉钉，粘贴 `oapi.dingtalk.com` 地址时自动选中钉钉；密钥字段飞书显示「签名密钥（可选）」、钉钉显示「加签密钥（可选）」（`#notify-secret-label`），钉钉另显示 `#notify-dingtalk-hint`「用「自定义关键词」时把关键词设为 Flower。」。
- 由伙伴执行（2026-12-17）：
  - 启动：`launchAutomation` 在 `automationWorkspace` 之后 `requireExecutor(run.partner)`，失败记这次运行 `failed`（与工作区已移除同一路径）；`addAcceptedSession({ …, automation: true, partner })`。会话带 `partner` 后身份、模型、笔记、专属技能与资料都按伙伴私聊的路径给出（`partnerFrame`、worker 的 `profile.partner`），`subagents` 仍为 `inline`；`submitRequest` 已按 `partnerOf(owner)` 复核计划选的技能。
  - 保存：`save-automation` 在工作区处理之后先 `requireExecutor(input.partner)`，再 `skills.resolve(workspace, skill, undefined, undefined, input.partner)`；`savePlan` 里 `executor` 再核对一次。启用与立即执行由 `executor` 拦下，暂停不核对（删伙伴后仍可暂停）。
  - 记忆：Main `memoryCall` 先判断写笔记（`scope === "partner"` 或 `p` 编号）再判断 `owner.automation`，所以伙伴执行的运行能写它的笔记；偏好在 worker 被「自动化运行只能查看记忆。」拦下，Main 兜底「只有主会话可以修改记忆。」。仍不生成摘要。
  - 删伙伴：`remove-partner` 在删技能与资料之后 `automation.removePartner(id)`，失败记 `partner-automation-pause-failed` 不挡删除；已排队的运行启动时失败，正在跑的照常跑完。
  - 表单：工作区之后 `#automation-partner`（「执行」，`themeFields` 主题下拉）。`showPlan` 先 `syncExecutors(plan.partner)`（`listPartners()`：「Flower」与各位伙伴；读到前先放一项占住原值（名字取侧栏 `state.partners`，取不到写「已删除的伙伴」），读完后原执行者不在列表时保留一项「已删除的伙伴」，`unavailable` 写进 `#automation-edit-status`），再 `syncSkills(plan.skill)`；换执行者时选了伙伴就把权限设为它的 `writeMode`（切回 Flower 不动），再 `syncSkills()`（技能复位为不选择，同换工作区）。`syncSkills` 按 `[工作区, 执行者]` 丢弃过期结果。`formFields` 含执行者；提交体 `...(partner && { partner })`；「复制」保留执行者。
  - 计划行：执行者在 `state.partners` 里时 `.package-mark` 里放 `flowerPartnerAvatar.node(badge)`，说明在工作区之后插「<名字>执行」；不在（已删除或伙伴目录读不出）时插「执行者已删除」。`renderer.js` 收到 `partners-changed` 时也调用 `automationSettings.refresh()`：删除伙伴时 `automation-changed` 先于新状态到达，那一次重画仍是旧的伙伴列表，改名、换头像则只有 `partners-changed`；`partnersChanged()` 紧接着推送状态，重画时已是新列表。
- 界面：表单预览输入停顿 200 毫秒后调用 `automationPreview`，按序号丢弃过期结果，失败时 `data-tone="error"` 写原因；打开表单时先清空旧预览。保存时 Main 再校验，`save-automation` 引用不存在的渠道被拒。
