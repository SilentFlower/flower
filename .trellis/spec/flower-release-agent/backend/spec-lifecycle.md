---
applies_to: [apps/release-agent/src/specs.ts, apps/release-agent/src/agent/tools.ts, apps/release-agent/src/orchestrator.ts, apps/release-agent/src/status-page.ts, apps/release-agent/ui/assets/app.js]
kind: spec
triggers: [spec 发现, spec 体检, spec 归档, spec 清理, release_find_spec, release_lint_specs, release_archive_spec, /api/specs, #specs]
---

# 上线经验 Spec 生命周期（发现、体检、门禁更新与无损归档）

> 融入 Flower Trellis 1.0 活规范机制，覆盖 `src/specs.ts`、`src/agent/tools.ts`、`src/agent/prompts.ts`、`src/orchestrator.ts` 与值班台展示层。

## 1. 跨模块不变量

- **归档目录隔离**：`specs/archive/**` 由 `SpecRepo.load()`、`findSpecs`、`routeSpecMatches` 与 `lintSpecs` 自动跳过；仅允许通过 `release_read_spec` 按显式路径只读查阅历史，**禁止** `release_update_spec` 直接写入 `specs/archive/`，也禁止归档 `specs/index.md`。
- **多信号发现与按需加载策略**：
  - 兼容原有扁平 frontmatter（`title`/`stages`/`projects`/`jobs`/`paths`/`keywords`）与 Trellis 1.0 扩展（`kind`/`triggers`/`tags`/`applies_to`/`priority`/`load` 及多行 YAML 列表）；
  - `triggers` 与 `keywords` 走中文连续子串 + ASCII 首尾词边界匹配；凡声明了 `jobs`/`paths`/`triggers`/`keywords` 任一项的专项 Spec 不得通过 `general baseline` 无条件注入；
  - 结合 `specs/index.md` 链接摘要、CJK 2/3-gram 分词（去泛词 + 重叠归约）与非路由示例段屏蔽打分；超 10 KB 或预算不足时降级为 `sections`（带 1-based 行号区间）或 `outline`，提示模型按需调用 `release_read_spec`；
  - 人类对话按 MR 当前状态推导路由阶段（`failed`/`rejected`/`done`/`deferred` 跨阶段检索，不再硬编码 `"analyze"`）。
- **确定性体检与写前硬门禁**：
  - 体积预算与 Trellis 1.0 对齐：提醒线 `200 行 / 10 KB`（warn），红线 `400 行 / 20 KB`（error，行数统计剥离末尾单个 `\n`）；
  - 写入硬门禁拒绝：`frontmatter-error`、`invalid-stage`、`.md` 相对链接 `dead-link`（跳过行内代码与非 `.md` 附件，所有相对链接均检越界）及超红线体积；`specs/index.md` 豁免 `title`/`stages` 但保留断链与预算检查；
  - 单文件体检核对 `SpecLintReport.files` 真实存在性与单文件字节数，目标不存在或已归档时明确提示不返回假健康；`retro` 阶段与审批人对话存在 error/warn 时向 `facts` 注入 1 行摘要（存在可无损修复的纯机械病灶时明确点出目标）。
- **任务中纯机械病灶顺手清理（`spec-tidy` + `retro` + 审批人对话）**：
  - `MECHANICAL_SPEC_LINT_RULES` 严格限定 5 条无损纯机械规则（`frontmatter-error`、`dead-link`、`hardcoded-line-ref`、`ascii-tree`、`unindexed-spec`）；排除存在语义/路由歧义或不可写的 `invalid-stage`、`invalid-path`、`size-budget`、`unknown-project`、`duplicate-title`；`extractMechanicalTidyTargets` 跳过非法路径及携带任意非机械阻断 error 的文件，并将合法 `unindexed-spec` 映射至 `specs/index.md`；
  - `finishDone` / `finishMergeOnlyDone` 在独立 `specTidyLane`（以 `size > 0` 单飞合并，纳入 `idle()` / `shutdown()`）异步执行零成本 `sync + lint`；按全量纯机械目标逐文件比对已尝试指纹（先剔除未变化的失败目标再取前 3 篇，避免前 3 篇卡住饿死后续新增病灶，不设人为时间冷却）；命中后在独立短会话 `spec-tidy`（不复用 MR 持久会话、不含 MR 不可信文本、`enableSubagents: false`、无 ACK、`allowArchive: false`、一次性白名单路径每目标成功修净 1 次即移出可写集、`rejectMechanicalWarnings` 要求实际消除机械病灶且不可无关覆写、`requireExecute` 在串行写前与 `beforePush` 推送前双重核验热重载开关并在拒推时即时回滚）原地修复；
  - `retro` 阶段即使业务复盘判定为 `no-op` 也顺手原地修复纯机械病灶（同样受 `requireExecute` 约束）。
- **同版本完整读取与并发乐观锁**：
  - `Orchestrator.buildSpecHandlers` 追踪每篇 Spec 经 `release_read_spec` 覆盖的同版本行号区间（不从仅含正文的 prompt 注入预填）；未连续读完同一版本 `1..totalLines` 禁止全文覆盖或归档；续读遇远端版本变更立即作废旧区间并提示从第 1 行重读；无副作用瞬态重试前通过 `onRetry` 清空 `readCoverage`，防止跨会话/重试继承盲覆权限；
  - `SpecRepo.commitSpecWithReport` / `archiveSpec` 在 `sync()` 后校验 `expectedRevision`；任一写/推送步骤失败在释放 `specLane` 前立即 `reset --hard` + `clean -fd` 回滚本地状态（回滚失败置 `dirty = true` 强制下次读前先同步）。
- **权限与重试边界**：
  - `release_find_spec` / `release_read_spec`：只读，全阶段与全部角色对话开放，不触发 `mutated` 重试阻断；
  - `release_lint_specs`：只读，`retro` 与审批人对话开放，不触发 `mutated`；
  - `release_update_spec`：写，`retro`（三态评估 + 原地覆盖）与审批人对话开放；
  - `release_archive_spec`：**仅审批人对话开放**（`git mv` 无损移至 `specs/archive/`，同名冲突加时间戳后缀，检出 `specs/index.md` 遗留链接提醒），绝不开放给无人值守的 `retro`。
- **运行状态网页只读浏览（`#specs`）**：
  - 严格只读（页面无登录，不开放任何写/删/归档入口；非 `GET` 统一 `405`）；`Orchestrator.specCatalog` / `specFile` 全部经 `specLane` 串行执行，同步远端遇瞬态故障时降级读本地副本并回传 `syncError`；
  - `GET /api/specs`（30 秒 Promise 级缓存，支持 `?refresh=1`，收到 `release_update_spec` / `release_archive_spec` SSE 立即失效）与 `GET /api/specs/file?path=`（64 KB 展示上限）统一执行 `isValidSpecPath` 契约，不合规文件名从可点击目录排除并产出 `invalid-path` 诊断；`readFullSpec` 仅将 `ENOENT`/`ENOTDIR` 转为 `404`，其余文件系统异常上抛 `500`；
  - 两个接口对标题、正文、原文、诊断与全部 frontmatter 结构化文本字段（含 `triggers`/`keywords`）统一走 `maskSensitive`；前端 `data.js` 以单调 `specDirtySeq` 防并发 SSE 丢刷新，`view.js` `renderMarkdown` 全量 HTML 转义并仅放行 `http(s)` 与站内合法 `specs/*.md` 相对跳转。

## 2. 回归测试锚点

- `apps/release-agent/src/__tests__/specs.test.ts`：多信号路由、`triggers` 边界、`loadStrategy`、全部体检规则（含 `invalid-path`、400/401 行、行内代码、图片附件）、`extractMechanicalTidyTargets` 机械规则筛选、`buildSpecCatalog`/`buildSpecFileContent` 及真实 git 裸仓写门禁、并发乐观锁、无损归档与推送失败即刻回滚；
- `apps/release-agent/src/__tests__/orchestrator.test.ts`：各阶段与角色工具权限、局部读/跨版本续读拦截、单文件不存在体检防假成功、跨阶段对话命中、`specCatalog`/`specFile` 串行降级，以及终态 `spec-tidy` 白名单/原子写上限/指纹去重/瞬态重试清覆盖/热切只读拦写与审批人体检注入；
- `apps/release-agent/src/__tests__/status-page.test.ts`：新增 `release_*_spec` 工具展示摘要、`spec-tidy` 独立会话查询与标签映射、`RoutedSpec` 下 `redactMrDescriptions` 脱敏、`/api/specs` 缓存/失效/元数据脱敏、`/api/specs/file` 路径校验、前端 `#specs` 渲染与防 XSS 及 `data.js` 并发 SSE `specsDirty` 竞态验证。
