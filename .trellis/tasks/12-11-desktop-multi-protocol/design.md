# 设计：多协议服务商

## 边界

- 改动集中在 `apps/desktop/workbench`：`model-settings.mjs`（接口与地址、输出上限、模型描述）、`model-library.mjs`（服务字段、推理档位）、`gateway.mjs`（按接口发送、地址与鉴权、模型发现）、`model-failure.mjs`（输出上限被拒）、`main.mjs`（档位缓存键、诊断）、`diagnostics.mjs`、渲染层设置表单。
- pi-ai 1.6.0 不升级，直接用它的 `api/anthropic-messages`、`api/google-generative-ai`、`api/openai-responses` 的 `streamSimple`。三者都支持注入 `fetch`，重试默认 0 次（`utils/provider-retry.js`），由桌面端网关继续掌握重试与空闲超时。
- Worker、运行时、会话存储不变：它们只转发 pi 事件、按 `model.api` 构造失败消息（`worker.mjs:484`）。

## 数据

`model.json` 仍为 version 2，只加可选字段，旧文件不迁移：

```js
// 服务
{ id, name, baseUrl, api?, modelId, models, encryptedKey?, verifiedEffort? }
// api 缺省即 "openai-completions"；取值 "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai"
// 模型
{ id, mode, levels?, effort, contextWindow?, maxTokens?, price? }
// maxTokens：256–1000000 的整数，缺省按目录自动识别
```

- 写盘时 `api` 为 Chat Completions 则省略，旧版本读取新文件不报错（降级后非 Chat Completions 服务按 Chat Completions 发送会失败，见「回滚」）。
- `publicService` 增加 `api` 与每个模型的 `output`（`describeMaxTokens` 的结果，同 `context`，只用于展示）。

## 接口与地址（`model-settings.mjs`）

```js
export const modelApis = Object.keys(modelApiNames); // openai-completions、openai-responses、anthropic-messages、google-generative-ai
export function parseModelApi(value)            // 缺省或空为 openai-completions，其他值抛「接口类型无效。」
export function sdkBaseUrl(api, baseUrl)        // 传给 pi 的地址
export function describeMaxTokens(id, override) // → { limit, source: "custom" | "catalog" | "fallback" }
export function parseMaxTokens(value)
```

- 接口名称与按地址推测接口放在共享模块 `workbench/ui/model-apis.mjs`：`modelApiNames`（各接口完整名称，首项为缺省接口）与 `guessModelApi(baseUrl)`（猜不出为 `undefined`）。Main 侧 `model-settings.mjs`、`diagnostics.mjs` 直接导入；渲染层由 `index.html` 以模块脚本加载，经 `window.flowerModelApis` 使用，两边同一份规则，不另写副本。

- 用户填写的 Base URL 原样保存（仍经 `normalizeBaseUrl`），发送时由 `sdkBaseUrl` 换算，避免 `flower-providers` 遇到过的后缀错误：

| 接口 | 用户填写 | 传给 pi | 实际请求 |
| --- | --- | --- | --- |
| Chat Completions | `https://host/v1` | 原样 | `…/v1/chat/completions` |
| Responses | `https://host/v1` | 原样 | `…/v1/responses` |
| Anthropic | `https://host`、`https://host/anthropic`，带 `/v1` 也可 | 去掉末尾 `/v1` | `…/v1/messages`（pi 走 beta 接口，带 `?beta=true`） |
| Gemini | `https://host` 或 `https://host/v1beta` | 末段不是 `v1`、`v1beta`、`v1alpha` 时补 `/v1beta` | `…/v1beta/models/<模型>:streamGenerateContent?alt=sse` |

- `guessModelApi`：主机 `api.anthropic.com` 或路径中有 `anthropic` 段（DeepSeek、Kimi、智谱的 Anthropic 兼容地址）→ Anthropic；`generativelanguage.googleapis.com` → Gemini；`api.openai.com` → Responses；其他为空。
- `describeMaxTokens` 与 `describeContextWindow` 同法：手填优先；否则按 `catalogModelId(id)` 在全部 pi 服务商目录中取最小的 `maxTokens`（同一 ID 各家标值不同时取保守值）；都没有为 4096。它写进模型描述的 `maxTokens`；对话请求再经运行时 `budgets` 取 `min(maxTokens, 上下文窗口 / 5)`，网关按 `Math.min(请求值, model.maxTokens)` 发送。
- `describeModel(config)`：
  - `api` 取服务的接口；`baseUrl` 为 `sdkBaseUrl(api, config.baseUrl)`；`maxTokens` 为 `describeMaxTokens` 的结果。
  - `provider`：Chat Completions 仍为 `flower-local`，保证已有会话历史仍被 pi 视为同一模型；其他接口为 `flower-<服务 ID>`。pi 只在服务商与接口、模型都相同时回放思考签名、Responses 的 reasoning 条目和 Gemini 的 thoughtSignature（`transform-messages.js:87`），换服务商后这些签名对新服务无效，按不同模型处理才不会被拒。也避开 pi 只对 `anthropic`、`openai` 等官方名称做的环境凭据与账号登录判断。

## 推理档位（`model-library.mjs`）

- 识别来源按接口分开：
  - Chat Completions：不变（Anthropic、DeepSeek、OpenAI 目录按 ID 识别，DeepSeek 格式与 `offMethod`）。
  - 其他接口：在与之同接口的官方目录中按 `catalogModelId(id)` 找原生条目：Anthropic → `anthropic`，Gemini → `google`，Responses → `openai`。找到时 `levels = getSupportedThinkingLevels(原生条目)`，来源为「内置」。
  - 服务声明（`/models` 的 `effort.supported_levels`）只对 Chat Completions 与 Responses 有效。
- `runtimeSelection` 对非 Chat Completions：
  - 找到原生条目时带上它的 `thinkingLevelMap`、`input`，`compat` 取其中与请求格式相关的项（如 Anthropic 的 `forceAdaptiveThinking`、`supportsTemperature`、`supportsStrictTools`，Responses 的 `supportsStrictMode`），不带 `allowedFallbackModels` 等计费项；`promptCache` 一并带上。
  - 手动档位或未识别模型：`thinkingLevelMap` 由可用档位生成，与 Chat Completions 相同；不设置 `thinkingFormat`（那是 Chat Completions 专用字段）。
  - 「关闭思考」：pi 在未传 `reasoning` 时自行处理：Anthropic 发 `thinking: { type: "disabled" }`；Gemini 发 `thinkingBudget: 0`，或对按档位控制的模型发最低档；Responses 在 `thinkingLevelMap.off` 为 `"none"` 时发 `reasoning.effort: "none"`，否则不带。
- 例外：pi 目录把 `gemini-2.5-pro` 标为可关闭，但 Gemini 不接受它的 `thinkingBudget: 0`。对 Gemini 接口、按预算控制且在 `geminiAlwaysThinks`（目前只有 `gemini-2.5-pro`）中的模型，`available` 去掉 `off`。网关在调用方要求关闭思考（标题、压缩摘要传 `reasoning: undefined`）而模型不能关闭时改用最低档，见下。

## 网关（`gateway.mjs`）

```js
const adapters = { "openai-completions": () => import(…), "openai-responses": …, "anthropic-messages": …, "google-generative-ai": … };
function requestTarget(settings)         // → (url: URL) => boolean，放行检查
function authorize(headers, settings)    // 按接口写入鉴权头（对话与模型列表共用）
export function openModelStream(...)     // 签名不变
export async function listAvailableModels(settings, fetcher, effortCatalog, options) // 签名不变
```

- 发送：按服务的接口在首次请求时懒加载对应适配器的 `streamSimple`（Anthropic 与 Gemini 的 SDK 较大，不拖慢启动）。`settings.baseUrl` 与 `model.baseUrl` 的一致性校验改为比较 `sdkBaseUrl(api, settings.baseUrl)`，并校验 `model.api === parseModelApi(settings.api)`。
- 放行地址：只接受该接口的一个路径（比较 `origin + pathname`），查询串只接受上表所列（Anthropic 为空或 `beta=true`，Gemini 为 `alt=sse`，其他为空），否则抛「已拒绝不匹配的模型请求地址。」。
- 鉴权：fetch 包装先删掉 SDK 写入的 `authorization`、`x-api-key`、`x-goog-api-key`，再按接口写入：

| 接口 | 有 Key | 说明 |
| --- | --- | --- |
| Chat Completions、Responses | `Authorization: Bearer` | 不变 |
| Anthropic | `x-api-key`；非 `api.anthropic.com` 时再加 `Authorization: Bearer` | 国内服务商的 Anthropic 兼容地址多按 `ANTHROPIC_AUTH_TOKEN`（Bearer）鉴权；官方地址只认 `x-api-key` |
| Gemini | `x-goog-api-key`；非 `generativelanguage.googleapis.com` 时再加 `Authorization: Bearer` | Google 官方地址遇到无效的 Bearer 会按 OAuth 处理而拒绝 |

  无 Key 时传 pi 占位 Key（pi 的 Anthropic、Gemini 要求非空），线上不带任何鉴权头。
- 关闭思考但模型不能关：`reasoning === undefined` 且 `api` 为 Gemini 且 `model.thinkingLevelMap?.off === null`（含上面的例外）时，改传 `getSupportedThinkingLevels(model)[0]`。
- 重试、空闲超时、占位事件缓冲、用量回调、上下文超长改写、日志全部沿用；它们只依赖 pi 事件与 HTTP 状态。
- 运行时传来的 `context` 已是 pi 规范化后的会话（系统提示与工具在 system 消息里），三种接口的 `streamSimple` 与 Chat Completions 一样直接使用；测试里构造上下文时先经 `normalizeContext`。
- 2026-12-11 用假 fetch 实测 pi 1.6.0 的实际请求：Anthropic 为 `…/v1/messages?beta=true`，带 `x-api-key` 与 `anthropic-version: 2023-06-01`，且一定带 `max_tokens`；Gemini 为 `…/v1beta/models/<id>:streamGenerateContent?alt=sse`，带 `x-goog-api-key`；Responses 为 `…/v1/responses`，带 Bearer 与 `max_output_tokens`、`store: false`。
- 模型发现：

| 接口 | 请求 | 解析 |
| --- | --- | --- |
| Chat Completions、Responses | `GET {baseUrl}/models`，Bearer | 不变（含 `effort.supported_levels`） |
| Anthropic | `GET {sdkBaseUrl}/v1/models?limit=1000`，鉴权同上，另带 `anthropic-version: 2023-06-01` | `data[].id` |
| Gemini | `GET {sdkBaseUrl}/models?pageSize=1000`，鉴权同上 | `models[]` 中 `supportedGenerationMethods` 含 `generateContent` 的 `name`，去掉 `models/` 前缀 |

  只读第一页；1 MiB、1000 个与 8 秒限时、重试规则、失败文案不变。Anthropic 与 Gemini 不产生服务声明的档位。

## 失败说明（`model-failure.mjs`）

- 新类别 `output-limit`：HTTP 400 且原文匹配 `/max_(completion_|output_)?tokens|maxOutputTokens/i`，文案「输出上限超出模型服务允许的范围，请在模型设置里调小「输出上限」。」，不重试。
- 原因：输出上限改为按目录发送后，经网关时网关的实际上限可能更低（D4 接受的风险），失败要能指向处理办法。

## Main 与诊断

- `catalogFor` 与 `modelCatalogs` 的缓存除地址和加密 Key 外再比较 `api`；`updateService` 改了接口时与改 Key 一样清空 `verifiedEffort`、把自动档位的条目复位为 `default`。地址不变时改接口保留 Key。
- `updateService`、`restoreService` 读取并校验 `api`；`save-model` 透传。
- 诊断文本的服务行加「接口 <名称>」与「输出上限」。

## 渲染层

- `#service-editor` 在 Base URL 之前加「接口类型」原生 `<select id="service-api">`，经 `window.flowerSelect.mirror(by("service-api"), "接口类型")` 显示为统一下拉（与币种 `renderer.js:2545` 相同）：
  - 选项：「OpenAI 兼容（Chat Completions）」「OpenAI Responses」「Anthropic Messages」「Google Gemini」。
  - Base URL 占位随接口：`http://127.0.0.1:11434/v1`、`https://api.openai.com/v1`、`https://api.anthropic.com`、`https://generativelanguage.googleapis.com/v1beta`。
  - 用户在本次打开的表单里没手动改过接口时，Base URL 的 `input` 事件按 `guessModelApi` 自动切换；打开表单本身不触发（D5）。
  - 计入 `editorFields` 与离开确认；`syncSettingsDiscovery` 在接口与已保存的不同时停用「读取模型列表」（与改地址相同，需先保存）。
- 服务商行第二行：非 Chat Completions 时前缀接口短名（「Responses」「Anthropic」「Gemini」），如「Anthropic · api.anthropic.com · 3 个模型 · Key 已保存」。
- 模型编辑：上下文窗口之后加「输出上限（tokens）」`#max-tokens`，留空自动识别，提示当前识别值与来源。模型行第二行为「上下文 1M · 输出 128K · 推理 推荐」。
- 首次设置向导（`settingsEditor === "setup"`）共用同一表单，自动获得接口选择。

## 兼容与升级

- 已有服务商没有 `api` 字段，按 Chat Completions 发送；`api.openai.com` 不自动改 Responses（D5）。
- 唯一的行为变化是输出上限：目录认识的模型（如 `deepseek-v4-pro`、`claude-sonnet-5-5`、`gpt-5.2`）从 4096 改为目录值。超出网关上限时按「输出上限」失败说明处理。
- 旧会话历史的消息带 `provider: "flower-local"`、`api: "openai-completions"`；换到其他接口的服务商时 pi 按不同模型转换（工具调用 ID 规范化、思考转文字），由测试覆盖。

## 测试替身

- 新增 `testing/mock-protocols.mjs`：一个回环服务同时提供
  - `POST /anthropic/v1/messages`（Anthropic SSE：`message_start`、`content_block_*`、`message_delta`、`message_stop`，可含 `thinking` 块与 `tool_use`）、`GET /anthropic/v1/models`；
  - `POST /gemini/v1beta/models/<id>:streamGenerateContent`（`alt=sse`，`candidates[].content.parts` 含文字、`thought`、`functionCall`，带 `usageMetadata`）、`GET /gemini/v1beta/models`；
  - `POST /openai/v1/responses`（`response.created`、`response.output_item.added/done`、`response.output_text.delta`、`response.function_call_arguments.*`、`response.completed` 带 `usage`）、`GET /openai/v1/models`；
  - 记录每次请求的路径、查询串、鉴权头与请求体，支持按顺序消费的故障脚本（状态码、断开），一个工具调用回合，以及标题请求的识别。
- 现有 `mock-model.mjs` 不改，继续覆盖 Chat Completions。

## 回滚

- 业务提交整体回退即可。回退后的版本读取带 `api`、`maxTokens` 的 `model.json` 不报错，但非 Chat Completions 服务按 Chat Completions 发送会失败，需要用户改回或删除这些服务商；输出上限回到 4096。
