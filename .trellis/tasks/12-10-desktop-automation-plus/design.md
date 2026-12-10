# 设计：自动化增强

## 边界

| 层 | 文件 | 改动 |
| --- | --- | --- |
| 调度 | 新增 `workbench/automation-schedule.mjs` | 四种频率的到期与下次时刻、Cron 解析、计划时间字段校验。Main 与界面预览共用这一份 |
| 账本 | `workbench/automation.mjs` | 计划字段扩展、执行记录按计划保留、`settled` 回调、`running`、`notePush`、`preview`，视图带 `next` |
| 推送 | 新增 `workbench/automation-notify.mjs` | 推送渠道的加密存储、消息格式、发送与错误翻译 |
| Main | `workbench/main.mjs` | 自动归档、保留期清理、推送调度、IPC |
| 预加载 | `workbench/preload.cjs` | 5 个新方法 |
| 界面 | `ui/workbench-automation.js`、`index.html`、`ui/workbench-automation.css` | 频率四选一、Cron 与间隔、预览、推送行、模板库、复制、执行记录 |
| 界面 | 新增 `ui/notify-settings.js`、`ui/notify-settings.css`；`ui/management.js`、`renderer.js` | 设置「推送渠道」栏目 |

## 1. 调度（`automation-schedule.mjs`）

```js
export const intervals = [5, 10, 15, 20, 30, 45, 60, 120, 180, 240, 360, 480, 720]; // 分钟，都能整除 1440
export function parseCron(text) // → { minutes, hours, days, months, weekdays: Set<number>, anyDay, anyWeekday }，无效时抛中文错误
export function latestScheduleSlot(plan, now) // → { at, valid }：最近一次 ≤ now 的到期时刻
export function nextRuns(plan, now, count = 1) // → number[]：now 之后的 count 个时刻，严格大于 now
export function scheduleFields(input, now) // → 规范化后的时间字段，无效时抛中文错误；now 用于检查 Cron 5 年内是否会执行
```

- 计划时间字段：
  - `daily`：`{ frequency, time }`，`weekday` 存 0；
  - `weekly`：`{ frequency, time, weekday }`；
  - `interval`：`{ frequency, every }`，`every ∈ intervals`；
  - `cron`：`{ frequency, cron }`，`cron` 去首尾空白、连续空白压成一个，长度不超过 100。
- 旧计划只有 `daily`、`weekly`，字段不变，读取时无需迁移。
- 每天、每周：`latestScheduleSlot` 从 `automation.mjs` 原样移入，并由 `automation.mjs` 再导出，既有测试的导入路径不变。`nextRuns` 移植渲染层原 `nextRun` 的规则，恰好等于 now 的时刻算已到期。
- 间隔：
  - 当天本机零点起第 k 个时刻为 `new Date(y, m, d, 0, k * every)`，k 从 0 到 `1440 / every - 1`。
  - 最后一个时刻之后接次日零点。
  - 全部按本机钟点计算，夏令时切换日照样以本机钟点对齐。
- Cron：
  - 字段顺序为分、时、日、月、星期，范围分别是 0–59、0–23、1–31、1–12、0–7，星期 7 视为 0。
  - 每段是逗号分隔的项，每项可以是 `*`、`n`、`a-b`，后面可带 `/step`。`a/step` 等同 `a-最大值/step`。
  - 月份 `JAN`–`DEC`、星期 `SUN`–`SAT` 不分大小写。
  - 日、星期的「任一满足」：与 Vixie cron 一致，以 `*` 开头的段视为不限定。两段都限定时任一满足即可，否则两段都要满足。
  - `next(t)`：从 t 所在的本机日期起逐日向后查，最多查 5 年。在满足日期条件的那一天，按升序取第一个大于 t 的有效钟点。本机不存在的钟点（夏令时跳过的一小时）跳过。
  - `latest(now)`：逐日向前查，规则对称。5 年内没有时返回 `{ at: 0, valid: false }`，这时 `cursor` 比较使它不会触发。
  - 最短间隔：分钟集合按升序，相邻两项相差不得少于 5。小时集合里有相邻两个钟点（含 23 与 0）时，再检查首尾跨小时的差 `首项 + 60 − 末项`。只有一个分钟值时不检查。
  - 校验时调用 `nextRuns(…, 1)`，5 年内没有结果视为不会触发。
- 错误文案：

| 条件 | 文案 |
| --- | --- |
| 频率不是四种之一 | 「请选择执行频率。」 |
| 每天、每周的钟点或星期无效 | 沿用「请填写有效的标题、工作区、任务和执行时刻。」 |
| `every` 不在可选列表 | 「请选择有效的间隔。」 |
| 字段数不是 5 | 「Cron 需要 5 段：分 时 日 月 星期。」 |
| 某段无法解析或超出范围 | 「Cron 的「<段名>」段无效：<原文>。」（段名：分钟、小时、日、月、星期） |
| 相邻两次少于 5 分钟 | 「两次执行至少间隔 5 分钟。」 |
| 5 年内不会触发 | 「这个 Cron 在 5 年内不会执行。」 |
| 超过 100 字符 | 「Cron 表达式太长。」 |

## 2. 账本（`automation.mjs`）

- `planInput`：
  - 原有字段的校验不变；时间字段交给 `scheduleFields`。
  - 新增可选的 `notify: { channel, when }`：`channel` 为 1–64 字符的字符串，`when ∈ {"always", "failure"}`。无效时报「请选择有效的推送方式。」。
- `newRun` 额外复制 `notify`。推送按运行开始时的设置，运行中改了计划也不影响这次。
- 保留期（D6）：
  - `save` 按 `plan` 分组，每组保留最近 50 条已结束的记录，未结束的全部保留。
  - 替换原来的「所有计划合计 200 条」。
  - 被挤出的记录不需要回调：Main 对照记录清理会话，见 §4。
- 新增选项 `settled(run)`：
  - 运行在 `save` 成功后首次从未结束变为结束时调用，参数是记录的副本。
  - 覆盖三种来源：`finish`、启动失败、取消排队中的运行。
  - Main 只对可推送的状态处理。
  - 启动时 `load` 补算出的「已中断」「已错过」不调用，避免一启动就批量推送。
- 新增 `running(id)`（同步）：账本已加载、且有 `id` 等于该值的未结束运行时为真。Main 在终态事件里据此判断这个会话是否是一次自动化运行。
- 新增 `notePush(id, push)`：写入 `run.push = { ok: boolean, message?: string, at }`，不改状态。找不到记录时不写。
- 新增 `preview(input)`：`nextRuns(scheduleFields(input, now), now, 3)`，`now = clock()`。
- `view()` 的计划附带 `next`：启用的计划为 `nextRuns(plan, clock())[0]`，暂停的为 `null`。渲染层不再自己计算下次执行时刻。

## 3. 推送（`automation-notify.mjs`）

```js
export function createNotifyChannels({ path, safeStorage, fetch, clock = Date.now, timeout = 10_000 })
// list()                 → [{ id, name, type: "wecom" | "feishu", hint }]
// save(id | undefined, { name, type, url?, secret? }) → id
// remove(id)             → void
// test(id | undefined, input?) → void，失败时抛中文错误
// send(id, notice)       → { type }，失败时抛中文错误；notice = { title, status, workspace, at, text }
export function channelType(url)  // 官方主机名识别：qyapi.weixin.qq.com → wecom；open.feishu.cn、open.larksuite.com → feishu；否则 ""
export function noticeBody(type, notice, { secret, now }) // → 请求体对象（测试用）
```

- 存储：
  - 文件 `notify-channels.json` 的结构是 `{ version: 1, channels: [{ id, name, type, hint, sealed }] }`。
  - `sealed` 由 `safeStorage.encryptString(JSON.stringify({ url, secret }))` 再转 base64 得到。
  - 加密可用的判断与 `model-library.mjs:44` 相同：`basic_text` 视为不可用。
  - 写盘用 `writeJson`，并串行化。
- `hint` 的写法为「主机名 · ••••末 4 位」：企业微信取 `key` 参数，飞书取路径最后一段，其余取整个地址的末 4 位。
- 校验：

| 条件 | 文案 |
| --- | --- |
| 名称为空或超过 40 字 | 「请填写渠道名称（不超过 40 字）。」 |
| 类型不是 `wecom`、`feishu` | 「请选择企业微信或飞书。」 |
| 新建时没有地址，或地址无法解析 | 「请填写 Webhook 地址。」 |
| 协议不是 https，且不是 http 回环地址（127.0.0.1、localhost、[::1]） | 「Webhook 地址必须以 https:// 开头。」 |
| 地址超过 2048 字符，或密钥超过 256 字符 | 「地址或密钥太长。」 |
| 系统凭据保护不可用 | 「系统凭据保护不可用，无法保存推送地址。」 |
| 渠道不存在 | 「推送渠道已删除。」 |
| 已保存的密文解不开（凭据保护不可用或换了系统账户） | 「无法读取推送地址，请重新编辑这个渠道。」 |
| 发送测试时既没有渠道也没有表单 | 「请填写 Webhook 地址。」 |

- 编辑时 `url` 或 `secret` 为空字符串或未提供，表示保留原值。企业微信渠道不保存 `secret`。
- 发送：
  - `fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(timeout), redirect: "error" })`。
  - 先看 HTTP 状态，再解析 JSON：企业微信要求 `errcode === 0`，飞书要求 `code === 0`，旧格式 `StatusCode === 0` 也认。
- 错误翻译：

| 平台返回 | 文案 |
| --- | --- |
| 企业微信 93000 | 「Webhook 地址无效，或机器人已被移出群。」 |
| 企业微信 45009 | 「发送太频繁：企业微信每个机器人每分钟最多 20 条。」 |
| 飞书 19021 | 「签名校验失败，请检查签名密钥。」 |
| 飞书 19022 | 「本机 IP 不在机器人的 IP 白名单内。」 |
| 飞书 19024 | 「消息不含机器人设置的关键词。」 |
| 飞书 11232 | 「发送太频繁，请稍后再试。」 |
| 其他错误码 | 「<企业微信/飞书>返回错误 <code>：<msg 前 120 字>」 |
| HTTP 非 2xx | 「<平台>返回 HTTP <status>。」 |
| 响应不是 JSON 或没有错误码字段 | 「<平台>返回了无法识别的响应。」 |
| 超时 | 「推送超时：10 秒内没有响应。」 |
| 网络错误 | 「无法连接 <主机名>：<错误原文前 120 字>」 |

- 错误文案和日志都不含完整地址，只写主机名。
- 消息格式：
  - 状态写法：`succeeded` 已完成、`failed` 失败、`denied` 已拒绝、`interrupted` 已中断，测试消息为「测试」。
  - 开始时刻用 `Intl.DateTimeFormat("zh-CN")` 写成「12 月 10 日 09:00」。
  - 企业微信：`{ msgtype: "markdown", markdown: { content } }`。
    - `content` 依次为：`**<计划名>** · <font color="info|warning">状态</font>`、引用行「工作区：…」与「开始：…」、空行、回复。
    - 已完成用 `info`，其余用 `warning`，测试用 `comment`。
    - 总长不超过 4096 字节（UTF-8）。超出时按码点截断回复，并接上「\n\n……内容过长，完整内容请在 Flower 中查看。」。
  - 飞书：`{ msg_type: "interactive", card: { config: { wide_screen_mode: true }, header: { template, title: { tag: "plain_text", content: "<计划名> · <状态>" } }, elements: [{ tag: "markdown", content: "**工作区**：…\n**开始**：…" }, { tag: "hr" }, { tag: "markdown", content: 回复 }] } }`。
    - `template`：已完成为 `green`，测试为 `grey`，其余为 `red`。
    - 填了签名密钥时，顶层加 `timestamp`（秒，字符串）与 `sign`，`sign = base64(HMAC-SHA256(key = "<timestamp>\n<secret>", message = ""))`。
    - 序列化后不超过 20000 字节：按序列化后的字节数二分截断回复，再接上同样的说明。
  - 回复为空时（失败、启动失败）写失败原因 `run.result`；也没有原因时写「没有回复内容。」。
  - 测试消息的计划名为「Flower 推送测试」，正文为「这是一条测试消息，收到即表示渠道可用。」。

## 4. Main（`main.mjs`）

- 创建：
  - `const notify = createNotifyChannels({ path: join(directory, "notify-channels.json"), safeStorage, fetch: networkFetch ?? fetch })`。
  - `createAutomation` 增加 `settled: (run) => void pushRun(run)`。
- 推送 `pushRun(run)`：
  1. 以下情况直接跳过：`run.notify` 为空；状态不在 {succeeded, failed, denied, interrupted}；`when === "failure"` 且状态为 succeeded。
  2. 有 `run.request` 时取回复全文 `(await indexedSession(run.id)).turns.find((t) => t.requestId === run.request)?.text`，否则用 `run.result`。
  3. 工作区名取 `workbench.workspaces` 中的 `title`，找不到时写「工作区已移除」。
  4. 调用 `notify.send`，结果交给 `automation.notePush`。失败时写日志 `log({ category: "automation-push-failed", channel, reason })`（渠道 ID 与中文原因，不含地址）。
  5. 整个过程 catch，不影响运行状态。
- 自动归档（D1）：
  - 终态事件处理里，原来的 `noticeTerminal(session, event)` 改为先判断：`automation.running(session) && event.status === "succeeded" && autoArchivable(owner)`。
    - 为真时调用 `archiveAutomation(owner)`，不调用 `noticeTerminal`。
    - 为假时照常调用 `noticeTerminal`。
  - 判断发生在 `automation.finish` 之前，`running` 此时仍为真。
  - `autoArchivable(owner)` 要求以下全部满足：
    - `owner.id !== workbench.selected`；
    - `!sessionBusy(owner.id)`；
    - `!storedQueue(owner).length`；
    - `!subagentsBusy(owner.id)`；
    - 没有该会话的运行中后台命令。
  - `archiveAutomation`：设置 `owner.archived = true; owner.autoArchived = true;`，然后 `record()`。不标未读，不提醒。
  - 清除标记的三个入口，与「取消归档」的既有入口一致：
    - `touchSession(id, accepted)` 取消归档时同时 `delete owner.autoArchived`；
    - 侧栏「取消归档」时同样清除；
    - 侧栏手动归档时也清除，表示用户自己决定保留。
- 保留期清理（D6）：
  - `pruneAutomationSessions()` 在 `serializeTaskChange` 内运行，触发点有两个：
    - 启动时账本 `load` 之后；
    - 账本 `changed` 回调里，合并为同一时刻只排一次。
  - 候选会话要求以下全部满足：`automation && autoArchived && archived && !sessionBusy`，且 ID 不在账本记录里。
  - 删除复用侧栏删除的步骤：
    - 从侧栏删除时的会话移除部分抽成 `forgetSessions(members)`，侧栏删除与清理共用。它负责子代理会话 ID、侧边追问、正文索引、`interrupted` 与 `deletions`；改选会话由调用方负责（清理只处理未选中的会话）。
    - 之后 `persistChange`、`shells.stopSession`、`cleanDeleted`。
  - 右栏任务列表仍不列已归档的会话（`main.mjs:717` 不变）：自动归档的运行在侧栏、右栏都不出现，在自动化页「最近执行」和侧栏「已归档」里能找到。
- IPC：

```js
handle("automation-preview", (input) => automation.preview(input));
handle("notify-channels", async () => /* list() 每项加 plans：引用它的计划数 */);
handle("save-notify-channel", (id, input) => notify.save(id, input));
handle("remove-notify-channel", (id) => notify.remove(id));
handle("test-notify-channel", (id, input) => notify.test(id, input));
```

- `save-automation` 带 `notify` 时，先确认渠道存在，否则报「推送渠道已删除，请重新选择。」。

## 5. 界面

- 计划表单：
  - 频率分段为「每天、每周、间隔、Cron」，隐藏的原生 `#automation-frequency` 增加两个选项。
  - 「星期」行只在每周时显示；「本机时间」行在每天、每周时显示。
  - 新增「间隔」行（`#automation-every` 下拉，经 `flowerSelect` 主题化），写法为「5 分钟」…「12 小时」，下方说明「从本机零点起计」。
  - 新增「Cron」行：`#automation-cron` 输入框，占位「*/30 9-18 * * 1-5」，说明「分 时 日 月 星期，按本机时间」。
  - `#automation-next` 改为调用 `automationPreview`：
    - 输入变化后防抖 200 毫秒，按序号丢弃过期响应；
    - 成功时写「接下来：今天 09:30、今天 10:00、今天 10:30」，失败时以错误样式写原因；
    - 保存按钮不因预览失败而停用，保存时 Main 再校验一次。
  - 新增「推送」行：
    - `#automation-notify` 下拉：「不推送」加上各渠道名；原渠道已删除时补一项「原渠道已删除」，与技能的写法相同。
    - 选了渠道时显示 `#automation-notify-when` 分段：「每次结束」「仅失败时」。
    - 没有渠道时显示说明「在 设置 › 推送渠道 中添加企业微信或飞书机器人。」和「去添加」按钮（`management.show("notify")`，受离开确认保护）。
  - `formFields` 加入新字段，供离开确认比较。
- 计划行的时间写法：
  - 「每天 09:00」「每周五 09:00」「每 30 分钟」「每 2 小时」「Cron */30 9-18 * * 1-5」。
  - 下次执行取 `plan.next`。
  - 有推送时加「推送到 <渠道名>」，仅失败时写成「失败时推送到 <渠道名>」。
- 「⋯」菜单为编辑、复制、删除计划。复制调用 `showPlan({ ...plan, id: undefined, title: "<原名>（副本）" })`；名称超过 120 字时截断原名。
- 模板库：
  - 工具条 `#automation-templates`「从模板新建」打开模板视图：面包屑「自动化 › 模板库」，两组 `directoryRow`。
  - 没有计划时，列表区标题为「从模板开始」，显示同样的两组。
  - 模板：

| 组 | 模板 | 频率 | 权限 | 说明中的前提 |
| --- | --- | --- | --- | --- |
| 日常工作 | 每日待办 | 每天 09:00 | 只读 | |
| 日常工作 | 每周工作摘要 | 每周五 17:00 | 只读 | |
| 日常工作 | 周报草稿 | 每周五 16:00 | 自动编辑 | 会在工作区写入报告文件 |
| 日常工作 | 资讯简报 | 每天 08:30 | 只读 | 需要已接入搜索类 MCP（如 Exa、Tavily）；任务里的「关注主题」要改成你的主题 |
| 日常工作 | 资料整理建议 | 每周一 09:00 | 只读 | |
| 开发 | 昨日提交日报 | Cron `0 9 * * 1-5` | 请求批准 | 第一次运行时对 `git log` 选「始终允许」 |
| 开发 | 依赖更新检查 | 每周一 10:00 | 请求批准 | 第一次运行时对检查命令选「始终允许」 |
| 开发 | 测试巡检 | 每 2 小时 | 请求批准 | 第一次运行时对测试命令选「始终允许」；只报告失败，不改代码 |

- 「最近执行」行：
  - 会话已归档时，「查看任务」换成「打开会话」（`actions.openSession(id)`，先离开管理页再选中会话，与系统通知点击同路）。
  - `run.push?.ok === false` 时在摘要下加一行「推送失败：<原因>」，用错误色。
- 设置「推送渠道」：
  - 栏目 `data-setting="notify"`，图标新增 `icon-send`，面板 `#notify-settings`，登记到 `management.js` 的 `panes`。
  - 页头说明：「自动化计划结束后，把结果发到企业微信或飞书群。地址加密保存在本机。」，主按钮「添加渠道」。
  - 列表每行显示名称、类型徽标和 `hint`，行尾有「发送测试」和「⋯」菜单（编辑、删除）。
  - 表单字段：
    - 名称；
    - 类型分段：企业微信、飞书；
    - Webhook 地址：`type=password`，带显示切换；粘贴官方地址时自动切换类型；
    - 签名密钥：仅飞书显示，可选。
  - 表单按钮：取消、发送测试（用表单当前值；编辑时空字段沿用已保存值）、保存。
  - 登记 `guard`。
  - 删除确认：「删除「<名称>」？」，内容为「N 个计划在用，删除后这些计划的推送会失败。」，N 为 0 时写「删除后不能恢复。」。
- 窄窗口：表单行沿用 `settings-row` 的折行规则；模板行与渠道行沿用 `directory-row`、`management-surface`。

## 兼容与回退

- 旧的 `automation.json` 原样可读，旧计划无需迁移。
- 保留期改为按计划分组后，单个计划超过 50 条的旧记录在下次写盘时裁到 50 条。旧会话没有 `autoArchived` 标记，不会因此被删除。
- 已知限制，不做兼容：
  - 新版本保存过「间隔」或「Cron」计划后，如果手动运行 `versions` 下的旧版本，旧版 `latestScheduleSlot` 读不到 `time` 会抛错，整轮定时扫描放弃，旧版本里所有计划都不再定时执行。
  - 删掉这类计划，或回到新版本后恢复。
  - 更新器只升不降（`portable-update-install.mjs` 没有回退），只有手动降级会遇到。
- 回退点：
  - 调度模块、推送模块都是新文件；
  - Main 改动集中在终态处理、`touchSession`、侧栏归档与删除、IPC；
  - 界面改动集中在计划表单、计划页和新的设置栏目。
