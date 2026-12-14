# 实施计划：Desktop 联网

## 步骤

1. 依赖与正文提取
   - `apps/desktop/package.json` 加 `linkedom`、`@mozilla/readability`（锁定版本），更新根锁文件。
   - 新建 `workbench/web-read.mjs`：`extractArticle`、HTML 转 Markdown、`readWebPage`（下载、跳转、类型、5 MiB、分段缓存、错误）。
   - 单测 `testing/web-read.test.mjs`：文章页、表格与代码块、相对链接转绝对、同网站跳转与跨网站 `redirect`、5 次上限、超大响应、JSON/文本/PDF/不支持类型、`offset` 分段与越界、脚本页正文过少时调用 `render`。
2. 网站权限与读网页工具
   - `permissions.mjs`：`web` 类别、默认值、`{ host }` 规则与会话允许、`rememberedRule`。
   - worker：`read_web_page`（校验、审批、跨网站再审批、结果格式）；`describeToolCall`；`planHiddenTools` 不含它。
   - Main：`web-read` host call、`web-render.mjs`（隐藏窗口、分区、代理、导航拦截、并发 2）、`save-proxy` 同步。
   - 渲染层：审批卡的网站文案与三档按钮；权限规则页显示与删除网站规则、拒绝规则加「网站」。
   - 单测：`permissions.test.mjs` 各档位与规则；host 测试（`desktop-harness`）经本机 HTTP 夹具读页、跨网站再审批、规则页数据。
3. 搜索服务
   - 新建 `workbench/web-search.mjs`：7 个服务的请求与结果映射、错误翻译、设置读写与加密；对照官方文档核实 LangSearch、Exa、Brave 字段。
   - Main IPC `web-search-settings` / `save-web-search` / `test-web-search`，host call `web-config`、`web-search`；preload 三个方法。
   - worker：`web_search` 工具按 `web-config` 提供。
   - 设置页「联网」栏目（`index.html`、新 `ui/web-settings.js` 与样式），侧栏栏目数 11；去掉 MCP 搜索模板与 `addMcpPreset`；自动化模板说明。
   - 单测 `testing/web-search.test.mjs`：每个服务的请求体、鉴权头（含 Tavily 免 Key 头）、结果映射、各错误翻译、缺省与损坏的设置、加密不可用。
4. 服务商自带搜索
   - `model-library.mjs`：`webSearch` 字段（缺省不写盘）、`nativeSearch` 官方地址判定、本次运行不支持集合；服务商编辑器下拉与「检测」。
   - `gateway.mjs`：`onPayload` 按接口加字段（只对会话轮次）、400 去字段重试与提示、SSE 旁路解析搜索词与来源、经 `onUsage` 上报 `search`。
   - 用量账本与 `usage` 推送带 `search`；Flower 的 `web_search` 计入当轮；回复标题行「联网搜索 N 次」与展开的来源。
   - `testNativeSearch` IPC。
   - 单测：各接口的请求字段与只限会话轮次；400 回退只发生一次且记入不支持；Claude、Responses、Gemini、Chat 注解的 SSE 解析（不改变交给 `pi-ai` 的字节）；账本读写与重启后仍在；`mock-protocols.mjs` 增加服务端搜索块。
5. 系统提示与文案：联网说明、网页内容不是指令；检查全部新文案为中文。
5b. 用模型自带搜索代搜（D7）：`web-search.mjs` 设置支持 `provider: "model"` 与 `model`；Main `modelSearch` 与 `webCall`、`test-web-search` 接入；worker 结果带摘要；设置页服务商与模型选择；单测与真实 Main 集成测试（Claude 格式模拟服务代搜）；Windows 验收加一项；用户网关实测：Claude 格式 `deepseek-flash` 的「检测」与代搜各一次。
6. 规格：`workbench-contracts.md` 新增「联网：读取网页、搜索服务与服务商自带搜索」场景（6 节），更新「工具权限与 MCP」（`web` 类别、去掉搜索模板）、「网络代理」生效范围、「用量与费用」（`search`）、设置栏目数；`index.md` 索引；`windows-verification.md` 记新验收与夹具。
7. 验证
   - `npm run test -w @flower-ai/flower-desktop`、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop packages`。
   - 打包 Windows 候选包（`package:windows … --version 0.1.14`）。
   - 新验收 `testing/verify-web-access-windows.mjs`：本机 HTTP 夹具（文章、脚本页、PDF、长页、两个主机名的跨网站跳转）、模拟模型驱动两个工具、Main 中替换 `net.fetch` 把搜索服务地址指向本机模拟、Claude 格式模拟服务返回服务端搜索块；核对审批与记住、规则页、设置页测试、回复上的搜索次数与来源、重启后仍在、手动代理生效。
   - 回归：`verify-mcp-permissions`、`verify-write-permission`、`verify-settings-pages`（栏目数）、`verify-model-suite`、`verify-model-reliability`（代理）、`verify-plan-mode`、`verify-subagents`、`verify-workbench-visual`。
   - D6 真实网关实测（Brief 确认后）：用户资料副本、`newapi`，Chat 格式 `web_search_options` 与 Claude 格式各测「检测」与一条需要最新信息的问题，记录结果与费用级别；不读取、不显示 Key。
8. Check-All → Update-Spec → Push；发版另行确认（0.1.14）。

## 回退点

- 第 1、3 步是新模块，不影响现有功能，可整体撤回。
- 第 2 步改 `permissions.mjs` 的类别表：撤回时同时撤回 worker 工具，旧规则文件中的 `web` 规则被忽略。
- 第 4 步改 `gateway.mjs` 的请求路径，风险最高：`nativeSearch` 为假时 `onPayload` 必须原样返回，单测覆盖「关闭时请求体逐字节不变」。

## 高风险文件

- `workbench/gateway.mjs`（所有模型请求）、`workbench/permissions.mjs`（所有审批）、`workbench/worker.mjs`（工具组装）、`workbench/model-library.mjs`（服务库读写）。
