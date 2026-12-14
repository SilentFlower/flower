# 多协议服务商

## Goal

让 Flower 除了 OpenAI 兼容的 Chat Completions，还能直接连 Anthropic Messages、Google Gemini、OpenAI Responses 三种接口，用官方 Key 或支持这些接口的网关就能使用 Claude、Gemini、GPT 的原生能力（思考档位、工具调用、图片、缓存计费）。

## Background（2026-12-11 按代码核对）

- 只支持一种接口：
  - 模型描述写死 `api: "openai-completions"`、`provider: "flower-local"`、`maxTokens: 4096`（`model-settings.mjs:187-212`）。
  - 网关只引入 pi 的 `openai-completions`（`gateway.mjs:2`），只放行 `${baseUrl}/chat/completions`（`gateway.mjs:146`、`:168`），鉴权固定 `Authorization: Bearer`（`gateway.mjs:169-171`）。
  - 模型发现固定读 `${baseUrl}/models`，按 OpenAI 的 `{ data: [{ id }] }` 解析（`gateway.mjs:26`、`:84-97`）。
  - 推理档位按 Chat Completions 的字段设计：`thinkingFormat`、`reasoning_effort`、DeepSeek 的 `thinking.type`（`model-library.mjs:168-196`、`:384-411`，规格「推理档位与「关闭思考」的请求字段」）。
- 所有模型请求都经 Main 的同一个网关：对话与子代理（`main.mjs:1476`）、自动标题（`main.mjs:3666`），重试、空闲超时、失败分类、用量记账都在 `openModelStream` 里（`gateway.mjs:115-280`）。
- 服务商设置（`index.html:457-518`、`renderer.js:2660-2720`）：每个服务商一个名称、一个 Base URL（含 `/v1` 这类路径）、一个可选 Key 和若干模型；服务商行第二行显示「地址 · N 个模型 · Key 状态」（`renderer.js:2709-2714`）。保存格式为 `model.json` version 2（`model-library.mjs:124-145`）。
- pi-ai 1.6.0 已有三种接口的实现，桌面端还没接：
  - `api/anthropic-messages`、`api/google-generative-ai`、`api/openai-responses`，都支持注入 `fetch`，用量、思考、工具调用、图片转换由 pi 处理。
  - 三者对 Base URL 的写法不同：Anthropic SDK 自己拼 `/v1/messages`，地址不含 `/v1`；Gemini 地址要含 `/v1beta`；Responses 与 Chat Completions 一样含 `/v1`。`flower-providers` 曾因此踩坑（`archive/2026-05/05-19-flower-providers-wire-llm-gateway/research/ac7-streaming-compat.md`）。
  - 鉴权头不同：Anthropic 为 `x-api-key`，Gemini 为 `x-goog-api-key`，OpenAI 为 `Authorization: Bearer`。
  - pi 目录里有官方模型的接口、地址、输出上限、思考档位映射（如 `claude-fable-5-1` 的 `forceAdaptiveThinking`、输出上限 128000），可作为识别依据。
- 用户常用的网关（havefun）在同一个根地址下同时提供四种接口：`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1beta/models/...`（同上研究记录）。
- 输出上限：pi 在调用方不传 `maxTokens` 时按模型描述的 `maxTokens` 发送（`simple-options.js` `buildBaseOptions`），桌面端写死 4096，所以现在每次对话都带 `max_completion_tokens: 4096`（2026-12-11 用 `openModelStream` 实测）。推理模型的思考也算在里面。pi 目录里 `claude-sonnet-5-5`、`gpt-5.2` 为 128000，`gemini-2.5-pro` 为 65536，`deepseek-v4-pro` 为 384000。Anthropic 接口必须带 `max_tokens`，思考预算也要小于它。

## Decisions（2026-12-11 用户确认）

- D1 接口按服务商选：每个服务商选一种接口，其下模型都走它。网关同时提供多种接口时，按接口各加一个服务商，Key 各填一次。
- D2 添加服务商：连接表单加「接口类型」下拉，默认 OpenAI 兼容（Chat Completions）。填入官方地址时自动切到对应接口，Base URL 的占位提示随接口变化，不增加页面步骤。
- D3 「文件面板增强」留在第二组，本任务之后做（父任务待确认事项已定）。
- D4 输出上限：所有接口（含现有 Chat Completions）按模型目录自动识别，模型编辑页可手动填写；目录不认识的模型仍为 4096。接受的风险：经网关时网关实际上限低于目录值会被拒，用户需手动调小。
- D5 已有服务商升级后一律按 Chat Completions 工作，`api.openai.com` 也不自动改 Responses；编辑时可改接口类型。

## Requirements

- R1 接口类型（D1、D2、D5）
  - 「接口类型」四选一：OpenAI 兼容（Chat Completions）、OpenAI Responses、Anthropic Messages、Google Gemini。新建默认 Chat Completions；已有服务商没有该字段，按 Chat Completions 处理，`model.json` 不迁移。
  - Base URL 按各接口的习惯填写：Chat Completions 与 Responses 含 `/v1` 这类路径；Anthropic 填根地址（与 Claude Code 的 `ANTHROPIC_BASE_URL` 相同），带 `/v1` 也接受；Gemini 填根地址或带 `/v1beta`。占位提示随接口变化。
  - 本次打开的表单里没手动改过接口时，输入地址后自动切换：`api.anthropic.com` 或路径中有 `anthropic` 段 → Anthropic；`generativelanguage.googleapis.com` → Gemini；`api.openai.com` → Responses。打开表单本身不改接口。
  - 编辑已有服务商可改接口；地址不变时 Key 保留。
  - 服务商行第二行在非 Chat Completions 时前缀接口名，诊断信息写明接口。
- R2 请求
  - 对话、子代理、侧边追问、自动标题、压缩摘要都按服务商的接口发送。
  - 流式正文、思考预览、工具调用与审批、图片输入、用量与费用、上下文超长识别、自动重试与空闲超时、失败分类与 Chat Completions 一致。
  - 只放行该接口的请求地址。鉴权按接口：Anthropic 用 `x-api-key`，Gemini 用 `x-goog-api-key`，Responses 用 Bearer；非官方地址的 Anthropic 与 Gemini 另带 Bearer。无 Key 的服务不带任何鉴权头。
  - 同一会话中途换到其他接口的服务商后能继续对话，已有的工具调用与思考内容按目标接口转换。
- R3 模型列表：「读取模型列表」按接口读取（Anthropic `GET /v1/models`，Gemini `GET /v1beta/models` 只列能生成内容的模型并去掉 `models/` 前缀，Responses 与 Chat Completions 相同）。失败时仍可手动输入模型名。
- R4 推理档位
  - 「推荐」按 pi 目录中同接口官方服务商的同名模型识别档位（如 `claude-sonnet-5-5`、`gemini-3.1-pro-preview`、`gpt-5.2`）；「手动」「服务默认」不变。
  - 「关闭思考」按接口发送：Anthropic 发 `thinking: { type: "disabled" }`；Gemini 发 `thinkingBudget: 0` 或最低档；Responses 按目录发 `reasoning.effort: "none"` 或不带。
  - 不能关闭思考的 Gemini 模型（如 `gemini-2.5-pro`）不提供「关闭思考」；标题与压缩摘要在这类模型上用最低档。
- R5 输出上限（D4）
  - 模型编辑页「上下文窗口」之后加「输出上限（tokens）」，256–1000000 的整数，留空自动识别；模型行第二行显示「输出 128K」。
  - 每次请求按它发送；对话请求另受运行时既有限制，不超过上下文窗口的五分之一（`agent-runtime` `context-window.ts` 的 `budgets`），如 `gpt-5.2` 的 400K 窗口实际发送 80000。
  - 服务因输出上限过大拒绝（HTTP 400 且说明提到 max_tokens 一类字段）时，失败说明为「输出上限超出模型服务允许的范围，请在模型设置里调小「输出上限」。」，不自动重试。

## Acceptance Criteria

- [ ] AC1 Anthropic：新建服务商时填入 Anthropic 兼容地址，接口自动切到 Anthropic Messages；读取模型列表；对话流式输出并显示思考预览；工具调用经审批后继续；回复卡显示 tokens 与费用。回环服务看到 `…/v1/messages`、`x-api-key` 与正确的 `max_tokens`。
- [ ] AC2 Gemini：同 AC1，请求为 `…/v1beta/models/<模型>:streamGenerateContent?alt=sse`，带 `x-goog-api-key`；`gemini-2.5-pro` 的档位不含「关闭思考」，自动标题照常生成。
- [ ] AC3 Responses：同 AC1，请求为 `…/v1/responses`，带 Bearer 与 `max_output_tokens`；`gpt-5.2` 选「关闭思考」时发 `reasoning.effort: "none"`。
- [ ] AC4 同一会话先用 Chat Completions 调过工具，再依次换到 Anthropic、Gemini、Responses 服务商继续提问，每次都成功，且不回放其他服务的思考签名。
- [ ] AC5 输出上限：目录认识的模型按目录值发送（如 `claude-sonnet-5-5` 为 128000）；手填 8192 后按 8192 发送；清空回到自动识别；回环服务以 400「max_tokens too large」拒绝时显示调小输出上限的说明，且不重试。
- [ ] AC6 升级：用 0.1.11 的资料打开，已有服务商（含 `api.openai.com`）仍为 Chat Completions，编辑页显示该接口，对话照常；请求体除 `max_completion_tokens` 按目录发送外与升级前一致。
- [ ] AC7 失败与地址：三种接口下 429、529 自动重试，401 不重试并提示检查 Key；无 Key 服务不带鉴权头；请求地址与接口不符时拒绝发送。
- [ ] AC8 改接口：把已有服务商从 Chat Completions 改为 Responses，Key 保留，服务声明的档位需重新读取模型列表，离开未保存的修改时确认。
- [ ] AC9 660 像素深色下服务商表单、接口下拉、模型编辑页没有横向溢出。

## Out of Scope

- 用 Claude 或 ChatGPT 账号登录（OAuth 订阅额度）、Azure OpenAI、AWS Bedrock、Google Vertex。
- 一个服务商内按模型选择不同接口（D1）。
- 从 Gemini 模型列表读取上下文窗口与输出上限。
- 路线图第三节的其他子任务。
