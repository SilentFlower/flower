# 企业安装包：策略、必装扩展、登录关卡与企业更新

## Scenario: 开源载荷 + 企业目录组合成企业包，启动按 enterprise.json 定身份、插件限制、必装扩展与登录关卡

### 1. Scope / Trigger

- 触发：改动 `enterprise-policy.mjs`、`login-gate.mjs`、`scripts/package-enterprise.mjs`、`scripts/windows-runtime.mjs`、`release-windows.mjs`/`installer/*` 的企业分支、`desktop-update.mjs`/`portable-update-install.mjs`/`PortableLauncher.cs` 的 `enterprise` 频道、`desktop-version.mjs` 与三处版本比较（含 `installer/windows.iss` 的 `ParseVersion`），`main.mjs` 的 `readPolicy`、`gate`、`requiredState`、`maybeInitialize`、`submitRun`、`flower:policy`、`allowCustomModels`/`hiddenServices`，`model-library.mjs` 的 `mergeManaged` 的 `allowCustom`，页面 `ui/kernel/gate.js`、`views.js` 的 `login`、`external.js` 的上报、`plugins.js` 的 `forced`/`identity`，`renderer.js` 的侧栏员工行与 `allowCustomModels`、`ui/gate.css`，`plugin-kit/examples/login-demo`。
- 为什么要 code-spec：企业包不改开源程序，靠一份策略在启动最早处改变产品身份、更新来源、插件能力与工作台何时开放；任一层漏看策略，企业包就会以开源身份运行、与开源版互相顶替，或在未登录时派发运行。上位设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.2；受信扩展本身见 [受信扩展](./trusted-extensions.md)。

### 2. Signatures

- 策略：`readPolicy(dir, { extensions, builtins })`（打包后 `process.resourcesPath`，开发经 `FLOWER_ENTERPRISE_DIR`，打包后忽略）→ 冻结对象或 `undefined`（没有文件 = 开源版）；`parsePolicy(text, { extensions, builtins, hasIcon })` 打包与启动共用。字段：`product{name, formerNames?, appId, userDataName, formerUserDataNames?, icon?, macIcon?, shortName?, avatar?}`、`extensions[{id, required}]`、`login?{extension}`、`update?{manifestUrl}`、`components?{baseUrl}`（见 [官方插件](./official-plugins.md)）、`plugins{allowInstall=true, allowPageCode=false}`、`models{allowCustom=true}`、`usage?{currency, rate}`（花费的显示币种，见 [用量与费用](./usage-and-cost.md)）、`web{providers?}`（可用的搜索服务，见 [联网](./web-access.md)）、`builtins{disabled, enabled}`（`enabled` 只是缺省值：把默认关闭的 `computer` 改成默认开启，员工选过后以员工为准）、`hooks{"tool.call"?, "model.request"?, "file.write"?: "open"|"closed"}`（扩展裁决超时或出错时放行还是拒绝）、`audit{bytes=512 MB, full="gap"|"block"}`（快照队列容量与写满时的处理），见 [事件与裁决](./extension-hooks.md)；`installer?{cover+coverColor, welcome, publisher, publisherUrl}`（只给 Windows 安装器用，程序运行时不看）。
- 打包：`packageEnterprise({ payload, source, output, runtime })`；CLI `npm run package:enterprise -- <载荷> <企业目录> <新输出目录>`。标记改为 `{ product: "Flower Desktop", platform, version, channel: "enterprise", pluginApiVersion, enterprise: { name, appId } }`。企业目录校验 `readEnterpriseSource(sourceDir, pluginApiVersion)` 与输出检查 `outputTarget` 两种平台共用。
- Mac 企业包（打包、更新与换版）：见 [Mac 企业包](./enterprise-mac.md)。
- 关卡：`createLoginGate({ log, onChange, limit })` → `{ isOpen, view, current, subscribe, provide, start, complete, signOut, close }`；无登录要求时用 `openGate`。扩展宿主多收 `gate`、`login`（登录扩展 id）与 `retry(ids)`，`ready` 是 getter（重试后指向重试）。
- IPC（都在 `immediateHandlers`）：`gate` → `{ state: "blocked"|"loading"|"checking"|"locked"|"open", problems?, user? }`、`extensions-ready(load, results)`、`extensions-retry`、`gate-sign-out`、`export-diagnostics`、`app-quit`；推送 `{ kind: "gate", gate }`。`flower:policy` 同步返回 `{ brand, enterprise, plugins, models, usage?, disabled, gate, login, load }`（开源版 `models` 为 `{ allowCustom: true }`），`load` 每次页面加载递增。
- 页面：`window.flowerGate`（`state`、`identity`、`subscribe`、`signOut`）；插件 `ctx.identity()`、事件 `identity`、视图 `login`（插件接口 1.1 起，当前快照 `plugin-kit/api-1.4.json`）。

### 3. Contracts

- **能力边界**：企业包要的能力，插件接口与策略给不了时（换掉宿主界面的一块、隐藏某个入口、托管服务的展示信息等），在开源底座补**公开**接口或策略字段：进 `plugin-kit/api-<版本>.json` 冻结清单，手册与本规范同步，开源版照常发版后企业仓库再钉新版本。企业扩展只用公开接口与公开标记（`data-region`、`data-part`），不改宿主 DOM、不依赖未公开的 id 与类名、不伪造请求来源——这些绕法在开源版下一次改界面或接口时会无声失效。新增的接口与字段按通用能力设计，开源版里不出现任何企业标识。
- **身份与并存**：产品名（`brand.product`）、`AppUserModelId = appId`、资料目录 `appData/<userDataName>`、可执行文件图标与版本信息的产品名、安装器 AppId/名称/目录/快捷方式随企业变；可执行文件名 `Flower Desktop.exe`、标记里的 `product`、启动器常量不变（程序间按它们找彼此）。`appId` 不能是开源标识或以 `flower.` 开头。策略存在但不合格：系统错误框后 `app.exit(1)`，不以开源身份运行。
- **Windows 快捷方式**：只有安装程序会建，自动更新不碰。应用启动时与退出前由 `windows-shortcuts.mjs` 整理桌面与开始菜单，只动指向本安装的：指向 `versions/<版本>` 的改回启动入口，`product.formerNames` 里的旧名字改成现在的产品名。前一种长期要做：那是 Electron 弹系统通知时改写的（它只往上找一层同名程序，认不出我们的启动入口）；不改回去，更新后从开始菜单打开的是旧版，而旧版不是当前版本，不再检查更新。退出前那次不能省：换版在退出以后，中途弹过通知的话启动时改的已经失效。没有的不新建，用户自己起名的、任务栏固定的不碰。改名是过渡用的，企业策略去掉 `formerNames` 就停；没有企业再用时，连同 `renameFormer`、策略字段和 Mac 打包里登记旧名那一行一起删。
- **资料目录改名**（过渡用，`rename-migration.mjs`）：没带 `--user-data-dir` 启动时，在 `setPath` 之前把 `formerUserDataNames` 的目录改成 `userDataName`，旧位置留联接（装回旧版、历史里的旧路径靠它，删代码时也不删）。更新后的那次重启带着旧路径，不搬，等下次从图标打开。任何一步不成就用回旧目录；断在中间靠目录里的 `renaming` 标记接着做。不能拿改名失败当「旧版还开着」，要看单实例锁。落盘的旧绝对路径在**读取时**换（`currentPath`/`currentRoots`），不改写文件：装回旧版期间又会写进旧路径。装回前先让旧版的目录名指向现在的资料、并按那个名字传（`profileForReturn`），Windows 按这个字符串找已开着的窗口。
- **打包**：输出须是新目录、与两个输入互不包含；载荷须是 `stable` 频道且带 `pluginApiVersion`；扩展按受信清单校验、接口版本按载荷核对；后加的策略字段登记在 `policyFieldApi`（字段 → 所需接口版本），载荷版本不够就拒绝打包——旧程序不认识新字段，装上后会按「策略无效」直接退出；`extensions` 与目录一一对应。失败只删本次的输出。
- **安装界面**：`installer` 经 `build-windows.ps1` 变成 `windows.iss` 的 `/D` 定义，没写的项用 iss 里的开源缺省值。安装器只拿得到便携包，所以左侧图打包时复制成固定的 `resources/installer-cover.png`；文字走命令行又写进 iss，`" \ { } %` 会截断参数或被当成常量，策略与脚本两处都拒绝，放开要同改。写了发布者就不再带开源仓库的网址。
- **版本**：企业包有自己的版本，与开源版本无关，`package:enterprise --release 1.0.0-beta.2` 写进标记的 `version`（包里的写法 `1.0.0-2`，见 [开源发版](../public-release.md)），清单、更新包与安装器文件名、版本目录都用它；不给时与开源版本相同。标记另写 `base`（所用的开源版本），更新页与诊断显示「基于 Flower …」。`app.asar` 不改，主进程按可执行文件旁的标记取企业版本（`packagedVersion`）：`base` 与 `app.getVersion()` 相同才认，否则退回程序里的版本，认不出安装、不自动更新。0.2.0 之前的程序不认 `base`，给它们配独立版本的包装上后再也收不到更新，所以打包时拒绝。每次发出去的版本都要比上一次大。比较先比三段、再比 `-N`，不带的算 1：工作台 `newerVersion`、启动器 `Comparable`（`-` 换成 `.` 后 `System.Version`）、安装器 `ParseVersion`（换成 `.` 后 `StrToVersion`，第四段缺省 0）三处顺序一致，改一处要同改。`-0`、`-1` 不收（与不带的比较相等却是另一个目录）。0.1.21 之前的启动器与工作台不认后缀，旧安装用新安装器覆盖一次。
- **启动时的扩展集合**：按策略 `extensions` 的顺序加载；策略没列的目录不加载、记 `extension-ignored`（`readPolicy` 用 `ignoreExtra`，只追究漏装）。安装器同版本覆盖时不删旧文件（`InstallDelete` 在取消或失败时无法恢复），留下的旧扩展因此是惰性的。
- **更新**：`desktopUpdateChannel({ id: "enterprise", manifestUrl, betaManifestUrl?, appId, platform? })` 只由策略构造；写了 `betaManifestUrl` 才有渠道选择，见 [更新渠道](./update-tracks.md)。`platform` 缺省 `win32-x64`；Mac 企业包传 `darwin-<arch>`，读策略地址同目录的 `flower-desktop-update-<platform>.json`，候选的包名与回执随平台。清单须 `enterprise === appId`，跳转与制品只认同源 https，候选与暂缓回执都带 `enterprise`；便携安装与启动器按「频道 + appId」认身份。没有 `update` 时不建更新器，状态带 `managed: true`（「新版本由管理员发布」）。
- **插件限制**：`allowInstall:false` 时存储的 `prepare`/`prepareDev` 拒绝、`list/active/resolve` 隐去用户插件；`allowPageCode:false` 时 `external.js` 不 import 用户插件的 `renderer`（样式与皮肤照常，随包扩展不受限）；`builtins.disabled` 进内核 `forced`，不激活、不能启用、列表标 `locked`。
- **初始化三条件**：`maybeInitialize()` 要求 `pageReady`（首个 `dom-ready`）、`gateView().state === "open"`，即：主进程部分激活结束且必装项无失败（清单无效、主进程失败）；当前加载（`pageReport.load === pageLoads`）报上来的必装页面部分全部成功（没报到的按「页面部分没有加载」；阻断页「重试」时 `pageLoads++` 并清掉旧上报，旧页面迟到的上报不再算）；登录关卡开放。开源版三者立即满足，行为同原来。只等有 `renderer` 的必装项的页面上报。页面在首次加载随包项后上报一次（取列表失败也报空表）。
- **阻断页**：有失败时 `blocked`，页面遮罩列出名称与原因，「重试」= `extensionHost.retry(required)`（入口地址加 `?retry=N` 重新求值）后 `reload()`；「导出诊断」在未初始化时不读模型服务与 MCP，写明停在哪一步；不初始化即不启动 MCP 与自动化。
- **登录关卡**：登录扩展自己的主进程部分激活成功后（含阻断页重试）就 `gate.start()`（静默 `signIn`，10 秒，拿到身份 `open`，否则 `locked`；重复调用共用一次）。不能等全部必装项都好：重试时上一个页面报的失败还在，重新加载后就没人再启动，关卡停在 `checking`（Windows 实测）。状态切换递增代次，迟到的静默、刷新结果作废；`complete` 只在未开放时生效；刷新在 `max(到期-5 分钟, 现在+1 分钟)`，失败 1 分钟后重试一次，到期即 `locked`；`signOut` 先锁再调扩展。`api.login` 只给策略指定的扩展；`views.replace({ view: "login" })` 只收它。
- **拦截**：5 处新运行都经 `submitRun`（非开放抛「请先登录」）；自动化、摘要、伙伴笔记的 `available()` 看关卡；排队 `createSessionQueue({ open })` 与目标 `idle` 在关上时**不派发、不改状态**（靠提交失败拦会把队列持久化成暂停、目标进 `paused`），提交途中才关上导致的失败同样按暂缓处理（队列与 `createGoalDriver({ open })` 在失败时再看一次关卡），重新开放时逐个会话 `queue.schedule` 与 `settleGoal`。`handle()` 非立即处理器在关上时拒绝，扩展页面调用只有 `gate: true` 的放行；页面工具的 `plugin-tools`、`plugin-tool-result` 是立即处理器（只进内存，登录前登记的工具不丢，关卡期间交回的结果照收）。进行中的运行照常收尾。
- **换人登录**（`retireRuns`）：关卡以不同员工重新开放时，取消上一位的请求（子代理按父会话停止）、清掉未发出的排队消息、暂停目标与群聊；同一员工重新登录照旧。清掉而不是暂停：新员工一发消息，暂停的队列就会恢复并先发出上一位的。取消生效前 `gateway()` 按 `runUsers` 拒绝上一位的运行再发请求。边界：中间重启过则排队照常派发。
- **只用托管服务**（`models.allowCustom: false`，启动时定、运行中不变）：策略允许的服务集合只在 `adoptLibrary` → `mergeManaged(…, { allowCustom })` 构建，`library` 里没有自建服务并带 `managedOnly`，所以 `findService`、`modelChoices()`、当前服务的选择与回退、伙伴、子代理、联网搜索、自动审核等按服务 ID 的引用都找不到自建服务（按「模型不见了」回退）；改选只在托管服务里挑，没有可用的托管服务就没有当前模型，托管 Key 晚到也不回落自建。读库时 `customServices` 分出的自建记录（含加密凭据）留在 `hiddenServices`，两处 `writeModelLibrary(…, hiddenServices)` 原样写回——切换托管模型或档位都会写盘，只过滤快照会把它们整库覆盖掉；隐藏期间不能改，读库时的一份一直有效，策略放开后回来。`save-model`/`delete-model`/`delete-service`/`add-models` 对自建服务（含新建、被隐藏的）由 `requireEditable` 抛「企业策略只允许使用公司提供的模型服务。」。页面据 `policy.models.allowCustom` 隐藏 `#settings-add-service` 与插件预填项，首次进入模型页不弹新建表单。已在跑的自建服务运行不回溯取消。
- **品牌与默认皮肤**：`product.shortName`（1～12 字）换 `brand.name`（`useProductName(product, shortName)`），`product.avatar`（企业目录里的 `.svg`/`.png` 文件名）由 `readAvatar` 读——启动与打包同一套检查（普通文件不跟随链接、≤ 64 KB），读不到与策略无效同样退出；打包把它复制到 `resources/` 与 `enterprise.json` 同处。`appearance.skin`：`theme-preload.js` 在没有皮肤快照时把它暂存为 `held`，随包扩展登记后 `settle` 换上并写快照；员工在外观页 `use()` 选内置皮肤时（有默认皮肤才）写 `{ id: "flower" }` 快照，皮肤没登记的自动回落照旧删快照——否则扩展坏一次默认皮肤就永久失效。按策略自动套上的快照另记 `flower.desktop.skin.policy`（皮肤 id），启动时策略已换或撤销就不再沿用，员工主动选的（`use()`）清掉这条记录、以员工为准。视图 `render` 返回 `null` 时安静露出下一层，扩展可只替换非伙伴的新对话标识。`home` 视图数据带 `allowCustom`（renderer 按策略给）：内置首页在只用托管服务时不引导填服务商——内置插件只经 ctx 与视图数据拿信息，不读 `window.flower`。
- **侧栏员工行**：`policy.login` 存在且已登录时 `.sidebar-footer[data-account="merged"]`：`#sidebar-user` 一行是员工标记、`#sidebar-user-name` 与 `#sidebar-user-version`（`.settings-version`，与 `#desktop-version` 同处赋值），`#theme-open` 隐藏；员工菜单为「设置」（点 `#theme-open`，快捷键也点它）+「退出登录」，设置页关闭后焦点回员工行（`settingsOpener`），更新提醒关闭时同理。姓名样式绑 `#sidebar-user-name`（不用 `:last-child`，否则折叠与长姓名规则会命中版本号）；折叠时只剩标记。未登录与开源版不变。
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
| `models.allowCustom: false` 时新建、修改、增删模型或删除自建服务 | 主进程拒绝「企业策略只允许使用公司提供的模型服务。」；设为当前按「已变化」拒绝 |

### 5. Tests

- `testing/rename-migration.test.mjs`：资料目录改名、占用与断点、旧路径换算、用量合并；走主进程的改名前后全程（替身 `appData` 为不带 `--user-data-dir` 启动）。
- `testing/enterprise-policy.test.mjs`：规范化、每个字段的拒绝、读取与基础功能识别。
- `testing/package-enterprise.test.mjs`：组合结果、标记、输入校验与失败清理。
- `testing/login-gate.test.mjs`：身份校验、静默登录各结局与超时、交互完成与迟到作废、刷新与重试与到期、退出、分段计时。
- `testing/extension-host.test.mjs`：`api.login` 只给登录扩展、身份监听与撤销、`retry`；演示登录扩展全流程。
- `testing/session-queue.test.mjs`：关上时不派发不暂停；`discardAll`。
- `testing/managed-models-desktop.test.mjs`：换人登录的取消、清队与归属；只用托管服务——自建服务不出现、IPC 拒绝、伙伴与子代理的旧引用回退到托管服务、改档位后隐藏记录与 Key 仍在盘上、`flower:policy` 的 `models`。
- `testing/model-library.test.mjs`：`allowCustom: false` 的过滤、写操作拒绝、回退与 Key 晚到不回落、写盘带回隐藏记录。
- `testing/desktop-update.test.mjs`、`testing/portable-update-install.test.mjs`：企业频道与身份核对、带构建号的版本；`testing/desktop-version.test.mjs`：版本格式、比较顺序与打包后取完整版本。
- `testing/plugin-store.test.mjs`、`testing/plugin-external.test.mjs`、`testing/ui-plugins.test.mjs`：不许安装、页面代码限制、强制停用、页面上报、关卡遮罩与 `login` 视图限制、身份事件。
- `testing/plugin-api.test.mjs`：当前版本（1.4）快照与登记摘要。
