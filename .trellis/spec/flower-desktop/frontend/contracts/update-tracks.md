---
applies_to: [apps/desktop/workbench/desktop-update.mjs, apps/desktop/workbench/changelog.mjs, apps/desktop/workbench/ui/updates.js, apps/desktop/scripts/changelog.mjs]
triggers: [更新渠道, 测试版, beta, 更新日志, 应用更新]
---

# 更新渠道与更新日志

## Scenario: 用户在稳定版与测试版之间切换，更新页按渠道说明每一版改了什么

### 1. Scope / Trigger

- 触发：改动 `desktop-update.mjs`、`changelog.mjs`、`ui/updates.js`、`scripts/changelog.mjs`、企业策略的 `update`，或更新清单、更新日志的格式与地址。发布流程见 [开源发版](../public-release.md)。

### 2. 两个词不能混

- **产品线 `channel`**（`stable` / `qa` / `enterprise`）写在包内标记里，更新器、便携安装、启动器、企业组包与发布器都核对它，决定「这是谁的包」。
- **更新渠道 `track`**（`stable` / `beta`）是用户的选择，只决定读哪份清单。测试版与稳定版是**同一个包**，标记都是 `stable`。
- 不要给测试版新增产品线：旧启动器会拒绝它，转正还得重新打包，测过的就不是发出去的那一份。

### 3. Signatures

- `desktopUpdateChannel(config)`：在原返回值上带 `changelog`（稳定清单同目录的 `flower-desktop-changelog.json`）与可选 `beta`。没有 `beta` 时没有渠道可选，其余行为不变。
- 更新器：`state()` 带 `track`、`tracks?`、`checkedAt`、`ahead?`、`returning?`；`setTrack(track, returning?)` 切换，`returning` 为换到稳定版后马上备好更低的稳定版；`returnToStable()` 是已经在稳定版渠道时装回。IPC `set-update-track(track, returning?)`、`return-to-stable`、`desktop-changelog({ since?, notes? })` → `{ pending?, history, latest, updated? }`，`latest.behind` 为当前版本比稳定版新。
- 给人看的版本：状态的 `currentLabel`、`label`、`ahead`，日志视图每版的 `label` 与 `pending.from`、`pending.to`；`version`、`currentVersion` 仍是包里的写法，只用来比较和找文件。写法见 [开源发版](../public-release.md)。
- `versionLabel(version, stable)`、`parseLabel(label)`、`sameRelease(left, right)` 在 `desktop-version.mjs`，页面不自己拼版本。
- 说明写法 `release-notes/<版本>.txt`（文件名如 `0.2.0-beta.1.txt`）：首行日期 `YYYY-MM-DD`；`新功能`、`改进`、`修复`、`仅测试版` 单独成行作分组标题，其后每行一条。没有分组标题的旧文件照样能读。
- 日志文件：`{ product, versions: [{ version, date?, stable, notes }] }`，新的在前，上限 1 MB。解析与合并只在 `workbench/changelog.mjs`；Python 发布器与企业脚本通过 `scripts/changelog.mjs` 调用，不另写解析。

### 4. Contracts

- **切换一次同步完成**：写 `update-track.json` → 删两个渠道的回执 → 作废进行中的恢复、检查与下载，中间没有 `await`。这样切换后立刻退出，也不会装上旧渠道已安排的包。写失败时什么都不变。
- 恢复、检查、下载每次异步返回后先核对自己那次操作是否仍有效，已作废的不写状态、不写回执。
- **回执按渠道分文件**：稳定版 `ready.json`（格式不变），测试版 `ready-beta.json`。同一资料目录里打开旧版应用时，它只认 `ready.json`，不会装上测试版。
- 切换时不删已下载的压缩包：下一次检查发现候选不同才清掉，两个渠道恰好是同一版时不用重下。
- **点「稳定版」就是要换回去**：当前版本比稳定版新时先确认，确认后换渠道并直接下载稳定版，取消则留在测试版。不要做成「先切渠道、再另点一次装回」，选项跳了而程序没变会被当成没切成功；也不给「等它追上」的第三个选项，不想换点取消即可。
- **不自动降级**：没经过这次确认的（备好后没重启就关了应用、AI 代改设置、没取到线上日志、旧版本切过来的），留在当前版本，写明「现在仍是测试版 X，稳定版是 Y」并给「装回稳定版」。
- **换版一定由用户点「重启并装回」**：备好后停在 `ready`，走普通的 `restart()`。不能下载完就重启：几分钟里用户可能已经开始新任务或正在退出。
- 换渠道时带的 `returning` 只对那一次切换有效：等待期间又换了渠道就作废，否则会在另一个渠道上收低版本。
- 更低的版本只在候选带 `returning` 时放行，这个标记由更新器在用户要求时加上，清单里带不进来；带了它就只收更低的。候选带它时不写回执、不能安排退出时安装，重新打开应用就作废。
- **Windows 装回不能走启动器的更新助手**：`PortableLauncher.cs` 的 `ApplyUpdate` 只收更高的版本，启动器又只在安装时放下、更新换不掉。做法是应用自己先写 `previous.txt`、再写 `current.txt`，用 `app.relaunch` 等本进程退出后打开启动器；稳定版起不来时，启动器按 `previous.txt` 换回来。Mac 照旧用换版脚本。
- **测试版写的资料，当时的稳定版必须能打开**：装回不备份、不恢复，全靠这一条。发测试版前跑 `node testing/verify-return-data.mjs <当前稳定版标签>`；确实要改成旧版读不了的格式时，那次改动自己带上装回的处理办法。
- **旧版本自动清理**（`prunePortableVersions`，仅 Windows，每个约 570 MB）：检查有结果后在后台清。留正在运行的、`previous.txt` 指向的和备好待装的；读不出 `previous.txt` 就不清。放新版本（`stage`）前等它结束。还在运行的靠主程序能不能写来认：Windows 上运行中的程序不挡目录改名（实测）。
- 换版失败的原因（`last-update-error.txt`）读出后留到用户重试或换渠道：启动后 1.5 秒会自动检查，不能被它盖掉。
- **重新检查时版面不动**：说明与「上次检查」留着上次的，按钮写「正在检查…」至少 600 毫秒；换了渠道或上次出错的不留。Mac 原生更新的状态没有 `track`，界面取值前要先判断有没有上次结果。
- **清单 404 不撤掉已备好的更新**：发布器换清单时会短暂取不到，这时保留回执、缓存与「退出时安装」的安排；没有已备好的才按「还没有发布」处理。
- 状态里的 `log` 是本次运行收下线上日志的次数。日志可能比清单晚到，页面靠它重取；不要只按版本号判断要不要重取。
- 日志里还没有新版本时用清单的说明。稳定清单的说明已经合并过中间的测试版，不能再与本机日志里那几版合并。
- **哪一版算测试版**只看日志里该版本的 `stable`：为 `false` 才标。没有记录或没取到日志时不标，版本写成 `1.0.0 (2)`，既不冒充稳定版，也不把正式版标错。侧栏、更新页、诊断共用 `updateState().beta`。
- 日志取不到、格式不对、超过上限时保留已有内容，不影响检查更新。在线内容覆盖随包内容；企业版不带随包日志，免得混进开源版的说明：企业没发布过日志时，更新页就没有「更新记录」。
- **日志里有的版本一定发到过测试版**：发布器先切换测试版清单、再登记日志，转正只认日志里有的版本。
- 一个号只有一个转正的包：`addEntry` 拒绝登记已经转正过的号的别的包，`promoteEntry` 只转这个号最新的测试版；重跑已经转过的照常。发布脚本要在传文件、换清单之前先试登记一次。
- 稳定版的说明合并它与上一个稳定版之间的全部改动，去掉「仅测试版」；测试版按每一版显示。
- 日志与说明只作文字显示（`textContent`），不解析 HTML。
- 企业策略 `update.betaManifestUrl`（接口 1.11 起）可选，规则同 `manifestUrl` 且不能与它相同；没写就没有渠道选择。

### 5. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 正在安装时切换 | 报「正在安装更新，稍后再切换。」，不变 |
| 设置文件损坏、写着 `beta` 但当前没有测试版地址 | 按稳定版 |
| 下载途中切换 | 中止下载，按新渠道重新检查 |
| 已安排退出时安装，切换后立刻退出 | 不安装 |
| 用着更新的测试版时换回稳定版 | 先确认；确认后下载稳定版，备好等用户重启。取消时渠道不变、不下载 |
| 在测试版渠道、没有渠道可选、还没查过或稳定版不比当前低时装回 | 报「现在不需要装回稳定版。」 |
| 装回下载途中换渠道、备好后主动退出 | 作废，仍是当前版本 |
| 有任务在跑时重启装回 | 报「有任务正在处理…」，备好的留着 |
| Mac 装回 0.1.x | 旧版从钥匙串读密钥，要重新登录、重填模型 Key 与 MCP 密钥，确认框里先说明 |
| 开源 Mac | 没有渠道选择；原生更新器不带日志，主进程启动后和每 4 小时另取一次，用来认出测试版；手动 DMG 写明不会自动更新，并给出下载页面 |

### 6. Tests Required

- `testing/desktop-update.test.mjs`：切换、下载中切换、恢复途中切换、写失败、回执分文件、同版本不重下、`ahead`、装回稳定版、失败原因留住、旧版本清理的时机。
- `testing/portable-update-install.test.mjs`、`testing/mac-update-install.test.mjs`：平时拒绝更低的版本，带标记只收更低的；Windows 的指针顺序与重新打开；旧版本清理的去留与断点。
- `testing/changelog.test.mjs`：新旧写法、合并、略去「仅测试版」、跨版本区间、测试版判断。
- `testing/updates-ui.test.mjs`：更新页各状态、切换确认、日志弹窗。
- Windows：`testing/verify-update-tracks-windows.mjs` 用三个 QA 包（0.0.1 用当前稳定版的源码打）走「稳定 → 测试 → 换回稳定 → 再升测试 → 稳定追上」，核对换回后立刻退出不会装上测试版、取消不变、备好没重启时仍可装回、装回后的指针与资料、稳定版起不来时启动器自己换回。
