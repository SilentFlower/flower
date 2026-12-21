# 技术方案设计：Desktop 扩展与插件能力

> 只出设计。决定见 `prd.md` D1–D9。参照调研：QoneAgent（只有 SDK、未接入运行链路）、Cindy（`.cindy` 包、Ed25519 两层签名、宿主代办网络与凭证、`defaultInstall` 员工可退订）、小仙（Cordis 全插件化、`PROTECTED_PLUGINS` 硬编码不可停用、钉钉登录在核心）、Claude Code（`plugin.json` 打包技能/子代理/钩子/MCP，`managed-settings` 强制启用）。
> 写前红队 1 轮（2026-12-21，P1 × 10、P2 × 2，全部采纳，修订记录见第 7 节）。

## 0. 开工 Brief（2026-12-22 用户确认）

- **目标**：开源版成为可扩展的平台；企业版在私有仓库写扩展，打包时与开源版原样组合，不改开源版程序；同一套包格式再开放给用户自装插件。
- **分阶段做**：
  1. UI 调整时预留位置：设置栏目、右栏页签、侧栏、输入框工具栏从写死改为注册表，内置页面改成只用公开接口的内置插件；配色统一为可替换的变量。架构为小内核 + 内置插件：登录关卡、权限审批、钩子审计、会话与运行循环、插件加载属内核，不可替换；其余功能可被策略停用或替换（2026-12-22 修订）。
  2. 企业扩展（受信）：界面代码在页面里、主进程代码在主程序里运行。界面可加设置页、右栏页签、侧栏入口、工具栏按钮、消息卡片，替换登录页、首页与关于页，改品牌与配色；能力可注册工具、追加系统提示、添加模型服务、订阅事件与挂裁决钩子。
  3. 企业版打包：打包脚本把「开源版某版本 + 企业扩展 + 策略文件」组合成企业安装包；策略定产品名与资料目录、必装扩展、登录要求、钩子失败行为、身份令牌可发往的地址、可装插件来源、企业更新地址、审计容量。
  4. 钩子：登录关卡、文件读写、附件、工具调用、模型调用、运行事件；裁决返回放行、拒绝或「必须人工确认」；审计副本用独立快照，确认上传后才删除。
  5. 用户插件：打包技能、子代理、MCP、模型条目与设置项，可带代码（独立进程，对 Flower 而言就是一个 MCP 服务）；也能换皮肤、带界面代码，与企业扩展共用同一套界面扩展点（2026-12-22 修订，参照 DeepSeek Harness）；签名分官方、企业、未验证三档；替换现有 JSON 文本扩展。
  6. 界面定制分四层：皮肤（变量、布局、图标、窗口材质与壁纸）→ 样式表与部件标记 → 扩展点（加入与替换）→ 后门；前三层是公开接口，用 3 款示例皮肤验收（2026-12-22 修订）。
- **不做**：公开插件市场；钉钉登录、业务池、审计副本三个扩展本身与企业服务器（放企业仓库另做）。
- **取舍与限制**：
  - 企业扩展是自家代码，能力不受限，出错也能拖垮应用，靠发布前测试兜底。
  - 扩展点之外直接改页面元素属于后门，开源版升级后可能失效，需自行维护。
  - 调整必装扩展或策略需重新出包。
  - 企业版缺少企业更新地址时关闭自动更新（否则会更新成开源版、丢掉企业扩展）。
  - 客户端限制防不住有本机管理员权限且存心绕过的员工；真正的约束放在服务端（业务系统只认有效登录令牌，审计服务端核对上报连续性）。
  - 企业版换账号不区分本机数据：共用电脑时，后一位能看到前一位的会话、设置与内置浏览器登录状态。
  - 命令与终端改动的文件没有文件事件，审计副本覆盖不到，待审计扩展立项时再定快照比对还是收紧命令。
  - 用户插件代码有当前用户的全部系统权限；界面代码与内置页面同一上下文，能做用户在界面上能做的一切（包括点审批）。权限声明只起说明作用，安全靠来源分级与企业策略（企业版可只允许皮肤与样式表、不允许界面代码）。
- **交付风险**：第 1 阶段改设置页、右栏页签等现有界面的底层写法，行为不变但回归面大；第 4 阶段要把 6 处直接发起模型请求的地方收拢成一个入口。
- **验收**（每阶段都做 Windows 验收与写后红队）：
  1. 现有界面不变，动态加的测试页能注册、切换、提示放弃修改与隐藏。
  2. 示例扩展的工具真实走审批，规则不与 MCP 串用。
  3. 用示例扩展打出的企业包能与开源版装在同一台机器上；登录前自动化不派发；缺少更新地址时更新入口关闭。
  4. 强制询问不被规则或 AI 审核放行；钩子超时按配置拒绝；审计快照在原文件再修改后内容不变。
  5. 用户插件的 MCP 握手真实可用，未验证来源可被企业策略关掉，身份令牌不外泄。

## 1. 现有约束与真实锚点

- 启动：`main.mjs:launchWorkbench` 先定资料目录（`Flower Desktop Open`）与应用标识 `Flower.Desktop.Open`，再申请单实例锁 → `app.once("ready")` → `new BrowserWindow` → `loadFile(index.html)`；首个 `dom-ready` 时 `initialization ??= loadLocal()`；IPC 经 `handle()`，除 `immediateHandlers` 外先 `await initialization`；修改类操作经 `requireWritableWorkbench()`。新运行的入口：界面提交 → `submitRequest`；自动化经 `createAutomation({ available })` 自行派发，不经窗口 IPC。
- 界面：`index.html` 逐个 `<script>` 加载 `ui/*.js`，`renderer.js` 依次 `window.createXxx(ui)`；CSP `script-src 'self'; frame-src 'self'`。设置栏目写死在 `ui/management.js` 的 `panes` 与侧栏按钮（初始化时生成导航快照，未保存经独立 `guard()`）；右栏页签写死在 `ui/workspace-panel.js` 的 `tabs`，切换与加载按内置模式分支。preload 只暴露固定的 `window.flower`。
- 能力：技能 `skills.mjs:createSkills`；MCP `mcp.mjs:createMcpManager`（`StdioTransport` 自己起子进程、依赖双向标准流；工具经 `main.mjs:mcpTools` 给 worker，`approvalRequest()` 按 `mcp.label(key)` 查真实连接，键只认 `g:`/`w:`）；子代理 `agents.mjs:createAgents`；JSON 扩展 `local-extensions.mjs`（子串匹配工具 `flower_extension_<id>`，另承担旧版技能迁移 `legacySkills()`）。
- 模型：接口类型是封闭枚举（`ui/model-apis.mjs:modelApiNames`）；HTTP 请求头在 `gateway.mjs` 内部构造，`openModelStream()` 没有请求头入口；对话经 worker `model` 帧 → `gateway()`，另有 6 处 Main 直接 `openModelStream`；一次逻辑调用可能因搜索降级或重试发出多次 HTTP 请求。
- 文件路径：模型写入 `file-tools.mjs:fileTools().write`（审批 → 复核 → `ledger.prepare` → 写 → `ledger.commit`）；右栏保存 `save-workspace-file`；报告与 Excel 产物 `workspace.mjs:workspaceTools`（产物撤销要求 `nlink === 1`）；工作区内读取不经审批；附件 `attachment-assets.mjs:importAttachment*`；命令与终端改文件不经任何文件工具。
- 打包：`scripts/package-windows.mjs` 组装 `resources/`；`installer/windows.iss` 固定 `AppId`、`AppName`、安装目录与快捷方式；`scripts/PortableLauncher.cs` 固定产品与文件名；`desktop-update.mjs` 只认 GitHub Release 清单里的 sha256。代码里没有托管或企业策略概念。

## 2. 方案对比

| 维度 | A：扩展点 + 受信扩展进程内运行（采用） | B：企业版维护分支 | C：全部插件走独立进程与 iframe |
| --- | --- | --- | --- |
| 思路 | 开源版把写死的表改成注册表，公开有版本号的扩展接口；企业扩展的界面代码在页面里、主进程代码在 Main 里；用户插件可打包内容与独立进程代码，也用同一套界面扩展点（皮肤与界面代码） | 企业仓库 fork 开源版直接改 | 所有扩展代码隔离，界面只能是 iframe |
| 优点 | 不改开源版即可二开；升级只换底座；内置页面也走注册表，扩展点天然被测试 | 前期最快 | 最安全 |
| 风险 | 受信扩展的缺陷能拖垮应用；后门改页面的部分升级后可能失效 | 每次升级合并冲突，长期等于两套产品 | 界面定制弱，二开做不到改界面；工作量最大 |
| 结论 | ✅ 采用（D1、D2） | ❌ 违背「不动开源版」 | ❌ 违背 D2；只对用户插件采用独立进程部分（D5） |

## 3. 精确契约

### 3.0 架构原则：小内核 + 内置插件（2026-12-22 用户选定）

- 内核（不可停用、不可替换）：启动与策略读取、登录关卡、权限与审批、钩子与审计、会话存储与运行循环、插件加载器与各注册表。这些承载企业治理，若可被插件替换，装一个插件就能绕过登录与审计，所以不照搬 dsh 的「没有特权核心」。
- 其余功能都是内置插件：与第三方插件同一包格式（`flower-plugin.json`）、同一套公开接口，来源档为受信（开源版自带）。界面：右栏文件、Git、终端、浏览器、任务页签，设置各页，侧栏自动化、技能、伙伴入口，输入框工具栏各按钮，首页，内置皮肤；能力：内置工具组（联网、浏览器、报告与 Excel 等）、各类模型服务。
- 规则：内置插件只经公开接口（`api.*`、`ui.*`）接入，不直接引用内核或其他插件的内部模块；守卫测试检查这一点。插件常用的公共部件（提示条、确认框、菜单、设置行等）作为公开接口提供。
- 停用与替换：除标为基础的（如「模型与服务商」设置页）外，用户可在设置「扩展」里停用内置插件；企业策略 `builtins: { disabled: [id...], locked: [id...] }` 可强制停用或锁定启用。替换 = 停用内置插件 + 企业扩展登记同一位置（或用 `ui.views.replace`）。
- 迁移分阶段，不一次重写：第 1 阶段（UI 调整）把界面部分改成内置插件；第 2 阶段把内置工具组与模型服务登记进同一注册表（工具执行位置不变）；内核不动。不引入 Cordis 一类框架，只做轻量加载器与按插件作用域的自动清理。

### 3.1 包格式（两档共用）

目录或 `.flower-plugin`（zip）包，根目录 `flower-plugin.json`：

```json
{
  "id": "dingtalk-login",                 // 小写字母数字与连字符，≤40
  "name": "钉钉登录", "version": "1.2.0", "publisher": "example-corp", "description": "…",
  "flower": ">=0.3.0 <0.4.0",             // 兼容的扩展接口版本（semver 范围）
  "main": "main.mjs",                     // 仅受信：Main 中 import，导出 activate(api)、deactivate()
  "renderer": ["ui.mjs"], "styles": ["ui.css"],   // 两档都可用：页面里的模块与样式表
  "process": "server.mjs",                // 仅用户插件：独立进程入口（3.6）
  "contributes": {
    "skills": "skills/", "agents": "agents/",     // 与 .claude/skills、.claude/agents 同格式
    "mcpServers": { "biz": { "url": "https://…" } },
    "models": [{ "name": "公司模型网关", "api": "openai-completions", "baseUrl": "https://…", "models": ["…"] }],
    "settings": [{ "key": "endpoint", "label": "服务地址", "type": "text|secret|select|toggle" }],
    "prompts": ["prompts/company.md"],
    "themes": [{ "id": "dusk", "name": "暮色", "tokens": { "light": { "--surface": "#fbf8f3" }, "dark": {} }, "css": "themes/dusk.css" }]
  },
  "permissions": ["network:*.example.com", "events:file"]   // 用户插件的能力声明（说明用途，不是隔离）
}
```

- **两档由来源决定**，不由包自己声明：企业安装包 `resources/extensions/<id>/` 与开源版自带的为受信（可用 `main`、`renderer`、`styles`、`themes`、全部钩子与身份，可在关卡页运行）；用户安装的为插件（忽略 `main`；可用 `contributes`、`process`、`renderer`、`styles`、`themes`；只能订阅只读事件，没有裁决点，拿不到身份）。两档的界面扩展点相同（D7）。
- 校验：`id` 冲突、`flower` 范围不满足、文件越出包目录、链接、单文件与总大小上限，任一不过即不加载并说明原因。
- 接口版本：开源版导出 `extensionApiVersion`；`api.*` 按 semver 保证兼容，`api.unstable.*` 与直接改页面元素不保证（D2 后门）。
- 顺序：受信扩展按 `enterprise.json.extensions` 列出的顺序，未列出的按 `id`；用户插件按 `id`。首版不做扩展间依赖声明（三个首批场景之间没有直接依赖，身份就绪由宿主关卡保证）。

### 3.2 启动顺序与生命周期

1. `launchWorkbench` 最开始（定资料目录、申请单实例锁之前）读 `resources/enterprise.json`：决定产品名、`appId`、资料目录名、更新地址。
2. `app.ready` 之前 `protocol.registerSchemesAsPrivileged` 注册 `flower-ext`；`ready` 后 `protocol.handle` 只映射受信包目录与已启用用户插件的版本目录（只读、带 MIME）。页面 CSP 的 `script-src`、`style-src`、`img-src`、`font-src` 只加 `flower-ext:`，不放开远程地址。
3. 受信 Main 扩展依次 `activate(api)`（每个 10 秒）。这一步只注册，不做依赖工作台数据的事。
4. 若策略要求登录：窗口先进入**关卡状态**——只加载关卡页（`ui.views.replace("login")` 的扩展页面或内置提示页）；关卡期间可用的 IPC 是 `gateHandlers`（关卡页与扩展自己声明 `gate: true` 的方法），它们**不等 `initialization`**；其余 IPC 拒绝。进入关卡时宿主先以 `{ silent: true }` 调登录扩展的 `intercept("login.gate")`（扩展用自己经 `api.secrets` 存的凭证静默登录），返回身份即离开关卡、不显示登录页；否则显示登录页，扩展完成登录后返回身份离开关卡。没有策略要求登录时整个关卡阶段跳过（开源版缺省）。
5. 必装（`required`）扩展的页面部分激活成功（每个 5 秒）。
6. `initialization = loadLocal()`，之后开放工作台、MCP 预热、自动化调度；随后激活用户插件的页面部分（每个 5 秒，失败跳过并标红）。关卡期间从不加载用户插件的页面代码。

- 必装扩展在 3 或 5 失败：停在阻断页「企业组件 <名称> 未能加载」，提供「重试」「导出诊断」「退出」；不进入 6，MCP 与自动化都不启动。应用保持运行，不依赖启动器的崩溃检测。非必需扩展失败则跳过，在设置「扩展」里标红并给出原因。
- 身份过期前宿主调 `refresh()`，刷新失败回到关卡页。退出登录：宿主在侧栏底部（头像与「设置」处）显示当前用户与「退出登录」，退出时通知登录扩展清除凭证并回到关卡。换账号不区分本机数据（2026-12-22 用户选定）：会话、设置与内置浏览器登录状态沿用，共用电脑时后一位能看到前一位的数据。关卡检查放在**新运行的统一入口**：`submitRequest`、排队消息派发、目标续轮，以及自动化 `available()`；进行中的运行照常收尾，登录后恢复调度。
- 受信扩展不支持运行中停用（下次启动生效）；用户插件可随时停启：经 `ui.*` 的登记、皮肤与样式表随停用自动撤下（登记都挂在插件自己的作用域上），插件直接改过的页面元素要重新加载界面才恢复，设置页给出「重新加载界面」。

### 3.3 扩展接口

**Main（`api`，仅受信）**
- `api.ipc.handle(name, fn, { gate?, readonly? })`：渲染层经 `flower.extensions.invoke(id, name, ...args)` 调用，名字加 `<id>:` 前缀；默认等 `initialization` 并受 `requireWritableWorkbench` 约束，`gate: true` 的可在关卡期间调用。
- `api.storage`（`local-workbench/extensions/<id>/`）、`api.secrets`（safeStorage）、`api.log`、`api.fetch`（经 Electron net、跟随代理）。
- `api.identity`：关卡通过后的 `{ user, token, expiresAt, refresh() }`，`user` 至少含 `id`、`name`，可选 `avatar`；宿主只在内存里持有，持久凭证由登录扩展自己存。
- `api.tools.register({ name, description, inputSchema, readOnly, run(input, signal) })`：Main 维护扩展工具注册表，键 `x:<id>`（与 MCP 的 `g:`/`w:` 区分），工具名 `ext__<id>__<name>`；worker 经与 `mcp-tools`/`mcp-call` 并列的宿主调用取描述与执行；审批转换成现有 MCP 权限结构（`category: "mcp"`，`server` 为 `ext:<id>`、显示名「扩展 · <名称>」），规则按 `ext:<id>` 匹配、不与同名 MCP 服务串用；只读角色与计划模式只拿 `readOnly` 的工具，沿用 worker 现有过滤。
- `api.prompts.add(text | (ctx) => text)`：追加到系统提示，受字数上限。
- `api.models.addService(...)`：添加模型服务条目（只能用现有四种接口）。
- `api.on(event, fn)`、`api.intercept(point, fn)`：见 3.5。
- `api.unstable.*`：暂未稳定的入口，不保证兼容。

**页面（`ui`，两档共用）**
- `ui.settings.add({ id, title, icon, order, render(el), leave?() })`、`ui.panel.add({ id, title, icon, order, render(el), show?(), hide?() })`、`ui.sidebar.add({ id, title, icon, onClick | render })`、`ui.composer.addButton(...)`、`ui.composer.addAttachmentSource({ title, pick() })`、`ui.messages.addRenderer({ tool: "ext__<id>__*", render(result, el) })`、`ui.views.replace("login" | "welcome" | "about", render)`、`ui.brand`（产品名、图标，仅受信）、`ui.theme.register(theme)`、`ui.invoke(name, ...args)`、`ui.events.on(...)`。
- `ui.invoke`：受信扩展调到自己经 `api.ipc.handle` 登记的方法；用户插件调到自己的独立进程（同一 `parentPort` 通道上的 `flower/invoke` 请求，没有 `process` 则拒绝）。
- 后门：页面代码与 `renderer.js` 同一上下文，能直接改元素；不保证升级后可用。用户插件同样如此。

**界面定制四层（两档共用；前三层是公开接口，随 `extensionApiVersion` 管兼容）**
1. 皮肤（`contributes.themes` 与 `ui.theme.register`）：
   - 变量三层：基础（色阶、字号、圆角、间距、动效时长，内部用）→ 语义（由现有 `ui/tokens.css`、`ui/theme.css` 的 `--surface`、`--ink`、`--muted`、`--line`、`--accent` 等整理而来）→ 组件专用（侧栏、输入框、消息、菜单、按钮、页签、设置行、代码块等）；另有布局变量（侧栏在左或右、各栏宽度、消息栏宽、疏密）。皮肤只能覆盖语义、组件专用与布局变量，未知变量名忽略并在设置「扩展」里提示。具体命名在 UI 调整阶段定。
   - 皮肤 `{ id, name, tokens: { light, dark }, css?, icons?, window? }`：`icons` 按图标名整套或部分替换（完整 SVG，拒绝含 `<script>`、`<style>` 或缺 `viewBox` 的）；`window` 设窗口材质（Windows 11 云母、亚克力）与壁纸（包内图片）。外观页「皮肤」单选（内置与已启用插件提供的），同一时间只生效一个；用户在外观里改过的强调色最后生效。
   - 首帧：选中皮肤的变量快照与外观偏好一起存进 `ui/theme-preload.js` 的本机存储，首帧前应用，皮肤的 `css` 也在首帧前插入；插件缺失、停用或校验失败时回落到内置皮肤。
2. 样式表与标记：插件的 `styles` 在启用期间始终加载，与选中哪个皮肤无关。主要区域带 `data-region`（标题栏、侧栏、主区、消息流、右栏、输入框、设置、菜单、对话框、提示条），区域内的部件带 `data-part`（会话行、消息、消息头、消息操作条、输入框各按钮、页签、设置行等）。标记是公开接口，类名与元素层级不是。
3. 扩展点：加入类（上文 `ui.settings/panel/sidebar/composer/messages`，另加 `ui.overlay.add(render)` 悬浮层，可做挂件与桌宠）与替换类（`ui.views.replace` 的目标扩为 `login`、`welcome`、`about`、`empty`、`session-row`、`message-header`；替换的渲染函数拿到与内置实现相同的数据，返回元素）。
4. 后门：直接改页面元素，不保证升级后可用。

- 稳定性：变量、标记与扩展点列成清单随源码维护；开源版加守卫测试，检查清单里的标记在对应界面上都存在、内置皮肤覆盖全部公开变量。改名或删除属于不兼容变更。
- 开发模式：设置「扩展」可从文件夹加载插件（标「开发中」），包内文件变动自动重新加载该插件，可打开开发者工具。企业策略可关闭。
- 验收：做 3 款差异大的示例皮肤（DeepSeek Desktop 风格、Claude Desktop 风格、紧凑高密度），只许用前三层；做不出来的地方即为接口缺口，补齐后再定稿清单。

**开源版内部改造（扩展点的前提，UI 调整阶段预留）**
- 设置栏目、右栏页签、侧栏、输入框工具栏改为注册表；内置页面经注册表接入。导航不再在初始化时生成快照，注册与移除时刷新；未保存守卫随注册项一起登记；右栏切换与加载改为按注册项分派，不再按内置模式分支。
- 变量按上面三层整理（写死的颜色、字号、圆角与动效时长改用变量），加区域标记，内置明暗配色经主题注册接入；品牌字段集中一处；新增关卡状态（3.2 第 4 步）。

### 3.4 企业版打包与托管策略（D3）

- 企业仓库：`extensions/<id>/` + `enterprise.json` + 调用开源版提供的 `package-enterprise` 脚本：输入开源版某一版本的打包产物与上述目录，输出企业版安装包。构建期检查各扩展的 `flower` 范围，不兼容即失败。
- 打包契约覆盖：`resources/enterprise.json` 与 `resources/extensions/`；安装器的 `AppId`、产品名、安装目录与快捷方式；便携启动器的产品名与文件名；构建标记（产品、版本、频道）；更新校验的产品与地址。企业版与开源版因此可在同一台机器并存、资料目录分开。
- `enterprise.json`：
  - `product`：`{ name, appId, userDataName, icon }`。
  - `extensions`：`[{ id, required }]`；必装的在界面上不显示停用与卸载，宿主侧拒绝 `enable/uninstall`。
  - `login`：`{ required: true, extension: "dingtalk-login" }`。
  - `hooks`：各裁决点失败时的行为，如 `{ "file.write": "closed", "tool.call": "open" }`；登录关卡永远阻断。
  - `identity`：`{ hosts: ["*.example.com"] }`——宿主只向受信扩展的请求与这些地址注入身份令牌。
  - `builtins`：`{ disabled, locked }`，强制停用或锁定启用的内置插件（3.0）。
  - `plugins`：`{ allowUnverified, allowSources, allowPageCode }`（D4、D7 的开关；企业版 `allowPageCode` 缺省为 `false`，此时用户插件的 `renderer` 不加载，皮肤与样式表照常）。
  - `update`：企业更新清单地址与校验方式；缺少有效配置时关闭更新入口（**否则会更新成开源版、丢掉企业扩展**）。
  - `audit`：spool 容量（字节）与写满时的行为 `"gap"`（记缺口、继续）或 `"block"`（拒绝新写入）。
- 防不住的：员工有本机写权限时可改安装目录、绕开客户端限制；用户插件的 `permissions` 只是声明，进程拥有当前用户的全部系统权限，界面代码与内置页面同一上下文、能做用户在界面上能做的一切（含点审批）。客户端只防正常操作，真正的约束在服务端（业务系统只认有效身份令牌，审计服务端核对上报的连续性与缺口记录）。

### 3.5 钩子

**覆盖矩阵**

| 事件 / 裁决点 | 覆盖的路径 | 不覆盖 |
| --- | --- | --- |
| `file.written` / `intercept("file.write")` | `fileTools().write`、右栏保存 `save-workspace-file`、`write_report` 与 Excel 等产物 | 命令与终端改动的文件（已知边界，只有 `command.finished`） |
| `file.read` | `read_text_file`（含工作区内免审批读取）、`read_attachment`、右栏打开预览 | 命令读取 |
| `attachment.added` | 拖入、选择、引用、粘贴图片与文字 | — |
| `tool.called` / `tool.finished` / `intercept("tool.call")` | worker 工具执行层的统一包装（含内置、MCP、扩展工具） | — |
| `model.finished` / `intercept("model.request")` | 一次**逻辑模型调用**：对话、自动审核、标题、记忆、代搜、检测等全部经统一入口（实现时把 6 处直接 `openModelStream` 收拢） | 同一逻辑调用内部的重试与降级不再单独裁决 |
| `session.*`、`turn.*`、`approval.decided`、`command.finished` | Main 现有运行事件 | — |

- 只读事件 `api.on`：异步、不阻塞，异常只记日志。
- 裁决点 `api.intercept(point, fn(ctx, signal))`：返回 `allow`、`deny(reason)` 或 `ask(reason)`。优先级：任一 `deny` 即拒绝 → 任一 `ask` 时**强制人工询问**（不被会话允许、规则与 AI 自动审核放行）→ 否则按现有权限裁决。`file.write` 在审批之后、最终内容复核之前调用；`tool.call` 只在有扩展注册时才多一次往返；`model.request` 每次逻辑调用裁决一次，首版只允许或拒绝，不改请求内容（拒绝时按该调用的普通失败返回原因）。
- 时限与失败：每个裁决点 2 秒（关卡除外），超时或抛错按 `enterprise.json.hooks` 对该点的配置放行或拒绝，未配置则放行并记日志。调用时传入取消信号，超时后的迟到结果忽略。进程内的时限只能约束会让出事件循环的代码，受信扩展须避免同步阻塞。钩子内触发同一钩子不重入（按调用链跳过本扩展）。
- spool（审计快照）：宿主用写入时已有的字节（其他路径写完后复制）生成独立副本，放到 `extensions/<id>/spool/` 并持久化事件队列；扩展处理后 `api.spool.ack(id)` 才删除，未确认的在启动后重新投递；容量按字节计，写满时按 `enterprise.json.audit` 处理，选「记缺口」时宿主记录缺口事件，交给扩展上报。不用硬链接，避免快照被后续修改带走、也不影响产物撤销的 `nlink` 判定。

### 3.6 用户插件（D4、D5，在企业扩展之后实现）

- 安装：选择 `.flower-plugin` 或目录 → 校验 → 展示来源档（Flower 官方签名 / 企业签名 / **未验证**）、`permissions` 全部内容，以及是否带界面代码、皮肤与样式表 → 确认后解压到 `local-workbench/plugins/<id>/<version>/`（先解到临时目录、校验后原子改名）。
- 持久化：`plugins.json`（`{ id, version, source, sha256, enabled }`）是唯一入口；插件贡献的技能、子代理、MCP 服务、模型条目在运行时按启用版本合并进各自目录（作为新的来源层，覆盖顺序：工作区 > 个人 > 插件 > 内置），**不写入** `mcp-servers.json`、`model.json` 与技能索引，卸载或停用即消失，不存在跨文件回滚。升级先装新版本目录、激活成功后再切换 `plugins.json`，失败保留旧版本。
- 签名：包内 `flower-signature.json`，Ed25519 对「每个文件路径、大小、sha256」的清单签名；信任表为随应用分发的官方公钥 + 企业策略里的企业公钥。签名存在但不匹配即拒装。
- 代码：`process` 入口用 Electron `utilityProcess.fork` 运行（自带 Node）；`utilityProcess` 不接标准输入，所以 MCP 走 **`parentPort` 消息传输**——在 `mcp.mjs` 新增与 `StdioTransport` 并列的传输，同一层负责启动、握手、关闭、退出与崩溃计数（连续崩溃 3 次停用并提示）。工具审批沿用 MCP（键 `p:<id>`）。可订阅只读事件（须声明 `events:*`），经 MCP 通知收到。**拿不到身份令牌**。界面部分与受信扩展同一套 `ui.*`（3.3），`ui.invoke` 调到自己的进程。
- 替换 JSON 扩展：退役 `flower_extension_*` 工具、相关 IPC 与页面，升级后提示一次「旧版文本扩展已停用」；`local-extensions.json` 不删，其中旧版技能的迁移入口 `legacySkills()` 保留。

## 4. 并发、超时与失败回滚

- 激活：Main 10 秒、页面 5 秒，超时按 3.2 处理；扩展注册的 IPC 与钩子在激活完成前不生效。
- 裁决钩子：多个扩展按加载顺序依次调用，每个各自限时，按 3.5 的优先级合并。
- 关卡：关卡期间不开放普通 IPC、不派发新运行（含自动化）；身份刷新失败回到关卡，进行中的运行收尾。
- 用户插件：安装原子改名；升级失败保留旧版；进程随停用、卸载、退出结束。
- spool：持久化队列、确认后删除、启动重投、按字节限额。

## 5. 场景走查（第一批企业扩展）

- **钉钉登录**：受信、必装，`ui.views.replace("login")` 显示扫码页，扫码与回调走 `gate: true` 的 IPC，`intercept("login.gate")` 返回身份；之后 `api.identity` 可用。
- **业务池**：受信，`api.tools.register` 或 `contributes.mcpServers`（地址在 `identity.hosts` 内时宿主注入身份头）；`ui.sidebar.add` 放入口，`ui.messages.addRenderer` 渲染业务卡片。
- **审计副本**：受信、必装，订阅 `file.read|written`、`attachment.added`、`model.finished`，从 spool 上传并确认。**已知缺口**：命令与终端改动的文件没有事件；方案留待审计扩展立项时选（命令前后对工作区做快照比对，或企业策略收紧命令），本设计只预留 `command.finished`。

## 6. 分阶段实现与验证

1. **UI 调整阶段内（预留）**：轻量插件加载器与作用域清理；设置栏目、右栏页签、侧栏、工具栏改为注册表，内置页面改成只用公开接口的内置插件（含首页与内置皮肤），加守卫测试；界面定制前三层（变量含布局与图标、区域与部件标记、悬浮层与替换类扩展点）及守卫测试，内置明暗配色经主题注册接入；不改行为。验证：现有界面测试与 Windows 回归不变，另加临时测试页验证动态注册、切换、放弃修改确认、隐藏与刷新；3 款示例皮肤以内置测试皮肤形式只用前三层做出，首帧不闪、切回内置即恢复。开发模式随第 2 阶段插件加载一起做。
2. **受信扩展加载与接口**：清单校验、`flower-ext` 协议与 CSP、Main/页面 `activate`、`api.ipc/storage/secrets/tools/prompts`、`ui.*` 扩展点；开源仓库带示例扩展 `examples/extensions/hello`。验证：示例工具真实走审批（含规则不与 MCP 串用）、激活超时、页面加载失败。
3. **企业打包、策略与登录关卡**：`package-enterprise`、`enterprise.json`、启动顺序与关卡、必装失败阻断页、自动化与排队的关卡检查、品牌与资料目录、安装器与启动器标识、企业更新。开源仓库另带演示登录扩展 `examples/extensions/login-demo`（输入任意用户名即登录），让关卡链路在开源版里可测。验证：用示例扩展打企业包，Windows 上与开源版并存，关卡期间自动化不派发，静默登录不显示登录页、过期刷新失败回到关卡、退出登录回到关卡，缺少更新配置时更新入口关闭。
4. **钩子**：覆盖矩阵里的事件与三个裁决点、`ask` 优先级、失败配置、spool；收拢 `openModelStream` 入口。验证：强制询问不被规则与自动审核放行、超时按配置拒绝、模型重试只裁决一次、快照在原文件再修改后不变、spool 写满两种行为、重启重投。
5. **用户插件**：安装与签名、`parentPort` MCP 传输、运行时合并的来源层、设置表单、升级失败保留旧版；退役 JSON 扩展并保留旧技能迁移；用户插件的页面代码、皮肤与样式表，停用即撤下，`allowPageCode` 开关。验证：真实 MCP 握手、来源限制、身份不外泄、企业策略关掉页面代码后只剩皮肤生效。
6. 之后在企业仓库实现钉钉登录、业务池、审计副本。

每阶段沿用现有流程：单测与桌面测试、Windows 候选包验收、写后红队。

## 7. 写前红队修订记录（2026-12-21，第 1 轮）

全部采纳：关卡与 `initialization` 的循环等待（改为 3.2 的启动顺序与 `gateHandlers`，协议在 `ready` 前注册）；关卡漏掉自动化与排队（检查移到新运行统一入口）；`utilityProcess` 不接标准输入（改 `parentPort` 传输）；扩展工具不能直接借 MCP 连接键（独立注册表与 `x:<id>` 键，规则按 `ext:<id>`）；钩子覆盖不足（覆盖矩阵）；缺 `ask` 与失败配置（优先级与 `enterprise.json.hooks`）；改请求头与网关不符（首版只允许或拒绝，按逻辑调用裁决）；硬链接快照（独立副本、确认后删除、按字节限额与写满策略）；插件跨文件回滚（`plugins.json` 唯一入口、运行时合并、保留旧技能迁移）；企业打包与身份边界（启动最早读策略、打包契约覆盖安装器与启动器与更新、身份只注入受信扩展与策略地址）。P2：注册表加动态测试页；删去依赖排序与重复的模型拦截接口。

## 8. 需求修订（2026-12-22）

- 架构原则：小内核 + 内置插件（3.0，用户选定）；不照搬 dsh 的「内核也是插件」，理由是企业治理需要不可替换的内核、全量重写拖穿内测时间、内部接口全公开会加重兼容负担。

- 原则：开源版只定义空位、协议与开源默认实现，企业扩展替换实现。登录、品牌、首页、更新源、模型网关、审计上报都按此做；开源版自己的默认实现也走同一接口。
- 登录补充：静默登录、过期刷新、退出登录与侧栏用户显示、演示登录扩展；换账号不区分本机数据（用户选定）。
- 界面定制改为四层（皮肤含布局、图标、窗口材质与壁纸 → 样式表与 `data-region`/`data-part` 标记 → 加入与替换类扩展点 → 后门），加守卫测试、开发模式与 3 款示例皮肤验收（用户选定）。

- 用户提出插件要像 DeepSeek Harness 那样能改样式与界面（dsh：插件分宿主端与浏览器端，浏览器端把组件挂进具名插槽；主题是服务，变量分基础、语义别名、组件专用三层，皮肤叠加覆盖、停用即恢复，首帧前套用）。用户选定：用户插件也能换皮肤、带界面代码，与企业扩展共用同一套界面扩展点（prd D7）。
- 理由：用户插件的进程代码本就不做沙箱、拥有当前用户全部权限（D5），放开页面代码不多给一档信任；风险靠安装时列出能力、「未验证」标记与企业策略 `allowPageCode`。
- 改动：3.1 两档能力与 `themes`；3.2 `flower-ext` 映射用户插件目录、CSP、用户插件页面激活时机与停用撤下；3.3 `ui` 两档共用、`ui.invoke` 路由、主题与区域标记；3.4 `allowPageCode`；3.6 安装展示；第 6 节第 1、5 阶段。
- 不照搬 dsh 的「内核全部插件化」：只让内置页面与插件走同一套注册表（已在 3.3）。
