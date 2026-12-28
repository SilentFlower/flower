# 技术设计：稳定版与测试版两个更新渠道，更新页与更新日志重做

## 1. 现有约束与真实锚点

- 包内标记 `flower-desktop-build.json` 的 `channel` 是**产品线**（`stable` / `qa` / `enterprise`），更新器（`desktop-update.mjs` `candidateOf`）、便携安装（`portable-update-install.mjs` `verifyIdentity`）、启动器（`PortableLauncher.cs`）、企业组包（`package-enterprise.mjs`）、发布器（`publish-desktop.py` `validate`）都核对它。
- 因此测试版**不能**写成新的 `channel`：启动器会拒绝，转正也得重新打包。测试版与稳定版是同一个包，差别只在「应用读哪一份更新清单」。
- 旧客户端（0.1.30 及以前）只读 `flower-desktop-stable/flower-desktop-update.json`，清单上限 32 KB、`notes` 上限 4000 字、多余字段忽略。
- 版本号三段数字（企业另有 `-N`），三处比较不动。
- 设置要在启动后 1.5 秒的首次检查前读到，不能放 `workbench.json`（页面就绪后才读）。
- 插件接口 1.11 还没有随正式版发布，企业策略新增字段沿用 1.11。

## 2. 方案取舍

| | A：读哪份清单由设置决定（采用） | B：新增 `beta` 产品线 |
| --- | --- | --- |
| 包 | 同一个，转正只是把它登记到稳定清单 | 两种包，转正要重打，测过的不是发出去的 |
| 要改的核对点 | 只有更新器与发布器 | 启动器、安装器、便携安装、企业组包全部要改，旧启动器装不了测试版 |
| 结论 | ✅ | ❌ |

用词：代码里产品线仍叫 `channel`，用户选的叫 `track`（`stable` / `beta`）；界面只说「更新渠道」。

## 3. 契约

### 3.1 频道配置（`desktop-update.mjs`）

- `desktopUpdateChannel(config)` 在原返回值上加：
  - `beta?: URL`：测试版清单。开源固定为 `…/flower-desktop-beta/flower-desktop-update.json`；QA 为同一回环地址的 `/beta/flower-desktop-update.json`；企业取策略 `update.betaManifestUrl`，没写就没有。
  - `changelog: URL`：更新日志，与稳定清单同目录的 `flower-desktop-changelog.json`。
- 没有 `beta` 时行为与现在完全相同，界面不显示渠道选择。
- 企业策略：`update.betaManifestUrl` 可选，规则同 `manifestUrl`，且不能与它相同；`policyFieldApi["update.betaManifestUrl"] = "1.11"`。Mac 企业包按同样规则读测试版目录下按芯片命名的清单。
- 开源 Mac（Squirrel 与手动 DMG）没有渠道选择；更新页给出版本页链接。

### 3.2 更新器（`createDesktopUpdater`）

- 新增 `trackFile`（`<资料目录>/local-workbench/update-track.json`，内容 `{ "track": "beta" }`）。缺失、损坏、当前没有 `beta` 都按 `stable`。
- `state()` 增加：`track`、`tracks`（有得选时为 `["stable","beta"]`）、`checkedAt`、`ahead`（当前版本比所选渠道最新的还新时为该渠道的版本号）。
- 新增 `setTrack(track)`：
  1. 正在安装（`restart`）时报「正在安装更新，稍后再切换。」；值不对报错；没变直接返回。
  2. **一次同步完成切换**：写 `trackFile`（临时文件再改名）→ 删两个渠道的回执 → 清掉 `prepared`、`scheduled`、`current`、`received`，中止进行中的恢复、检查与下载。写失败时什么都不变并报错。全程没有异步间隙，切换后立刻退出，磁盘与内存都已是新渠道，也不会安装旧渠道的包。
  3. 等启动恢复（`init`）与旧检查收尾，再按新渠道检查。恢复与检查每次异步返回后、写状态前核对自己那一次操作是否仍有效，已作废的不写。
- **回执按渠道分文件**：稳定版仍是 `ready.json`（格式不变），测试版写 `ready-beta.json`。同一资料目录里打开旧版应用时，旧版只认 `ready.json`，不会恢复出测试版更新。
- 已下载的压缩包不在切换时删，由下一次检查按「与新候选不同就清掉」处理：两个渠道是同一版本时不用重新下载。
- 不降级：沿用 `newerVersion`，清单比当前旧就是「没有更新」，只多给 `ahead` 供界面说明。

### 3.3 更新日志（新文件 `workbench/changelog.mjs`，纯函数，打包脚本、发布脚本与 Main 共用）

- 写法（`release-notes/<版本>.txt`）：第一行可写日期 `2026-12-28`；`新功能`、`改进`、`修复`、`仅测试版` 单独成行作分组标题，其后每行一条，「短标题：说明」。没有分组标题的旧写法：以「修复」开头的归「修复」，其余归「更新」。
- `仅测试版`：只影响测试版用户的改动（如修复上一个测试版才有的问题），合并成稳定版日志时略去。
- 数据文件 `flower-desktop-changelog.json`：`{ product, versions: [{ version, date?, stable, notes }] }`，新的在前，放在稳定固定发行页，两个渠道读同一份；上限 1 MB。
- `parseNotes(text)`、`mergeNotes(entries)`（同类合并、去掉 `仅测试版`，给稳定清单的 `notes` 与界面用）、`changelogView({ entries, current, target, track })` → `{ pending, history }`：
  - 测试版：每一版一项。
  - 稳定版：只列发过稳定版的版本，每一项合并它与上一个稳定版之间的全部改动。
- 打包时把 `release-notes/` 里不高于本版本的内容生成 `workbench/changelog.json` 放进应用，断网也能看当前与历史版本。
- 应用每次检查更新后另取一次在线日志，失败不影响更新；取到的缓存在 `updates/changelog.json`。在线内容覆盖随包内容。
- **当前是不是测试版**：在线日志里当前版本的 `stable` 为 `false` 才是；没有记录、没取到时不标。界面版本号、更新页与诊断信息共用这一个判断。

### 3.4 接口

- preload：`setUpdateTrack(track)`、`desktopChangelog()` → `{ pending?, history }`；`desktopUpdate` 状态按 3.2 增加字段，另有 `beta: true`（当前是测试版）与 `changelog: true`（日志有更新，界面重取）。
- `diagnostics()`：渠道一行写「稳定版 / 测试版」与当前版本是否测试版。

### 3.5 发布

- **打标签 `flower-desktop-vX.Y.Z`** → 构建验收不变 → 版本页发成**预发布**（不占「最新版」）→ 推进 `flower-desktop-beta` 的清单 → 日志加一项 `stable: false`。
- **打标签 `flower-desktop-promote-vX.Y.Z`**（或 `workflow_dispatch`）→ 新工作流 `desktop-promote.yml` 从版本页取原制品、核对摘要 → 上传到 `flower-desktop-stable` → 切换稳定清单（`notes` 换成合并后的日志，4000 字内按整行截断）→ 日志把该版本标为 `stable: true` → 版本页取消预发布并标为最新。
  - 用标签触发是因为 `workflow_dispatch` 要求工作流已在默认分支上，日常在 `v2` 发版。
- 两个工作流用同一个并发组，日志文件不会被同时改写。所有版本都先经过测试版清单，所以测试版不会落后于稳定版；「直接发稳定版」就是打完第一个标签、构建完成后马上打第二个。
- 线上还没有日志文件时，由 `release-notes/` 生成，不高于当前稳定版的都标 `stable: true`。
- **转正前置条件**：日志里已有该版本，且测试版清单的版本不低于它（正好是它时摘要也要一致），否则拒绝并提示先重跑测试版发布。重跑测试版发布不会把已转正的版本改回测试版。
- 发布器只切换清单，不改制品；清单与日志沿用「先上传校验、再改名、保留 `.previous`」。正式日志缺失而 `.previous` 还在，说明上次改名中断：读 `.previous`，两者都没有才首次生成，否则会把没转正的版本误标成稳定版。
- 日志的增补、转正与合并由 `scripts/changelog.mjs` 命令行完成（调 `workbench/changelog.mjs`），Python 发布器调用它，企业发布脚本也可用，不写两份解析。
- 安装包上架（`installer/publish.py`、`desktop-installers.yml`）放开「不能是预发布」的限制。
- `RELEASE_TARGET=all`（目前没启用）：Mac 清单里写死了稳定目录，测试版只推进 Windows，转正时推进全部。

### 3.6 界面

- `mountUpdate` 从 `conversation-actions.js` 移到新文件 `ui/updates.js` 与 `ui/updates.css`。
- 更新页：① 当前版本卡（版本、测试版标记、一句状态、上次检查时间、进度、操作按钮）；② 新版本卡（版本、日期、大小、前几条要点、查看全部）；③ 更新渠道（稳定版 / 测试版两个选项，各写一句说明与该渠道当前版本）；④ 更新记录（最近几版，点开看）。
- 切到测试版前确认一次；切回稳定版且当前更新时，说明「会留在当前版本，等稳定版超过它再更新」。
- 更新日志弹窗：两处入口共用。顶部写从哪版到哪版；跳过几版时有「全部」与各版本的切换；正文按新功能 / 改进 / 修复分组；没有内容时写明原因并能重试。
- 侧栏提醒的卡片与进度不改，只把「查看更新公告」接到新弹窗。

## 4. 并发、超时与失败

- 切换与检查、下载、暂存：中止信号传到下载与解包；`setTrack` 等旧检查收尾后才开始新的，不会有两个检查同时写缓存。
- 已暂存到 `versions/<版本>/` 的旧渠道版本目录不删：启动指针没指向它，之后同版本可直接复用。
- 日志取不到、格式不对、超过上限：保留已有的，不影响检查更新；界面用随包内容。
- 日志与说明只作文字显示（`textContent`），不解析 HTML。
- 发布中断：同一标签重跑；转正的合并结果只由日志与版本号决定，重跑得到同样的字节。
- 测试版清单还没有（首次发布前）：404 按「尚未发布」处理，页面写「测试版还没有发布」；QA 包的测试版清单同样如此，稳定清单仍按错误处理。

## 5. 验证

- `desktop-update.test.mjs`：两份清单切换；下载中切换；就绪并已安排退出安装时切换后退出不安装；启动恢复途中切换；写设置失败时不变；两个渠道的回执互不影响；同版本不重下；`ahead`；没有 `beta` 时状态不变。
- `changelog.test.mjs`：新旧写法解析、合并、`仅测试版` 略去、跨版本区间、4000 字截断、随包与在线合并、测试版判断。
- `test_desktop_release.py`：打标签只推进测试版且版本页为预发布；转正字节一致、清单说明为合并结果；拒绝降级；中断重跑；测试版没发布完时拒绝转正；日志改名中断后从 `.previous` 接着；首次生成日志。
- `enterprise-policy.test.mjs`、`package-enterprise.test.mjs`：新字段与载荷接口要求。
- `ui-plugins.test.mjs`：更新页各状态、切换确认、日志弹窗切版本、插件外壳里零件位置。
- Windows 真机：QA 包走「稳定 → 测试 → 切回 → 稳定追上」，另核对旧版 0.1.30 的更新器能读新的稳定清单。
- 写后红队 `--mode diff` 一轮。

## 6. 不在本仓库

企业发布脚本（测试版目录、转正、日志）在企业仓库改，等带这套功能的开源版发布后一起升级。

## 7. 写前评审

2026-12-28 只读红队一轮（`rt-my763bsv-a80be6`，REVISE）：5 条 P1、1 条 P2 全部采纳，已并入上文。落法与建议不同的有两处：切换改为同步写盘，不需要让退出流程等待；回执按渠道分文件名，不加渠道字段与新版本格式。

## 8. 写后评审

2026-12-28 第一轮（`rt-my76w3g5-c1e9d1`，REVISE）：3 条 P1、2 条 P2 全部采纳。改动：先切换测试版清单再登记日志；清单短暂 404 时保留已备好的更新；日志晚到时页面重取；清单说明不与本机日志重复合并；手动 Mac 包写明不会自动更新并给出下载页面。

第二轮（`rt-my7757ue-ab4db5`，只复核修补，REVISE）：2 条 P1 全部采纳。发布时发现上一个测试版没登记日志就一并补上；清单说明去重只略过上一个稳定版之后的测试版。各有回归用例，两轮已满，不再追加。
