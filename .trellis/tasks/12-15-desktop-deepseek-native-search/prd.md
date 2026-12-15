# Desktop：DeepSeek 模型自带搜索改用它自己的搜索工具

## Goal

用 DeepSeek 模型（包括经 new-api 等网关接入的）并选「模型自带搜索」时，对话请求带上 DeepSeek 自己的搜索工具，并告诉模型已经开了联网搜索，让模型真的去搜。回复下方照常显示「联网搜索 N 次」、搜索词和来源。

## Background

- 来源：2026-12-15 用户试用 `search-candidate-4`（资料副本 `D:\FlowerSidebar-QA\try-0.1.14\profile`）。
  - 服务商 `newapi`：`https://ai.flower-cli.com/v1`，Chat Completions，模型 `deepseek-flash`。
  - 联网方式为「模型自带搜索」。用户让模型「用 websearch」查杭州天气，模型回答「我没有 websearch 工具」，改用 `read_web_page` 读 wttr.in。
- 原因（`12-15-desktop-native-search-always`，`172ed5e7`）：
  - Chat Completions 下，除智谱外的服务商一律带 OpenAI 的标准字段 `web_search_options: {}`（`apps/desktop/workbench/native-search.mjs:44`）。
  - 这个字段不是工具，模型看不到。DeepSeek 也不认它，但不报错、直接忽略：资料副本日志中 07:11、07:12 两次对话请求都是首次就返回 200，没有触发被拒提示。
  - 上一任务的 Out of Scope 写了「不为 DeepSeek Chat 改发 `deepseek_web_search`」，正好漏掉了用户的场景。
- DeepSeek 官方文档（https://api-docs.deepseek.com/guides/web_tools/ ）：
  - Chat 接口的联网搜索要在 `tools` 里声明 `{"type":"deepseek_web_search"}`；
  - 同时带 `web_search_options` 会返回 400；
  - 多轮对话不回传 `server_tool_calls` 时请求照样成功，只是之前读过的网页不再保留在上下文里。
- new-api 当前源码会把这种工具条目原样转给 DeepSeek（见 `research/deepseek-probe.md`）。
- 实测（经用户同意，用资料副本里的 `newapi` 发了 13 条请求，详见 `research/deepseek-probe.md`）：
  - 只带搜索工具：每次都搜。
  - 同时带普通函数工具：不报错，但没有提示时 5 次只搜了 1 次。模型以为自己只能用函数工具，工具顺序没有影响。
  - 系统提示写明「本轮已开启服务商自带的联网搜索：需要最新信息时直接用它搜索，不要说没有搜索工具。」后，6 次全部搜索。提示里写不写工具名效果相同。
  - 返回：最后一块 `delta.server_tool_calls` 带搜索词和来源，`delta.annotations` 带引用，`usage.server_tool_use.tool_search` 带搜索次数。

## Decisions

- D1（2026-12-15 用户）：选「模型自带搜索」时应当注入工具，让模型能搜；不用管服务商是不是 new-api。延续上一任务的「总是注入、不自动切换」。
- D2（由 D1 推定）：按模型名识别 DeepSeek，模型 ID 含 `deepseek`（不分大小写）即可，不看地址。
  - 这样经网关、代理接入的 DeepSeek 也能用上，与「不用管 new-api」一致。
  - 只对 Chat Completions 接口生效；Claude 格式、Responses、Gemini 仍沿用各自现有的搜索工具。
- D3（由实测推定）：带上 DeepSeek 搜索工具的同一个请求，在系统提示末尾加一句「本轮已开启服务商自带的联网搜索：需要最新信息时直接用它搜索，不要说没有搜索工具。」
  - 这句提示和工具同进同出。服务商以 400 拒绝、去掉工具重发时，这句也一起去掉，避免模型以为能搜而编造结果。
  - 其他接口不加这句：Claude 格式和 Responses 的搜索工具模型本来就看得见；`web_search_options` 不是工具，对不认它的服务商加这句反而会误导模型。
- D4（沿用上一任务 D3）：
  - 服务商拒绝这个工具（400）时，去掉工具重发一次，本轮照常回答，提示一次，本次运行不再带；
  - 不自动改用搜索服务。

## Requirements

- R1 注入：联网方式为「模型自带搜索」、服务商未关闭联网搜索、接口为 Chat Completions、模型 ID 含 `deepseek` 时：
  - 对话请求（`purpose: "chat"`，含侧边追问、子代理、指定模型代搜、服务商编辑器的「检测」）在 `tools` 末尾追加 `{"type":"deepseek_web_search"}`；
  - 不再带 `web_search_options`；
  - 智谱按地址的规则优先，与现在一致。
- R2 提示：同一请求的系统提示消息（首条 `system` 或 `developer`）末尾加上 D3 的那句；没有系统提示消息时，在最前面插入一条 `system` 消息。
- R3 记录：从 DeepSeek 返回中记下搜索，回复下方显示「联网搜索 N 次」、搜索词与来源。
  - 次数取 `usage.server_tool_use.tool_search`。
  - 搜索词取 `server_tool_calls[].calls[]` 中 `action.type === "search"` 的 `action.queries`。
  - 来源取各调用的 `sources[].url/title` 与现有的 `delta.annotations` 引用。
  - 「检测」与代搜据此判断是否真的搜了。
- R4 其他服务商不变：非 DeepSeek 的 Chat Completions 仍带 `web_search_options`，智谱仍带 GLM `web_search` 工具，其他接口不变；所有请求都不加 D3 的提示。

## Acceptance Criteria

- [ ] 回环网关用 `deepseek-flash` 等含 `deepseek` 的模型 ID，在「模型自带搜索」下：
  - 对话请求的 `tools` 含 `deepseek_web_search`，不带 `web_search_options`，系统提示末尾有 D3 的那句；
  - 标题、记忆摘要请求不带工具也不带提示。
- [ ] 回环网关按 DeepSeek 格式返回搜索记录时，回复下方显示「联网搜索 N 次」、搜索词和来源；回复正文与函数工具调用不受影响。
- [ ] 回环网关以 400 拒绝时：去掉工具和提示重发，本轮照常回答，提示一次；本次运行后续请求都不带。
- [ ] 非 DeepSeek 模型 ID 的 Chat Completions 请求仍只带 `web_search_options`，没有提示；服务商联网搜索设为「关闭」或联网方式不是「模型自带搜索」时，都不带工具也不带提示。
- [ ] 「检测」对返回 DeepSeek 搜索记录的服务商给出「已确认」。
- [ ] Desktop 全量测试、构建、类型检查、Biome 通过；Windows 候选包上 `verify-web-access` 通过。
- [ ] 候选包用资料副本的 `newapi`（`deepseek-flash`）问需要实时信息的问题，模型真的搜索，回复下方显示「联网搜索 N 次」。

## Out of Scope

- 不回传 `server_tool_calls`：之后的轮次不保留 DeepSeek 读过的网页，只保留回答正文；按官方文档，请求照常成功。
- 不声明 `deepseek_read_url`：读网页仍用 Flower 的 `read_web_page`，按网站审批。
- 不在步骤里实时显示 DeepSeek 的搜索进度（`server_tool_event`）；只在回复下方汇总。
- 不改 Anthropic Messages 接口的 DeepSeek 搜索：沿用 `web_search_20250305`。
- 不接 new-api「Web Search」插件的独立接口 `/v1/search`。
