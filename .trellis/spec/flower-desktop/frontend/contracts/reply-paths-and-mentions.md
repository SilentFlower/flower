# 回复路径核对、@ 补全与交付卡片

## Scenario: 回复中的路径先核对再可点

### 1. Scope / Trigger

- 触发：改动 `ui/markdown.js` 的路径渲染、`renderer.js` 的 `checkReplyPaths`/`forgetMissingPaths`，或 `resolve-reply-paths` 链路上的任一层。
- 链路：`markdown.js` 解析 → `paths.check(path)` 读缓存 → `paths.hydrate(root, refresh)` 批量调 `window.flower.resolveReplyPaths` → `main.mjs` 的 `resolve-reply-paths` → `workspace.mjs` 的 `resolveMentionedPaths`。

### 2. Signatures

```js
// preload.cjs
resolveReplyPaths: (session, paths) => invoke("resolve-reply-paths", session, paths)
// main.mjs：只读当前会话工作区，Git 清单作为可选来源
handle("resolve-reply-paths", (id, paths) =>
	readSelectedWorkspace(id, (workspace, signal) =>
		resolveMentionedPaths(workspace, paths, signal, () => trackedFiles(workspace, signal))));
// workspace.mjs
export async function resolveMentionedPaths(workspace, paths, signal, listFiles)
// workspace-git.mjs：git ls-files --cached --others --exclude-standard -z；不在仓库中返回 null
export async function trackedFiles(workspace, signal)
```

### 3. Contracts

- 请求：`paths` 为字符串数组，最多 64 项，每项是 `flowerMarkdown.workspacePath` 产出的 `/` 分隔相对路径。
- 响应：与输入一一对应。`{ path }` 实际文件（可能不同于输入，例如 `brief.md` → `<workspace>/.trellis/tasks/<task>/brief.md`）；`{ candidates }` 2～20 个同名文件，按长度再按 `zh-CN` 排序；`{}` 不存在或路径无效。
- 查找：先 `locate` 原路径；不存在时以 `/${path}` 为后缀匹配清单。清单优先用 `listFiles()`（Git，含隐藏目录、排除忽略文件），返回 null 或抛错时逐层遍历（跳过点开头、链接和 `node_modules`，最多 20000 项、深度 12；文件树会列出点开头的，这里不列，免得 `.venv`、`.cache` 占满限额）。每个匹配再经 `locate` 复核。Windows 本机目录不区分大小写，WSL 共享目录区分。
- 渲染状态（`paths.check` 返回）：`pending` 输出普通 `<code data-path-pending>`（外观与代码一致，不可点）；`file` 与 `choices` 输出 `data-workspace-path`，`choices` 的 title 为「工作区中有 N 个同名文件」；`missing` 输出普通代码，Markdown 链接只留文字。
- 缓存：键为 `[session, path]`。该会话的 `tool_result` 与 `terminal` 事件丢弃 `missing`、`choices` **以及尚无结果的在途条目**，只保留 `file`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 会话不是当前选中会话 | 抛「只能读取当前会话的工作区。」，渲染层删除这批条目、不重渲染，下次渲染重试 |
| `paths` 不是数组、超过 64 项或含非字符串 | 抛「路径列表无效」 |
| 单项含 `..`、盘符、保留名等 | 该项返回 `{}` |
| Git 不可用或清单超过 3 MiB | 静默退回遍历 |
| `locate` 的 `realpath` 遇 `ENOENT`/`ENOTDIR` | 抛「文件不存在或已被移动」，其余错误码保持原样 |

### 5. Scenarios and Examples

- Normal：回复写 `` `verification.md` ``，根下没有，Git 清单中有 8 个同名 → 点击后右栏列出候选，选中后预览，「返回」回到候选。
- Base：工作区不是 Git 仓库 → 遍历可见目录；`README.md` 在根下 → 原样返回，不读清单。
- Incorrect use：`forgetMissingPaths` 只删除已有结果的条目。核对进行中工具写出了文件，迟到的 `{}` 被写回缓存，同一请求后面「已生成 报告.md」的提及一直不可点。
- Correct handling：失效时连在途条目一起删除（`entry.result?.state !== "file"`）；迟到结果只落到旧对象上，`Promise.all` 后的 `refresh()` 重渲染并重新核对。

### 6. Tests Required

- `testing/workspace-panel.test.mjs`：根下文件、唯一同名、多个候选、隐藏目录与 `node_modules` 排除、Git 清单与失败回退、64 项上限、取消信号；处理器拒绝非当前会话与越界路径。
- `testing/markdown.test.mjs`：四种状态的输出（`data-path-pending`、解析后的实际路径、候选 title、缺失只留文字），以及 `hydrate` 收到 `refresh` 函数。
- 浏览器夹具（静态托管 `workbench/index.html` 并注入 `window.flower` 替身）：一次渲染只发一批请求；在途时插入 `tool_result` 后同一路径被再次核对。

---

## Scenario: 输入框 @ 补全的文件清单

### 1. Scope / Trigger

- 触发：改动 `workspace-files` IPC、`workspace.mjs` 的 `workspaceFiles` / `rankPaths`，或 `agentUI.mentionPicker`。

### 2. Signatures

```js
workspaceFiles(session, query)                       // preload → Main，readSelectedWorkspace 限当前会话
export async function workspaceFiles(workspace, signal, listFiles) // Git 清单优先，失败或 null 时遍历
export function rankPaths(files, query, limit = 50, display)
```

### 3. Contracts

- 清单与回复路径核对共用 `workspaceFiles`；Main 按工作区缓存 30 秒，避免逐字查询都调用 Git 或遍历。
- Git 清单（`trackedFiles`）用 `repository(..., { filters: false })`，不先读过滤器配置：`ls-files` 不读文件内容、不会调用过滤器，WSL 工作区每条 Git 命令都要启动一次 `wsl.exe`（约 0.2 秒）。遍历在 WSL 工作区经助手逐层列目录，见「WSL 助手」。
- 不按文件类型筛选（任何文件都能当附件，见 [对话附件](./attachments.md)）；排序依次为文件名前缀、文件名包含、路径包含，同级按路径长度再按 `zh-CN`。
- 渲染层：`@` 位于行首或空白后才触发，查询不含空白与 `@`；输入法组合中不触发；列表打开时在捕获阶段截获 ↑/↓/Enter/Tab/Esc 并 `stopImmediatePropagation`，不触发历史召回与发送；确认后删除 `@查询` 再调用 `referenceFile`。可点名的子代理排在文件前（分组「子代理」「文件」），选中走点名，见「子代理可配置」。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `query` 不是字符串或超过 200 字 | 「查询无效」 |
| 非当前选中会话 | 「只能读取当前会话的工作区。」 |
| 首页没有会话 | 渲染层不请求，列表不打开 |

### 5. Scenarios and Examples

- Normal：输入「@预算」→ 列出「预算.xlsx」「归档/预算明细.xlsx」「财务/年度预算.xlsx」，回车加入附件。
- Incorrect use：在冒泡阶段监听方向键，`bindComposer` 先处理，空输入框时召回了历史输入。
- Correct handling：补全监听用 `{ capture: true }` 并在处理后 `stopImmediatePropagation`。

### 6. Tests Required

- `testing/workspace-panel.test.mjs`：`rankPaths` 排序与上限、查询校验。
- `testing/composer.test.mjs`：`mentionQuery` 的行首、空白与邮箱地址判定。
- `testing/queue-side-chat.test.mjs`：经真实 Main 列出当前会话工作区的文件，不按类型筛选。

---

## Scenario: 交付卡片元信息

### 1. Scope / Trigger

- 触发：改动 `artifact-info` IPC、`workspace.mjs` 的 `artifactSummary` 或 `agentUI.artifactMeta`。

### 2. Signatures

```js
artifactInfo(session, path)  // → { kind: "xlsx", sheets, rows } | { kind: "md", chars }
export async function artifactSummary(workspace, path, signal)
```

### 3. Contracts

- 只接受当前会话工作区内符合产物格式（`Flower-分析-<uuid>/` 下的 `分析报告.md`、`汇总.xlsx`、`核对报告.md`）的路径。只读元信息、不启动外部程序，因此不像 `open-artifact` 那样读取历史核对请求归属。
- 工作簿行数为各表 `actualRowCount - 1` 之和（不含表头）；报告字数为去除空白后的码点数。Main 按工作区、路径、修改时间与大小缓存。
- 渲染层在卡片渲染后异步填充；失败或文件已删除时不显示元信息，不提示错误。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 路径不符合产物格式 | 「该文件不属于可打开的分析产物」 |
| 文件已删除 | 「文件不存在或已被移动」，卡片静默 |

### 5. Scenarios and Examples

- Normal：三张表（2 行数据、1 行数据、空表）→「3 个工作表 · 3 行」。
- Base：`# 核对\n\n差额 37 元。` →「约 9 字」。

### 6. Tests Required

- `testing/workspace-panel.test.mjs`：工作表数与行数、字数、格式外路径与缺失文件的拒绝。
- `testing/instructions.test.mjs`：经真实 Main 拒绝格式外路径。

---
