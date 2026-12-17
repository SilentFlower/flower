# 验收记录：Desktop 联网（读取网页与联网搜索）

## 候选包

- `web-candidate-1`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/web-candidate-1 --version 0.1.14`。ASAR SHA-256 `7d94ab4efbfada23fb7bc65b4e872ca2a08c29302b4583811b12d3707e87541b`，186,548,127 字节。版本号 0.1.14 仅用于本地验收。打包后只改过测试脚本、规格与任务文档。

- `web-candidate-2`：Check-All 修复（CHK-001、CHK-002）后的候选包，同样命令；ASAR SHA-256 `9c5dfa2f6617d6bb2a6ffede56cec8f0d4902703104bf1049172f95cbcd0e283`，186,548,687 字节。

- `web-candidate-3`：加入 D7「用模型自带搜索」后的最终候选包，同样命令；ASAR SHA-256 `702836773927943e113587298263ae824558aabbdf83869182709c7bc430a3bc`，186,557,483 字节。

## D7 用模型自带搜索

- 本地：Desktop 全量 390 项，388 通过、2 跳过、0 失败（新增 `web-search.test.mjs` 第 5 项、`web-access-desktop.test.mjs` 第 4 项）；`npm run build`、`npm run typecheck` 退出码 0；Biome 无问题；`git diff --check` 通过。
- Windows（`web-candidate-3`）：`web4-web-access` 9 项全部通过，第 9 项为设置页选服务商与模型并测试、Chat 格式对话的 `web_search` 由 Claude 格式模拟服务代搜，回复带来源与摘要；`web4-settings` 设置页 17 步通过（联网栏目新增服务商与模型两行）。
- 真实网关（`web-probe\na2`，脚本 `newapi-delegate.mjs`，用户资料副本 `newapi`，接口改为 Claude 格式、地址保持 `https://ai.flower-cli.com/v1`，Key 保留且未读取）：

| 项 | 结果 |
| --- | --- |
| A：`deepseek-flash` 自带搜索「检测」 | `confirmed`，5.4 秒 |
| B：设置 › 联网选「用模型自带搜索」= `deepseek-flash`，对话「请用 web_search 搜索今天的一条科技新闻…」 | 成功，27 秒；对话模型并行调用 2 次 `web_search`，各由 `deepseek-flash` 代搜（共搜索 4 次、20 个来源，计入当轮并显示在回复下方），随后读 4 个网页核对，给出 IT之家当天新闻的标题、日期与网址 |

- 费用：对话轮共 7 次模型调用（对话 5 次、代搜 2 次），约 0.021 美元；另有检测 1 次。调用次数多于预估的 4 次，因为对话模型并行搜了两次，又读网页核对。
- 观察：DeepSeek 搜索结果里有不少旧页面与聚合页，来源网址末尾带上游加的 `#1`；对话模型据此改读原网页核对，最终结果准确。资料副本是「完全访问」，读网页没有询问，符合权限设计。
- 结论（D6）：Chat 格式的 `web_search_options` 在 new-api 上不会触发搜索模拟（只接纯搜索请求），结果保持 `unconfirmed`；Claude 格式的 `deepseek-flash` 自带搜索可用，作为「用模型自带搜索」的推荐选择写入规格的 Normal 场景。

## Check-All（D7）修复重检（FBK-001、FBK-002）

- FBK-001：`openModelStream` 新增 `searchFallback`（缺省 true，会话轮次照旧去掉字段重试）；代搜 `modelSearch` 与「检测」传 false，服务商以 400 拒绝搜索字段时先 `onSearchRejected` 再按普通失败结束，只发 1 次请求。`native-search.test.mjs` 断言不回退时只发 1 次并以失败结束；`web-access-desktop.test.mjs` 断言代搜报「所选模型的服务商不支持自带联网搜索。」、检测为 `rejected`，各只发 1 次。
- FBK-002：`save` 只在没传 `model` 时沿用已保存的；传了无效的（所选服务商还没有模型）报「请选择用于搜索的服务商与模型。」且文件不变。`web-search.test.mjs` 新增该断言。
- 规格 `workbench-contracts.md`（代搜、被拒回退、检测、错误表、测试要求）与 design 同步。
- 本地：Desktop 全量 390 项，388 通过、2 跳过、0 失败；build、typecheck 退出码 0；Biome 无问题；`git diff --check` 通过。
- `web-candidate-4`：同样命令；ASAR SHA-256 `caaa068b147de845ebe219eda597a81356a6ba6d6700fadbf622cef40d6e9dbc`，186,558,124 字节。Windows `web5-web-access` 9 项、`web5-settings` 17 步全部通过。

## Check-All 修复重检（CHK-001、CHK-002）

- CHK-001：侧边追问的会话不在 `workbench.sessions` 中、也没有审批卡，`read_web_page` 必然失败；改为侧边追问只提供 `web_search`（`worker.mjs` 的 `webTools` 按 `side` 不给读网页），PRD R7、design、规格同步。`web-access-desktop.test.mjs` 第 2 项新增断言：侧边追问请求的工具有 `web_search`、没有 `read_web_page`。
- CHK-002：网站类审批的主按钮按所选范围为「允许这一次 / 本会话内允许这个网站 / 始终允许这个网站」（`renderer.js` 的 `webScopeButtons`），其他类别不变。`verify-web-access-windows.mjs` 每次审批都断言主按钮文字。
- DOC-001：任务文档中的模板名改为实际的「资讯简报」。
- 本地：Desktop 全量 388 项，386 通过、2 跳过、0 失败；Biome 无问题。
- Windows（`web-candidate-2`）：`web3-web-access` 8 项全部通过（含按钮文字断言）；`web3-write` 写入权限回归通过（其他类别的审批按钮不变）。

## 本地

- `npm run test -w @flower-ai/flower-desktop`：388 项，386 通过、2 跳过、0 失败。新增：
  - `web-read.test.mjs` 3 项、`web-fetch.test.mjs` 4 项、`web-search.test.mjs` 4 项、`native-search.test.mjs` 5 项；
  - `web-access-desktop.test.mjs` 3 项（真实 Main、Host、worker）；
  - `permissions.test.mjs`、`permission-rules.test.mjs`、`usage.test.mjs` 各 1 项。
- 调整的既有测试：
  - `context-continuity.test.mjs` 的小窗口夹具由 6144 调到 6656：系统提示与读网页工具多了约 200 token，原窗口刚好卡在边界，首轮报「当前模型窗口放不下系统工具和本轮材料」；调整后仍触发自动压缩。系统提示与工具说明已先压到最短。
  - `mcp.test.mjs` 去掉对已删除搜索模板的断言。
- `npm run build`、`npm run typecheck`：退出码 0。`npx biome check apps/desktop packages`：无问题。

## 实现中的调整（已同步 design.md、prd.md）

- Electron 45 实测（`D:\FlowerSidebar-QA\web-probe\redirect.mjs`、`request.mjs`）：`net.fetch` 的 `redirect: "manual"` 报「Redirect was cancelled」，`follow` 时 `response.url` 为空，无法逐跳审批；`net.request` 的 `manual` 在 `redirect` 事件给出地址、可中止、不带 Cookie。读网页改用 `net.request`。
- 正文提取放在 worker：Main 只下载与渲染，几 MB 的 HTML 与 PDF 解析不阻塞 Main。
- 服务商自带搜索的记录改用 pi 的 `onProviderStreamEvent`（四种接口都支持），不自行解析 SSE。
- Flower 自己的 `web_search` 已作为工具步骤显示搜索词，不再记入回复下方的「联网搜索 N 次」。

## Windows

### 新验收 `verify-web-access-windows.mjs`（`web2-web-access`，`web-candidate-1`）

全部 8 项通过（`web1` 在第 5 项失败：脚本对主题下拉用了 `selectOption`，改为点选后 `web2` 通过）：

| 项 | 结果 |
| --- | --- |
| 读网页按网站审批 | 「自动编辑」下弹「允许读取网页？」，显示网站与网址；选「本会话内」；正文去掉导航与页脚，列表保留 |
| 脚本页 | 同网站不再询问；正文只由脚本生成的页面经隐藏窗口渲染后读到 |
| PDF 与长页 | PDF 网址读出「第 1 页」文字；长页显示范围并提示 `offset` 续读 |
| 跨网站跳转 | `/r` 跳到 `localhost` 先询问；拒绝后模型拿到「读取 localhost:P 未经批准」；选「始终」后权限规则页列出「网站 localhost:P」 |
| 设置 › 联网 | 缺省 Tavily；换百度千帆填 Key、「测试」显示「搜到 1 条结果」、保存；`web-search.json` 没有明文 Key |
| 联网搜索 | 缺省经 Tavily 免 Key（请求头 `x-tavily-access-mode: keyless`）搜索，不弹审批；百度请求带 `Bearer <Key>` |
| 代理 | 手动代理下读 `http://page.flower.test:P/article` 成功，代理记录到该请求 |
| 服务商自带搜索 | Claude 格式模拟服务开启后请求带 `web_search_20250305`、没有 Flower 的 `web_search`；回复下方「联网搜索 1 次 · 1 个来源」，展开有搜索词与「Flower 发布页」；重启后仍在 |

截图：`读网页回复.png`、`权限规则网站.png`、`联网设置.png`、`自带搜索来源.png`。

### 回归（`webr1-*`，`web-candidate-1`）

全部退出码 0：`verify-mcp-permissions`、`verify-settings-pages`（栏目数改为 11，「联网」加入标题核对清单）、`verify-model-suite`、`verify-plan-mode`、`verify-subagents`、`verify-workbench-visual`、`verify-diagnostics`、`verify-usage`、`verify-automation-plus`、`verify-write-permission`、`verify-model-reliability --tls`。

### D6 真实网关实测（`web-probe\na1`，用户资料副本 `newapi`，Brief 中同意 3～5 条）

| 接法 | 模型 | 结果 |
| --- | --- | --- |
| Chat Completions（`web_search_options`） | `deepseek-flash` | 网关接受，13.1 秒返回，`unconfirmed`（转成 Chat 格式时看不到搜索记录，与预期一致） |
| Chat Completions | `claude-sonnet-5-5` | HTTP 403「认证失败」：无法区分是这个 Key 没有该模型的权限，还是上游拒绝了搜索 |
| Claude 格式 | 两个模型 | HTTP 401：探针脚本把地址改成根地址，按「换地址清除旧 Key」规则 Key 被清掉，请求没带 Key；不是网关结论 |
| 真实对话 | `deepseek-flash` | 同上原因没带 Key，失败 |

- 401 的 3 次在网关鉴权处被拒，未到模型；计费的只有 `deepseek-flash` 检测与可能的 403 一次。
- 补测：用户随后选择 D7「做 B，顺带实测 A」，Claude 格式在地址保持 `…/v1` 下重测，结果见上方「D7 用模型自带搜索」。
