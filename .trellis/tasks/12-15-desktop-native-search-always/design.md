# 设计：模型自带搜索总是带上搜索工具

## 1. 判定

- `native-search.mjs`：`nativeSearch(service)` 改为「有服务且 `webSearch !== "off"`」。删除 `officialSearch` 与官方地址表（不再有调用方）。
- `webSearchModes` 仍为 `["auto", "on", "off"]`，存储格式不变：`auto`（缺省，不写盘）与 `on` 都按开启，旧文件不用迁移。回滚到旧版本时，`auto` 恢复为按官方地址判断。
- Main 的 `searchActive`、`nativeOn`、被拒回退不变：`nativeOn` 现在对所有未关闭的服务为真，直到本次运行被拒。

## 2. 代搜是否可用

- Main 新增 `searchReady()`：
  - `webView.provider === "model"` 时，要求代搜服务商存在，且 `nativeSearch(service)` 为真；
  - 其他服务沿用 `webView.ready`。
- `config` 的 `provider`：联网方式为 `service` 且 `searchReady()` 为假时为 `null`，不提供 `web_search`。
- `state().webSearch` 增加两个原因字段，弹层两项都要说明能不能用，所以按方式分开给：
  - `nativeReason`：当前对话模型不带搜索字段时为 `"off"`（服务商设置中关闭）或 `"rejected"`（本次运行被拒）；没有模型时不给。
  - `serviceReason`：搜索服务搜不了时为 `"unconfigured"`、`"deleted"` 或 `"disabled"`。
  - `ready` 改为「没有 `serviceReason`」。

## 3. 界面

- 服务商编辑器：
  - `#service-web-search` 只有 `auto`（「开启（缺省）」）与 `off`（「关闭」）两项；读取时 `on` 显示为 `auto`；
  - 说明按 R2 改写；
  - 「检测」不变。
- 输入框弹层（`ui/web-mode.js`）：
  - 标题说明改为「模型要查资料时怎么联网搜索。对所有会话生效，从下一轮起使用。」；
  - 三项说明按 R3，原因文案按 `nativeReason` 与 `serviceReason` 取：
    - `off`：「当前服务商已在服务商设置中关闭联网搜索，这一轮不会搜索」；
    - `rejected`：「当前服务商拒绝了搜索工具，本次运行不会搜索」；
    - `unconfigured`：「「X」还没填 Key，先在联网设置中填写」；
    - `deleted`：「代搜的服务商已删除，去联网设置重新选择」；
    - `disabled`：「代搜的服务商已关闭联网搜索」。
- 设置 › 联网：
  - `modeNotes.native` 改为「对话时带上服务商自带的搜索工具，由服务商去搜；服务商不支持时这一轮不搜，可切到搜索服务」；
  - 代搜列表按 `nativeSearch` 过滤（即未关闭），说明去掉「只列已开启……网关先检测」的要求，改为「列出未关闭联网搜索的服务商」。

## 4. 测试与验收

- `native-search.test.mjs`：官方地址判断改为「未关闭即开启」；字段与记录器测试不变。
- `web-access-desktop.test.mjs`：
  - 回环网关缺省就带 `web_search_options`、`state().webSearch.native` 为真；
  - 原「切到搜索服务」流程不变；
  - 「服务商关闭后」请求不带字段、`nativeReason: "off"`；
  - 拒绝用例带 `nativeReason: "rejected"`；
  - 代搜服务商关闭联网搜索后 `ready` 为假、`serviceReason: "disabled"`，不提供 `web_search`。
- `verify-web-access-windows.mjs`：
  - 「当前模型不支持」一步改为先把回环服务商的联网搜索设为「关闭」再核对提示点与原因；
  - 另核对缺省时请求带 `web_search_options`（脚本内的回环模型记录请求键）；
  - 服务商编辑器只有两项。
- 规范：`workbench-contracts.md`「联网」一节改写判定、`nativeReason` 与 `serviceReason`、服务商选项。
