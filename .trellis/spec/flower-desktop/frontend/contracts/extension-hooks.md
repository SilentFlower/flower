# 受信扩展的事件与裁决：审计事件、工具调用、模型请求与文件写入的企业裁决

## Scenario: 受信扩展经 api.on 订阅工作台事件、经 api.intercept 在工具调用、模型请求与文件写入前把关、经 api.spool 留存文件内容

### 1. Scope / Trigger

- 触发：改动 `extension-hooks.mjs`，`extension-host.mjs` 的 `api.on`/`api.intercept`，`enterprise-policy.mjs` 的 `hooks`，`main.mjs` 的 `authorizeVerdict`、`reconsiderApprovals`、`decide-approval`、`emitRunEvent`、`modelHooks`、`auditFlags`、各 `hooks.emit` 处，`gateway.mjs` 的 `openModelStream({ admit, done })`，`runtime-host.mjs`/`worker.mjs` 的 `audit` 帧与 `audit-event`、审批答复的 `reason`，`file-tools.mjs` 的 `onRead`/`audit`，`workspace.mjs` 的 `writeOutputs` 与 `workspace-files.mjs` 的 `saveEditable` 的 `audit`，`audit-spool.mjs`，`main.mjs` 的 `admitWrite`/`writeTickets`/`recordAudit`，`shell-runner.mjs` 的 `onFinish`，`renderer.js` 审批卡的 `forced`，`testing/desktop-harness.mjs` 的子进程序列化，`plugin-kit/examples/audit-demo`。
- 为什么要 code-spec：事件与裁决散在主进程、worker、网关与审批卡多处；任一处绕开 `authorizeVerdict` 或在重试里重复问，企业裁决就会被权限规则、会话允许或 AI 审核放行，或被问多次、理由到不了模型；写入的快照要在写成之后才入队、在没写时退回，跨 worker 与 Main 两边结算，漏一处就会漏记已写的文件或一直占着容量。上位设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.3a；扩展本身见 [受信扩展](./trusted-extensions.md)，策略见 [企业安装包](./enterprise-package.md)。

### 2. Signatures

- 登记处：`createHooks({ log, policy, limit, actor })` → `{ on(id, event, fn), intercept(id, point, fn), has(point), wants(event), watch(fn), stamp(payload), emit(event, payload), decide(point, ctx, signal) }`；`hookEvents`、`hookPoints = ["tool.call", "model.request", "file.write"]`、`snapshotEvents = ["file.written", "file.read", "attachment.added"]`；`snapshot(id, events, spool)`、`spools(event)` 登记与列出快照队列。`decide` → `{ decision: "allow" | "deny" | "ask", reason?, by? }`。
- 扩展：`api.on(event, fn)`（`identity` 走登录关卡，其余进登记处）、`api.intercept(point, fn)`、`api.spool.subscribe(events)`（每个扩展一次，建 `extensions/<id>/spool/`）/`next({ signal })`/`ack(seq)`，都经 `own(scope, …)`，激活失败或关闭时撤下（队列关闭）。
- 策略：`hooks: { "tool.call"?, "model.request"?, "file.write"?: "open" | "closed" }`，缺省 `open`；`audit: { bytes = 512 MB（≥16 MB）, full = "gap" | "block" }`。
- 网关：`openModelStream({ …, admit({ model, characters, signal }) → 拒绝说明 | undefined, done({ model, ok, error? }) })`；主进程 `modelHooks(kind, session)` 生成两者，`kind` 为 `chat|summary|review|division|memory|search|test|title`。
- worker：init 与 `{ type: "audit", reads, readBytes, writes, writeBytes }` 帧；读取发单向帧 `{ kind: "audit-event", event: "file.read", session, path, source, content? }`；写入前宿主调用 `audit-write { session, path, operation, size, content? }` → `{ decision, ticket?, reason? }`（票据即调用编号），写成发 `audit-commit { ticket }`、没写发 `audit-release`；`content` 是复制出的 `Uint8Array`（Buffer 可能共用内存池），超过 50 MB 不带。审批答复 `{ decision, reason? }`，拒绝带理由时工具以该理由报错。

### 3. Contracts

- **授权顺序**：`permissionDecision` 的硬拒绝与只读（`deny`/`read`）在先，企业裁决只能收紧；再问 `tool.call`：`deny` 直接拒绝并以「企业策略拒绝：理由」交回模型（经 `authorizeVerdict` 的 `reason`，`callMcp`、网站、浏览器、命令各自抛出；浏览器下载记在下载的 `denial` 上，写进给模型的下载说明），`ask` 记为 `forced`；裁决返回后按当前权限重判一次（裁决最长 2 秒，期间可能切到只读或加了拒绝规则），收紧的照办、之后以重判结果为准；AI 审核放行后同样重判。`forced` 时不论权限档、会话允许或规则都出卡，不交 AI 审核，卡片无「记住」（工作区外的警示另由 `outside` 标出）。
- **强制确认的卡片**：`decide-approval` 只接受 `once` 与拒绝，`always`/会话允许抛「只能本次允许或拒绝」；允许前重跑 `permissionDecision`，期间变成 `deny`/`read` 就按它收场。`reconsiderApprovals`（换权限档、加规则）对 `forced` 只收 `deny`/`read`，不自动放行。
- **每次最终裁决**发 `approval.decided { session, decision, by, reason?, request }`，`request` 去掉 `paths` 与 `preview`；`by` 为 `permission|hook|review|user|voice|cancel`（`voice` 见 [会话接口](./extension-sessions.md)）。
- **模型裁决**：`admit` 在尝试循环之前调用一次，自动重试与搜索降级不再问；拒绝时发 `failedMessage(model, "企业策略拒绝了这次模型调用：…")` 并结束，不发请求；`policyDeniedText` 在 `model-failure.mjs` 的失败前缀里，worker 原样交给对话。`ask` 按拒绝（没有人可问）。`done` 在 `finally` 里只调一次，`outcome` 取最后的 `done`/`error` 事件。没人登记、没人订阅时两者都不给。
- **事件**：`emit` 在没人订阅时什么都不做；有人订阅时 `structuredClone` 后深冻结，在 `setImmediate` 里逐个调用，出错记 `hook-listener-failed`，不阻塞宿主。载荷不含登录令牌与模型服务密钥；命令、网址与 MCP 参数按原文（与 `tool.call` 的 `ctx` 一致，同一扩展本就拿得到，脱敏由扩展按企业要求做，宿主不做会损坏审计证据的通用脱敏）。运行事件在 `onEvent` 里、`queue.receive` 之前转发，不带工具输出；`command.finished` 由 shell-runner 的 `finish()` 发（后台命令真正退出时）；`file.read` 只在有订阅时由 `hooks.watch` 经 `audit` 帧打开 worker 上报（文件工具读工作区内文件、`file:` 附件），右栏预览与编辑读取由主进程直接发。
- **员工归属**（策略有 `login` 时才给 `actor`，开源版与不要求登录的企业版不带 `user`）：`user: { id, name }` 在**操作被接受时**盖上，不在派发或结算时取——`admitWrite` 入口（裁决 `ctx`、写成后的事件与快照共用）、`recordAudit`、`modelHooks` 打开模型流时、`authorizeVerdict` 发起审批时、后台命令启动时（`shell-runner` 的 `job.user`）、一轮请求排队或开始时（`runUsers`，这一轮的运行事件都记在它名下）。为什么：写入结算、后台命令退出、取消后的终态都可能在换人登录之后才到，按派发时的员工记会记到新员工名下。关卡已锁、运行收尾时 `actor` 取最近一次登录的员工；换人时见 [企业安装包](./enterprise-package.md) 的「换人登录」。
- **写入裁决与快照**：`file.write` 只认放行，`ask` 按拒绝；写入的预留、提交与快照队列见 [审计快照队列](./audit-spool.md)。
- **裁决的时限与失败**：按登记顺序依次问，每个 2 秒（`within`），超时、抛错按 `policy[point]`：`closed` 拒绝「企业策略检查未完成」，否则放行，都记 `hook-failed`（带 `outcome`）；返回认不出的值放行并记 `hook-invalid`；调用方的 `signal` 已中止返回 `deny`「已取消」；理由截到 200 字，空的写「未说明理由」。

### 4. Validation & Error Matrix

| 情况 | 结果 |
| --- | --- |
| 登记未知事件或裁决点、监听或裁决不是函数 | 抛错（在 `activate` 里即激活失败，已登记的撤下） |
| 策略 `hooks` 不是对象、含未知裁决点、值不是 `open`/`closed` | 打包失败；启动时错误框后退出 |
| 裁决超时或抛错 | 按策略放行或拒绝，记日志 |
| 卡片等待期间运行结束或取消 | 卡片作废，`approval.decided` 的 `by: "cancel"` |
| 模型裁决拒绝 | 本轮 `terminal` 为 `failed`，失败说明带企业理由 |
| 写入被企业拒绝或 `block` 下快照留不下 | 文件不动；模型收到「企业策略拒绝：…」或「审计快照没能保存…」，右栏保存提示同样的话 |
| 裁决等待期间运行被取消 | 不写，预留退回 |
| 策略 `audit` 不合格（`bytes` 小于 16 MB、`full` 不是 `gap`/`block`、未知字段） | 打包失败；启动时错误框后退出 |

### 5. Tests

- `testing/extension-hooks.test.mjs`：裁决顺序与短路、询问、认不出的返回、超时与出错按策略、信号中止、事件派发时机与冻结、监听出错、`watch`、`stamp` 先盖的不被派发时的员工覆盖。
- `testing/extension-host.test.mjs`：经宿主登记、未知裁决点、激活失败撤下、关闭注销；`api.spool` 订阅、取与确认、重复订阅与认不出的事件、关闭后取不到。
- `testing/enterprise-policy.test.mjs`：`hooks`、`audit` 规范化与拒绝。
- `testing/gateway-retry.test.mjs`：`admit` 在两次重试下只调一次、拒绝不发请求、`done` 一次。
- `testing/audit-hooks-desktop.test.mjs`：真实 Main 与 worker 加载 audit-demo——强制确认卡（无记住、拒 `always`、完全访问不放行）、拒绝理由回到模型、读取与预览的 `file.read`、模型拒绝按失败结束、粘贴附件，以及每种事件都送到。
