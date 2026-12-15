# 验收记录：伙伴进侧栏、同风格头像与模板改名

## 本地

- 测试：
  - `partners.test.mjs`（4 项）：`avatarPresets` 与「请选择头像。」（越界编号、表情、空、新建传 `keep`）；上传、换图删旧图、保留、换回内置头像删图；开发期表情头像读盘换成同一张内置头像（`0000000b-…` → a12）、不写盘、保存后落新格式，图片头像去掉颜色。
  - `partners-desktop.test.mjs`：`state.partners` 的摘要、简介与头像；新建的排最上、和小审发消息后回到最上、删除后不再列出。
- 结果：
  - 定向测试通过。
  - Desktop 全量 460 项：458 通过、2 跳过、0 失败。
  - `npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop` 无问题；`git diff --check` 通过。

## Windows

### `ps-candidate-1`（ASAR `870dde9d…`，187,100,216 字节）

- 私有桌面 `ps1-*`：`verify-partners`（10 项）、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages`（17 步）全部通过。
- 看截图：模板表单的 12 张头像网格、伙伴新对话页（头像、名字、简介，无 FLOWER）、侧栏 5 位加「全部 6 位」、窄侧栏只显示 5 个头像、深色 660 模板库与表单都正常。发现当前伙伴行悬停时左半边按钮单独变灰、「⋯」一侧仍是白底，一行分成两截：`.sidebar-partner-open.button:hover` 改为透明底。

### `ps-candidate-2`（ASAR `b7cfb045…`，187,100,388 字节，只改上面一行样式）

- 私有桌面 `ps2-*`：`verify-partners`（10 项）通过；截图中当前伙伴行为整行浅底加左侧强调色细条。

### Check-All 修复（CHK-001、FBK-001）与 `ps-candidate-3`（ASAR `f7d882ba…`，187,101,468 字节）

- CHK-001：`#sidebar-partner-list` 只放伙伴行，「全部 N 位」与空状态移到列表之后的 `#sidebar-partner-extra`。
- FBK-001：状态带 `partnersUnavailable`；伙伴资料读不出时侧栏显示原因 `#partner-group-unavailable`，不显示「从模板新建一位伙伴」。
- 本地：新增 `partners-desktop.test.mjs`「伙伴资料读不出时，状态带原因、侧栏列表为空」；Desktop 全量 461 项：459 通过、2 跳过、0 失败；build、typecheck 退出码 0；`biome check apps/desktop`、`git diff --check` 通过。
- 私有桌面 `ps3-*`：`verify-partners`（11 项，第七步核对列表子元素都是 listitem，第十步用版本 2 的 `index.json` 启动看到原因）、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages`（17 步）全部通过。
