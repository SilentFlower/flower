# 记忆、偏好与会话摘要（校验矩阵与测试）

## Scenario: 记忆：资料与偏好、memory 工具与会话摘要（含自动归纳、本次用到的记忆与整理以前的会话）（校验、场景与测试）

> 契约与签名见 [记忆、偏好与会话摘要（契约与签名）](./memory.md)。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 偏好为空 / 超过 200 字 | 「偏好不能为空。」/「每条偏好最多 200 字。」 |
| 范围合计超过 1200 字 | 「全局偏好合计最多 1200 字，请合并或删除旧条目。」（工作区为「本工作区偏好…」） |
| 像密码、密钥或令牌 | 「内容像是密码、密钥或令牌，不能保存到记忆。」 |
| 编辑成同范围已有内容 / 条目不存在 | 「已有相同的偏好。」/「这条偏好已不存在。」 |
| 新增工作区偏好但工作区未授权 | 「请选择已授权的工作区。」 |
| 整理模型不在模型库 | 「请选择模型库里的模型。」 |
| 本轮没有记住类字眼或证据不是原话 | 工具报错「未修改记忆：用户本轮没有明确要求记住或忘记，或 evidence 不是用户本轮原话。」 |
| 侧边追问 / 自动化运行写入 | 「未修改记忆：侧边追问只能查看记忆。」/「…自动化运行只能查看记忆。」 |
| read 其他工作区或当前会话 | 「本工作区没有这个会话，请用 search 结果里的 conversation。」 |
| memory.json 读不出或格式未知 | 本次关闭；修改报「记忆文件暂时无法读取，为免覆盖已保存的内容，本次不带入记忆，也不能修改；重启 Flower 后再试。」 |
| 摘要文件读不出 | search/read/删除摘要报「会话摘要暂时无法读取，请稍后再试。」 |
| 转为手动或编辑自动归纳后超过手动额度 | 「本工作区偏好合计最多 1200 字，请合并或删除旧条目。」 |
| 归纳回复不是合法 JSON / 请求失败或超时 / 写入失败 | 不写入，日志 `memory-learn-failed`；摘要照常保留 |
| 归纳期间关掉记忆或自动归纳、清空 | `learn` 返回 `skipped: "changed"`，整批丢弃 |
| 开始整理以前的会话时记忆关闭 / 没有模型 | 「记忆已关闭。」/「请先配置模型。」 |
| 标记不在末尾、内容不是编号、超过 120 字、只有开标签 | 原样保留在正文里，不记录 |

### 5. Scenarios and Examples

- Normal：用户说「记住以后日期写全」，模型 `memory({ action: "save", text: "日期写全", evidence: "记住以后日期写全" })` → 结果「已保存为 w2（本工作区）…」，步骤「记住 · 日期写全」，`memory-changed` 推送，下一轮系统提示含 `- w2（本工作区）日期写全`。
- Base：记忆开启但没有内容时，口径段不变，只多 `memory` 工具与 `memoryGuide` 一行；关闭后两者都没有。
- Incorrect use（测试）：依赖统计调用次数、且中途重启的测试不关记忆。重启后补做的摘要异步计入用量，计数时多时少：

  ```js
  await desktop.restart();
  assert.deepEqual(await api.usageStats(range), expected);   // 偶尔多 1 次调用
  ```

- Correct handling：这类测试在 `setup` 里 `await api.setMemoryEnabled(false)`（`usage.test.mjs`、`verify-usage-windows.mjs`），摘要用量由 `memory-desktop.test.mjs` 核对。回环模型按「生成会话记忆摘要」标记把摘要请求记到 `observations.memory`，不计入对话请求。
- Normal（自动归纳）：不说「记住」只说「以后金额都用万元，保留两位小数」，重启补做摘要后回环模型的 `learnReply` 回 `{"preferences": [{"text": "金额用万元，保留两位小数", "quote": "以后金额都用万元，保留两位小数"}]}` → 本工作区多一条带 `auto` 的偏好，下一轮口径段在手动与全局之后带上 `- w1（本工作区 · 自动归纳）…`。
- Normal（标记）：回复分片为「金额已按万元」「列出。\n<mem」「ory-used>w1 g1 w9</memory-used>」→ 界面收到的 `text_delta` 拼起来是「金额已按万元列出。」，历史行 `memoryUsed.entries` 为 w1、g1（w9 对不上丢弃），复制、导出、搜索、摘要输入与下一轮上下文都没有标记。
- Incorrect use（记忆累计次数）：摘要写好后还有一次归纳请求，同样计入 `stats` 与按天用量：

  ```js
  await until(() => memoryCalls().length === 1);
  assert.deepEqual((await api.memoryState()).stats, { calls: 1, tokens: 120 });   // 归纳请求到来后变成 2
  ```

- Correct handling：先等 `fixture.observations.learns.length === 1`，再轮询 `stats.calls === 2` 后断言 `{ calls: 2, tokens: 240 }`；回环模型把归纳请求记在 `observations.learns`（缺省回 `{"preferences": []}`），不计入对话请求与摘要请求。
- Incorrect use（在运行时之后改正文）：只在 `store.save` 或界面里去掉标记，运行时已用 `text_delta` 拼出 `record.text`、用 `done.message` 存了会话消息，复制、搜索、下一轮上下文仍带标记。Correct handling：只在 worker 把事件推给运行时之前过滤（`pushModelEvent`），`fail()` 补发的 `error` 也走同一入口，扣住的尾巴才不会丢字。

### 6. Tests Required

- `testing/memory.test.mjs`：
  - 缺省开启与起点；重新打开改起点；编号与重复；编辑冲突；上限与凭据；资料限长；整理模型引用。
  - 写回丢弃条件；打码、截断与 200 条淘汰；全部清空与删除会话；损坏备份；读不出或格式未知不写盘；删光后重启与全部清空后编号不复用；摘要文件读不出。
- `testing/memory-tools.test.mjs`：视图规范化（只认 `auto === true`）、提示段格式与顺序（自动归纳在全局之后并注明优先级）、使用说明的标注要求、明确要求判定、参数校验、写入先判定再请求 Main。
- `testing/memory.test.mjs` 另核对：自动归纳的引文与各类丢弃原因、`auto` 落盘与重启读回、手动额度只算手动条目、5 条满时替换最早的、`replaces` 原位替换与非自动归纳被拒、删除后按内容或引文都不再归纳（重启后仍有效）、关开关/清空/关记忆后 `skipped`、`keepPreference` 与编辑后占额度及超额报错、全部清空记 `clearedAt`。
- `testing/memory-summary.test.mjs`：`summaryRequest` 的 `inputs`、`learnRequest` 的截断（每条 2000、合计 8000 留最近的）、打码与数据声明、`parseLearned` 的合法与非法输出、`summaryChars`、队列选项交给 `run` 并合并、`discard` 只移出排队中的。
- `testing/memory-used.test.mjs`：逐字流、开标签跨分片与逗号分隔、无闭标签被截断、正文里的「<」与前缀只晚一个分片、不在末尾/非编号/超长/只有开标签的原样保留、随机切片下各片段之和等于最终正文与 `text_end.content`、`partial` 改写与取消时补发尾巴、`usedEntries` 的范围与 10 条上限。
- `testing/memory-auto-desktop.test.mjs`（真实 Main 与回环模型）：自动归纳全流程（引文核对、口径段顺序、删除后不再归纳、关开关不请求、整理期间清空丢弃、转为手动）；归纳请求失败时日志有 `memory-learn-failed` 且摘要照常；标记在流式、历史、复制、导出、搜索、摘要、下一轮上下文里都去掉，`memoryUsed` 含条目与读过的会话、重启后仍在；群聊发言去掉标记；整理以前的会话的数量与字数、从新到旧、停止、不归纳，排除墓碑与清空前的会话。
- `testing/memory-desktop.test.mjs`（真实 Main 与回环模型）：
  - 提示段与编号；写入、拒绝与删除；同工作区搜索与读取、跨工作区隔离；侧边追问只读；关闭后无段无工具。
  - 重启补做与增量；删除、重新打开、删除会话后不整理；整理模型发往所选服务商、删除后回落。
- `testing/tool-display.test.mjs`：记忆步骤标题（`记住 · …`、`搜索记忆 · …`）。
- Windows `verify-memory-windows.mjs`：记忆页、对话写入、重启补做与回忆、删除与清空、关闭；自动归纳的行（标签、引文与来源）与转为手动、自动归纳开关；回复下方「本次用到的记忆」展开与点开会话；整理以前的会话的进度、停止与完成；深色 660 窄窗下记忆页与回复不溢出。

---
