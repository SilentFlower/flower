# 实施计划：多协议服务商

## 顺序

1. **模型描述** `workbench/model-settings.mjs`
   - 共享模块 `workbench/ui/model-apis.mjs`：`modelApiNames`、`guessModelApi`。
   - `modelApis`（取自 `modelApiNames`）、`parseModelApi`、`sdkBaseUrl`。
   - `parseMaxTokens`、`describeMaxTokens`（与 `describeContextWindow` 共用一次目录遍历）。
   - `describeModel`：按服务的 `api` 写 `api`、`provider`、`baseUrl`、`maxTokens`。
2. **服务库与推理档位** `workbench/model-library.mjs`
   - `restoreService`、`updateService` 读取与校验 `api`；`writeModelLibrary` 省略默认值；`modelRecord` 收 `maxTokens`。
   - 改接口时清空 `verifiedEffort`、复位自动档位；`publicService` 加 `api` 与模型的 `output`。
   - 原生目录：加 `googleProvider`，按接口建 `nativeModels`（anthropic、google、openai 目录中与该接口同 `api` 的条目）。
   - `recommendation`、`capability`、`runtimeSelection` 按接口分支：Chat Completions 不变；其他接口用原生条目的 `thinkingLevelMap`、`compat`、`promptCache`、`input`，不设 `thinkingFormat`；`gemini-2.5-pro` 去掉 `off`。
3. **失败分类** `workbench/model-failure.mjs`：`output-limit` 类别与文案。
4. **网关** `workbench/gateway.mjs`
   - `adapters` 按接口懒加载三种接口的 `streamSimple`；`requestTarget` 生成放行检查，`authorize` 写入鉴权。
   - 一致性校验改为比较 `sdkBaseUrl` 与 `api`；不能关闭思考的 Gemini 模型在 `reasoning` 为空时用最低档。
   - `listAvailableModels` 按接口取地址、鉴权与解析。
5. **Main 与诊断**：`catalogFor` 与 `modelCatalogs` 比较 `api`；`diagnostics.mjs` 服务行写接口与输出上限。
6. **渲染层**
   - `index.html`：在 `renderer.js` 之前以模块脚本加载 `ui/model-apis.mjs`；`#service-api` 下拉、`#max-tokens` 字段与提示。
   - `renderer.js`：
     - 填充与保存时带上 `api`、`maxTokens`；`editorFields` 计入两者。
     - 接口改变时更新 Base URL 占位；记录本次表单是否手动改过接口；地址输入时按 `guessModelApi` 自动切换。
     - `syncSettingsDiscovery` 在接口未保存时停用读取。
     - `providerMeta` 前缀接口短名；`modelMeta` 加「输出 128K」。
   - `renderer.js` 不是模块脚本，经 `window.flowerModelApis` 使用共享的 `guessModelApi` 与接口名称，不另写一份规则。
7. **测试替身** `testing/mock-protocols.mjs`（见设计「测试替身」）。
8. **Linux 测试**
   - 新增 `testing/multi-protocol.test.mjs`，服务库与模型描述部分：
     - `api` 的保存、默认值省略、无效值拒绝；改接口保留 Key 并清空服务声明。
     - `sdkBaseUrl` 各写法；`guessModelApi`。
     - `describeMaxTokens`：手填、目录取最小、兜底 4096。
     - 各接口的推荐档位：`claude-sonnet-5-5`、`claude-sonnet-4-5`、`gemini-2.5-pro`（无关闭）、`gemini-3.1-pro-preview`、`gpt-5.2`、未识别模型。
   - 同一文件经 `mock-protocols.mjs` 覆盖网关：
     - 三种接口的流式正文、思考、工具调用回合与用量费用。
     - 请求路径、查询串、鉴权头（官方与非官方地址、无 Key）、`max_tokens` 类字段与关闭思考的字段。
     - 模型列表解析。
     - 429、529 重试，401 不重试；`output-limit` 说明。
     - 地址不符拒绝；Chat Completions 历史（含工具调用与思考）换到三种接口继续，且不带其他服务的签名。
   - 新增 `testing/multi-protocol-host.test.mjs`：经真实 Main、preload、worker：
     - 保存 Anthropic 服务商并读取模型列表。
     - 一轮带工具调用的对话、自动标题、压缩摘要。
     - 换服务商后同一会话继续。
     - 旧 `model.json` 重启后仍为 Chat Completions。
   - 回归：`gateway-retry.test.mjs`、`usage.test.mjs`、`model-manage.test.mjs`；需要时同步改动 Chat Completions 请求体 `max_completion_tokens` 的断言。
9. **Windows 验收**
   - 新增 `testing/verify-multi-protocol-windows.mjs`：
     - 升级：用改动前的候选包 `sk-candidate-3` 建 Chat Completions 服务商（含 `api.openai.com` 地址的一个，不实际请求），再用新候选包打开。
     - 三种接口各建服务商：自动识别、读取模型列表、对话、思考预览、工具审批、回复卡用量。
     - 改接口与离开确认；输出上限手填与被拒说明。
     - 同一会话换服务商继续；深色与 660 宽截图。
   - 回归：`verify-model-suite-windows.mjs`、`verify-model-presets-windows.mjs`、`verify-model-reliability-windows.mjs`、`verify-model-catalog-restart-windows.mjs`、`verify-settings-pages-windows.mjs`、`verify-diagnostics-windows.mjs`、`verify-windows.mjs`；回归失败先在 `sk-candidate-3` 上复现基线。
10. **规格**：`workbench-contracts.md`：
    - 新增场景「多协议服务商：接口、地址、鉴权与输出上限」，写满六段。
    - 「推理档位与「关闭思考」的请求字段」补非 Chat Completions 的关闭方式。
    - 「模型请求重试、空闲超时与失败分类」补 `output-limit`。
    - 更新 `index.md` 索引。

## 验证命令

```bash
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
# Windows 候选包
npm run package:windows -w @flower-ai/flower-desktop -- /mnt/d/FlowerUpdate-QA-Uxelf2/electron/electron-v45.3.2-win32-x64.zip /mnt/d/FlowerUpdate-QA-Uxelf2/electron/SHASUMS256.txt /mnt/d/FlowerSidebar-QA/mp-candidate-1 --version 0.1.12
```

## 风险点与回滚

- `gateway.mjs` 是所有模型请求的入口：先写完 `multi-protocol.test.mjs` 与 Chat Completions 的回归，再接 Main 与渲染层。
- 输出上限的变化影响所有现有用户：Chat Completions 请求体除 `max_completion_tokens` 外必须与改动前逐字一致，由测试断言。
- 真实服务（Anthropic、Gemini、OpenAI 官方与国内兼容地址）的鉴权和字段兼容只能在上线后验证；验收全部用回环服务，不使用真实 Key。
- 回滚：业务提交整体回退（见设计「回滚」）。
