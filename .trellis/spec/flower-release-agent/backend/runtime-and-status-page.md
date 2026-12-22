# 阶段会话运行时与值班台状态网页

## Scenario: 阶段会话运行时与运行状态网页

### 1. Scope / Trigger

- Trigger:A19(本人 2026-12-11 决定)阶段会话从 pi-coding-agent 会话 + `SessionManager.inMemory` 改为共享运行时 `@flower-ai/agent-runtime` 的原生授权;会话快照落盘并在 `/ui` 只读展示,跨运行时协议、存储、HTTP 与部署。

### 2. Signatures

```typescript
// agent/session.ts
interface StageRun { prompt: string; tools: AgentTool[]; timeoutMs: number; session: { project: string; iid: number; stage: string }; onBegin?: (sessionId: string) => void }
createRuntimeStageRunner(options: { sandbox; workspaceDir; store: FileSessionStore; activity?: ActivityHub; llm?: { model; streamFn }; now? }): StageRunner;
createModelStream(reasoning?: ThinkingLevel): RuntimeModelStream; // 按 model.api 调 pi-ai 各协议 streamSimple
// agent/tools.ts
tool<T>(definition: AgentTool<T>): AgentTool; createReleaseTools(handlers): AgentTool[];
// session-store.ts
sessionIdOf(project, iid, stage, at): string; // <sha1(仓库)[0..8]>-<iid>-<阶段>-<北京时间 yyyyMMddHHmmss>-<4 位随机 hex>
class FileSessionStore implements SessionStore { begin(meta); load; save; read(id); list(filter?, limit = 50); ids(); prune(maxAgeMs, now?) }
// activity.ts
summarizeToolResult(toolName, text[]): string; describeToolCall(toolName, args): string | undefined;
class ActivityHub { publishRuntime(meta, event); publishPanel(change); recent(); subscribe(listener) }
// orchestrator.ts
overview(): Promise<Array<{ project; releases: ReleaseOverview[] }>>; deps.activity?: Pick<ActivityHub, "publishPanel">
// status-page.ts / server.ts
createStatusPage(sources): (req, res) => Promise<boolean>; createReleaseServer({ webhookSecret, target, statusPage? })
```

HTTP(只读,内网域名,不加登录;A25 起页面在根路径,A26 起页面换成值班台,见下一节):`GET /`、`GET /api/overview`、`GET /api/sessions?project=&iid=&stage=&offset=&limit=`(`{ hasMore, sessions }`)、`GET /api/sessions/<id>`(`{ meta, systemPrompt, requests, transcript, toolDurations }`)、`GET /api/stream`(SSE);`/ui` 及其子路径、`/timeline` 302 到 `/`。

```typescript
// status-page.ts
buildTranscript(messages: readonly AgentMessage[]): TranscriptEntry[]; // prompt / assistant / tool / other
// agent/prompts.ts
redactMrDescriptions(prompt: string): string;
```

### 3. Contracts

- 原生授权:`createAgentRuntime({ host: "flower-release-agent", store, authorize })`,主体 `{ kind: "service", id: "release-agent" }`;授权给 `workspaceId = 仓库路径`、`model = buildHavefunModel(LLM_PROVIDER, LLM_MODEL)`、`streamFn = createModelStream(推理强度)`(显式 `apiKey = LLM_API_KEY`、`X-App-Source: release-agent`;`off` 时不传 reasoning;Gemini 的 `xhigh` 降为 `high`)、`tools = 沙箱四个工具 + 本阶段 release_*`、`systemPrompt = SYSTEM_PROMPT`(不拼 pi 默认系统提示,工具自带规则只有 `PI_*` 环境变量一条,已关闭)、`describeTool = describeToolCall`、`compaction = { auto: false }`(阶段会话很短,超窗说明输出异常)。
- 每次阶段运行一个运行时实例和一个新会话(各阶段不共享上下文,与改造前一致);实例随运行结束释放,常驻服务内存不随会话数增长。`submit` 后等 `terminal`;超时先 `cancelRunning`(已开始)或 `cancelQueued`,抛 `阶段会话超过 N 秒,已取消`;非 `succeeded` 抛 `阶段会话结束,状态 <status>:<失败说明>`;编排层照旧记日志并按"agent 未给出结论"处理。
- 存储:`<RELEASE_AGENT_STATE_DIR>/sessions/<sessionId>.json` 内容 `{ meta, snapshot }`,先写 `.<pid>.tmp` 再 rename,权限 0600;`begin` 登记的 meta 在首次保存时落盘,未登记保存抛 `会话 … 未登记`;会话 ID 只允许 `[A-Za-z0-9._-]`,读非法 ID 返回 undefined;`list(filter: { project?, iid?, stage? }, limit, offset)` 先按文件名筛仓库哈希、iid、阶段并按时间倒序取那一页再解析;启动时和每 24 小时删除修改时间超过 30 天的 `.json` / `.tmp`。
- 事件:`publishRuntime` 丢掉 `text_delta`,`tool_result.text` 换成 `[summarizeToolResult(...)]`;编排层 `persist` 在状态或结果行变化时 `publishPanel`;内存保留最近 500 条,订阅者抛错不影响其它订阅者。
- 脱敏(本人 2026-12-12 选定会话详情的展示边界):实时事件里 `release_*`(除 `release_ack_get`)结果原样截断到 2000 字,bash、读文件、`release_ack_get` 等打码后截断到 500 字;会话详情是 TUI 式完整对话:`systemPrompt` 原样,阶段提示经 `redactMrDescriptions` 从 MR 描述标题删到最后一个 `\n## 相关 spec`(描述里伪造的标题不生效,spec 索引随之隐藏),模型正文、推理(非空时)、工具参数经 `maskSensitive` 全量(正文上限 2 万字),工具结果打码后截断到 4000 字并标 `truncated`,每轮给模型名、`usage.input/output/cacheRead`、`stopReason`、`errorMessage`;概览不含 MR 描述和等待检查命令(只给原因与最晚时间);bash 展示目标为打码后的单行命令。
- 接口:概览缓存 15 秒;会话列表每页 50 条(上限 200),多取一条判断 `hasMore`;SSE 先补发 `recent()`,再推新事件,每 25 秒发 `: ping` 心跳并带 `X-Accel-Buffering: no`;非 GET 返回 405,`/api` 下未知路径 404。页面与静态资源见「运行状态网页 G」。
- 依赖:`@flower-ai/agent-runtime` 与工作区版本一致(当前 0.4.0,版本不一致时 npm 不会链接工作区包),另直接依赖 `@earendil-works/pi-agent-core` / `pi-ai` 1.6.0。
- 部署:镜像加入 `packages/agent-runtime`;私有仓库 `deploy.sh` 用 `git archive HEAD` 导出 release-agent 与依赖包构建(共享包里其它会话的未提交改动不会进镜像),release-agent 自己的路径有未提交改动时拒绝发布;ingress 开放 `/`(精确)、`/assets`(前缀)、`/api`(前缀)、`/ui`(前缀,跳转)、`/timeline`(旧地址跳转,可随 ingress 移除)与 `/hooks/gitlab`,`/healthz` 不对外。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 模型流报错 | 会话 `failed`,执行器抛错,编排层按未给结论处理 |
| 阶段超时 | 取消运行,会话 `cancelled`,执行器抛 `已取消` |
| 会话文件不存在 / ID 非法 | `GET /api/sessions/<id>` 404 |
| 写请求访问页面或 `/api` | 405 |
| 访问旧地址 `/ui*` | 302 到 `/` |
| SSE 客户端断开 | 取消订阅、停心跳 |
| 清理会话文件失败 | 只记日志 |

### 5. Scenarios and Examples

- Normal:观察阶段 agent 调 bash 查 SLS、调 `release_ack_get`、最后 `release_report_result`;实时动态依次出现「⏺ bash 命令」「⎿ bash 摘要」「结束 · 完成」;会话详情按轮展示「◆ 模型 ↑输入 ↓输出」、正文、「⏺ 工具(参数)」与「⎿ 结果」(长结果可展开)。
- Base/boundary:服务重启后实时动态清空,历史会话仍可在列表和详情里看到。
- Incorrect use:网页直接展示请求记录的 `input` 或不截断的工具结果——会把 MR 描述和大段生产查询数据暴露在不登录的页面上。
- Incorrect use:按第一个 `## 相关 spec` 截掉 MR 描述——组员在描述里写这个标题,后半段描述就会显示出来(测试实际发现)。
- Incorrect use:整个服务共用一个运行时实例——运行时会在内存里保留空闲会话(0.4.0 起默认最多 256 个,带完整消息),常驻服务白占内存;各阶段会话本来就互不复用。
- Correct handling:每次运行一个实例;详情去掉 MR 描述、打码并截断工具结果。

### 6. Tests Required

- `__tests__/runtime-runner.test.ts`:脚本化模型依次调 bash(经沙箱、cwd 为工作区)和 `release_report_result`(处理函数收到参数),快照带两步落盘、无临时文件、结论正文、bash 目标打码,实时事件含 started / tool_started / tool_result / terminal 且无 text_delta;模型失败抛 `状态 failed`;超时抛 `已取消`、快照为 `cancelled`。
- `__tests__/status-page.test.ts`:存储往返、未登记拒绝、非法 ID、按 MR 筛选与倒序、limit、30 天清理;摘要与展示目标打码;事件汇总丢正文、容量、订阅者隔离;根路径页面与 `/ui` 跳转、`/healthz` 和 `/hooks/gitlab` 交回其它路由、概览缓存、会话列表分页(`hasMore`、offset)与阶段筛选、会话详情(真实阶段提示含同批 MR 与描述里伪造的标题时描述原文和令牌、密码都不出现,用量与参数打码,结果截断到 4000 字)、其它角色与图片片段、404 / 405、SSE 补发与推送;`redactMrDescriptions` 无描述时原样。
- `__tests__/orchestrator.test.ts`:概览只给等待原因和最晚时间、不含检查命令;面板结果行变化推送。
- 集成:见「沙箱凭据隔离」的真实模型验证。上线后:打开 `https://release-agent.k3s.example.com/`,下一张 MR 分析时实时动态出现工具步骤,会话详情可按轮查看模型调用。

---

## Scenario: 运行状态网页 G(值班台)

### 1. Scope / Trigger

- Trigger:A26(本人 2026-12-12 选定 Codex 设计稿 G1 值班台,去除时间线页,设计用到的数据全补,字体打包 Noto Sans SC)。跨面板状态 schema、编排层、文件存储、HTTP 与前端。

### 2. Signatures

```typescript
// panel.ts PanelState 新增(都是可选,旧状态照常解析)
since?: string;      // 进入当前状态的时间
mergedAt?: string;   // 守卫合并成功(或发现已被手工合并、恢复时确认已合并)的时间
evidence?: { sessionId: string; toolCallId: string }; // 拦截 / 失败 / 推迟的依据
// orchestrator.ts
interface ReleaseOverview { …; since?; confirmedAt?; approvedAt?; mergedAt?; observeSince?; approvers: string[]; analysis?: { summary; checks; risks; postActions }; evidence?; next: string }
nextStep(state, { author, approvers, project, observeMinutes }): string;
deps.archive?: Pick<FileReleaseArchive, "save">;
// release-archive.ts
class FileReleaseArchive { save(project, release, at?); list(maxAgeMs, now?): ArchivedRelease[]; prune(maxAgeMs, now?) }
// status-page.ts
summarizeSession(meta, snapshot): SessionSummary; turnTimes(snapshot): Array<{ startedAt; endedAt }>;
StatusSources { …; store: Pick<FileSessionStore, "list" | "read" | "ids">; archive?; uiDir? }
```

HTTP:`GET /` → `ui/index.html`(值班台),`GET /timeline` / `GET /ui*` → 302 `/`,`GET /assets/<path>` → `ui/assets/<path>`,`GET /api/state`;会话详情加 `summary` 与 `turns`。

### 3. Contracts

- `/api/state`(5 秒缓存,一次请求只取一次当前时间):`{ now, projects: string[], queue, releases, sessions }`。`releases` = 概览的单(`current: true`)+ 30 天快照里不在概览的单(`current: false`),同一 MR 以概览为准;`sessions` = 会话 ID 倒序、遇到超过 30 天的即停的摘要 `{ sessionId, project, iid, stage, startedAt, endedAt?, status: running|done|failed, failure?, model, turnCount, steps, calls: [{ id, name, turn, index, isError, done, ms?, hint }] }`;请求状态 queued / running / cancelling 为 running,succeeded 为 done,其余为 failed;已结束会话的摘要按 ID 缓存,文件被清理后丢弃。`hint` 取参数里 path / command / 命名空间加资源加名字 / name / reason / summary / at / jobs 的第一项,打码后截断到 120 字。
- 每轮时间 `turns`:开始取模型消息时间戳;结束取该轮工具里最早的 `step.startedAt`,没有工具取下一条消息时间戳或请求结束时间,不早于开始。
- `since`:persist 写回时,状态与写回前不同就记当前时间,相同则沿用。`evidence`:`runAgentStage` 把 `release_report_analysis` / `release_merge` / `release_play_jobs` / `release_block` / `release_fail` / `release_report_result` / `release_defer` / `release_defer_until` / `release_wait_until`(执行期间可能写出拦截、失败、推迟的工具)的执行包在 `AsyncLocalStorage` 的 `{ sessionId, toolCallId }` 里(会话 ID 来自执行器 `onBegin`),persist 写出 blocked / failed / deferred 时取该上下文(没有时沿用旧值);状态是其它值时清掉。分析阶段在会话结束后才组装状态写回,`runAgentStage` 返回最后一次上述调用,拦截项来自 agent 上报时用它作依据(合入过 test 等硬检查的拦截不带依据)。
- 上线单快照:`<状态目录>/releases/<仓库短哈希>-<iid>.json` = `{ project, updatedAt, release }`,persist 写回后与概览时写入,内容与上次相同不重写,写失败只记日志;清理与会话同周期(30 天)。
- 下一步说明 `next`:待确认「请<作者>在 GitLab MR 面板或钉钉卡片中确认分析结果。」;待审批「<审批人>可在 GitLab MR 面板或钉钉卡片中批准或驳回。」;已拦截提示推新提交或由作者、白名单成员、审批人在面板勾「重新检查」;推迟写等待条件与最晚时间或重新检查时间;观察写观察结束时刻;其余按状态给一句。审批人名单取配置 `approvers` 对应的成员名。值班台在单据处于重新分析中(会话运行在 `analyze` 阶段或面板结果行提示「正在…重新分析」且最近会话未失败)时以蓝色进行中样式展示,不再把进行中文案放进红色拦截框;确属已拦截且非重查中时直接展示 `block` 拦截原因。
- 静态资源:扩展名只允许 `.js` `.css` `.svg` `.woff2` `.txt`,每段路径只能是 `[A-Za-z0-9_-][A-Za-z0-9._-]*`;页面 `Cache-Control: no-store`,资源 `no-cache` 加内容哈希 ETag,`If-None-Match` 命中回 304;文件在进程内缓存(运行期间不变);目录缺省为编译产物上一级的 `ui/`,镜像需带上 `apps/release-agent/ui`。
- 前端:`data.js` 首次取到 `/api/state` 后才依次加载 `icons.js`、`view.js` 与 `app.js`;会话详情点开时才取;订阅 `/api/stream` 防抖 1.5 秒重取,另外每 30 秒重取;正在看的会话一并重取详情;输入框有焦点或对话框打开时推迟重绘。CSP:`default-src 'self'`、`connect-src 'self'`,不允许内联脚本。字体为 Noto Sans SC(GB2312 子集,字重 400–700)与 Noto Sans Mono 子集,OFL 许可随附,子集外的字回退到系统字体。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| `/assets` 下扩展名不在白名单、段以点开头、编码绕过 | 404 |
| 路径含 `..` | 规范化后不在 `/assets` 下,交回其它路由 |
| 资源未变化 | 304 |
| 构建 `/api/state` 失败 | 本次请求报错,不缓存失败结果 |
| 会话有、上线单没有(快照功能上线前的会话) | 前端补一个只有 MR 号、状态「未记录」的上线单 |
| 首次取数据失败 | 页面显示原因与「重试」链接 |

### 5. Scenarios and Examples

- Normal:审批人在合并前检查时 `release_block`;值班台「需要处理」第一条是它,进度停在「合并」,「追查原因」打开那次会话并选中 `release_block` 调用。
- Base/boundary:三个仓库都没有进行中的单时,值班台显示最近上线结果(来自 30 天快照与观察会话)。
- Incorrect use:页面脚本在数据到达前初始化——脚本里解构出的数组和当前时间都是空的,页面空白或报错。
- Correct handling:`data.js` 先取数据再加载页面脚本;刷新时数组原地替换,当前时间、筛选结果按需重算。
- Incorrect use:依据只按 MR 记在内存的全局变量里——分析线与上线线并行时会串到别的 MR。
- Correct handling:用 `AsyncLocalStorage` 随工具调用传递。

### 6. Tests Required

- `__tests__/status-page.test.ts`:值班台页面标题与 `no-store`、`/ui` 与 `/timeline` 旧地址 302 跳转到 `/`;资源类型、ETag 与 304、白名单外与穿越路径不下发;`/api/state` 合并概览与快照(概览为准)、会话摘要字段、不含令牌、5 秒缓存;会话详情 `turns`;`summarizeSession` 的 running / failed、结果状态、耗时、参数摘要打码截断;`turnTimes` 两种结束取法。
- `__tests__/orchestrator.test.ts`:`since` 随状态变化、`mergedAt`、快照内容(审批人、下一步说明、分析结果)与不重复写;`release_block` 记下 `{ sessionId, toolCallId }`,概览带出依据与下一步说明,重新检查回到待确认后清掉;分析带拦截项时依据记在 `release_report_analysis` 上。
- `__tests__/status-page.test.ts`(快照存储):同一 MR 覆盖写、保留期过滤与倒序、坏文件跳过、过期清理、目录不存在时为空。
- 前端:本地用样例数据起服务,经 Chrome 调试协议截图核对值班台、会话回放、会话历史、空闲页、手机尺寸,并触发一次刷新确认重绘不报错。上线后:打开根域名,下一张 MR 分析时页面自动出现新会话。

---
