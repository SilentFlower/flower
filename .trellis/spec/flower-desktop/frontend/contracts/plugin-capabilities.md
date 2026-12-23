# 插件能力层：技能、子代理、MCP、AI 工具、模型预填、配置项与网络请求

## Scenario: 用户插件经清单 contributes/network 给 AI 加能力，随主进程记录的启停生效

### 1. Scope / Trigger

- 触发：改动 `plugin-tools.mjs`（页面工具的主进程侧）、`ui/kernel/external.js` 的 `tools` 登记、`mcp.mjs` 的插件程序看护（`supervise`、`restartPlugin`）、`main.mjs` 退出收尾里的 MCP 等待、`plugin-kit/flower-tools.mjs`，以及 `plugin-manifest.mjs` 的 `network`/`contributes`、`plugin-store.mjs` 的 `setEnabled`/`migrateDisabled`/`active`/安装摘要 `contributes`、`plugin-config.mjs`、`plugin-fetch.mjs`、`main.mjs` 的插件能力部分（`pluginsPublished`、`livePlugins`、`pluginSourceLists`、`pluginMcpTargets`、`refreshPlugins`、`approvalRequest`/`callMcp` 的 `p:` 分支、插件 IPC）、`mcp.mjs` 的插件目标、`skills.mjs`/`agents.mjs` 的 `plugin` 层、`worker.mjs`/`runtime-host.mjs` 的 `pluginSources`、内核 `ctx.fetch`/`ctx.config`、「插件」页的配置与安装摘要、MCP 页「插件提供」、「添加服务商」预填项、`plugin-kit/examples/team-kit`。
- 为什么要 code-spec：同一份启停状态要同时驱动页面代码、Main 与 worker 两份技能/子代理目录、MCP 连接与审批规则；任一层自己判断启停，就会出现停用后工具还在、审批规则串到同名 MCP 服务或升级中途换了能力。设计见任务 `12-23-desktop-plugin-capability` 的 `design.md`。

### 2. Signatures

```js
// 清单
network?: ["https://host", "https://*.host:8443", "http://127.0.0.1:8080"] // ≤20
contributes?: {
  skills?: "dir", agents?: "dir",                         // 同 .claude/skills、.claude/agents 格式
  mcpServers?: { name: { url, headers? } | { command: "node" | "包内脚本", args?, env? } }, // ≤10，不能叫 page/process
  models?: [{ name, api /* modelApiNames 的键 */, baseUrl, models: [1..50] }],          // ≤10
  settings?: [{ key, label, type: "text"|"secret"|"toggle"|"select", description?, options? }], // ≤20
}
// 主进程
plugins.setEnabled(id, enabled) / migrateDisabled(ids) / migrated() / active() → [{ id, name, path, manifest, stamp, bundled? }]
createPluginConfig({ directory, safeStorage, log }) → { start, values(id), view(id, settings), set(id, settings, key, value), remove(id), dataDirectory(id) }
pluginFetch(hop, declared, url, init, cancel) → { ok, status, statusText, url, headers, body: ArrayBuffer }; electronHop(net); nodeHop
createPluginRequests({ hop, declared(id) }) → { request(id, url, init), abort(keep: Set<id>) }   // 每插件并发 8
createMcpManager({ …, pluginServers }) → { …, pluginList(), syncPlugins(), restartPlugin(id), open(), revision(key) }
createPageTools({ send }) → { update(plugin, descriptors), tools(live), label(key), revision(key, name), call(key, name, input, { signal, session }), result(callId, value), drop(keep), reset() }
createSkills({ …, plugins }) / createAgents({ …, plugins }) // place "plugin"，key "<插件 id>/<目录或文件名>"
// IPC：plugin-set-enabled、plugins-migrate-disabled、plugin-config、plugin-config-set、plugin-fetch、plugin-tools、plugin-tool-result、plugin-restart；
// 推给页面：{ kind: "plugin-tool-call", callId, id, name, input, session }、{ kind: "plugin-tool-cancel", callId }；worker 帧 plugin-sources，init 带 pluginSources
// 页面
ctx.fetch(url, init) → Response; ctx.config.{ values(), set(key, value) }; ctx.tools.register({ name, description, inputSchema, readOnly, timeout, run })   // 仅外部插件
ctx.plugins.{ settings(id), config(id), setConfig(id, key, value), programs(), restart(id) }; flowerExternal.models()
serve({ name, version, tools })   // plugin-kit/flower-tools.mjs，零依赖，作者复制进插件包
```

### 3. Contracts

- 发布闸：外部插件的能力只在 `pluginsPublished()`（页面旧停用名单已迁移且不在安全启动）时生效；随安装包提供的不受限。`livePlugins()` 是 Main 里唯一的「生效插件」来源，技能/子代理目录、MCP 目标、配置与 `ctx.fetch` 的插件核对都从它取。
- `active()`：升级中（有 `previous`）的插件按旧版本算，`finalize` 后才换成新版本；新装未确认（`unconfirmed`，提交时先标记再放进已安装）的不算；开发中的 `commit` 即生效。启停、迁移、升级确认（`finalize`）与回滚先把候选值写进 `plugins.json`，写成功才改内存，写盘期间读到的仍是原状态；回滚写成功后才去掉未确认标记；移除开发中的插件与卸载一样清掉停用记录。`refreshPlugins()` 在启停、迁移、开发提交、确认、回滚、卸载、恢复安全启动与改配置后调用：发 `plugin-sources` 给 worker（下一轮生效）、`mcp.syncPlugins()`（排队执行）关掉指纹变了的 `p:` 连接并等关完、重读目标后在后台连上当前的插件服务（对话取工具用 `wait: false` 只给已连上的，不预先连上则启用或改配置后的下一轮没有工具）、递增 `mcpRevision`、`announce`。
- 来源分层：工作区 > 个人 > 插件 > 内置，同名时前者覆盖（`shadowedBy`）。插件技能只读：`update`/`setEnabled`/`remove` 抛错，可「复制到个人」；插件子代理可在 Flower 里改模型（与内置一样记在设置里），不能删除。Main 与 worker 各自按同一份 `pluginSources` 合并。
- MCP 目标：键 `p:<id>:<服务名>`、显示名 `<id>-<服务名>`（截 32）。`headers`/`env` 只展开本插件的 `${setting:键}`（解析时校验键存在，不认 `${VAR}`）；命令用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`、`inheritEnv: false`，环境只给最小系统变量与 `FLOWER_PLUGIN_ID`、`FLOWER_PLUGIN_DATA`；工作目录是 `plugin-data/<id>/` 而不是安装目录（Windows 上进程的当前目录删不掉，升级确认与卸载删安装目录时程序可能还没关完）。目标带 `stamp`（安装标识、开发重载标识或随包版本）并计入连接指纹：升级或改了脚本、命令与地址不变也重连。工具描述带 `revision`（连接指纹），`callMcp` 在审批后核对，变了报「插件已更新，请重试。」。
- 审批：`approvalRequest` 给 `server: "plugin:<id>/<服务名>"`（页面工具的来源是 `page`，MCP 服务不能叫 `page`/`process`；规则按它匹配，与同名 MCP 服务、`ext:<id>` 都不串用）、`serverLabel: "插件 · <名称> · <服务名或「页面」>"`；只读会话不提供，只读角色与计划模式只拿只读工具，与 MCP 同一路径。
- 页面工具：页面每次登记或撤下都把该插件的全部描述整份交来（同一轮合并一次），每次登记带新的 `instance`，`revision` 为 `page:<instance>`——插件升级或重载（重新登记）后审批前的调用报「插件已更新，请重试。」。主进程收全部已安装插件的登记（启用时页面先激活登记、再让主进程记下启用），交给模型时只给生效中的；`callMcp` 另核对插件仍生效。调用发 `plugin-tool-call` 给页面、等 `plugin-tool-result`（按 MCP 上限截断，只留文字）；超时（`timeout` 1～600 秒，缺省 60）、运行取消、该工具撤下或换了登记、插件停用（`refreshPlugins` → `drop`）、页面崩溃或窗口关闭（`reset`）都结束调用，并发 `plugin-tool-cancel` 让页面中止 `signal`，迟到的结果丢弃。页面工具不是身份边界（同页代码能冒用插件 id 登记），与 `ctx.fetch` 一样。
- 插件程序（插件 MCP 的本机命令）看护：启动失败（不含需要登录）或连上后意外退出计一次，10 分钟内不到 3 次按 1、5、15 秒在后台重启，到 3 次状态为 `stopped`（错误「插件程序多次退出，已停止」），取工具时不再拉起，「插件」页标红并给「重新启动」（`restartPlugin` 清零后重连）；换了指纹（改配置、升级）或撤下目标时重新计数。远程服务与用户自己的 MCP 服务不看护。
- 退出：有 MCP 连接（`mcp.open()`）时 `will-quit` 与受信扩展收尾一起拦住，等 `mcp.closeAll()` 最多 3 秒再 `setImmediate(app.quit)`——不等就退出时 Windows 上的子进程会留在后台（stdio 关闭要经 taskkill）。
- 配置：`plugin-data/<id>/settings.json`，`values` 存明文项，`secrets` 存 `safeStorage` 密文（base64）；启动时解密进内存供 MCP 同步展开；写盘成功才更新内存，写操作串行，每次整份重写：启动时没读到（目录列不出来）或文件读不了（不是没有）时先再读一次，仍读不了就拒绝写入，解不开的密文按没填显示但原样写回。`view` 对 `secret` 只给是否已填；有密文的键即使当前清单声明为普通类型也不给原文，改成普通值时去掉旧密文。系统不支持加密时 `secret` 拒存。卸载先撤下能力再删 `plugin-data/<id>/`（删不掉只记日志）。随安装包提供的扩展同样可在「插件」页填配置。
- `ctx.fetch`：主进程逐跳请求（打包后 `net.request`，`redirect: "manual"`、不带 Cookie 与凭据、跟随代理），每一跳都要在 `network` 内，最多 5 跳；301/302/303 改 GET 去请求体；跨源跳转去掉 `authorization`；请求体与响应体各 20 MB、30 秒；去掉 `cookie`、`host`、`proxy-*`、`sec-*` 等头。每个插件同时最多 8 个请求、多出的排队，插件停用或卸载（`refreshPlugins`）、页面崩溃或窗口关闭时中止进行中与排队中的请求；页面侧把 `Headers` 与 `Blob` 换成可跨进程传的值。插件 id 由页面传入，不是身份边界（同页代码可冒用），放行范围实际是全部生效插件声明的并集。
- 模型预填的 `baseUrl` 按保存服务商的规则校验（HTTPS 或本机回环 HTTP，不带凭据、查询与片段），装的时候就拒绝。只出现在「添加服务商」：页面从生效插件的清单取，点选填好名称、接口、地址与第一个模型并列出其余模型，保存时其余模型经 `updateService` 的 `extraModels` 一并写入（只收新建服务，编辑已有服务时忽略）；保存后归用户，与插件再无关联。
- 安装摘要 `contributes` 按目录实际内容列技能与子代理名、MCP（远程给 origin，命令给完整命令行）、模型、配置项与网络地址；有本机命令时确认按钮按危险操作显示。

### 4. Validation & Error Matrix

| 情况 | 结果 |
| --- | --- |
| `contributes` 有未知字段、目录不在包里、服务名不合法或保留、`url` 非 https、`command` 不是 `node` 或包内脚本、`${setting:…}` 引用未声明的键、模型 `api` 不认识、配置项键或类型不合法、超出数量 | 拒装并说明原因 |
| `network` 不是 https 主机（或本机 http 端口）、带路径或凭据、超过 20 个 | 拒装 |
| `ctx.fetch` 访问未声明地址或跳转出范围 | 抛「插件没有声明可以访问 <origin>」 |
| 插件未启用或未发布时调 `config`/`setConfig`/`fetch` | 抛「插件没有启用」 |
| 迁移旧停用名单写盘失败 | 页面照常加载，名单里的插件仍按停用，外部能力不发布，下次启动再迁移 |
| 页面切换启停时主进程写盘失败 | 不切换，开关回原状 |
| 审批后插件配置或版本变了 | 工具调用报「插件已更新，请重试。」 |

### 5. Tests

- `testing/plugin-store.test.mjs`：`network`/`contributes` 校验、启停与迁移、`active()` 的升级与未确认、安装摘要。
- `testing/plugin-capability.test.mjs`：配置读写与加密、`networkAllows`/`pluginFetch` 逐跳与上限、技能/子代理插件层与只读、MCP 插件目标的展开与指纹。
- `testing/plugin-external.test.mjs`：启停走主进程、旧名单迁移、迁移失败仍停用、`ctx.fetch`/`ctx.config`。
- `testing/plugin-kit.test.mjs`：`team-kit` 示例检查通过、技能/子代理格式错误被拦。
