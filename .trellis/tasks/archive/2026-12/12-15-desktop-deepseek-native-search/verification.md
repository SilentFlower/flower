# 验收记录：DeepSeek 模型自带搜索

## 本地

- 新增测试：
  - `native-search.test.mjs`：
    - DeepSeek 分支：经网关地址与官方地址、大小写变体、`developer` 角色、无系统消息时插入，不改原请求体；智谱地址优先，Claude 格式与非 DeepSeek 不变。
    - 记录器：按实测形状解析 `server_tool_calls`、`annotations` 与 `usage.server_tool_use`，读网页不计。
    - 经 `openModelStream`：带工具与提示、正文不受影响、用量带 `search`；400 被拒后重发的请求既没有工具也没有提示。
  - `web-access-desktop.test.mjs`：
    - 用内联的 DeepSeek 格式回环网关（`deepseek-flash`）：对话请求带 `deepseek_web_search`、不带 `web_search_options`；系统提示以 Flower 基础提示开头、以提示结尾；不提供 `web_search`；标题请求不带提示。
    - 回复用量 `search` 正确；「检测」为 `confirmed`。
    - 被拒时同一轮重发去掉工具与提示，`nativeReason: "rejected"`，下一轮不再带。
- 与 `implement.md` 的差异：
  - 没有改 `mock-model.mjs`：DeepSeek 返回形状只在这一个测试里用到，按「指定模型代搜」测试的写法内联一个网关更简单。
  - `verify-web-access-windows.mjs` 不改：DeepSeek 路径改由下方的真实实测覆盖。
- 结果：
  - Desktop 全量 447 项：
    - 第一次运行 446 通过、2 跳过，`sidebar-sessions.test.mjs`「会话时间」失败 1 次；单独连跑 3 次都通过，与上一任务记录的整套并发计时偶发相同。
    - 重跑结果：445 通过、2 跳过、0 失败。
  - `npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop` 无问题；`git diff --check` 通过。

## Windows

### `search-candidate-5`

- 包信息：0.1.14，ASAR SHA-256 `84fbe5578c31965debfe98a26639b463512d8404086a55ce043932f988819efc`，186,849,690 字节；ASAR 中含 `deepseek_web_search` 与提示文字。
- `verify-web-access`（`srch7-web-access`，私有桌面）：10 项全部通过。
- 真实实测（`D:\FlowerSidebar-QA\live-ds`，私有桌面，一次性脚本，不提交）：
  - 资料：复制自资料副本 `try-0.1.14/profile` 的 `Local State` 与 `local-workbench`；服务 `newapi`，模型 `deepseek-flash`；联网方式 `native`，`state().webSearch` 为 `{ mode: "native", service: "newapi · deepseek-flash", ready: true, native: true }`。
  - 新会话问「查一下杭州今天的天气，简短回答。」：
    - 本轮成功，`usage.search.count` 为 2，搜索词为「杭州今天天气 实时」「杭州今日天气预报 温度 空气质量」，记有来源；
    - 回复下方显示「联网搜索 2 次 · 17 个来源」；
    - 回答给出 2026-12-15 的杭州实况，并注明来源。
