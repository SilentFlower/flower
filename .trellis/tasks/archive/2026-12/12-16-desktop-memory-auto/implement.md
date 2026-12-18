# Implement — 记忆自动归纳、整理旧会话与本次用到的记忆

## 步骤

- [x] 1. `memory.mjs`：条目 `auto`、工作区 `dismissed`、顶层 `autoLearn` 与 `clearedAt` 的读写与校验；手动额度只算手动条目；`learn`、`keepPreference`、`setAutoLearn`；删除自动归纳记指纹；全部清空记 `clearedAt`；`view()` 带 `auto`；`state()` 带 `autoLearn` 与条目的 `auto`。`testing/memory.test.mjs` 补用例。
- [x] 2. `memory-summary.mjs`：`learnMarker`、`learnRequest`、`parseLearned`；`summaryRequest` 返回 `inputs`。新建 `testing/memory-summary.test.mjs`（`learnRequest` 的输入截断与数据声明、`parseLearned` 的合法与非法输出、`summaryRequest` 的 `inputs`）。
- [x] 3. `memory-tools.mjs`：`memoryFrom` 保留 `auto`；`memoryPrompt` 的自动归纳段（没有时逐字不变）；两段使用说明加标记要求。`testing/memory-tools.test.mjs` 补用例。
- [x] 4. 新纯函数模块 `memory-used.mjs`：`createTrailerFilter`（片段扣留、收标记、终态改写、编号解析）与 `usedEntries(view, ids, workspaceId, partnerId)`；`testing/memory-used.test.mjs` 覆盖逐字流、跨片段的开标签、正文中的 `<`、不在末尾的标记、非编号内容、超长、只有开标签被截断（`length`）、各片段之和等于最终正文。
- [x] 5. 工作进程：`model-event` 套过滤器；顶层会话记编号、子代理只过滤；memory read 成功后记会话；`request-history.mjs` 的 `annotate` 与 `display` 带 `memoryUsed`。
- [x] 6. Main：`summarizeSession` 的归纳与 `backfill`；`learnPreferences`；IPC `set-memory-auto-learn`、`keep-memory-preference`、`start-memory-backfill`、`stop-memory-backfill`（preload 同步）；`memory-state` 的 `backfill`；关掉或清空时停止整理旧会话。
- [x] 7. 界面：`ui/agent.js` 的「本次用到的记忆」与样式；记忆页的自动归纳开关、自动归纳行（标签、引文、转为手动）、「以前的会话」组（`index.html`、`ui/memory-settings.js`、`ui/memory-settings.css`）。
- [x] 8. 回环模型：归纳请求分流（`learnReply`、`observations.learns`）。
- [x] 9. 集成测试：新建 `testing/memory-auto-desktop.test.mjs`（真实 Main、worker 与回环模型）。
  - 归纳出一条、引文不符与像凭据的不存、删除后不再归纳、关开关不请求、整理期间清空丢弃、转为手动（第 6 条替换最早的与超额报错由 `memory.test.mjs` 覆盖，是纯存储逻辑）；
  - 口径段顺序；
  - 带标记的回复：流式事件、历史、复制、导出、搜索、摘要输入、下一轮上下文、群聊发言里都没有标记，历史行带 `memoryUsed`，重启后还在；读过的会话列出（子代理只过滤不记录由工作进程按 `scope.parent` 不传记录信息保证）；
  - 整理旧会话：数量与字数、从新到旧逐个生成、停止、不归纳，排除墓碑与清空前的会话（自动化会话的排除与平时摘要同一条件 `owner.automation`）。
- [x] 10. 回归：`memory-desktop`、`partners` 相关、`group-chat-desktop`、`context-continuity`、`usage`，再跑全量。
- [x] 11. Windows：扩展 `verify-memory-windows.mjs`：自动归纳的行与转为手动、回复下方「本次用到的记忆」展开与点开会话、「以前的会话」整理与停止、深色 660 不溢出；回跑设置页与侧边追问相关脚本。
- [x] 12. 文档与规范：`workbench/ui/README.md`、`README.Windows.txt` 的记忆说明；`workbench-contracts.md` 的记忆场景补三项契约；`windows-verification.md` 更新。

## 验证命令

```bash
node --test apps/desktop/testing/memory.test.mjs apps/desktop/testing/memory-summary.test.mjs apps/desktop/testing/memory-tools.test.mjs apps/desktop/testing/memory-used.test.mjs
node --test apps/desktop/testing/memory-auto-desktop.test.mjs apps/desktop/testing/memory-desktop.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

## 回退点

- 步骤 4–5（标记）与步骤 1–3、6（归纳、整理旧会话）可分开回退；工作进程的过滤是标记的唯一入口。
