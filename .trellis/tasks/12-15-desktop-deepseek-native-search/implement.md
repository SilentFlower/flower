# 执行计划

1. [x] `native-search.mjs`：
   - `withSearch` 的 Chat Completions 分支加 DeepSeek 判定、`withSearchHint`；
   - 记录器读取 `server_tool_calls` 与 `usage.server_tool_use.tool_search`；
   - 更新文件头与 JSDoc。
2. [x] `native-search.test.mjs`：
   - DeepSeek 模型 ID（含大小写变体）追加工具与提示，不带 `web_search_options`；
   - 有、无系统消息两种提示位置；`developer` 角色；原数组不被修改；
   - 智谱地址优先；非 DeepSeek 不变；
   - 记录器解析一段实测形状的 DeepSeek 分片（次数、搜索词、来源、`open_page` 不计）。
3. [x] ~~`mock-model.mjs`~~（改为在集成测试里内联 DeepSeek 格式网关，见 `verification.md`）：
   - 按工具类型记录非函数工具（`observations.tools` 中以 `type` 记）；
   - 请求声明 `deepseek_web_search` 时，最后一块附带 `server_tool_calls`、`annotations`，用量附带 `server_tool_use`。
4. [x] `web-access-desktop.test.mjs` 新增：
   - DeepSeek 模型 ID 的回环服务：对话请求带工具与提示、标题请求不带；
   - 回复下方的搜索次数与来源；
   - 400 被拒时工具与提示一起去掉；
   - 「检测」得到 `confirmed`。
5. [x] 定向测试 → Desktop 全量测试、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop`、`git diff --check`。
6. [x] Windows：
   - `verify-web-access-windows.mjs` 视需要补一步 DeepSeek 回环检查；
   - 打包候选包，跑 `verify-web-access`；
   - 用资料副本的 `newapi` 实际问一次需要实时信息的问题，确认显示「联网搜索 N 次」。
7. [x] 规范：`workbench-contracts.md` 的「联网」一节写明 DeepSeek 分支、提示与记录字段。

验证命令：
- `node --test apps/desktop/testing/native-search.test.mjs apps/desktop/testing/web-access-desktop.test.mjs`
- `npm test -w @flower-ai/flower-desktop`
- `npm run build && npm run typecheck`
- `npx biome check apps/desktop`
- `git diff --check`
- 候选包：`npm run package:windows -w @flower-ai/flower-desktop -- … --version 0.1.14`

回滚点：`withSearch` 的 DeepSeek 分支和记录器的两段识别，回退即恢复 `web_search_options`。
