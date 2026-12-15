# 实施计划：Desktop 记忆

## 顺序

1. **存储** `workbench/memory.mjs`
   - 文件格式与校验、`modify` 串行写、编号、上限、重复、凭据形态拒绝、摘要分文件与墓碑、淘汰、清空语义、`promptView()`、累计（design §2、§6）。
   - `testing/memory.test.mjs`，照 `permission-rules.test.mjs`：缺省开启并记下起点；坏条目丢弃；各上限与中文报错；重复；凭据；编号不复用；淘汰转墓碑；按工作区清空、全部清空、重新打开后的起点。
2. **worker 接入**
   - `memory-tools.mjs`：工具定义、参数校验、明确意图判定（纯函数），配套 `testing/memory-tools.test.mjs`。
   - `request-history.mjs` 加本轮原话访问器。
   - `worker.mjs`：`init` 与 `memory` 帧；`composePrompt` 记忆段与工具说明；按场景授予工具，写入限制在 `execute` 里拦；`memoryCall` 与 `memory-result` 白名单。
   - `runtime-host.mjs`：`init` 带 `memory`，加 `case "memory"`。
3. **Main 接入**
   - `loadLocal` 创建存储；`createRuntimeHost({ memory, memoryCall })`；变更后推送并 `memory-changed`。
   - `memoryCall`：save/update/forget/search/read，含会话归属、`isCurrentRun`、自动化拒写。
   - `context-usage` 补 `memory` 字段；`cleanDeleted` 删摘要。
   - IPC 与 `preload.cjs`。
   - 集成测试 `testing/memory-desktop.test.mjs`，照 `instructions.test.mjs`：
     - 提示词顺序与编号；换工作区只带全局。
     - 子代理、侧边追问带记忆段；关掉后没有段也没有工具。
     - 「记住」写入成功；无关键词、目标续轮、批准计划、自动化、侧边追问拒写。
     - search/read 限本工作区；删除会话后摘要消失。
4. **会话摘要** `workbench/memory-summary.mjs`
   - 资格、输入拼装（全量与增量、截断、打码）、提示、生成、队列（空闲计时、`idle` 复核、启动补做、`close`）、写回核对。
   - 整理模型回落：`modelFor` 失败时用当前模型（`modelFor` 本身不改）。
   - `testing/mock-model.mjs` 分流摘要请求到 `observations.memory`。
   - 单测 `testing/memory-summary.test.mjs`：增量与全量切换、截断、计时器注入、写回核对丢弃。
   - 集成测试并入 `memory-desktop.test.mjs`：
     - 重启后补做；自动化会话、侧边追问、子代理不整理。
     - 升级前的会话不整理；用量记账与累计。
     - 指定模型发往该模型；模型删除后回落。
5. **渲染层**
   - `index.html` 侧栏按钮与 section；`ui/management.js`；`ui/memory-settings.js`（+ 样式）；`renderer.js` 初始化、`memory-changed`、上下文详情「已带入记忆」。
   - `tool-display.mjs`、`ui/agent.js`（`toolActions`、`plainTargets`），配套 `testing/tool-display.test.mjs` 补断言。
   - `ui/README.md` 组件表。
6. **全量验证**：见下方命令；核对既有测试未改计数（AC9）。
7. **Windows 验收**
   - 新脚本 `testing/verify-memory-windows.mjs`，结构照 `verify-subagent-config-windows.mjs`：
     - 记忆页开关、整理模型、资料、偏好增删改与报错。
     - 对话「记住/忘记」；重启后摘要出现。
     - 新会话「接着上次」读取到摘要；逐条删除、按工作区清空、全部清空。
     - 深色主题与 660 宽。
   - `verify-settings-pages-windows.mjs:202,207` 栏目计数改为 12，`:219-230` 加新键。
   - 回归：`verify-settings-pages`、`verify-subagent-config`、`verify-goal-mode`、`verify-plan-mode`、`verify-usage`、`verify-session-search`（若有）、工作台主流程。既有失败在改动前的候选包上跑基线对照。
8. **规格**
   - `workbench-contracts.md`：新场景「记忆：存储、提示词、工具与摘要」；更新「全局指令与 FLOWER.md」的系统提示顺序与 `guard` 表单清单。
   - `windows-verification.md`：加本项，并改错误矩阵中的栏目计数说明。
   - `.trellis/spec/flower-desktop/frontend/index.md`。

## 验证命令

```bash
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

## 风险点与回退

- 默认开启后，后台摘要请求可能干扰既有测试：第 4 步先改回环模型分流，再接队列；每步跑全量测试。
- `modelFor` 未改，子代理模型路径不受影响；`subagent-config-desktop.test.mjs` 不改即通过。
- 授权频繁调用 `composePrompt`：记忆视图只读内存，格式错误降级为无记忆，有单测。
- 回退点：
  - 第 1–3 步完成后可单独提交，此时没有后台整理，只有明确记忆。
  - 第 4 步出问题时可先不挂队列。

## 开始前检查

- 读 `workbench-contracts.md` 的「全局指令与 FLOWER.md」(:379-420)、自动标题 (:460-511)、设置与离开确认 (:522-603)、会话搜索 (:284)、删除会话 (:338)、子代理模型 (:2948)、目标模式 (:2570)，以及 `windows-verification.md`。
- 读 `research/` 三份调研。
