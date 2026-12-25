# 推理档位与关闭思考请求字段

## Scenario: 推理档位与「关闭思考」的请求字段

### 1. Scope / Trigger

- 触发：改动 `model-library.mjs` 的 `recommendation`/`capability`/`selection`/`runtimeSelection`、渲染层档位滑杆，或升级 pi-ai。
- 关闭思考没有统一字段，依赖 pi 各接口实现在未传 `reasoning` 时按 `thinkingLevelMap.off` 决定发什么。下表的 `offMethod` 只用于 Chat Completions；其他接口见「其他接口」表与「多协议服务商」场景。

### 2. Signatures

```js
// model-library.mjs
function offMethod(model, fallback) // → "deepseek" | "none" | "omit"，仅 Chat Completions
function nativeModel(service, id) // → 同接口官方目录（anthropicProvider / googleProvider / openaiProvider）的 pi 模型；Chat Completions 恒为空
function nativeLevels(service, native) // → getSupportedThinkingLevels(native)，Gemini 接口上 geminiAlwaysThinks 去掉 "off"
export function setModelEffort(library, effort, catalog) // effort 必须在 available 内，"default" 不再可保存
export function runtimeSelection(service, catalog) // → { model: { thinkingLevelMap, compat: { thinkingFormat } }, reasoning }
```

### 3. Contracts

- `available` 只列能实际发送的档位，顺序为 `off, minimal, low, medium, high, xhigh, max`。pi 目录 `getSupportedThinkingLevels` 含 `off` 即可关闭；`thinkingLevelMap.off === null`（如 claude-opus-5-5、gpt-5、o 系列）不可关闭。
- 默认档：模型条目未选或已失效的 `effort`（含旧文件中的 `"default"`）落到默认档——托管模型条目的 `defaultEffort`（扩展 `provide` 时声明的 `effort`，在 `available` 里才算），否则 `available[0]`，即能关时为 `off`，否则为最低档。`publicService` 带出 `defaultEffort`，输入框的「恢复默认档位」回到它。
- 指定档：`runtimeSelection(service, catalog, wanted)`（主代理给子代理选的档）不改模型条目，按 `available` 就近取：在内原样，否则按上面的顺序取距离最近的一档，一样近取低的；`available` 为空（不支持推理）时不带档位。
- 关闭方式与请求体（`effort === "off"` 时 `reasoning` 为空）：

| `off` | 适用 | `runtimeSelection` 处理 | pi 发出 |
| --- | --- | --- | --- |
| `deepseek` | pi DeepSeek 目录模型，直连或经网关 | `compat.thinkingFormat = "deepseek"`，删除 `thinkingLevelMap.off` | `thinking: { type: "disabled" }` |
| `none` | pi 标 `off: "none"`（gpt-5.1 起），或服务声明、手动档位含关闭的非 DeepSeek 模型 | `thinkingLevelMap.off = "none"` | `reasoning_effort: "none"` |
| `omit` | pi 可关闭但无标准字段（如 claude-sonnet-5） | `thinkingLevelMap.off = null` | 不带推理字段 |

- 其他档位：直连 DeepSeek 全档位用 `deepseek` 格式（`thinking.type=enabled` + `reasoning_effort`）；经网关仍用 `openai` 格式（只发 `reasoning_effort`）。
- 其他接口（`parseModelApi(service.api) !== "openai-completions"`）：`recommendation` 在判断 DeepSeek 直连之前先按接口分支，服务声明（仅 Responses 的模型列表可能带）→ `{ source: "service", off: "none" }`，否则按 `nativeModel` 推荐，查不到或 `reasoning` 为假时为服务默认。`runtimeSelection` 推荐档位沿用原生 `thinkingLevelMap`，手动与服务声明的档位按 `available` 生成，`available` 不含 `off` 时 `map.off = null`；原生条目的 `compat`（去掉 `allowedFallbackModels`）、`promptCache`、`input` 随模型带上。

| 接口 | 关闭时 pi 发出 | 不能关闭的情形 |
| --- | --- | --- |
| `anthropic-messages` | `thinking: { type: "disabled" }`；其他档位按目录为自适应或 `thinking.type: "enabled"` + `budget_tokens`（小于 `max_tokens`） | 目录 `off` 为 `null`（如 claude-sonnet-5-5，推荐「低 · 中 · 高 · 很高 · 最高」） |
| `google-generative-ai` | `generationConfig.thinkingConfig: { thinkingBudget: 0 }` | gemini-3.1-pro-preview 等目录不含 `off`；`gemini-2.5-pro` 目录含 `off` 但服务拒绝 0，由 `geminiAlwaysThinks` 去掉 |
| `openai-responses` | 目录 `off: "none"`（gpt-5.2）发 `reasoning: { effort: "none" }`，否则不带 | 目录 `off` 为 `null` |

- 不带档位的请求（自动标题、压缩摘要的 `reasoningOff`）在 Gemini 接口上：模型 `reasoning` 为真且 `getSupportedThinkingLevels(model)` 不含 `off` 时，网关改用最低档（`gemini-2.5-pro` 为 `thinkingBudget: 128`）。
- 未识别模型（无 pi 条目、无服务声明）`available` 为空，不显示滑杆、不发推理字段。模型编辑页的「服务默认」策略（`mode: "none"`）同样不发送。
- 渲染层：`effortNames.off` 为「关闭思考」；输入框模型按钮在 `off` 时不显示档位文字；只有一个档位时不显示滑杆页。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `setModelEffort` 传入不在 `available` 的档位（含 `"default"`） | 抛「当前模型不支持此推理档位。」 |
| 服务目录声明了档位但不含关闭，模型是 DeepSeek | 补上 `off`（DeepSeek 目录只列思考开启时的 effort） |
| 换 Key 或地址后，自动档位条目被重置为 `"default"` | 重新确认后落到最左档 |
| 「添加服务商」表单尚未保存（服务只有 `api`、没有 `baseUrl`），模型为 DeepSeek，接口非 Chat Completions | 返回 `{ source: "default", levels: [] }`；不得先调 `deepSeekDirect`（`new URL(undefined)` 抛错） |
| Gemini 接口请求 `gpt-5.2` 等其他接口的目录模型 | 不跨接口识别，按服务默认 |

### 5. Scenarios and Examples

- Normal：deepseek-flash 经网关、未选档位 → 默认「关闭思考」，请求体只有 `thinking: { type: "disabled" }`；切到「低」→ `reasoning_effort: "low"`，无 `thinking`。
- Normal（其他接口）：Gemini 接口的 gemini-2.5-flash 未选档位 → `thinkingBudget: 0`；gemini-2.5-pro 推荐「极低 · 低 · 中 · 高」，标题请求用 `thinkingBudget: 128`。
- Base：claude-sonnet-5-5 不可关闭 → 默认 `reasoning_effort: "low"`；gpt-5.2 未选 → `reasoning_effort: "none"`。
- Incorrect use：把关闭思考一律映射为 `thinkingLevelMap.off = "none"`。DeepSeek 不认 `reasoning_effort: "none"`，思考不会关闭。
- Correct handling：按 `offMethod` 区分三种方式；新增模型族时先在 `model-library.test.mjs` 用回环网关确认实际请求体。
- Incorrect use：`recommendation` 先按 `baseUrl` 判断 DeepSeek 直连再看接口。添加服务商表单里改了接口、地址还没保存时，Main 的 `model-effort-preset` 传入的服务没有 `baseUrl`，选 `deepseek-v4-pro` 会抛错，推荐区显示失败。
- Correct handling：非 Chat Completions 分支放在最前；DeepSeek 的 `thinking.type` 只属于 Chat Completions。

### 6. Tests Required

- `testing/model-library.test.mjs`：经锁定 pi 与 `mock-model.mjs` 断言请求体中 `reasoning_effort`、`thinking` 的有无与取值，覆盖 DeepSeek 直连/网关、gpt-5.2、claude-sonnet-5（omit）、claude-sonnet-5-5（不可关闭）、未识别模型、`"default"` 被拒。
- `testing/multi-protocol.test.mjs`「推理档位」：各接口推荐档位（含 `{ api: "anthropic-messages" }` + `deepseek-v4-pro` 为服务默认、Gemini 不识别 gpt），经 `mock-protocols.mjs` 断言三种接口的关闭字段、gemini-2.5-pro 摘要 `thinkingBudget: 128`、未识别 Anthropic 模型手动档位的 `budget_tokens < max_tokens`。
- Windows：`verify-model-suite-windows.mjs`、`verify-model-presets-windows.mjs` 断言推荐档位文案（如「关闭思考 · 低 · 高 · 最高」）、滑杆 `aria-valuetext` 与回环请求字段；推荐档位变化时必须同步这两个脚本。

---
