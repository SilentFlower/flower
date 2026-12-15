# 验收记录：网址链接识别、表格外框与联网方式切换

## 本地

- 新增测试：
  - `markdown.test.mjs` 1 项：
    - 全角括号、句号、引号前截断；
    - 中文路径网址、半角句号结尾、`www.`、显式链接不变；
    - 截出的前缀不成网址时按普通文字显示。
  - `conversation-tier3.test.mjs` 1 项：导出 HTML 的裸网址同样截断。
  - `web-search.test.mjs` 1 项「联网方式」：
    - 迁移：旧服务 → 搜索服务；旧代搜 → 搜索服务；代搜缺选择 → 搜索服务且服务回落 Tavily；旧「关闭」 → 模型自带；空文件 → 模型自带；已有 `mode` 保持。
    - 没有文件时不写盘；只改方式时服务与已加密的 Key 不变。
  - `web-access-desktop.test.mjs` 1 项「服务商拒绝自带搜索字段」：
    - 第一次带字段被拒后去掉字段重试，本轮照常回答；
    - 提示为新文案，`state().webSearch.native` 变为假；
    - 同一运行内之后的轮次不带字段，也不提供 `web_search`。
- 按新语义改写的既有测试（缺省值变化引起）：
  - `web-search.test.mjs`：
    - 「设置」一项：缺省改为 `mode: native`、服务 Tavily；`search()` 不看联网方式（CHK-001 修复后）；`provider: "off"` 改为被拒，`save({})`、`save({ mode: "auto" })` 被拒。
    - 「各服务的请求」一项：服务覆盖改按集合比较，另断言新的显示顺序。
  - `web-access-desktop.test.mjs`：
    - 原「缺省经 Tavily 免 Key 搜索；设置里关闭后不再提供」改为：
      - 缺省模型自带，对话模型不支持时没有 `web_search`、请求不带字段、不请求 Tavily；
      - 切到搜索服务后经 Tavily 搜索，侧边追问照旧只给搜索；
      - 关闭后只剩读网页，重启后保持。
    - 原「服务商自带搜索……关闭后恢复」改为：
      - 关闭服务商自带搜索后，不再自动改给 `web_search`；
      - 服务商支持、联网方式为搜索服务时，请求不带字段并改给 `web_search`。
    - 原「用模型自带搜索」改名为「指定模型代搜」：保存代搜后需切到搜索服务，并核对 `state().webSearch.service`。
- 结果：
  - Desktop 全量 443 项：441 通过、2 跳过、0 失败；
  - `npm run build`、`npm run typecheck` 退出码 0；
  - `biome check apps/desktop` 无问题；`git diff --check` 通过。

## Windows

### `search-candidate-1`

- 包信息：0.1.14，ASAR SHA-256 `cf182f7c4234a5ee7dc0ad33317e9c796ec63c6fc143a1963233fa7469759326`，186,846,426 字节。
- `verify-web-access`（`srch1-web-access`）10 项全部通过，其中本次新增或改写的有：
  - 设置 › 联网：缺省「模型自带搜索」，非搜索服务时注明「设置暂不生效」；服务顺序为百度千帆、LangSearch、博查、智谱、指定模型代搜、Tavily、Exa、Brave；保存服务不改联网方式。
  - 输入框「联网」：
    - 回环模型不支持自带搜索，按钮带提示点，标题写「当前模型不支持，不会联网搜索」；
    - 这一轮工具里没有 `web_search`，也没请求 Tavily；
    - 弹层两项说明正确；
    - 切到「搜索服务」即时保存，提示点消失。
  - 切到搜索服务后 `web_search` 经 Tavily 免 Key 搜索。
  - 自带搜索步骤前经输入框切回「模型自带搜索」，Claude 格式服务开启后提示点消失；请求带服务端搜索工具，重启后来源仍在。
  - 指定模型代搜：
    - 设置页显示输入框切换后的值，在设置页切到「搜索服务」即改即存；
    - 代搜列表只有已开启自带搜索的「Claude 模拟」；
    - 代搜回复带来源与摘要。
- 回归通过：`verify-settings-pages`（17 步）、`verify-ux-tier3`（工作台主流程）、`verify-memory`（6 项）。
- `verify-markdown` 第一次运行（`srch1-markdown`）在新增的第三轮失败：「Host 未调用隔离浏览器替身」。
  - 原因：脚本写错。脚本中途重启过应用，`boot()` 会清空已打开链接的记录，第三轮却按累计 3 条等待。
  - 处理：改为只等这一条，产品未改。改后重跑（`srch2-markdown`）通过：
    - 网址链接为 `https://example.test/home`，句尾「），搜索框已经获得焦点。」不在链接内；
    - 窄表格外框 128 像素、表格 126 像素，回复宽 428 像素；宽表格仍在框内（426/426）。
- 截图发现输入框工具栏在 660 宽窄窗下重叠：「联网」按钮只留图标后，左侧按钮仍超出自己那一栏，压到了模型选择上。
  - 原因：「计划」「目标」在窄窗下并不收起（设计稿中「与计划、目标一样只留图标」的前提不成立），加上「联网」后左侧放不下。
  - 处理：
    - 窄窗（会话区 < 700 像素）下「计划」「目标」「联网」三个按钮都只留图标，文字按 `.sr-only` 的写法隐藏，按钮名称不变；
    - `verify-markdown` 增加「窄窗下工具栏左右不重叠」断言。

截图：`srch1-web-access/联网切换.png`、`srch2-markdown/深色窄窗-链接与窄表格.png`。

### `search-candidate-2`

- 包信息：含窄窗工具栏修复，ASAR SHA-256 `5a957ba2a770cd0efb21a188c890532b6e3fad56b31ae85c08629e21b724b434`，186,846,762 字节。
- `verify-web-access`、`verify-plan-mode`、`verify-goal-mode`、`verify-ux-tier3` 通过（`srch3-*`）。
- `verify-markdown` 的新断言仍失败：「窄窗下工具栏左右不重叠：{"start":444,"end":424.6}」。
  - 「计划」「目标」「联网」都只剩图标后，「联网」按钮仍与上下文圆环重叠约 20 像素。
  - 原因：工具栏是 `minmax(0, 1fr) auto` 网格，右侧按内容取宽；重叠程度取决于模型名长短。改动前的 `scr3-goal-mode/08-深色窄窗.png` 中模型名 `local-test` 较短，没有重叠；本脚本的 `markdown-local` 较长，就重叠了。
  - 处理：主输入框的工具栏改为左侧按内容取宽、右侧占余下空间并靠右，模型名在空间不够时省略；侧边追问的工具栏没有左右分区，不受影响。

### `search-candidate-3`

- 包信息：含工具栏布局修复，ASAR SHA-256 `1a460f492fedf416e46e4c0215eb44422ebf20a424ca3d2de1330a81c46fbc5b`，186,847,058 字节。这是最终候选包。
- 7 项全部通过（`srch4-*`）：
  - `verify-markdown`：
    - 链接只覆盖网址；
    - 窄表格外框 128 像素、表格 126 像素；
    - 窄窗工具栏左侧右边界 444 像素、右侧从 449 像素开始，模型名省略为「markdow…」，没有重叠。
  - `verify-web-access`（10 项）；
  - `verify-plan-mode`、`verify-goal-mode`（各含深色 660 窄窗）；
  - `verify-ux-tier3`（工作台主流程）、`verify-ux-tier2`（含侧边追问）、`verify-workbench-visual`（深色窄窗下的设置入口、技能格式、新建计划与右栏页签）。
- 改样式后本地全量复跑：443 项，441 通过、2 跳过、0 失败。

截图：`srch4-markdown/深色窄窗-链接与窄表格.png`。

## Check-All 修复

| 问题 | 修复 | 验证 |
| --- | --- | --- |
| CHK-001 `P2`：一轮中途切换联网方式会影响这一轮剩下的搜索，普通搜索服务与代搜表现不一致 | `web-search.mjs` 的 `search()` 去掉联网方式检查：是否提供 `web_search` 已在每轮授权时决定，执行时不再重复判断，与代搜一致 | `web-search.test.mjs` 改为「联网方式为模型自带时仍可搜索」；是否提供工具由 `web-access-desktop.test.mjs` 的模型自带、关闭两种情况覆盖 |
