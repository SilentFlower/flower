# 跨项目上下文与行内行号 Prompt 契约

### 11. 跨项目上下文 prompt 约定(2026-05-27)

当业务事实可能不在当前 MR 项目内时,prompt 必须引导 reviewer 使用 `@flower-ai/flower-tools-gitlab` 的跨项目工具按需读取权威文档,而不是依赖当前项目里可能失修的目标仓库 doc 目录。

#### 11.1 触发条件

- 需要查字段含义、权限规则、导入导出模板、业务状态机、跨端约定、版本需求时,才进入跨项目上下文流程。
- 普通代码风格、命名、局部 bug、单文件实现问题,不要准备跨项目仓库,避免不必要的 GitLab API 和 clone 成本。

#### 11.2 工具顺序

1. `gitlab_list_group_projects`:必要时发现同 group 下的 harness / UI / 服务仓库。
2. `gitlab_list_project_branches`:确认 harness 等仓库的目标 branch / tag / commit 是否存在。
3. `gitlab_prepare_project_workspace`:按需 shallow fetch 指定 ref 到本地临时目录。
4. `bash` + `rg`:只对返回的本地路径做文本搜索。

`gitlab_search_project_blobs` 不属于当前设计:跨项目搜索统一走 prepare workspace 后的本地 `rg`,这样能复用 `rg` 的速度、过滤能力和多文件上下文,也避免在工具层维护一套受限搜索语义。

#### 11.3 事实优先级

- 当前 MR 项目是代码事实来源。
- 业务 / 需求事实优先查配置的 harness 仓库。
- 当前 MR 项目的 doc 目录、`*.md`、`*.csv` 默认只作历史线索,不能作为权威业务依据。
- 如果依据来自 harness,评论中简短说明依据文件路径和 ref / commit。
- 如果 prepare 失败,不要退回当前项目旧 doc 目录强行下业务结论;应放弃该依据或降低为不确定观察。

#### 11.4 prompt 强约束写法

- 必须写明「跨项目上下文(按需)」,不能让 LLM 每个 MR 都 clone harness。
- 必须写明工具顺序和 `bash + rg` 的后续搜索方式。
- 必须显式写「不使用 `gitlab_search_project_blobs`」,避免 LLM 猜测存在轻量 blob 搜索工具。
- 必须写明当前项目旧文档降权规则,否则 reviewer 容易把失修文档当权威依据。

### 12. 行内评论行号来源 prompt 约定(2026-06-09)

#### 12.1 触发条件

- 修改 `prompts.ts` 中的工作流程、工具使用说明、few-shot 示例时,必须检查本节。
- 修改 `flower-tools-gitlab` 的 diff 输出格式或 `gitlab_post_line_comment` 参数说明时,必须同步本节。

#### 12.2 硬约束

- `gitlab_get_mr_diff` 是行内评论位置的主来源。hunk 内 `add` / `ctx` 标记对应的新文件行号,才是 `gitlab_post_line_comment.line` 的优先来源。
- `del` 标记是旧文件行号,没有可用 `new_line`,不能传给 `gitlab_post_line_comment.line`。
- `gitlab_get_file_content` 返回的是完整文件行窗,用于理解上下文、确认函数和调用方;其中显示的普通文件行号不能直接当作 MR 可评论位置。
- 如果问题语义落在 hunk 外或未改动函数内部,应选择同一 hunk 中最贴近问题的 `add` / `ctx` 标记行;只有 diff 标记行确实不足以定位时,才依赖工具的重定位或降级。
- prompt 中不能写「任选相关文件行号」「使用读取文件内容中的行号」这类弱化约束。

#### 12.3 必需测试

- `prompts.test.ts`:断言工作流程中出现 `add` / `ctx` 行号来源要求。
- `prompts.test.ts`:断言 prompt 明确说明 `gitlab_get_file_content` 行窗行号只作上下文,不要直接用于行内评论。
- `prompts.test.ts`:断言 `del` 行没有可用 `new_line`。

#### 12.4 错误与正确示例

##### 错误

```text
读取 gitlab_get_file_content 后,对发现问题的行调用 gitlab_post_line_comment。
```

##### 正确

```text
先从 gitlab_get_mr_diff 的 add/ctx 标记选择可评论 new_line;gitlab_get_file_content 的行号只用于理解上下文。
```
