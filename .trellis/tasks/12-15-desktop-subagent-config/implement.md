# 实施计划：Desktop 子代理可配置

## 顺序

1. **运行时开关**（`packages/agent-runtime`）
   - `SubagentPolicy` 加 `report?: boolean`、`workflow?: boolean`；`report_to_parent` 工具、`SubagentRecord.reports`、`flowerSubagentReport` 消息与 `context-window` 处理；运行中经 `steer` 送达、空闲时并入下次回送。
   - `tasks[]` 的 `id`/`after` 校验与依赖调度、前置结果拼接、前置失败传递、重启续跑。
   - `test/subagents.test.ts` 补用例；`dual-host` 不改；更新 `.trellis/spec/agent-runtime/backend/subagents.md`。
   - 验证：`npm test -w @flower-ai/agent-runtime`、`npm run typecheck`。
2. **角色目录** `workbench/agents.mjs`
   - 解析与写回（保留未知 YAML 字段）、工具范围换算、个人存储、工作区扫描与缓存（含 WSL 助手签名）、合并覆盖、令牌、运行策略。
   - Claude Code 来源：在 `skill-sources.mjs` 加 agents 扫描（主目录 `agents/*.md`、插件 `agents/`），复用发行版发现。
   - `agents.test.mjs`。
3. **模型引用**
   - Main：`configure` 帧加 `models` 目录；`gateway` 支持 `modelRef`；`usageSource` 按实际模型。
   - `runtime-host.mjs` 透传 `modelRef`；worker `streamModel` 在子会话用角色模型时带上。
   - 单测：模型目录生成不含敏感字段、按引用开流、记账模型名、引用缺失回退。
4. **worker 接入**
   - `subagentPolicy` 读角色目录与运行策略，开 `report`、`workflow`；授权按角色给工具、提示词、模型；点名注入。
   - 既有 `testing/subagents.test.mjs`、`plan-mode-host.test.mjs`、`goal-mode-desktop.test.mjs` 等测试不改即通过。
5. **Main IPC 与提交**
   - 角色管理 IPC、`composerAgents`、导入预览与导入；提交、排队、重发带 `agent` 的校验与记录；`preload.cjs`。
6. **渲染层**
   - 「技能与扩展」子代理筛选、行、`ui/agent-editor.js` 表单、运行策略、导入预览分组。
   - 「@」角色分组与 `#composer-agent` 标签、气泡与排队显示。
   - 子代理卡片：角色名、模型、汇报、等待前置；`receiveSubagent` 在汇报结果时重读列表。
7. **集成测试** `subagent-config-desktop.test.mjs`（回环模型两套服务商）。
8. **Windows 验收**
   - 新脚本 `verify-subagent-config-windows.mjs`：新建个人角色并选第二个模型、工作区 `.claude/agents`（WSL 工作区）、导入、内置停用与恢复默认、只读与可写、运行策略（上限 1、关后台）、点名、汇报、工作流、深色与 660 宽。
   - 回归：`verify-subagents`、`verify-plan-mode`、`verify-goal-mode`、`verify-skills-plus`、`verify-slash-instant`、`verify-usage`、`verify-settings-pages`、`verify-write-permission`。`verify-windows.mjs:458` 与 `verify-management-pages` 是已知 WSL 菜单漂移，跑基线对照。
9. **规格**：`workbench-contracts.md` 新场景「子代理可配置：角色目录、模型、点名、汇报与工作流」，更新子代理场景与「@」补全；`windows-verification.md` 加本项；`index.md`。

## 验证命令

```bash
npm test -w @flower-ai/agent-runtime
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop packages/agent-runtime
git diff --check
```

## 风险点与回退

- 运行时改动先单独完成并通过全部运行时测试，再接 Desktop；Desktop 不开 `report`/`workflow` 即回到旧行为。
- `main.mjs` 的 `gateway` 与 `usageSource` 改动影响所有模型请求：主会话不带 `modelRef` 的路径保持原样，单测覆盖。
- WSL 工作区扫描 `.claude/agents`：沿用技能的缓存与助手签名，Windows 上量点开会话与「@」的耗时。

## 开始前检查

- 读 `.trellis/spec/agent-runtime/backend/subagents.md`、`workbench-contracts.md` 的子代理、技能、计划模式、目标模式场景与 `windows-verification.md`。
- 确认 `flower-08` 会话仍只动 `apps/release-agent`，不碰其文件。
