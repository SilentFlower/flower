# 受信扩展：随安装包提供的扩展与主进程接口

## Scenario: 安装包 resources/extensions 里的扩展随应用启动，主进程入口登记工具、系统提示与页面调用

### 1. Scope / Trigger

- 触发：改动 `extension-host.mjs`、`plugin-store.mjs` 的 `readBundledExtensions` 与随包来源、`plugin-manifest.mjs` 的 `trusted`/`main`、`main.mjs` 里的 `bundledDirectory`、`extension-invoke`、`mcpTools`/`callMcp`/`approvalRequest` 的 `x:` 分支与 `pushInstructions`，`ui/kernel/plugins.js`/`external.js` 的 `bundled`，「插件」页的「随安装包提供」组，`plugin-kit/examples/trusted-demo`。
- 为什么要 code-spec：受信扩展跨四层（插件存储、主进程宿主、worker 工具与系统提示、页面内核），复用 MCP 的工具路径与用户插件的协议；任一层把它当成普通插件或普通 MCP 服务，就会出现能被停用、规则串用或页面拿到主进程入口的问题。上位设计见任务 12-23-desktop-enterprise-ext。

### 2. Signatures

- 来源：打包后 `process.resourcesPath/extensions/<id>/`；未打包时环境变量 `FLOWER_EXTENSIONS_DIR`（安装包里不认）。`readBundledExtensions(dir, builtins)` → `[{ id, path, manifest? , error? }]`（目录名须等于清单 `id`，校验同插件包限额与链接）；`plugins.start(bundled)` 先登记随包项。
- 清单：`parseManifest(text, { has, builtins, trusted })`，只有 `trusted` 接受 `main`（包内 `.mjs`）；用户插件带 `main` 报「只有随安装包提供的扩展可以用 main」。
- 主进程：`createExtensionHost({ entries, directory, log, fetch, safeStorage, onPrompts, gate, login, hooks, limit })` → `{ ready, retry(ids), failure(id), handler(id, name), label(key), tools(), call(key, name, input, ctx), prompts(), needsClose(), close() }`；`activate(api)` 每个 10 秒（import 与激活合计），`deactivate()` 2 秒。`ready` 是 getter，`retry` 后指向重试（必装扩展的阻断页用，见 [企业安装包](./enterprise-package.md)）。
- `api`：`id`、`apiVersion`、`log`、`ipc.handle(name, fn, { gate })`、`storage`（`path`、`get/set/delete`，`local-workbench/extensions/<id>/storage.json`，1 MB）、`secrets`（`safeStorage` 加密，`secrets.json`）、`fetch`、`tools.register({ name, description, inputSchema, readOnly, run })`、`prompts.add(text)`（每个扩展 4000 字）、`identity.current()`、`on("identity", fn)`，`on(event, fn)`、`intercept(point, fn)` 与 `spool` 进事件与裁决登记处（见 [事件与裁决](./extension-hooks.md)）；策略 `login.extension` 指定的扩展另有 `login.provide/complete`。
- 页面：`window.flower.extensions.invoke(id, name, args)` → Main `flower:extension-invoke`；只有随包扩展的 `ctx` 有 `invoke`。

### 3. Contracts

- 随包扩展不能停用、卸载或撤销：存储 `list()` 里带 `bundled: true`、`stamp: "bundled-<version>"` 且去掉 `manifest.main`；`uninstall` 返回假；用户插件不能占用其 id；页面内核按 `basic` 处理并忽略停用名单；「插件」页单列「随安装包提供」组，没有开关与卸载。
- 安全启动只跳过用户插件：`external.js` 先定义随包项且不写加载标记。
- 主进程部分失败（抛错、超时、没导出 `activate`）时撤销该扩展已登记的全部内容；`plugins-list` 先等 `ready`，把失败的随包项改成只带 `error`（「主进程部分加载失败：…」）、不给清单，页面部分不加载。超时后迟到的登记被拒（作用域已撤销）。
- 扩展工具与 MCP 工具同形（`key: "x:<id>"`、`toolName: "ext__<id 连字符换下划线>__<name>"`、`server` 为扩展名），worker 照 `mcpTool()` 包装、不分支；`mcpTools` 先等 `ready` 再与 MCP 工具合并，只读会话照旧返回空。`callMcp` 见 `x:` 交扩展宿主执行，审批照 MCP：`approvalRequest` 给 `server: "ext:<id>"`（规则按它匹配；MCP 服务名不能含冒号，不会与同名服务串用）与 `serverLabel: "扩展 · <名称>"`（审批卡显示）。
- 系统提示：`extensionHost.prompts()` 随运行时 `init` 帧（`extensionInstructions`）与 `instructions` 帧（`extensions`）交给 worker，放在「用户口径偏好」段之前（`【扩展提供的说明】`）；`instructions` 帧两项总是一起发，`onPrompts` 送不到（工作进程重启中）只记日志。
- 退出：有激活成功且导出 `deactivate` 的扩展时（`needsClose()`），或还有 MCP 连接时（见 [插件能力层](./plugin-capabilities.md)），`will-quit` 先 `preventDefault`、置 `exiting`、等 `close()`（各 2 秒）与 MCP 关闭（最多 3 秒），收尾期间再来的 `will-quit` 继续拦住；结束后用 `setImmediate(() => app.quit())` 重新退出。不能在 `close()` 的回调里直接 `app.quit()`：收尾若没有真正的异步等待，会在本次 `will-quit` 返回时的微任务里结束，此时 Electron 还没清掉「正在退出」标记，这次 `app.quit()` 被忽略、应用留在后台（Windows 实测）。测试替身 `desktop-harness.mjs` 的 `app.quit` 同步重发 `will-quit`，复现不了这一点。
- 页面调用不是身份边界：同页的其他插件代码也能调 `window.flower.extensions.invoke`；敏感操作由扩展在主进程核对。非 `gate` 的调用等工作台初始化且登录关卡开放，`gate` 的只等扩展激活（登录界面的提交靠它）。

### 4. Validation & Error Matrix

| 情况 | 结果 |
| --- | --- |
| 目录名不是合法 id、与清单 id 不一致、与内置重名、含链接或超限 | 该扩展只带 `error`，不加载，其他扩展照常 |
| `activate` 抛错、超时或没导出 | 撤销登记，`failure(id)` 有原因，「插件」页标红，页面部分不加载 |
| 页面调用名不合法或重复、工具名不合法或全名超过 64 字、缺说明或 `run`、重复工具、提示超字数 | 登记时抛错（在 `activate` 里即导致激活失败） |
| 系统不支持加密时 `secrets.set` | 抛「本机无法加密保存」 |
| 工具 `run` 抛错 | 按工具错误（`isError`）交回模型；运行已取消时原样抛出 |
| 调用未登记的页面方法或失败扩展的方法 | 页面收到「扩展「<id>」没有页面调用「<name>」」 |

### 5. Tests

- `testing/extension-host.test.mjs`：激活成功、抛错、超时与迟到登记、没导出；工具描述与结果转换（只保留文字、抛错转 `isError`）；页面调用与 `gate`；提示增减与撤销；存储与密钥加密；各项登记校验；`close` 调 `deactivate` 并清空。
- `testing/plugin-store.test.mjs`：`trusted` 与 `main`；`readBundledExtensions` 的各类出错；随包项列出、解析、协议读取、拒卸、保留 id、排在用户插件前。
- `testing/extensions-desktop.test.mjs`：真实 Main 与 worker 加载示例扩展——失败扩展标红、页面调用与密钥、工具走 AI 审核与审批卡（`server`/`serverLabel`）、「始终允许」按 `ext:<id>` 记住后不再问、系统提示进对话、只读档不提供。
- `testing/plugin-external.test.mjs`、`testing/ui-plugins.test.mjs`、`testing/plugin-kit.test.mjs`：页面侧安全启动仍加载、锁定与 `invoke`；「插件」页分组；示例检查与 `pack` 拒绝。
