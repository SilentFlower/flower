# 技术方案设计：Desktop 企业扩展底座

> 上位设计：任务 12-21-desktop-plugin-design 的 `design.md`（下称「插件设计」）第 3.0～3.5、5、6 节。本设计按 2026-12-23 的代码修订其中第 2～4 阶段，只写与插件设计不同或需要精确化的部分。
> 用户拍板（2026-12-23）：受信扩展员工不能停用或卸载；企业更新地址本次就支持。

## 1. 现有约束与真实锚点

- 插件已实现（任务 12-22-desktop-plugin-install、12-22-desktop-plugin-ui-open）：清单 `plugin-manifest.mjs:parseManifest`（字段 `id/name/version/description/publisher/flower/renderer/styles/themes`，`main/process/contributes/permissions` 在 `futureFields` 里报「请更新 Flower」，接口版本 `pluginApiVersion = "1.0"`）；存储 `plugin-store.mjs:createPluginStore`（`plugins/<id>/<install>/`、`plugins.json`、`list/resolve/prepare/commit/finalize/rollback/uninstall`）；协议 `flower-plugin://<id>/<stamp>/<path>`（`main.mjs` 在 `ready` 前 `registerSchemesAsPrivileged`，`ready` 后 `protocol.handle` → `servePluginFile`）；页面内核 `ui/kernel/plugins.js:window.flowerPlugins`（入口导出 `activate(ctx)`，`ctx` 有 `state/host/actions/components/storage/on/theme/icons/plugins` 与各注册表；启停名单在页面 `localStorage` 的 `flower.desktop.plugins.v1`）；外部插件加载 `ui/kernel/external.js`（安全启动时不加载外部插件）；preload `window.flower.plugins.*`。可替换视图 `ui/kernel/views.js`：`home/empty/session-row/message-header`。
- 启动：`main.mjs:launchWorkbench` 先定资料目录（`Flower Desktop Open`，QA 频道另名）与 `windowsAppId = "Flower.Desktop.Open"`，再单实例锁；`app.once("ready")`：代理 → `plugins.start()` → 协议 → 建窗 → `loadFile`；首个 `dom-ready` 时 `initialization ??= loadLocal()`；`loadLocal` 末尾 `initialized = true`、预热 MCP、加载自动化并起 10 秒定时器。IPC 经 `handle()`：除 `immediateHandlers` 外都先等 `initialization`。
- 新运行：全部经 `runtime.call("submit", …)`，共 5 处——`submitRequest`（含排队 `createSessionQueue({ submit })` 与目标 `createGoalDriver({ submit })`）、`submitFirst`、`submitSideChat`、群聊 `createGroupChat({ submit })`、伙伴委派 `delegateCall`；自动化、会话摘要与伙伴笔记整理各自经 `available()`（都含 `initialized`）判断能否开始。
- 工具与审批：worker 经 `hostCall("mcp-tools")` 取 MCP 描述、`mcpTool()` 包装、`hostCall("mcp-call")` 执行；Main `mcpTools(frame)`（只读会话返回空）、`callMcp(frame)` → `authorizeTool({ ...frame, category: "mcp" })` → `mcp.call`；`approvalRequest(frame)` 的 MCP 分支要求键为 `g:` 或 `w:<工作区>:` 且 `mcp.label(key)` 存在，请求里 `server` 是服务名，规则按 `server` 与 `tool` 匹配（`permission-rules.mjs`）。`authorizeTool` 是写入、工作区外读取、命令、MCP、网站访问的统一裁决处（规则 → 会话允许 → 自动编辑下命令与 MCP 交 AI 审核 → 出卡）。
- 模型：对话经 worker `model` 帧 → Main `prepare()` 里的 `gateway()` → `openModelStream`；另有 6 处 Main 直接 `openModelStream`：`reviewTool`（AI 审核）、`judgeDivision`（分工核对）、`openMemoryStream`（记忆）、`modelSearch`（代搜）、`test-native-search`（服务商检测）、`unfinishedRequest`（中断续写判断）。
- 系统提示：个人全局指令 `workbench.instructions` 经 runtime-host 的 `instructions` 与 `instructions` 帧进 worker（`personalInstructions`，上限 4000 字）。
- 打包与更新：`scripts/package-windows.mjs` 出版本载荷（`Flower Desktop.exe`、`resources/app.asar`、`resources/flower.ico`、`flower-desktop-build.json` 标记 `{ product, platform, version, channel }`，频道配置写进 asar 内 `workbench/update-channel.json`）；`scripts/release-windows.mjs` 校验标记（`product === "Flower Desktop"`、频道 `stable|qa`）后编译便携启动器、打 zip 与安装器（`installer/windows.iss` 写死 `AppId`、`AppName`、`DefaultDirName`、快捷方式与 `AppUserModelID`）、写更新清单；`desktop-update.mjs`：`desktopUpdateChannel`（stable 为 GitHub Release，qa 只认 `http://127.0.0.1`）、`candidateOf` 校验清单 `product/platform/channel/version/download/sha256/size`、`releaseFetch` 只接受 GitHub 附件跳转。可执行文件名、便携安装标记（`.flower-desktop-managed`）与启动器常量写死在 `PortableLauncher.cs`、`portable-update-install.mjs`、`windows-release-contract.mjs`。品牌 `brand.mjs` 与 `ui/kernel/brand.js` 写死 `Flower Desktop`。

## 2. 方案对比

| 维度 | A：受信扩展复用插件存储、协议与页面内核（采用） | B：受信扩展另起一套加载器与协议 |
| --- | --- | --- |
| 思路 | 安装包里的扩展作为插件存储的只读「随包」来源，页面部分走同一 `flower-plugin://` 与 `external.js`；主进程部分新增 `extension-host.mjs` 只管 `main` 入口与 `api.*` | 新协议 `flower-ext`、新页面加载器 |
| 优点 | 少一套协议与 CSP；界面扩展点天然两档共用；安全启动、出错标红、作者工具都复用 | 隔离清晰 |
| 风险 | 存储要区分来源，随包的不可卸载 | 两套加载逻辑长期分叉，作者要学两套 |
| 结论 | ✅ 采用 | ❌ 插件设计里的 `flower-ext` 改为复用现有协议 |

- 企业包身份：只改用户看得到的身份（产品名、`AppId`、安装目录、快捷方式、`AppUserModelId`、资料目录、窗口标题与托盘、图标、可执行文件版本信息里的产品名）；**可执行文件名、便携安装标记与启动器常量不变**（它们是程序间认的名字，`brand.mjs` 注释已如此约定）。启动器与更新安装只多认一个频道 `enterprise`（`PortableLauncher.cs:ReadMarker`、`portable-update-install.mjs:validChannel`），企业版本切换时另核对前后载荷标记的 `enterprise.appId` 一致。开源版与企业版靠不同安装目录、`AppId` 与资料目录并存（Electron 单实例锁按资料目录区分）。
- 关卡：不另开页面。启动时页面照常加载，但关卡未通过前 Main 不开始 `initialization`；页面只激活随包扩展的页面部分与关卡遮罩。退出登录与刷新失败时工作台保留在后面，只盖上关卡遮罩、隐藏原生浏览器视图、拦下新运行。

## 3. 精确契约

### 3.1 第 1 步：受信扩展

**来源与清单**
- 打包应用读 `process.resourcesPath/extensions/<id>/`（只收目录，名字须等于清单 `id`）；未打包时读环境变量 `FLOWER_EXTENSIONS_DIR`（开发与测试用，打包后忽略）。
- `parseManifest(text, { has, builtins, trusted })`：`trusted` 为真时接受 `main`（包内 `.mjs`），`main` 也算「至少要有一样」；为假时 `main` 报「只有随安装包提供的扩展可以用 main」。`process/contributes/permissions` 仍在 `futureFields`。
- id 冲突：随包扩展的 id 加入用户插件存储的保留名单（与内置插件一样，用户装同名插件被拒）；随包扩展之间重名、与内置重名都不加载并说明原因。

**存储与协议**
- `createPluginStore({ …, bundled })`：`bundled` 为随包扩展列表 `{ id, path, manifest | error }`；`list()` 里随包项带 `source: "bundled"`、`stamp` 为应用版本号；`resolve(id, stamp)` 对随包项返回其目录；`uninstall`、安装同 id 对随包项拒绝。
- 页面：`external.js` 先定义随包项再定义用户插件；**安全启动不跳过随包项**（安全启动只针对用户插件）。内核 `kernel.external({ …, locked: true })`：`setEnabled(id, false)` 对锁定项拒绝，`localStorage` 停用名单里的随包 id 忽略；「插件」页显示「随安装包提供」，没有停用与卸载按钮。

**主进程接口（`extension-host.mjs:createExtensionHost`）**
- 在 `ready` 里 `plugins.start()` 之后依次 `import(pathToFileURL(main))` 并调用 `activate(api)`，每个 10 秒；整体是一个 `ready` Promise，不阻塞建窗。超时或抛错：撤销该扩展已登记的全部内容（作用域清理），记日志 `extension-failed`，「插件」页标红原因；迟到的 `activate` 结果忽略。退出时逆序调用 `deactivate()`（各 2 秒）。
- `api.id`、`api.apiVersion`。
- `api.log(fields)` → 运行日志 `category: "extension"`、带 `id`。
- `api.ipc.handle(name, fn, { gate } = {})`：`name` 为 `[a-z][a-z0-9.-]{0,63}`，同名重复登记抛错；页面经 `ctx.invoke(name, ...args)` → `flower.extensions.invoke(id, name, args)` → Main `extension-invoke`（立即处理器，自己判断：先等 `ready`；非 `gate` 的要求关卡为 `open` 且 `initialization` 完成——不能只看首次初始化的 Promise，退出登录后它仍是已完成）；参数与返回值走 Electron 结构化克隆，抛错把 `message` 交回页面。只有随包扩展的 `ctx` 有 `invoke`，但**它不是身份边界**：同一页面里的用户插件代码也能直接调 `window.flower.extensions.invoke`，Main 分不出调用者。扩展的页面调用按「页面公开接口」设计，敏感操作在 Main 侧自行核对当前身份与参数；需要强隔离时由策略关掉用户插件页面代码（企业版缺省即关，见 3.2）。
- `api.storage`：`path`（`local-workbench/extensions/<id>/`，按需创建）、`get(key)`、`set(key, value)`、`delete(key)`（`storage.json`，`writeJson` 原子写，单文件 1 MB 上限）。
- `api.secrets`：`get/set/delete`，值为字符串，经 `safeStorage` 加密存 `secrets.json`；系统不支持加密时抛「本机无法加密保存」。
- `api.fetch(url, init)`：Main 现有 `networkFetch`（打包后经 Electron 网络栈、跟随代理）。
- `api.tools.register({ name, description, inputSchema, readOnly, run })`：`name` 为 `[a-z][a-z0-9_]{0,47}`；Main 维护扩展工具表，描述随 `mcpTools(frame)` 一起交给 worker：`key: "x:<id>"`、`toolName: "ext__<id>__<name>"`、`server: <扩展名称>`、`tool: name`、`readOnly`；worker 照现有 `mcpTool()` 包装，不改。`callMcp` 见 `x:` 键改走扩展工具表；`approvalRequest` 的 MCP 分支接受 `x:<已加载扩展 id>`，请求里 `server` 为 `ext:<id>`（规则按它匹配，与同名 MCP 服务不串用），另带 `serverLabel: "扩展 · <名称>"` 供审批卡与工具步骤显示。`run(input, { signal, session, workspace })` 返回字符串或 `{ content: [{ type: "text", text }], isError? }`，结果按 MCP 结果的同一上限截断。只读会话、只读角色与计划模式沿用现有过滤。
- `api.prompts.add(text)`：每个扩展合计 4000 字；Main 汇总后随 `instructions` 一起交 worker（新字段 `extensionInstructions`，放在个人全局指令之前），增删时发 `instructions` 帧，从下一轮生效。
- 返回值：`tools.register`、`prompts.add`、`ipc.handle` 返回 `dispose()`；`activate` 失败时宿主统一撤销。

**示例与文档**：`plugin-kit/examples/trusted-demo/`（`main.mjs` 登记只读工具 `lookup_order` 返回固定的示例数据、`status` 页面调用与一段系统提示；`ui.mjs` 加设置页读状态、保存一个示例密钥）；作者手册新增「受信扩展」一节，`flower-plugin-dev` skill 同步；`plugin-kit check` 对 `main` 给出「只在随安装包时生效」提示。

### 3.2 第 2 步：企业打包、策略、登录关卡与企业更新

**`resources/enterprise.json`**（打包时校验，启动时再校验；无此文件即开源版行为）

```json
{
  "product": { "name": "示例智能办公", "appId": "example.office", "userDataName": "Example Office", "icon": "product.ico" },
  "extensions": [{ "id": "login-demo", "required": true }, { "id": "trusted-demo" }],
  "login": { "extension": "login-demo" },
  "update": { "manifestUrl": "https://updates.example.com/office/flower-desktop-update.json" },
  "plugins": { "allowInstall": true, "allowPageCode": false },
  "builtins": { "disabled": ["update"] }
}
```

- `product.name` 1～40 字、不含 `\/:*?"<>|`；`appId` 为 `[a-z0-9]+(\.[a-z0-9-]+)+`，不得为 `Flower.Desktop.Open` 一类开源标识；`userDataName` 同 `name` 规则；`icon` 是企业目录里的 `.ico`（打包时复制为 `resources/flower.ico` 并写进可执行文件图标）。
- `extensions`：顺序即加载顺序；必须与 `resources/extensions/` 下的目录一一对应（多、少都打包失败）；`required` 缺省 `false`。
- `login.extension`：必须是 `required` 的扩展。
- `update.manifestUrl`：`https:`，无账号、查询串与片段，文件名为 `flower-desktop-update.json`；缺省则无更新。
- `plugins.allowInstall`（缺省 `true`）：为假时「插件」页没有安装与开发模式，已装的用户插件不加载；`allowPageCode`（**企业版缺省 `false`**，同插件设计 3.4）：为假时用户插件的 `renderer` 不加载，皮肤与样式表照常——这样页面里只有随包扩展与内置代码，扩展的页面调用才不会被第三方代码冒用。
- `builtins.disabled`：强制停用的内置插件 id（须存在、不能是基础插件），页面按锁定的停用处理。
- 启动时文件存在但校验不过：弹系统错误框「<路径> 无效：<原因>」并退出（企业包不能在没有策略的情况下以开源版身份运行）。

**启动顺序**：`launchWorkbench` 最开始读策略 → 资料目录 `appData/<userDataName>`、`AppUserModelId = <appId>`、品牌产品名（Main 的 `brand` 改为启动时确定，页面经 preload 同步取 `flower.brand`，`ui/kernel/brand.js` 用它覆盖缺省值）→ 单实例锁 → `ready` → 加载随包扩展（3.1）→ 建窗。必装扩展的主进程或页面部分失败（页面部分 5 秒）：页面显示阻断页「企业组件 <名称> 未能加载」与原因，按钮「重试」（重新加载窗口，主进程部分重新激活失败的必装扩展）、「导出诊断」（`export-diagnostics` 在阻断与关卡状态下也可用，它现在依赖初始化，改为不读工作台数据的部分照常导出）、「退出」；不开始 `initialization`，MCP 与自动化不启动。
- **初始化条件**（三者同时满足才 `initialization ??= loadLocal()`）：主进程必装扩展全部激活成功；当前页面加载（以 `dom-ready` 时生成的加载序号区分，重载后旧结果作废）上报的必装页面部分全部激活成功（页面经立即处理器 `extensions-ready(loadId, results)` 上报）；关卡为 `open`。开源版没有必装项与登录时条件立即满足，行为与现在一致。

**登录关卡**
- `api.login` 只在策略 `login.extension` 指定的扩展上存在（其余扩展没有这个属性）。登录扩展在 `activate` 里调 `api.login.provide({ signIn({ silent, signal }), refresh(identity, signal), signOut(identity) })`；`signIn` 返回身份或 `undefined`（静默登录拿不到时）。交互登录由扩展页面经 `gate: true` 的页面调用驱动，完成后扩展调 `api.login.complete(identity)`。身份 `{ user: { id, name, avatar? }, token?, expiresAt? }`，`user.id`、`user.name` 必填；宿主只在内存持有，持久凭证由扩展经 `api.secrets` 自存。
- 关卡状态 `{ state: "checking" | "locked" | "open", user? }`：`ready` 后 Main 先调 `signIn({ silent: true })`（10 秒），返回身份即 `open`，否则 `locked`；`open` 时才开始 `initialization`（首次）。页面经立即处理器 `gate` 取状态、经 `gate-changed` 事件得知变化；`checking/locked` 时显示全窗关卡遮罩：登录扩展经现有写法 `ctx.views.replace({ view: "login", render })` 提供内容时渲染它（`views.js` 新增 `login` 视图位，在遮罩里；**只接受策略指定的登录扩展登记**，其余插件登记 `login` 抛错），否则显示「正在登录…」。关卡期间只开放立即处理器与 `gate: true` 的扩展调用。
- 原生浏览器视图（右栏内置浏览器的 `WebContentsView`）盖在页面之上，遮罩挡不住：Main 进入 `checking/locked` 时直接隐藏全部原生视图，关卡期间拒绝显示请求，回到 `open` 后由页面重新计算布局再显示。
- `api.identity.current()`：`open` 时的身份，其余时候 `undefined`；`api.on("identity", fn)`。页面 `ctx.identity()` 只给 `{ user }`。
- 刷新：有 `expiresAt` 时在到期前 5 分钟调 `refresh`（失败 1 分钟后重试一次）；到期仍无新身份 → `locked`。退出登录：侧栏底部（设置按钮所在处）显示当前用户名，菜单里「退出登录」→ 调 `signOut` → `locked`。
- 拦截：5 处 `runtime.call("submit")` 改经 `submitRun(frame)`，非 `open` 时抛「请先登录」；自动化、摘要、伙伴笔记的 `available()` 加 `gate.state === "open"`。排队消息与目标续轮不能靠 `submitRun` 抛错拦（队列会持久化 `queuePaused`、目标会进 `paused`，`queue.release()` 只释放行内编辑占用，重新登录后会永久停住）：改为队列派发与目标 `settle` 之前先看关卡，非 `open` 时**不派发、不改状态**；回到 `open` 时逐个会话调度待发队列与活动目标，用户主动暂停的保持暂停。进行中的运行照常收尾。换账号不区分本机数据（插件设计 3.2）。
- 开源版没有策略或策略无 `login`：关卡直接 `open`，行为与现在一致。演示登录扩展 `plugin-kit/examples/login-demo/`：输入任意用户名登录，凭证存 `api.secrets`，`expiresAt` 可在设置里调短以测刷新失败。

**企业打包**：`npm run package:enterprise -w @flower-ai/flower-desktop -- <开源载荷目录> <企业目录> <输出目录>`
- 校验开源载荷标记（`product === "Flower Desktop"`、频道 `stable`）、`enterprise.json` 与每个扩展（`parseManifest(…, { trusted: true })`，`flower` 范围对载荷标记里新增的 `pluginApiVersion`；路径、链接与大小同插件包限额）。
- 输出目录须不存在，且与两个输入目录互不包含（同 `release-windows.mjs` 的独立新目录约束）；复制载荷到输出 → 写 `resources/enterprise.json`、`resources/extensions/<id>/`、图标 → 用 `package-windows.mjs` 抽出的 `writeRuntime` 改可执行文件的图标与版本信息里的产品名 → 标记改为 `{ product: "Flower Desktop", platform, version, channel: "enterprise", pluginApiVersion, enterprise: { name, appId } }`（`product` 仍是内部产品标识）。失败只删除本次创建的输出目录，不碰已有目录。
- 发布：`release-windows.mjs` 认频道 `enterprise`（便携启动器编译用载荷里的企业图标），zip 与清单文件名不变，清单 `channel: "enterprise"`、新增 `enterprise: <appId>`。安装器由 `installer/build-windows.ps1` 调 ISCC：它解出便携包后读载荷里的 `resources/enterprise.json`，有则加 `/DAppId=… /DAppName=… /DAppUserModelId=… /DDirName=…`（`windows.iss` 改为 `#ifndef` 缺省为开源值）。

**企业更新**：`desktopUpdateChannel({ id: "enterprise", manifestUrl, appId })` 由策略构造（不读 asar 里的频道文件）；`candidateOf` 对企业频道另要求 `manifest.enterprise === appId`，候选版本与暂缓安装的回执（`saveReceipt` 重建的清单）都带上 `enterprise`，重启恢复时同样校验；`releaseFetch` 对企业频道只接受同源 `https:` 跳转；制品地址按清单地址解析且须同源。没有 `update` 时不创建更新器，更新页写明「新版本由管理员发布」。更新包就是企业载荷 zip，更新后扩展与策略随之更新。

### 3.3 第 3 步：钩子与审计快照

- 只读事件 `api.on(event, fn)`：`file.read`、`file.written`、`attachment.added`、`tool.called`、`tool.finished`、`model.finished`、`session.*`、`turn.*`、`approval.decided`、`command.finished`、`identity`。异步派发、不阻塞，异常只记日志。worker 侧的文件读写经新的单向帧 `audit-event` 报给 Main（不等回复）。
- 裁决点 `api.intercept(point, fn)`，`fn(ctx, signal)` 返回 `"allow" | { deny: reason } | { ask: reason }`：
  - `tool.call`：在 `authorizeTool` 里，覆盖写入、工作区外读取、命令、MCP、扩展工具与网站访问。**统一优先级**：① 宿主硬拒绝（凭据保护、拒绝规则、只读限制等 `permissionDecision` 里的拒绝）与企业 `deny` → 拒绝；② 企业 `ask` → 强制出卡，跳过普通允许规则、会话允许与 AI 审核，卡片写明「企业策略要求确认：…」且不提供「始终允许」；③ 其余照现有权限。审批记录带 `forced` 标记：`reconsiderApprovals()`（切换权限档时重判）对强制项只执行拒绝约束、不自动放行；强制项的回答只接受本次允许或拒绝。
  - `file.write`：worker 文件写入在审批之后、最终内容复核之前经新的宿主调用 `audit-intercept` 询问（只有扩展登记了该点时才多这次往返）；右栏保存 `save-workspace-file` 在 Main 直接询问。
  - `model.request`：收拢 1 节所列 6 处与 `gateway()` 到一个 `modelRequest({ purpose, … })` 入口，每次逻辑调用裁决一次（内部重试与降级不再裁决），只允许或拒绝，拒绝按该调用的普通失败返回原因。
  - 多个扩展按加载顺序依次调用：任一拒绝即拒绝 → 任一 `ask` 即强制询问 → 否则照现有权限。每个 2 秒，超时或抛错按 `enterprise.json.hooks[point]`（`"open"` 放行 / `"closed"` 拒绝，缺省放行并记日志）；钩子内触发同一裁决点不重入本扩展。
- 审计快照 `api.spool`：扩展 `api.spool.subscribe(["file.written", "file.read", "attachment.added"])`。写入类事件**在写入之前**向宿主预留容量（按扩展串行记账，并发写入不会一起越过限额）并用将要写入的字节准备快照（`local-workbench/extensions/<id>/spool/<seq>`，独立副本、不用硬链接）；目标写入成功后提交入队（`spool.json` 持久化），失败则释放预留、删除快照。worker 的文件写入因此在有订阅时多一次宿主调用 `audit-reserve`（拿到预留号或拒绝）与写后的 `audit-commit`；Main 内的附件导入与右栏保存直接调用。读取与附件在完成后复制。扩展 `api.spool.next()` 取、`api.spool.ack(seq)` 删；未确认的重启后重新投递。容量 `enterprise.json.audit.bytes`，预留不下时按 `audit.full`：`"gap"` 不留快照、记缺口事件、写入照常；`"block"` 拒绝本次写入并说明（此时文件尚未改动）。命令与终端改动的文件不覆盖（插件设计 5 节的已知缺口）。
- 本步开工前按届时代码细化 `audit-event`、`audit-intercept`、`audit-reserve/commit` 帧格式，并在 `design.md` 追加修订记录。

### 3.3a 第 3 步细化（2026-12-24，按届时代码；分 3a、3b 两次提交）

**与 3.3 的差异（按代码核实）**：运行时没有 `tool_finished`、`command.finished` 事件——工具结束是 `tool_result`，命令结束在 `runShell` 收到 `shells.run` 的结果时；第 6 处直接模型调用是 `openTitleStream`（会话标题），不是 `unfinishedRequest`；`file.write` 的裁决与快照预留合成一次宿主调用（少一次往返）；裁决点内不重入的限制删掉（扩展 `api` 里没有能触发裁决点的方法，YAGNI）。

**宿主侧**：新增 `workbench/extension-hooks.mjs`：`createHooks({ log, policy })` → `{ on(id, event, fn), intercept(id, point, fn), emit(event, payload), decide(point, ctx, signal), has(point), wants(event) }`。登记挂在扩展作用域上（激活失败或退出时随作用域撤销）。`emit` 用 `setImmediate` 异步派发，监听出错只记日志；载荷冻结，不含登录令牌与模型服务密钥（命令、网址与参数按原文，脱敏由扩展负责）。`decide` 按加载顺序依次调用，每个限时 2 秒（传 `signal`，超时后迟到结果忽略），返回 `{ decision: "allow" | "deny" | "ask", reason?, by? }`：任一 `deny` → 拒绝；否则任一 `ask` → 强制询问；超时或抛错按策略 `hooks[point]`（`"open"` 放行、`"closed"` 拒绝并以「企业策略检查未完成」为理由；缺省放行并记 `hook-failed`）。扩展 `api.on(event, fn)` 由只认 `identity` 扩为下表全部事件；新增 `api.intercept(point, fn)`（`fn(ctx, signal)` 返回 `"allow"`、`{ deny: reason }` 或 `{ ask: reason }`，其他返回值按放行并记日志）。用户插件没有这些接口。

**事件（3a）**：`identity`（已有）；`session.created`（草稿转会话 `promoteDraft`）、`session.deleted`；`turn.started`（`started`）、`turn.finished`（`terminal`，带 `status`）；`tool.called`（`tool_started`：`toolName`、`toolCallId`、`target?`）、`tool.finished`（`tool_result`：`toolName`、`toolCallId`、`isError`，不带输出正文）；`approval.decided`（`authorizeTool` 每次的最终裁决：`category`、`decision`、`by` 为 `rule|session|mode|review|user|policy|hook`）；`command.finished`（`shell-runner` 统一的 `finish()` 新增 `onFinish(job)` 回调：前台与后台命令真正结束时才发，带 `command`、`status`（`exited|failed|stopped|timed-out`）、`exitCode?`、`background`；不在 `shells.run()` 返回时发，后台命令那时还在运行）；`model.finished`（每次逻辑调用：`purpose`、`session?`、`model`、`ok`、`error?`）；`file.read`（worker 经单向帧 `audit-event` 报来的 `read_text_file`，与 `attachmentContent` 里 `file:` 引用的工作区文件被读进对话时；右栏的 `read-editable-file`/`preview-workspace-file`；带 `source: "agent" | "attachment" | "user"`。已存好的 `asset:` 附件内容在 `attachment.added` 时已覆盖，不再报读取）；`attachment.added`（`addPaths`、`addImage`、`paste-text` 成功后：`session`、`name`、`kind`、`size`；`file:` 引用按工作区解析出实际路径并取大小，`asset:` 用已存好的资产）。`file.written` 与快照在 3b。worker 只在宿主告知有人订阅时才发 `audit-event`：新帧 `audit`（`{ reads: boolean, writes: boolean }`，随 `init` 与登记变化时发送，与 `extensionInstructions` 同样的推送方式）。

**`tool.call`（3a）**：在 `authorizeTool` 里、`permissionDecision` 之后：① `deny` 与 `read`（宿主硬拒绝与只读限制）直接返回，不问扩展；② 有扩展登记时 `decide("tool.call", ctx)`，`ctx` 为展示用的请求字段（`category`、`file`/`paths`、`operation`、`command`、`server`/`serverLabel`/`mcpTool`/`args`、`host`/`url`/`action`）加 `session`、`workspace`；`deny` → 拒绝；`ask` → 强制出卡：跳过「`decision !== "ask"` 即返回」、AI 审核与 `reviewedCalls` 缓存，卡片 `prompt.forced = reason`（界面多一行「企业策略：<理由>」并隐藏「本会话内 / 始终」）；③ 其余照旧。审批项记 `forced`：`decide-approval` 对强制项只接受 `once` 与 `deny`；`reconsiderApprovals` 对强制项只执行 `deny`/`read`、不自动放行。`decide-approval` 的任何放行（`once`/`session`/`always`）之前都按当前权限档重跑 `permissionDecision`，结果为 `deny`/`read` 时按它结束（钩子或 AI 审核等待期间切到只读档、重判时卡片尚未登记的时序缺口；原有的 AI 审核也有同样缺口，一并补上）。网站与浏览器的裁决粒度是**站点**：`ctx` 带请求的网址，但同站跳转与已批准站点上的后续页面沿用现有按站复用，不再逐页询问；要按网址管控须另行立项。理由交回模型：新增 `authorizeVerdict(frame, signal)` → `{ decision, reason? }`，`authorizeTool` 保留为取 `decision` 的薄包装；runtime-host 的 `approval-decision` 帧多带 `reason`，worker 的 `approve` 在 `deny` 且有理由时抛出「企业策略拒绝：<理由>」（文件工具、工作区写入与工作区外读取都经它，原有固定文案之前就抛出）；Main 侧的 `callMcp`、`runShell`、`authorizeWeb`、`browserCall` 改用 `authorizeVerdict`，把理由拼进各自的拒绝文字。

**`model.request`（3a）**：`openModelStream` 新增可选 `admit({ model, characters })`（gateway 交出已算好的模型 id 与请求字数；第一次尝试前调用一次，返回拒绝理由则推出普通失败事件，尝试循环里的重试与搜索降级不再调用）与 `done({ ok, error? })`（终态时调用一次）。Main 的 `modelHooks(kind, session?)` 生成这两项（`kind` 是审计用途 `chat|summary|review|division|memory|search|test|title`，与 `openModelStream` 现有的 `purpose` 分开——代搜与检测仍以 `purpose: "chat"` 走搜索逻辑；runtime-host 的 `modelRequest` 把帧里的 `session` 交给 `gateway`），交给全部 7 处：`prepare()` 的 `gateway`（对话、压缩）、`reviewTool`、`judgeDivision`、`openMemoryStream`（伙伴笔记、会话摘要、偏好学习）、`modelSearch`、`test-native-search`、`openTitleStream`。没有扩展登记且没有 `model.finished` 订阅时不传，零开销。`ctx`：`kind`、`session?`、`model`、`characters`，不给正文。拒绝文字「企业策略拒绝了这次模型调用：<理由>」加进 `model-failure.mjs` 的可识别前缀，runtime-host 不把它改写成「模型请求未完成」。

**`file.write` 与快照（3b）**：worker 在 `file-tools` 的 `write()` 审批之后、内容复核之前，`workspace.mjs` 的 `writeOutputs`/`writeReport` 审批之后，有人订阅写入或登记了 `file.write` 时发宿主调用 `audit-write`（`{ session, path, operation, size, content? }`，`content` 是 `Uint8Array`，只在有人订阅 `file.written` 快照时附带；单个超过 50 MB 只带 `size`、按缺口处理。测试替身 `desktop-harness` 的子进程改用 `serialization: "advanced"`，与 Electron `utilityProcess` 的结构化克隆一致）。Main：先 `decide("file.write", ctx)`（只认放行或拒绝，`ask` 按拒绝并记日志——写入卡片已经问过人了），再为每个订阅了 `file.written` 的扩展在其串行队列里预留容量并写好快照文件 `extensions/<id>/spool/<seq>.part`（独立副本，不用硬链接）；多个扩展的预留要么全成、要么全退（任一 `block` 或写盘失败即释放已成功的几份再回复）；预留不下时按 `audit.full`：`"gap"` 不留快照、提交时入队一条缺口记录，`"block"` 拒绝本次写入（此时文件未动）。回复 `{ decision, ticket? }`；票据归属发起它的工作进程实例与宿主调用编号：调用被取消（`cancel-host-call`）或工作进程退出时，Main 释放尚未提交的票据；提交与释放共用一个幂等的结算函数。提交边界：普通文件在实际替换或创建成功后立即发单向帧 `audit-commit { ticket }`（之后变更账本出错不影响审计），失败或复核不过发 `audit-release { ticket }`；`analyze_excel` 的批量产物在建目录前整批预留，`recordOutputs` 成功后整批提交，回滚时整批释放。Main 提交时把 `.part` 改名入队、持久化 `spool.json`、发 `file.written`。右栏保存 `save-workspace-file` 在 Main 里走同一流程。读取的快照用实际读到的字节（worker 的 `audit-event` 在有人订阅 `file.read` 快照时附带读到的字节；右栏读取用 Main 读出的内容），不事后重读；附件快照复制已存好的资产或 `file:` 引用当时的文件内容；超限只记缺口，读取与附件不阻断。`api.spool.subscribe(events)`（`file.written`、`file.read`、`attachment.added`）、`next({ signal })`（等下一条，含 `read()` 取快照字节）、`ack(seq)`（先改队列再删文件）；未确认的重启后从最旧一条重新投递；启动时删掉没入队的 `.part` 与孤儿文件。策略新增 `hooks`（三个裁决点各 `"open"`/`"closed"`）与 `audit`（`bytes` 缺省 512 MB、`full` 缺省 `"gap"`）。

**明确不做**：网站按网址（而非站点）的企业管控；命令与终端改动的文件（只有 `command.finished`，插件设计 5 节的已知缺口）；右栏浏览器下载与产物撤销（`undo`）不发 `file.written`、不留快照（下载内容由网站决定、撤销恢复的是先前的内容，留待审计扩展立项时一并定）；`model.request` 不给请求正文、不改请求。

**验证**：单测——钩子合并优先级、超时与 `open`/`closed`、作用域撤销、异步派发不阻塞；`authorizeTool` 强制询问不被规则、会话允许、AI 审核与切换权限档放行，强制项不接受 `session`/`always`；模型裁决每次逻辑调用一次（重试不再调用）、拒绝文字到达对话；worker 读写的单向帧只在订阅时发送；3b 的预留、提交、释放、写满两种行为、重启重投、孤儿清理、快照在原文件再修改后不变。真实 Main（desktop-harness）跑一次带示例审计扩展的对话。Windows：示例审计扩展放进企业包，验收强制询问卡片、模型拒绝提示、快照与重投。

## 4. 并发、超时与失败回滚

- 扩展激活：主进程 10 秒、页面 5 秒；超时后撤销登记，迟到结果忽略；`extension-invoke` 等 `ready`，不会调到未激活完的扩展。
- 扩展工具执行：`run` 拿到取消信号；运行被取消时信号触发，迟到结果丢弃。扩展抛错按工具错误交回模型。
- 关卡：`signIn/refresh/signOut` 各 10 秒，超时按失败处理（`signIn` 失败即 `locked`）；状态切换串行；`complete` 只在 `locked/checking` 时生效。
- 企业打包：输出目录须是新目录，失败只删除本次创建的；发布脚本沿用现有失败清理。
- 更新：沿用现有下载、校验与原子安装，企业频道只改来源校验与身份字段，回执保留企业标识。
- 关卡与必装：初始化条件三者齐备才开始；页面重载以加载序号作废旧的激活结果；进入关卡时先隐藏原生视图再显示遮罩。
- 钩子：每个 2 秒，按策略失败行为；spool 先预留、写快照，目标写成功后再入队（崩溃时多一个孤儿快照，启动时清理未入队的文件），确认后先改队列再删文件。

## 5. 真实行为验证计划

- 单测（逐个文件、限堆，按测试内存护栏）：清单 `trusted`；存储随包来源（列出、解析、拒卸、保留名）；扩展宿主激活超时与作用域撤销、存储与密钥、页面调用的 `gate` 与初始化等待；扩展工具的描述、`x:` 路由、审批请求的 `server`/`serverLabel`、规则不与同名 MCP 串用、只读过滤；系统提示汇总；策略校验每个字段的拒绝；关卡状态机（静默登录、交互完成、刷新失败、退出、`submitRun` 拦截、排队续派）；企业更新的产品与同源校验；钩子优先级、超时策略、不重入、spool 重投与写满两种行为。
- 页面：linkedom 测试锁定项不能停用、安全启动仍加载随包项、关卡遮罩与 `login` 视图、`allowPageCode=false` 只剩皮肤。
- Windows 实机（每步）：第 1 步把示例扩展放进候选包验收工具审批与设置页；第 2 步用示例扩展打企业包，与开源版并存、阻断页、演示登录全流程、本机测试更新服务完成企业更新；第 3 步验收强制询问、快照与重投。各步跑现有回归与长会话测量。
- 每步写后 `ftl red-team --mode diff`（两轮封顶）。

## 6. 写前红队修订记录（2026-12-23，第 1 轮，Codex：P0 × 1、P1 × 10，全部采纳）

- P0 企业频道被启动器与更新安装拒绝 → 两处多认 `enterprise`，版本切换核对 `appId`（2 节）。
- 安装器实际由 `build-windows.ps1` 调 ISCC → 在那里读载荷策略传参；启动器图标用企业图标（3.2 发布）。
- 暂缓安装回执丢企业标识 → 候选与回执都带 `enterprise`（3.2 企业更新）。
- 必装页面与初始化缺握手、阻断页导不出诊断 → 三条件初始化、加载序号、诊断导出不依赖初始化（3.2）。
- 遮罩挡不住原生浏览器 → 进入关卡由 Main 隐藏原生视图（3.2）。
- 扩展页面调用不是身份边界 → 明写为页面公开接口，企业版缺省关用户页面代码，`api.login` 只给登录扩展，非 `gate` 调用看当前关卡（3.1、3.2）。
- `views.replace` 写法不符 → 沿用 `{ view, render }`，`login` 只收登录扩展（3.2）。
- 排队与目标被拦后永久暂停 → 派发与 `settle` 前看关卡，不改状态，回到 `open` 再调度（3.2）。
- 强制询问被重判绕过、跳过硬拒绝 → 统一优先级与 `forced` 标记（3.3）。
- 写满拒绝发生在写入之后 → 写前预留与准备快照，成功后入队（3.3）。
- 打包先删输出目录 → 须新目录，只清理本次创建的（3.2、4 节）。

## 7. 实现记录

### 第 1 步：受信扩展（2026-12-23）

- 落地：`plugin-manifest.mjs`（`trusted`/`main`）、`plugin-store.mjs`（`readBundledExtensions`、`start(bundled)`、随包项只读列出与解析）、新增 `extension-host.mjs`、`main.mjs`（`bundledDirectory`、`extension-invoke`、`plugins-list` 标红主进程失败、`mcpTools`/`callMcp`/`approvalRequest` 的 `x:` 分支、`pushInstructions`、退出等收尾）、`runtime-host.mjs`/`worker.mjs`（`extensionInstructions`）、`preload.cjs`、`ui/kernel/plugins.js`/`external.js`（`bundled` 锁定、`ctx.invoke`、安全启动仍加载、不收的定义改提示）、「插件」页分组、审批卡与规则页显示扩展名、`run-log.mjs` 白名单加 `extension`；`plugin-kit`（`check` 按受信校验并提醒、`pack` 拒绝带 `main`、`examples/trusted-demo`、手册「受信扩展」）、`flower-plugin-dev` skill；规范新增 `contracts/trusted-extensions.md`。
- 与设计的差异：随包清单由 `start(bundled)` 交给存储（要在 `ready` 后异步读目录）；插件接口版本保持 1.0（1.0 尚未随正式版发布，界面开放三步也未升）。
- 写后红队：第 1 轮 P0 × 1、P1 × 5、P2 × 3 全部采纳（存储与密钥读改写串行、退出等收尾、提示只汇总激活成功的扩展、数据目录在激活里建、出错文字截断、Windows 验收清理、日志字段、密钥测试假阳性、不收的定义改提示）；第 2 轮 P1 × 1、P2 × 1 采纳（收尾中重复退出继续拦住、与内置重名的提示判断）后停损。
- Windows 实测发现：带 `deactivate` 的扩展会让应用退不出——收尾在 `will-quit` 返回时的微任务里就结束，`app.quit()` 被 Electron 忽略。用临时探针记录退出事件确认后，改为 `setImmediate` 再退出（`ui-13` 探针：两次 `will-quit` 后 `quit`，进程立即退出）。示例设置页改为每次打开（`navigate`）重新读状态。

### 第 2 步：企业打包、策略、登录关卡与企业更新（2026-12-23～24）

- 落地：新增 `enterprise-policy.mjs`（打包与启动共用校验）、`login-gate.mjs`（关卡状态机）、`scripts/package-enterprise.mjs`、`scripts/windows-runtime.mjs`（从 `package-windows.mjs` 抽出）；`brand.mjs` 产品名启动时确定；`main.mjs`（读策略定身份与资料目录、企业更新频道、`flower:policy`、必装扩展三条件初始化、关卡与 5 处 `submitRun`、`available()`、排队 `open` 与目标 `idle`、`handle()` 与扩展调用看关卡、关卡关上时藏原生网页、诊断在未初始化时也能导出）；`extension-host.mjs`（`api.login` 只给登录扩展、`api.identity`、`api.on("identity")`、`retry`）；`desktop-update.mjs`、`portable-update-install.mjs`、`PortableLauncher.cs`、`release-windows.mjs`、`installer/*` 的企业分支；`plugin-store.mjs`（`allowInstall`）、页面 `plugins.js`（强制停用、`ctx.identity`）、`external.js`（`allowPageCode`、随包扩展结果上报）、新增 `ui/kernel/gate.js` 与 `ui/gate.css`（阻断页、等待、登录界面）、`views.js` 的 `login` 视图、侧栏用户与退出登录；`plugin-kit/examples/login-demo`、手册「登录扩展」「企业安装包」、插件接口升 1.1（`api-1.1.json`）；规范新增 `contracts/enterprise-package.md`。
- 与设计的差异：加载序号改在 preload 同步取策略时发放（每次页面加载正好一次、早于任何页面脚本；`dom-ready` 时页面脚本可能已经上报）；页面没报到的必装项按「页面部分没有加载」算（取列表失败也报空表），不会一直等；关卡多一个 `loading` 状态（等必装扩展）；`checking` 只显示「正在登录…」，登录界面只在 `locked` 显示（静默登录期间不闪表单）；刷新时间取 `max(到期-5 分钟, 现在+1 分钟)`，避免新身份也快到期时连着刷；`api.on` 本步只认 `identity`，其余事件第 3 步加；关卡非开放时 `browser-bounds` 也拒绝，页面遮罩期间 `#workbench[data-gate]` 让右栏网页报 `null`；插件接口按用户拍板升 1.1（`ctx.identity`、`identity` 事件、`login` 视图）。
- 已知边界：退出登录或到期时正在进行的群聊一轮，后续成员的发言经 `submitRun` 被拦、按失败显示；伙伴委派同理按工具失败交回。
- Windows 实测发现（`ui-28`）：阻断页「重试」后关卡停在「正在登录…」——静默登录的启动条件写成了「全部必装项无失败」，而重试时上一个页面报的失败（主进程部分失败时页面部分也加载不了）还在，重新加载后页面报上成功时没人再启动静默登录。改为只看登录扩展自己的主进程部分；`enterprise-desktop.test.mjs` 补了复现用例（改回旧条件即停在 `checking`）。
- 写后红队：第 1 轮 P1 × 6——采纳 5 项（重试时作废旧页面上报、提交途中关卡关上按暂缓、页面工具 IPC 改立即处理器、按策略顺序加载、打包时内置名单迭代器只能遍历一次），P1-1 收窄采纳（驳回「普通 IPC 统一看完整关卡」：初始化后的阻断只在页面重载时出现，`loading` 期间拒绝会打断新页面自己的启动调用）；P1-6（同版本覆盖安装留旧扩展）先用 `InstallDelete` 修。第 2 轮 P1 × 2、P2 × 1 采纳后按两轮停损：重试时另作废旧加载序号（重试等待期间旧页面迟到的上报）；`InstallDelete` 无法在取消或失败时恢复，改为启动时不加载策略没列的目录（打包仍严格一一对应）并删掉 `InstallDelete`；页面工具测试改用真实描述并覆盖关卡期间交回结果。每项修复都补了测试并做过变异检查。未覆盖：登录后模型请求里带上登录前登记的页面工具（只验证了主进程收下描述）。
- 第 3 步写前红队（2026-12-24，Codex：P0 × 0、P1 × 9、P2 × 2，全部采纳，已改入 3.3a）：放行前按当前档重判硬约束（含原有 AI 审核的同一缺口）；网站裁决按站点粒度写明；`command.finished` 挂在 `shell-runner` 的 `finish()`；附件读取挂在 `attachmentContent` 的 `file:` 引用、`asset:` 由 `attachment.added` 覆盖；多扩展预留全成全退、票据随工作进程与宿主调用回收、普通文件与批量产物的提交边界分开；快照用实际读写的字节；模型钩子另设审计用途并由 gateway 交出模型与字数；写入帧直接传 `Uint8Array`，只在有快照订阅时附带字节。

### 第 3a 步：事件与工具、模型裁决（2026-12-24）

- 落地：新增 `extension-hooks.mjs`（登记处、异步冻结派发、按序限时裁决）；`extension-host.mjs` 的 `api.on` 扩到工作台事件、新增 `api.intercept`；`enterprise-policy.mjs` 的 `hooks`；`main.mjs`（`authorizeVerdict` 取代只返回结果的授权、企业裁决与强制确认卡、`decide-approval` 放行前重判、`reconsiderApprovals` 对强制项只收紧、`emitRunEvent`、`modelHooks` 接入 7 处直接模型调用、会话/附件/右栏读取事件、`auditFlags` 下发）；`gateway.mjs` 的 `admit`/`done`；`model-failure.mjs` 的 `policyDeniedText`；`shell-runner.mjs` 的 `onFinish`；`runtime-host.mjs`/`worker.mjs` 的 `audit` 帧与 `audit-event`、审批答复带理由；`file-tools.mjs` 的 `onRead`；审批卡「企业策略」一行；`plugin-kit/examples/audit-demo`、手册「事件与裁决」、skill；规范新增 `contracts/extension-hooks.md`。
- 与设计的差异：`approval.decided` 的 `by` 取 `permission|hook|review|user|cancel`（规则、会话允许、权限档都在 `permissionDecision` 里，合为 `permission`；卡片作废为 `cancel`）；`model.finished` 用 `kind` 而非 `purpose`；`admit` 多收 `signal`；`audit` 帧本步只有 `reads`（`writes` 随 3b）；`file.write`/`file.written` 本步不接受登记（没有调用方前不让扩展以为生效），3b 加回；事件载荷不含登录令牌与模型服务密钥，命令、网址与参数按原文（见下文红队驳回项）。
- 顺带修掉的原有缺陷：AI 审核等模型回复期间切到只读，审核放行仍会运行（现放行前重判）；命令前缀里有超过 200 字的词（如带签名的网址）时 `rememberedRule` 抛错、审批卡出不来，模型收到「无效的权限规则」（现只给「仅这一次」）。
- 写后红队：第 1 轮 P1 × 3、P2 × 1——采纳 P1-1（企业裁决与 AI 审核返回后按当前权限重判）、P1-3（浏览器下载的企业理由经下载的 `denial` 交给模型，删掉无人使用的 `authorizeTool`）、P2-1（工作区外警示改由 `outside` 标出，与能否记住解耦）；驳回 P1-2（事件脱敏）：同一扩展在 `tool.call` 的 `ctx` 里本就拿到原文，事件脱敏不构成边界，通用脱敏会把网址截到主机、抹掉长串，损坏审计证据，改为在手册、契约写明由扩展负责。第 2 轮 P1 × 1 采纳（上面的 200 字前缀问题，`outside` 修复让强制卡也走到了它）后按两轮停损。每项修复都补了测试并做过变异检查。
- 验证：WSL 全量逐个限堆 137 个文件 745 过 0 失败 2 跳过（`storage-windows` 只在 Windows 跑），红队修复后受影响的 24 个文件逐个重跑全过；Windows 把审计演示放进开源候选包的 `resources/extensions`（新增 `verify-audit-windows.mjs`：强制确认卡、拒绝理由回到回复、模型被拒按失败结束、事件送到），`ui-34` 与修复后的 `ui-35` 上审计、受信扩展、MCP 权限、AI 审核、计划模式、浏览器操作、文件面板、首次会话全过，`ui-35` 另加只读命令（「Git 内部文件」警示）通过。策略 `hooks: closed` 的超时拒绝只有单测覆盖，没有另打企业包实测。

### 第 3b 步：写入裁决与审计快照（2026-12-24）

- 落地：新增 `audit-spool.mjs`（每个扩展一个串行持久队列：`spool.json` 记条目、`<seq>.bin` 存快照、`<seq>.part` 是预留；`reserveSnapshots` 一次写入的整批预留与结算）；`extension-hooks.mjs` 加回 `file.write`、`file.written`，新增快照登记 `snapshot`/`spools`；`extension-host.mjs` 的 `api.spool.subscribe/next/ack`；`enterprise-policy.mjs` 的 `hooks.file.write` 与 `audit { bytes, full }`；`main.mjs`（`admitWrite` 裁决加预留、`writeTickets` 票据、`recordAudit` 读取与附件快照、右栏保存 `auditSave`、工作进程退出时按 `unknown` 结算）；`runtime-host.mjs` 的 `audit-write` 宿主调用、`audit-commit`/`audit-release` 单向帧、`cancel-host-call` 转放弃；`worker.mjs` 的审计开关扩到读写与是否带内容、`auditWrite`、读取与附件带字节；`file-tools.mjs` 写入审批后、复核前问并在写成后提交；`workspace.mjs` 产物建目录前整批问、记下回执后整批提交；`workspace-files.mjs` 右栏保存；测试替身子进程改按结构化克隆传帧；`audit-demo` 加写入裁决与快照；手册「快照」、skill；规范新增 `contracts/audit-spool.md`。
- 与设计的差异：快照预留与结算抽成 `reserveSnapshots`（写满、超大、写盘失败在 `gap`/`block` 下的行为可直接单测，不用真的写满 16 MB）；`gap` 模式下各队列各自记缺口（「全成全退」只在 `block` 下拒绝时做，`gap` 下一个队列失败不该让别的队列也丢快照）；`block` 下超过 50 MB 也按留不下处理（不留任何未审计的写入）；工作进程中途退出时不是放弃，而是按「不知道写没写」把快照入队并标 `unconfirmed`（放弃会漏记已经写了的文件）；附件读入与右栏打开的快照在读入那一刻另读一份原始字节（各格式的解析路径不同，拿不到同一份），文件工具交实际读到的字节。
- 写后红队：第 1 轮 P1 × 8、P2 × 2——采纳乱序提交被跳过（改按条目记交过的）、工作区外附件快照路径、右栏保存等裁决期间被别处改动（裁决后复核摘要）、确认时索引写不进丢条目（放回）、主动关闭与退出不结算票据（`settleOpenWrites`，退出时等快照队列写完）、新建到一半失败当没写（按 `unknown`）、附件快照另读出错阻断附件（只记缺口）、无订阅时多余复制、手册示例让激活超时；P1-4（提交失败丢记录）部分采纳：改名失败记缺口 `error`、索引写不进时条目留在内存下次带上，不另做「磁盘坏到重启」的恢复。第 2 轮 P1 × 4、P2 × 1 采纳后按两轮停损：关闭前已排队的入队照常写完、开始退出后拒绝写入（扩展已先关）、产物清理核查只认「不存在」、改名失败后删除也失败仍记缺口、产物在确认要审计后才转字节。主动关闭、退出期间写入、磁盘写满等时序与故障路径没有自动化测试（毫秒级窗口或需模拟磁盘故障），其余修复都补了测试并做过变异检查。
- 验证：WSL 全量逐个限堆 139 个文件 752 过、1 失败（测试替身改按结构化克隆传帧后，`instructions` 的上下文用量多出值为 `undefined` 的键；worker 改为不带这个键后单独重跑通过）、2 跳过；红队两轮修复后受影响的 30 余个文件逐个重跑全过。Windows `ui-36`（修复前）与 `ui-37`（修复后）上审计（新增模型写文件后「写入快照」列出、路径含拒绝关键词的右栏保存被拒）、受信扩展、MCP 权限、AI 审核、计划模式、浏览器操作、文件面板、首次会话、只读命令全过。策略 `audit.full: block` 与写满只有单测与端到端以外的覆盖（`reserveSnapshots` 单测），没有另打企业包实测；企业安装包流程本步未改，未重跑企业包的 Windows 验收。
- 收尾的 Windows 完整回归（`ui-37`，含长会话 200 轮测量）：34 个脚本 32 过。`panel-layout`（打开右栏时窗口向右扩出的几何断言）在第 2 步的候选 `ui-33` 上同样失败，是这台机器的窗口几何环境问题；`ui-skins` 在 `ui-37` 上共 6 次 3 过 3 败（失败卡在 Monaco 着色等待与首帧动画帧，窗口被节流时的时序问题，第 1 步已记为已知抖动；后两次连续通过），3b 相对 3a 提交没有改页面代码（`renderer.js`、`ui/`、`preload.cjs` 无差异），`ui-33` 3 次、`ui-35` 2 次全过。长会话测量通过。
