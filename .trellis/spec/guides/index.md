# 跨模块指南与排障手册

> 存放跨模块排障指南与专项跨层模式沉淀（通用代码复用与跨层思考方法论已内化进 `ftl-design` / `ftl-check` / `ftl-red-team`）。

---

## Available Guides

| Guide | Purpose | When to Use |
|-------|---------|-------------|
| [Debugging LLM Integration](./debugging-llm-integration.md) | LLM 网关接入"streaming 错误"类问题的决策树(先 curl 网关再怀疑 SDK 配置) | 接入新 LLM 网关时拿到 parser 错误 / 空响应 / 404 |
| [GitLab REST Debugging](./gitlab-rest-debugging.md) | 用环境变量 token 查询 MR、评论、diff、pipeline 的排查清单 | 用户给 GitLab 链接并授权使用环境变量 token 时 |
| [测试内存护栏](./test-memory-safety.md) | 在 WSL 跑测试一次一个进程、限堆、短超时，开跑前可用内存低于 4 GB 就停 | 跑任何单测、vitest、变异检查，或让红队、子代理代跑测试前 |

---

## 跨层模式索引(2026-05-20 N2/N1/E1/E2/E3 沉淀)

以下为本次 code-reviewer 任务收口时识别的可复用跨层模式,具体落地见对应 spec / 任务 design:

### 模式 1 · LLM 网关 fail open(评审失败退化)

- **问题**:LLM 网关抖动 / 限流 / 5xx → 整个评审 fail close 让 pipeline 阻塞,业务方愤怒
- **方案**:`run.ts` 顶层 try/catch + `isLlmFailure(err)` 5 级判定;LLM 失败 → 退化为 1 条 warning 评论说明「评审失败请手工 review」+ `exitCode = 0` 不阻塞;但 `scanForBlockers` 已成功识别的 blocker 仍 fail close
- **关键**:`isLlmFailure` 必须区分 LLM 失败 vs GitLab API 失败(后者应 fail close);判定基于 error 类名 + HTTP status + message 关键字综合
- **落地**:`apps/code-reviewer/src/run.ts`(`isLlmFailure` / `buildLlmFailureNotice`)
- **测试 case**:mock LLM 抛 LlmNetworkError → warning 评论 post + exit 0;mock AuthError → 正常抛(fail close)

### 模式 2 · 评审 trace 单例 + 「无依据评论」拦截

- **问题**:LLM 不读源代码瞎评论 → 评论质量低 + 业务方失信
- **方案**:module-level 单例 `ReviewTrace` 累计 `readFiles: Set<path>` 和 `lineComments: Array<{path}>`;extension.ts `pi.on('tool_call', ...)` 监听 `gitlab_get_file_content` 调用记录 readFiles,`gitlab_post_line_comment` 调用记录 lineComment;finalize 阶段(LLM 全部 tool call 完成后)算 `unsupportedFiles = lineComments.path - readFiles`,有则拼 blocker 整体评论 + 触发 scanForBlockers exit 1
- **关键**:**module-level 单例**(不是依赖注入)是因为 pi-coding-agent 框架的 tool dispatch 不易传上下文;`resetTrace()` 在 run.ts 启动期调用避免污染连续运行
- **落地**:`apps/code-reviewer/src/review-trace.ts` + `extension.ts` 注册顺序 `tools → review-trace 监听`
- **测试 case**:mock LLM 不调用 `gitlab_get_file_content` 就发 line_comment → scanForBlockers 返回 ≥ 1 个「无依据评论」blocker

### 模式 3 · 在业务包内复用函数

- 由现有调用方决定函数归属。GitLab 评论转义规则由 GitLab 工具包维护，整体和行内评论复用 `packages/flower-tools-gitlab/src/sanitize.ts`。
- 通过包内单测验证字符串规则，通过公开评论工具验证出站正文。出现多个实际消费包时，再评估共享包和公开接口的需要。

---

## Quick Reference: Thinking Triggers

### When to Think About LLM Integration Debugging

- [ ] 接入新 LLM 网关首次跑通
- [ ] pi-ai 协议子入口报 `Incomplete JSON segment` 或 `Stream ended without finish_reason`，或终止事件缺少文本
- [ ] "流式响应看起来收到了但 text 是空字符串"
- [ ] 怀疑 SDK 与网关 SSE 不兼容(先验证不是路径问题再说)

→ Read [Debugging LLM Integration](./debugging-llm-integration.md)

### When to Think About GitLab REST Debugging

- [ ] 用户给了 GitLab MR / pipeline / job 链接
- [ ] 用户说明可以用环境变量里的 GitLab token
- [ ] 需要确认 reviewer 评论、行内位置、diff refs 或 pipeline 状态
- [ ] 需要删除旧 bot 评论或触发 reviewer 重跑前做备份

→ Read [GitLab REST Debugging](./gitlab-rest-debugging.md)
