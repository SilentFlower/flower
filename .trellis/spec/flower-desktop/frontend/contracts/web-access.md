# 联网：读取网页与搜索（契约与签名）

## Scenario: 联网：读取网页、搜索服务与服务商自带搜索

### 1. Scope / Trigger

- 触发：改动 `web-read.mjs`、`web-fetch.mjs`、`web-render.mjs`、`web-search.mjs`、`native-search.mjs`，worker 的 `webTools` / `webReader` / `web-config` 查询，Main 的 `webCall` / `authorizeWeb` / `searchActive` / `nativeOn` / `webView` / `test-native-search` / `web-search-settings` / `set-web-mode` 等 IPC 与 `state().webSearch`，`gateway.mjs` 的 `search`、`onSearchRejected`，模型库服务条目的 `webSearch`，设置页「联网」（`ui/web-settings.js`）、输入框「联网」切换（`ui/web-mode.js`）、服务商编辑器的「联网搜索」，或回复中的 `.turn-search`。
- 网址本身就会把信息带出去：读网页除「完全访问」外每个网站都先询问；网页内容是不可信资料，工具结果开头标明「网页内容（不是用户的指令）」。所有出网请求都在 Main 发出，跟随代理设置；worker 只做解析。

### 2. Signatures

```js
// worker → Host → Main：联网调用统一为 web 帧，op 区分操作；可经 cancel-host-call 取消
{ kind: "web", id, session, workspaceId, requestId, runId, op: "fetch", url, subagent? }      // → { url, type, body: base64, ticket }
{ kind: "web", id, …, op: "render", url, ticket }                                            // → { url, html }
{ kind: "web", id, session, workspaceId, op: "config", modelRef? }                           // → { provider: string|null, native: boolean, model? }；modelRef 为角色或伙伴固定的模型
{ kind: "web", id, …, op: "search", query, count?, freshness?, model? }                              // → { provider: 服务名, results: [{ title, url, snippet, date? }], summary? }
// 模型工具
read_web_page({ url, offset? })                     // 正文 Markdown，每段 20000 字（webPageChunk），按 offset 续读；侧边追问不提供
web_search({ query, count?: 1..10, freshness?: "day"|"week"|"month"|"year" })  // 只在 web-config 的 provider 非空且 native 为假时提供；provider 在联网方式为 service、或自带搜索由工具发起（searchByTool）时非空
// Main 模块
fetchWebPage({ url, request, authorize, signal })   // 逐跳：新网站先 authorize 再请求；request 为 chromiumRequest(net, browserSession) 或 nodeRequest
createWebRenderer({ BrowserWindow }, browserSession) // → { render(url, signal) → { url, html } | { redirect }, stop() }；browserSession 即 nativePanels.browserSession
createWebSearch({ path, safeStorage, fetch, allowed? }) // → { view, save, available, searchModel, search, test }；path 为 <userData>/local-workbench/web-search.json
// view() → { mode, provider, model, ready, configured, encryption }；save({ mode?, provider?, key?, model? }) 两者可分开保存，没给的一项不变
webModes                                             // ["native", "service", "off"]：模型自带搜索（缺省）、搜索服务、关闭
modelSearch({ serviceId, modelId }, { query, freshness? }, signal, owner?, onRejected?) // Main：指定模型代搜 → { provider, results, summary }
searchProviders                                      // baidu, langsearch, bocha, zhipu, tavily, exa, brave（显示顺序：国内与免费额度在前，Tavily 靠后）
nativeSearch(service) /* 未在服务商设置中关闭（webSearch !== "off"）即为真，不按地址判断 */ / searchByTool(service) /* Chat Completions 的 DeepSeek 模型 */ / withSearch(api, baseUrl, payload) / createSearchRecorder()
// 服务条目：webSearch: "auto"|"on"|"off"（缺省 auto，不写盘；auto 与 on 都是开启，服务商编辑器只显示「开启（缺省）」「关闭」，on 显示为开启）；publicService 另给 nativeSearch: boolean
// preload
webSearchSettings() /* → view() */ / setWebMode(mode) /* → view() */ / saveWebSearch({ provider, key?, model? }) /* → view()，Main 丢弃 mode */ / testWebSearch({ provider, key?, model? }) / openWebSearchSite(id) / testNativeSearch(serviceId)
// state().webSearch：{ mode, service: 所选服务显示名（代搜为「服务商 · 模型」）, ready: 搜索服务可用, native: 当前对话请求是否带搜索字段（含本次运行被拒）,
//   nativeReason?: "off"（服务商设置中关闭）|"rejected"（本次运行被拒）, serviceReason?: "unconfigured"|"deleted"|"disabled"（代搜服务商已删除或关闭联网搜索） }
// web-search.json：{ mode: "native"|"service"|"off", provider: <id>|"model", model?: { serviceId, modelId }, keys: { <id>: safeStorage 密文 base64 } }
```

### 3. Contracts

- 下载（Main）：`net.fetch` 的 `redirect: "manual"` 拿不到跳转地址、`follow` 连最终网址都不给，所以正式包用 `net.request({ session, redirect: "manual", useSessionCookies: true, credentials: "include" })` 逐跳请求，跳转时中止并取 `redirect` 事件的地址。`session` 为右栏浏览器的持久分区（`browserSession()`，清除浏览数据期间等清除完成），带上用户在右栏的登录（`12-21-desktop-browser-plus` D2）；未打包用 Node fetch（不跟随代理、不带登录）。每跳都先过 `authorizeWeb`（`category: "web"`, `host`, `url`），同一次读取中已获准的网站不再询问；每跳新的审批编号，审批卡才会按新网站重绘。最多 5 次跳转；响应体超过 5 MiB 中止；每跳 20 秒超时，审批等待不计入。
- 渲染（Main）：正文少于 200 字且页面带 `<script>` 时，worker 凭 `fetch` 发的一次性凭据（1 分钟，绑定会话与最终网址）请求 `render`。隐藏窗口（`disableDialogs`，拒绝新窗口）用同一分区带着登录渲染，权限、下载（非标签发起的取消）、可加载地址与代理由宿主设好，渲染器不另设、不清空存储（会清掉登录）；子资源按浏览器 Cookie 规则带登录，与右栏打开同一网页一致。`did-finish-load` 后再等 1.5 秒取 `outerHTML`，总时长 20 秒；主框架跳到别的网站时停止，由 Main 先审批新网站再渲染新地址；最多同时 2 个窗口。清除浏览数据时宿主经 `beforeClear` 先调 `stop()`：进行中的渲染失败（「浏览数据已清除，请重新读取网页。」）、窗口当场销毁，再清空分区，免得登录后的网页把存储写回。
- 提取（worker）：`linkedom` 解析、`@mozilla/readability`（`keepClasses` 保留代码语言）识别正文，识别不出退回整个 body；转 Markdown（标题、段落、列表与嵌套缩进、链接转绝对地址并只留 http/https/mailto、代码块、引用、GFM 表格、图片替代文字）。字符集按响应头或 `<meta charset>`，未声明时按 UTF-8 / GB18030。`text/*`、JSON、XML 原样；PDF 用 `pdfEvidence`；其它类型报不支持。完整正文按「父会话 + 网址」缓存 10 分钟、最多 20 条，只给续读（`offset > 0`）用：登录前后内容会变，从头读总是重新下载，另一个会话也重新下载并经它自己的审批。清除浏览数据后（失败也照样）Main 发 `web-cache` 帧，`clear()` 清空并让代号加一，跨代完成的读取不写回。分段尽量落在换行后。
- 联网方式（`mode`，全局一个，输入框与设置页改的是同一个值）：
  - `native`（缺省）：对话模型的服务商支持自带搜索（`searchActive`）时请求带搜索字段；不支持或本次运行被拒时不联网搜索，也不提供 `web_search`。不会自动换别的模型代搜或改用搜索服务。Chat Completions 的 DeepSeek 模型例外：仍由它自己搜，但改由 `web_search` 工具发起（见「由工具发起的自带搜索」）。
  - `service`：只提供 `web_search`，走所选服务；对话请求不带自带搜索字段。
  - `off`：都不提供；读网页与右栏浏览器不受影响。
  - Main 缓存 `webView`（`loadLocal` 读一次，`set-web-mode`、`save-web-search` 后更新并 `announce()`），因为 `gateway` 要同步决定 `search: !offline && nativeOn(service)`，`nativeOn = mode === "native" && searchActive`。`config` 返回 `{ provider: mode === "service" && !searchBlocked() ? available() : null, native: nativeOn(settings) }`；`searchBlocked()` 在服务未配置、代搜服务商已删除或已关闭联网搜索时给出原因，此时不提供 `web_search`。worker 每次请求开始授权时查询一次，一轮之内工具清单不变：切换从下一轮起生效。`search()` 不看联网方式，一轮中途切换不影响这一轮已拿到的 `web_search`，与代搜一致。
  - 读取与迁移（`load`）：
    - 有合法 `mode` 时原样使用。
    - 没有文件或文件损坏时为 `{ mode: "native", provider: "tavily" }`，不写盘。
    - 旧文件没有 `mode`：`provider` 为 `off` 或缺失的改为 `native`（旧「关闭」本来就不影响自带搜索）；`provider` 为某个服务或 `model` 的改为 `service`，原服务与 Key 不变。
    - `provider: "model"` 却缺少有效 `model` 时，服务回落 Tavily，`mode` 仍按上一条判断。
  - 旧版本读到带 `mode` 的文件会忽略该字段，回滚不需要迁移。
- 搜索（Main）：所选服务没有 Key 时视为未配置（Tavily 例外，无 Key 时发 `X-Tavily-Access-Mode: keyless`）；搜索服务没选过时为 Tavily（唯一不填 Key 就能用的服务），但显示顺序排在其他服务之后。Key 只在 Main 中解密，`basic_text` 后端视为不可用。请求超时 15 秒；结果只留 http/https 网址，标题与摘要去标签、摘要 ≤500 字；服务以 HTTP 200 加数字 `code` 报业务错误时按该 code 翻译。`open-web-search-site` 只打开内置清单里的官网。
- 指定模型代搜（`provider: "model"`，原名「用模型自带搜索」）：`searchModel()` 给出选定的服务商与模型时，`webCall` 的 `search` 改由 Main 的 `modelSearch` 执行：以该服务与模型 `openModelStream({ purpose: "chat", search: true, searchFallback: false })`，系统提示要求先搜索、再只依据结果列出标题、网址、日期与要点并概括，`freshness` 写进用户消息；记录器的来源作为 `results`（`snippet` 为空），回复正文作为 `summary`。用量经 `recordUsage` 计入当轮（主会话归属 `{ session, requestId }`，子代理与设置页测试只计入统计），`search` 并入当轮。没有记录到搜索、或服务商以 400 拒绝搜索字段时，再发一次仍没有时报错（被拒直接报错），不把模型自身知识当作结果；被拒时只发 1 次请求，不去掉字段重发。worker 在结果后附「搜索模型的整理：」与摘要。保存时没传 `model` 沿用已保存的，两者都没有、或传了无效的 `model`（如所选服务商还没有模型）时报「请选择用于搜索的服务商与模型。」且设置不变。
- 由工具发起的自带搜索（`searchByTool`，只有 Chat Completions 的 DeepSeek 模型，按模型名或 `catalog` 认，智谱地址除外）：对话请求不夹带搜索字段，`config` 给出 `provider` 与 `model`，worker 提供 `web_search` 并在搜索时把 `model` 原样带回，Main 用同一服务与模型走 `modelSearch`。
  - 为什么：DeepSeek 的搜索工具与函数工具同在一个请求时，模型说完「我先去查」后搜索可能没有执行，响应却以 `stop` 正常结束，没执行的调用还不一定上报；运行循环没有本地工具调用就收尾，这一轮停在半路。单独发起时没搜成是一次失败的工具结果，模型会接着处理，搜索结果也留在会话里可供追问出处。
  - `modelSearch` 没有搜索记录时再发一次，仍没有才报错；服务商拒绝时不重试，经 `rejectSearch` 记入 `searchRejected` 并提示，下一轮起不提供 `web_search`。
  - 角色或伙伴固定了模型时 worker 带 `modelRef` 另问一次 `config`，按那个模型决定。
- 托管服务的扩展可声明某个模型不支持自带搜索（条目 `webSearch: false`）：`modelSearchable` 为假时不带字段，`nativeReason` 与代搜的 `serviceReason` 为 `model`，代搜下拉不列它。
- 服务商自带搜索：`nativeSearch` 只看服务商设置，`off` 为关，其余（缺省 `auto`、旧值 `on`）都开，不按地址判断服务商是否支持——联网方式为「模型自带搜索」时总是带上搜索工具，交给服务商去搜（2026-12-15 用户决定，`12-15-desktop-native-search-always`）。不支持的服务商以 400 拒绝时走下方「被拒回退」；接受却不搜时模型只是没有搜索，回复下方没有 `.turn-search`；以其他状态码拒绝时这一轮按普通失败结束，需要在服务商设置中关闭联网搜索。开启时 `gateway` 只对 `purpose: "chat"` 经 `onPayload` 加字段：Claude 格式 `tools` 追加 `{ type: "web_search_20250305", name: "web_search", max_uses: 5 }`（限次数是因为 pi 把 `pause_turn` 当作正常结束）；Responses `{ type: "web_search" }`；Gemini `config.tools` 追加 `{ googleSearch: {} }`；智谱 `{ type: "web_search", web_search: { enable: true, search_engine: "search_std" } }`（按地址 `open.bigmodel.cn`，优先）；DeepSeek（Chat Completions 下 `payload.model` 匹配 `/deepseek/i`，不看地址，经 new-api 等网关接入的也算；网关另起了名字的按条目的 `catalog` 认）`tools` 追加 `{ type: "deepseek_web_search" }`，不带 `web_search_options`（DeepSeek 忽略它，与搜索工具同时出现还会 400），并在首条 `system`/`developer` 字符串消息末尾接 `\n\n本轮已开启服务商自带的联网搜索：需要最新信息时直接用它搜索，不要说没有搜索工具。`，没有系统消息时在最前面插入一条 `system`（实测搜索工具与函数工具并存且没有这句时，模型 5 次只搜 1 次，加上后 6 次全搜，`12-15-desktop-deepseek-native-search`）；其他 Chat Completions `web_search_options: {}`。DeepSeek 的这组字段只用于 `modelSearch` 与「检测」的只搜索请求。提示只随 DeepSeek 搜索工具一起加：被拒重发时不挂 `onPayload`，工具与提示一起消失；其他接口不加，`web_search_options` 不是工具，对忽略它的服务商写这句会让模型以为能搜而编造结果。关闭时不挂 `onPayload`，请求体与以前逐字节相同。
- 记录：pi 跳过服务端搜索块，正文照常；`onProviderStreamEvent` 拿到同一批已解析事件，`createSearchRecorder` 记下 Claude 的 `server_tool_use` 搜索词、`web_search_tool_result` 与 `citations_delta` 来源、`usage.server_tool_use.web_search_requests` 次数，Responses 的 `web_search_call` 与 `url_citation`，Gemini 的 `groundingMetadata`，Chat 的 `delta.annotations` 与智谱的 `web_search`，DeepSeek 最后一块 `delta.server_tool_calls[].calls[]` 中 `action.type === "search"` 且 `status` 不是 `failed`（响应结束时没有结果）的调用（计 1 次调用，记 `action.queries` 与 `sources[].url/title`；`open_page` 读网页不计也不记来源）和 `usage.server_tool_use.tool_search` 次数（按搜索词计）。次数取服务商报告、搜索调用与搜索词三者最大，只有来源时计 1。结果随 `onUsage` 的 `search` 记入该轮用量（见「用量与费用」），回复正文下方 `.turn-search` 显示「联网搜索 N 次 · M 个来源」，展开列搜索词与来源（`openReplyLink` 打开）。Flower 自己的 `web_search` 是工具步骤，不记入 `search`。
- 被拒回退：开启搜索的请求在首个内容前返回 400 时，去掉字段立即重试一次（不计入重试次数），只用于会话轮次；`searchFallback: false`（代搜与检测只要搜索结果）时不重试，先 `onSearchRejected` 再按普通失败（`rejected`）结束；重试成功后 `onSearchRejected`，Main 把「服务 ID、地址、接口、webSearch、模型」组成的键（同一服务里各模型支持不一）记入本次运行的 `searchRejected`，推送一次 `notice`「「<服务>」不支持自带联网搜索，本轮没有联网搜索。需要时可在输入框「联网」切到搜索服务。」并 `announce()`；之后 `searchActive` 为假、请求不带字段，也不改给 `web_search`（不自动切换）；设置变化或重启后重新尝试。网关接受字段却没有真的搜索无法识别，靠「检测」。
- 检测：`test-native-search` 用该服务当前模型发一条不进会话的「请联网搜索今天的日期，只回答日期。」（`search: true`、`searchFallback: false`，输出上限 300，90 秒），只计入统计；记录器有结果为 `confirmed`，被拒为 `rejected`，否则 `unconfirmed`（经网关转成 Chat 格式时常见）。
- 侧边追问只提供 `web_search`：它的会话不在 `workbench.sessions` 中，`authorizeTool` 的 `findSession` 找不到，面板也没有审批卡。
- 审批卡：网站类主按钮按所选范围为「允许这一次 / 本会话内允许这个网站 / 始终允许这个网站」（`webScopeButtons`），其他类别不变；`web` 类别的说明行写明会带上右栏浏览器里的登录状态（读网页与 Agent 的 `navigate` 共用此卡）。已有「始终允许」网站规则继续适用：它此前已允许 Agent 在右栏带登录打开该网站。
- 输入框「联网」：工具栏「目标」之后的 `#web-mode-open`（`popovertarget="web-mode-picker"`），弹层复用 `write-mode-picker` 结构，三项 `[data-web-mode]`。按 `state().webSearch` 刷新：
  - 当前方式搜不了时按钮带 `data-unsupported` 警示点：`native` 下 `native` 为假，或 `service` 下 `ready` 为假；`title` 与两项说明按 `nativeReason`（「当前服务商已在服务商设置中关闭联网搜索……」「当前服务商拒绝了搜索工具，本次运行不会搜索……」）与 `serviceReason`（未填 Key、代搜服务商已删除、已关闭联网搜索）写明原因，能用时分别为「对话时带上当前服务商的搜索工具，由服务商去搜」「模型需要时调用「<服务>」搜索」；
  - `off` 为虚线框；
  - 搜索服务 `ready` 为假时该项停用（已选中时保持可点）；
  - 底部「联网设置…」经 `flowerManagement.show("web", chip)` 打开设置页；选择失败时原因写在弹层内。
- 输入框工具栏的排布见 [输入框工具栏布局](./composer-toolbar.md)。
- 设置页「联网」：`data-setting="web"`，侧栏位于 MCP 之前（设置栏目共 12 个，见「记忆」）。
  - 「联网方式」三张单选卡（`input[name="web-mode"]`，即改即存）；只展开当前方式要设的：`native` 显示由哪个服务商去搜与「试搜一次」，`service` 显示搜索服务表单，`off` 都不显示。
  - 搜索服务是单选卡（`input[name="web-provider"]`）：前 3 个直接列出，其余在「更多服务」里，选中的在其中时才展开。不用再填就能用的（Key 已存、Tavily）即选即存；缺 Key 的与代搜先填写，保存前仍用原来的并计入离开确认。企业策略 `web.providers`（`createWebSearch` 的 `allowed`）限定时 `view()` 带 `providers`，页面只列这些，Main 拒绝别的（保存与测试在模块内拦；测试代搜由 Main 执行，要先过 `requirePermitted("model")`），已存的服务不在其中时改用第一个允许的、Key 不删。
  - 「让别的模型代搜」的服务商列出没有关闭联网搜索的服务商（`nativeSearch` 为真），以及已保存的代搜服务商（已关闭时标「已关闭联网搜索」）。MCP 页不再有搜索模板（`mcpPresets` / `add-mcp-preset` 已删除），早期由模板添加的服务仍显示来源「联网搜索预设」。
