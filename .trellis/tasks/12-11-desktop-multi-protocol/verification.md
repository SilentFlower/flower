# 验证记录：多协议服务商

## 候选包

- `mp-candidate-1`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/mp-candidate-1 --version 0.1.12`。
  - ASAR SHA-256 `d113c79a8a57f87520d5969d50cb4f176fb8a6a73180bb0bfa1299f6e47bba16`，180,919,653 字节，比改动前的 `sk-candidate-3`（180,902,157 字节）多约 17 KB。
  - ASAR 内已有 `@anthropic-ai/sdk`、`@google/genai`、pi 的 `anthropic-messages`、`google-generative-ai`、`openai-responses` 适配器与 `ui/model-apis.mjs`；网关按接口懒加载适配器，Windows 上三种接口均实际发出请求。
  - 打包后业务代码未再改动，之后只改了验收脚本与任务文档。版本号 0.1.12 仅用于本地验收。

## Linux

- `npm test -w @flower-ai/flower-desktop`：325 项，323 通过，2 项 Windows 专用跳过。
  - 新增 `testing/multi-protocol.test.mjs` 7 项（经 `testing/mock-protocols.mjs` 回环服务）：
    - 接口按服务保存，缺省不写盘，`sdkBaseUrl` 各写法，`guessModelApi`，无效值拒绝，改接口保留 Key 并重读服务声明。
    - 输出上限：目录取保守值、手填优先、清空回到自动识别。Chat Completions 请求体与改动前的网关（`git show HEAD:` 副本）逐字对照，只有 `max_completion_tokens` 不同：`claude-sonnet-5-5` 与 `gpt-5.2` 4096 → 128000，`deepseek-v4-pro` 4096 → 384000，未识别模型仍为 4096。
    - 三种接口的流式思考、正文、工具调用回合与用量费用；请求路径与查询串（`/v1/messages?beta=true`、`:streamGenerateContent?alt=sse`、`/v1/responses`）、鉴权头、输出上限字段。
    - 推理档位按同接口官方目录推荐；关闭思考：Anthropic `thinking: { type: "disabled" }`、Gemini `thinkingBudget: 0`、Responses `reasoning.effort: "none"`；`gemini-2.5-pro` 不能关闭，用最低档（budget 128）。
    - 鉴权：官方地址只带官方密钥头，其他地址另带 Bearer，无 Key 不带任何鉴权；模型列表按接口读取（Gemini 只列 `generateContent` 并去掉 `models/`）。
    - 429、529 自动重试，401 不重试，400「max_tokens …」给出调小输出上限的说明且不重试，接口或地址不符拒绝发送。
    - Chat Completions 的工具与思考历史换到三种接口继续；换到同接口的另一服务不回放旧签名。
  - 新增 `testing/multi-protocol-host.test.mjs` 1 项，经真实 Main、preload、worker：
    - 0.1.11 格式（无 `api` 字段）的服务仍按 Chat Completions 应答。
    - 新建 Anthropic 服务商、读取模型列表、`read_text_file` 工具回合、自动标题走 Anthropic 且带 `x-api-key`。
    - 同一会话换到 Gemini 继续，带工具结果、不带 Anthropic 签名；手动压缩的摘要用最低档 `thinkingBudget: 128`。
    - 重启后三个服务商的接口不变。
- AC 在 Linux 上的覆盖：AC4 的「Chat Completions 调过工具再换到三种接口」与 AC7（429、529 重试，401 不重试，无 Key 不带鉴权，地址或接口不符拒绝）由 `multi-protocol.test.mjs` 覆盖；AC2 中 `gemini-2.5-pro` 的标题与摘要请求不带档位时用最低档，由同一文件在网关层断言（Windows 上的会话标题已由 Anthropic 生成）。
- 第一次全量运行时 `usage.test.mjs` 的「终态恰好记一次用量」1 项失败；单独运行与之后两次全量运行都通过，判为整套并发时的计时偶发，与本改动无关。
- Check-All 修复（CHK-001）：`recommendation` 先按接口分支，再按地址判断 DeepSeek 直连，添加服务商表单里尚未保存的新服务（只带接口、没有地址）不再抛错；`multi-protocol.test.mjs` 的推理档位用例补断言 `describeEffortPreset({ api: "anthropic-messages" }, "deepseek-v4-pro")` 为服务默认。
  - 修复后全量运行三次：第一次 `usage.test.mjs`「终态恰好记一次用量」失败，第二次 `gateway-retry.test.mjs`「持续输出的长回复按空闲计时…」失败（500 毫秒空闲上限、100 毫秒分片），各自单独连跑 3～4 次都通过，第三次全量 325 项、323 通过、2 项跳过。判为整套并发时的计时偶发。
  - 只改 Main 侧纯函数，Windows 新验收不涉及该表单分支，未重新打包。
- 根目录 `npm run build && npm run typecheck`：通过（修复后重跑）。
- `npx biome check apps/desktop`：通过。
- `git diff --check`：通过。

## Windows（私有桌面，`mp-candidate-1`）

新验收脚本 `verify-multi-protocol-windows.mjs`：通过（`D:\FlowerSidebar-QA\mp5-multi-protocol`，结论在 `多协议服务商验收.json`）。三种接口全部由回环服务应答，不使用真实 Key。

| 验收标准 | 结论 | 证据 |
| --- | --- | --- |
| AC6 升级 | 改动前的 `sk-candidate-3` 建「本机回环」与「OpenAI 官方」（`api.openai.com`）两个服务商并对话；新候选包打开后两者仍为 Chat Completions，编辑页显示该接口，对话照常，请求字段与升级前相同 | `01-升级后的旧服务商.png` |
| AC1–AC3 地址自动识别（R1、D2） | Anthropic 官方与 anthropic 路径段、Gemini、OpenAI 官方地址自动切换接口并换上地址示例，其他地址回到 Chat Completions；手动选过后不再切换 | `02-接口类型下拉.png` |
| AC1 Anthropic | 地址自动识别为 Anthropic Messages；「添加模型」经 `GET /v1/models` 读取列表，已添加的停用；对话记下思考，`run_command` 经审批后继续，回复显示「38 tokens · $0.0002」；请求为 `/v1/messages?beta=true`、`x-api-key`、`max_tokens` 128000；自动标题同样走 Anthropic | `03-Anthropic-模型列表.png`、`04-Anthropic-命令审批.png`、`05-Anthropic-回复.png` |
| AC2 Gemini、AC4 换服务商 | 手动选接口后推荐档位为「极低 · 低 · 中 · 高」（不能关闭思考）；同一会话从 Anthropic 换到 Gemini 继续，带上工具历史、不回放 Anthropic 签名；请求带 `?alt=sse` 与 `x-goog-api-key`；手动压缩的摘要用最低档 | 阶段 4 |
| AC3 Responses | 手动选接口，`gpt-5.2` 默认「关闭思考」发 `reasoning.effort: "none"`，Bearer 鉴权，同一会话继续成功 | 阶段 5 |
| AC8 改接口 | `api.openai.com` 的服务商改为 Responses 后 Key 保留、`model.json` 写入 `openai-responses`；有未保存修改时切栏目先确认 | `06-改接口后的服务商.png` |
| AC5 输出上限 | 模型编辑页占位「留空自动识别（128000）」；手填 8192 后模型行显示「输出 8.2K」并按 8192 发送；回环服务以 400「max_tokens: 8192 > 4096 …」拒绝时显示「输出上限超出模型服务允许的范围，请在模型设置里调小「输出上限」。」，只请求一次 | `07-输出上限被拒.png` |
| AC9 深色与窄窗 | 660 像素深色下服务商列表、接口下拉与模型编辑页没有横向溢出 | `08`～`10` |

- Responses 阶段实际发送 `max_output_tokens` 80000：目录值 128000，对话请求另受运行时 `budgets` 限制为上下文窗口（400K）的五分之一。这是改动前就有的运行时规则，已补进 PRD R5 与设计。
- `mp1`～`mp4` 失败在脚本：
  - `mp1`：「读取模型列表」只在「添加模型」里，服务商编辑页不显示。改为「添加模型」读取；阶段 6 去掉对隐藏控件的断言。
  - `mp2`：Responses 的输出上限按 128000 断言，实际受上面的五分之一限制。
  - `mp3`：直接调 `chooseModelService` 不会重绘已打开的总览，改为点「设为当前」。
  - `mp4`：8192 的显示与上下文窗口用同一格式，为「8.2K」。
  - 改脚本后 `mp5` 通过。

### 回归（`mp6-*`，补跑 `mp7-*`）

| 脚本 | 结论 | 说明 |
| --- | --- | --- |
| `verify-model-suite-windows.mjs` | 通过 | |
| `verify-model-presets-windows.mjs` | 通过 | 15 次 Chat Completions 请求；`savedModels` 同 `context`、`pricing` 一起去掉只用于展示的 `output` |
| `verify-model-catalog-restart-windows.mjs` | `:124` 失败，既有漂移 | 换 Key 后重新读取模型列表，档位为 `low` 而不是 `default`。改动前的 `sk-candidate-3` 上同样失败（`mp7base-model-catalog-restart`），与「用量与费用」记录的漂移相同：未选档位落到最左档后脚本断言没有更新 |
| `verify-model-reliability-windows.mjs` | 通过（`mp7`） | `mp6` 漏传 `--tls`，按用法补 `--tls D:\FlowerReliability-QA\tls` 后通过 |
| `verify-settings-pages-windows.mjs` | 通过 | 17 步 |
| `verify-diagnostics-windows.mjs` | 通过 | |
| `verify-usage-windows.mjs` | 通过 | |
| `verify-windows.mjs` | 通过 | |

## 上线后验证

- 真实服务（Anthropic、Gemini、OpenAI 官方与 DeepSeek、Kimi、智谱等的 Anthropic 兼容地址）的鉴权与字段兼容只用回环服务验证过，需要上线后用真实 Key 各跑一轮对话与工具调用。
- 经网关时网关的实际输出上限可能低于目录值（D4 接受的风险）：出现「输出上限超出…」说明时按提示在模型设置里调小。
