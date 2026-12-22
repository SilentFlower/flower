# Research: pi 生态子代理方案与同类产品做法（11-30）

- **方式**：只读。Cindy 安装包 `D:\cindy`（`cindy-source.json` 的 `sourceCommit e125ce62`）与本机解出的源码 `/tmp/cindy-pi-inspect-9tc1t3wy`；npm `pi-subagents@0.90.0` 解包于 `/tmp/pi-subagents-pkg.TSeUlJ`；本机 `QoneAgent@c4788b2`、`assistant-desktop@ed4334706f`；Flower `v2@a027e670`。

## 1. pi 的分层与插件的含义

| 包 | 职责 |
|---|---|
| `pi-ai` | 统一各家模型 API |
| `pi-agent-core` | `Agent` 循环：调模型、执行工具、再调模型；插话与追加队列、取消 |
| `pi-coding-agent` | 完整 pi 产品：CLI 与 SDK、内置 read/bash/edit/write 等工具、`~/.pi` 配置与凭据、JSONL 会话、扩展系统（`ExtensionAPI`）、技能、MCP、codemode、tool_search |

“pi 插件”指加载进 pi-coding-agent 的扩展。`@flower-ai/agent-runtime` 只依赖 `pi-agent-core` 与 `pi-ai`（`packages/agent-runtime/package.json`），与 pi-coding-agent 平级。Desktop 与企业 sidecar 走原生 `Agent`，code-reviewer 在 `createExecution` 中创建 pi-coding-agent 会话（`apps/code-reviewer/src/review-execution.ts:139-170`）。

## 2. 现成子代理方案

- 上游 pi-coding-agent 1.6.0 只带示例扩展 `examples/extensions/subagent`，每个子代理另起 `pi --mode json -p` 进程（`node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent/index.ts:389`）。
- `pi-subagents`（nicobailon，MIT，npm 0.90.0，350 个源文件、13 MB）：pi-coding-agent 扩展，peer 依赖 pi-coding-agent 与 pi-tui。子会话用 `createAgentSession` 创建，模型取自 pi 的 `ModelRuntime` 与 `~/.pi/agent`，工具为 pi 内置工具与磁盘发现的扩展（`src/runs/shared/child-session.js:412-560`）。另有 `@tintinweb`、`@piotr-oles`、`@johnnywu`、`@howarewoo` 等同类扩展。
- 结论：这些包要求父会话是 pi-coding-agent 会话，并由 pi 掌管模型、凭据和工具；原生 `Agent` 宿主无法加载，且子会话会绕过宿主的 `streamFn` 与工具。

## 3. 改用插件路线的代价

宿主改用 `createExecution` 并创建 pi-coding-agent 会话即可加载插件，但需要：宿主 `streamFn` 包成自定义 provider（`pi.registerProvider` 的 `streamSimple`）；宿主工具改为扩展工具并关闭内置工具；把 Flower 快照历史灌入 pi 会话（code-reviewer 一次一会话，未使用 `context.messages`）。代价：

1. pi JSONL 会话与压缩、Flower 快照与检查点并存，续接、压缩、编辑重发与回退分叉需同步。
2. 企业 sidecar 的上下文整理、纠错、送达确认与资金准入（`acme-ai-platform/ai-acme-modules/agent-runtime/src/agent.ts:265-322`）须迁入 provider 或扩展钩子。
3. 第三方插件是进程内任意代码，需另建拦截层；Cindy 因此未直接安装 `pi-subagents`（`cindy-subagent-source.ts:4-8`）。
4. Desktop 依赖增加约 40 MB（pi-coding-agent 36 MB，另有 pi-tui 3 MB、pi-mcp、pi-codemode、pi-schema）。
5. `pi-subagents` 子会话自行从 pi 配置装配模型与扩展，宿主注入的 provider 与工具能否传入子会话未验证。

## 4. 同类产品做法

| 产品 | 用 pi 的哪一层 | 模型、工具、会话 | pi 插件 | 子代理 |
|---|---|---|---|---|
| Cindy | 整个 pi 产品，`pi --mode rpc` 子进程 | 注入自研 bridge 扩展替换工具、做权限门、经 HTTP 网关接 MCP | 用户可经 Cindy 管理的独立目录安装 pi 包（`cindy_pi_command`）；子代理 `--no-extensions` 只回装 bridge | 自研扩展加持久 runner，未采用 `pi-subagents` |
| QoneAgent | pi-coding-agent SDK 进程内嵌入，`createAgentSession` | `noTools: "builtin"`，读写、搜索、命令全用自研工具并统一包权限；自有 `ModelRuntime` 注册提供方；每次运行用自有消息库重建 `SessionManager.inMemory`（`QoneAgent/apps/agent-runtime/src/pi-adapter.ts:643-748`） | `noExtensions: true`，只用 pi 自带 codemode、tool_search；插件走自有 `@qone/plugin-sdk`（`skills.ts:198-200`、`plugin-runtime.ts`） | 自研约 1900 行；子会话与父会话同一装配路径与权限包装，默认最多 3 层（`pi-adapter.ts:654-664`） |
| 小仙 | 只用 pi-ai（`packages/llm/llm-pi-ai`） | 自研 agent 循环、会话、工具与 Cordis 扩展体系 | 不用 | 自研委派服务，统一准入、取消、归属；提供方含进程内新建、进程内 fork、ACP、Codex、Claude Code（`packages/subagent/subagent/README.zh.md`） |

三者都把模型凭据、工具、权限和会话握在自己手里，不把第三方 pi 插件原样装进主运行时，子代理均为自研。

## 5. Cindy 子代理的可借鉴契约

安装版与源码一致（`/tmp/cindy-pi-inspect-9tc1t3wy/packages/maker-core/src/agents/pi/cindy-subagent-source.ts`）：

- 单个 `subagent` 工具，动作 `run / capabilities / list / get / wait / stop / steer / follow_up / resume`，`childId` 定向单个子任务（`:1531-1600`）。
- 4 个角色：scout、reviewer、planner 只读（read/grep/find/ls），worker 可写（`:182-205`）。
- 上限：一层、每次最多 8 个、同时最多 4 个、单个结果 16K 与合计 32K 字符、整体超时默认 1800 秒最长 24 小时、fork 快照 32K 字符（`:145-159`）。
- 参数：`async`、`notify`、`context: fresh|fork`、`model`、`provider`、`thinking`、`timeoutSeconds`、`isolation`。
- 结果回送：父轮结束前经 `agent_before_settle` 收集后台结果并续一轮；不唤醒已空闲的父任务；控制回执区分接受、拒绝与投递不确定（`docs/research/pi-subagent-delegation.md`）。

`pi-subagents` 0.91 用“首次调用返回使用指南”的单工具写法，README 称委派前约 300 token、委派后约 1500 token。
