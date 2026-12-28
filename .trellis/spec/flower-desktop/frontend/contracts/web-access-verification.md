# 联网：读取网页与搜索（校验矩阵与测试）

## Scenario: 联网：读取网页、搜索服务与服务商自带搜索（校验、场景与测试）

> 契约与签名见 [联网：读取网页与搜索（契约与签名）](./web-access.md)。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 网址不是字符串、超过 4096 字或解析失败 | 「请提供有效的网址。」 |
| 非 http/https（含跳转到 `file:`） | 「只能读取 http 或 https 网址。」 |
| 网址带用户名或密码 | 「网址不能包含用户名或密码。」 |
| 网站未获准（拒绝、拒绝规则、取消） | 「读取 <host> 未经批准。」，不发出请求 |
| 跳转超过 5 次 | 「跳转次数过多。」 |
| 状态码不是 2xx | 「网页返回 <状态码>。」 |
| 超过 5 MiB | 「网页超过 5 MB，没有读取。」 |
| 连不上 / 超时 | 「无法连接 <host>，请检查网络或代理设置。」/「读取 <host> 超时。」 |
| 不支持的类型 / 二进制文本 | 「不支持读取这种内容：<类型>。」/「网页内容不是文本，无法读取。」 |
| `offset` 不小于正文长度 | 「offset 超出正文长度（共 N 字）。」 |
| 渲染凭据缺失、过期、会话或网址不符 | 「渲染凭据无效，请重新读取网页。」 |
| 搜索服务 401/403 | 「<服务> 的 Key 无效或没有权限。」（Tavily 免 Key 为「Tavily 拒绝了免 Key 请求，可以在设置 › 联网 填一个免费 Key。」） |
| 429/432/433 | 「<服务> 的额度已用完或请求太频繁。」；百度 `QUOTA_USER_DAILY_FREE` 为「百度搜索今天的免费额度已用完。」；Tavily 免 Key 为「Tavily 免 Key 额度已用完，可以在设置 › 联网 填一个免费 Key。」 |
| 其它错误状态或业务 code | 「<服务> 返回 <状态>：<原因>。」 |
| 搜索连不上 | 「无法连接 <服务>，请检查网络或代理设置。」，Tavily 另加「Tavily 服务器在海外，国内需要代理。」 |
| 选了需要 Key 的服务但没填 | 「请先在设置 › 联网 填写 <服务> 的 Key。」 |
| `save` 既没有 `mode` 也没有 `provider` / `mode` 不在 `webModes` / `provider` 为 `off` 或未知 | 「请选择联网方式或搜索服务。」/「请选择联网方式。」/「请选择搜索服务。」（设置不变） |
| 服务商以 400 拒绝对话请求的自带搜索字段 | 本轮去掉字段重试并照常回答；提示「「<服务>」不支持自带联网搜索，本轮没有联网搜索。需要时可在输入框「联网」切到搜索服务。」；本次运行内不再带字段，也不提供 `web_search` |
| 保存 Key 时加密不可用 | 「系统加密不可用，无法保存 Key。」 |
| 检测的服务没有选模型 | 「请先为这个服务商选择模型。」 |
| 保存「指定模型代搜」却没有选服务商与模型，或所选服务商还没有模型 | 「请选择用于搜索的服务商与模型。」（设置不变） |
| 代搜的服务商或模型已删除 | 「用于搜索的服务商或模型已不存在，请在设置 › 联网 重新选择。」 |
| 代搜的服务商 Key 不可用 | 「用于搜索的服务商无法使用，请在模型设置中检查它的 Key。」 |
| 代搜模型没有搜索 / 服务商拒绝搜索字段 | 「所选模型没有进行联网搜索，请在服务商设置里「检测」确认它支持自带搜索。」/「所选模型的服务商不支持自带联网搜索。」（被拒时不重发） |

### 5. Scenarios and Examples

- Normal：自动编辑档读 `http://127.0.0.1:P/a` → 审批卡「允许读取网页？」显示网站与网址 → 选「本会话内」→ 同网站其他页面不再询问；`/r` 跳到 `localhost:P` → 先询问新网站。
- Normal：没有任何配置 → 联网方式为「模型自带搜索」；当前服务没有自带搜索时不联网搜索，输入框「联网」带警示点；在输入框切到「搜索服务」后，模型拿到 `web_search`，经 Tavily 免 Key 搜索，不弹审批，新会话沿用。
- Normal：服务为 Claude 格式的 `api.deepseek.com/anthropic` → `auto` 即开启；请求带 `web_search_20250305`，模型拿不到 Flower 的 `web_search`；回复下方显示搜索次数与来源。
- Normal：对话用 Chat 格式的网关模型，联网方式切到「搜索服务」、服务选「指定模型代搜」并选已开启自带搜索的 Claude 格式 `deepseek-flash` → 模型调用 `web_search` 时由 DeepSeek 自带搜索代搜，结果带来源与摘要，回复下方显示来源。
- Incorrect：指望网关的 Chat 搜索模拟（如 new-api 的 `IsPureChatWebSearchRequest`）或 new-api 社区插件「Web Search」（独立的 `POST /v1/search`）接住普通对话请求里的 `web_search_options`。前者只处理不带 `tools` 的纯搜索请求；后者 README 写明对话接口里的联网搜索不在范围内；new-api 对 DeepSeek 渠道的 Chat 请求原样转发 `web_search_options`，DeepSeek Chat 接口不认它。Correct：DeepSeek 模型（模型 ID 含 `deepseek`）由 Flower 改带 `deepseek_web_search` 与提示，new-api 原样转发这个工具；其他网关模型可把接口改为 Anthropic Messages（地址仍填 `…/v1`，Flower 去掉 `/v1` 后由 SDK 拼 `/v1/messages`）并「检测」，或用「指定模型代搜」、内置搜索服务。
- Normal：new-api 上的 `deepseek-flash`（Chat Completions）在「模型自带搜索」下问需要实时信息的问题 → 模型调用 `web_search`，Main 用同一模型另发只带 `deepseek_web_search` 的请求，结果留在会话里，回复下方显示「联网搜索 N 次 · M 个来源」，「检测」为 `confirmed`。
- Incorrect：把 DeepSeek 的搜索工具和读文件等函数工具放在同一个对话请求里（写了提示也不行）。模型说完「我先去查」后搜索可能没有执行，响应仍以 `stop` 结束，这一轮显示已完成却停在半路，用户只能反复发「继续」。Correct：经 `web_search` 工具另发只搜索的请求，没搜成就是失败的工具结果，模型接着处理。
- Incorrect：对话模型不支持自带搜索或被服务商拒绝时，悄悄改给 `web_search` 走 Tavily。用户以为在用模型搜索，实际走了额度很少的免 Key 服务，报错时还看不出原因。Correct：`native` 下不搜索、在输入框写明「当前模型不支持」，由用户切到「搜索服务」。
- Incorrect：在 `webSearch.search()` 里再按联网方式拒绝。一轮已拿到 `web_search` 后中途切换，这一轮后面的搜索报错，而代搜照常，前后不一致。Correct：是否提供工具只在授权时决定，执行时不再判断。
- Base：网关（如 new-api）缺省就带搜索字段，Chat 请求带 `web_search_options`（DeepSeek 模型不带，改给 `web_search` 工具）；非 DeepSeek 时「检测」通常为 `unconfirmed`，因为转成 Chat 格式时引用被丢弃。
- Incorrect：按服务商地址判断是否支持自带搜索，只对官方地址带搜索字段。用户在网关上配好了搜索，Flower 却不带字段，又按「不自动切换」不给 `web_search`，模型回答「没有搜索工具」。Correct：模型自带搜索下总是带上搜索工具，由服务商决定搜不搜；不想带的服务商在服务商设置中关闭。
- Incorrect：用 `net.fetch(url, { redirect: "follow" })` 读网页，再按 `response.url` 判断网站。Electron 45 中 `url` 为空，且跳转已经发出，已允许网站上的公开跳转能把数据带到没审批过的网站。Correct：`net.request` 手动跳转，每到新网站先审批再请求。
- Incorrect：在 Main 中解析 HTML 或 PDF。几 MB 的页面会阻塞 Main 的事件循环，界面卡顿。Correct：Main 只下载，正文提取在 worker 中进行。
- Incorrect：自行解析模型响应的 SSE 字节来找搜索块。Correct：用 pi 的 `onProviderStreamEvent` 读已解析事件，交给 pi 的数据不动。

### 6. Tests Required

- `testing/web-read.test.mjs`：正文提取（去导航与页脚、列表嵌套、代码语言、表格转义、引用、图片、坏链接）；文本、JSON、GBK 声明、PDF、不支持类型与二进制；分段续读与换行分段、`offset` 越界、按会话缓存（另一会话重新下载）、从头读总是重新下载、`clear()` 后续读重新下载且清空前开始的读取不写回、脚本页改用渲染结果。
- `testing/web-fetch.test.mjs`：网址校验；同网站跳转不再审批、新网站先审批后请求；未获准不请求；跳转上限、跳到 `file:`、404、连不上；`nodeRequest` 不跟随跳转、超过 5 MiB 中止；`chromiumRequest` 在浏览器分区发出（`session`、`useSessionCookies: true`、`credentials: "include"`），等分区期间已取消的不发请求。
- `testing/web-render.test.mjs`：隐藏窗口用浏览器分区、`disableDialogs`、拒绝新窗口、不清空存储；跨网站跳转交回审批；等分区时取消不开窗口；`stop()` 让进行中的渲染失败、窗口当场销毁，之后照常渲染。
- `testing/web-search.test.mjs`：
  - 七个服务的请求与结果映射（按集合覆盖 `searchProviders`），另断言显示顺序 baidu、langsearch、bocha、zhipu、tavily、exa、brave；
  - Tavily 免 Key 头；百度按汉字计宽截断与一天的日期范围；错误翻译；
  - 设置缺省 `{ mode: "native", provider: "tavily", ready: true }`、`search()` 不看联网方式、加密保存、留空保留、`null` 清除后 `ready` 为假、加密不可用、损坏文件为缺省；`save` 的三种拒绝；
  - 联网方式迁移（旧服务、旧代搜、代搜缺选择、旧「关闭」、空文件、已有 `mode`）；没有文件时不写盘；只改方式时服务与已加密的 Key 不变；
  - `model` 的保存、没传时沿用、传了无效时拒绝且文件不变、`available`/`searchModel` 与缺少选择时服务按 Tavily；
  - 企业策略限定服务：不在其中的不能存、不能测，已存的改用允许的且 Key 保留。
- `testing/settings-pages.test.mjs`：设置页只展开当前方式、常用三家与更多服务、即选即存与先填后存、离开确认、限定服务、自带搜索不可用的原因。
- `testing/native-search.test.mjs`：不按地址判断，缺省、`auto`、`on` 为开启，`off` 为关闭；各接口字段；四类事件的记录与上限；经 `openModelStream`：摘要请求不加字段且与关闭时逐字节相同、Chat 400 后去字段重试并只通知一次、`searchFallback: false` 时被拒只发 1 次请求并以失败结束、用量带 `search`；Claude 格式的服务端搜索块被跳过而搜索词、来源与次数被记下；DeepSeek：按模型名（大小写不限、不看地址）追加 `deepseek_web_search` 与提示、不带 `web_search_options`、`developer` 角色与无系统消息时的提示位置、不改原请求体、智谱地址优先、Claude 格式与非 DeepSeek 不变，记录器解析 `server_tool_calls`/`usage.server_tool_use` 且读网页与 `failed` 的搜索不计，`searchByTool` 只认 Chat Completions 的 DeepSeek（含 `catalog`），经 `openModelStream` 正文不受影响、被拒重发的请求既没有工具也没有提示。
- `testing/permissions.test.mjs`、`testing/permission-rules.test.mjs`：`web` 的三档默认、按网站的会话允许与规则、拒绝规则在完全访问下生效；`webHost` 规范化；`browser` 的三档默认（`read`、`allow`、`allow`）、与 `web` 规则互不通用、`{ host }` 规则可存。
- `testing/usage.test.mjs`：`search` 并入本轮、去重、重读后仍在。
- `testing/web-access-desktop.test.mjs`（真实 Main、Host、worker）：
  - 审批与记住、跨网站再审批、拒绝不请求、「始终」写规则；同一网址从头再读拿到新内容，续读用缓存，`clearBrowserData` 后续读重新下载；
  - 缺省 `state().webSearch` 为 `{ mode: "native", service: "Tavily", ready: true, native: true }`，回环网关的对话请求带 `web_search_options`、没有 `web_search`、不请求 Tavily；`setWebMode("service")` 后 Tavily 免 Key 搜索不审批、侧边追问只有 `web_search`；`off` 后只剩读网页；`setWebMode("auto")`、`saveWebSearch({ provider: "off" })` 被拒；重启后联网方式保持；
  - 服务商缺省（与旧值 `on`）带字段、不提供 `web_search`、检测为 `unconfirmed`；服务商设为 `off` 后不带字段、不自动改给 `web_search`、`nativeReason: "off"`；联网方式为 `service` 时请求不带字段、改给 `web_search`；被拒时 `nativeReason: "rejected"`；代搜服务商设为 `off` 后 `ready: false`、`serviceReason: "disabled"`、不提供 `web_search`；
  - 服务商以 400 拒绝搜索字段：第一次带字段、重试不带，本轮成功；`notice` 为新文案；`native` 变为假；之后不带字段也不提供 `web_search`；
  - 指定模型代搜（测试 1 条、对话拿到来源与摘要、`usage.search` 与模型记入当轮、代搜模型不搜索时报原因；服务商以 400 拒绝搜索字段时代搜报「所选模型的服务商不支持自带联网搜索。」、检测为 `rejected`，各只发 1 次请求）。
  - DeepSeek 自带搜索（内联 DeepSeek 格式网关、`deepseek-flash`）：对话请求提供 `web_search`、不夹带搜索字段，只搜索的请求只有 `deepseek_web_search`；先说「我先去查」再搜时这一轮做完，来源在回复与 `usage.search` 里，「检测」为 `confirmed`；第一次 `failed` 或没有上报时重试成功，两次都没有时原因交给模型并继续作答、不计搜索；伙伴固定 DeepSeek 而当前模型不是时各按自己的模型；被拒时不重试、提示一次、`nativeReason: "rejected"`、下一轮不再提供。托管服务按 `catalog` 认的模型见 `managed-models-desktop.test.mjs`。
- Windows `verify-web-access-windows.mjs`：见 windows-verification.md「联网」。`verify-markdown-windows.mjs` 第三轮之后核对输入框工具栏逐级收起：
  - 会话页打开右栏后按（窗口宽，会话区目标宽）`[1600,800]`、`[1600,620]`、`[1000,480]`、`[1000,440]`、`[1000,400]`、`[1000,330]` 设 `--panel-width` 挤窄会话区；再点 `#new-session` 回首页，按窗口宽 1100、860、760、640 核对。
  - 每档断言：发送按钮在工具栏内；同一行时右侧左边界不小于左侧右边界；`#model` 宽 ≥ 30；「计划」文字显示当且仅当工具栏宽 ≥ 680；权限文字显示当且仅当宽 ≥ 480（会话页）或 ≥ 520（首页）。
  - 覆盖断言：会话页出现完整文字、只留图标且未换行、右侧换行三种状态；首页出现完整文字与工作区、权限只留图标两种状态。每档截图「工具栏-会话|首页-<宽度>」，数据写入 `evidence.json` 的 `toolbars`。
  - 长工作区名：首页按窗口宽 880、840、800、780 把 `#workspace-label` 换成长名，落在第一级（工具栏 520–679）的档至少一档且都不换行，截图带「-长工作区名」后缀。
