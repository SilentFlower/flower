# Brief — Desktop：DeepSeek 模型自带搜索改用它自己的搜索工具

## Goal

- 用 DeepSeek 模型并选「模型自带搜索」时，模型能真的联网搜索，回复下方显示「联网搜索 N 次」、搜索词和来源。

## Scope

- **注入 DeepSeek 搜索工具**：Chat Completions 接口、模型 ID 含 `deepseek` 时，对话请求在 `tools` 里加 `{"type":"deepseek_web_search"}`，不再带 `web_search_options`。覆盖主会话、侧边追问、子代理、指定模型代搜和「检测」。
- **告诉模型已开搜索**：同一请求的系统提示末尾加一句「本轮已开启服务商自带的联网搜索：需要最新信息时直接用它搜索，不要说没有搜索工具。」
- **记录搜索**：读取 DeepSeek 返回的搜索次数、搜索词和来源，显示在回复下方；「检测」与代搜也据此判断是否真的搜了。
- **配套**：单测、回环网关夹具、Windows 验收与规范。

## Non-Goals

- 不回传 DeepSeek 的搜索记录：后面的轮次不保留它读过的网页，只保留回答正文。
- 不声明 DeepSeek 的读网页工具：读网页仍用 Flower 的 `read_web_page`，按网站审批。
- 不实时显示 DeepSeek 的搜索进度，只在回复下方汇总。
- 不改 Claude 格式、Responses、Gemini、智谱和其他 Chat Completions 服务商的现有做法。

## Technical Overview

- 只改 `native-search.mjs`：
  - `withSearch` 的 Chat Completions 分支按 `payload.model` 识别 DeepSeek，追加工具并在首条系统消息末尾加提示；
  - 记录器读取 `delta.server_tool_calls` 与 `usage.server_tool_use.tool_search`。
- 是否带自带搜索、被拒回退、不自动切换都沿用现有逻辑。被拒重发时，工具和提示一起去掉。

## Context & Decisions

- 现状：Chat Completions 下带的是 `web_search_options`。它不是工具，模型看不到；DeepSeek 也直接忽略它（日志里两次请求都是首次 200）。所以模型说「没有 websearch 工具」。
- 实测（经你同意，用资料副本的 `newapi` 发了 13 条请求）：
  - new-api 会把这个工具原样转给 DeepSeek；
  - 只带搜索工具时每次都搜；
  - 和读文件等普通工具一起带时不报错，但没有提示时 5 次只搜了 1 次；
  - 加上提示后 6 次全搜了。
- **【关键决定】按模型名识别 DeepSeek（模型 ID 含 `deepseek`），不看地址。经 new-api 等网关接入的 DeepSeek 也能用上。**
- **【关键决定】只有带了 DeepSeek 搜索工具的请求才加那句提示，提示和工具同进同出。其他服务商不加，避免模型以为能搜而编造结果。**
- 仍然不自动切换：DeepSeek 不接受这个工具时，沿用现有做法，去掉后重发，本轮照常回答并提示一次。

## Risks

- **【交付风险】经第三方平台托管、名字带 `deepseek` 但上游不是 DeepSeek 官方接口的模型，可能拒绝这个工具（每次运行多一次被拒请求并提示一次），也可能忽略它。以前带 `web_search_options` 时同样搜不了，不会比现在差。**
- 提示能大幅提高搜索意愿，但是否搜索最终由模型决定，不能保证每次都搜。

## Acceptance

- 回环网关用 DeepSeek 模型 ID 时：
  - 对话请求带工具和提示，不带 `web_search_options`，标题请求不带；
  - 按 DeepSeek 格式返回的搜索在回复下方显示次数和来源；
  - 400 被拒时去掉工具和提示，照常回答并提示一次。
- 非 DeepSeek 模型行为不变；关闭联网搜索或不是「模型自带搜索」时不带工具也不带提示；「检测」对 DeepSeek 给出「已确认」。
- Desktop 全量测试、构建、类型检查、Biome 通过；候选包 `verify-web-access` 通过。
- 候选包用资料副本的 `newapi` 问一个需要实时信息的问题，模型真的搜索，并显示「联网搜索 N 次」。

## Next Step

- 启动任务，先改 `withSearch` 的 DeepSeek 分支与记录器，并补单测。
