# Brief — 多协议服务商

## Goal

- 让服务商除了 OpenAI 兼容的 Chat Completions，还能选 Anthropic Messages、Google Gemini、OpenAI Responses，用官方 Key 或支持这些接口的网关直接使用 Claude、Gemini、GPT 的原生思考档位、工具调用、图片与缓存计费。

## Scope

- 服务商连接表单的「接口类型」下拉、按地址自动识别、随接口变化的 Base URL 提示；服务商行与诊断信息写明接口。
- 网关按接口发送对话、子代理、侧边追问、自动标题、压缩摘要，按接口放行地址、写鉴权头。
- 「读取模型列表」按接口读取。
- 推理档位按接口识别与发送，含「关闭思考」。
- 模型编辑页的「输出上限」：所有接口按目录自动识别，可手填；输出上限被拒时的失败说明。
- 新的回环测试替身、Linux 与 Windows 验收；规格更新。

## Non-Goals

- Claude 或 ChatGPT 账号登录（OAuth 订阅额度）、Azure OpenAI、AWS Bedrock、Google Vertex。
- 一个服务商内按模型选不同接口：同一网关的多种接口要按接口各加一个服务商，Key 各填一次。
- 从 Gemini 模型列表读取上下文窗口与输出上限。

## Technical Overview

- pi-ai 1.6.0 已有三种接口的 `streamSimple`，不升级；桌面端网关按服务商的 `api` 选用，继续掌握重试、空闲超时、用量记账和失败分类。
- 用户填的 Base URL 原样保存，发送时按接口换算：Anthropic 去掉末尾 `/v1`，Gemini 没有版本段时补 `/v1beta`。网关只放行该接口的一个请求路径（Anthropic `…/v1/messages?beta=true`，Gemini `…:streamGenerateContent?alt=sse`，Responses `…/v1/responses`），先清掉 SDK 写入的鉴权头再按接口写入。
- `model.json` 仍为 version 2：服务加可选 `api`（缺省即 Chat Completions，写盘时省略），模型加可选 `maxTokens`。
- 非 Chat Completions 的模型按同接口的官方 pi 目录识别思考档位与请求兼容项；`provider` 按服务区分，换服务商后不回放旧服务的思考签名。

## Context & Decisions

- 现在只有 Chat Completions：模型描述写死 `openai-completions`，网关只放行 `/chat/completions` 并固定 Bearer 鉴权（`model-settings.mjs:187-212`、`gateway.mjs:146-171`）。
- **【关键决定】接口按服务商选。同一网关提供多种接口时，要按接口各加一个服务商，Key 各填一次；设置页结构和已有服务商不用迁移。**
- **【关键决定】「接口类型」下拉默认 Chat Completions；填入 `api.anthropic.com`、`generativelanguage.googleapis.com`、`api.openai.com` 或带 `anthropic` 路径段的地址时自动切换，但只在本次表单没手动改过接口时生效。打开已有服务商不会改动接口。**
- **【关键决定】输出上限对所有接口一起改：目录认识的模型从 4096 改为目录值，如 `claude-sonnet-5-5` 128000、`deepseek-v4-pro` 384000；不认识的仍为 4096；可在模型编辑页手填。**
- **【重要限制】网关的实际输出上限低于目录值时，升级后这类模型的请求会被拒（HTTP 400）。界面会提示「在模型设置里调小「输出上限」」，需要用户手动改。**
- **【关键决定】已有服务商升级后一律按 Chat Completions 工作，`api.openai.com` 也不自动改用 Responses；想用 Responses 在编辑页改接口。**
- **【重要限制】Anthropic、Gemini 的非官方地址会同时带上 `x-api-key` 或 `x-goog-api-key` 和 Bearer，以兼容国内服务商按 Bearer 鉴权的写法；官方地址只带官方要求的头。**
- `gemini-2.5-pro` 在 pi 目录里标为可关闭思考，但 Gemini 实际不接受；它不提供「关闭思考」，标题和压缩摘要改用最低档。
- 「文件面板增强」留在第二组，本任务之后做（父任务已更新）。

## Risks

- **【交付风险】Anthropic、Gemini、OpenAI 官方与国内兼容地址的真实鉴权和字段兼容，验收里只能用回环服务模拟，需要上线后用真实 Key 验证。**
- 网关是所有模型请求的入口：Chat Completions 的请求体除 `max_completion_tokens` 外必须与改动前一致，由测试逐字核对。
- 回退到旧版本时，带 `api` 的服务商会按 Chat Completions 发送而失败，需要用户改回或删除。

## Acceptance

- Anthropic、Gemini、Responses 三种服务商各自能自动识别接口、读取模型列表，对话中流式输出、显示思考预览，工具调用审批后继续，回复卡显示 tokens 与费用；回环服务看到正确的路径、鉴权头和输出上限字段。
- `gpt-5.2` 关闭思考时发 `reasoning.effort: "none"`；`gemini-2.5-pro` 不提供「关闭思考」，自动标题照常生成。
- 同一会话先用 Chat Completions 调用工具，再依次换到三种接口的服务商继续，每次都成功。
- 输出上限：目录值、手填、清空恢复自动都按预期发送；被拒时显示调小提示，不重试。
- 用 0.1.11 的资料升级后，已有服务商仍为 Chat Completions 并照常对话；三种接口下 429、529 自动重试，401 不重试；无 Key 不带鉴权头；地址不符拒绝发送。
- 改接口保留 Key，需要重新读取模型列表；有未保存修改时离开会确认；660 像素深色下没有横向溢出。

## Next Step

- 从 `model-settings.mjs` 的接口、地址换算与输出上限识别开始实现。
