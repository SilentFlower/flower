# 技术方案设计：测试版装回稳定版

## 1. 现有约束与真实锚点

- `workbench/desktop-update.mjs` `createDesktopUpdater`：`check()` 用 `newerVersion(candidate.version, version)` 判断有没有更新，清单更低时进 `current` 并给 `ahead`；`setTrack` 同步切换渠道；`restart()`/`onQuit()` 在退出时交给 `startInstall`。恢复回执（`init`）也只认更高的版本。
- `workbench/portable-update-install.mjs`：`checkCandidate` 要求更高版本；`stagePortableVersion` 解压核对到 `versions/<版本>`；`startPortableUpdate` 以 `--flower-apply-update` 启动根目录的启动器。
- **`scripts/PortableLauncher.cs` 的 `ApplyUpdate` 拒绝 `to <= from`，启动器只在安装时放下、更新不会换它**：已装出去的电脑不能靠改启动器解决。`LaunchCurrent`（平常打开）不比较版本，只按 `current.txt` 启动；启动失败且有不同的 `previous.txt` 时自动换回上一版。
- `workbench/mac-update-install.mjs`：`checkCandidate` 同样要求更高版本；`macSwapScript` 不看版本，由正在运行的这一版写出来执行。
- `main.mjs` 的 `will-quit`：资料写完后调 `desktopUpdater.onQuit()`，最后 `app.exit(0)`。单实例锁在退出后才释放。
- 企业清单与包的版本是企业自己的号，核对频道与应用标识的规则不变。
- 实测（2026-12-30，WSL 真实主进程与工作进程、虚构对话）：新版写的对话与设置，0.1.32 能列出、读出并继续聊，再由新版打开正常。各资料文件的格式版本号在 0.1.32 与 0.2.0-beta.2 之间没有变化。

## 2. 方案对比

| 维度 | A：最简（推荐） | B：照 Cindy 做备份与恢复 |
| --- | --- | --- |
| 思路 | 复用现有下载、核对、换版；只在用户明确要求时放行低版本 | 另加升级前备份、退回时恢复、封存与找回 |
| 改动 | 更新器、两份安装模块、更新页、一个往返核对脚本 | 另加备份存储、资料裁剪、恢复界面、找回工具 |
| 取舍 | ✅ 旧版读得了新版资料，消息一条不丢 | ❌ 我们没有会迁移的数据库，备份恢复反而会丢掉测试期间的消息 |

## 3. 精确契约

- 更新器新增 `returnToStable()`：只在 `track === "stable"`、`ahead` 有值、没有安装进行中时可用，`busy()` 时报「有任务正在处理」。它按稳定清单重新取候选（必须低于当前版本，否则按普通检查处理），下载、暂存，完成后停在 `ready`，由用户再点一次「重启并装回」走现有的 `restart()`。状态另带 `returning: true`，页面据此换文案。**为什么不下载完就重启**：下载要几分钟，期间用户可能已经开始新任务或正在退出；停在 `ready` 就能沿用 `restart()` 的忙时检查与关窗确认，主动退出也不会变成安装。
- **不写回执、不能安排「退出时安装」**：候选带 `returning` 时 `saveReceipt()` 直接返回、`schedule()` 报错，交接失败也不写。退回是一次性的操作，中途退出应用就作废，下次启动仍是当前版本。
- 取消重启（关窗确认里点取消）回到 `ready`，可以再点；切换渠道照旧全部作废。
- 每 4 小时的自动检查遇到已备好的退回候选、且稳定清单没换时保持 `ready`；下载中的退回与普通检查共用 `checking`，不会互相打断。
- **失败原因留得住**：`installFailure` 现在会被启动后 1.5 秒的自动检查盖掉。改为当前版本不低于清单时也带着它，直到用户重试或切换渠道。
- 放行标记是候选上的 `returning`：由更新器在用户要求时加上（`candidateOf` 逐项取清单字段，清单里带不进来），随候选传给 `stage` 与 `startInstall`，不写盘。`checkCandidate` 见到它时要求候选**严格低于**当前版本，其余核对不变。
- Windows 退回不经 `--flower-apply-update`：`startPortableUpdate` 见到标记时复核目录后，按启动器同样的顺序原子写 `previous.txt`（当前版本）、`current.txt`（稳定版），再由 `app.relaunch({ execPath: <根目录启动器>, args: ["--user-data-dir=…"] })` 等本进程退出后打开启动器。`relaunch` 由主进程注入，模块仍可单测。
- Mac 沿用 `macSwapScript`，只放宽 `checkCandidate`。
- IPC `return-to-stable`，preload `returnToStable()`；不新增持久化文件、不改清单与更新日志格式、不改策略。
- 更新页：`ahead` 有值时说明改为两句「现在仍是测试版 X，稳定版是 Y。可以现在装回，也可以继续用，等稳定版追上后自动按稳定版更新。」加按钮「装回稳定版 Y」。切到测试版的确认文案同步改掉「换回后先继续用手上这一版」。
- 当前版本已经转正（日志 `stable` 为真）却比稳定清单新时（撤回稳定版的少见情况），说明不写「测试版」。

## 4. 并发、超时与失败回滚

- 下载与暂存期间切换渠道、普通检查、退出：用现有 `operation` 作废，回到原状态；同一时间只有一个 `checking`。
- 下载断点续传、12 分钟超时、摘要与逐文件核对沿用。
- Windows：写 `previous.txt` 后写 `current.txt` 前中断，仍启动当前版本；写完 `current.txt` 后没能重启，用户自己打开就是稳定版。稳定版 1.5 秒内异常退出时，启动器按 `previous.txt` 换回测试版并在更新页说明。
- Mac：换版脚本第二次改名失败会还原，与普通更新相同。
- 退回后稳定版读 `update-track.json` 为 `stable`，清单与自己同版，不会再升回去。

## 5. 真实行为验证计划

- `desktop-update.test.mjs`：没点时不下载；点后下载、暂存、安装的参数；忙时、已切走、候选不低于当前时拒绝；中途退出不留回执；失败留在原版并可重试。
- `portable-update-install.test.mjs`、`mac-update-install.test.mjs`：不带标记仍拒绝低版本；带标记拒绝更高与相同版本；指针写入顺序与中断后的状态。
- `updates-ui.test.mjs`：说明、按钮、确认、进度与失败文案。
- 新脚本 `testing/verify-return-data.mjs <稳定版源码目录>`：新版写、旧版读并续聊、新版再读；写进 `public-release.md` 的发测试版前检查。
- Windows 真机：扩展 `verify-update-tracks-windows.mjs`：补上真实的稳定版清单与 ZIP（现在请求稳定版会 404），从根目录启动器打开（现在直接打开版本目录里的程序），走「稳定 → 测试 → 装回稳定 → 再升测试」，核对重启后的实际进程、两个指针与资料目录；启动器用旧的 0.1.32 那份。
- Mac 真机：Mac mini 走一次换版，核对登录、模型 Key 与 MCP 密钥要重填的提示和实际一致。
- 写后跑一次 `ftl red-team --mode diff`（安装与回退属高风险）。

## 6. 写前审查记录（`rt-my9p9epk-ee3297`，1 轮）

结论 `REVISE`，4 项 P1、1 项 P2 全部采纳并写进上文：取消后候选进普通流程、下载完自动重启的竞态、失败原因被自动检查盖掉、Mac 影响的不止登录、Windows 验收缺稳定版制品。审查同时确认：旧启动器按指针能打开低版本；`app.relaunch` 等本进程退出后才启动，与单实例锁不冲突；退回后不会自己又升回测试版；不做备份恢复是合理的。作业以退出码 13 结束，是审查期间主会话改了一个测试文件，不是审查改了文件。
