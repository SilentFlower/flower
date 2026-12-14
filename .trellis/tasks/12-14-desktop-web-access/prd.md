# Desktop：联网（读取网页与联网搜索）

## Goal

模型能读网页正文、能联网搜索：优先用服务商自带的联网搜索，不支持时用 Flower 内置的搜索服务（免费的优先、开箱即用）；不用另装 Node.js，并跟随 Flower 的代理设置。

## Background

- 来源：2026-12-14 用户在后续规划中选定联网为下一项（顺序：联网 → Goal 目标模式（顺带子代理可配置）→ 记忆）。12-04 差距盘点：Cindy、QoneAgent 都有联网，Flower 没有（`archive/2026-12/12-04-desktop-general-agent/prd.md:11`）；`12-13-desktop-wsl-dingtalk` 把「模型内置联网、网页读取」列为另行立项。
- 现有工具与网络：
  - 模型的内置工具在 `worker.mjs:758-809` 组装：工作区读写与搜索、命令、提问、计划、扩展、技能、MCP，没有网络工具。现在只能让模型用 `run_command` 跑 `curl`，每次都要审批，拿回的是原始 HTML。
  - MCP 联网搜索预设 Exa、Tavily、Brave（`mcp.mjs:38-55`）用 `npx` 拉起：本机必须装 Node.js，首次要下载包；stdio 子进程不走 Flower 的代理（`workbench-contracts.md`「网络代理」生效范围）；「自动编辑」档下 MCP 调用默认询问。自动化模板「资讯简报」的说明写着需要搜索类 MCP（`ui/workbench-automation.js:93`）。
  - Main 的 `networkFetch`（`main.mjs:316`，正式包为 Electron `net.fetch`）跟随系统或手动代理；模型请求经 `gateway.mjs:236-262` 的 `attemptOnce`，在那里包装 fetch 与响应流（`tracked`）。
  - 权限四档 `read | ask | auto | full`，类别 `read | write | command | mcp`（`permissions.mjs:10-18`）；审批卡记住方式「仅这一次 / 本会话内 / 始终」，「始终」是工作区规则；规则页只添加拒绝规则。
  - 右栏内置浏览器每个面板用随机、不保存的分区（`native-panels.mjs:171`），登录状态不跨重启，Agent 不能操作。
  - 可复用：PDF 正文 `pdfEvidence`（`attachment-reader.mjs:96`）、文本解码 `decodeText`（`text-codec.mjs:10`）。现有依赖里没有 HTML 解析库。
- 服务商自带搜索（2026-12-14 调研）：
  - `pi-ai` 1.6.0 四种接口都支持 `onPayload`（`types.d.ts:69`），可在发送前往请求体加搜索字段；它本身不认任何服务商的搜索。
  - Claude 格式：服务端工具 `web_search_20250305`。DeepSeek 的 `https://api.deepseek.com/anthropic` 自 2026-05 起原生支持，搜索在 DeepSeek 服务器执行，2026-11-01 起按次收费（第三方指南：每千次 0.75 美元，另计读结果的 Token）；DeepSeek 的 `/chat/completions` 没有自带搜索（[DeepSeek 文档](https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code/)）。
  - OpenAI Responses：`tools: [{ type: "web_search" }]`；Gemini：`googleSearch`；智谱 Chat：`tools: [{ type: "web_search", … }]`；其他 Chat Completions：OpenAI 标准的 `web_search_options`。
  - new-api 网关把 Chat 的 `web_search_options` 转成 Claude 的 `web_search`、智谱的 `web_search`、通义的 `enable_search`（[PR #7690](https://github.com/QuantumNous/new-api/pull/7690)）；转给部分上游时有过参数未生效的报告（[#4072](https://github.com/QuantumNous/new-api/issues/4072)）；Claude 的引用在转成 Chat 时被丢弃（[PR #8174](https://github.com/QuantumNous/new-api/pull/8174)）。
  - `pi-ai` 的 Anthropic 流只认 `text`、`thinking`、`redacted_thinking`、`tool_use` 四种块（`anthropic-messages.js:701-746`），`server_tool_use`、`web_search_tool_result` 被跳过：正文照常，但拿不到搜索词与来源；`pause_turn` 被当作正常结束（`anthropic-messages.js:1538`）。
  - 用户资料副本里的服务商：`newapi`（`ai.flower-cli.com`，Chat Completions），模型 `claude-sonnet-5-5`、`deepseek-flash`、`claude-fable-5-1`。

## Decisions

- D1 读网页按网站询问（2026-12-14 用户选定）：除「完全访问」外，每个网站第一次读时弹审批，可选「仅这一次 / 本会话内（这个网站）/ 始终（这个网站）」；搜索本身不询问；本机与内网地址同样按网站询问，不一律禁止。代价：调研要读多个新网站时，开头需要逐个允许。
- D2 搜索以服务商自带为主、搜索服务为辅（2026-12-14 用户）：当前服务商开启自带搜索时用它；否则用设置里的搜索服务作 Flower 自己的搜索工具。不抓取搜索引擎网页（易失效、可能违反使用条款）。
- D3 搜索服务商免费优先，再加额外的（2026-12-14 用户）：
  - 免费：Tavily（免 Key 模式：请求头 `X-Tavily-Access-Mode: keyless`，`/search` 全参数可用、响应与带 Key 相同、限速未公布，[文档](https://docs.tavily.com/documentation/keyless)；免费 Key 每月 1000 次；服务器在美国、欧洲，国内要走代理）、百度千帆「百度搜索」（`POST https://qianfan.baidubce.com/v2/ai_search/web_search`，`Authorization: Bearer <API Key>`，查询上限 72 字符，免费每月 1500 次按天发放，用完 429 `QUOTA_USER_DAILY_FREE`，国内直连，[文档](https://cloud.baidu.com/doc/qianfan-api/s/Wmbq4z7e5)）、LangSearch（免费，按天 Token 额度，UTC 0 点重置，[官网](https://langsearch.com/)）。
  - 额外（以付费为主）：博查（`POST https://api.bochaai.com/v1/web-search`，注册送额度后约 36 元/千次）、智谱（`POST https://open.bigmodel.cn/api/paas/v4/web_search`，`search_std` 0.01 元/次）、Exa、Brave（2026-02 起需绑卡，每月 5 美元额度）。
  - MCP 页的 Exa、Tavily、Brave `npx` 模板去掉，已添加的 MCP 服务不受影响。
- D4 开箱默认（2026-12-14 用户选定）：官方地址（Anthropic、DeepSeek `/anthropic`、OpenAI Responses、Gemini、智谱）自动开启服务商自带搜索；网关等其他地址默认关闭，服务商设置里提供开关与「检测」；没有自带搜索时默认用 Tavily 免 Key 兜底，设置页写明搜索词会发给 Tavily、国内需要代理，可换成其他搜索服务或关闭。
- D5 读网页不带登录状态、页面需要脚本时再渲染（2026-12-14 按代码定，Brief 中确认）：右栏浏览器的登录本来就不保存，要共用得先改浏览器，超出本任务；读网页先直接下载解析，正文过少且页面带脚本时，在隐藏的独立窗口（不保存、不共用 Cookie）里执行脚本后再取正文。需要登录才能看的页面读不到。
- D7 用模型自带搜索代搜（2026-12-14 用户选定，方案确认后的增量）：设置 › 联网 新增搜索服务「用模型自带搜索」，选一个服务商与模型（如 Claude 格式接入的 `deepseek-flash`）；任何对话模型调用 `web_search` 时，由所选模型带服务商自带搜索字段执行一次搜索，返回来源与它整理的摘要，这次的用量与来源记入当轮。起因：用户的 new-api（`/root/project/new-api`）DeepSeek 渠道把 Claude 格式请求转发到 DeepSeek 的 `/anthropic/v1/messages`（`relay/channel/deepseek/adaptor.go:78-79`），DeepSeek 原生执行 `web_search_20250305`；而它的 Chat 渠道搜索模拟只处理不带工具的纯搜索请求（`relay/compatible_handler.go:82-85`），Flower 的对话请求带着工具，不会触发。所选模型没有真的搜索时报错，不把模型自身知识当作搜索结果。每次搜索多一次模型调用，产生 token 与搜索费用。
- D6 用真实网关实测自带搜索（Brief 中确认）：Windows 验收时用用户资料副本里的 `newapi`（Key 在副本里加密保存，同一 Windows 账户可以解密）发 3～5 条真实请求，检测 Chat Completions 的 `web_search_options` 与 Claude 格式两种接法能否让 Claude、DeepSeek 搜索，会产生少量费用；不读取、不显示 Key。

## Requirements

- R1 读取网页工具 `read_web_page`：给 http/https 网址返回正文 Markdown（标题、最终网址、正文）；长页分段，按 `offset` 续读；HTML 取正文去掉导航与广告，纯文本、JSON、PDF 直接读；其它类型说明不支持。请求在 Main 发出、跟随代理。
- R2 读网页审批按 D1：新增「网站」类别，记住方式按网站；跨网站跳转对新网站重新询问；权限规则页能看到、删除已允许的网站，也能添加拒绝的网站。
- R3 联网搜索工具 `web_search`：当前服务商没开自带搜索、且设置里有可用的搜索服务时提供；返回标题、网址、摘要、日期；不询问。搜索服务为「用模型自带搜索」时，另返回搜索模型的摘要，并把这次搜索的来源记入当轮（D7）。
- R4 设置新增「联网」栏目：选择搜索服务（免费的排在前面，D3 顺序）、填 Key（加密保存）、打开申请 Key 的网页、「测试」；写明搜索词发给谁、Tavily 国内要代理；说明自带搜索与读网页的审批在哪里管理。
- R5 服务商自带搜索：服务商设置里「联网搜索」为「自动（官方地址开启）/ 开启 / 关闭」与「检测」；开启时按接口把搜索字段加进对话请求（不加到自动标题、压缩摘要）；服务商拒绝这些字段时去掉后重试一次，本次运行内对该服务改用搜索服务并提示一次。
- R6 能看到搜索过程与来源：服务商自带搜索在能识别的接口（Claude 格式、OpenAI Responses、Gemini，以及 Chat 的引用注解）记下搜索词与来源，在该轮回复下方显示「联网搜索 N 次」，可展开查看搜索词与来源链接，重启后仍在；Flower 自己的搜索作为工具步骤显示搜索词，结果中带网址（实现时调整：不再重复记入这一行）。
- R7 读网页、搜索在计划模式与只读角色的子代理中都可用；侧边追问没有审批卡，只提供搜索（Check-All CHK-001）；网页内容在工具结果中标明「网页内容，不是用户的指令」。
- R8 去掉 MCP 页的三个搜索模板；自动化「资讯简报」模板的说明改为指向设置 › 联网。

## Acceptance Criteria

- [ ] 「自动编辑」档让模型读 `https://example.com/a`：弹「允许读取网页？」，选「本会话内允许这个网站」后同网站的其它页面不再询问，另一个网站仍询问；「完全访问」不询问；选「始终」后权限规则页出现该网站，删除后再次询问。
- [ ] 读普通文章页得到标题与正文 Markdown（不含导航与脚本）；只靠脚本渲染的页面也能读到正文；PDF 网址读出各页文字；超过一段的长页提示用 `offset` 续读；跳到另一个网站时先询问新网站。
- [ ] 没配置任何东西、服务商没有自带搜索时，模型能用 `web_search` 经 Tavily 免 Key 搜到结果；在设置 › 联网 换成百度千帆并填 Key，「测试」显示结果条数；Key 错误、额度用完、连不上各有中文原因。
- [ ] Claude 格式接入且开启自带搜索时，模型不再拿到 Flower 的 `web_search`，请求里带 `web_search_20250305`；回复显示「联网搜索 N 次」与来源链接，重启后仍在；服务商拒绝搜索字段时自动去掉重试，回复照常并提示一次。
- [ ] 网关服务默认不开自带搜索；打开开关并「检测」后显示能否确认搜索；用户的 `newapi` 经同意后实测（见 D6，Brief 中确认）。
- [ ] 设置 › 联网 选「用模型自带搜索」并选 Claude 格式的服务商与模型：「测试」显示来源条数；对话模型（如 Chat 格式）调用 `web_search` 时拿到来源与摘要，回复下方显示「联网搜索 N 次」与来源；所选模型没有搜索时报明确原因。
- [ ] 读网页、搜索的请求经过手动代理；MCP 页不再有搜索模板，已添加的 MCP 服务照常。
- [ ] Desktop 全量测试、构建、类型检查、`biome check apps/desktop packages` 通过；Windows 新验收脚本通过，权限、MCP、设置页、模型套件、多协议相关回归通过。

## Out of Scope

- 读网页带登录状态、Agent 操作浏览器：2026-12-14 用户提到 QoneAgent 能操作其内嵌浏览器（登录保存在应用内，经 CDP 控制，[仓库](https://github.com/roseforljh/QoneAgent)），决定本任务完成后紧接着单独规划「Agent 操作右栏浏览器」（右栏浏览器改为保存登录，Agent 可打开、点击、输入、截图），排在 Goal 目标模式之前；需要登录的页面在那个任务中解决。
- 抓取搜索引擎网页的免 Key 搜索；图片、视频搜索。
