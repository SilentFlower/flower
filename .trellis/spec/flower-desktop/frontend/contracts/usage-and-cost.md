# 用量与费用统计

## Scenario: 用量与费用

### 1. Scope / Trigger

- 触发：改动 `gateway.mjs` 的 `openModelStream`（`onUsage`、终态事件）、worker `streamModel` 的 `owner`、`runtime-host.mjs` 的 `modelRequest`、`usage-ledger.mjs`、`model-settings.mjs` 的 `parsePrice`/`describePrice`/`describeModel`、`history` / `side-chat-history` / `usage-stats` 处理器、会话分叉（`applySessionRevision`）或删除清理；渲染层 `ui/usage-format.js`、`ui/usage.js`、`agent.js` 的 `.turn-usage`。
- 新增持久化文件与 `model.json` 字段，跨 worker、Host、Main、渲染层四层。

### 2. Signatures

```js
// model-settings.mjs
parsePrice(value)                    // { currency, input, output, cacheRead } 字符串或数字 → { currency, input, output, cacheRead? } | undefined（三项都空）
describePrice(baseUrl, model)        // model = { id, catalog?, price? } → { source: "custom"|"catalog", currency, input, output, cacheRead, cacheWrite, tiers?, provider? } | undefined
currentPrice(config)                 // 当前模型的 describePrice
// gateway.mjs
openModelStream({ …, purpose, onUsage })  // 每次调用的终态前调用一次 onUsage({ purpose, usage, outputMs, search? })；search 见「联网」
// usage-ledger.mjs
createUsageLedger({ directory, sessionsDirectory, now?, onError? })
  .add({ owner?, subagent?, service, model, currency?, usage, outputMs, search? })  // → 归属轮次累计 | undefined
  .requests(session)                  // → { [requestId]: totals }
  .stats(range)                       // range: "today"|"7d"|"30d"|"all"
  .copy(source, target, requestIds)   // 分叉时复制每轮用量，不计入统计
  .remove(ids)                        // 删除每轮用量，统计不变
// preload.cjs
usageStats(range)                     // IPC "usage-stats"
// Main → 渲染层
{ kind: "usage", sessionId, requestId, usage: totals }
```

### 3. Contracts

- 单价：`model.json` 模型条目可选 `price: { currency: "USD"|"CNY", input, output, cacheRead? }`（每百万 tokens），三项都空时不写。
  - 解析顺序：手动 → 按完整地址、再按主机对上 pi 目录中服务商模型的 `baseUrl`（先原 ID 再条目的目录 ID `catalogIdOf`：托管模型声明的 `catalog`，否则已知别名）→ 官方服务商固定顺序（`anthropic`、`openai`、`google`、`deepseek`、`moonshotai`…）→ 没有。聚合与转售服务只在地址命中时采用；输入、输出都为 0 的标价视为没有单价。
  - 手动单价的 `cacheRead` 缺省、`cacheWrite` 都按 `input`。`describeModel` 的 `cost` 用解析结果，没有时四项为 0；pi 据此算 `usage.cost.total`，币种由 Main 的 `usageSource()` 在打开流时记下。
- 采集：每次调用产出 `done`，或最终 `error`（含停止、上下文超长）时，先 `onUsage` 再转发终态；被放弃重试的尝试不计。`outputMs` 从首个非 `bufferable` 事件算到结束。
- 归属 `owner`：顶层会话为 `{ session, requestId }`；子会话复用写入账本的 `ledgerRequest`，换成父会话派出它的请求；手动压缩与自动标题没有 `owner`，只计入统计。Main 在 `sessionId !== owner.session` 时计为 `subagentCalls`；伙伴之间的往来记录（`owner` 换成发起方这一轮）除外，它本身的调用只计入 `calls`，它派出的子代理照常计为子代理（见「伙伴之间当场委派」）。
- 存储：
  - `<资料目录>/usage.json`：`{ version: 1, since, days: { "YYYY-MM-DD"（本机日期）: { "服务\u0000模型\u0000币种": { calls, input, cacheRead, cacheWrite, output, reasoning, cost } } } }`，`since` 只在首次记账时写；
  - `sessions/usage/<会话>.json`：`{ version: 1, requests: { [requestId]: { calls, subagentCalls, input, cacheRead, cacheWrite, output, reasoning, outputMs, models: [], costs: { [币种]: number }, search?: { count, queries: string[≤10], sources: {title, url}[≤20] } } } }`，`search` 只在服务商自带搜索确有记录时出现，次数累加、搜索词与来源去重；
  - 每次记账后串行写盘；读取失败或格式不符按空账本处理并记 `usage-storage` 日志。
- 生命周期：`cleanDeleted` 对每个被删会话 `remove([id])`；分叉（修订、编辑重发、回退）写入新快照后 `copy(原会话, 新会话, 保留请求)`，失败时 `remove([新会话])`。删除与分叉都不改统计。
- 显示：
  - `history` 与 `side-chat-history` 都经 `withUsage` 按 `requestId` 合并 `usage`；worker 另给成功行附 `archivedUsage`（归档消息中的 tokens），渲染层只在没有 `usage` 时用它，并注明「升级前的回答只记录了 tokens。」；
  - `usage` 推送只发给 `workbench.sessions` 或 `workbench.sideChats` 中的会话；渲染层先交给 `sideChat.usage(message)`，返回 false 再更新主会话记录；
  - 标题行「<tokens> tokens · <费用>」，总 tokens = input + cacheRead + cacheWrite + output，为 0 时隐藏。
- 显示币种：企业策略 `usage: { currency, rate }`（`rate` 为 1 美元折合的人民币）存在时，`flowerUsage.amounts/costs` 把各币种折成一种再显示，回复标题行与统计页同时生效；可选 `points: { name, per }` 再换成企业的积分（`per` 为 1 个 `currency` 折合多少），界面不再出现金额，也不写换算比例；账本仍按单价原来的币种记，开源版两种币种分开。模型单价本身的说明（自动识别的标价）不折算。
- 统计页：合计四格（花费、tokens、调用、缓存命中），平均每天按「有记录的天数」与时间段取小；柱状图一个 Tab 停靠点、左右键移动；「用在哪些模型」只有一种币种时按花费占比，否则按 tokens，可切明细表。合计下方 `#usage-extra` 是插件加内容的位置（`ctx.settings.addSection`）。切回窗口时数据没变不重画。
- 统计：`stats(range)` 返回 `{ since, tokens, costs: [{ currency, amount }], series?, models }`；「今天」没有 `series`，「全部」超过 60 天按月汇总；`models` 按 tokens 从多到少。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 只填缓存命中，或只填输入 / 输出之一 | 「请同时填写输入和输出单价。」 |
| 单价为负、超过 10000、多于 6 位小数 | 「单价须为 0 到 10000 之间的数字，最多 6 位小数。」 |
| 币种不是 `USD` / `CNY` | 「请选择币种。」 |
| `usage-stats` 的 `range` 不在四个值内 | 「无效的统计时间段。」 |
| 服务不返回用量（各项为 0） | 计入 `calls`，不计 tokens；标题行不显示 |
| `usage.json` 或会话用量文件损坏 | 按空账本处理，记 `usage-storage`，不阻塞会话 |
| 会话删除后才到达的用量 | 只计入统计，不再生成会话用量文件 |

### 5. Scenarios and Examples

- Normal：一轮 read → list → 回答共 3 次调用，每次提示 1000（缓存命中 600）、输出 200；手动人民币 2/8 时标题行「3,600 tokens · ¥0.011」，浮层调用 3 次。
- Base：公司网关地址 + `claude-sonnet-5-5`，地址不在目录中，按 `anthropic` 官方标价识别；OpenRouter 地址 + `deepseek/deepseek-v4-pro` 采用 `openrouter` 价；同 ID 走公司网关则识别不到。
- Incorrect use：侧边追问的历史直接返回 worker 行、推送只核对 `workbench.sessions`，侧边追问回答全部退回 `archivedUsage` 并被标成「升级前的回答」。
- Correct handling：`side-chat-history` 也经 `withUsage`，推送同时核对 `sideChats`，渲染层先交 `sideChat.usage`。
- Incorrect use：分叉只复制会话快照，新会话里复制来的轮次没有 `usage`，同样被标成「升级前的回答」。
- Correct handling：分叉写入快照后 `usage.copy`，失败清理时 `usage.remove`。

### 6. Tests Required

- `testing/model-library.test.mjs`：手动优先、地址命中（含聚合服务）、官方服务商、零价套餐与地址不命中为空、缓存缺省、写盘与重启、编辑服务商保留、清空回到自动识别，以及上表单价错误。
- `testing/usage.test.mjs`：
  - 企业策略的币种折算；格式化：9,999 / 1 万 / 1 亿，费用位数与 `<$0.0001`，两种币种，速度千分位，旧回答只两行；
  - 账本：本机日期分组、按服务模型币种累加、子代理计数、四个时间段与按月汇总、删除后统计不变、迟到用量不建文件、坏文件按空处理；
  - gateway：重试放弃的尝试不计、费用按单价、停止时仍记一次且 `outputMs` 从首段正文算；
  - 经真实 Main：三次调用的推送依次为 1、2、3 次，历史行 `usage` 与推送一致，自动标题与手动压缩只进统计，重启保留，删除会话后统计不变；失败轮次记已完成调用；子代理计入父轮次；侧边追问历史带 `usage` 且收到推送；分叉后复制轮次的 `usage` 与原会话相同、统计不变。
- `testing/settings-pages.test.mjs`：统计页的平均天数、刻度、占比口径、币种折算、不重画，插件加内容的登记与清理。
- Windows `verify-usage-windows.mjs`：标题行与浮层、三种单价来源、单价校验、失败轮次、统计页四个时间段与币种分列、重启与删除、升级前的回答、660 像素窄窗无横向溢出。

---
