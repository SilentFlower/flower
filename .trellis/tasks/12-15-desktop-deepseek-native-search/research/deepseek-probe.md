# DeepSeek 搜索工具实测（2026-12-15，经用户同意）

## 方法

- 用用户资料副本 `D:\FlowerSidebar-QA\try-0.1.14\profile` 里的 `newapi` 服务（`https://ai.flower-cli.com/v1`，new-api，模型 `deepseek-flash`）。
- 用独立的 Electron 45.3.2 小脚本（`D:\FlowerSidebar-QA\probe-ds`）在内存中解开 safeStorage 保存的 Key，直接请求 `/v1/chat/completions`；Key 不写出。
- 每条请求：`stream: true`，`stream_options.include_usage`，`max_tokens: 1500`，用户消息「查一下杭州今天的天气，简短回答。」。普通工具为一个 `read_file` 函数工具。

## 结果

| 轮 | tools | 系统提示 | 次数 | 结果 |
| --- | --- | --- | ---: | --- |
| 1 | `[function, deepseek_web_search]` | 无 | 1 | 200，未搜索，回答「只能读取工作区里的文件，没有联网查询天气的能力」 |
| 1 | `[deepseek_web_search]` | 无 | 1 | 200，搜索 2 次，`server_tool_calls` 6 个调用，3 条 `url_citation` |
| 2 | `[deepseek_web_search, function]` | 无 | 1 | 200，搜索 2 次、读取 1 页 |
| 2 | `[function]` | 无 | 1 | 200，prompt 296 tokens，调用 `read_file` |
| 2 | `[deepseek_web_search, deepseek_read_url]` | 无 | 1 | 200，搜索 3 次 |
| 3 | `[function, deepseek_web_search]` | 无 | 2 | 一次回答没有联网能力，一次调用 `read_file`；都未搜索 |
| 3 | `[deepseek_web_search, function]` | 无 | 1 | 未搜索，回答没有联网能力 |
| 4 | `[function, deepseek_web_search]` | 「本轮已开启服务商自带的联网搜索：需要搜索时直接调用 deepseek_web_search，不要说没有搜索工具。」 | 3 | 3 次都搜索（各 2 次） |
| 5 | `[function, deepseek_web_search]` | 「本轮已开启服务商自带的联网搜索：需要最新信息时直接用它搜索，不要说没有搜索工具。」（不写工具名） | 3 | 3 次都搜索（各 2 次） |

## 结论

- new-api 把 `{"type":"deepseek_web_search"}` 原样转给 DeepSeek（`relaykit/dto/openai_request.go` 的 `ToolCallRequest.MarshalJSON` 对非函数工具只输出 `id`、`type`、`custom`）。
- 与普通函数工具同时声明不报错：带上搜索工具时 prompt 恒为 1294 tokens（只带函数工具 296），说明搜索工具说明已注入。
- 但只有函数工具与搜索工具并存、又没有提示时，模型多数（5 次中 4 次）认为自己只能用函数工具；系统提示写明已开启联网搜索后 6 次全部搜索。工具顺序无影响。
- 先前把 `web_search_options` 发给这个服务时返回 200 且不搜索（资料副本日志 07:11、07:12 的 `model-attempt` 均为首次 200）：DeepSeek 静默忽略该字段。

## 返回形状（流式）

- `choices[0].server_tool_event`：`step_reasoning_done`、`call_started`、`call_completed`，每块至多一个。
- 最后一块 `choices[0].delta`：
  - `server_tool_calls`：步骤数组，每步 `calls[]` 含 `type`（`deepseek_web_search`）、`kind`（`deep_search` 等）、`action`（`{type:"search", queries:[…]}` 或 `{type:"open_page", url}`）、`status`、`sources[]`（`{type:"url", url, title, snippet, site_name, …}`）或 `page`；
  - `annotations[]`：`{type:"url_citation", url_citation:{url, title, start_index, end_index}}`。
- `usage.server_tool_use`：`{tool_search, tool_fetch, tool_image_search}`；`tool_search` 按搜索词计（一次调用两个搜索词记 2）。
- 函数工具调用仍在 `delta.tool_calls`，`finish_reason` 为 `tool_calls`。
