# 官方插件：安装包外另下载的能力

## Scenario: 启用「Office 文档」时才下载大文件，断开可续、停用可删

### 1. Scope / Trigger

- 触发：改动 `official-plugins.mjs`、`download.mjs`、`components.json`、`desktop-update.mjs` 的 `releaseFetch`、`main.mjs` 的 `set-official-plugin` / `retry-official-plugin` / `remove-official-plugin`、`ui/plugins/flower-office`、「插件」页的「官方插件」一组，或企业策略的 `components`；新增一个要另外下载的能力。
- 为什么要 code-spec：下载并运行程序，来源、内容核对与启停分在主进程、界面与企业策略三处；任一处自己判断「装好了没有」，就会用到半个目录，或停用后 AI 仍能用。
- 为什么不做成用户插件包：包限 50 MB、只读会话不给 MCP 与插件工具、没有在线安装。为什么不叫连接器：同类产品里连接器指要登录的外部服务，留给以后。

### 2. Signatures

```js
officialPlugins = { "flower-office": ["office-view", "python"] }               // 插件 → 组件，组件可共用
// components.json：组件 id → { version, files: { "<平台>-<架构>": { name, size, sha256, disk, check: { "相对路径": 字节数 } } } }
createOfficialPlugins({ directory, catalog, source, fetcher?, disabled?, enabled, changed, log?, platform? })
  → { state(), sync(), retry(id), remove(id), paths(id) → { 组件 id: 目录 } | undefined, close() → Promise | undefined }
downloadFile({ path, size, digest, request, signal, progress, label })  // download.mjs，应用更新共用
// state().officialPlugins.<id> = { available, enabled, status: absent|downloading|installing|ready|failed, size, received, disk, versions: { 组件 id: 版本 }, error? }
// workbench.json：officialPlugins: { "flower-office"?: boolean }，没选过的不写
```

### 3. Contracts

- **id 带 `flower-` 前缀**：内置插件 id 不能与外部插件重名，新增一个常见名字（如 `office`）会让用户或企业已有的同名插件升级后加载失败，必装扩展则停在阻断页。
- **清单决定有没有**：`components.json` 没有本平台的全部组件时，插件不出现（`state()` 里没有它）；企业 `builtins.disabled` 同样去掉，界面另列为锁定。
- **启停以主进程为准**：先存 `workbench.json` 再 `sync()`。启用即开始下载，卡片上已写明大小，不再弹确认；停用立即停下，已收到的留在 `.part`，下次从断开处继续，停下不算失败。删除与启停排同一个队，删到一半又启用时先删完再重新下载。
- **装好才算有**：核对大小与 SHA-256 → 解到 `.staging-*` → 核对 `check` 里的关键文件 → 改名为 `<组件>-<版本>/`，改名是唯一的完成点。`paths()` 每次使用前重新核对关键文件（杀毒软件可能事后删掉其中的程序），不完整就当没有。
- **解压不传路径参数**：用系统自带的 `tar`，压缩包走标准输入、目标目录走工作目录。Windows 的 `tar.exe` 按系统代码页读参数，资料目录带生僻字时会失败；用 `tar` 是为了保住 Mac 的软链接与可执行权限。
- **一次只下一个组件**，每个限时 30 分钟，时限同时管住网络请求（连接不断、数据不来也会停）；启动后 15 秒再补下还缺的（企业默认启用、没下完、换了版本），失败留到下次启动或用户点「重新下载」。
- **重新发**：组件版本与摘要写在应用里，没有单独的更新通道与远程停用（技能另有，见 [技能单独更新](./official-skills.md)）。修好后换版本号重打、上传、换清单、发应用新版；用户更新应用后，启用中的插件在启动 15 秒后自动下新版并删旧版，没变的组件不重下。上游没变时版本后加「-2」。发过的文件不替换、不删除，旧应用还要用。卡片与诊断信息都写明组件版本。
- **清理**：只删 `.staging-*` 与「组件名-数字开头」的旧版本；删除已下载的文件要先停用，别的启用中的插件还要用的组件保留。
- **来源**：开源版为 GitHub 固定发行，企业为 `components.baseUrl`（https 目录、只认同源跳转）。内容由应用内置的 SHA-256 锁定，换地址换不了内容。`FLOWER_COMPONENTS`（`{ baseUrl, components, skillKey? }` 的文件路径，`skillKey` 为测试用的技能公钥）只在未打包与企业开发包里认。组件怎么打、什么时候填清单见 [看文档画面](./document-view.md)。
- **企业策略按接口版本拦**：`components` 与 `builtins` 里的 `flower-office` 都要求载荷接口 1.11（`policyFieldApi`、`policyBuiltinApi`），旧载荷不认识它们、启动会按策略无效退出。
- **界面**：卡片只建一次、原地更新；页面激活时还没有工作台状态，读 `ctx.state()` 要允许为空，否则整个「插件」页加载失败。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 连不上、服务器没有文件、下载超时 | `failed` 与中文原因，保留 `.part` |
| 摘要不符 | `failed`，删掉 `.part`，重试从头下 |
| 关键文件缺失或大小不对 | `failed`「组件内容不完整，可能被安全软件拦下了」，不留目录 |
| 磁盘空间不够（压缩包加解开后的大小） | 不开始下载，写明需要多少 |
| 启用中请求删除 | 「请先停用，再删除下载的文件。」 |

### 5. Tests Required

- `testing/official-plugins.test.mjs`：回环服务器上的启停、续传（含重启后）、摘要不符、404、关键文件不对与事后被删、旧版本清理不误删、平台与企业停用。
- `testing/official-plugins-desktop.test.mjs`：真实主进程的保存、重启保留、删除。
- `testing/ui-plugins.test.mjs`：没有状态时能打开、进度原地更新、失败重试与删除。
- `testing/verify-official-plugins-windows.mjs <EXE> <证据> <Playwright>`：EXE 的 `resources` 里要有 `flower-dev-package`；资料目录带代码页以外的字。Mac 未真机验证。
