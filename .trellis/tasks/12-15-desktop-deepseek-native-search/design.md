# 设计：DeepSeek 模型自带搜索

## 1. 边界

- 只改 `native-search.mjs`（请求体改写与事件记录）。gateway 调用 `withSearch` 的方式、被拒回退、Main 与 worker 的联网方式判定都不变。
- 「是否带自带搜索」仍由 Main 的 `nativeOn` → gateway 的 `search` 决定。本任务只改「带的是什么」。

## 2. 请求体改写

`withSearch(api, baseUrl, payload)` 签名不变。`openai-completions` 分支的判定顺序：

1. 地址为 `open.bigmodel.cn`：智谱 `web_search` 工具，不变。
2. `payload.model` 含 `deepseek`（`/deepseek/i`）：
   ```js
   {
   	...payload,
   	messages: withSearchHint(payload.messages),
   	tools: [...(payload.tools ?? []), { type: "deepseek_web_search" }],
   }
   ```
3. 其他：`web_search_options: {}`，不变。

- 用 `payload.model` 而不是额外传模型 ID：pi 组好的 Chat Completions 请求体一定带 `model`，就是 `settings.modelId`。
- `withSearchHint(messages)`：
  - 首条消息为 `system` 或 `developer`、内容为字符串时，在末尾接上 `\n\n` + 提示；
  - 否则在最前面插入 `{ role: "system", content: 提示 }`。
  - 只返回新数组，不改 pi 的原数组。
- 提示常量：`本轮已开启服务商自带的联网搜索：需要最新信息时直接用它搜索，不要说没有搜索工具。`
- 被拒回退：gateway 在 `stripped` 后不再传 `onPayload`，工具和提示一起消失，不用另加处理。

## 3. 事件记录

`createSearchRecorder().event(data)` 的 Chat Completions 分支补充：

- `data.choices?.[0]?.delta?.server_tool_calls`：步骤数组。
  - 对每步的 `calls[]`：`action?.type === "search"` 时，`calls++`，逐个 `addQuery(action.queries[i])`；
  - 每个调用的 `sources[]` 逐个 `addSource(item.url, item.title)`。
  - 读取网页（`action.type === "open_page"`）不计入搜索次数，也不记为来源：引用会出现在 `annotations` 里。
- `data.usage?.server_tool_use?.tool_search`：安全整数时 `count = Math.max(count, value)`，与 Claude 格式的 `web_search_requests` 同样处理。
- `delta.annotations` 的 `url_citation` 已有处理，不变。
- `result()` 的合计规则不变：`max(count, calls, queries.length, sources ? 1 : 0)`。

## 4. 兼容与风险

- 经其他平台接入、模型名含 `deepseek` 但上游不是 DeepSeek 官方接口（如第三方托管的开源 DeepSeek）：
  - 上游可能以 400 拒绝这个工具：走现有回退，本轮照常回答、提示一次；
  - 也可能静默忽略：模型只是没搜。
  - 以前带 `web_search_options` 时也同样搜不了，没有变差。
- DeepSeek 限制：
  - `web_search_options` 与搜索工具同时出现会 400：本分支不带 `web_search_options`；
  - `tool_choice` 指名搜索工具会 400：gateway 不设 `toolChoice`。
- 多轮对话：pi 不保留 `server_tool_calls`，后续请求不回传；按文档请求照常成功，只是不保留之前读过的网页。
- 系统提示变化影响前缀缓存：只在开关自带搜索时变一次，与工具清单变化相同。

## 5. 回滚

只改 `withSearch` 的一个分支和记录器的两段识别。回退这两处即恢复带 `web_search_options` 的行为，存储格式与界面都不受影响。
