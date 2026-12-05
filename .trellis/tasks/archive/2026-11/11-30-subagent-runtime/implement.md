# 运行时子代理执行计划

## 前置

- 先读 `.trellis/spec/agent-runtime/backend/index.md` 与 `event-persistence.md`；设计见 [design.md](design.md)。
- 改 `src/*.ts` 后先 `npm run build -w @flower-ai/agent-runtime`，宿主与本包测试才能看到新代码。

## 步骤

1. **契约**：`src/types.ts` 增加 `SubagentLink`、`SubagentMode`、`SubagentRole`、`SubagentPolicy`、`SubagentLimits`、`SubagentRecord`、`SubagentControl`；`SessionScope.parent`、`SessionGrant.subagents`、`RuntimeExecutionContext.tools`、`RuntimeExecution.followUp`、`RuntimeEvent.parent`、`SessionSnapshot.subagents / parent`、`SubjectRuntime` 三个新方法；`CustomAgentMessages` 声明 `flowerSubagentResult`；`RuntimeError` 移到 `src/errors.ts`。全部可选，`index.ts` 导出新类型。
2. **消息投影**：`src/context-window.ts` 的 `modelMessages` 投影 `flowerSubagentResult`；导出 `transcriptRecords` 供 fork 快照使用。
3. **子会话解析与父子记录**：`src/index.ts` 中 runner 键包含父关联；父会话串行区内增删改 `SubagentRecord`；子会话授权核对工作区与模型；父会话恢复时把未结束记录标为中断。
4. **工具与派发**：新建 `src/subagents.ts`，实现参数校验、`capabilities`、派发、父会话级并发闸门、结果截断拼接、前台等待与取消。原生模式把工具追加到父会话工具列表，SDK 模式经 `context.tools` 传出。
5. **请求内异步**：`SessionRunner.run` 在空闲后收回本请求的 `async` 批次并 `followUp`；原生执行实现 `followUp`；取消与失败时停止这些批次。
6. **后台与投递**：后台批次不随父请求结束；父会话下次请求开始时合成回送消息，成功提交后标记已投递。
7. **fork**：按检查点投影、预算裁剪与文本渲染生成快照。
8. **控制与宿主端口**：`list / get / wait / stop / steer / follow_up / resume` 与 `listSubagents`、`getSubagent`、`controlSubagent` 共用实现。
9. **测试**：新增 `test/subagents.test.ts`，用受控 `streamFn` 覆盖 PRD 每条验收：前台并行与上限拒绝、请求内异步续一轮、后台跨请求与下次投递、声明不支持后台时拒绝、四类控制、取消父请求与不带目标的 `controlSubagent` stop、重启后中断与续跑不重放、按角色授权与越权工具、fork 快照内容与上限、选模型三种情况、SDK 模式经 `context.tools` 派发。`test/dual-host.test.ts` 事件序列保持不变。
10. **规范与发版准备**：新增 `.trellis/spec/agent-runtime/backend/subagents.md`（宿主接入契约、上限、模式语义、测试要求），更新 `index.md` 索引；新增 changeset（minor），CHANGELOG 写宿主接入方式。

## 验证命令

```bash
npm run build -w @flower-ai/agent-runtime
npm test -w @flower-ai/agent-runtime
npm test -w @flower-ai/flower-code-reviewer
npm test -w @flower-ai/flower-desktop
npm run typecheck
npx biome check .
```

## 发布（单独确认后执行）

按 README「npm 发版检查」：`npm run version-packages` → `npm install --package-lock-only` → `npm run release:verify -- --export-core <tgz>` → `npm publish <tgz>` → `npm run release`。发布是外部操作，代码提交后另行确认再执行。

## 风险与回滚点

- `src/index.ts` 的 `run()` 收尾与 `schedule()` 是改动最集中的地方：请求内异步与后台投递都挂在这里，先写失败用例再改。
- 父快照与子会话快照分别提交，父会话串行区内的记录更新不能阻塞子会话进度；测试覆盖子会话终态与父请求结束同时发生。
- 回滚：宿主去掉 `subagents` 声明即关闭；包级回退到 0.2.0。
