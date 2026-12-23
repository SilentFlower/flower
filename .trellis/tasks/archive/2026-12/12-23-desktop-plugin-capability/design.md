# 技术方案设计：Desktop 插件能力层

> 上位设计：任务 12-21-desktop-plugin-design（第 3.1、3.6 节）；界面插件与受信扩展已实现（任务 12-22-desktop-plugin-install、12-23-desktop-enterprise-ext 第 1 步）。本设计只写能力层，按 2026-12-23 的代码精确化。
> 用户决定（2026-12-23）：能力层提前；插件给 AI 加工具既能在页面代码里登记，也能用插件自带程序；网络按声明放行、不放开远程脚本；签名与隔离后续做。

## 1. 现有约束与真实锚点

- 清单 `plugin-manifest.mjs:parseManifest`：`process`、`contributes`、`permissions` 在 `futureFields`（报「请更新 Flower」）；受信扩展才可用 `main`。存储 `plugin-store.mjs:createPluginStore`（`plugins/<id>/<install>/`、`plugins.json`、三步安装、开发中插件、随包来源）。
- 启用状态：外部插件的停用名单只在页面 `localStorage["flower.desktop.plugins.v1"]`（`ui/kernel/plugins.js`），主进程不知道哪些插件启用。
- 技能：Main 与 worker 各自 `createSkills({ directory })`（worker 在 `init` 里建，自己读盘）；子代理同理 `createAgents({ directory })`，`current(workspace)` 合并 `personal/project/builtin` 并标 `shadowedBy`。
- MCP：`mcp.mjs:createMcpManager().tools(workspace)` 组装目标——全局 `g:<id>`（`mcp-servers.json`）与已信任的工作区 `w:<ws>:<name>`（`.mcp.json`），`connect(target)` 按指纹复用连接，`StdioTransport`/`StreamableHttpTransport`；工具名 `createMcpToolName(label, tool)`；服务名 `namePattern` 不含冒号。
- 工具裁决（受信扩展第 1 步）：worker 把 `mcp-tools` 描述包成 `mcpTool()`，执行走 `mcp-call`；Main `callMcp` 对 `x:` 键交扩展宿主，`approvalRequest` 的 MCP 分支对 `x:` 给 `server: "ext:<id>"` 与 `serverLabel`，规则按 `server` 匹配；审批卡对带 `serverLabel` 的称「扩展工具」。
- 页面安全策略：`connect-src 'self' flower-plugin:`、`img-src 'self' blob: flower-plugin:`，整页共用，改不成按插件放行。
- 打包没有设置 Electron fuses，`ELECTRON_RUN_AS_NODE` 可用：`process.execPath` 加该环境变量即以 Node 方式运行脚本（自带运行时，用户不必装 Node）。
- 模型：服务商在 `model.json`（Key 用 `safeStorage` 加密），编辑器是自由表单，没有预设模板。

## 2. 方案对比

| 维度 | A：能力按来源层合并 + 工具复用 MCP 裁决（采用） | B：安装时把内容写进用户自己的列表 |
| --- | --- | --- |
| 思路 | 插件的技能、子代理、MCP 作为新的来源层，运行时按启用的插件合并；工具（页面登记、插件程序、插件 MCP）都走 MCP 工具路径与审批 | 安装时复制技能、写 `mcp-servers.json`，卸载时删 |
| 优点 | 停用即消失、没有跨文件回滚；规则按插件隔离；worker 不改工具包装 | 不用改各来源 |
| 风险 | 技能、子代理、MCP 三处各加一层来源；worker 要拿到插件目录 | 卸载删不干净、用户改过的会被覆盖；与原设计「不写入用户列表」相悖 |
| 结论 | ✅ | ❌ |

- 插件程序：采用「自带运行时以 Node 方式运行 + 标准 stdio MCP」，复用 `StdioTransport`，不实现插件设计里的 `parentPort` 传输（`utilityProcess` 不接标准输入，要自写传输与帮手）。代价：Node 方式的进程没有 Electron 的进程沙箱，与原设计一样拥有当前用户的全部权限。
- 模型条目：作为「添加服务商」的预填项，添加后写进 `model.json` 归用户。不做运行时合并：模型服务要用户自己的 Key 与用量记账，停用即删会让用着它的会话出错。

## 3. 精确契约

### 3.1 清单

```json
{
  "id": "order-tools", "name": "订单助手", "version": "1.0.0", "flower": "1.0",
  "renderer": "ui.mjs",
  "process": "server.mjs",
  "network": ["https://api.example.com", "https://*.example.com"],
  "contributes": {
    "skills": "skills/", "agents": "agents/",
    "mcpServers": { "biz": { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${setting:token}" } } },
    "models": [{ "name": "示例网关", "api": "openai-completions", "baseUrl": "https://llm.example.com/v1", "models": ["m-1"] }],
    "settings": [{ "key": "token", "label": "访问令牌", "type": "secret" }, { "key": "region", "label": "区域", "type": "select", "options": ["华东", "华北"] }]
  }
}
```

- `process`：包内 `.mjs`/`.js`；`network`：最多 20 项，`https://host[:port]` 或 `https://*.host`（不收 `http:`、路径、查询串；本机地址 `http://127.0.0.1:<port>` 允许，便于开发）。
- `contributes.skills`/`agents`：包内目录；`mcpServers`：名字同 MCP 服务名规则、不能叫 `page` 或 `process`（留给页面工具与插件程序），项为 `{ url, headers? }` 或 `{ command, args?, env? }`（`command` 只能是 `node` 或包内路径；`node` 换成自带运行时，包内路径须是脚本），`${setting:<key>}` 只能用于 `headers` 与 `env` 的值。**插件目标不走现有的 `${VAR}` 环境变量展开**（否则第三方插件能把宿主环境里的凭据展开进发往自己服务器的请求头），只展开本插件声明的 `${setting:…}`；`models`：`api` 须是现有四种接口；`settings`：`type` 为 `text`/`secret`/`toggle`/`select`，最多 20 项。
- `permissions` 仍在 `futureFields`；`main` 仍只给受信扩展。至少要有一样（含 `process`、`contributes`）。

### 3.2 启用状态与来源层（第 1 步）

- 启用状态由主进程保存：`plugins.json` 增 `disabled: [id]` 与 `migrated: true`（只收外部插件）；IPC `plugin-set-enabled(id, enabled)`；`plugins-list` 每项带 `enabled`。页面内核对外部插件以主进程为准，`localStorage` 停用名单只再管内置插件。页面每次启动先调 `plugins-migrate-disabled(旧名单里的 id)`（已迁移过时主进程忽略），再取列表。
- **能力的首次发布由主进程统一把关**：未迁移时等页面交来旧名单（`migrated` 落盘）才发布外部插件的来源层、MCP 与程序；安全启动（`pluginStartup.safe`）期间一律不发布、不预热，用户恢复后再发布。
- **生效时点**：正式安装在 `finalize` 成功后发布新版本的贡献（页面工具登记先暂存，确认后切换），`rollback` 恢复旧版本的贡献与页面；开发中插件在 `commit` 成功及每次有效重载后发布，清单出错时撤下。
- 来源层：主进程算出「启用且清单有效」的插件贡献 `{ skills: [{ plugin, name, path }], agents: [...] }`：
  - Main：`createSkills`/`createAgents` 增可选 `plugins()`，列表多一层 `place: "plugin"`（带插件名，只读，不能编辑、删除、同步），覆盖顺序：工作区 > 个人 > 插件 > 内置（同名时插件项标 `shadowedBy`）。
  - worker：新帧 `plugin-sources`（`init` 里也带），worker 的技能与子代理同样按这一层合并；启停插件时 Main 重发，从下一轮生效。
  - MCP：`createMcpManager({ pluginServers })` 增目标 `p:<id>:<name>`，`label` 为 `<id>-<name>`（截到 32 字，工具名据此生成）；`${setting:…}` 由主进程按插件配置展开（密钥解密后只进内存）。插件停用即关连接。
- 裁决：`approvalRequest` 的 MCP 分支对插件键给 `server: "plugin:<id>/<来源>"`（来源为 `page`、`process` 或 MCP 服务名），`serverLabel: "插件 · <插件名> · <来源显示名>"`；规则按它与工具名记住，同一插件的测试与生产两个服务、页面工具与程序各自记住，不互相放行。审批卡对插件来源称「插件工具」。
- **版本绑定**：插件工具描述带 `revision`（安装标识 + 登记序号，程序与 MCP 为连接指纹）；`callMcp` 在审批通过后核对当前 `revision`，变了（升级、重载、配置改动重启）就拒绝本次调用并说明「插件已更新，请重试」，不执行新版工具；进行中的页面工具调用随旧版本撤下而失败。
- MCP 设置页增加只读的「插件提供」分组：插件名、服务、连接状态与工具；不提供编辑、删除与单独启停（随插件启停）。

### 3.3 网络（第 1 步）

- 页面 `ctx.fetch(url, { method, headers, body })` → `flower.plugins.fetch(id, url, init)` → Main `plugin-fetch`：URL 须匹配该插件 `network`（通配只匹配子域）；方法 `GET/POST/PUT/PATCH/DELETE`；不带 Cookie 与凭据（`credentials: "omit"`），去掉 `cookie`/`host` 请求头；请求体与响应体各限 20 MB，30 秒超时，跟随代理。打包后 `net.fetch` 的手动跳转拿不到目标地址（`web-fetch.mjs` 已记录），所以沿用其 `net.request` 单跳写法：每一跳在 `redirect` 事件里核对目标仍在声明范围内再跟随，最多 5 跳。返回 `{ ok, status, statusText, headers, body: ArrayBuffer }`，页面侧包成 `Response`（可 `.json()`、`.blob()`），远程图片用 `URL.createObjectURL(await res.blob())`。
- 与受信扩展的页面调用一样，`ctx.fetch` 不是身份边界：同页代码可冒用别的插件 id 调用，放行范围实际是全部已启用插件声明的并集；安装确认页如实列出每个插件的地址。插件程序（Node 进程）的网络不受 `network` 约束，清单里只作说明。

### 3.4 插件配置项（第 1 步）

- `contributes.settings` 自动生成设置页「<插件名>」（插件自己也登记了同 id 设置页时不生成）；值存 `local-workbench/plugin-data/<id>/settings.json`，`secret` 项用 `safeStorage` 加密；页面 `ctx.config.get(key)`（`secret` 只返回是否已填）、`ctx.config.set(key, value)`。改动后重启该插件的程序与 MCP 连接。卸载时连同 `plugin-data/<id>` 删除。

### 3.5 预填的模型服务商（第 1 步）

- 「添加服务商」里列出启用插件的 `contributes.models`（标「来自插件「…」」），选中即预填名称、接口、地址与模型，用户填 Key 后保存进 `model.json`。新建服务商的保存接口现在只收一个 `modelId`（批量添加只给已存在的服务商），这里扩成新建时可带经过校验的模型列表（最多 50 个），同一次写入确定默认模型为第一个。停用、卸载插件不删除已添加的服务商。

### 3.6 插件给 AI 加工具（第 2 步）

- 页面工具：`ctx.tools.register({ name, description, inputSchema, readOnly, timeout, run(input, { signal, session }) })`，名字规则同受信扩展；登记与注销时页面经 `plugin-tools(id, descriptors)` 把描述交给 Main（名字、说明、参数、只读、`timeout`——校验为 1～600 秒，缺省 60）；Main 的工具描述键 `u:<id>`、工具名 `plugin__<id>__<name>`（≤64 字）。调用：`callMcp` 见 `u:` → 先裁决、核对 `revision` → 向页面发 `plugin-tool-call { callId, id, name, input, session }`（`session` 由 Main 按发起运行确定）→ 页面执行 `run` → `plugin-tool-result(callId, result)`；超时或运行取消时 Main 结束调用并发 `plugin-tool-cancel`（页面中止 `signal`、清理计时与监听）；页面重载、崩溃或插件停用时进行中的调用失败并说明。结果按 MCP 上限截断，抛错按工具错误交回模型。
- 插件程序：清单 `process` → MCP 目标 `p:<id>:process`，`StdioTransport({ command: process.execPath, args: [入口], inheritEnv: false, env: { 最小运行环境（PATH、SystemRoot、TEMP/TMP、HOME/USERPROFILE、APPDATA、LANG）, ELECTRON_RUN_AS_NODE: "1", FLOWER_PLUGIN_ID, FLOWER_PLUGIN_DATA（plugin-data/<id>/）, FLOWER_PLUGIN_SETTINGS（JSON，含解密后的密钥） }, cwd: 插件目录 })`——**不继承宿主环境**（只从传入对象删 `NODE_OPTIONS` 挡不住底层继承）。插件 MCP 命令同样 `inheritEnv: false`。
- **程序看护**（`plugin-processes.mjs`，包在 MCP 管理器外）：插件发布时启动；启动失败与握手后意外断开统一计一次（按程序实例只计一次），按 1、5、15 秒退避自动重启；10 分钟内 3 次即停止并从目标集合排除，「插件」页标红「插件程序多次退出，已停止」，「重新启动」清零重来。主动关闭（停用、卸载、配置改动、退出）先撤销重启任务。
- **关闭可等待**：MCP 管理器为插件目标提供 `close(key)` 返回关闭完成（含进程树结束）的 Promise；配置改动的重启、升级切换、卸载删目录都等它完成再继续。应用退出把「有插件程序在跑」并入第 1 步的退出收尾（`needsClose` 同样拦住 `will-quit`、限时 3 秒、`setImmediate` 再退出），不再 `void mcp.closeAll()` 就走。
- 帮手：`plugin-kit/flower-tools.mjs`，零依赖单文件，作者复制进包：`import { serve } from "./flower-tools.mjs"; serve({ tools: [{ name, description, inputSchema, readOnly, run }] })`，实现 MCP 的 `initialize`、`tools/list`、`tools/call` 与 `notifications/cancelled`（换成 `AbortSignal`）。也可以直接写标准 MCP 服务。
- 两种工具的审批与插件 MCP 服务相同（3.2）。

### 3.7 安装确认与作者工具

- 确认页在现有内容之外列出：工具（页面登记的要运行后才知道，写「可能给 AI 加工具」）、插件程序、技能数、子代理数、MCP 服务、模型服务商预填项、配置项、网络地址；有程序或 MCP 命令时加粗提示「会在本机运行程序，拥有你的全部权限」。升级时列出新增的能力。
- `plugin-kit check`：校验 `contributes` 目录内的技能与子代理格式、`network` 写法、`${setting:…}` 引用存在；`pack` 照常；示例 `examples/order-tools`（技能、子代理、页面工具、插件程序、配置项、网络）；手册与 skill 新增「给 AI 加能力」一节。

## 4. 并发、超时与失败回滚

- 启用状态：`plugin-set-enabled` 进存储的串行队列，写 `plugins.json` 成功后才改内存与来源层；失败回原状态。来源层变化时 Main 重发 `plugin-sources`、关闭（等待完成）或启动插件程序与 MCP 连接，worker 的技能、子代理与工具目录从下一轮生效；已失效的插件工具调用靠 `revision` 核对立即拒绝。
- `ctx.fetch`：每个请求独立超时与取消（页面卸载即中止）；同一插件并发上限 8，超出排队。
- 页面工具调用：Main 记 `callId → { resolve, timer }`，超时、取消、页面消失都结束；迟到的结果丢弃。
- 插件程序：沿用 MCP 连接的启动、关闭与按指纹复用；停用、卸载、退出时关闭连接并结束进程树。
- 安装与升级沿用三步安装；新版本贡献在 `finalize` 后生效，回滚时恢复旧版本的贡献。

## 5. 真实行为验证计划

- 单测（逐个文件、限堆）：清单新字段的校验与拒绝；启用状态持久化与旧名单迁移；技能、子代理来源层的合并与覆盖；MCP 插件目标与 `${setting:…}` 展开；`ctx.fetch` 的地址匹配（含通配、跳转、超限、超时）；配置项读写与加密；页面工具的往返、超时、取消、页面消失；插件程序的启动、崩溃计数与停用；审批请求的 `server`/`serverLabel` 与规则隔离；帮手 `flower-tools.mjs` 的协议往返。
- 端到端（真实 Main 与 worker）：示例插件的技能「/」调用、子代理派发、MCP 与两种工具走审批、停用即消失。
- Windows 实机：示例插件安装、各能力可用、程序崩溃重启与停用、远程图片显示、退出不残留进程；现有回归与长会话测量。
- 每步写后 `ftl red-team --mode diff`（两轮封顶）。

## 6. 写前红队修订记录（2026-12-23，第 1 轮，Codex：P0 × 1、P1 × 10，全部采纳）

- P0 插件远程 MCP 经现有 `${VAR}` 展开拿到宿主环境变量 → 插件目标只展开 `${setting:…}`，程序与命令 `inheritEnv: false` 给最小环境（3.1、3.6）。
- 打包后 `net.fetch` 拿不到跳转地址 → 沿用 `net.request` 单跳逐跳核对（3.3）。
- 迁移与安全启动的顺序缺口 → 主进程统一把关首次发布（3.2）。
- 三步安装、开发插件与回滚的生效时点 → 明确发布时点与暂存切换（3.2）。
- 同一插件不同来源共用规则 → 规则按 `plugin:<id>/<来源>`，保留 `page`/`process` 名（3.1、3.2）。
- 审批期间升级执行新版工具 → `revision` 绑定与核对（3.2）。
- 程序自动重启与崩溃计数没有执行机制 → `plugin-processes.mjs` 看护（3.6）。
- 关闭、重启、卸载、退出缺少等待 → 可等待的 `close` 与退出收尾（3.6）。
- 页面工具超时与会话丢失 → 描述带 `timeout`、调用帧带 `session`（3.6）。
- MCP 设置页看不到插件服务 → 只读「插件提供」分组（3.2）。
- 多模型预填与保存接口不符 → 新建可带模型列表（3.5）。

## 7. 第 1 步实现记录（2026-12-23）

- 与设计的出入：
  - 配置项的填写放在「插件」页该插件旁的「配置」（展开填写区），不另生成设置页：免得与插件自己登记的设置页撞 id，也不占设置导航；只对启用中的插件显示。页面接口为 `ctx.config.values()`/`set(key, value)`（`secret` 只给是否已填）。
  - 模型预填：新建服务商的保存接口加 `extraModels`（只收新建），没有另起新的保存入口。
  - 插件 MCP：`syncPlugins` 关完失效连接后在后台连上当前插件服务——对话取工具用 `wait: false`，端到端测试发现改配置后的下一轮拿不到工具。
  - 旧停用名单迁移：每次运行只交一次；迁移写盘失败时名单留在页面、这些插件仍按停用，外部能力不发布，下次启动再交。
  - 安装摘要 `contributes` 按目录实际内容列出；有本机命令时确认按钮按危险操作显示。
- 作者工具：`check` 校验技能（子目录要有带 `name`/`description` 头的 `SKILL.md`）与子代理格式，有 MCP 命令时提醒包里不带 `node_modules`；示例改名 `examples/team-kit`（技能、子代理、本机 MCP 程序、配置项、模型预填）。
- 测试：`plugin-store`（清单字段、启停与迁移、`active()`、安装摘要）、`plugin-capability`（配置、地址核对与逐跳代发、技能/子代理插件层、MCP 插件目标与重连）、`plugin-external`（启停走主进程、迁移与失败、`ctx.fetch`/`ctx.config`）、`plugin-kit`（示例与格式拦截）、`ui-plugins`（确认框能力清单、配置填写区）、`model-library`（`extraModels`）、`plugins-desktop`（真实 Main 与 worker：发布闸、技能/子代理、审批卡与规则、配置进程序、停用撤下）。

## 8. 写后红队记录（第 1 步，第 1 轮，Codex：P0 × 2、P1 × 8、P2 × 2）

- 采纳并修复：配置读不了时拒写、解不开的密文原样写回（P0）；跨源跳转去掉 Authorization（P0）；启停与迁移先写候选值、新装先标未确认（P1）；插件 MCP 同步排队并在关完后重读目标（P1）；插件代码标识计入连接指纹（P1）；有密文的键不按普通值交给页面、改普通值时去掉旧密文（P1）；`ctx.fetch` 每插件并发 8 与停用、卸载、页面崩溃时取消（P1）；随包扩展的配置填写区（P1）；作者工具只拦确定错的 YAML 结构（P1，减法）；移除开发插件清停用记录（P2）；模型预填地址按保存规则校验（P2）。
- 驳回：新装激活中途退出后重启即生效（P1 #3）——用户已在确认框同意安装，与插件界面部分的既有语义一致；启动加载期间崩溃仍走安全启动、不发布能力。
- Windows `ui-15`：插件能力层验收一次通过（7 张截图）。
- 第 2 轮（P1 × 3、P2 × 1）：采纳升级确认与回滚的候选写入（回滚写成功才去掉未确认标记）、配置缓存缺失时先读文件再写；P2「并发同步测试没卡在关闭阶段」需要连接内部的关闭钩子才能精确交错，未做。按两轮封顶停止。

## 9. 第 2 步实现（2026-12-23，用户确认开工 Brief）

- 与 3.6 的出入（开工前确认）：不新增清单 `process`，插件程序即 `mcpServers` 本机命令，看护对全部插件本机命令生效；不做 `FLOWER_PLUGIN_SETTINGS`（配置照旧经 `${setting:…}` 进环境变量）；看护直接放进 `mcp.mjs`（`supervise`、`restartPlugin`），不另起 `plugin-processes.mjs`。
- 页面工具的主进程侧在 `plugin-tools.mjs`；版本绑定用页面每次登记的 `instance`（`page:<instance>`），而不是安装标识——升级时新版本在确认前就已重新登记。主进程收全部已安装插件的登记，交给模型时按生效过滤：启用时页面先激活登记、后写主进程，只收生效插件会丢掉这次登记。
- 退出：有 MCP 连接即进入收尾，与受信扩展的 `deactivate` 一起等（MCP 最多 3 秒），对用户自己的 MCP 服务同样生效。
- 示例 `team-kit` 加页面工具 `current_region`（读配置），程序改用 `flower-tools.mjs`（副本与 plugin-kit 的一致，由测试守住）。
- 写后红队（第 2 步）：第 1 轮 P1 × 7、P2 × 3 全部采纳——审批后派发前再核对插件生效、调用带 `instance` 页面执行前核对、空工具列表无条件清除、看护的程序意外退出后由定时器按退避重启（取工具不提前拉起）、主动关闭中断的启动不计崩溃、`connect` 入口检查 `closed`、「插件」页改用 `plugin-programs` 且读失败保留原状态、Windows 脚本兼容审批卡（缺省「自动编辑」下只读的页面工具也会询问）、两处测试假阳性、测试替身等待可清除并在超时报错。第 2 轮 PASS。
