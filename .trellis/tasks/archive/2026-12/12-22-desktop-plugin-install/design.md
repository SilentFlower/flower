# 技术方案设计：插件能力实现（用户可自装的界面插件与作者工具）

> 上游设计：`archive/2026-12/12-21-desktop-plugin-design`（prd D4、D5、D7、D9；design 3.1–3.3、3.6）。本任务只做「用户插件的界面部分」+ 两个交互扩展点 + 作者工具；独立进程、MCP、签名、企业策略、主进程扩展不做。
> 用户意图（2026-12-22）：产品同事要自己设计界面与交互，做成插件，用户自己装。
> 写前红队 1 轮（2026-12-22，P1 × 7、P2 × 2，全部采纳，修订记录见第 7 节）。

## 1. 现有约束与真实锚点

- 插件内核 `ui/kernel/plugins.js`：`define({id,name,basic,order,apply})`，`apply(ctx)` 只支持同步；作用域登记、`setEnabled`（停用状态存 `localStorage flower.desktop.plugins.v1`）、`list()`、出错回滚。`define` 在内核激活后调用会立即启动。没有「撤销定义」。
- 登记入口：`settings`/`pages`/`sidebar`（`ui/management.js`）、`composer`/`overlay`（`ui/kernel/slots.js`）、`panel`（`ui/workspace-panel.js`）、`views`（`ui/kernel/views.js`，home/empty/session-row/message-header）；`ctx.theme.register`、`ctx.icons.replace`、`ctx.actions`、`ctx.components`（element/button/icon/toggle/confirm/choose/toast）、`ctx.on`、`ctx.storage`。规范：`.trellis/spec/flower-desktop/frontend/contracts/ui-plugin-kernel.md`、`ui-tokens-and-markers.md`。
- 页面：`main.mjs` 里 `window.loadFile(index.html)`（`file://`），`sandbox`、`contextIsolation` 开，preload 经 `contextBridge` 暴露 `window.flower`（含审批、运行命令等全部界面能力）。没有任何自定义协议。CSP：`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self' blob: data:; connect-src 'self'; …`。
- 皮肤：`ui/theme-preload.js` 首帧前按快照（`flower.desktop.skin.v1`，含 tokens 与 css 地址）套用，`ui/skin-link.js` 在最后一个样式表后挂皮肤样式表（`blocking="render"`），样式表加载失败即回落 Flower；`settle()` 目前在 `DOMContentLoaded` 调用，快照里的皮肤没登记就回落 Flower。
- 回复渲染：`ui/markdown.js` 的 `code({text, lang})` 生成 `.code-block`，`updateBlocks` 用 `isEqualNode` 逐块复用；回复头 `.assistant-head` 里有复制、修订、重新回答等按钮（`ui/agent.js`）。
- 压缩包：依赖里已有 `yauzl`（`portable-update-install.mjs` 有安全解包的先例：逐项校验路径、限额、校验后落盘）。资料目录 `directory = <userData>/local-workbench`；`storage.mjs:writeJson` 先写临时文件再改名。
- 验收脚本替换选择框的做法：在主进程里覆盖 `dialog.showOpenDialog`（`testing/verify-sidebar-windows.mjs` 等）。

## 2. 方案对比

| 维度 | A：自定义协议 + ES 模块，按插件作用域加载（采用） | B：页面代码放 iframe / 独立渲染进程 | C：安装时把插件文件拷进应用目录、整页重载 |
| --- | --- | --- | --- |
| 思路 | `flower-plugin://` 只映射已安装或开发中的插件目录；入口是 ES 模块，导出 `activate(ctx)`，内核按需 `import()` 后当作插件定义 | 每个插件一个隔离上下文，经消息通信 | 不加协议，文件拷进 `resources` 或 `file://` 可读处，`script` 标签加载 |
| 优点 | 与内置插件同一套 `ctx` 与作用域（停用即撤下）；升级、开发重载不重启；CSP 只多放行一个本机协议 | 隔离最好 | 改动最少 |
| 风险 | 插件代码与界面同一上下文，能做用户在界面上能做的一切（已在上游 D7 接受） | 做不到改界面与交互，违背目标；工作量最大 | 安装目录可能无写权限；`file://` 下 `'self'` 会放行任意本机文件；每次变更整页重载，开发体验差 |
| 结论 | ✅ | ❌ 违背「自己设计界面与交互」 | ❌ |

最简化取舍：
- 启用状态沿用内核现有的 `localStorage` 停用名单（内置与外部同一机制），主进程 `plugins.json` 只记「装了什么」，不存启用状态，避免两处真源。
- 不做签名、来源档与企业策略：全部标「未验证」，包格式不预留签名字段（以后加 `flower-signature.json` 不影响现有包）。
- 不新造模块系统：入口就是浏览器原生 ES 模块，包内相对 `import` 与 `new URL("./x.svg", import.meta.url)` 直接可用。

## 3. 精确契约

### 3.1 包格式

目录或 `.flower-plugin`（zip）包，根目录 `flower-plugin.json`：

```json
{
  "id": "hello-card",              // ^[a-z0-9][a-z0-9-]{0,39}$，不能与内置插件重名
  "name": "问候卡片", "version": "1.0.0", "description": "…", "publisher": "…",
  "flower": "1.0",                 // 需要的插件接口版本：主版本相同、次版本 ≤ 宿主
  "renderer": "ui.mjs",            // 可选，页面入口模块，导出 activate(ctx)
  "styles": ["ui.css"],            // 可选，启用期间始终加载
  "themes": [{ "id": "dusk", "name": "暮色", "tokens": { "light": {}, "dark": {} }, "css": "dusk.css", "icons": { "send": "<svg viewBox=…>" } }]  // 可选，无需代码的皮肤；icons 是 SVG 文本
}
```

- 宿主导出插件接口版本 `flowerPlugins.apiVersion = "1.0"`；新增扩展点升次版本，改名或删除升主版本。
- 校验（安装、开发加载、`check` 共用 `workbench/plugin-manifest.mjs`，纯函数）：字段白名单（出现 `main`、`process`、`contributes` 等本版不支持的字段即拒，说明「需要更新版 Flower」）；`version` 为 `x.y.z`；`renderer`/`styles`/`themes[].css` 必须是包内存在的普通文件；清单 ≤ 64 KB。皮肤 `tokens` 与 `icons` 的规则沿用 `normalizeSkin`（未知变量忽略并告警）。
- 包限额：≤ 2000 个文件、解压后总计 ≤ 50 MB、单文件 ≤ 20 MB；路径必须是相对路径，拒绝 `..`、绝对路径、盘符、反斜杠、控制字符、大小写不同的重名（Windows）与链接。

### 3.2 存储与安装（主进程 `workbench/plugin-store.mjs`）

- 布局：每次安装一个独立目录 `<directory>/plugins/<id>/<install>/`（`install` 为新生成的随机标识，同版本重装也不同）；`<directory>/plugins/plugins.json` = `{ installed: [{ id, version, install, installedAt, previous? }], dev: [{ id, path }] }`，是唯一入口。`previous` 是升级中尚未确认的旧安装 `{ version, install }`。
- 安装三步（页面驱动，旧版本在新版本激活成功前不删）：
  1. `prepare(file)`：选 `.flower-plugin` → 解到 `plugins/.staging-<uuid>/` → 校验 → 返回 `{ token, manifest 摘要, 能力（页面代码/样式表/皮肤数）, 现状（新装 / 从 x 升级 / 换成较旧版本 / 重装同版本）}`。`cancel(token)` 删暂存。
  2. `commit(token)`：暂存目录改名为 `plugins/<id>/<install>/` → 写 `plugins.json`（新记录，原记录挪进 `previous`）。不删任何旧目录。写入失败则删新目录，返回错误。
  3. 页面用新安装定义并激活插件（3.4 第 6 步），成功调 `finalize(id)`：去掉 `previous`、删旧目录；失败调 `rollback(id)`：记录恢复为 `previous`（新装则去掉记录）、删新目录，页面重新定义旧版本。
- 停用中的插件升级：不执行代码，`commit` 后页面直接 `finalize`；启用时再暴露加载错误。
- 崩溃恢复：启动时发现带 `previous` 的记录（升级没确认完）→ 恢复为 `previous` 并删新目录，「插件」页提示「上次升级没有完成，已保留 x.y.z」。之后删除 `.staging-*` 与不被任何记录（含 `previous`）引用的安装目录。
- 卸载 `uninstall(id)`：先从 `plugins.json` 去掉，再尽力删除目录（Windows 下文件占用删不掉的留给下次启动清理）。
- 同一时间只执行一个写操作（模块内串行队列）；同一 `token` 只能提交一次；暂存超过 10 分钟未提交即清理。
- 与内置插件重名、开发中插件与已装插件重名：拒绝并说明。

### 3.3 协议与页面安全策略

- `app.ready` 前 `protocol.registerSchemesAsPrivileged([{ scheme: "flower-plugin", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])`；`ready` 后在窗口的会话上 `protocol.handle`。
- 地址：`flower-plugin://<id>/<stamp>/<path>`。入口与包内相对依赖共用同一前缀，浏览器的模块表按地址缓存，`stamp` 不同才会重新执行代码：已装插件的 `stamp` 是安装标识（每次安装都不同，重装同版本、降级也生效），开发中插件每次重载生成新的 `dev-<随机>`。
- 解析：`stamp` 等于该插件当前或 `previous` 的安装标识时映射到对应目录；开发中插件映射到其文件夹；其余 `stamp`（如升级后首帧快照里的旧地址）映射到当前安装，免得皮肤样式表 404 回落 Flower。
- 处理器：只认 `plugins.json` 里的插件；路径规范化后必须仍在根目录内，逐级 `lstat` 拒绝链接，只读普通文件；扩展名白名单定 MIME（js/mjs、css、json、svg、png、jpg、gif、webp、avif、woff、woff2、ttf、otf），其余 404；响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Access-Control-Allow-Origin: *`（页面是 `file://`，跨源加载模块需要）。
- CSP 只给 `script-src`、`style-src`、`img-src`、`font-src`、`connect-src` 各加 `flower-plugin:`，不放开远程地址：页面不能直接加载远程脚本、图片、字体或请求远程接口；不能用内联 `<style>` 与 `style=""`，样式写在样式表里或经 `element.style` 设置。CSP 只约束页面直接发出的请求，**不是权限边界**：页面代码仍能经宿主能力（终端、文件、内置浏览器等）访问本机与网络（见 3.6 提示）。

### 3.4 页面里的加载（`ui/kernel/external.js`，在 `renderer.js` 激活内置插件之后运行）

1. 主进程在 `loadFile` 之前读好插件索引、注册协议处理器、判定安全启动（读到残留的加载标记即本次 `safe`，读完删除）。`plugins-list`、`plugins-loading` 加入 `immediateHandlers`（不等 `initialization`，仍校验 `currentWindow`），避免首个 IPC 落在本机资料加载之前被拒。
2. `safe` 经 `webPreferences.additionalArguments` 交给 preload（`flower.pluginsSafe`），首帧前即可知道：`theme-preload` 发现快照皮肤的 css 是 `flower-plugin:` 地址时按 Flower 显示。页面 `flower.plugins.list()` 拿到 `{ safe, notice?, plugins: [{ id, name, version, dev, stamp, manifest | error }] }`；`safe` 时跳过全部外部插件，提示「上次启动加载插件时出错，本次没有加载外部插件」并给「重新加载插件」（清标记后 `app.relaunch`）。加载前 `flower.plugins.loading(true)`（主进程写标记文件），全部结束后 `loading(false)`。
3. 每个外部插件以 `define({ id, name, order: 10000, external: { version, dev }, load })` 登记：`load()` 才 `import()` 入口模块（停用的插件不执行任何代码）；内核把它包成 `apply(ctx)`：挂 `styles`（`<link>` 记进作用域，停用即移除）→ 登记清单里的 `themes`（css、图标地址按插件根解析）→ 调 `activate(ctx)`。`activate` 须同步，可返回一个函数，停用时调用（给走后门改了页面的插件收尾）。
4. 每个插件 `load` 限时 5 秒，超时或抛错只标红该插件；全部结束后（含安全启动、列表失败的分支）调用 `flowerTheme.settle()`：`settle` 加进 `flowerTheme` 的公开接口，`DOMContentLoaded` 只保留 `paint()`。快照里的皮肤此时才核对，外部插件的皮肤不会在加载前被误判为不存在。
5. 内核改动：`define` 支持 `load`（异步返回 `apply`）与 `external` 元数据；`setEnabled(true)` 对外部插件先等 `load`；新增 `undefine(id)`（仅外部插件，先按停用流程释放、可被离开确认取消）；`list()` 带 `external`。
6. 升级与开发重载：记下当前皮肤 id → `undefine` 旧定义（注销皮肤会暂时回落 Flower）→ 用新 `stamp` 重新 `define` 并等激活结果 → 成功则 `finalize`，失败则 `rollback` 并重新定义旧版本 → 记下的皮肤仍存在就 `use` 回去。启用状态保持。卸载：`undefine` → 主进程删除 → 清除 `flower.plugin.<id>.*` 本机存储与停用名单里的该项。

### 3.5 开发模式

- 「插件」页「加载开发中的插件…」选文件夹 → 校验清单（不复制）→ 与安装相同的信任提示确认 → 记入 `plugins.json.dev`；行上标「开发中」，有「移除」「打开开发者工具」。
- 主进程对开发文件夹 `fs.watch({ recursive: true })`，300 毫秒去抖后推送 `plugin-changed { id, stamp }`，页面按 3.4 第 6 步重载（开发中插件没有 `finalize`/`rollback`，失败只标红，下次改动再试）；同一插件的重载串行，后到的覆盖先到的。清单变坏时标红并显示原因，修好后自动恢复。文件夹消失即标红「找不到文件夹」。
- 开发者工具只在存在开发中插件时提供（`webContents.openDevTools`）。

### 3.6 「插件」设置页

- 顶部「安装插件…」「加载开发中的插件…」；内置插件列表不变，下方「已安装」分组：名称、版本、「未验证」或「开发中」、错误原因、启用开关、「卸载」/「移除」。
- 安装确认框（加载开发中的插件同样）：名称、id、版本、发布者、说明、现状（新装/升级/降级/重装），并列出能力。带页面代码时写明：「**未验证的插件。它能读取会话和工作区文件、修改文件、执行本机终端命令、批准操作，并可能经这些能力向外发送数据。只安装你信任的来源。**」只有样式表或皮肤时写明「它会改变界面外观，可能遮挡或改变按钮与提示」。
- 安装后立即启用；升级、卸载前若插件页面有未保存修改走离开确认，取消即不执行。

### 3.7 新扩展点（接口版本 1.0 即包含）

- `ctx.messages.addAction({ id, title, icon, order?, when?(reply) → boolean, onClick(reply, button) })`：在主会话助手回复的操作条里加图标按钮，排在内置按钮之前；`reply = { sessionId, turnId, text, status }`（`text` 为回复原文，`status` 与回复记录相同：running、succeeded、failed、interrupted 等）。`when` 抛错按不显示处理；回复状态变化与登记变化时重新判断。
- `ctx.messages.addBlock({ lang, render(code, el, { done }) })`：主会话回复里标了该语言的代码块交给插件渲染（如图表、卡片、表单）。只在主会话回复的 `markdown.view` 上显式开启（群聊、侧问、导出等共用解析器的调用方不受影响）：为登记语言输出带 `data-block` 的占位块，`updateBlocks` 遇到同语言同原文且同 `done` 的已渲染块原样保留。更新条件除原文外还看 `done`（`status !== "running"`）与登记版本：最后一段文字显示后状态才变为完成时也会再调一次 `render`；登记变化（启用、停用、重载）经与 `views.js` 相同的版本通知让已挂载的回复重画，注销后露出普通代码块。`render` 抛错时显示普通代码块。同一语言后登记的生效。
- 加入 `markers.js`：`message-action`（插件按钮）、`message-block`（插件代码块外壳）。

### 3.8 作者工具（`apps/desktop/plugin-kit/`）

- `SKILL.md`（Claude Code 与 Codex 通用 skill 格式）：适用场景、包格式、`ctx` 稳定接口（`ctx.host` 与直接改页面元素标为后门，不保证升级可用）、可用变量与标记以命令现查、生命周期与停用规则、CSP 限制、开发流程（开发模式 → `check` → `pack` → 安装）、常见错误。安装方式：复制到 `~/.claude/skills/flower-plugin/` 或项目 `.claude/skills/`。
- `template/`：最小可用插件，演示设置页、输入框按钮、回复操作按钮、代码块渲染与一款皮肤。
- `flower-plugin.mjs`（Node ≥ 20，零依赖）：
  - `check <dir>`：清单校验（与应用共用 `plugin-manifest.mjs`）；样式表只用公开标记与变量（把 `testing/skins.test.mjs` 里的 `violations()` 挪到 `plugin-kit/lint.mjs`，皮肤测试改为引用它）；脚本里用到 `window.flower`、内核全局或按类名/ID 取元素时给出「后门」警告（不算错误）。
  - `pack <dir>`：先 `check`，再打出 `<id>-<version>.flower-plugin`（自带最小 zip 写入，用 `zlib`）。
  - `list tokens|markers|icons|views`：从源码清单打印当前公开变量、标记、图标名与可替换视图，skill 不复制清单，避免漂移。

## 4. 并发、超时与失败回滚

- 安装：暂存 → 校验 → 改名 → 写入口文件；任一步失败回到安装前状态（3.2）。主进程写操作串行；同一 `token` 只能提交一次。
- 运行中升级：页面先 `undefine` 旧插件（离开确认可取消，取消则不提交、暂存按超时清理）→ `commit` → 页面用新 `stamp` 定义并等激活结果 → `finalize` 或 `rollback`（3.2）。`commit` 失败时页面重新定义旧版本。升级中途退出由启动时的 `previous` 恢复兜底。
- 加载：每个插件 5 秒；迟到的 `import` 结果丢弃。同步死循环无法打断，由启动标记兜底（下次启动跳过外部插件）。
- 卸载时文件被占用（Windows）删除失败：入口已去掉，残留目录在下次启动清理。

## 5. 真实行为验证计划

- 单测：
  - 清单校验（字段白名单、id 与内置重名、版本、接口版本、路径越界、文件缺失）。
  - 解包限额与恶意包（`..`、绝对路径、链接、超限、大小写重名）。
  - 安装提交、确认与回滚（写入口失败、新版本激活失败保留旧版、同版本重装换新代码、降级、升级中途退出后恢复旧版）、启动清理。
  - 协议路径解析（越界、链接、MIME、未登记插件、`stamp` 映射到对应安装、未知 `stamp` 落到当前安装）。
  - 内核 `load`/`undefine`/停用不执行代码、`activate` 返回的收尾函数、外部插件出错隔离、`settle` 在外部加载后调用（含安全启动分支）、升级与重载后皮肤选择恢复、安全启动时首帧不套外部皮肤。
  - 代码块占位与保留、状态变为完成时再调 `render`、登记变化重画、群聊不受影响；回复操作按钮的 `when` 随状态重算。
  - `check` 正反例、`pack` → `prepare` 往返。
- Windows 候选验收（新脚本 `verify-plugins-windows.mjs`，主进程里替换选择框）：
  - 用 `pack` 打模板 → 安装确认框文案 → 不重启生效（设置页、输入框按钮、回复按钮、代码块渲染、皮肤）。
  - 选插件皮肤后重启首帧；停用/启用；升级换代码（选中的插件皮肤保持）；坏的新版本升级失败后旧版本照常；同版本重装换新代码；卸载清文件与存储。
  - 坏包拒装；入口抛错标红；模拟加载中退出后下次跳过并可恢复。
  - 开发模式改文件自动重载；控制台无 CSP 报错。
- 回归：ui-pass、ui-theme、ui-skins、ui-screens、sidebar-home、ux-tier1/2、group-chat、long-session。
- 写后 `ftl red-team --mode diff`（跨层协议、安装落盘回滚）。

## 6. 分步实现

1. 加载与安装：清单、存储与安装、协议与 CSP、页面加载与内核改动、「插件」页、启动标记兜底、皮肤 `settle` 时机。
2. 开发模式与作者工具：文件夹加载与自动重载、开发者工具、`plugin-kit`（skill、模板、`check`/`pack`/`list`）。
3. 交互扩展点：回复操作按钮、代码块渲染；模板补齐演示，整体验收。

每步单测、Windows 候选验收、写后红队，确认后单独提交。

## 7. 写前红队修订记录（2026-12-22，第 1 轮，全部采纳）

- P1 升级在新版本激活前删旧版 → 三步安装（`commit` 不删旧目录，页面激活成功 `finalize`、失败 `rollback`），停用插件升级直接确认，启动时恢复未确认的升级。
- P1 同版本重装的崩溃缺口、P1 版本号当模块地址不能换新代码 → 每次安装独立目录与安装标识，`stamp` 用安装标识；未知 `stamp` 落到当前安装。
- P1 启动早期 IPC 被「正在初始化」拒绝 → 插件索引与协议在 `loadFile` 前就绪，两个插件 IPC 进 `immediateHandlers`。
- P1 皮肤注销清快照、安全启动晚于首帧、`settle` 未公开 → 升级与重载前后恢复皮肤选择；安全启动经 preload 在首帧前告知；`settle` 公开、`DOMContentLoaded` 只留 `paint`。
- P1 代码块渲染漏掉完成状态与登记变化、影响群聊 → 只在主会话回复开启，更新条件加 `done` 与登记版本，状态映射按实际回复状态。
- P1 安全提示低估权限 → 提示写明可读写文件、执行终端命令、批准操作、可能外发数据；开发文件夹首次加载同样提示；纯样式插件提示可能遮挡界面；CSP 说明改为「不是权限边界」。
- P2 皮肤图标格式歧义 → `icons` 为 SVG 文本。P2 [BLOAT] 开发重载与升级互斥分支 → 删除。

## 8. 第 1 步实现记录（加载与安装，2026-12-22）

- 落点：`plugin-manifest.mjs`（清单与包内路径校验，纯函数）、`plugin-store.mjs`（三步安装、启动恢复与清理、加载标记、协议读文件）、`main.mjs`（协议注册与处理、插件 IPC，`plugins-list`/`plugins-loading` 为即时处理器，`flower:plugins-safe` 同步取值）、`preload.cjs`（`flower.plugins`）、`ui/kernel/external.js`（页面加载、安装、卸载、恢复，串行队列，`ctx.styles`）、`ui/kernel/plugins.js`（`external`/`undefine`/`forget`、启用时才加载、激活须同步、收尾函数、出错原因非空）、`ui/theme-preload.js`（`settle` 公开并改由外部插件加载完调用、`external` 标记、安全启动暂存快照 `held`、`data-skin`）、「插件」设置页（安装确认、已安装分组排在内置前、卸载、安全启动说明）、CSP。
- 与设计的差异：安全启动的「重新加载插件」改为在原页加载（写后红队 P0：整页刷新会丢右栏没保存的编辑）；加载标记文件为 `.loading`（插件 id `loading` 会与之重名）；包内文件名不收 `#`、`%`；入口文件读不了（非内容损坏）时本次不加载不清理并拒绝写操作。
- 写后红队：第 1 轮 P0 × 2、P1 × 6 全部采纳（见上）；第 2 轮其余 7 项复核通过，新提 P1 首次安装回滚写盘失败误报「没有安装」（改为按加载失败留在列表里可卸载）、P2 编码断言太弱（补地址断言），已修，按两轮停损收口。
- 验证：单测全量 649 项 647 过、2 项 Windows 跳过；Windows 候选 pl-2 插件验收、ui-plugins、ui-skins、ui-theme、ui-screens、ui-pass、侧栏首页、ux 两档、群聊、长会话 200 轮（切换 279ms、流式 71 帧/秒）全过；截图对照除插件页（新按钮与分组）、外观页（第 ④ 步皮肤行）、首页随机建议外为 0%。红队修复后的 pl-4 复跑插件验收与 ui-plugins、ui-skins、ui-theme。

## 9. 第 2 步实现记录（开发模式与作者工具，2026-12-22）

- 开发模式：`plugin-store.mjs` 的 `developing`（`plugins.json.dev` 记 `{ id, path }`，不复制文件；`readDevManifest` 只查清单引用的文件；`fs.watch` 递归监视，不算 `node_modules` 与点开头，300 毫秒去抖后换 `dev-` 标识经 `onChange` → `send({ kind: "plugin-changed" })`；文件夹不在或监视出错时单次定时每 2 秒重试，只在失去与恢复监视时通知；与已安装 id 互斥；移除只去记录）；`main.mjs` 的 `plugin-develop`、`plugins-devtools`、退出时 `close()`；页面 `external.js` 订阅变化，按插件合并只重载最新一次、重载失败期间记住皮肤；开发中插件出错也留着；「插件」页加「加载开发中的插件…」「开发中」「打开开发者工具」「移除」。
- 作者工具（用户提议参照一个网关项目的插件开发指南：薄 skill 作路由、接口合同集中一处、按实现范围列验收项；按规模取舍）：`plugin-kit/README.md` 作为插件接口的唯一说明（能做什么、清单、`ctx` 稳定接口、样式与皮肤、生命周期、信任、开发流程）；`flower-plugin.mjs` 的 `check`/`pack`/`list`（零依赖 zip 写入、与安装共用清单与大小写重名规则）；`lint.mjs` 样式与脚本检查（与示例皮肤守卫共用，公开清单读工作台源码）；`examples/hello` 示例插件；`flower-plugin-dev` skill 只做边界、按步骤读取、实现要点与按实现范围的验收表，接口细节链到手册（`.agents` 与 `.claude` 各一份，测试守住一致与链接）。没照搬多份参考文档与使用者文档。
- 与设计的差异：设计 3.5 写的是开发中插件出错标红；实现为首次加载出错也留着继续监视（作者改好后自动恢复）。安装确认对开发文件夹一律按带代码提示（写后红队 P0）。
- 写后红队：第 1 轮 P0 × 1、P1 × 7、P2 × 4 全部采纳；第 2 轮复核通过其余项，新提 P1 × 3（监视持续失败时反复重载、移除后重试仍建监视、SVG 校验误拒单引号与 XML 声明）、P2 × 4（卸载后残留待恢复皮肤、`:is()` 里的插件类名漏检、两处测试断言），已修，按两轮停损收口。
- 发现的接口缺口（未做）：插件页面没法复用设置页的标题、分组与设置行样式（只能走后门或自己画），建议下一步补公共部件。
- 验证：全量单测 661 项 659 过、2 项 Windows 跳过；Windows 候选 pl-5～pl-7 开发模式验收（改文件到重载 335～371ms）、插件验收、ui-plugins 通过，修复后的 pl-8 复跑。

## 10. 第 3 步实现记录（回复扩展与公共部件，2026-12-22）

- 回复扩展：新内核模块 `ui/kernel/messages.js`（`ctx.messages.addAction`、`addBlock`，按钮与代码块各自一个登记版本，同一轮同步登记合并成一次重画通知）；`renderer.js` 只给主会话时间线带 `extensions`，`agent.js` 消息视图据此把插件按钮直接插在「取消任务」之前、给正文与插话后各段的 `markdown.view` 传 `blocks`；`markdown.js` 为登记语言输出占位（语言、原文、登记版本与是否完成写在属性上，里面先放普通代码块），`updateBlocks` 比较时清空占位内容以保留已渲染的块，新占位先换上插件容器再 `render`，抛错换回普通代码块；视图多了 `redraw()` 与 `update(source, done)`。
- 公共部件（用户确认把第 2 步发现的缺口并入本步）：`foundation.js` 的 `heading`、`group`、`row` 与 `renderer.js` 组装的 `feedback()`，经 `ctx.components` 交给插件；「插件」设置页的分组改用 `group`。
- 示例插件：设置页改用公共部件，加「统计字数」回复按钮与 `hello-steps` 步骤卡片；手册、两份 skill、新规范 `ui-plugin-messages.md`、标记清单（`message-action`、`message-block`）同步。
- 与设计的差异：`when` 不给时回复结束后显示（设计未写缺省）；原文不变时只有上次解析出过代码块才因状态变化重新解析（长会话里没有代码块的回复不白重画）。
- 写后红队：第 1 轮 P1 × 2、P2 × 1 全部采纳——历史回复首次渲染时插件容器还没放进页面（量不到宽度）、同一列表续写时已渲染的块每帧重建、登记失败回滚的测试缺代码块断言；第 2 轮复核通过（PASS），另提 P2：推迟到微任务画会让历史会话打开时贴不到底，已改为时间线插入后、定滚动位置前 `flush()`，按两轮停损收口。新测试都做过去掉修复即失败的反证。
- 验证：全量单测 664 项（661 过、2 项 Windows 跳过，另 1 项与本步无关的会话时间测试在全量负载下等待超时、单独跑 3 次均过）；Windows 候选 pl-9 回复扩展、开发模式、插件、ui-plugins、ui-screens（截图对照除首页随机建议外为 0～0.01%）、ui-skins、ui-pass、侧栏首页、ux 两档、群聊、换肤验收通过；长会话在同一负载下与第 2 步候选对照（流式 65.7 对 61.9 帧/秒，切换 309 对 513 毫秒），无性能回退（首轮 38 帧/秒是机器负载所致）；修复后的 pl-11 复跑回复扩展（示例插件 `pack` 后安装：设置页、输入框按钮、回复按钮、代码块、皮肤可用，停用全部撤下、重新启用恢复）、ui-plugins、ui-screens 与长会话（流式 64.3 帧/秒、切换 322 毫秒）全部通过。
- 顺带发现：Codex 红队每跑一次就留下一组没人用的 MySQL MCP 进程（`npm exec` → `sh` → `node`，约 80 MB），已清理本会话留下的；根因在本机 Codex 配置与红队收尾，不在本仓。
