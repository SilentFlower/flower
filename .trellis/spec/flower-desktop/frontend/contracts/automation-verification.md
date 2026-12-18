# 自动化调度与推送（校验矩阵与测试）

## Scenario: 自动化：间隔与 Cron、模板库、自动归档与推送（校验、场景与测试）

> 契约与签名见 [自动化调度、模板库与推送（契约与签名）](./automation.md)。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 频率不是四种之一 | 「请选择执行频率。」 |
| 每天、每周的钟点或星期无效 | 「请填写有效的标题、工作区、任务和执行时刻。」 |
| `every` 不在 `intervals` | 「请选择有效的间隔。」 |
| Cron 不是 5 段 | 「Cron 需要 5 段：分 时 日 月 星期。」 |
| 某段无法解析、越界、`a > b`、步长 0 | 「Cron 的「<分钟/小时/日/月/星期>」段无效：<原文>。」 |
| 相邻两次少于 5 分钟 | 「两次执行至少间隔 5 分钟。」 |
| 5 年内不会执行（如 `0 0 31 2 *`） | 「这个 Cron 在 5 年内不会执行。」 |
| Cron 超过 100 字 | 「Cron 表达式太长。」 |
| `notify` 字段无效 | 「请选择有效的推送方式。」 |
| 保存计划时渠道已删除 | 「推送渠道已删除，请重新选择。」 |
| `partner` 不是 UUID 字符串 | 「请选择有效的执行者。」 |
| 执行者已删除（保存、启用、立即执行、启动运行） | 「执行这项自动化的伙伴已删除，请重新选择。」；启动时记为这次运行的 `failed` 原因 |
| 伙伴目录读不出时由伙伴执行 | 「伙伴资料暂时无法读取，不能由伙伴执行；重启 Flower 后再试。」 |
| Flower 执行的计划选了只有伙伴才有的专属技能 | 「技能已停用或安装状态已变化。」（`skills.resolve` 不带伙伴） |
| 渠道名称为空或超过 40 字 | 「请填写渠道名称（不超过 40 字）。」 |
| 类型不是 `wecom`、`feishu`、`dingtalk` | 「请选择企业微信、飞书或钉钉。」 |
| 新建没有地址或地址无法解析 | 「请填写 Webhook 地址。」 |
| 不是 https，且不是回环地址上的 http | 「Webhook 地址必须以 https:// 开头。」 |
| 地址超过 2048 或密钥超过 256 字符 | 「地址或密钥太长。」 |
| 系统凭据保护不可用（含 `basic_text`） | 保存：「系统凭据保护不可用，无法保存推送地址。」；读取：「无法读取推送地址，请重新编辑这个渠道。」 |
| 渠道不存在 | 「推送渠道已删除。」（发送、编辑、删除；推送失败记在 `run.push.message`） |
| 企业微信 93000 / 45009 | 「Webhook 地址无效，或机器人已被移出群。」/「发送太频繁：企业微信每个机器人每分钟最多 20 条。」 |
| 飞书 19021 / 19022 / 19024 / 11232 | 「签名校验失败，请检查签名密钥。」/「本机 IP 不在机器人的 IP 白名单内。」/「消息不含机器人设置的关键词。」/「发送太频繁，请稍后再试。」 |
| 钉钉 300001 / 300005 | 「Webhook 地址无效，或机器人已被删除、重置；外部群不支持自定义机器人。」 |
| 钉钉 400102 / 400106 | 「机器人已停用，请群管理员在钉钉里启用。」/「机器人不存在，请确认它还在群里。」 |
| 钉钉 410100 / 130101 | 「发送太频繁：钉钉每个机器人每分钟最多 20 条，超出后限流 10 分钟。」 |
| 钉钉 460101 / 430101 | 「消息太长，钉钉拒收。」/「消息含钉钉认为不安全的链接。」 |
| 钉钉 310000，errmsg 含「签名」或 `sign` | 「加签校验失败，请检查加签密钥；密钥无误时检查本机时间是否准确。」（实测 errmsg 为中文「机器人发送签名不匹配」，中英文都要认，不区分大小写） |
| 钉钉 310000，errmsg 含「关键词」或 `keyword` | 「消息不含机器人的关键词：请在钉钉机器人的安全设置里把关键词设为 Flower。」 |
| 钉钉 310000，errmsg 含「白名单」或 `whitelist` | 「本机 IP 不在机器人的 IP 白名单内。」 |
| 其他错误码（含 310000 的其他 errmsg） | 「<企业微信/飞书/钉钉>返回错误 <code>：<msg 前 120 字>」 |
| HTTP 非 2xx | 「<平台>返回 HTTP <status>。」 |
| 响应不是 JSON 或没有错误码字段 | 「<平台>返回了无法识别的响应。」 |
| 超时 | 「推送超时：10 秒内没有响应。」 |
| 网络错误 | 「无法连接 <主机名>：<原文前 120 字>」，原文中的完整地址（钉钉为带 `timestamp`、`sign` 的实际请求地址）换成主机名 |

### 5. Scenarios and Examples

- Normal：计划「每 45 分钟」在 00:00、00:45、01:30… 触发；Cron `*/30 9-18 * * 1-5` 在 12 月 11 日周五 18:30 之后的下一次是 12 月 14 日周一 09:00。
- Normal：「每次结束」推企业微信的计划成功后，会话 `archived` 与 `autoArchived` 为真、侧栏不出现、无系统通知，群里收到含回复全文的 markdown，`run.push.ok === true`。
- Base：用户正打开这个会话时运行成功，不归档、照常提醒；取消归档或在里面发消息后 `autoArchived` 删去，之后被挤出执行记录也不删除。
- Base：旧版本保存的每天计划（没有 `next`、`notify`）读入后照常派发；单个计划超过 50 条的旧记录在下次写盘时裁到 50 条，旧会话没有 `autoArchived`，不会被清理。
- Normal：执行者为「小审」（快速服务、自动编辑、有专属技能 `release-notes` 与资料）的计划立即执行：请求发往快速服务，系统提示有「【伙伴身份】…「小审」」，首条用户消息带专属技能正文，工具有 `knowledge`；运行里 `memory save` 记为 p1，`scope: "workspace"` 被拒；会话行带小审的头像，成功后照常自动归档。
- Base：删除小审后计划 `enabled: false`、`partner` 保留，计划行「执行者已删除 · … · 已暂停」，启用与立即执行被拒；改选 Flower 保存（不带 `partner`）后可以启用，执行时没有伙伴段。回退旧版时旧版 `newRun` 不复制 `partner`，按 Flower 执行；旧版编辑保存经 `planInput` 重建会丢掉它。
- Incorrect use：只靠 `automation-changed` 刷新计划行：开着自动化页删除伙伴时，计划行已写「已暂停」却仍是它的头像与「<名字>执行」，改名后一直是旧名字。
- Correct handling：`partners-changed` 也 `automationSettings.refresh()`（Windows `verify-partners` 第八步断言计划行马上改写「执行者已删除」）。
- Incorrect use：`memoryCall` 照旧先拒绝 `owner.automation` 再判断写笔记：伙伴执行的运行里 `memory save` 一律报「只有主会话可以修改记忆。」，伙伴页看不到运行里记的笔记。
- Correct handling：写笔记分支放在 `owner.automation` 判断之前，偏好写入仍在其后被拒。
- Incorrect use：在 `automation.finish` 的回调或 `settled` 里判断是否归档。

  ```js
  settled(run) { if (run.status === "succeeded") archive(run.id); }
  ```

  终态事件已先调用 `noticeTerminal` 标了未读并弹出通知，之后再归档，「不提醒」落空；`finish` 写盘之后 `running(id)` 也已为假。
- Correct handling：在终态事件里、`automation.finish` 之前同步判断，归档时跳过 `noticeTerminal`：

  ```js
  if (type === "terminal" && !parent && isMain(session) && !archiveAutomation(session, event)) noticeTerminal(session, event);
  ```

- Incorrect use：清理被挤出的会话时直接过滤 `workbench.sessions` 并删除记录文件，漏掉侧边追问、子会话记录与 `deletions` 落盘，中途退出后残留文件不再清理。
- Correct handling：与侧栏删除共用 `forgetSessions`，先 `persistChange` 写下 `deletions`，再 `cleanDeleted`。

### 6. Tests Required

- `testing/automation-schedule.test.mjs`：每天、每周、间隔的 `nextRuns` 与 `latestScheduleSlot`（含恰好等于、跨日、跨月）；Cron 列表、范围、步长、`a/n`、缩写、星期 7；日与星期的「任一满足」及以 `*` 开头视为不限定；最短间隔放行 `0,58 9 * * *`、拒绝 `0,58 9,10 * * *` 与 `58,0 23,0 * * *`；各段错误文案逐条；`TZ=America/New_York` 子进程中 `30 2 * * *` 跳过切换日、每小时间隔跳过 2:00。改动日历计算时在该时区下运行。
- `testing/automation.test.mjs`：执行者（`partner` 非 UUID 报错、没有时计划与执行记录不带键、`newRun` 复制、`executor` 在保存/立即执行/启用时调用而暂停不调用、`removePartner` 只暂停它启用的计划并返回个数、改选 Flower 后可以启用）；间隔与 Cron 按对齐时刻派发、`next` 与 `preview`；按计划各保留 50 条、未结束保留、旧格式计划派发；`settled` 三种来源各一次、重复 `finish` 不再调用、`load` 补记不调用；`notePush` 不改状态；既有「真实宿主」用例先断言已归档、右栏不列，取消归档后再核对右栏。
- `testing/automation-notify.test.mjs`（替身 `safeStorage` + 本机 HTTP 服务，飞书、钉钉签名由服务端独立计算，钉钉签名不匹配时回实测中文 errmsg）：磁盘无明文、`hint` 打码、留空沿用、企业微信不存密钥；校验表与 `basic_text`；三平台请求体与按码点截断（`isWellFormed()`、字节上限，钉钉落款在截断提示之后）；钉钉地址上的 `timestamp` 等于时钟、无密钥时地址不变；错误码（钉钉 310000 的中英文 errmsg 与兜底）、HTTP 500、非 JSON、超时（`timeout: 300`）、连不上，错误文案不含 Key；替身 `fetch` 抛出含完整地址的错误时，文案不含 `access_token` 与 `sign`。
- `testing/partner-automation-desktop.test.mjs`（真实 Main、worker、主服务与快速服务两个回环模型）：`automationSkills` 带执行者时有专属技能；执行者不存在、Flower 执行选专属技能被拒；立即执行走快速服务、带伙伴身份与笔记说明、专属技能正文与 `knowledge`，写笔记成功、写偏好被拒，执行记录带 `partner`、会话带伙伴摘要且自动归档；侧栏顺序与 `listPartners` 的对话数不变，取消归档后 `openPartnerChat` 不选中它；删伙伴后暂停、启用与立即执行与原样保存被拒，改选 Flower 后按 Flower 执行且计划、执行记录、会话都不带 `partner`。
- `testing/automation-plus-host.test.mjs`（真实 Main、worker、回环模型，`desktop.focus(false)`）：成功归档且 `desktop.notices` 为空；「仅失败时」成功不推、失败推红色卡片并有通知；选中会话不归档；删除渠道后 `push.message`；改写 `automation.json` 移除记录后重启，自动归档会话与记录文件被删，取消归档过的保留。
- Windows `verify-automation-plus-windows.mjs`：模板库 2 组 8 个与预填；间隔预览相邻差 45 分钟且零点对齐；Cron 错误文案与保存被拒；渠道的类型识别、发送测试、打码、留空保留、签名错误、`notify-channels.json` 无明文；成功归档与推送、「打开会话」、失败推送；复制计划；删除在用渠道的确认文案与推送失败行；深色 660 宽无横向溢出。回归 `verify-workbench-automation-windows.mjs`、`verify-management-pages-windows.mjs` 改为从「最近执行」打开自动归档的会话。
- Windows `verify-dingtalk-notify-windows.mjs <EXE> <证据> <Playwright> <机器人凭据 JSON>`（真实钉钉测试群机器人，加签）：粘贴地址自动选中钉钉、「加签密钥（可选）」与关键词提示、发送测试成功、打码与徽标、`notify-channels.json` 无明文；编辑时填错密钥提示加签校验失败；计划「立即执行」后 `push.ok` 为真；证据目录无凭据原文。改动推送渠道后与 `verify-automation-plus-windows.mjs` 一起回归。
