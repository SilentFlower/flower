# 评论模板、防御与依据校验契约

### 1. 评论模板规范(Preset A · CodeRabbit-like,2026-05-20 中文化 + HTML 注释 marker 二次迭代)

- **行内评论 4 段式**:emoji + 加粗中文等级 + 标题 一行(紧凑形式)+ 解释段(讲 why)+ `<details>` 包 reasoning(可选)+ `suggestion` 块(可选)
  - 中文等级:🔴 **阻塞** / 🟠 **重要** / 🔵 **建议**(SEVERITY_META 在 `comments/render.ts`,2026-05-20 从英文 Blocker/Major/Minor 升级中文化)
  - 例:`🔴 **阻塞** · 硬编码 secret 存在凭据泄漏风险`
- **第一条整体评论 walkthrough**:整 body 包 `<details>` 默认折叠,内含「概要 / 文件变更表 / 行动建议」
  - 「文件变更表 / 关注等级」列只能使用稳定中文枚举:`🔴 阻塞`、`🟠 重要`、`🔵 建议`、`⚪ 仅说明`
  - 禁止在关注等级列使用 GitLab shortcode 或英文等级,例如 `:large_orange_circle: major`、`:white_circle: 已阅`
- **`> [!caution]` alert 块版本降级**:启动期 `detectGitlabVersion` 探测一次;GitLab ≥ 17.10 用 `> [!caution]`,< 17.10 / 探测失败 降级 `> ⚠️ **Caution**` blockquote
- **第二条整体评论:面向测试的变更说明**:必须单独发送,不能塞进 walkthrough;整 body 包 `<details>` 默认折叠(不得加 `open` 属性),固定包含「变更摘要 / 影响范围 / 测试关注点 / 需求/依据」四项
  - 受众是测试人员,优先写业务 / 行为 / 接口 / 数据变化,文件名和函数名只作为依据补充
  - harness 按需查询,触发条件是开放式业务依据判断;字段含义、权限规则、导入导出模板、业务状态机、跨端约定、版本需求等只是典型例子,不是封闭白名单
  - **harness 位置由宿主注入**(2026-06-10 R1):run.ts 启动期 `discoverHarnessProject()` 沿 namespace 祖先链就近发现,经 `BuildPromptInput.harnessContext` 注入「跨项目 harness 上下文」prompt 段(含分支清单 + ref 版本对齐提示);模型不再自行猜测 harness 路径
  - 「需求/依据」**严格按实际行为三选一**(2026-06-10 R3,旧句式「未找到权威需求依据」已废弃):①引用 harness 文件路径 + ref/commit;②`已查询 harness(<路径> @ <ref>)未找到与本变更相关的权威材料`(必须真的 prepare 过);③`低风险变更,未查询 harness`;宿主注入段标注"未发现"时写`宿主自动探测未发现 harness 仓库(已探测 <group 链>)`
  - 不硬性限制句数或条目数,但必须避免重复 walkthrough、复述完整 diff 或堆砌无关细节
- **无问题场景**:代码评审评论可保持简洁,但不能作为唯一评论;仍必须额外发送第二条「面向测试的变更说明」
- **severity marker 语义**(2026-05-20 二次迭代):
  - **不在 body 写** `[severity:<level>]` 字面文本(原 v1 设计已废)
  - 仅 blocker 评论由 `flower-tools-gitlab/postMrComment` / `postMrLineComment` wrapper **自动以 HTML 注释 marker 注入**:`<!-- severity: blocker -->` 作为 body 首行;GitLab markdown 渲染时 HTML 注释不显示,用户视图完全干净
  - `run.ts:scanForBlockers` regex 同时匹配新 HTML 注释 marker + 旧 `^\[severity:blocker\]` 字面前缀(向后兼容历史评论)
  - major/minor 评论 body 完全无任何 severity marker
- **模板样例**:5 个完整中文样例存于 `.trellis/tasks/archive/2026-05/05-20-code-reviewer-quality-and-pipeline/research/comment-style.md` §6.1-§6.6;`prompts.ts` few-shot 同步中文化(标题 = `🔴 **阻塞** · ...`,严禁 LLM 在 body 写 `[severity:*]`)

### 2. GitLab 版本探测(`comments/gitlab-version.ts`)

- `detectGitlabVersion(client)`:`GET /api/v4/version` → 解析 `major.minor`,**module-level 三态缓存**(`undefined` 未探测 / `null` 探测失败 / `{major, minor}` 成功)
- 失败 fail-tolerant:无 token / HTTP 非 200 / 网络错 / 字段缺失全部归 null,**不抛错不阻塞主流程**
- `supportsAlertBlock(null) === false`(默认降级路径)
- `run.ts` 启动期 `await detectGitlabVersion()` 一次 + 传给 `buildPrompt({gitlabVersion})`,§6.6 alert 块模板根据版本动态切换(LLM few-shot 学到的就是正确版本写法)

### 3. Edge case 防御(E1/E2/E3/E5)

| Edge | 实现 | 文件 |
|------|------|------|
| **E1 · LLM 网关 fail open** | `isLlmFailure(err)` 5 级判定(AuthError 黑名单 / LLM 关键字 / 网络关键字 / HTTP 5xx 429 / 默认 fail close);LLM 失败 → `buildLlmFailureNotice` warning 评论 + `return exitCode: 0` 不阻塞 pipeline;**非 LLM 错误(AuthError / FileNotFoundError)正常抛**;但 `scanForBlockers` 触发的 blocker(已成功评出的)仍 fail close | `run.ts` |
| **E2 · MR diff size cap** | env `FLOWER_MAX_FILES`(默认 50);`applyDiffCap` 按 churn(additions + deletions)降序稳定排序取 top N;截断时 prompt 注入 `truncation: {shown, total}` → LLM 在 walkthrough 必须写「⚠️ 本次仅评 N/M 个最大变更文件,其余请手工 review」 | `run.ts` + `prompts.ts` |
| **E3 · 快捷指令转义** | GitLab 包内的 `sanitizeQuickActions(body)` 由两种评论工具共用。匹配时将行首 `/` 改为 `&#47;`，匹配忽略大小写。 | `packages/flower-tools-gitlab/src/sanitize.ts` 和 `packages/flower-tools-gitlab/src/index.ts` |
| **E6 · 行内评论定位** | `gitlab_get_mr_diff` hunk 内标注 `add` / `ctx` / `del` 和行号;prompt 必须要求 `gitlab_post_line_comment.line` 优先取 `add` / `ctx` 对应的新文件行号,禁止直接使用 `gitlab_get_file_content` 的普通文件行号;工具层会对不可评论行做近邻重定位或降级整体评论 | `flower-tools-gitlab/src/client.ts` + `flower-tools-gitlab/src/index.ts` + `prompts.ts` |
| **E5 · 行窗读取 + size cap + 二进制跳过** | `safeReadFile` wrapper 在 `flower-tools-gitlab/src/safe-read.ts` 工具层,`gitlab_get_file_content` execute 内 wrap;默认只返回 500 行,显式 `startLine/endLine` 时单次最多 1000 行;env `FLOWER_MAX_FILE_SIZE`(默认 51200);二进制按后缀(18 类)跳过;LLM 默认拿不到整份大文件或二进制原始内容 | `flower-tools-gitlab/src/safe-read.ts` |
| **E4 · markdown 校验** | **延后**(remark 依赖较重);mitigation 暂留 prompt 5 个完整模板样例引导 LLM 复制 |

### 4. 评审 trace 单例 + 「无依据评论」blocker 拦截

- **`review-trace.ts` module-level 单例** `ReviewTrace`:`recordFileRead` / `recordLineComment` / `recordWorkspacePrepare` / `resetTrace` / `getTrace` / `findUnsupportedComments`
- `extension.ts` `pi.on('tool_call', ...)` 监听:`gitlab_get_file_content` 调用 → `recordFileRead` 累计 readFiles;`gitlab_post_line_comment` → `recordLineComment` 累计已发评论;`gitlab_prepare_project_workspace` → `recordWorkspacePrepare` 累计 `workspacePrepareCount`(2026-06-10 R3 数据源)
- `run.ts` finalize 阶段(LLM 全部 tool call 完成后)调 `findUnsupportedComments(readFiles, lineComments)` → 若 line_comment 的 `path` ∉ `readFiles` → 拼 `[severity:blocker] 无依据评论:对 ${path} 发出评论但未读完整文件` 整体评论 post 一次 → `scanForBlockers({unsupportedCommentFiles})` 触发 exit 1
- **`scanForBlockers` 重载**:旧位置参数 `(beforeIds, after)` 兼容,新对象签名 `({beforeIds, after, unsupportedCommentFiles?})` 扩展;渐进迁移

### 4b. harness 依据校验 `scanHarnessEvidence`(2026-06-10 R3 · 纯观测)

- `run.ts` finalize 阶段与 scanForBlockers 并列调用,**不影响 exitCode**(D2 决策:先观测积累数据,再评估是否升级为硬拦截)
- 签名:`scanHarnessEvidence({ testCommentBody, prepareCallCount, harnessDiscovered, severeCommentCount }): string[]`(返回违规类型列表,空 = 合规)
- 测试说明定位:跑后新评论中 body 含 `面向测试的变更说明`(`TEST_COMMENT_MARKER`)的最后一条;未发该评论 → 不校验
- 判定规则(确定性子串/正则,零主观):
  | 写法 | 违规条件 | 违规类型 |
  |---|---|---|
  | ②`已查询 harness…未找到` | `prepareCallCount === 0` | `claimed-search-without-prepare` |
  | ③`低风险变更,未查询 harness`(兼容全角逗号) | `severeCommentCount > 0` | `low-risk-claim-with-severe-findings` |
  | `宿主自动探测未发现 harness` | 宿主实际发现了 | `claimed-not-discovered-but-discovered` |
  | 旧句式`未找到权威需求依据` | 出现即违规 | `legacy-no-evidence-phrase` |
- 违规时探针日志格式固定(便于统计):`[code-reviewer] ⚠️ harness 依据校验违规(纯观测,不影响 job 结果): violations=<逗号分隔> prepare_count=<n>`;不打评论正文
- run.ts 启动期探针:`[code-reviewer] harness 探测: project=… / 未发现(已探测 …) / 降级(探测异常)`
- 测试:`run.test.ts` 覆盖四类违规 + ①不误判 + 全角逗号变体 + 未发评论不校验;`extension.test.ts` / `review-trace.test.ts` 覆盖 prepare 计数与 reset
