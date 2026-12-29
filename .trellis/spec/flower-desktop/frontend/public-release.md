# Flower Desktop 开源发版规范

`SilentFlower/flower` 的 `RELEASE_TARGET` 随源码标签固定。`windows` 只更新 Windows x64，免费 Mac DMG 手动安装。`all` 同时投放 Windows 和两种 Mac 架构，要求 Apple 签名和公证。[发版操作与凭据](../../../../apps/desktop/RELEASE.md)

## 触发与版本

| 入口 | 版本来源 | 结果 |
| --- | --- | --- |
| 向 `main` 或 `v2` 提 PR，变动涉及 Desktop、共享运行时、根锁文件或桌面发行工作流 | 固定预演版本 `0.0.1` | 在 Actions 提供本轮平台的构建制品 |
| 手工运行 `workflow_dispatch` | 输入 `version`，写法同标签，默认 `0.0.1` | 预演指定版本，制品保存在该次运行 |
| 向开源仓库推送 `flower-desktop-vX.Y.Z-beta.N` 标签 | 从标签提取 `X.Y.Z-beta.N` | 通过选定平台验收后发布版本页（预发布）并推进**测试版**频道 |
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

1. Windows 单独发布时，`verify` 校验首装 ZIP、更新 ZIP 和 Windows 清单。`all` 模式下三个原生构建均须通过，汇总六个二进制文件和三个清单，核对版本、Windows 包的布局和摘要、Mac 应用身份及分架构下载地址。
2. 正式标签的 `publish` 作业与转正工作流共用 `flower-desktop-stable` 并发组（两边都改日志），使用 `contents: write`。发布器先比较固定清单和现存的 `.previous` 版本，防止迟到的旧标签使客户端降级。
3. 在版本标签对应的 Release 草稿上传所选平台的制品及 `SHA256SUMS.txt`。各项制品的远端摘要一致后，把版本页公开为预发布。
4. 将本轮平台的版本化更新 ZIP 上传到测试版频道并核对摘要，再上传本轮有变化的新清单。各平台逐个切换清单，切换时保留前一份为 `.previous`。首发由脚本创建固定频道草稿，制品齐备后公开。这个 Release 需要允许修改附件。
5. 本轮平台的固定清单和它们指向的更新包，远端摘要全部与版本页的对应文件一致，才算投放完成。版本页已经可下载时，频道仍可能处于切换中。随后把这一版登记进更新日志，标为测试版。[发布器](../../../../apps/desktop/scripts/publish-desktop.py)
6. 转正（`--promote`）要求日志里已有该版本、它是这个号最新的测试版、这个号没有转正过、测试版清单不低于它且摘要一致；随后切换稳定清单（说明换成与上一个稳定版以来的合并结果）、日志标为稳定版、版本页取消预发布、标为最新，标题去掉 `-beta.N`（标签不变）。所有版本都先过测试版频道，急着发稳定版时也是先打第一个标签，完成后马上打第二个。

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
- **汇总核验** 在仓库根目录指定制品目录、版本和本轮发布平台，执行只读校验。

  ```sh
  python3 -m unittest discover -s apps/desktop/testing -p 'test_desktop_release.py'
  python3 apps/desktop/scripts/publish-desktop.py "$ASSETS_DIR" "$VERSION" --target "$RELEASE_TARGET"
  ```


## 首装 EXE 和手动更新的 Mac DMG

[安装包构建](../../../../.github/workflows/desktop-installer-builds.yml)与主发布分开。免费 DMG 在 `RELEASE_TARGET=windows` 时与主包并行，从原始源码构建并在对应架构验收。Windows 安装器等本轮便携包就绪。主工作流的 PR 预演跳过安装包，安装器 PR 使用固定样本。手动预演只生成制品。

免费 ARM64 默认优先使用独立 Mac mini。仅仓库所有者的发行、补发标签与 `v2` 预演可启用。托管机核对开关和在线时间，过期时用托管机。mini 在本机分离调度授权和单作业构建账户。公开库的外部 PR 必须逐次审批，调度标签无法限制 PR 改写工作流。[启用、验收和回退](../../../../apps/desktop/RELEASE.md#mac-mini-自动构建免费-apple-芯片安装包)

`publish` 独立推进测试版。上架安装包要等版本页公开及各安装包验收通过，`publish.py --portable-sha` 核对便携包与版本页摘要。重建字节不同或 mini 离线时，等主发布成功再走[补发](../../../../.github/workflows/desktop-installers.yml)，从公开版本页取便携包。重试保留同名已发布附件，以 `INSTALLER-SHA256SUMS.txt` 单列安装包摘要。

Windows 向导修订标签 `flower-desktop-setup-vX.Y.Z-beta.N-rM` 只构建并验收 Windows 安装器。修订文件及独立 SHA-256 附加到原版本页，并更新主下载入口；更早的修订禁止覆盖已公开的较新入口。
