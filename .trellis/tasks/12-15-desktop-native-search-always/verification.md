# 验收记录：模型自带搜索总是带上搜索工具

## 本地

- 改写的测试（语义变化引起）：
  - `native-search.test.mjs`：原「自动开启只认官方地址」改为「没有关闭就算开启」。四种地址在缺省、`auto`、`on` 下都为真，`off` 为假。
  - `web-access-desktop.test.mjs`：
    - 缺省 `state().webSearch` 为 `{ mode: "native", service: "Tavily", ready: true, native: true }`。回环网关的对话请求带 `web_search_options`，不提供 `web_search`，不请求 Tavily。
    - 自带搜索一项：
      - 缺省 `auto` 即 `nativeSearch: true`，旧值 `on` 同样为真；
      - 服务商设为 `off` 后请求不带字段、不提供 `web_search`，`nativeReason: "off"`；
      - 改回 `auto` 后原因消失；切到搜索服务时不带字段、改给 `web_search`。
    - 拒绝一项：补 `nativeReason: "rejected"`。
    - 代搜一项新增：代搜服务商把联网搜索设为 `off` 后，`ready: false`、`serviceReason: "disabled"`，下一轮工具里没有 `web_search`。
  - `usage.test.mjs`：
    - `setup` 中回环服务商设 `webSearch: "off"`。
    - 原因：「失败轮次」一项在第二次请求注入一次 400 想让这一轮失败；自带搜索缺省开启后，这次 400 触发了去掉搜索字段的重试，重试成功，这一轮变成成功。用量测试只核对用量，与关闭记忆的做法相同。
    - 真实的请求错误在重试时会再次 400，这一轮照样失败，也不会被记为「不支持搜索」。
- 结果：
  - Desktop 全量 443 项：441 通过、2 跳过、0 失败。
    - 中间一次全量运行中 `sidebar-sessions.test.mjs`「会话时间」失败 1 次；单独连跑 3 次都通过，之后全量运行也通过，判为整套并发时的计时偶发。
  - `npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop` 无问题；`git diff --check` 通过。

## Windows

### `search-candidate-4`

- 包信息：0.1.14，ASAR SHA-256 `255b39d693df0d489a1038221363238cc190fb6eb32b2f00280f66ad9ad22930`，186,847,637 字节。
- `verify-web-access` 的「输入框联网」一步改写为：
  - 缺省时回环网关不带提示点，这一轮请求带 `web_search_options`；
  - 服务商编辑器的联网搜索只有 `auto`、`off` 两项；
  - 回环服务商设为「关闭」后，按钮带提示点，标题与弹层写「已在服务商设置中关闭联网搜索」，请求不带字段，不请求 Tavily；
  - 「搜索服务」说明为「模型需要时调用「Tavily」搜索」；切到搜索服务后提示点消失。
- 自带搜索一步的弹层说明改为核对「由服务商去搜」。
- 结果：
  - `verify-settings-pages`（17 步，含服务商编辑器）、`verify-ux-tier3`（工作台主流程）通过（`srch5-*`）。
  - `verify-web-access` 第一次运行（`srch5-web-access`）在第 5 步失败：设置页「联网方式」说明已按计划改为「对话时带上服务商自带的搜索工具，由服务商去搜；……」，脚本仍断言旧文字「不支持时不联网搜索」。
    - 处理：断言改为新文字，产品未改。
    - 改后重跑（`srch6-web-access`）10 项全部通过。
  - 之后只改了脚本中两处说明文字（注释与记录标题里的「只列出已开启自带搜索」改为「没有关闭联网搜索」），不影响断言。
