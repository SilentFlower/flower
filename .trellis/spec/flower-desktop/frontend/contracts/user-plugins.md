# 用户插件：插件包、安装与加载

## Scenario: 用户自装的界面插件经插件协议加载，安装三步、可回滚

### 1. Scope / Trigger

- 触发：改动 `plugin-manifest.mjs`、`plugin-store.mjs`、`plugin-kit/`（作者手册、检查与打包命令、示例插件）、`flower-plugin-dev` skill、`main.mjs` 里的插件协议与插件 IPC、`preload.cjs` 的 `flower.plugins`、`ui/kernel/external.js`、`ui/kernel/plugins.js` 的外部插件部分、`index.html` 的 CSP、「插件」设置页的安装与卸载。
- 为什么要 code-spec：安装跨主进程（文件与入口文件）与页面（模块加载与激活结果）两层，旧版本何时删、启动时如何恢复、模块地址怎么换新，任一处走样就会丢掉可用的旧版或执行旧代码；插件代码与界面同一环境，安全提示与安全启动是用户唯一的护栏。设计见任务 `12-22-desktop-plugin-install` 的 `design.md`。

### 2. Signatures

```js
// flower-plugin.json（目录或 .flower-plugin 压缩包的根目录；整包外多一层文件夹也认）
{ id, name, version: "x.y.z", flower: "主.次", description?, publisher?, renderer?: "ui.mjs", styles?: ["ui.css"], themes?: [{ id, name?, tokens?: { light, dark }, css?, icons?: { 图标名: "<svg…>" } }], network?: [...], contributes?: {...} /* 见插件能力层 */ }
// 入口模块：export function activate(ctx) → 可选的收尾函数；须同步
// 主进程 IPC（preload: flower.plugins）
safe /* 首帧前同步取得 */; list() → { safe, notices, plugins: [{ id, name, version, stamp, enabled, manifest | error }] }; loading(on)
install() → 摘要（含 contributes 能力清单） | undefined; develop() → 摘要 | undefined; devtools(); commit(token); cancel(token); finalize(id); rollback(id) → 旧版信息 | undefined; uninstall(id); recover()
setEnabled(id, enabled); migrateDisabled(ids); config(id); setConfig(id, key, value); fetch(id, url, init) /* 后三项见插件能力层 */
// 页面
flowerPlugins.apiVersion; flowerPlugins.external({ id, name, version, enabled, load }) → { enabled, error? }; flowerPlugins.undefine(id); flowerPlugins.forget(id); legacyDisabled(); dropLegacy(ids)
ctx.styles.add(href) → 注销函数; ctx.plugins.{ safe(), choose(), install(摘要), discard(摘要), uninstall(id), recover() }
```

### 3. Contracts

- 接口版本：`plugin-manifest.mjs:pluginApiVersion` 与 `plugins.js:apiVersion` 同值，清单 `flower` 主版本须相同、次版本不高于宿主。1.0 起冻结（当前 1.1，只新增企业登录用的 `ctx.identity`、`identity` 事件与 `login` 视图）：`plugin-kit/api-<版本>.json` 是接口快照（后门不收，清单字段到 `contributes` 一层），`testing/plugin-api.test.mjs` 比对——少了即失败（改名先在次版本加新名、旧名告警，下个主版本才删），多了要升次版本另起快照，已发布快照按规范化 SHA-256 锁定；图标另记在只增不删的 `api-icons.json`，新增不升版本。以后才支持的字段（`process`、`permissions`）明确拒装并提示更新 Flower，不静默忽略；`main` 只给随安装包提供的扩展，用户插件带它拒装（见 [受信扩展](./trusted-extensions.md)）。外部插件 id 不能与 `ui/plugins/` 下的内置插件或随安装包提供的扩展重名。
- 存储：每次安装一个独立目录 `local-workbench/plugins/<id>/<install>/`（`install` 随机，同版本重装也不同）；`plugins.json` 是唯一入口，加载标记是 `.loading`（插件 id 不能以点开头，不会重名）。外部插件（已安装与开发中）的启用状态记在 `plugins.json` 的 `disabled`，主进程是唯一真源（技能、子代理、MCP 随它生效）；内置插件仍用页面的停用名单，随安装包提供的不能停用。升级前外部插件的停用记在页面名单里：页面每次启动先 `migrateDisabled(名单里未定义的 id)`，主进程只迁移一次（`migrated`），成功后页面从名单去掉；迁移写盘失败时名单留在页面、这些插件仍按停用算，下次再交。页面切换外部插件启停先写主进程，写成功才算切换；重新定义（升级、卸载失败恢复、开发重载）沿用页面已知的启停，不用旧的插件信息。入口文件内容坏了才按没有插件启动；读文件出错（如被占用）时本次不加载、不清理、拒绝安装与卸载，免得误删已装插件。
- 安装三步：`prepare` 解到 `.staging-*` 并校验 → `commit` 改名落盘、原安装挪进 `previous`，**不删旧目录** → 页面激活成功才 `finalize`（先改入口文件再删旧目录），激活失败（含出错原因为空）`rollback`（恢复 `previous`，新装的去掉记录）并重新定义旧版本；只有旧版本确实重新定义成功才提示「已保留」，确认或恢复写盘失败如实提示下次启动的结果。启动加载、安装、卸载与恢复在页面里串行。停用中的插件不执行代码，`commit` 后直接 `finalize`。启动时发现 `previous`（升级没确认完就退出）一律恢复旧版本并提示一次。写入口文件失败时安装回到原状。
- 模块地址 `flower-plugin://<id>/<stamp>/<path>`（包内路径逐段编码；文件名不收 `#` 与 `%`），`stamp` 是安装标识：浏览器模块表按地址缓存，只有地址变了才执行新代码，所以升级、重装、开发重载都必须换 `stamp`，不能用版本号。协议对当前或 `previous` 的标识取对应目录，其余标识取当前安装（首帧快照里的旧地址不 404，否则皮肤会回落 Flower）。
- 协议只读已登记插件目录里的普通文件：逐段 `lstat` 拒绝链接，解码后的段里不许再有 `/`，扩展名白名单定类型，带 `no-store`、`nosniff` 与 `Access-Control-Allow-Origin: *`（页面是 `file://`，跨源加载模块需要）。包内不收 `.asar` 文件（Electron 会把它当目录读）。
- CSP 只给 script/style/img/font/connect 加 `flower-plugin:`，不放开远程地址（远程接口与图片经 `ctx.fetch` 由主进程代发，见 [插件能力层](./plugin-capabilities.md)）；它不是权限边界——插件页面代码经 `window.flower` 能读写文件、执行命令、批准操作。安装确认框必须如实写明这一点并标「未验证」；只有样式表或皮肤时写明可能遮挡界面；带 `contributes`/`network` 时逐项列出技能、子代理、MCP 服务（本机程序单列并按危险操作确认）、网络地址、模型预填与配置项。
- 启动顺序：主进程在 `loadFile` 前读好插件索引、注册协议、判定安全启动；`plugins-list`、`plugins-loading` 是即时处理器（不等本机资料）。页面激活内置插件后 `external.js` 逐个定义外部插件（按 id，单个 5 秒，出错只标红自己），加载期间主进程留标记文件；全部结束后（含失败、安全启动、取列表出错）调用 `flowerTheme.settle()`。
- 安全启动：启动时标记文件还在（上次加载插件卡死或崩溃）即本次 `safe`：不加载外部插件、首帧不套带 `external` 标记的皮肤快照且不清它，「插件」页与提示给「重新加载插件」：主进程改回正常后在原页加载外部插件，不重新加载页面（右栏没保存的编辑不丢），暂存的插件皮肤登记后换回（期间换过皮肤则作废）。
- 外部插件经 `ctx.theme.register` 与清单登记的皮肤由内核加上 `external` 标记。插件样式表插在皮肤样式表（`link[data-skin]`）之前，皮肤始终最后生效。
- 激活须同步：返回 Promise 按加载失败处理；作用域释放后再登记的项立即撤下。升级与开发重载前记下当前皮肤，旧定义撤销（皮肤暂时回落 Flower）、新定义成功或回滚后换回。
- 开发中的插件：`plugins.json` 的 `dev` 记 `{ id, path }`，文件留在原文件夹不复制；只检查清单引用的文件（开发文件夹可能带着大量依赖，不整目录遍历）；监视文件夹（不算 `node_modules` 与点开头的文件），300 毫秒去抖后换新的 `dev-` 标识推送 `plugin-changed`，页面按插件合并只重载最新一次（重载失败期间记住选中的皮肤，恢复后换回）；文件夹不在或监视出错时每 2 秒查一次，回来后重新监视；确认框一律按带代码提示（之后改动直接生效）；与已安装插件 id 互斥；首次加载或之后出错都留在列表里继续监视，改好自动恢复；「移除」只去掉记录不删文件夹；开发者工具只在有开发中插件时能开。
- 作者工具：`plugin-kit/README.md` 是插件接口的唯一说明，skill 只做流程与验收清单并链到手册；`check`/`pack` 与安装共用 `plugin-manifest.mjs`（含大小写重名规则），检查包里全部 `.css`，图标规则与运行时一致，样式检查 `plugin-kit/lint.mjs` 与示例皮肤守卫共用，公开清单直接读工作台源码；插件自己的类名、ID、变量以插件 id 开头。新增扩展点要写进手册、`.agents` 与 `.claude` 两份 skill 保持一致（均由测试守住）。
- 卸载：先 `undefine`（离开确认可取消），主进程删除成功（同时清 `disabled`、撤下能力后删配置与数据目录）后才 `forget` 停用记录并清掉 `flower.plugin.<id>.*`；删除失败时按原启用状态重新定义（停用的仍不执行代码）。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 包里有越界或绝对路径、链接、加密项、`.asar`、大小写重名、超限（2000 个文件、50 MB、单文件 20 MB） | 拒装并说明原因，不留暂存 |
| 根目录（或唯一外层文件夹）里没有清单、清单不合格、入口或样式表缺失、接口版本不符、与内置插件或随安装包提供的扩展重名、带 `main` | 拒装并说明原因 |
| 插件正在升级（有 `previous`）时再装同一插件 | 拒绝「正在升级」 |
| 新版本入口模块出错或没导出 `activate` | 回滚到旧版本，「插件」页说明「已保留 x」；新装的不装 |
| 替换时插件页面有未保存修改且用户取消 | 不提交，放弃暂存，旧版本照常 |
| 升级提交后没确认就退出 | 下次启动恢复旧版本并提示 |
| 入口文件内容损坏 | 改名为 `plugins.json.bad`，按没有插件启动 |
| 入口文件读不了（被占用等） | 保留全部安装目录，本次不加载，安装与卸载拒绝并提示重启 |
| 新版本激活失败且恢复旧版本也写不进入口文件 | 提示两处原因与「重启后会恢复到 x」，不说「已保留」 |
| 启动时加载标记残留 | 本次安全启动 |

### 5. Tests

- 单测：`plugin-store.test.mjs`（清单、三步安装与回滚、启动恢复与清理、坏包、协议路径、加载标记、开发文件夹与监视）、`plugin-external.test.mjs`（内核外部插件、加载顺序、安全启动、升级回滚、开发重载；入口模块经 Node 模块钩子映射成测试源码）、`plugin-kit.test.mjs`（检查与打包、违规与误报、手册与 skill 守卫）、`theme.test.mjs`（`external` 标记、安全启动首帧）。
- Windows：`verify-plugins-windows.mjs` + `plugin-fixtures.mjs`（安装、首帧、升级与回滚、坏包、安全启动、卸载）；`verify-plugin-dev-windows.mjs`（开发模式与自动重载计时、`check`/`pack` 后安装）。均要求无 CSP 报错。
