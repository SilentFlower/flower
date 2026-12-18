# MR 行内评论定位与重定位

## 场景: MR 行内评论定位与重定位(2026-06-09)

### 1. 范围 / 触发

- 触发:GitLab 只允许对 MR diff hunk 内的新增行或上下文行创建 text position。LLM 若把 `gitlab_get_file_content` 的普通文件行号、删除行行号、或 hunk 外行号传给 `gitlab_post_line_comment`,GitLab 会拒绝 position,最终只能出现「原计划行内评论位置不可用」。
- 本场景是 GitLab REST position 合同 + reviewer prompt 合同的跨层变更,必须记录 diff 标注、可评论行判断、重定位、降级和测试点。

### 2. 签名

- 客户端:
  - `getMrDiff(projectId: string, mrIid: number): Promise<string>`
  - `postMrLineComment(projectId: string, mrIid: number, input: LineCommentInput): Promise<LineCommentResult>`
  - `collectCommentableNewLines(diff: string): Set<number>`
- 输入:
  - `LineCommentInput = { file: string; line: number; body: string; severity: "blocker" | "major" | "minor" }`
- 输出:
  - `LineCommentResult.posted`:只能是 `"line"` 或 `"note_fallback"`
  - `LineCommentResult.reason`:仅降级整体评论时返回
  - `LineCommentResult.originalLine`:LLM 原计划评论的新文件行号;重定位或降级时返回
  - `LineCommentResult.actualLine`:实际挂载的新文件行号;行内评论成功时返回
  - `LineCommentResult.relocated`:自动重定位时为 `true`

### 3. 契约

- `getMrDiff` 返回的每个文件 diff 必须包含 `--- a/<path>` / `+++ b/<path>` 文件头。
- hunk 内行格式必须标注行号和类型:
  - 新增行:`+<new_line> add  <content>`;可作为 `gitlab_post_line_comment.line`
  - 上下文行:` <new_line> ctx  <content>`;可作为 `gitlab_post_line_comment.line`
  - 删除行:`-<old_line> del  <content>`;不能作为 `new_line`
- `collectCommentableNewLines` 只收集新增行和上下文行对应的新文件行号;删除行、文件头、空行、`\ No newline at end of file` 不进入集合。
- `postMrLineComment` 必须从同一个 `/changes` 响应读取 `diff_refs` 和变更文件 diff,并复用 per-MR cache。
- 目标 `line` 可评论时,必须 POST `/discussions` 且 position 包含 `position_type: "text"`、三个 sha、`new_path`、`new_line`。
- 目标 `line` 不可评论但同文件最近可评论行距离 `<= 12`,且 body 不包含 ```suggestion 代码块时,允许自动重定位到最近可评论行;评论 body 首段必须说明原目标和实际挂载位置。
- 目标 `line` 不可评论且无法安全重定位时,必须降级为 MR 整体 note,body 必须包含「原计划行内评论位置不可用」、原因、最近 3 个候选可评论行和原评论内容。
- body 包含 ```suggestion 且原目标行不可评论时禁止自动重定位,必须降级整体 note,避免 GitLab suggestion 应用到错误行。
- `blocker` severity 的 HTML 注释 marker 注入规则不变:行内和降级整体 note 都必须走统一 wrapper。

### 4. 校验与错误矩阵

| 条件 | 结果 |
|------|------|
| `file` 是 MR 中未删除的 `new_path`,且 `line` 在 `add` / `ctx` 集合内 | POST `/discussions`;返回 `{ posted:"line", actualLine: line }` |
| `line` 不在可评论集合,最近候选距离 `<= 12`,body 无 suggestion | 重定位到最近候选;POST `/discussions`;返回 `{ posted:"line", originalLine, actualLine, relocated:true }` |
| `line` 不在可评论集合,最近候选距离 `> 12` | POST `/notes` 降级整体评论;不 POST `/discussions`;返回 `{ posted:"note_fallback", reason, originalLine }` |
| body 含 ```suggestion 且原 `line` 不可评论 | POST `/notes` 降级整体评论;原因写明 suggestion 未重定位 |
| `file` 不在 MR 变更文件内或是 deleted file | 视为无可评论候选;POST `/notes` 降级整体评论 |
| `line` 非整数 | 视为不可评论;不自动重定位;POST `/notes` 降级整体评论 |
| GitLab API 4xx / 5xx | 沿用 `gitlabFetch` fail-loud 和重试规则;不得吞错伪造成功 |

### 5. 正常 / 基线 / 错误用例

- 正常:LLM 从 `gitlab_get_mr_diff` 看到 `+ 295 add  exportField(...)`,调用 `gitlab_post_line_comment({file:"src/pages/procurement/shared/taskExportFields.ts", line:295, ...})`,工具发 `/discussions`。
- 基线:问题语义落在同一 hunk 的未改动上下文行,LLM 选择最近 `ctx` 标记的新文件行号;工具仍发 `/discussions`。
- 可恢复错误:LLM 传 `line: 301`,该行不在 hunk 中,最近可评论行是 `295`,距离 6 且无 suggestion;工具重定位到 295,并在评论前缀说明位置调整。
- 不可恢复错误:LLM 传 `line: 500`,最近候选距离超过 12;工具降级整体评论,展示最近候选行,避免 GitLab position 失败。
- suggestion 错误:LLM 在不可评论行上传 ```suggestion;工具禁止重定位,降级整体评论,避免修改建议应用到错误代码。

### 6. 必需测试

- `client.test.ts`:覆盖 `getMrDiff` hunk 标注 `add` / `ctx` / `del` 和行号。
- `client.test.ts`:覆盖 `collectCommentableNewLines` 只返回新增行 / 上下文行的新文件行号。
- `client.test.ts`:覆盖目标行可评论时 `/discussions` position 5 字段和 `actualLine` 返回。
- `client.test.ts`:覆盖不可评论近邻重定位,断言 `new_line` 改为最近候选、body 含定位调整、返回 `relocated:true`。
- `client.test.ts`:覆盖不可评论远距离降级,断言只 POST `/notes`、body 含原因和最近 3 个候选行。
- `client.test.ts`:覆盖 suggestion + 不可评论行降级,断言不 POST `/discussions`。
- `index.ts` 工具测试或现有 tool execution 测试:覆盖 `gitlab_post_line_comment` 的 `details.originalLine` / `details.actualLine` / `details.relocated` 透出。
- `flower-code-reviewer` prompt 测试:覆盖 prompt 明确要求行内评论行号来自 MR diff 的 `add` / `ctx` 标记,不得直接使用文件行窗普通行号。

### 7. 错误与正确示例

#### 错误

```typescript
// 文件行窗里看到第 295 行有问题,但 295 不一定是 MR diff 可评论 new_line。
await gitlabClient().postMrLineComment(projectId, mrIid, {
	file: "src/pages/procurement/shared/taskExportFields.ts",
	line: 295,
	body: "这里有问题",
	severity: "major",
});
```

#### 正确

```typescript
// 先从 getMrDiff 的 hunk 标记选择 add / ctx 对应的新文件行号。
const diff = await gitlabClient().getMrDiff(projectId, mrIid);
// 看到: + 295 add  field: "taskName",
await gitlabClient().postMrLineComment(projectId, mrIid, {
	file: "src/pages/procurement/shared/taskExportFields.ts",
	line: 295,
	body: "这里有问题",
	severity: "major",
});
```
