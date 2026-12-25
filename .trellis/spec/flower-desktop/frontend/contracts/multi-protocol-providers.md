# 多协议服务商接口与鉴权

## Scenario: 多协议服务商：接口、地址、鉴权与输出上限

### 1. Scope / Trigger

- 触发：改动 `ui/model-apis.mjs`、`model-settings.mjs` 的 `modelApis`/`parseModelApi`/`sdkBaseUrl`/`describeMaxTokens`/`parseMaxTokens`/`describeModel`，`gateway.mjs` 的 `adapters`/`authorize`/`requestTarget`/`listAvailableModels`，`model-library.mjs` 中与 `api`、`maxTokens` 有关的读写，Main 的 `catalogFor` 与 `model-effort-preset`，服务商表单的 `#service-api`、模型编辑页的 `#max-tokens`，或升级 pi-ai。
- 每个服务商选一种接口，其下模型都走它；对话、子代理、侧边追问、自动标题、压缩摘要都经同一个 `openModelStream`，重试、空闲超时、失败分类与用量记账不分接口。推理档位的请求字段见「推理档位与「关闭思考」的请求字段」。

### 2. Signatures

```js
// ui/model-apis.mjs：Main 直接导入；渲染层由 index.html 的 <script type="module"> 加载，挂到 window.flowerModelApis
export const modelApiNames // { "openai-completions": "OpenAI 兼容（Chat Completions）", "openai-responses", "anthropic-messages", "google-generative-ai" }，首项为缺省
export function guessModelApi(value) // → api | undefined
// model-settings.mjs
export const modelApis = Object.keys(modelApiNames)
export function parseModelApi(value) // 空 → "openai-completions"
export function sdkBaseUrl(api, baseUrl) // → 传给 pi 的地址
export function parseMaxTokens(value) // "" / undefined → undefined（自动识别）
export function describeMaxTokens(model) // model = { id, catalog?, maxTokens? } → { limit, source: "custom" | "catalog" | "fallback" }
export function describeModel(config) // → { api, provider, baseUrl: sdkBaseUrl(api, config.baseUrl), contextWindow, maxTokens, ... }
// gateway.mjs
const adapters // api → () => import("@earendil-works/pi-ai/api/<api>")，首次用到时才加载
function authorize(headers, settings) // 就地改写请求头
function requestTarget(settings) // → (url: URL) => boolean
// preload → Main
modelEffortPreset(service, model, api) // invoke("model-effort-preset", service, model, api)；service 为已保存服务的 ID，新服务或新地址传 ""
saveModel({ serviceId, revision, name, api, baseUrl, modelId, ..., capability: { mode, contextWindow, maxTokens, price, levels } }) // 服务商编辑页 capability 为空
```

### 3. Contracts

- `model.json`（version 2 不变）：`services[].api` 只在非 Chat Completions 时写入；0.1.11 的文件没有该字段，按 Chat Completions 读取，不迁移，`api.openai.com` 也不自动改为 Responses。`models[].maxTokens` 只在手填时写入。`publicService` 返回解析后的 `api` 与每个模型的 `output = describeMaxTokens(...)`，`output` 与 `context`、`pricing` 一样只用于展示，不写盘。
- 地址与请求：

| `api` | 用户填写 | `sdkBaseUrl` | 对话请求（`requestTarget` 只放行这一条） | 模型列表 |
| --- | --- | --- | --- | --- |
| `openai-completions` | 含 `/v1` | 原样 | `${base}/chat/completions`，无查询串 | `${base}/models`，`data[].id` |
| `openai-responses` | 含 `/v1` | 原样 | `${base}/responses`，无查询串 | 同上 |
| `anthropic-messages` | 根地址，带 `/v1` 也接受 | 去掉末尾 `/v1`（SDK 自拼 `/v1/messages`） | `${base}/v1/messages`，查询串为空或 `?beta=true` | `${base}/v1/models?limit=1000`，带 `anthropic-version: 2023-06-01`，`data[].id` |
| `google-generative-ai` | 根地址或带 `/v1beta` | 末尾不是 `/v1`、`/v1beta`、`/v1alpha` 时补 `/v1beta` | `${base}/models/<modelId>:streamGenerateContent?alt=sse` | `${base}/models?pageSize=1000`，只取 `supportedGenerationMethods` 含 `generateContent` 的，`name` 去掉 `models/` |

- 鉴权（`authorize`，模型列表与对话共用）：先删除 `authorization`、`x-api-key`、`x-goog-api-key`；无 Key 到此为止，不带任何鉴权头。Anthropic 设 `x-api-key`，Gemini 设 `x-goog-api-key`；只有官方主机（`api.anthropic.com`、`generativelanguage.googleapis.com`）只带这一个，其他地址另带 `Authorization: Bearer`（国内 Anthropic 兼容地址多按 Bearer 鉴权）。两种 OpenAI 接口只带 Bearer。
- `describeModel` 的 `provider`：Chat Completions 为 `"flower-local"`（已有会话按同一模型续接）；其他接口为 `` `flower-${service.id}` ``。pi 只在 `provider`、`api`、模型都相同时回放思考签名，换服务后旧签名不会发给新服务；跨接口续接由 pi 转换工具调用与思考内容。
- 输出上限：`describeMaxTokens` 手填优先；否则按 `catalogIdOf(model)`（托管模型声明的 `catalog`，否则已知别名）取 pi 目录的 `maxTokens`，未限定 ID 在多个服务商标值不同时取最小值（`describeContextWindow` 同理）；目录没有为 4096（如 `claude-sonnet-5-5`、`gpt-5.2` 128000，`deepseek-v4-pro` 384000）。网关按 `min(请求的 maxTokens, model.maxTokens)` 发送；对话请求的 `maxTokens` 由运行时 `budgets` 给出，不超过上下文窗口的五分之一，所以 `gpt-5.2`（400K 窗口）实际发 80000，`claude-sonnet-5-5`（1M 窗口）发 128000。
- `openModelStream` 发送前核对 `model.api === parseModelApi(settings.api)`、`model.baseUrl === sdkBaseUrl(api, settings.baseUrl)`、`model.id === settings.modelId`。
- Main：`catalogFor(service)` 只在 `baseUrl`、`encryptedKey`、`api` 都与读取时相同时返回服务声明的档位。`model-effort-preset(id, value, api)`：`api` 缺省或与已保存相同时按已保存服务推荐；不同时按 `{ ...configured, api, verifiedEffort: undefined }` 与空目录推荐。
- `updateService`：`api` 缺省沿用原值；地址不变时保留 Key；接口变化时与换凭据一样丢弃 `verifiedEffort`，自动档位条目重置为 `"default"`。
- 服务商表单：「接口类型」`#service-api` 在 Base URL 之前，用 `flowerSelect.mirror`；Base URL 占位随接口变化。本次打开后没手动改过接口（`apiTouched`）时，地址变为另一类可识别的服务（`guessModelApi` 结果与原地址的不同）才自动切换，否则回到打开时的接口。`editorFields` 含接口与输出上限，未保存的修改离开前确认。「读取模型列表」只在「添加模型」的编辑器里，新服务、新地址或改了接口未保存时停用，说明依次为「保存服务后可读取模型列表。」「保存新地址后可读取模型列表。」「保存接口类型后可读取模型列表。」。
- 展示：服务商行第二行非 Chat Completions 时前缀简称（`Responses · `、`Anthropic · `、`Gemini · `）；模型行第二行为「上下文 … · 输出 128K · 推理 …」（`compactTokens`，8192 显示为「8.2K」）；`#max-tokens` 占位为「留空自动识别（<自动值>）」；诊断信息每个服务写明「接口 <完整名称>」与「输出上限 <值|按预设>」。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `api` 不在 `modelApis` | 抛「接口类型无效。」 |
| 输出上限不是 256～1000000 的整数 | 抛「输出上限须为 256 到 1000000 之间的整数。」 |
| 模型描述与服务的接口、地址或模型 ID 不一致（设置刚被改动） | `openModelStream` 抛「请先配置模型。」，不发送 |
| pi 请求的地址不是 `requestTarget` 给出的那一条 | 抛「已拒绝不匹配的模型请求地址。」 |
| 400 且原文提到 `max_tokens` 一类字段 | `output-limit`，不重试，说明指向「输出上限」（见「模型请求重试、空闲超时与失败分类」） |
| 已有服务改接口、地址不变 | Key 保留，服务声明的档位需重新读取模型列表 |
| Gemini 模型列表项没有 `generateContent` | 不列出 |
| 模型不在目录、未手填 | `maxTokens` 4096，模型行「输出 4.1K」 |

### 5. Scenarios and Examples

- Normal：填入 `https://api.deepseek.com/anthropic`，接口自动切到 Anthropic Messages；对话请求 `https://api.deepseek.com/anthropic/v1/messages?beta=true`，带 `x-api-key` 与 Bearer、`max_tokens` 按目录。
- Base：0.1.11 的资料打开，服务没有 `api`，仍为 Chat Completions、`provider: "flower-local"`；请求体与升级前相比只有 `max_completion_tokens` 从 4096 变为目录值。
- Incorrect use：把用户填的 Anthropic 地址 `https://api.anthropic.com/v1` 原样交给 SDK，请求变成 `/v1/v1/messages`。
- Correct handling：一律经 `sdkBaseUrl` 换算，`describeModel`、`requestTarget`、`listAvailableModels` 与 `openModelStream` 的核对用同一个结果。
- Incorrect use：所有接口都用 `provider: "flower-local"`。同一会话从一个 Anthropic 服务换到另一个，pi 会把前一个服务的思考签名发出去，被新服务拒绝。
- Correct handling：非 Chat Completions 的 `provider` 带服务 ID。
- Incorrect use：验收 Responses 时断言 `max_output_tokens` 等于目录值 128000。
- Correct handling：对话请求另受运行时五分之一窗口限制，按 `min(目录值, floor(窗口 / 5))` 断言。

### 6. Tests Required

- `testing/multi-protocol.test.mjs`（经 `testing/mock-protocols.mjs`：一个回环服务按路径前缀 `/anthropic`、`/gemini/v1beta`、`/openai/v1` 提供三种接口，`observations.requests`/`discovery`/`titles` 记录路径、查询串、请求头与请求体，`faults` 按到达顺序消费）：
  - 接口：缺省不写盘，`sdkBaseUrl` 各写法，`guessModelApi`，无效值拒绝，改接口保留 Key 并丢弃服务声明。
  - 输出上限：目录保守值、手填优先、清空回到自动识别；Chat Completions 请求体与改动前的网关（`git show HEAD:` 副本）逐字对照，只有 `max_completion_tokens` 不同。
  - 三种接口：流式思考、正文、工具调用回合，用量带费用，请求路径与查询串、鉴权头、输出上限字段（直接调 `openModelStream`，不经运行时 `budgets`，按目录值：`max_tokens` 128000、`generationConfig.maxOutputTokens` 65536、`max_output_tokens` 128000）。
  - 鉴权：官方地址只带官方密钥头，其他地址另带 Bearer，无 Key 不带鉴权；模型列表路径与 Gemini 的过滤。
  - 换服务商继续：Chat Completions 的工具与思考历史换到三种接口；换到同接口的另一服务不回放旧签名。
- `testing/multi-protocol-host.test.mjs`（真实 Main、preload、worker）：旧格式服务仍为 Chat Completions；Anthropic 服务读取列表、工具回合、自动标题带 `x-api-key`；同一会话换到 Gemini 继续，手动压缩用最低档；重启后接口不变。
- Windows `verify-multi-protocol-windows.mjs`：第四个参数为改动前的 EXE，用于升级、地址自动识别与手动选定后不再切换、三种接口的对话与回环请求、改接口保留 Key 与离开确认、输出上限手填与 400 只请求一次、660 深色无横向溢出。改动模型行或服务商行的文案时，同步 `verify-model-presets-windows.mjs` 的 `savedModels`（去掉 `output`）等回归脚本。
