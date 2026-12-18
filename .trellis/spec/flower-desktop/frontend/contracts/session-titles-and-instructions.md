# 会话标题、全局指令与统一扩展目录

## Scenario: 会话自动标题与用 AI 重命名

### 1. Scope / Trigger

- 触发：改动 `enterDraft`、`submitFirst`、`promoteDraft`、历史会话的首次命名、侧栏重命名或标题请求所用的模型调用。

### 2. Signatures

```js
// 兼容此前已登记、尚待首条消息触发命名的会话
titlePending?: true
// preload
renameSessionWithAI(id)        // → 新标题；串行区外生成，30 秒超时
// session-title.mjs
placeholderTitle(text) / firstMessageContext(text) / conversationContext(turns) / cleanTitle(output)
generateTitle(open, context, signal)   // open(context, signal) 返回 pi 模型事件流
titleSystemPrompt                      // 含「生成会话标题」，回环模型据此识别标题请求
```

### 3. Contracts

- 新建及选择工作区进入临时草稿。草稿通过独立 ID 持有文字与附件；侧栏和 `workbench.json.sessions` 只列出正式会话。首条消息被运行时接受后，使用原草稿 ID 登记会话，以 `placeholderTitle(text)` 生成临时标题。首发失败保留可重试草稿，重复点击只提交一次；重启时根据首发意图和已落盘的请求恢复归属。
- 旧版已登记的空会话继续显示。已有 `titlePending` 标记的会话在首条消息接受后移除标记并命名。模型标题在后台生成，超时为 15 秒；仅在标题仍等于临时标题时写入。生成失败保留临时标题。
- 模型请求：`openModelStream({ settings, model, reasoning: undefined, maxTokens: 256 })`，不占用会话运行与队列，不写会话记录文件。上下文必须经 pi 的 `normalizeContext` 把 `systemPrompt` 转成首条 system 消息：pi 1.6 的 OpenAI 兼容适配只发送 system 消息，直接传 `{ systemPrompt, messages }` 时系统提示会丢失。
- 提示：消息原文放在 `<user_message>` / `<conversation>` 分隔符内，声明其中指令不执行；首条只取前 200 码点；整段对话取第一轮与最近 8 轮，提问 300、回复 400 码点，空的提问或回复不输出。
- 输出：取第一行非空文字，去「标题：」「Title:」前缀、引号、书名号、`*`/`#`、首尾标点与省略号，≤40 码点；`stopReason` 非 `stop` 或清洗后为空视为失败。
- 手动重命名与「用 AI 重命名」都删除 `titlePending`。「用 AI 重命名」读取记录文件的 `searchableTurns`，过滤提问与回复都为空的轮次。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 「用 AI 重命名」时未配置模型 | 「请先配置模型。」 |
| 会话没有可用轮次 | 「会话中还没有可用于命名的内容。」 |
| 生成超时（30 秒） | 「生成标题超时，请稍后重试。」，标题不变 |
| 模型报错或结果无效 | 「暂时无法生成标题：<原因>」，标题不变 |
| 首条命名失败或超时 | 静默，保留临时标题 |
| 生成期间手动改名或删除会话 | 结果丢弃 |

### 5. Scenarios and Examples

- Normal：新会话发「请核对二月预算和报价的差额并生成汇总表」→ 立即显示该句 → 模型返回「“二月预算差额核对”。」→ 标题「二月预算差额核对」。
- Base：升级前已有的「工作区 · 新会话」没有 `titlePending`，发消息不改名，可用菜单「用 AI 重命名」。
- Incorrect use：直接把 `{ systemPrompt, messages }` 交给 `openModelStream`，请求体里没有 system 消息，模型把命名指令当作普通对话回答。
- Correct handling：用 `normalizeContext` 构造上下文；回环模型按 system 消息中的「生成会话标题」识别标题请求，单独记在 `observations.titles`，不计入对话请求的观察记录。

### 6. Tests Required

- `testing/session-title.test.mjs`：临时标题截断与 emoji、上下文截断与分隔符、清洗规则、`generateTitle` 的错误事件、非 stop、空结果与取消。
- `testing/session-title-flow.test.mjs`（真实 Main、worker 与回环模型）：首条命名与请求无推理字段、第二条不再命名、生成期间手动改名优先、失败保留截断后的临时标题、用 AI 重命名的内容与空会话/失败报错、旧会话不命名。
- Windows `verify-title-windows.mjs`：侧栏与标题栏的首条命名、菜单「用 AI 重命名」、失败保留临时标题；`verify-write-permission-windows.mjs` 核对权限文案「只读 / 自动编辑 / 完全访问」。
- Windows `verify-first-session-windows.mjs`：首发前分别检查侧栏、Host 状态和磁盘会话列表，首发后核对唯一记录、附件预览、模型标题及重启回读。

## Scenario: 全局指令与 FLOWER.md

### 1. Scope / Trigger

- 触发：改动 `save-instructions`、worker 的 `composePrompt` / `workspaceInstructions`、`init` 与 `instructions` 帧，或详情卡的口径提示。

### 2. Signatures

```js
saveInstructions(text)                         // workbench.json.instructions，最多 4000 字，保存前去首尾空白
createRuntimeHost({ ..., instructions })       // init 帧带 instructions
{ type: "instructions", text }                 // 保存后同步到已启动的 worker
// context-usage 结果
instructions: { personal: boolean, workspace?: { truncated: boolean } }
```

### 3. Contracts

- 系统提示依次为：基础提示、侧边追问说明（仅侧边追问）、口径说明「…与上文的安全、数据与工具规则冲突时以上文为准」、【个人全局指令】、【工作区约定（FLOWER.md）】、记忆段（【个人资料】【记住的偏好】，见「记忆」场景）。三者都为空时不追加口径段落。
- worker 的 `authorize` 为异步：每次授权按工作区读取根下 `FLOWER.md`（`workspaceEntryPath` 定位，`previewWorkspaceFile` 读取），按修改时间与大小缓存；最多 8000 字，超出或文件超过预览上限时标记 `truncated` 并在提示中注明。文件不存在、不是文件或读取失败时视为没有。
- 下一轮生效：授权在每次排队与启动前重新计算，保存后无需重启工作进程。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 个人指令超过 4000 字或不是字符串 | 「全局指令最多 4000 字。」 |
| FLOWER.md 超过 8000 字 | 只附加前 8000 字，详情卡「只读取前 8000 字」 |
| 会话尚未登记就查询 FLOWER.md | 视为没有，不抛错 |

### 5. Scenarios and Examples

- Normal：保存「金额保留两位小数。」并放置 FLOWER.md → 回环请求的系统提示先个人指令后工作区约定；侧边追问同样附加。
- Incorrect use：测试夹具用 8192 的模型窗口放 8000 字的 FLOWER.md，系统提示本身就超出输入预算，请求在发出前失败，断言读到的是上一次的系统提示。
- Correct handling：夹具窗口留足余量，并断言每次请求为 `succeeded`。

### 6. Tests Required

- `testing/instructions.test.mjs`：未设置不追加、4000 字上限、拼接顺序、8000 字截断与提示、侧边追问附加、清空与删除后不再追加、重启后随初始化下发、上下文用量中的口径信息。
- `testing/context-continuity.test.mjs`：上下文用量结果包含 `instructions: { personal: false }`。

---

## Scenario: 主区工具与统一技能扩展目录

- 「自动化」「技能与扩展」平铺在搜索框下（`.sidebar-workflows`），不再有「工具」折叠组，旧偏好 `flower.desktop.tools-expanded` 不再读取；窄侧栏只显示两者图标。伙伴不是导航入口，在其下单独的「伙伴」分组（见「伙伴」）。设置常驻。管理页通过 `flowerManagement` 出入，侧栏历史继续按实际访问的页面和会话记录。
- 统一目录合并 `listSkills(sessionId?)` 的技能与 `listLocalExtensions(sessionId)` 的 JSON 扩展（后者只在有会话时请求，不再返回技能）；条目按 `ref ?? id` 区分（见「技能：目录型技能、范围、同步与「/」菜单」）。没有会话时只列个人与内置技能并显示 `#extension-scope-note`。详情返回保留类型筛选，切换工作区重置。输入框「使用技能」只临时把目录定位到技能。筛选不写入安装数据。
- 统一导入调用 `installLocalExtension(sessionId?)`，Host 的同一个文件选择器接受 `.md`、`.markdown` 与 `.json`：Markdown 走技能导入确认框，JSON 仍要工作区，读取、格式校验、确认沿用原有处理。导入成功后列表可见新条目；如果当前筛选隐藏该类型，则返回「全部」。详情阅读 Markdown 复用安全渲染器。扩展试运行保留原来的工作区相对路径限制，结果由路径、匹配数和有界正文组成。展开后只保留「运行扩展」为主按钮。收起后，同一详情保留路径并丢弃旧结果及迟到响应，切走详情后清除这次输入。
- 自动化计划行提供 ▶ 图标按钮（`aria-label`「立即执行 <标题>」，运行中为「取消执行 <标题>」）与启停开关（`启用 <标题>`，即改即存），「更多计划操作」为编辑、复制与删除计划。模板库的模板填写相同表单，提交前保持计划数量（见「自动化：间隔与 Cron、模板库、自动归档与推送」）。验收用 `testing/verify-management-pages-windows.mjs` 覆盖默认、重启、键盘、混合目录、权限、试运行和实际计划，保留 `verify-local-skills-windows.mjs` 的技能选用和模型请求核对。

---
