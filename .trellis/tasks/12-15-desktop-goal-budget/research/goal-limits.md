# 目标模式上限：各产品做法（2026-12-15 调研，只读）

源码以 openai/codex main@8eb85aeac39c（2026-12-15）为准，前缀 `https://github.com/openai/codex/blob/8eb85aeac39c3b7b1dc8ed4c6e202195f5872bff/`。

## 先说清楚「轮」

各家说的 turn（Codex 的 goal turn / continuation turn、Claude Code 的 turn、Hermes 的 continuation turn）都是一次自动续跑：模型从开始干活到给出最终回复，中间可多次调用工具。与 Flower 的「一轮」相同，不是一问一答的对话轮数。

## OpenAI Codex `/goal`

- CLI 0.128.0（2026-04-30）首发，0.133.0 起默认开启；入口有桌面 app、CLI、IDE 扩展（https://learn.chatgpt.com/codex/long-running-work ）。
- **上限只有 token 预算，没有轮数，缺省不限**：
  - 数据模型只有 `token_budget`、`tokens_used`、`time_used_seconds`（`codex-rs/state/src/model/thread_goal.rs:60-71`）。
  - 配置 `[goals] max_goal_token_budget` 同时是新目标的缺省预算与上限，缺省不设（`codex-rs/config/src/config_toml.rs:802-805`；文档原文 "Omit to leave goals without a configured limit"，https://learn.chatgpt.com/codex/config-reference ）。
  - token 计算：不含缓存命中的输入加输出（`codex-rs/ext/goal/src/accounting.rs:570-575`）；0.151.0 起子 agent 用量计入根目标。
  - 到预算软停止：状态 `budget_limited`，往当前轮注入收尾提示而不中断（`codex-rs/ext/goal/src/extension.rs:546-557`、`templates/goals/budget_limit.md:14`）。
  - 时间只统计不设限。每轮续跑提示里告诉模型已用、预算与剩余（`templates/goals/continuation.md:10-13`）。
- **防空转按轮数计**：连续 3 轮没有活动标 blocked（`accounting.rs:229-245`）；某轮出错标 blocked；账号用量上限标 `usage_limited`；模型只能在同一阻塞连续 ≥3 轮后自报 blocked（`codex-rs/tools/src/goal_spec.rs:78-90`）。
- **界面**：底栏 "Pursuing goal (12.5K / 50K)" 或没设预算时 "Pursuing goal (2m)"；"Goal unmet (63.9K / 50K tokens)"；"Goal achieved (40K tokens / 10h 12m)"（`codex-rs/tui/src/bottom_pane/footer.rs:557-593`）。桌面 app 输入框上方一条进度行，显示目标与耗时。不显示第几轮。
- **完成判断**：模型逐条核对证据后自己调用 `update_goal(status="complete")`，禁止「预算快用完就标完成」（`templates/goals/continuation.md:31-52`）。
- 新版桌面 app 在支持的模型上，`/goal` 改为开启「Persistent mode」推理档位，不可用时回退 Goal mode（`codex-rs/tui/src/chatwidget/slash_dispatch.rs:464-470`）。

## Claude Code `/goal`

- 文档：https://code.claude.com/docs/en/goal
- 没有内置上限（轮数、时间、token 都不限）；官方建议把「or stop after 20 turns」写进条件，由评审模型判断。
- 防空转：Stop hook 连续 8 次阻止停止且中间没有工具调用时强制停止（https://code.claude.com/docs/en/hooks-guide ）。
- 完成判断：每轮结束后由小模型（缺省 Haiku）评审，返回 Not yet met / Met / Impossible。
- 显示：`◎ /goal active` 与运行时长；`/goal` 显示条件、时长、已评估轮数、token 花费与评审理由。

## 其他产品

| 产品 | 上限 | 来源 |
| --- | --- | --- |
| Qoder IDE（Quest） | 缺省 10 轮，可调 | https://docs.qoder.com/user-guide/quest/goal-driven |
| Qoder CLI | `--turns N`，缺省 100 轮，到上限暂停 | https://docs.qoder.com/cli/goal-reference |
| TRAE | 未查到上限 | https://docs.trae.cn/ide_built-in-workflows |
| Cursor（文档跳转到 Grok Build） | 未查到上限；连续 3 轮无进展自动暂停 | https://docs.grok.com/build/modes-and-commands |
| GitHub Copilot CLI | 按费用 `--max-ai-credits N` | https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference |
| Kiro CLI | `--max N`，缺省 5 | https://kiro.dev/docs/cli/chat/goal/ |
| Hermes Agent | `goals.max_turns` 缺省 250 | https://hermesagent.com/docs/user-guide/features/goals |
| Command Code | 缺省 100 轮，最多 1000 | https://commandcode.ai/docs/goal |

## 结论

两个头部产品（Codex、Claude Code）都不用轮数做缺省上限；按轮数做硬上限的多是 Qoder、Kiro、Hermes、Command Code；Copilot CLI 按费用。几乎所有产品都另有「连续 N 轮无进展就停」的保护。
