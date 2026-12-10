# 设计：用量与费用

## 总体

只改 Desktop（`apps/desktop/workbench`），不改共享运行时 `packages/agent-runtime`。

所有模型调用都经 Main 的 `openModelStream`，因此在这里统一采集用量：
- Main 新模块 `usage-ledger.mjs` 同时维护两份数据：按天汇总的统计，以及按会话保存的每轮用量；
- 渲染层从历史行和实时推送读每轮用量，设置页「用量」栏目读统计。

```text
worker streamModel ──model 帧（session、requestId、owner）──▶ runtime-host modelRequest
                                                              │ gateway({…, onUsage})
Main openTitleStream ─────────────────────────────────────────┤
                                                              ▼
                                             gateway.openModelStream
                       pi 按 model.cost 算出 usage.cost；记下首个实质内容到结束的输出用时
                                                              │ onUsage({ purpose, usage, outputMs })
                                                              ▼
                       Main usage-ledger.add：补上服务名称、模型、币种
                         ├─ 统计 <资料目录>/usage.json（按天 × 服务 × 模型 × 币种累加）
                         └─ 有归属轮次时：sessions/usage/<会话>.json[requestId] 累加
                                                              │ send({ kind: "usage", … })
                                                              ▼
                              渲染层更新该轮标题行；「用量」栏目按需读取统计
```

## 单价（R1，D1）

### 数据

`model.json` 的模型条目新增可选字段 `price`，三项单价都留空时不写入：

```js
price: { currency: "USD" | "CNY", input: number, output: number, cacheRead?: number }  // 每百万 tokens
```

- `model-library.mjs` 的 `modelRecord` 调用新的 `parsePrice(input.price)` 校验：
  - 字符串或数字，0 到 10000，最多 6 位小数；
  - 输入和输出都必填；`cacheRead` 可留空。
  - 错误文案：
    - 「请同时填写输入和输出单价。」
    - 「单价须为 0 到 10000 之间的数字，最多 6 位小数。」
    - 「请选择币种。」
- `publicService` 在模型摘要上附带 `pricing`，只用于展示、不写盘，与 `context` 相同：
  - `{ source: "custom" | "catalog", currency, input, output, cacheRead, provider? }`；识别不到时为 `undefined`。
  - 现有逐字比较持久化记录的测试要先去掉 `pricing`，与 `context` 的约定一致（`workbench-contracts.md` 「设置与管理页」第 3 节）。

### 解析 `describePrice(baseUrl, modelId, price)`

放在 `model-settings.mjs`，复用 `catalogModelId` 和懒加载的 pi 目录，与 `describeContextWindow` 并列。

1. 手动单价有效：采用手动单价。`cacheRead` 缺省时取 `input`，`cacheWrite` 取 `input`。
2. 按地址识别：先按完整地址（去掉尾斜杠），再按主机，对上目录中某个服务商模型的 `baseUrl`；查找时先用原 ID，再用 `catalogModelId(id)` 的别名。
   - 例如 `api.deepseek.com/v1` 按主机对上 `deepseek`；`openrouter.ai/api/v1` 对上 `openrouter`（ID 形如 `anthropic/claude-sonnet-5.5`）。
   - 同一地址下的同名模型取先出现的服务商。
3. 按官方服务商识别：按固定优先顺序取第一家有该 ID 的官方服务商。
   - 顺序：`anthropic`、`openai`、`google`、`deepseek`、`moonshotai`、`moonshotai-cn`、`zai`、`xai`、`mistral`、`minimax`、`minimax-cn`、`xiaomi`、`meta`、`ant-ling`。
   - 聚合与转售服务（Bedrock、Azure、OpenRouter、opencode 等）只在第 2 步按地址命中时采用。
4. 都没有，或识别结果的输入、输出单价都为 0（如 token-plan 套餐）：返回 `undefined`，只统计 tokens。

目录单价单位是美元。识别结果保留目录中的 `tiers`，由 pi 按输入量分档计费。

### 生效方式

- `model-settings.mjs` 的 `describeModel` 把 `cost` 换成解析结果的四项单价；没有单价时仍为 0。
- pi 在每个用量分片上调用 `calculateCost`，`usage.cost.total` 的币种就是该单价的币种。
- 币种不进入 pi 模型描述。Main 在打开流时记下当时的币种（见下节），因此运行中修改单价从下一次模型调用起生效，与其他模型设置一致。

## 采集（R2）

### gateway

`openModelStream` 新增可选参数 `onUsage`：
- 每次调用最终产出 `done` 或 `error` 事件时调用一次，带 `{ purpose, usage, outputMs }`。先记账再转发终态，Main 在运行时提交终态、界面重读历史之前已有本轮用量。
- `usage` 是 pi 最终消息上的用量。
- `outputMs` 从本次成功尝试的首个实质内容事件（即 `gateway.mjs` 中 `bufferable` 之外的第一个事件）算到结束；没有输出时为 0。
- 重试中途放弃的尝试没有用量，不调用。
- `onUsage` 自身抛错时只写运行日志，不影响模型流。

### 归属

- worker 的 `streamModel` 给 model 帧加 `owner`：
  - 顶层会话：`{ session, requestId }`，即帧上已有的两项；
  - 子会话：复用授权里写入账本的父请求解析 `ledgerRequest`，得到 `{ session: <父会话>, requestId: <派出它的父请求> }`；
  - 不在运行中（手动压缩）时省略。
- Main 的 `recordUsage` 在发起调用的会话与 `owner.session` 不同时，把这次调用计为子代理调用。
- runtime-host 的 `modelRequest` 把 `owner` 与 `purpose` 一起传给 `gateway({…, onUsage})`，再转给 Main 的 `onUsage`。
- 自动标题由 Main 的 `openTitleStream` 直接传 `onUsage`，没有 `owner`。

### Main 账本 `usage-ledger.mjs`

```js
createUsageLedger({ directory, sessionsDirectory, now, onError })
// → { add(entry), requests(session), stats(range), copy(source, target, requestIds), remove(ids), flush() }
```

- `add({ owner?, subagent?, service, model, currency?, usage, outputMs })` 返回归属轮次累计后的用量。`service`、`model`、`currency` 由 Main 的 `usageSource()` 在打开流时按当前设置取值。
  - 累加统计：
    - 键：本机日期 `YYYY-MM-DD` × 服务名称 × 模型 × 币种（没有单价时为空）；
    - 值：`{ calls, input, cacheRead, cacheWrite, output, reasoning, cost }`。
  - 有 `owner` 时累加该轮：
    - 值：`{ calls, subagentCalls, input, cacheRead, cacheWrite, output, reasoning, outputMs, models: string[], costs: { [currency]: number } }`；
    - 子会话来源的调用同时计入 `subagentCalls`。
  - 用量各项都为 0 的调用（服务没返回用量）：计入 `calls`，不计 tokens。
- 存储：
  - 统计写在 `<资料目录>/usage.json`：`{ version: 1, since, days: { [date]: { [key]: totals } } }`。首次写入时记 `since`。
  - 每轮用量写在 `sessions/usage/<会话>.json`：`{ version: 1, requests: { [requestId]: totals } }`。
  - 写盘方式：
    - 用 `storage.mjs` 的 `writeJson`，经临时文件替换；
    - 每次记账后立即写盘，同一文件串行写；写入时才序列化，排在后面的写入总是落最新状态。模型调用以秒计，不需要合并写盘。
  - 读取失败或格式不符时，按空账本处理并经 `onError` 写运行日志（`usage-storage`），不阻塞会话。
- 删除：`cleanDeleted` 对每个被删会话调用 `remove([id])`：等该文件排队的写入结束后删除，之后到达的同一会话用量只计入统计。统计不变。
  - 重新回答被替换的轮次留在文件中，不再显示，不影响统计。
- 分叉：「修订此轮消息」「编辑重发」「回退」复制原会话的请求后，`copy` 把保留轮次的每轮用量复制到新会话（不计入统计）；分叉失败时随新会话一起 `remove`。

### 推送

`add` 有 `owner` 时，Main 按 `owner.session` 推送：

```js
send({ kind: "usage", sessionId, requestId, usage: totals })
```

只对仍在会话列表或侧边追问列表中的会话推送，与 Main 中 `onRetry` 的归属核对相同。渲染层先交给侧边追问视图（`sideChat.usage`），不属于侧边追问的再更新主会话。

## 每轮显示（R3，D2、D4）

- 历史：
  - Main 的 `history` 与 `side-chat-history` 都经 `withUsage` 按 `requestId` 合并 `usage.requests(session)`；
  - worker `historyRows` 给成功行附上 `archivedUsage`：从归档助手消息中累加 tokens，与 `requestThoughts` 共用 `turnMessages` 切出本轮消息。渲染层只在没有 `usage` 时使用它。
- 实时：渲染层 `receiveUsage(message)` 仿照 `receiveRetry`，写入 `record.usage` 后重绘当前会话。
- `ui/agent.js` 的 `message()` 在 `status` 之后插入 `span.turn-usage`，内含按钮 `.turn-usage-total` 与浮层：
  - 文字：「<tokens> tokens · <费用>」，前面由 CSS 加「·」分隔；没有 `usage` 和 `archivedUsage`，或总 tokens 为 0 时隐藏。
  - 浮层 `.turn-usage-card`（`role="tooltip"`，按钮用 `aria-describedby` 关联）：由 `.turn-usage` 的 `:hover` 与 `:focus-within` 显示，用透明伪元素桥接文字与浮层之间的空隙。
  - 明细行：模型、输入（含缓存命中 N）、输出（含推理 N）、速度、调用次数（含子代理 N 次）、费用。
  - 旧行只有输入和输出两行，并注明「升级前的回答只记录了 tokens」。
- 计算与格式（`ui/usage-format.js`，统计页共用）：
  - 总 tokens = input + cacheRead + cacheWrite + output；输入 = input + cacheRead + cacheWrite。
  - 速度 = output ÷ (outputMs / 1000)，千分位取整。`outputMs` 为 0 时不显示速度。
  - tokens：小于 1 万写「8,412」，1 万起写「1.8 万」，1 亿起写「1.2 亿」。
  - 费用：
    - 符号 `$` 或 `¥`；
    - 小数位：不小于 1 时保留 2 位，0.01 到 1 之间保留 3 位，更小时保留 4 位；小于 0.0001 写「<$0.0001」；
    - 有两种币种时用「 + 」连接。
- 样式：新的 `ui/usage.css`，只用墨刻 token。浮层用 `--shadow-float` 与 `--radius-l`，与 `.tier3-menu` 一致。

## 统计页（R4，D3）

- `index.html`：
  - `#sidebar-settings` 在「模型与服务商」之后插入 `data-setting="usage"` 按钮，新增柱状图标 `#icon-chart`；
  - 新增 `#usage-settings` 页，结构与 `#diagnostics-settings` 相同；`ui/management.js` 的 `panes` 登记 `usage`。
- 新的 IPC `usage-stats(range)`：
  - `range` 取 `today | 7d | 30d | all`，其他值拒绝；
  - 返回 `{ since, tokens, costs: [{ currency, amount }], series?: [{ label, tokens }], models: [{ service, model, calls, input, cacheRead, cacheWrite, output, reasoning, costs }] }`，`models` 按 tokens 从多到少；
  - 「全部」跨度超过 60 天时 `series` 按月汇总；「今天」不返回 `series`，页面也不画柱状图。
- `ui/usage.js`：
  - 分段控件切换时间段，默认「近 7 天」；
  - 页顶合计卡：tokens 一张，每个币种的费用各一张；这段时间都没有单价时显示「费用 —」；
  - 柱状图用 DOM 柱条，高度经 CSSOM（`style.setProperty("--value")`）设置，CSP 允许；柱条限宽 56px；每根柱条带 `title`，图表带可读的 `aria-label`；
  - 按模型表格；
  - 标题下写「从 <日期>起记录每次调用模型的 tokens 与费用。」，页脚说明费用按模型单价计算、公开标价不含折扣。
- 空状态：从未记录时「还没有用量记录」「完成一次对话后会出现在这里。」；这段时间没有记录时「这段时间没有用量记录」。
- 切到该页或从后台回到窗口时重新读取，不做定时轮询。

## 兼容与回退

- `model.json` 只新增可选字段。旧版本读取时经 `model-library.mjs` 的 `restoreService` → `modelRecord` 重建模型条目，`price` 被丢弃，不报错；降级后再升级需要重新填写手动单价。
- 新文件 `usage.json` 与 `sessions/usage/` 删除后从空开始，不影响会话。
- 回退时还原提交即可。留下的 `usage.json`、`sessions/usage/` 与 `price` 字段对旧版本无害。

## 取舍

- **采集放在 Main 的 gateway，不改共享运行时。** 只有 Main 能同时看到全部三种用途、当时的单价和币种。失败或取消轮次的已完成调用也经过这里。代价是每轮用量要单独存一份文件，不随会话快照走，分叉时要另行复制。
- **统计按天汇总，不存逐次明细。** 统计页只需要按天和按模型两个维度，汇总后文件大小只随天数增长。代价是以后要做按小时或按会话的统计时，需要另加明细。
