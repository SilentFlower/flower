# 企业安装包：策略、必装扩展、登录关卡与企业更新

## Scenario: 开源载荷 + 企业目录组合成企业包，启动按 enterprise.json 定身份、插件限制、必装扩展与登录关卡

### 1. Scope / Trigger

- 触发：改动 `enterprise-policy.mjs`、`login-gate.mjs`、`scripts/package-enterprise.mjs`、`scripts/windows-runtime.mjs`、`release-windows.mjs`/`installer/*` 的企业分支、`desktop-update.mjs`/`portable-update-install.mjs`/`PortableLauncher.cs` 的 `enterprise` 频道，`main.mjs` 的 `readPolicy`、`gate`、`requiredState`、`maybeInitialize`、`submitRun`、`flower:policy`，页面 `ui/kernel/gate.js`、`views.js` 的 `login`、`external.js` 的上报、`plugins.js` 的 `forced`/`identity`，`plugin-kit/examples/login-demo`。
- 为什么要 code-spec：企业包不改开源程序，靠一份策略在启动最早处改变产品身份、更新来源、插件能力与工作台何时开放；任一层漏看策略，企业包就会以开源身份运行、与开源版互相顶替，或在未登录时派发运行。上位设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.2；受信扩展本身见 [受信扩展](./trusted-extensions.md)。

### 2. Signatures

- 策略：`readPolicy(dir, { extensions, builtins })`（打包后 `process.resourcesPath`，开发经 `FLOWER_ENTERPRISE_DIR`，打包后忽略）→ 冻结对象或 `undefined`（没有文件 = 开源版）；`parsePolicy(text, { extensions, builtins, hasIcon })` 打包与启动共用。字段：`product{name, appId, userDataName, icon?}`、`extensions[{id, required}]`、`login?{extension}`、`update?{manifestUrl}`、`plugins{allowInstall=true, allowPageCode=false}`、`builtins{disabled}`、`hooks{"tool.call"?, "model.request"?, "file.write"?: "open"|"closed"}`（扩展裁决超时或出错时放行还是拒绝）、`audit{bytes=512 MB, full="gap"|"block"}`（快照队列容量与写满时的处理），见 [事件与裁决](./extension-hooks.md)。
- 打包：`packageEnterprise({ payload, source, output, runtime })`；CLI `npm run package:enterprise -- <载荷> <企业目录> <新输出目录>`。标记改为 `{ product: "Flower Desktop", platform, version, channel: "enterprise", pluginApiVersion, enterprise: { name, appId } }`。
- 关卡：`createLoginGate({ log, onChange, limit })` → `{ isOpen, view, current, subscribe, provide, start, complete, signOut, close }`；无登录要求时用 `openGate`。扩展宿主多收 `gate`、`login`（登录扩展 id）与 `retry(ids)`，`ready` 是 getter（重试后指向重试）。
- IPC（都在 `immediateHandlers`）：`gate` → `{ state: "blocked"|"loading"|"checking"|"locked"|"open", problems?, user? }`、`extensions-ready(load, results)`、`extensions-retry`、`gate-sign-out`、`export-diagnostics`、`app-quit`；推送 `{ kind: "gate", gate }`。`flower:policy` 同步返回 `{ brand, enterprise, plugins, disabled, gate, login, load }`，`load` 每次页面加载递增。
- 页面：`window.flowerGate`（`state`、`identity`、`subscribe`、`signOut`）；插件 `ctx.identity()`、事件 `identity`、视图 `login`（插件接口 1.1，快照 `plugin-kit/api-1.1.json`）。

### 3. Contracts

- **身份与并存**：产品名（`brand.product`）、`AppUserModelId = appId`、资料目录 `appData/<userDataName>`、可执行文件图标与版本信息的产品名、安装器 AppId/名称/目录/快捷方式随企业变；可执行文件名 `Flower Desktop.exe`、标记里的 `product`、启动器常量不变（程序间按它们找彼此）。`appId` 不能是开源标识或以 `flower.` 开头。策略存在但不合格：系统错误框后 `app.exit(1)`，不以开源身份运行。
- **打包**：输出须是新目录、与两个输入互不包含；载荷须是 `stable` 频道且带 `pluginApiVersion`；扩展按受信清单校验、接口版本按载荷核对；`extensions` 与目录一一对应。失败只删本次的输出。
- **启动时的扩展集合**：按策略 `extensions` 的顺序加载；策略没列的目录不加载、记 `extension-ignored`（`readPolicy` 用 `ignoreExtra`，只追究漏装）。安装器同版本覆盖时不删旧文件（`InstallDelete` 在取消或失败时无法恢复），留下的旧扩展因此是惰性的。
- **更新**：`desktopUpdateChannel({ id: "enterprise", manifestUrl, appId })` 只由策略构造；清单须 `enterprise === appId`，跳转与制品只认同源 https，候选与暂缓回执都带 `enterprise`；便携安装与启动器按「频道 + appId」认身份。没有 `update` 时不建更新器，状态带 `managed: true`（「新版本由管理员发布」）。
- **插件限制**：`allowInstall:false` 时存储的 `prepare`/`prepareDev` 拒绝、`list/active/resolve` 隐去用户插件；`allowPageCode:false` 时 `external.js` 不 import 用户插件的 `renderer`（样式与皮肤照常，随包扩展不受限）；`builtins.disabled` 进内核 `forced`，不激活、不能启用、列表标 `locked`。
- **初始化三条件**：`maybeInitialize()` 要求 `pageReady`（首个 `dom-ready`）、`gateView().state === "open"`，即：主进程部分激活结束且必装项无失败（清单无效、主进程失败）；当前加载（`pageReport.load === pageLoads`）报上来的必装页面部分全部成功（没报到的按「页面部分没有加载」；阻断页「重试」时 `pageLoads++` 并清掉旧上报，旧页面迟到的上报不再算）；登录关卡开放。开源版三者立即满足，行为同原来。只等有 `renderer` 的必装项的页面上报。页面在首次加载随包项后上报一次（取列表失败也报空表）。
- **阻断页**：有失败时 `blocked`，页面遮罩列出名称与原因，「重试」= `extensionHost.retry(required)`（入口地址加 `?retry=N` 重新求值）后 `reload()`；「导出诊断」在未初始化时不读模型服务与 MCP，写明停在哪一步；不初始化即不启动 MCP 与自动化。
- **登录关卡**：登录扩展自己的主进程部分激活成功后（含阻断页重试）就 `gate.start()`（静默 `signIn`，10 秒，拿到身份 `open`，否则 `locked`；重复调用共用一次）。不能等全部必装项都好：重试时上一个页面报的失败还在，重新加载后就没人再启动，关卡停在 `checking`（Windows 实测）。状态切换递增代次，迟到的静默、刷新结果作废；`complete` 只在未开放时生效；刷新在 `max(到期-5 分钟, 现在+1 分钟)`，失败 1 分钟后重试一次，到期即 `locked`；`signOut` 先锁再调扩展。`api.login` 只给策略指定的扩展；`views.replace({ view: "login" })` 只收它。
- **拦截**：5 处新运行都经 `submitRun`（非开放抛「请先登录」）；自动化、摘要、伙伴笔记的 `available()` 看关卡；排队 `createSessionQueue({ open })` 与目标 `idle` 在关上时**不派发、不改状态**（靠提交失败拦会把队列持久化成暂停、目标进 `paused`），提交途中才关上导致的失败同样按暂缓处理（队列与 `createGoalDriver({ open })` 在失败时再看一次关卡），重新开放时逐个会话 `queue.schedule` 与 `settleGoal`。`handle()` 非立即处理器在关上时拒绝，扩展页面调用只有 `gate: true` 的放行；页面工具的 `plugin-tools`、`plugin-tool-result` 是立即处理器（只进内存，登录前登记的工具不丢，关卡期间交回的结果照收）。进行中的运行照常收尾。
- **换人登录**（`retireRuns`）：关卡以不同员工重新开放时，取消上一位的请求（子代理按父会话停止）、清掉未发出的排队消息、暂停目标与群聊；同一员工重新登录照旧。清掉而不是暂停：新员工一发消息，暂停的队列就会恢复并先发出上一位的。取消生效前 `gateway()` 按 `runUsers` 拒绝上一位的运行再发请求。边界：中间重启过则排队照常派发。
- **原生视图**：关卡非 `open` 时 `nativePanels.hide()`；`browser-bounds` 在非 `open` 时拒绝显示；页面遮罩期间 `#workbench[data-gate]`，`native-panels.js` 据此报 `null`，撤下遮罩后重新报位置。

### 4. Validation & Error Matrix

| 情况 | 结果 |
| --- | --- |
| 策略字段不合格（未知字段、名字含保留字符、开源 appId、http 更新地址、登录扩展不是必装、停用基础功能、扩展与目录不对应） | 打包失败不建输出；启动时错误框后退出 |
| 必装扩展清单无效、主进程激活失败或超时 | 阻断页，原因带「主进程部分」；不初始化 |
| 必装扩展页面部分失败、超过 5 秒或没报上来 | 阻断页，原因带「页面部分」；重载后旧加载的上报作废 |
| 静默登录返回 `undefined`、抛错、超时；登录扩展没调 `provide` | `locked`，显示登录界面（没登记 `login` 视图时显示说明与导出、退出） |
| 刷新失败两次、到期 | `locked`，新运行被拦，排队与目标保持原状 |
| 企业清单的 `enterprise` 不符、跨源跳转或制品 | 拒绝该候选 |

### 5. Tests

- `testing/enterprise-policy.test.mjs`：规范化、每个字段的拒绝、读取与基础功能识别。
- `testing/package-enterprise.test.mjs`：组合结果、标记、输入校验与失败清理。
- `testing/login-gate.test.mjs`：身份校验、静默登录各结局与超时、交互完成与迟到作废、刷新与重试与到期、退出、分段计时。
- `testing/extension-host.test.mjs`：`api.login` 只给登录扩展、身份监听与撤销、`retry`；演示登录扩展全流程。
- `testing/session-queue.test.mjs`：关上时不派发不暂停；`discardAll`。
- `testing/managed-models-desktop.test.mjs`：换人登录的取消、清队与归属。
- `testing/desktop-update.test.mjs`、`testing/portable-update-install.test.mjs`：企业频道与身份核对。
- `testing/plugin-store.test.mjs`、`testing/plugin-external.test.mjs`、`testing/ui-plugins.test.mjs`：不许安装、页面代码限制、强制停用、页面上报、关卡遮罩与 `login` 视图限制、身份事件。
- `testing/plugin-api.test.mjs`：1.1 快照与登记摘要。
