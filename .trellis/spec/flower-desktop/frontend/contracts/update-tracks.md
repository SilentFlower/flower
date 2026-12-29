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
- 更新器：`state()` 带 `track`、`tracks?`、`checkedAt`、`ahead?`；`setTrack(track)` 切换。IPC `set-update-track`、`desktop-changelog({ since?, notes? })` → `{ pending?, history, latest, updated? }`。
- 给人看的版本：状态的 `currentLabel`、`label`、`ahead`，日志视图每版的 `label` 与 `pending.from`、`pending.to`；`version`、`currentVersion` 仍是包里的写法，只用来比较和找文件。写法见 [开源发版](../public-release.md)。
- `versionLabel(version, stable)`、`parseLabel(label)`、`sameRelease(left, right)` 在 `desktop-version.mjs`，页面不自己拼版本。
- 说明写法 `release-notes/<版本>.txt`（文件名如 `0.2.0-beta.1.txt`）：首行日期 `YYYY-MM-DD`；`新功能`、`改进`、`修复`、`仅测试版` 单独成行作分组标题，其后每行一条。没有分组标题的旧文件照样能读。
- 日志文件：`{ product, versions: [{ version, date?, stable, notes }] }`，新的在前，上限 1 MB。解析与合并只在 `workbench/changelog.mjs`；Python 发布器与企业脚本通过 `scripts/changelog.mjs` 调用，不另写解析。

### 4. Contracts

- **切换一次同步完成**：写 `update-track.json` → 删两个渠道的回执 → 作废进行中的恢复、检查与下载，中间没有 `await`。这样切换后立刻退出，也不会装上旧渠道已安排的包。写失败时什么都不变。
- 恢复、检查、下载每次异步返回后先核对自己那次操作是否仍有效，已作废的不写状态、不写回执。
- **回执按渠道分文件**：稳定版 `ready.json`（格式不变），测试版 `ready-beta.json`。同一资料目录里打开旧版应用时，它只认 `ready.json`，不会装上测试版。
- 切换时不删已下载的压缩包：下一次检查发现候选不同才清掉，两个渠道恰好是同一版时不用重下。
- **不降级**：换回稳定版后，当前版本比稳定版新就留在原版，只给 `ahead`，界面写「先继续用，稳定版出了更高的版本会自动换过去」。换渠道随时可以，说法不能让人以为回不去。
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
| 换回稳定版，当前更新 | 留在当前版本，写明稳定版是哪一版 |
| 开源 Mac | 没有渠道选择；原生更新器不带日志，主进程启动后和每 4 小时另取一次，用来认出测试版；手动 DMG 写明不会自动更新，并给出下载页面 |

### 6. Tests Required

- `testing/desktop-update.test.mjs`：切换、下载中切换、恢复途中切换、写失败、回执分文件、同版本不重下、`ahead`。
- `testing/changelog.test.mjs`：新旧写法、合并、略去「仅测试版」、跨版本区间、测试版判断。
- `testing/updates-ui.test.mjs`：更新页各状态、切换确认、日志弹窗。
- Windows：`testing/verify-update-tracks-windows.mjs` 用三个 QA 包走「稳定 → 测试 → 切回 → 稳定追上」，并核对换回后立刻退出不会装上测试版。
