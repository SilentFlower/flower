# Flower Desktop 开源发版规范

`SilentFlower/flower` 的 `RELEASE_TARGET` 随源码标签固定。`windows` 只更新 Windows x64，免费 Mac DMG 手动安装。`all` 同时投放 Windows 和两种 Mac 架构，要求 Apple 签名和公证。[发版操作与凭据](../../../../apps/desktop/RELEASE.md)

## 触发与版本

| 入口 | 版本来源 | 结果 |
| --- | --- | --- |
| 向 `main` 或 `v2` 提 PR，变动涉及 Desktop、共享运行时、根锁文件或桌面发行工作流 | 固定预演版本 `0.0.1` | 在 Actions 提供本轮平台的构建制品 |
| 手工运行 `workflow_dispatch` | 输入 `version`，写法同标签，默认 `0.0.1` | 预演指定版本，制品保存在该次运行 |
| 向开源仓库推送 `flower-desktop-vX.Y.Z-beta.N` 标签 | 从标签提取 `X.Y.Z-beta.N` | 只标记源码。内网成品由维护者上架，发布版本页（预发布）并推进**测试版**频道 |
| 同上，附注说明单独有一行 `flower-build=github` 或 `github-only` | 同上 | 备用：在 GitHub 构建，通过选定平台验收后由工作流上架 |
| 推送 `flower-desktop-promote-vX.Y.Z-beta.N` 标签（或手工运行「转为稳定版」） | 从标签提取要转正的那个测试版 | 从版本页取原制品核对后推进**稳定**频道，不重新构建 |

「Office 文档」的技能不随应用版本发布，另用 `flower-office-skills-*` 标签，见 [技能单独更新](./contracts/official-skills.md)。

版本有两种写法（[对照表](../../../../apps/desktop/RELEASE.md#发布一个版本)），换算只在 `workbench/desktop-version.mjs`，Python 发布器的 `label()` 与它一致：

- 标签、版本页标题、说明文件名和界面写 `0.2.0-beta.N`，转正后是 `0.2.0`。清单、包内标记、目录、文件名和比较新旧用 `0.2.0`、`0.2.0-N`（N 为 2～9999）：旧启动器只认这种，转正也要用测试过的同一个包。
- 流水线用 `scripts/version.mjs` 换算，`number` 与 `label` 分开传。不带后缀的 `0.2.0` 会被拒绝，分不清是第几个测试版。0.2.0 之前的标签照原来的 `0.1.34`。
- 一个号只有一个转正的包，转正以后的测试版换更高的号。

三段各 1 到 8 位数字，禁止前导零。企业包有自己的版本，见[企业组包](./contracts/enterprise-package.md)。桌面标签独立于 npm Changesets，发布器校验远端标签的完整提交 SHA。[工作流定义](../../../../.github/workflows/desktop-release.yml)

## 构建与签名

Windows 与两种 Mac 从根锁文件安装依赖，构建共享运行时，使用 Desktop 的 `config.electronVersion`。Windows 正式包与 QA 包按 `apps/desktop/wsl-helper/go.mod` 安装 Go，必须携带两种架构的 Linux 助手。Mac 包无需助手。Linux 组装 Mac 更新 ZIP 时，`release-macos.mjs` 补写 app.asar 校验摘要并整包重签，改打包参数要和原生路径一起验证。

Mac 预演用独立的 `.preview` 身份并关闭更新。签名升级演练用 `.qa` 和回环地址。正式 Mac 渠道使用 `com.silentflower.flower-desktop`，要求 Developer ID Application 签名和 Apple 公证。签名凭据只交给托管签名作业。[签名策略](../../../../apps/desktop/scripts/macos-signing.mjs)

## 制品和客户端协议

下表文件名中的 `V` 表示包里的版本。稳定版清单的固定目录为 `https://github.com/SilentFlower/flower/releases/download/flower-desktop-stable/`，Windows 0.1.4 已使用该地址，后续发版须兼容它；测试版清单同名，放在 `flower-desktop-beta`。更新日志 `flower-desktop-changelog.json` 只有一份，放在稳定目录，两个渠道都读它（见 [更新渠道与更新日志](./contracts/update-tracks.md)）。两个频道的包是同一份，清单与包内标记的 `channel` 都是 `stable`。

| 平台 | 用户首次安装 | 客户端更新包 | 固定清单 |
| --- | --- | --- | --- |
| Windows x64 | `Flower-Desktop-V-win32-x64-portable.zip` | `Flower-Desktop-V-win32-x64.zip` | `flower-desktop-update.json` |
| Apple Silicon | `Flower-Desktop-V-darwin-arm64.dmg` | `Flower-Desktop-V-darwin-arm64.zip` | `flower-desktop-mac-arm64.json` |
| Intel Mac | `Flower-Desktop-V-darwin-x64.dmg` | `Flower-Desktop-V-darwin-x64.zip` | `flower-desktop-mac-x64.json` |

- Windows 首装 ZIP 顶层提供 `Flower Desktop.exe`、`.flower-desktop-managed` 和 `current.txt`，应用位于 `versions/V/`。更新 ZIP 直接包含该版本的载荷。清单的 `product`、`platform`、`channel` 分别为 `Flower Desktop`、`win32-x64`、`stable`。`version` 和 `download` 标识更新包，`size` 是字节数，`sha256` 是包内容的 SHA-256。更新 ZIP 的包内标记 `flower-desktop-build.json` 为 `{ product, platform, version, channel: "stable", pluginApiVersion }`，发布器逐项核对、多出字段（如企业包的 `enterprise`）即拒绝；改打包写入的标记时同步改 `publish-desktop.py` 与 `test_desktop_release.py`。[Windows 更新器](../../../../apps/desktop/workbench/desktop-update.mjs)
- Mac 的 DMG 和更新 ZIP 包含相同版本的应用。原生 Squirrel 清单用 `currentRelease` 指定版本，匹配的 `releases[].updateTo.url` 指向稳定频道下**同架构的版本化 ZIP**。[Mac 更新器与清单生成](../../../../apps/desktop/workbench/desktop-update-macos.mjs)

## 发布顺序与完成条件

1. 上架前按目标平台核对全部制品：内网成品由 `publish-desktop.py` 核对，GitHub 构建的由 `verify` 作业核对。更新源只在 GitHub Releases。GitHub 上的发行和转正共用 `flower-desktop-stable` 并发组，防止更新日志互相覆盖及迟到版本降级。本机上架不受它保护，期间不要转正。
2. 测试版先在版本草稿上传已核验包和 SHA256SUMS.txt，核对远端摘要后公开为预发布。再上传频道包，逐个切换变更清单，留存 .previous。版本页、频道清单及其目标摘要一致后登记测试版。
3. 转正只用最新测试版的原包，核对频道和日志，先切稳定清单，再将日志标记为稳定，最后将预发布设为最新正式版。[发布器及恢复逻辑](../../../../apps/desktop/scripts/publish-desktop.py)

## 失败与恢复

| 现场 | 处理 |
| --- | --- |
| 所选架构首装验收失败，或 all 模式下 Mac 签名凭据缺失、公证失败 | 发布作业被阻断。配置问题修正后重跑失败作业。需要改源码时，在修复后的提交上使用新版本标签。 |
| 版本页已经公开，频道只切换了部分平台 | 在同一个标签的 Actions 运行中重跑失败作业。发布器从已公开的版本页取回原制品并复核，再补齐剩余频道。签名重建可能生成不同字节，因此版本页是重试依据。 |
| 单个平台在替换固定名称时失败 | 若固定名称缺失且存在备份，发布器会尝试将 `.previous` 恢复为当前清单。同标签重跑后再核对本轮选定的清单。 |
| 更新日志改名中断，只剩 `.previous` | 同标签重跑，发布器从 `.previous` 接着写。不能当成首次发布重新生成，否则没转正的版本会被标成稳定版。 |
| 转正时提示测试版没有发布完 | 先重跑该版本的发布作业，再重推或重跑转正。 |
| 频道已在 `0.2.0-beta.3`，此时重跑 `0.2.0-beta.2` | 发布器拒绝降级。若需要撤回有问题的功能，将修复或回退提交作为下一个测试版发布，例如 `0.2.0-beta.4`。 |
| 提示「已经是稳定版，测试版要用更高的号」 | 这个号转正过了，换成 `0.2.1-beta.1` 或更高的标签。 |

## 验收

- **Windows** 从首装 ZIP 解压并启动顶层入口，核对实际窗口所属版本。并行作业 `windows-update` 另打两个 QA 版本，用回环清单演练 `0.0.1 → 0.0.2`，验证后台下载、正常退出安装、版本指针和新版读回旧设置；`verify` 要求它与主包作业都成功。[首装验收](../../../../apps/desktop/testing/verify-release-windows.ps1) · [升级验收](../../../../apps/desktop/testing/verify-windows-update.mjs)
- **两种 Mac** 分别挂载 DMG 并与 ZIP 中的应用核对架构、版本和资源，启动对应架构的应用。正式标签另验签名、公证票据和两个签名 QA 版本的原位升级，验证升级后可读回旧设置。[制品验收](../../../../apps/desktop/testing/verify-macos-release.mjs) · [升级验收](../../../../apps/desktop/testing/verify-macos-update.mjs)
- **汇总核验** `publish-desktop.py <制品目录> <包里的版本> --target <平台>` 不带 `--publish-commit` 时只读校验，内网成品上架前先跑一遍。契约由 `test_desktop_release.py` 守住。

## 首装 EXE 和手动更新的 Mac DMG

[安装包构建](../../../../.github/workflows/desktop-installer-builds.yml)与主发布分开。免费 DMG 在 `RELEASE_TARGET=windows` 时与主包并行，从原始源码构建并在对应架构验收。Windows 安装器等本轮便携包就绪。主工作流的 PR 预演跳过安装包，安装器 PR 使用固定样本。手动预演只生成制品。

[双通道构建](../../../../apps/desktop/RELEASE.md#双通道构建)分别发起，同一个版本只从一条通道上架：两边打出的包字节不同，先公开的为准。内网仅从私库受保护 v2 离线构建和验收，按作业归档，构建机不持有 GitHub 凭据。发行标签是否在 GitHub 构建只由 [`ci/route.py`](../../../../apps/desktop/ci/route.py) 判断，新增直接依赖 `version` 的作业要带上它的 `build` 结论。受信任的 GitHub 公共 Windows 首装作业停滞时，公司 Windows 直接从 GitHub 接收备用任务。PR 固定托管。两条通道在每台机器上互斥，保留已有安装及快捷方式。

[免费 ARM64 构建](../../../../apps/desktop/RELEASE.md#mac-mini-自动构建免费-apple-芯片安装包)优先在线 mini，仅限所有者写明在 GitHub 构建的发行标签、补发标签和 v2 预演。公开仓库须逐次审批外部 PR，调度标签本身无法限制工作流。

候选制品只按选择作业输出的名称取用。接管沿用同一便携包，发布前 `publish.py --portable-sha` 比对公开版本。同版已公开附件优先。主包已发布而安装器需要重建时走[补发](../../../../.github/workflows/desktop-installers.yml)，以 INSTALLER-SHA256SUMS.txt 单列安装包摘要。

Windows 向导修订标签 `flower-desktop-setup-vX.Y.Z-beta.N-rM` 只构建并验收 Windows 安装器。修订文件及独立 SHA-256 附加到原版本页，并更新主下载入口；更早的修订禁止覆盖已公开的较新入口。
