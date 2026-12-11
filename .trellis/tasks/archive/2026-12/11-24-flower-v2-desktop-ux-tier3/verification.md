# 第三档实施验证

## 本地证据

| 验收范围 | 结果与证据 |
| --- | --- |
| 首发建会话 | 真实 Main、preload、Node worker 与回环模型覆盖选目录和附件、旧空会话、并发仅接受一次、错误后重试、标题更新、重启恢复已经接受的任务与回收未发送的副本。定向日志 `/tmp/flower-first-session.uyy0Hn`，源码浏览器截图 `/tmp/flower-first-browser.qXJEWG/`。 |
| 本轮文件变更与撤销 | 非 Git 合成工作区验证真实产物、写入后模型失败与重启回读。本轮账本按会话和请求核对，后续手改、额外文件及链接替换均保护。只读拒绝，用户取消保留文件，明确同意后移入恢复目录。变更卡和交付卡在 1282 像素同宽 500，660 像素同步收缩。深浅截图、键盘和几何记录 `/tmp/flower-turn-changes-visual.Ms7ryC/`。 |
| 编辑重发、回到此处、分叉 | 集成测试覆盖已结束请求切点、预览期间变化拒绝、保留原历史及附件、派生附件归属、实际传给模型的前缀、选择撤销后续文件和重启。分叉和回退本身不触发历史工具。测试 `apps/desktop/testing/conversation-tier3.test.mjs`。 |
| 结构化提问 | 真实 pi 经本机网关验证单选、多选、跳过、切换会话、错会话和迟到回答拒绝、取消和断进程。等待中只在回复头显示「待回答」，问题卡使用「选择答案」与问号气泡。深浅截图 `/tmp/flower-tier3-question.D8vESP/`。 |
| 导出及分享 | Main 原生保存与剪贴板调用在隔离替身验证。集成回归以第一轮回复、第二轮提问为例，核对未选文本排除和顺序。另覆盖插话、旧原文、无效消息 ID 及安全 HTML。Chromium 生成真实 PNG，深浅截图和图片 `/tmp/flower-tier3-ui.fWN2mK/`。 |
| 应用更新（旧方案） | Main 曾通过真实回环 HTTP 下载并保存合成 ZIP，校验版本、字节数和 SHA-256。修正后的自动安装证据见下方「自动更新修订」。 |

- 根构建与类型检查通过。全仓测试 806 项通过，2 项仅 Windows 执行的测试在 Linux 跳过。完整日志 `/tmp/flower-tier3-full.cYiIJc`。
- Desktop Biome 与 `git diff --check` 通过。覆盖首发、归属、撤销、更新与提问的最终定向回归日志 `/tmp/flower-tier3-targeted-final.log`。
- 浏览器截图来自 Linux 隔离 Chromium。原生窗口、系统保存和剪贴板能力由主窗口在 Windows 候选中独立验收。

## Windows 交接

使用独立 Windows profile 和测试目录，参考以下脚本。第三档专项含真实系统剪贴板，须运行在独立 Window Station。脚本目录保留同版本的 `mock-model.mjs`。主窗口在正式候选出包后补充 ASAR 哈希、进程证据及各具体结果。

```text
node verify-first-session-windows.mjs "<候选 EXE>" "<新证据目录>" "<Playwright 目录>"
node verify-ux-tier3-windows.mjs "<候选 EXE>" "<新证据目录>" "<Playwright 目录>"
```

## 剪贴板复修

在独立 Window Station 用正式候选的 Electron 45.3.2 实测。`ClipboardItem` 可用，1×1 PNG 经过真实 `clipboard.write()` 和 `clipboard.read()` 回读，尺寸、MIME 和 PNG 签名正确。另回读中文文本。原生探针日志 `/mnt/d/FlowerClipboard-QA.lCwOtn/native.log`。

复制图片与从菜单粘贴截图已切换到该 API。Linux 集成覆盖同会话粘贴、空剪贴板、PNG 格式和 Blob 交接。Windows 第三档及附件脚本直接使用系统剪贴板，第三档脚本保留只选两条消息和 PNG 回读断言。小更新包按实际字节数显示，编辑首轮说明原对话仍保留。

工作台通用验收允许多条会话同时命中。先切到其他会话，再用键盘打开原会话「沿用上一轮」的具体回复命中，等待目标会话和正文载入，核对原草稿。完整 Windows 通用回归由主窗口复跑。

用主窗口的 `review` 候选在独立 Window Station 跑完仓内第三档专项。原生系统剪贴板回读 960×482 PNG，确认选中两条消息，原图随后成功通过输入框粘贴。Markdown、HTML、回退预览、提问、非 Git 撤销和更新 ZIP 验收也完成。证据 `/mnt/d/FlowerClipboard-QA.lCwOtn/product-pass/第三档专项验收.json`，候选 ASAR SHA-256 `0a3a6c47042e32c378eacc607533cae0da9ac641f238c2779549b5b72e00440f`。修订文案及小制品字节数的 Chromium 证据 `/tmp/flower-clip-ui.kUneEd/`。本轮 Desktop 测试 100 项通过，2 项 Windows 专用测试在 Linux 跳过。

## 终验返修

- 工作台通用验收限定 `.step-list > summary`。核对运行中展开、终态折叠、摘要焦点和阅读位置。重启用请求 ID 核对实际取消的两次运行，已删除的本地队列项不进入历史。脚本先输出原始错误，验收专用窗口仅自动应答未完成任务的关窗确认，关闭超时只终止本次启动的进程。隔离 Windows 故障注入在实际模型流式运行时触发，输出原始错误并以预期失败码退出。日志 `/mnt/d/FlowerFinal-Recheck.KmgexQ/close-failure.log`。
- 回退预览文件行使用文件名为主、目录和状态为辅的层次。悬停可取完整路径，Enter 或 Space 展开。隔离 Chromium 深浅主题和 660 像素核对了同名报告、不横向溢出及键盘展开。确认撤销提交的仍是原先可撤销文件的完整相对路径。截图 `/tmp/flower-final-preview.phHSLM/`，第三档 Windows 专项包含相同键盘断言。
- 修正后的完整 Windows 通用脚本以 `review` 候选在独立桌面跑通 19 项，进程退出码为 0。结果 `/mnt/d/FlowerFinal-Recheck.KmgexQ/common-pass/result.json`。当前视觉源码的最终封包由主窗口锁定。

## 主窗口独立 Windows 验收

最终便携包位于 `D:\FlowerDesktop-UX-tier3\candidate-1`，同级 `试用.cmd` 启动该版本。ASAR SHA-256 为 `7d33936d11e93fc2f382f1db94bef9c900a77bbc88e1ddc99f28362b7b379562`。已对照包内全部 workbench 文件与共享运行时 dist 文件。截图、原生剪贴板 PNG、离线 HTML 和分项 JSON 位于 `D:\FlowerDesktop-UX-tier3\验收`。

| 验收项 | 主窗口实测 |
| --- | --- |
| 首发建会话 | 对照上一版，只选目录就创建 1 条。新版选目录、连续新建、填文字、添加外部附件时，侧栏、Host 和磁盘会话数均为 0。首发成功后均为 1，标题自动生成，重开后附件仍属于该消息。首发时移动工作区产生可见失败；恢复目录并双击发送，只接受 1 次请求、生成 1 次标题。 |
| 回退与分叉 | 分别操作成功消息的三个入口。原两轮仍可回看。分叉后模型收到首轮和后续新提问；编辑重发只发送修改后的输入一次。回退确认可按文件名、所属目录和可撤销状态复核，键盘可展开完整路径。 |
| 文件撤销 | 非 Git 工作区内生成报告并确认撤销，原位置清空，用户原有文件原样保留。另一份生成后经过手动修改的报告保留修改内容，卡片明确显示结果。 |
| 结构化选择 | 真实 pi 工具循环发起单选与多选，键盘提交后结果返回原轮，跳过会返回跳过状态。检查了长中文、660 像素深色、浅色及减弱动效下的界面。 |
| 原生复制与导出 | 在独立 Windows 窗口站用系统剪贴板读回 Markdown 和 960×354 PNG。图片只含所选的首轮回复、第二轮提问。将同一 PNG 再粘贴回输入框可见图片附件。HTML 经保存流程写入，离线可读。 |
| 应用更新（旧方案） | 通过本机 HTTP 清单验证未配置、无新版、断网、存在新版。校验正确时保存的 ZIP 与来源逐字节一致，错误 SHA-256 拒绝保存。此记录对应手动解压候选。 |

视觉验收将回复中的重复等待提示合并，文件变更卡与交付卡对齐，回退确认突出文件名并保留完整路径的展开入口。主窗口逐图复核了最终 Windows 截图。通用工作台 19 项、第二档、会话标题、写入权限以及第三档专项均通过。根构建、类型检查和 Desktop Biome 通过。

全仓测试最终复跑为 806 项通过、2 项 Windows 专用测试在 Linux 跳过。第一次全仓运行中，既有上下文续接用例的起止时间顺序断言出现过一次失败。单测独立复跑和随后整仓复跑均通过，该次时间异常的原因尚未确定。

## 自动更新修订

- `node --test apps/desktop/testing/{desktop-update,portable-update-install}.test.mjs` 覆盖固定正式频道、GitHub 附件跳转、失联续传、制品缺失、版本及校验拒绝、重新打开后的待安装状态、助手交接失败和解压路径安全。正式固定清单返回 404 时进入中立状态「当前频道尚未发布更新」，保留手动检查。定向日志 `/tmp/flower-autoupdate-a75JAi/targeted.log`。
- Windows 独立原生启动器探针核对了父进程归属、跨频道拒绝、实际退出后原子切换、向真实新进程续传 Unicode 及含空格的资料目录、新版启动失败与损坏指针回退。证据 `/mnt/d/FlowerLauncher-Final.LY13uR/verification.log`。
- 首装迁移与稳定频道投放命令见 `apps/desktop/README.Windows.txt`。先让新版本 ZIP 能在固定 Release 下载，再替换该 Release 的清单。
- 实现窗口在独立 Windows 桌面与资料目录使用 18190 回环和 0.1.0 → 0.1.1 完整 Electron 版本。两种方式都确认新进程 PID、EXE 路径、原资料目录参数及 0.1.1 会话历史回读。立即重启覆盖运行中的任务门禁。退出时安装先取消关窗并确认旧程序和指针，再真正退出并从根启动器打开新版。证据 `/mnt/d/FlowerUpdate-Impl.i13Eg0/accepted-proof-now/result.json`、`/mnt/d/FlowerUpdate-Impl.i13Eg0/accepted-proof-defer/result.json`。
- 通过源码 Chromium 核对浅色及 660 像素深色下的设置、进度、键盘、就绪提示和中立 404 文案。结果 `/tmp/flower-update-ui-final.W6xhF9/verify-final.log`。
- 最终冻结包 `/mnt/d/FlowerUpdate-Impl.i13Eg0/release-frozen/install/Flower Desktop.exe`。ASAR SHA-256 为 `304ee56931096f2d5602335179ad6b0c70a472b17eabfb4f003d242157214ca0`，76 个工作台文件与冻结源码逐字节一致。
- Windows 系统代理启用时，Node 直连超时，正式宿主通过 Electron 客户端取得固定 GitHub 清单的真实 HTTP 404。冻结包正常显示「当前频道尚未发布更新」，手动检查可用。实机证据 `/mnt/d/FlowerUpdate-Impl.i13Eg0/proof-frozen-stable/result.json` 及同目录截图。
- 冻结包的 Electron 网络适配在回环实测保留 302 目标供校验，服务日志只记录原请求和显式 206 请求。核对实际 Range、Content-Range 与正文。纯 Node 测试可注入传输；开发及旧测试宿主无需提供 Electron net。定向测试 47 项通过，结果 `/tmp/flower-autoupdate-a75JAi/final-targeted.log`。
- 冻结源码构建、类型检查、Biome 和 `git diff --check` 通过。并发出包期间的全仓复跑出现一次既有推理预览断言失败及四次共享核心双宿主用例超时。Desktop 降低测试并发后 129 项通过、2 项 Windows 专用测试跳过。推理预览独立 3 项通过，双宿主独立 20 项通过。日志 `/tmp/flower-autoupdate-a75JAi/npm-test-frozen.log`、`/tmp/flower-autoupdate-a75JAi/desktop-frozen.log`、`/tmp/flower-autoupdate-a75JAi/reasoning-preview-recheck.log`、`/tmp/flower-autoupdate-a75JAi/dual-host-recheck.log`。

### 主窗口独立 Windows 复验与当前试用入口

`D:\FlowerDesktop-UX-tier3\试用.cmd` 现在打开 `candidate-2\Flower Desktop.exe`。这是受管理安装的固定入口。正式稳定频道的应用版本为 0.1.1，应用 ASAR SHA-256 为 `bad846c713126e346d6f39ed433bbedcc187c72932b2715cfa02d5476ad07659`。本机待发布的 ZIP 与清单位于 `发行素材\0.1.1`，ZIP SHA-256 为 `47d8fc74400712b2cc7fbb0f8ea7ce4ce3299f85c7fc74b1811f789c7d6bc522`。

- 在独立 Windows 桌面与资料目录，以相同冻结工作台代码构建回环渠道 0.9.70 与 0.9.71。后台在首屏可用后检查并下载完整载荷。主窗口从实际新版进程和界面回读了 `0.9.71`，打开同一会话后原记录编号 F-731 保留。运行任务期间「立即重启更新」禁用，任务结束后可用。
- 选择「退出时更新」，运行任务期间取消一次关窗，原版本继续工作。随后正常退出，指针切换，应用留在关闭状态。从同一顶层 EXE 再打开，实际运行新版并恢复原会话。
- 返回错误 SHA-256 时保留当前版本，面板提供重试。修正回环制品信息后重新下载并完成重启。正式包实际连接内置 GitHub 稳定频道，Windows 系统代理下返回 HTTP 404，显示「当前频道尚未发布更新。」。
- 退出、立即重启、错误摘要重试、界面截图及测试日志保存在 `D:\FlowerDesktop-UX-tier3\验收\自动更新`。全仓复验 835 项通过，Linux 跳过 2 项 Windows 专用测试，类型检查与 Desktop Biome 通过。公网首个 Desktop 制品仍待发布。
