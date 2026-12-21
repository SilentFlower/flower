## 技术方案设计：release-agent 滚动发布就绪守卫修复与 Flower Trellis 1.0 Spec 生命周期融入

### 1. 现有约束与真实锚点

#### 1.1 涉及模块与真实符号
- 滚动发布等待与恢复：
  - `apps/release-agent/src/orchestrator.ts`: `Orchestrator.stepDeploy`、`Orchestrator.waitForDeploy`、`Orchestrator.rolloutTarget`、`Orchestrator.recoverRollout`、`Orchestrator.updateDeployProgress`、`Orchestrator.stepObserve`、`planRolloutRecovery`
  - `apps/release-agent/src/ack.ts`: `AckReader.rolloutSnapshot`、`RolloutSnapshot`、`PodSummary`、`summarizePod`
  - `apps/release-agent/src/checks.ts`: `deployState`
- 经验 Spec 发现、体检、更新与清理：
  - `apps/release-agent/src/specs.ts`: `Spec`、`SpecQuery`、`parseFrontMatter`、`parseSpec`、`globToRegExp`、`routeSpecs`、`SpecRepo`（`sync` / `load` / `commitSpec`）
  - `apps/release-agent/src/agent/tools.ts`: `StageHandlers`、`createReleaseTools`（`release_update_spec`）
  - `apps/release-agent/src/agent/prompts.ts`: `STAGE_TASK`（`observe` / `retro`）、`buildStagePrompt`、`buildHumanTurnPrompt`、`redactMrDescriptions`
  - `apps/release-agent/src/orchestrator.ts`: `OrchestratorDeps["specs"]`（`SpecSource`）、`specLane`、`handleHumanTurn`、`enqueueRetro`、`runAgentStage`
  - `apps/release-agent/src/activity.ts`: `OWN_TOOL`、`describeToolCall`、`summarizeToolResult`
  - `apps/release-agent/src/status-page.ts`: `toolHint`
  - `apps/release-agent/ui/assets/view.js`: 工具图标与中文标签映射

#### 1.2 遵循的 `.trellis/spec/` 不变量
- **权限与安全边界**（`sandbox-and-ack.md` / `coordinator-and-recovery.md` / `pipeline-and-scheduling.md`）：
  - 主容器是唯一持有写凭据与 Spec 仓库 clone 的位置；沙箱与只读子代理不得读写 Spec 仓库，也不得持有删 Pod 入口。
  - 滚动发布删旧 Pod 严格沿用 PRD R18 守卫：有旧 Pod `deleting: true` 时绝不删第二个旧 Pod，单次发布累计删除数 `< replicas - 1`，先记账再删。
  - 鉴权仅认 Webhook/Stream 核验身份：Spec 写入/归档权限仅对审批人对话（`actorRole === "approver"`）开放；`retro` 仅开放更新（原地精炼），**不开放无人值守归档/删除**，避免误归档现行生产守卫。
- **脱敏与值班台边界**（`runtime-and-status-page.md`）：
  - `redactMrDescriptions` 必须继续把 MR 描述原文与 `## spec 索引` 截断隐藏至最后一个 `## 相关 spec` 之前；
  - `activity.ts` / `status-page.ts` / `view.js` 覆盖新增 `release_*_spec` 工具的摘要与展示标签，避免出现生硬 JSON。
- **日志与兼容性**：
  - 日志沿用 `[release-agent]` 前缀，不打印令牌或 MR 描述原文；
  - 完全向后兼容现有私有 Spec 仓库的扁平 frontmatter（`title`/`stages`/`projects`/`jobs`/`paths`/`keywords`）及无 frontmatter 的 `specs/index.md`。

---

### 2. 方案对比（最简基准 vs 完整方案）

#### 2.1 滚动发布提前绿灯与慢退出修复
| 维度 | 方案 A：仅改提示词/Spec（最简文档绕行） | 方案 B：在 `waitForDeploy` 增加 ACK 新版就绪守卫（推荐基准） |
| --- | --- | --- |
| 核心思路 | 不改 `orchestrator.ts`，仅靠 `observe` 提示词放宽慢退出判定 | `waitForDeploy` 在已登记 `rolloutRecovery` 且 CI `verify` 绿灯后，用同一次 `rolloutSnapshot` 核对新版 `newReady >= replicas`；未就绪则继续在部署轮询内等待并运行 `recoverRollout` |
| 改动范围 | `prompts.ts` | `orchestrator.ts`、`prompts.ts`、`orchestrator.test.ts` |
| 优点 / 风险 | 改动最小，但有**实证硬伤**：(1) CI 提前绿灯后 10 分钟观察窗过早开跑，慢退出仍误报失败；(2) 若真发生第 2 个新 Pod 死锁 Pending，因 `verify` 13 秒就退出，R18 自动删旧 Pod 彻底失效 | 直接修复两类真故障（!1148 慢退出误报 + verify 提前通过导致 R18 失效）；复用 `rolloutSnapshot` 与 `updateDeployProgress`，不增新配置项、不增新依赖 |
| 取舍结论 | ❌ 放弃（无法修复 R18 失效与观察窗过早开跑） | ✅ 采纳（最小必要代码闭环） |

#### 2.2 融入 Flower Trellis 1.0 Spec 机制（发现 / 体检 / 清理 / 更新）
| 维度 | 方案 A：仅增强 `routeSpecs` 静态打分 + 写门禁 | 方案 B：静态按需加载 + 主动检索/读取/体检/无损归档闭环（推荐） | 方案 C：再加独立无 MR 钉钉 Spec 运维会话与定时巡检后台任务 |
| --- | --- | --- | --- |
| 核心思路 | 只把 Trellis 打分和体积校验塞进 `routeSpecs` / `commitSpec`，不给 Agent 主动工具 | 在 `specs.ts` 实现零依赖 Trellis 1.0 同款 `findSpecs` / `lintSpecs` / `readSpec` / `archiveSpec`；升级 `routeSpecs` 支持 `loadStrategy`；开放只读工具 `release_find_spec` / `release_read_spec`（全阶段）、`release_lint_specs`（`retro` + 审批人对话）和无损归档工具 `release_archive_spec`（仅审批人对话）；`retro` 自动注入异常体检提示与三态原地覆盖纪律 | 在方案 B 基础上，另建脱离 MR 上下文的钉钉会话运行时与定时巡检推送 |
| 改动范围 | `specs.ts`、`prompts.ts` | `specs.ts`、`agent/tools.ts`、`agent/prompts.ts`、`orchestrator.ts`、`activity.ts`、`status-page.ts`、`ui/assets/view.js` + 单测 | 额外改动 `session.ts`、`session-store.ts`、`cli.ts`、`server.ts` 等 |
| 优点 / 风险 | 改动小，但有**实证硬伤**：(1) 排查中看到错误日志关键词或 `specs/index.md` 索引条目时，Agent 仍无法主动查找/打开对应 Spec；(2) 无法体检或归档过时/重复 Spec，仓库只增不减 | 完整融入 Trellis 1.0 的「发现（`find` + `load_strategy`）→ 体检（`lint`）→ 精炼更新（写门禁 + 原地覆盖）→ 无损清理（`archive/`）」四件套，零外部依赖、零新表/新服务、权限边界清晰 | 过度设计：当前所有会话和权限都绑定 MR 上下文，引入无 MR 会话运行时与定时推送会大幅增加维护面和误扰风险 |
| 取舍结论 | ❌ 放弃（缺主动发现与清理闭环） | ✅ 采纳（精准满足需求且无冗余抽象） | ❌ 放弃（YAGNI，后续若真有独立巡检需求再按需加） |

---

### 3. 精确契约与数据/接口变更

> **持久化状态与迁移**：无新表、无数据库迁移、无 `PanelState` 协议破坏性变更，100% 兼容既有私有 Spec 仓库与历史快照。

#### 3.1 滚动发布就绪判定与 `waitForDeploy` 契约
1. 新增纯函数 `assessRolloutStatus`（`apps/release-agent/src/orchestrator.ts`）：
   ```ts
   export interface RolloutAssessment {
     state: "complete" | "in_progress" | "inconclusive";
     replicas: number;
     newReady: number;
     newPending: number;
     oldDeleting: number;
     oldRunning: number;
   }
   export function assessRolloutStatus(input: {
     deployment: string;
     replicas: number;
     pods: PodSummary[];
     marker: string;
   }): RolloutAssessment;
   ```
   - 属主过滤与 `planRolloutRecovery` 复用同一正则 `^ReplicaSet/<deployment>-[a-z0-9]+$`；
   - `isPodReady(pod)`：`pod.phase === "Running" && !pod.deleting` 且 `pod.ready` 解析为 `ready/total` 满足 `total > 0 && ready >= total`；
   - `newActive = own.filter(p => isNew(p) && !p.deleting)`：
     - 若 `replicas <= 0` 或 `newReady >= replicas` → `state: "complete"`；
     - 若 `newActive.length === 0`（镜像 tag 不含 `marker` 或已被更新版本接管替换）→ `state: "inconclusive"`（fail-open 放行，避免死等）；
     - 否则（`newActive.length > 0 && newReady < replicas`）→ `state: "in_progress"`。
2. `waitForDeploy` 返回类型扩展（内部方法）：
   ```ts
   Promise<{ kind: "done" } | { kind: "failed"; jobs: Job[] } | { kind: "timeout"; reason?: string }>
   ```
   - 当 `deployState(childJobs, jobs)` 为 `done` 且存在 `rollout` 时：
     - 调用 `ack.rolloutSnapshot(entry.namespace, entry.deployment)` 并运行 `assessRolloutStatus`；
     - 若此前**从未**确认过 `in_progress`：
       - `complete` 或 `inconclusive` → 返回 `{ kind: "done" }`；
       - 首次读取失败 → 记 warn 并 fail-open 返回 `{ kind: "done" }`（保持「Workbench 故障不阻塞部署校验」既有契约）；
     - 若确认 `in_progress`（置 `confirmedInProgress = true`）：
       - **锁定不提前放行**：一旦确认新版未全量就绪，后续不再因瞬态读取失败或短暂 `inconclusive`（如 Pod 重建间隙）提前返回 `done`，而是保留最后一次已知 ACK 状态持续轮询，直到明确观测到 `complete`（`newReady >= replicas`）、审批人中止/推迟离开 `deploying`，或达到 `deadline`（`deployTimeoutMs`，默认 20 分钟）；
       - 复用本次 `snapshot` 调用 `recoverRollout(project, rollout, snapshot)`：若批状态已离开 `deploying`（审批人已中止/推迟）→ 不删 Pod 并立即返回 `{ kind: "aborted" }` 退出循环；在真正写入删 Pod 记账前，于状态锁内再次校验 `current.status === "deploying"`；
       - 若 `recoverRollout` 未刚写入删 Pod/失败结果行且状态文案变化 → 通过 `updateDeployProgress` 同步一次面板进度（如 `部署校验已通过,等待 xhgj-ai/ai-xhgj-workflow 新版副本就绪(1/2,旧 Pod 优雅退出中/新 Pod Pending)`），同一文案不重复改描述；
     - `timeout` 时若已完成 CI verify 且 `confirmedInProgress === true`，返回 `{ kind: "timeout", reason: "部署校验已通过,但 <ns>/<deployment> 新版本在时限内仅 <newReady>/<replicas> 副本就绪(...)" }`。
   - **`stepDeploy` 统一人工状态复核**：在 `waitForDeploy` 返回后的**所有分支**（`done` / `failed` / `timeout` / `aborted`）之前，统一重新读取批次状态；若状态已不再是 `deploying`（例如最后一次轮询期间审批人已推迟或中止），直接退出不再调用 `diagnoseAndFail`、`fail` 或进入 `observing`，绝不覆盖人工状态与恢复条件。
3. `prompts.ts`（`observe` 阶段）补充 1 条精炼规则：核实新版副本未达标时，若同时存在旧版 Pod 处于 `deleting: true` 优雅退出，须如实区分「旧 Pod 慢退出占资源尚未完成滚动」与「无退出中旧 Pod 的纯容量死锁」。

#### 3.2 Flower Trellis 1.0 Spec 引擎契约（`apps/release-agent/src/specs.ts`）
1. **Frontmatter 向后兼容扩展**：
   - 保留既有：`title`（必填）、`stages`、`projects`、`jobs`、`paths`、`keywords`；
   - 新增可选（对齐 Trellis 1.0）：`kind`（`sop | spec | guide`）、`triggers`（显式高权触发词）、`tags`（与 `keywords` 合并）、`applies_to`（与 `paths` 合并）、`priority`（`high`）、`load`（`before_action`）；
   - 同时支持单行 `[a, b]` 与多行 YAML 列表（`- item`）；
   - **`specs/archive/` 目录隔离**：`load()` 与 `lint()` 自动跳过 `specs/archive/**`，归档文件不参与发现和常规体检，但可通过 `readSpec` 按显式路径只读查阅历史。
2. **多信号发现与按需加载策略**：
   ```ts
   export type SpecLoadStrategy = "full" | "sections" | "outline";
   export interface SpecSectionMatch {
     heading: string;
     startLine: number;
     endLine: number;
     score: number;
     confidence: "high" | "medium";
     bytes: number;
     text: string;
   }
   export interface SpecMatch {
     spec: Spec;
     score: number;
     confidence: "high" | "medium";
     loadStrategy: SpecLoadStrategy;
     bytes: number;
     sections: SpecSectionMatch[];
     reasons: string[];
   }
   export function findSpecs(specs: Spec[], query: SpecFindQuery, options?: { index?: string; limit?: number }): SpecMatch[];
   export function routeSpecs(specs: Spec[], query: SpecQuery, maxChars?: number, index?: string): Spec[];
   export function routeSpecMatches(specs: Spec[], query: SpecQuery, options?: { maxChars?: number; index?: string }): RoutedSpec[];
   ```
   - 移植 `flower-trellis` `spec-find.js` 核心纯逻辑：
     - `collectIndexDescriptions(index)` 从 `specs/index.md` 相对链接行采集每篇摘要参与打分；
     - 中英文分词（CJK 2/3-gram + `WEAK_TOKENS` 停用词过滤 + `compactOverlappingHits` 重叠归约）；
     - `matchesTrigger`（中文连续子串、ASCII 首尾词边界）；
     - H1~H3 章节解析（跳过围栏代码块）+ 非路由示例章节屏蔽；
     - 多信号打分：`triggers` (+8) / `jobs` (+7) / `paths|applies_to` (+7 + glob 精度 0~4) / `path` (+5) / `keywords|tags` (+5) / `index` (+4) / `headings` (+3) / `body` (+1)；
     - 通用经验（未限定 `jobs`/`paths`/`triggers`/`keywords`）在 `routeSpecs`/`routeSpecMatches` 自动注入阶段保底纳入；
     - `loadStrategy`：正文 ≤ 10 KB 为 `full`，> 10 KB 且命中 1~2 个章节（≤ 12 KB）为 `sections`（只注入命中章节），否则为 `outline`（只注入标题大纲与行号区间，提示调用 `release_read_spec` 按需展开）。
   - `handleHumanTurn` 修正硬编码 `stage: "analyze"` 的缺陷：改为按当前 MR 状态映射（如 `observing`/`failed` 不排除 `observe`/`retro` 规则；无状态或其它状态跨阶段匹配，不传死 `stage`），让审批人在对话中追问发布/观察问题时能准确命中对应 Spec。
3. **确定性 Spec 体检器（`lintSpecs` / `lintSingleSpecContent`）**：
   ```ts
   export const SPEC_LINT_BUDGET = { warnLines: 200, errorLines: 400, warnBytes: 10 * 1024, errorBytes: 20 * 1024 } as const;
   export type SpecLintSeverity = "error" | "warn";
   export type SpecLintRule =
     | "frontmatter-error"
     | "invalid-stage"
     | "dead-link"
     | "size-budget"
     | "ascii-tree"
     | "hardcoded-line-ref"
     | "unknown-project"
     | "unknown-job"
     | "duplicate-title"
     | "unindexed-spec";
   export interface SpecLintFinding { file: string; line: number; severity: SpecLintSeverity; rule: SpecLintRule; message: string }
   export interface SpecLintReport { ok: boolean; scannedFiles: number; totalBytes: number; errors: number; warnings: number; findings: SpecLintFinding[] }
   ```
   - `error` 级规则（写入硬拦截）：缺 `title` / 非法 `stages` / 相对链接 `dead-link`（目标文件不存在或越界 `specs/`）/ 超红线（`> 400 行` 或 `> 20 KB`）；其中 `specs/index.md` 明确豁免 frontmatter `title` 与 `stages` 校验，但仍强制执行 `dead-link` 与体积预算校验；
   - `warn` 级规则（允许落盘但显式回显告警）：超提醒线（`> 200 行` 或 `> 10 KB`）/ `ascii-tree`（≥3 行含 `├──`/`└──`）/ `hardcoded-line-ref`（反引号源码路径带 `:行号`）/ `unknown-project` / `unknown-job`（与当前 `ReleaseConfig` 不一致时提示）/ `duplicate-title` / `unindexed-spec`（存在 `specs/index.md` 时活跃 spec 未被其链接）。
4. **`SpecRepo` 扩展与写入/归档守卫（含并发乐观锁与失败即刻回滚）**：
   - `sync()` 执行 `git fetch` + `git reset -q --hard origin/<branch>` + `git clean -q -fd`，成功后清除内部 `dirty` 标记；
   - `revision`：每份文件按内容计算确定性短摘要 `sha256(normalized).slice(0, 12)`（不存在时为 `"none"`）；`load()`、`readSpec()` 均返回文件 `revision`；
   - `readSpec(path, startLine?, endLine?)`: 校验 `SPEC_PATH`（允许 `specs/` 下含 `specs/archive/` 的只读 `.md`），若 `dirty` 或本地 `.git` 不存在则先 `sync()`；返回 1-based 带行号片段（默认上限 200 行 / 8000 字）与 `revision`；
   - `lint(context?: { projects?: string[]; jobs?: string[] })`: 若 `dirty` 或本地 `.git` 不存在则先 `sync()`，读取本地已同步树（含格式坏掉的 `.md`）运行 `lintSpecs`；
   - `commitSpec(input: { path; content; reason; expectedRevision? }, context?)`:
     - 拒绝直接写入 `specs/archive/`（必须走 `archiveSpec`）；
     - 先 `sync()`，若提供 `expectedRevision` 则校验目标文件当前版本（`"none"` 要求目标尚不存在，否则要求哈希一致；不匹配时直接抛错要求重新读取，杜绝双会话全文覆盖竞态与复盘复活已归档文件）；
     - 提交前在内存中对目标文件（含 `specs/index.md` 豁免 frontmatter 但保留 `dead-link` 与体积检查）执行写入门禁校验，命中任何 `error` 直接抛错拒绝落盘；
     - 写盘/提交/推送任一步失败时，在释放 `specLane` 前立即执行 `reset --hard origin/<branch>` + `clean -fd` 恢复本地状态；若恢复本身失败则置 `dirty = true`，强制下次读前先同步；
     - 编排层在每轮会话自动维护 `seenRevisions: Map<string, string>`（由首轮注入的全量 spec、`release_read_spec`、本轮成功写入自动填充）：调用 `release_update_spec` 时若目标文件已存在且未读过原文，直接拒绝并提示先调 `release_read_spec`；已读过则自动带入 `expectedRevision` 做并发防覆盖校验；
   - `archiveSpec(input: { path: string; reason: string; expectedRevision?: string })`:
     - 仅允许归档活跃 `specs/<rel>.md`（拒绝 `specs/index.md`、拒绝已在 `specs/archive/` 下、拒绝不存在文件）；
     - `sync()` 后校验 `expectedRevision`（如有），用 `git mv` 移至 `specs/archive/<rel>.md`（若归档目标已存在自动追加 `-YYYYMMDD-HHmmss` 防覆盖），提交 `spec(archive): <reason>` 并推送远端；失败时同样立即回滚本地状态（失败置 `dirty = true`）；
     - 扫描 `specs/index.md` 若仍存在指向原路径的链接，在返回文本中明确提示顺手更新 `specs/index.md` 清理断链。
5. **Agent 工具与权限矩阵（`tools.ts` + `orchestrator.ts` + `prompts.ts`）**：
   | 工具名 | 只读/写 | 开放范围 | 职责 |
   | --- | --- | --- | --- |
   | `release_find_spec` | 只读 | 全阶段 + 所有角色人类对话 | 按关键词/阶段/仓库/job/路径主动检索 Spec，返回置信度、`load_strategy` 与命中章节行号 |
   | `release_read_spec` | 只读 | 全阶段 + 所有角色人类对话 | 按路径与可选行号区间安全读取 Spec 原文（1-based 行号，截断保护，并记录本轮版本供防覆盖校验） |
   | `release_lint_specs` | 只读 | `retro` + 审批人人类对话 | 执行确定性 Spec 体检，输出预算/断链/腐烂味/未索引报告 |
   | `release_update_spec` | 写（门禁） | `retro` + 审批人人类对话 | 新增或原地覆盖活跃 Spec（覆盖已有文件须先读原文并通过并发版本校验），带写前红线硬门禁与 warn 回显，通知审批人 |
   | `release_archive_spec` | 写（无损） | **仅审批人人类对话** | 将已过时/被替代的活跃 Spec 无损归档至 `specs/archive/`（替代依据写入 `reason`）并通知审批人 |

   - **显式限制说明**：`release_archive_spec` 仅对经系统核验的**审批人**开放，不对无人值守的 `retro` 开放——避免复盘模型误判将现行生产守卫归档静默失效；`retro` 发现过时/重复 Spec 时在复盘结论中列出「拟归档路径 + 可替代依据」，由审批人确认后通过 `@上线助手` 归档。
   - **`retro` 自动体检提示与三态纪律**：`runAgentStage("retro")` 在同步加载后顺带跑内存 `lintSpecs`，仅当 `errors > 0 || warnings > 0` 时往 `facts` 注入 1~2 行体检摘要；`STAGE_TASK.retro` 与 `release_update_spec` 描述升级为 Flower Trellis 1.0 三态判定（`no-op` / `written` / `needs-review`）、先下沉程序、先 `find`/`read` 再原地覆盖禁尾部追加。
   - **值班台展示同步**：在 `activity.ts`（`describeToolCall`）、`status-page.ts`（`toolHint`）与 `ui/assets/view.js`（图标与中文名）补齐 `release_find_spec`、`release_read_spec`、`release_lint_specs`、`release_update_spec`、`release_archive_spec`。

---

### 4. 并发、超时与失败回滚路径

1. **Spec 仓库并发与回滚**：
   - 所有 `SpecRepo` 读写（`sync`、`load`、`readSpec`、`lint`、`commitSpec`、`archiveSpec`）继续全部串行经 `Orchestrator.specLane`，杜绝并发 git 锁冲突；
   - `release_find_spec` / `release_read_spec` / `release_lint_specs` 复用阶段开始时已同步的本地 clone（仅当 `dirty === true` 或本地 `.git` 尚不存在时触发一次 `sync()`），不每次调工具都走远端 `git fetch`，避免超时与网络抖动；
   - `commitSpec` / `archiveSpec` 写前先 `sync()`（含 `git reset --hard` + `git clean -fd`）对齐远端并校验 `expectedRevision`；写前 lint 失败在落盘之前即抛错，零脏文件；若提交或 `git push` 失败，在释放 `specLane` 前立即回滚到 `origin/<branch>`（恢复失败置 `dirty = true`），保证紧随其后的只读工具绝不读到未推送的脏状态。
2. **滚动发布等待并发、中止与超时**：
   - `waitForDeploy` 单次轮询只调一次 `ack.rolloutSnapshot`（经 `ack.ts` 串行队列执行 Workbench），同时服务于完成判定与 `recoverRollout`，不放大 Workbench 负载；
   - `waitForDeploy` 轮询期间若审批人经对话/面板中止或推迟了批次（`state.status !== "deploying"`），`recoverRollout` 检测到状态变化立即停止且在状态锁内复核绝不删 Pod；`stepDeploy` 在 `done`/`failed`/`timeout`/`aborted` 所有分支前统一复核批次状态，绝不把人工 `deferred` 覆盖为 `failed`；
   - 一旦确认过新版 `in_progress`，不再因瞬态读取失败或 Pod 重建间隙提前放行到 `done`；受同一 `deployTimeoutMs`（20 分钟）总预算约束，服务重启后 `reconcile` 回到 `deploying` 幂等续等 ACK 就绪或触发 R18 删旧 Pod（面板记账保证不会重复删第二个旧 Pod）。
3. **脱敏回归保护**：
   - `buildStagePrompt` 保持 `## MR 描述` 在前、`## spec 索引` 居中、`## 相关 spec` 在后的固定段落顺序，确保 `redactMrDescriptions` 现有安全边界完全不被破坏；
   - `release_find_spec` / `release_read_spec` / `release_lint_specs` / `release_archive_spec` 均命中 `activity.ts` 的 `OWN_TOOL` 正则（只涉及 Spec 文本与工具结果，不含生产凭据）。

---

### 5. 真实行为验证计划

1. **自动化单元测试**（均为真实行为与真实 git 裸仓验证，拒绝只断言 mock 被调用）：
   - `apps/release-agent/src/__tests__/orchestrator.test.ts`：
     - `assessRolloutStatus` 纯函数边界：`2/2` 新版 Ready（旧 Pod `deleting` 不影响完成）、`1/2` 新版 Ready + 旧 Pod `deleting`（`in_progress`）、`newActive === 0`（被更新版本替换/不匹配 marker → `inconclusive`）、容器 `0/1` 启动中未就绪（`in_progress`）、`replicas === 0`（`complete`）；
     - 集成回归 1（复现 !1148）：CI `verify` 提前 1 次轮询即返回 `success`，ACK 返回 `1/2` 新版 Ready + `1` 旧 Pod `deleting: true` + `1` 新 Pod `Pending` → **不删第 2 个旧 Pod**，更新面板等待进度，持续等待至旧 Pod 退完且新版 `2/2` Ready 后才进入 `observing` → `done`；
     - 集成回归 2（verify 提前绿灯 + 真死锁）：CI `verify` 提前返回 `success`，ACK 返回 `1/2` 新版 Ready + `1` 新 Pod `Pending >= 2min` + **无**旧 Pod `deleting` → `waitForDeploy` 继续留在循环内，触发 `deletePod` 删最早旧 Pod，等新版 `2/2` Ready 后完成上线；
     - 集成回归 3（verify 绿灯但超时未就绪）：ACK 持续 `1/2` 超过 `deployTimeoutMs` → `diagnoseAndFail` 收到准确的新版副本未就绪事实（而非误导的 verify 超时）；
     - 集成回归 4（ACK 读取失败降级与锁定不提前放行）：首次即失败立即 fail-open（兼容既有测试）；已确认 `in_progress` 后遇 Workbench 连续报错或 `newActive === 0` 重建间隙绝不提前返回 `done`，而是等就绪或按 `deployTimeoutMs` 超时收口；同步升级既有 R18 测试夹具为真实状态推进与可推进时钟；
     - 集成回归 5（审批人中止/推迟竞态）：最后一次轮询休眠期间状态被审批人改为 `deferred` 或人工 `failed`，即使随后部署超时/失败也直接退出，不删 Pod、不覆盖 `deferred` 与恢复条件；
     - Spec 工具与权限集成：全阶段可调 `release_find_spec`/`release_read_spec`；`retro` 收到异常 lint 提示且无 `release_archive_spec`；审批人对话可调用 `release_lint_specs` + `release_archive_spec` 且非审批人被拒绝；对话追问观察失败单时能命中 `stages: [observe]` 的 Spec；未先读原文直接覆盖已有 Spec 被拒绝；
   - `apps/release-agent/src/__tests__/specs.test.ts`：
     - Trellis 1.0 多信号打分（`triggers` 词边界、CJK n-gram、停用词、`specs/index.md` 摘要采集、`applies_to`/`tags` 别名、`specs/archive/` 排除、非路由示例段屏蔽、`loadStrategy: full/sections/outline`）；
     - `lintSpecs` 全部规则验证（缺 `title`、非法 `stages`、`dead-link`、200/400 行与 10/20 KB 预算、`ascii-tree`、`hardcoded-line-ref`、`unknown-project`/`unknown-job`、`duplicate-title`、`unindexed-spec`，以及 `specs/index.md` 豁免 frontmatter 但保留断链与预算校验）；
     - 真实 git 裸仓验证 `SpecRepo`：`readSpec` 分行读取与越界拒绝、`commitSpec` 写门禁（拒绝超红线/断链/直写 `archive/`、允许 `specs/index.md` 合法更新、允许 warn 并返回警告）、并发乐观锁（两个读取基于同版本提交，后者被拒；归档后并发更新被拒）、`archiveSpec` 无损迁移至 `specs/archive/`（含同名碰撞自动加时间戳、保留 git 历史、检出 `index.md` 遗留断链提示）、`push` 失败后立即回滚本地状态且紧随其后的 `load()`/`readSpec()` 不受污染。
   - `apps/release-agent/src/__tests__/status-page.test.ts`：
     - 新增 `release_*_spec` 工具的 `describeToolCall` / `toolHint` / `summarizeToolResult` 以及 `redactMrDescriptions` 回归保护。
2. **质量与红队门禁**：
   - 运行 `npm run build`、`npm run typecheck`、`npx biome check apps/release-agent`、`npm run test --workspace @flower-ai/flower-release-agent`；
   - 写前跑 1 轮 `ftl red-team --mode design`，写后按尺度二跑 `ftl red-team --mode diff` 核验跨文件契约、并发与反膨胀；
   - 收尾按 `ftl-spec` 同步精炼 `.trellis/spec/flower-release-agent/backend/` 对应活规范。
