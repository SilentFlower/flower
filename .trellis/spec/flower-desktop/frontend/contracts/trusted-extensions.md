# 受信扩展：随安装包提供的扩展与主进程接口

## Scenario: 安装包 resources/extensions 里的扩展随应用启动，主进程入口登记工具、系统提示与页面调用

### 1. Scope / Trigger

- 触发：改动 `extension-host.mjs`、`plugin-store.mjs` 的 `readBundledExtensions` 与随包来源、`plugin-manifest.mjs` 的 `trusted`/`main`、`main.mjs` 里的 `bundledDirectory`、`extension-invoke`、`mcpTools`/`callMcp`/`approvalRequest` 的 `x:` 分支与 `pushInstructions`，`ui/kernel/plugins.js`/`external.js` 的 `bundled`，「插件」页的「随安装包提供」组，`plugin-kit/examples/trusted-demo`；托管模型服务改动 `extension-host.mjs` 的 `api.models`、`model-library.mjs` 的 `parseManagedSpec`/`mergeManaged`/`requireEditable`/`publicService`、`model-settings.mjs` 的 `catalogIdOf`、`main.mjs` 的 `managedModels`/`provideModels`/`syncManaged`/`adoptLibrary`、`renderer.js` 的托管服务行与 `modelIcon`。
- 为什么要 code-spec：受信扩展跨四层（插件存储、主进程宿主、worker 工具与系统提示、页面内核），复用 MCP 的工具路径与用户插件的协议；任一层把它当成普通插件或普通 MCP 服务，就会出现能被停用、规则串用或页面拿到主进程入口的问题。上位设计见任务 12-23-desktop-enterprise-ext。

### 2. Signatures

- 来源：打包后 `process.resourcesPath/extensions/<id>/`；未打包时环境变量 `FLOWER_EXTENSIONS_DIR`（安装包里不认）。`readBundledExtensions(dir, builtins)` → `[{ id, path, manifest? , error? }]`（目录名须等于清单 `id`，校验同插件包限额与链接）；`plugins.start(bundled)` 先登记随包项。
- 清单：`parseManifest(text, { has, builtins, trusted })`，只有 `trusted` 接受 `main`（包内 `.mjs`）；用户插件带 `main` 报「只有随安装包提供的扩展可以用 main」。`microphone: true`（1.18）同样只给 `trusted`，且要有 `main`。
- 主进程：`createExtensionHost({ entries, directory, appVersion, log, fetch, safeStorage, onPrompts, gate, login, hooks, models, sessions, limit })` → `{ ready, retry(ids), failure(id), handler(id, name), label(key), tools(), call(key, name, input, ctx), prompts(), needsClose(), close() }`；`activate(api)` 每个 10 秒（import 与激活合计），`deactivate()` 2 秒。`ready` 是 getter，`retry` 后指向重试（必装扩展的阻断页用，见 [企业安装包](./enterprise-package.md)）。
- `api`：`id`、`apiVersion`、`appVersion`（插件接口 1.14；Main 的 `appVersion`，企业包是企业自己的版本，不是 `app.getVersion()` 的开源版本）、`log`、`ipc.handle(name, fn, { gate })`、`storage`（`path`、`get/set/delete`，`local-workbench/extensions/<id>/storage.json`，1 MB）、`secrets`（`safeStorage` 加密，`secrets.json`）、`fetch`、`tools.register({ name, description, inputSchema, readOnly, run })`、`prompts.add(text)`（每个扩展 4000 字）、`models.provide(spec)`（托管模型服务，见下）、`identity.current()`、`on("identity", fn)`，`on(event, fn)`、`intercept(point, fn)` 与 `spool` 进事件与裁决登记处（见 [事件与裁决](./extension-hooks.md)）；策略 `login.extension` 指定的扩展另有 `login.provide/complete`。
- 页面：`window.flower.extensions.invoke(id, name, args)` → Main `flower:extension-invoke`；只有随包扩展的 `ctx` 有 `invoke`。

### 3. Contracts

- 随包扩展不能停用、卸载或撤销：存储 `list()` 里带 `bundled: true`、`stamp: "bundled-<version>"` 且去掉 `manifest.main`；`uninstall` 返回假；用户插件不能占用其 id；页面内核按 `basic` 处理并忽略停用名单；「插件」页单列「随安装包提供」组，没有开关与卸载。
- 安全启动只跳过用户插件：`external.js` 先定义随包项且不写加载标记。
- 主进程部分失败（抛错、超时、没导出 `activate`）时撤销该扩展已登记的全部内容；`plugins-list` 先等 `ready`，把失败的随包项改成只带 `error`（「主进程部分加载失败：…」）、不给清单，页面部分不加载。超时后迟到的登记被拒（作用域已撤销）。
- 扩展工具与 MCP 工具同形（`key: "x:<id>"`、`toolName: "ext__<id 连字符换下划线>__<name>"`、`server` 为扩展名），worker 照 `mcpTool()` 包装、不分支；`mcpTools` 先等 `ready` 再与 MCP 工具合并，只读会话照旧返回空。`callMcp` 见 `x:` 交扩展宿主执行，审批照 MCP：`approvalRequest` 给 `server: "ext:<id>"`（规则按它匹配；MCP 服务名不能含冒号，不会与同名服务串用）与 `serverLabel: "扩展 · <名称>"`（审批卡显示）。
- 系统提示：`extensionHost.prompts()` 随运行时 `init` 帧（`extensionInstructions`）与 `instructions` 帧（`extensions`）交给 worker，放在「用户口径偏好」段之前（`【扩展提供的说明】`）；`instructions` 帧两项总是一起发，`onPrompts` 送不到（工作进程重启中）只记日志。
- 退出：有激活成功且导出 `deactivate` 的扩展时（`needsClose()`），或还有 MCP 连接时（见 [插件能力层](./plugin-capabilities.md)），`will-quit` 先 `preventDefault`、置 `exiting`、等 `close()`（各 2 秒）与 MCP 关闭（最多 3 秒），收尾期间再来的 `will-quit` 继续拦住；结束后用 `setImmediate(() => app.quit())` 重新退出。不能在 `close()` 的回调里直接 `app.quit()`：收尾若没有真正的异步等待，会在本次 `will-quit` 返回时的微任务里结束，此时 Electron 还没清掉「正在退出」标记，这次 `app.quit()` 被忽略、应用留在后台（Windows 实测）。测试替身 `desktop-harness.mjs` 的 `app.quit` 同步重发 `will-quit`，复现不了这一点。
- 企业开发包：`package:enterprise --dev` 在 `resources/` 放 `flower-dev-package` 标记（`dev-package.mjs`），带它的包 F12/Ctrl+Shift+I 切换开发者工具、`plugins-devtools` 放行；正式包不带。只放宽开发者工具：页面本就不是身份边界，员工在界面上能做的事不因此增加。
- **麦克风**（1.18）：Main 的 `allowMicrophone` 只在四项都成立时放行——请求来自主窗口主文档、`mediaTypes` 恰为 `["audio"]`（带摄像头的整个拒绝）、`extensionHost.microphone()` 为真、macOS 系统授权通过；系统授权要等用户点，等完再核对一次窗口与页面。`microphone()` 看激活成功的扩展，不看清单列表：主进程部分失败的扩展页面也不加载，声音没有去处。放行的是整个页面（同页代码同权），所以用户插件不能声明。不另设 `setPermissionCheckHandler`：它只影响状态查询，取麦克风仍过请求处理。
- 扩展的 `api.log(fields)` 进运行日志时只留 `run-log.mjs` 白名单里的字段，自起的字段名会被静默丢掉：数量之类写进 `message`，类别用 `reason`。
- 页面调用不是身份边界：同页的其他插件代码也能调 `window.flower.extensions.invoke`；敏感操作由扩展在主进程核对。非 `gate` 的调用等工作台初始化且登录关卡开放，`gate` 的只等扩展激活（登录界面的提交靠它）。

- **托管模型服务**（插件接口 1.2；`icon`、`description`、`catalog`、`effort` 1.3；`request`、`webSearch` 1.5）：`api.models.provide(spec)` 只在 `activate` 里、每个扩展一次，返回 `{ setKey(key?) }`；模型库里是 `id: "ext:<扩展 id>"`、`managed` 的普通服务记录，规格每次启动按扩展覆盖、保留员工选的模型与档位。**Key 只在 `managedModels` 与内存服务库里，不写盘**（`writeModelLibrary` 去掉 `apiKey`/`managedBy`/`icon`/`description`/`request` 与模型的 `webSearch`），没有 Key 时按 `keyUnavailable` 不可用。为什么每次给 `library` 赋值都经 `adoptLibrary`：扩展激活早于读库，且 `applyLibrary` 在写盘的 `await` 期间可能换 Key，按赋值时的 `managedModels` 重新合并才不会被改库前算好的结果盖掉。读库前等 `extensionHost.ready`（单扩展激活限时 10 秒，无循环等待），本次没提供的托管记录去掉、引用按「模型不见了」回退。`mergeManaged` 的 `select` 只在读库与 Key 到位时给：员工刚建、还没加模型的自建服务也是「不可用」，每次改库都改选会让它加不了第一个模型。员工只能选用：`save-model`/`delete-model`/`delete-service`/`add-models` 与 `choose-model` 列表外的模型由 `model-library.mjs` 拒绝，`choose-model-service` 拒绝无 Key 的托管服务，`list-models` 只回扩展列出的（不按某位员工的 Key 去发现）；删除当前服务时接替项跳过无 Key 的托管服务。
- **改写请求**：规格的 `request` 随服务记录进网关，`rewriteBody` 在 `withSearch` 之后、每次尝试各调一次，重试与搜索降级也经过它（降级那次 `search` 为假）。放在服务规格里而不是 `api.intercept`：只能碰扩展自己提供的服务，看不到员工自建服务商的对话。`model`、`stream` 不许变（计费、档位与流解析按原来的走）；只有 `undefined` 算原地改，`null` 与 Promise 都拒收。出错时请求不发出、不重试，对话里是固定的一句（`failureText("rewrite")`），运行日志只记契约错误或扩展异常的类型（异常原文可能抄着对话内容）。扩展的原文带进失败说明，「prompt too long」之类会被网关、宿主与运行时当成上下文超长去压缩重发。
- **托管服务的展示与目录模型**（1.3）：`icon` 是随包目录（`entry.path`，不是存数据的 `home`）里的相对路径，`parseManagedSpec(spec, directory)` 在 `provide` 同步段按 `servePluginFile` 的同一套规则校验（`validPackagePath`、`.svg`/`.png`、逐段 `lstat` 无链接、普通文件 ≤ 64 KB），登记时通过的页面里一定取得到；`publicService` 给 `flower-plugin://<扩展 id>/bundled/<逐段编码路径>`（随包项不看标识；CSP 的 `img-src` 不放行 `data:`），服务行、它的模型行、模型选择与输入框模型图标用它（伙伴固定的模型除外）。`description` 1～80 字，服务行显示「说明 · N 个模型 · 可用/登录后可用」。模型 `catalog` 只收本接口识别能力用的目录（Chat Completions 是 `inputKinds`/`sdkModels` 的三家，其他接口是 `nativeModels` 里同接口的那家；别家目录的 ID 取得到上下文却取不到输入与档位，纯文字模型会被当成能收图片），随条目写盘（读盘时已下架的静默去掉）；模型 `effort` 是员工没选过时的默认档，`parseManagedSpec` 按该模型的推荐档位（`describeEffortPreset`）校验，存为条目的 `defaultEffort`、不写盘，员工选的仍在 `effort`；按 ID 查目录处（上下文与输出上限、输入、`nativeModel`、`recommendation`/`capability`/`runtimeSelection`、价格）都经 `catalogIdOf(model)` 按模型条目解析，只影响这一个服务的这一个模型，条目写的 `contextWindow`/`maxTokens`/`input` 优先，请求仍发 `model.id`。不进全局别名表：同名模型会串到别的服务，扩展重载还会改别人的行为。

### 4. Validation & Error Matrix

| 情况 | 结果 |
| --- | --- |
| 目录名不是合法 id、与清单 id 不一致、与内置重名、含链接或超限 | 该扩展只带 `error`，不加载，其他扩展照常 |
| `activate` 抛错、超时或没导出 | 撤销登记，`failure(id)` 有原因，「插件」页标红，页面部分不加载 |
| 页面调用名不合法或重复、工具名不合法或全名超过 64 字、缺说明或 `run`、重复工具、提示超字数 | 登记时抛错（在 `activate` 里即导致激活失败） |
| 系统不支持加密时 `secrets.set` | 抛「本机无法加密保存」 |
| 工具 `run` 抛错 | 按工具错误（`isError`）交回模型；运行已取消时原样抛出 |
| 调用未登记的页面方法或失败扩展的方法 | 页面收到「扩展「<id>」没有页面调用「<name>」」 |
| `api.models.provide` 规格不合格（含图标越界、经过链接、类型或大小不对，说明超长，`catalog` 不是本接口识别的目录模型）、重复提供、激活后才提供；`setKey` 给的 Key 不合格 | 抛错（在 `activate` 里即激活失败，必装扩展进阻断页）；修改托管服务的 IPC 抛「由扩展提供，不能修改」 |

### 5. Tests

- `testing/extension-host.test.mjs`：激活成功、抛错、超时与迟到登记、没导出；工具描述与结果转换（只保留文字、抛错转 `isError`）；页面调用与 `gate`；提示增减与撤销；存储与密钥加密；各项登记校验；`close` 调 `deactivate` 并清空。
- `testing/plugin-store.test.mjs`：`trusted` 与 `main`；`readBundledExtensions` 的各类出错；随包项列出、解析、协议读取、拒卸、保留 id、排在用户插件前。
- `testing/model-library.test.mjs`：托管规格校验（图标越界、链接、类型与大小，说明，`catalog`）、合并与覆盖（保留选择）、去掉未提供与旧版丢了标记的记录、`select` 的改选与不改选、员工改动被拒、写盘不含 Key 与图标说明；`catalog` 后上下文 1M、输出 384K、档位与 DeepSeek 关闭方式且请求仍发原 ID、同名模型在别的服务不受影响；删除当前服务的接替项。
- `testing/managed-models-desktop.test.mjs`：真实 Main——首次登录不丢自建服务、IPC 拒绝、模型发现只给扩展列出的、请求带扩展的 Key、无 Key 的托管服务不能设为当前、退出后不可用；图标经插件协议读到、说明进快照；图标不合格的必装扩展进阻断页（换人与只用托管服务见 [企业安装包](./enterprise-package.md)）。
- `testing/extensions-desktop.test.mjs`：真实 Main 与 worker 加载示例扩展——失败扩展标红、页面调用与密钥、工具走 AI 审核与审批卡（`server`/`serverLabel`）、「始终允许」按 `ext:<id>` 记住后不再问、系统提示进对话、只读档不提供。
- `testing/microphone-desktop.test.mjs`：真实 Main——有声明且激活成功才放行；摄像头、其他权限、子页面、别的窗口与激活失败的扩展都拒绝；macOS 先问系统。
- `testing/plugin-external.test.mjs`、`testing/ui-plugins.test.mjs`、`testing/plugin-kit.test.mjs`：页面侧安全启动仍加载、锁定与 `invoke`；「插件」页分组；示例检查与 `pack` 拒绝。
