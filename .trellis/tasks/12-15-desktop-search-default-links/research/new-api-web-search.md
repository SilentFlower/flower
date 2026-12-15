# new-api 的联网搜索插件与 Flower（2026-12-15 调研，只读）

源码以 new-api main `65e80c796ab4`（2026-12-14）为准，下文 `NA/` 指 `https://github.com/QuantumNous/new-api/blob/65e80c796ab47c42e0e37a27fddf6bf21c6f6b11/`。未对任何网关发送请求。

## 结论

- 用户说的「插件里的 web search」是 new-api 社区插件市场里的独立搜索接口，不会让对话请求联网搜索。
- 用户的 `newapi` 服务（`https://ai.flower-cli.com/v1`，Chat Completions，deepseek-flash）现在开自带搜索也没用：
  - Flower 会发 `web_search_options: {}`，new-api 对 DeepSeek 渠道原样转发；
  - DeepSeek 的 Chat 接口不认这个字段（官方文档说要在 `tools` 里声明 `deepseek_web_search`），上游不会搜索。
- **不改代码的用法**：在 Flower 里把这个服务的接口类型改成 Anthropic Messages，联网搜索设为「开启」，再「检测」确认。
  - new-api 会把 Claude 格式请求原样转给 DeepSeek 的 `/anthropic/v1/messages`（`NA/relay/channel/deepseek/adaptor.go#L79`）。
  - DeepSeek 的 Anthropic 接口支持 `web_search_20250305`、`server_tool_use`、`web_search_tool_result`（https://api-docs.deepseek.com/guides/anthropic_api/ ）。Flower 已有这套请求字段与结果解析。
  - 地址不用改：Flower 对 Anthropic 接口会去掉地址末尾的 `/v1`（`apps/desktop/workbench/model-settings.mjs:107`），SDK 再拼 `/v1/messages`。

## 1. 插件体系与 Web Search 插件

- 插件体系在 v1.0.0-rc.50（2026-11-12）引入，rc.51 重发；当前最新 rc.52（2026-11-27）。内置请求处理插件六个，没有搜索插件；官方市场索引里也没有。
- 社区市场的 Web Search 插件：
  - key `feitianbubu_search`，插件码 27336209，最新 1.1.0（https://github.com/feitianbubu/new-api-plugin-search ）。
  - 提供 Perplexity Search API 格式的独立接口 `POST /v1/search`、`/v1/web_search`，搜索引擎只有智谱（`search_std` 等）与 DeepSeek（`deepseek-search`、`deepseek-fetch`）两家。
  - 复用现有渠道的地址与密钥，不需要单独的搜索 Key；每次请求单独计费。
  - README 第 66 行原文：「对话接口里的联网搜索（`web_search_options`、`web_search` 工具）不在本插件范围内」。
- 社区里还有 Tavily、Search1API、Ollama Cloud 等搜索插件，都是独立接口，需要各自厂商的 Key。

## 2. new-api 对对话请求中搜索字段的处理

- new-api 自己不做搜索，只负责转换和计费（rc.42、PR #7690：Chat 用 `web_search_options`，Responses / Claude / Gemini 用原生托管工具）。
- 专门的转换只有三家：智谱 Chat 改为 GLM `web_search` 工具，阿里 Chat 改为 `enable_search`，Azure 和 xAI 按厂商回报的次数计费。**DeepSeek 渠道在 Chat 上没有搜索转换**（`NA/relaykit/relayconvert/convmeta/websearch.go#L11-L80`）。
- 按入口：
  - Chat 的 `web_search_options`：`{}` 改写为 `{"search_context_size":"medium"}` 后，对 DeepSeek 原样转发到 `/v1/chat/completions`（`NA/relay/helper/valid_request.go#L361-L373`、`deepseek/adaptor.go#L94,L105-L120`）。
  - Responses 的 `web_search`：DeepSeek 转发到 `/responses`。
  - Anthropic 的 `web_search_20250305`：DeepSeek 转发到 `/anthropic/v1/messages`。
  - OpenRouter 的 `plugins:[{id:"web"}]`、`:online` 后缀：不支持。`-search` 后缀只有百度 v2 与 xAI 认。
- Chat 流式响应原样转发上游数据块；Claude 或 Responses 上游转成 Chat 时，引用转成 `delta.annotations` 的 `url_citation`，搜索块被丢弃。Chat 协议的 usage 没有搜索次数字段（Issue #8601 未关闭）。

## 3. DeepSeek Chat 接口的搜索

- 官方文档：`web_search_options` 在声明了这些工具的请求里返回 400，应改为在 `tools` 中声明 `{"type":"deepseek_web_search"}`；文档只写了 `deepseek-flash`（https://api-docs.deepseek.com/guides/web_tools/ ，更新日志 2026-11-13）。
- 第三方实测（LLM Gateway PR #4924）：DeepSeek Chat 接口忽略 `web_search_options`。

## 4. Flower 要用上的三条路

- **A（推荐，不改代码）**：服务接口改为 Anthropic Messages，联网搜索设为「开启」并检测。
- **B（要改代码）**：保持 Chat Completions，对 DeepSeek 改发 `tools:[{type:"deepseek_web_search"}]`，并补读 `delta.server_tool_calls` 与 `usage.server_tool_use`。风险：与其他工具同时声明可能报错；多轮对话要回传 `server_tool_calls`，pi 不一定保留。
- **C（要改代码）**：做一个客户端搜索服务，由 Flower 调网关的 `POST /v1/search`（`model: "deepseek-search"`）。属于「搜索服务」一类，不是服务商自带搜索。
