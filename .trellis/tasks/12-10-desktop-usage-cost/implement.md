# 实施计划：用量与费用

## 步骤

1. 启动：Brief 确认后运行 `python3 ./.trellis/scripts/task.py start .trellis/tasks/12-10-desktop-usage-cost`，按 `trellis-route` 在当前会话内实现，不派子代理。
2. 单价（R1）：
   - `model-settings.mjs`：新增 `describePrice`，按 `design.md` 的四步解析；`describeModel` 的 `cost` 改用解析结果。
   - `model-library.mjs`：新增 `parsePrice`；`modelRecord` 写入 `price`；`publicService` 附 `pricing`。
   - 测试：`testing/model-library.test.mjs` 补校验与识别用例，包括地址命中、官方服务商、聚合服务不采用、套餐 0 价视为没有单价、手动优先、缓存命中缺省；已有逐字比较的用例去掉 `pricing`。
3. 采集（R2）：
   - `gateway.mjs`：`openModelStream` 加 `onUsage` 与 `outputMs`。
   - `worker.mjs`：`streamModel` 的 model 帧加 `owner`。
   - `runtime-host.mjs`：`modelRequest` 透传 `owner`、`purpose`，并调用 `onUsage`。
   - `main.mjs`：gateway 闭包记下币种与服务名称；`openTitleStream` 传 `onUsage`；`cleanDeleted` 删除每轮用量文件。
   - `testing/mock-model.mjs`：新增 `usage` 选项，在流末尾发带 `prompt_tokens`、`completion_tokens`、`prompt_tokens_details.cached_tokens` 的分片。
   - 测试：在 `testing/gateway-retry.test.mjs` 或新的 `testing/usage.test.mjs` 中验证：
     - 每次调用恰好一次 `onUsage`；
     - 重试放弃的尝试不计；
     - `outputMs` 从首个实质内容算起。
4. 账本：新增 `usage-ledger.mjs`。`testing/usage.test.mjs` 覆盖：
   - 本机日期分组；
   - 按服务、模型、币种累加；
   - 没有单价时不计费用；
   - 子代理计入父轮次与 `subagentCalls`；
   - 合并写盘与退出刷新；
   - 坏文件按空账本处理；
   - 删除会话后统计不变；
   - `since` 只在首次写入时记录；
   - 四个时间段与按月汇总。
5. 每轮显示（R3）：
   - 新增 `ui/usage-format.js`，含 tokens、费用、速度的格式化。
   - Main `handle("history")` 附 `usage`；worker `historyRows` 附 `archivedUsage`。
   - `renderer.js` 新增 `receiveUsage`；`ui/agent.js` 在标题行插入 `turn-usage` 与浮层；补样式。
   - 测试：
     - 格式化边界：9,999 / 1 万 / 1 亿；费用位数与 `<$0.0001`；两种币种；
     - 旧行只显示 tokens；
     - 用量为 0 时隐藏；
     - 经真实 Main 的一轮：历史行与实时推送一致，重启后保留。
6. 统计页（R4）：
   - `index.html` 加栏目与页面；
   - `preload.cjs` 暴露 `usageStats(range)`；
   - `main.mjs` 注册 `usage-stats`，校验 `range`；
   - 新增 `ui/usage.js` 与样式；
   - 测试：`usage-stats` 拒绝未知 `range`，各时间段汇总，空状态。
7. 模型编辑页单价（R1）：
   - `index.html` 在「上下文窗口」之后加单价组；
   - `renderer.js`：
     - 打开编辑时回填（`:2419` 附近）；
     - 批量添加时隐藏（`:2436` 附近）；
     - 保存时提交（`:3007` 附近）；
     - 改动纳入离开确认：加入 `editorFields`（`:2521-2533`）；
     - 保存中与其他控件一起停用（`:2248`）。
   - 占位文字显示自动识别结果。
8. Linux 验证：
   - `npm test -w @flower-ai/flower-desktop`
   - 根目录 `npm run build && npm run typecheck`
   - `npx biome check apps/desktop`
   - `git diff --check`
9. Windows 候选包：
   - 用 `npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/uc-candidate-1 --version 0.1.12` 打 `uc-candidate-1`。
   - 经私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py` 运行下表脚本。证据前缀用未使用过的 `uc1-*`。
   - 运行前查看私有桌面显示缩放。150% 下 `verify-model-presets-windows.mjs:53` 与 `verify-panel-layout-windows.mjs:196` 是已知的环境失败，按 `windows-verification.md` 的错误矩阵处理。
10. 收尾：
    - 写 `verification.md`；
    - Check-All（按 `trellis-route`）→ Update-Spec：在 `workbench-contracts.md` 新增「用量与费用」场景 → Push；
    - 业务提交一个，任务记录提交一个。

## Windows 回归

| 范围 | 脚本 |
| --- | --- |
| 新功能：每轮用量与浮层、单价三种来源、失败与取消轮次、子代理归属、统计页四个时间段与币种分列、删除会话后统计不变、重启保留、升级前会话只显示 tokens | 新增 `testing/verify-usage-windows.mjs` |
| 模型编辑页与服务商 | `verify-model-suite-windows.mjs`、`verify-model-presets-windows.mjs`、`verify-model-catalog-restart-windows.mjs` |
| 设置栏目与离开确认 | `verify-settings-pages-windows.mjs`、`verify-diagnostics-windows.mjs` |
| 回复标题行与重试 | `verify-model-reliability-windows.mjs`、`verify-regenerate-shortcuts-windows.mjs`、`verify-ink-session-windows.mjs` |
| 子代理与压缩 | `verify-subagents-windows.mjs` |
| 整体回归 | `verify-windows.mjs`、`verify-workbench-visual-windows.mjs` |

既有漂移以 `windows-verification.md` 的错误矩阵为基线。新出现的失败要在改动前的 `vu-candidate-1` 上复跑同一脚本，区分是本次改动引起的还是既有问题。

## 回退点

- 业务改动集中在一个提交，回退时还原该提交即可。
- 新文件 `usage.json`、`sessions/usage/` 和模型条目的 `price` 字段对旧版本无害（见 `design.md`「兼容与回退」）。
