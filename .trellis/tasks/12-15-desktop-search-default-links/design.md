# 设计：网址链接识别、表格外框与联网方式切换

## 1. 网址链接识别（R1）

- 位置：`ui/markdown-syntax.mjs` 新增导出 `urlTokenizer(Tokenizer)`，返回 marked 的 `tokenizer` 覆盖对象 `{ url(src) }`。对话渲染（`ui/markdown.js` 的 `new marked.Marked`）与导出（`conversation-export.mjs` 的 `new Marked`）都传入 `tokenizer: syntax.urlTokenizer(…Tokenizer)`，两处行为一致。
- 做法：先用默认实现 `Tokenizer.prototype.url.call(this, src)` 得到链接；它的 `raw` 中出现全角标点时，只把该位置之前的部分交给默认实现重新识别，返回新链接；没有全角标点时返回 `false`，交回默认实现。
  - 只改 GFM 自动链接（裸网址与 `www.`），不碰 `[文字](网址)` 显式链接与 `<网址>`。
  - 截断后的前缀再交给默认实现，目的是保留它的结尾标点回退、`www.` 补 `http://` 与邮箱规则，不另写一套网址解析。
- 全角标点集合：`U+3000–U+303F`（`。、「」『』【】《》〔〕`等）、`U+FF00–U+FFEF`（`（），：；！？＂＇`等）、`U+2018–U+201F`（`‘’“”`）、`U+2026`（`…`）、`U+2014`（`—`）。这些字符不会以未编码的形式出现在真实网址中。
- 取舍：汉字本身不截断。`https://zh.wikipedia.org/wiki/杭州` 这类路径带中文的网址保持完整；代价是「打开https://a.com然后」这种网址后直接接汉字、中间没有标点或空格的写法仍会连在一起（模型回复里少见）。

## 2. 表格外框（R5）

- `ui/components.css`：`.markdown-reply .markdown-table-scroll` 增加 `width: fit-content`。已有的 `max-width: 100%` 与 `overflow: auto` 不变，所以窄表格外框贴合表格，宽表格仍限制在回复宽度内横向滚动。
- 右栏预览另有 `:where(#panel-content) .markdown-table-scroll table { width: 100% }`，需先核对右栏是否也命中 `.markdown-reply`。若命中，给右栏保留整宽（`width: auto`），避免它的表格跟着收窄。
- 复制为图片、导出 HTML 沿用各自现有样式，不在本项改动范围。

## 3. 联网方式（R2–R4、D1、D2）

### 3.1 设置文件

`web-search.json` 增加 `mode`：

```js
{ mode: "native" | "service" | "off", provider: <服务 id> | "model", model?: { serviceId, modelId }, keys: { … } }
```

- `mode` 只决定联网搜索的方式：
  - `native`：对话模型自带搜索（缺省）。对话模型支持时请求带搜索字段；不支持或被拒时不搜索，也不提供 `web_search`。
  - `service`：模型用 `web_search` 工具调 `provider`。对话请求不带自带搜索字段。
  - `off`：不搜索。
- `provider` 只表示「搜索服务」选的是哪个，不再取 `off`。`"model"` 即原来的「用模型自带搜索」，改名为「指定模型代搜」，避免与 `native` 混淆。
- 读取规则（`load`），同时作为迁移：

| 文件状态 | 结果 |
| --- | --- |
| 不存在或损坏 | `{ mode: "native", provider: "tavily" }` |
| 有合法 `mode` | 原样 |
| 旧文件无 `mode`，`provider: "off"` | `mode: "native"`，`provider: "tavily"`（旧「关闭」只停 Flower 的搜索、不影响自带搜索，与新的 native 行为相同） |
| 旧文件无 `mode`，`provider` 为某个服务或 `model` | `mode: "service"`，`provider` 不变（明确选过的服务保持可用，R4） |
| `provider: "model"` 但 `model` 无效 | `provider` 回落为 `tavily`，`mode` 按上两行判断 |

- 「搜索服务」没选过时缺省为 Tavily：它是唯一不填 Key 就能用的服务。设置页显示顺序把它排到其他服务之后，不再是缺省的联网方式。
- `save({ mode?, provider?, key?, model? })`：输入框只传 `mode`；设置页的搜索服务表单传 `provider`、`key`、`model`，不改 `mode`。两类写入走同一串行链。`mode` 非法时报「请选择联网方式。」。
- `view()` 增加 `mode` 与 `ready`（`available()` 非空）。`available()` 改为只看搜索服务是否可用，不受 `mode` 影响。`search()` 中「已在设置关闭」的分支改为按 `mode !== "service"` 报错。

### 3.2 Main

- Main 缓存当前 `mode`：`loadLocal` 时读一次，`save-web-search` / `set-web-mode` 后更新。理由：`gateway()` 同步决定请求是否带搜索字段，不能每次异步读文件。
- `gateway`：`search: !offline && webMode === "native" && searchActive(service)`。
- `webCall` 的 `config`：
  - `provider`：`webMode === "service"` 时为 `await webSearch.available()`，否则为 `null`；
  - `native`：`webMode === "native" && searchActive(settings)`。
  - worker 现有的 `search: Boolean(web?.provider) && !web?.native` 不用改：native 模式下 `provider` 为空，不会提供 `web_search`，也就不会自动改用搜索服务（D1）。
- 被拒（`onSearchRejected`）：仍记入 `searchRejected`，并重试一次去掉搜索字段的请求（本轮照常回答）。提示文案改为「「X」不支持自带联网搜索，本轮没有联网搜索。需要时可在输入框「联网」切到搜索服务。」，并推送状态，让输入框立即显示「不支持」。
- 新 IPC `set-web-mode(mode)`：只改 `mode`，返回 `view()`，并推送状态。`save-web-search` 保持原签名，不接收 `mode`。两者都先调 `requireWritableWorkbench()`。
- `state()` 增加 `webSearch: { mode, service, ready, native }`：
  - `service`：当前搜索服务的显示名。代搜写「服务商 · 模型」。
  - `native`：`searchActive(settings)`，即当前对话模型此刻能否自带搜索，包含本次运行被拒的情况。
  - 这些都取自缓存，`state()` 保持同步。

### 3.3 输入框「联网」切换（R3）

- 工具栏「目标」之后加按钮 `#web-mode-open`：地球图标、「联网」字样与下拉箭头，`popovertarget="web-mode-picker"`。不同状态的显示：
  - `off`：按钮弱化显示。
  - `native` 但对话模型不支持：按钮带提示点，`title` 写明原因。
  - 窄窗（会话区 < 700 像素）：「计划」「目标」「联网」三个按钮都只留图标，文字按 `.sr-only` 写法隐藏、仍作按钮名称。原先「计划」「目标」不收起，加上「联网」后工具栏左侧会压到模型选择上（Windows 实机发现）。
  - 工具栏布局：主输入框的 `.composer-toolbar`（含 `.composer-start`）改为 `auto minmax(0, 1fr)`，右侧 `justify-content: flex-end`。左侧按钮始终保持完整宽度，空间不够时由右侧的模型名省略显示。原布局 `minmax(0, 1fr) auto` 让右侧按内容取宽，模型名较长时左侧会被压到右侧下面。侧边追问的工具栏没有左右分区，保持原布局。
- 弹层 `#web-mode-picker` 复用 `write-mode-picker` 的结构与样式（标题「联网搜索」），三个选项：
  - 模型自带搜索：说明随状态变化。支持时为「用「服务名」自带的联网搜索」；不支持时为「当前模型不支持，不会联网搜索；可切到搜索服务」。
  - 搜索服务：说明为当前服务名。未配置时为「未配置」，选项停用。
  - 关闭：「不联网搜索；读取网页不受影响」。
  - 底部链接「联网设置…」：打开设置 › 联网。
- 选择后调用 `flower.setWebMode(mode)`，失败时在弹层内显示原因。全局生效（D2），下一次授权时生效；正在运行的轮次不受影响。

### 3.4 设置 › 联网 页（R2）

- 页头说明改为：联网方式在这里或输入框「联网」中切换；缺省用对话模型自带的搜索。
- 新增「联网方式」分段选择：模型自带搜索（缺省）、搜索服务、关闭。即改即存，与输入框是同一个值。
- 「搜索服务」表单（原表单）：
  - 服务顺序改为：百度千帆、LangSearch、博查、智谱、指定模型代搜、Tavily、Exa、Brave；去掉其中的「关闭」项。
  - 只有联网方式为「搜索服务」时才生效；为其他方式时，表单上方注明「当前联网方式不使用搜索服务」，表单仍可编辑保存。
  - `searchProviders` 的显示顺序同步调整。
- 「指定模型代搜」的服务商列表只列 `nativeSearch` 为真的服务商。不支持的服务商不列出，并说明「只列出已开启自带联网搜索的服务商；网关接入的服务商先在服务商设置里「检测」并开启」。没有可选服务商时保存被拒，原错误文案不变。

### 3.5 兼容与回滚

- 旧版本读到带 `mode` 的文件时会忽略该字段，`provider` 仍是合法服务，回滚不损坏设置。旧版本不认识的只有 `provider` 不再取 `off` 这一点，没有影响。
- 首次升级的用户不写盘，直接按缺省读取，所以「不存在文件」的用户都得到 `native`。
- 本任务不改服务商条目的 `webSearch: auto|on|off`，也不改 `nativeSearch()` 的判定。

## 4. 已排除

- new-api 联网插件：已调研，不纳入本任务，也不改代码（见 `research/new-api-web-search.md`）。new-api 上的 DeepSeek 改用 Anthropic Messages 接口并开启自带搜索即可。
