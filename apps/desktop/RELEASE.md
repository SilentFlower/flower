# Flower Desktop 的公开发行

维护发布流程时，标签、三端验收、稳定频道和故障恢复遵循[桌面发版规范](../../.trellis/spec/flower-desktop/frontend/public-release.md)。

Windows x64 首次安装可下载 `*-win32-x64-setup.exe`，安装向导支持自选空文件夹或已有的 Flower Desktop 安装目录，默认勾选创建桌面快捷方式。也可从开始菜单启动。便携用户可下载 `*-win32-x64-portable.zip`，完整解压后双击顶层的 `Flower Desktop.exe`。两种安装方式使用同一套更新频道，默认收稳定版，可在「设置 › 应用更新」换到测试版。

Windows 从 0.1.6 起，点窗口右上角的 × 会将工作台收到系统托盘。后台任务继续执行。单击通知区域里的 Flower 图标可以恢复窗口，右键选择「退出 Flower」可以结束程序。已安排在退出时安装的更新会在这一步应用。

macOS 免费分发版提供 `*-darwin-arm64-manual.dmg`（Apple Silicon）和 `*-darwin-x64-manual.dmg`（Intel）。打开 DMG 后把应用拖入“应用程序”。此版使用临时签名，首次打开可能提示无法验证开发者；确认下载来源后可按 Apple 的单应用打开流程操作。升级时退出旧版，用同架构新版 DMG 替换应用。启用 Developer ID 正式签名渠道的版本另提供原生自动更新。[GitHub Releases](https://github.com/SilentFlower/flower/releases) · [Apple 打开说明](https://support.apple.com/zh-cn/102445)

## 构建预演

提交针对开源 `v2` 或 `main` 的 Desktop 或共享核心 PR 后，GitHub Actions 按该提交工作流的 `RELEASE_TARGET` 选择平台。`windows` 只构建 Windows x64，`all` 另构建两种原生 Mac 架构。工作流进入默认分支后，还可在 Actions 的「Flower Desktop 发行」页面用 Run workflow 填写预演版本。成功后在该次运行的 Artifacts 获取本轮平台的制品。Mac 预演具有独立应用身份，正式更新使用 Developer ID 签名的应用。

### 双通道构建

平时每个版本只在内网构建一次，成品传到 GitHub 上架。GitHub 构建留作备用，要在标签说明里写明才会启动。

**内网构建**在 GitLab 私有镜像从受保护的 `v2` 运行流水线，填写 `DESKTOP_LABEL`，默认预演版本为 `0.0.1`。Windows 生成主包、升级包和首装 EXE，Mac 依次生成两种架构的免费 DMG。作业制品里的 JSON 记录源码 SHA、作业编号和文件摘要。实际文件在该项目通用包仓库 `flower-desktop-ci/<作业编号>`。包按项目保留策略管理。推送代码或标签不会自动启动内网构建。内网构建机不登录 GitHub，由维护者在同时连得上两边的电脑上取回成品，核对来源提交、版本与 SHA-256 后上架：

```sh
# 主包目录只放便携 ZIP、更新 ZIP 与 flower-desktop-update.json，安装包目录只放安装 EXE 与两个 -manual.dmg；脚本用要发的标签里的那一份
python3 apps/desktop/scripts/publish-desktop.py <主包目录> 0.2.0-3 --target windows --publish-commit <标签的提交SHA>
python3 apps/desktop/installer/publish.py <安装包目录> 0.2.0-3 0.2.0-beta.3 true --portable-sha <便携 ZIP 的 SHA-256>
```

两条命令中断了都可以原样重跑。上架期间不要同时转稳定版，两边都会改写更新日志。

**GitHub 构建**在内网构建机用不了、或 `RELEASE_TARGET=all` 需要正式签名时使用：打附注标签，说明里单独写一行 `flower-build=github`，由原发布作业构建并上架。写成 `flower-build=github-only` 则全程使用托管机。没写的发行标签只在 Actions 留下一次很快结束的运行，不构建也不上架。标签已经推了才想改走 GitHub，而版本页还没建时，删掉 GitHub 上的这个标签，写上这一行重新推。补发、修订和预演标签本身就是构建请求，不用写。手工预演可勾选 `hosted_only`。工作流进入默认分支前可用 `flower-desktop-preview-v0.0.1` 标签做仅托管预演。外部 PR 固定使用托管机。两个平台各自发起、各自保存产物。

**Windows 备用机**直接从 GitHub 接收首装 EXE 作业。公共机排队或步骤状态连续 6 分钟未变时派一单，进度变化重新计时。接口报错重置计时，公共机明确失败或取消会结束观察。备用机每 135 秒查一次队列，使用同一便携 ZIP 和相同的安装验收。两份候选分别上传，发布只取本次尝试中先观察到的合格结果，同时通过时优先公共机。迟到的任务仍会影响整次运行的状态。重试请重跑整个工作流。

#### 构建机配置

- GitLab 的两个项目 Runner 要锁定到本项目、限受保护引用且只接带标签的作业。Windows 标签为 `flower-desktop-windows`，Mac 为 `flower-desktop-mac`。沿用已登录桌面。Windows 已有 Flower 进程、安装记录或快捷方式时会停止验收。Mac 与现有 GitHub 调度共享 `~/flower-ci/.active`，Intel 版本使用 Rosetta。
- 在每台机器设置 `FLOWER_CI_CACHE`。将 npm 缓存指向其中的 `npm` 目录，使用官方源，在干净工作区按目标平台执行 `npm ci --ignore-scripts --no-audit --no-fund --os=darwin --cpu=x64` 等命令，覆盖 darwin-arm64、darwin-x64 和 win32-x64。另在空目录用同一缓存执行 `npm exec --yes --package=@electron/asar@4.3.2 -- asar --version`。将各平台 Electron ZIP 和原始 SHASUMS256.txt 放在缓存根目录。依赖变动后先更新缓存。
- Mac 在缓存中准备 `node-arm64/bin`、`node-x64/bin` 两套 Node 22。Windows 需要 Git、Node 22、Go、Python、PowerShell 7 和缓存中的 `innosetup-7.1.1-x64.exe`。Windows 登录账户的 `%LOCALAPPDATA%\FlowerDesktopCI` 下由两条通道共用 `desktop.lock`，工具缓存用 `tools`。
- 在该目录的 `github` 子目录中注册仅有 `flower-windows-standby` 标签的仓库 Runner。通过受信维护渠道把 `ci/standby.py` 和 `ci/guard.ps1` 复制到父目录，登录时只启动 `python standby.py`。接单程序验证所有者、工作流与队列，启动单次监听，钩子校验运行、尝试和提交。空闲时每天短暂连接以保留注册，其余时间 GitHub 显示离线。检查 `standby.status` 确认轮询时间。
- 公开仓库须逐次审批外部贡献者工作流，接单时暂停批准外部 PR。核准后设置仓库变量 `FLOWER_WINDOWS_STANDBY=auto`，清空可停用新派单。登录账户持有本机文件访问权，仅允许可信的发行源码在该桌面执行。

### Mac mini 自动构建免费 Apple 芯片安装包

在 GitHub 构建中，仓库 Actions 变量 `FLOWER_MAC_MINI=auto` 时，仓库所有者推送写明 `flower-build=github` 的发行标签或安装包补发标签、从 `v2` 手工预演，免费 ARM64 DMG 都优先由 mini 构建。Intel、正式签名和 PR 使用托管机。清空开关即可让新运行都走托管机。旧标签按各自提交里的工作流执行。

- mini 的管理账户登录后自动启动调度程序和本机代理。保留该会话，切换到专用普通账户并完成桌面设置。代理、调度、构建和上传都在 mini 上运行。管理账户保存 GitHub 授权，构建账户只接收单次配置。
- 公开仓库须对外部贡献者的工作流逐次审批，构建期间暂停批准外部 PR。调度程序核对调用工作流、触发人、引用和排队作业，补发还核对原始发行源码。标签只用于调度，每次尝试使用独立的 `flower-mini-<run_id>-<run_attempt>`。作业结束清理临时目录，用户缓存会保留。维护时按 GitHub 官方发布版本一起更新本机 Runner 压缩包和校验摘要。
- 调度程序定期更新 `FLOWER_MAC_MINI_READY_AT`。托管机在分配前检查时间，缺失、异常或已满 3 分钟时改用 `macos-15`。检测到繁忙或桌面不可用时，调度程序将该记录置零。状态传播有延迟，已分配的作业会继续等待原机器。若仅重跑失败作业且复用了上轮的在线判定，则使用托管机。
- 预演检查 `installer-darwin-arm64` 和验收日志。另核对“操作电脑”的截图、读取、填写、保存四项。缺少辅助功能或屏幕录制授权，或“文本编辑”已经打开时，须注明这些项目跳过。

已排队的作业若遇 mini 离线，可恢复同一台机器接单。需要改用托管机时，清空开关后重新发起预演。正式发行先等原运行的 `publish` 成功再取消排队，通过 `flower-desktop-installers-vX.Y.Z-beta.N` 补发安装包。手动预演只生成制品。

## 发布一个版本

每次先发测试版，试好了把同一个包转成稳定版。版本这样写：

| 写在哪里 | 第 1 个测试版 | 第 2 个测试版 | 转正以后 |
| --- | --- | --- | --- |
| 标签、版本页、说明文件名、界面 | `0.2.0-beta.1` | `0.2.0-beta.2` | `0.2.0`（标签和说明文件名不变） |
| 安装包文件名、清单、安装目录 | `0.2.0` | `0.2.0-2` | 不变，用的是同一个包 |

测试多少次都不占稳定版的号。`0.2.0` 转正以后，下一个测试版从 `0.2.1-beta.1` 或 `0.3.0-beta.1` 开始，不能再发 `0.2.0-beta.N`。0.1.34 及更早的版本照原来的写法。

1. 将要发布的 Desktop、共享核心和工作流组成一个已推送的开源提交，写好 `release-notes/<版本>.txt`。在内网从这个提交运行流水线，`DESKTOP_LABEL` 填要发的版本，两个平台都通过。
2. 仅当 `RELEASE_TARGET=all` 时，在 **SilentFlower/flower** 的 Settings → Secrets and variables → Actions 配置下表五个仓库 Secrets，供正式 Mac 组包使用。保管好证书和私钥；它们用于后续版本的签名验证。Windows 作业使用 GitHub 自带的运行令牌。
3. 在内网验收过的同一个提交打上 `flower-desktop-vX.Y.Z-beta.N` 标签，然后推送该标签。下面的版本号仅作示例。要由 GitHub 构建时加 `-m "flower-build=github"`。

   ```sh
   git tag -a flower-desktop-v0.2.0-beta.1 <已核实的提交SHA> -m "Flower Desktop 0.2.0-beta.1"
   git push origin refs/tags/flower-desktop-v0.2.0-beta.1
   ```

4. 把内网成品传到 GitHub（见[双通道构建](#双通道构建)），或等 GitHub 构建的工作流上架。对应标签的版本页会附上首装包、更新 ZIP 和 `SHA256SUMS.txt`。版本页此时是预发布，只有选了测试版的用户会收到。首次发布会另外建立固定的 `flower-desktop-beta` 与 `flower-desktop-stable` Release。版本页的更新 ZIP 可恢复单个版本的频道投放。
5. 测试版用着没问题，再把它转为稳定版。只能转最新的那个测试版，用的是同一份安装包，不重新构建：

   ```sh
   git push origin <同一个提交SHA>:refs/tags/flower-desktop-promote-v0.2.0-beta.1
   ```

   工作流进入默认分支后，也可在 Actions 的「Flower Desktop 转为稳定版」手工运行。中间有几个测试版没转正也没关系，稳定版的更新说明会合并它与上一个稳定版之间的全部改动。

| Secret | 用途 |
| --- | --- |
| `MAC_CERTIFICATE_P12` | Developer ID Application 证书及私钥导出的 PKCS#12，内容为 Base64 |
| `MAC_CERTIFICATE_PASSWORD` | 解锁该 PKCS#12 |
| `APPLE_TEAM_ID` | Developer ID 所属团队的十位 ID |
| `APPLE_ID` | Apple 公证账号 |
| `APPLE_APP_SPECIFIC_PASSWORD` | 公证账号的应用专用密码 |

## 在 Linux（WSL）上打 Mac 包

GitHub 的 Apple 芯片构建机常排不上队。Mac 的原生组件都是 npm 上现成的，不用编译，所以更新 ZIP 也能在 Linux 上打，内容与 macOS 上打的相同，只是签名数据不同。限临时签名，不能正式签名、公证，也不出 DMG；没有真的启动过应用，验收仍要在对应架构的 Mac 上跑 `testing/verify-macos-release.mjs`。

```sh
# 在要发的标签上，先在仓库根 npm ci 并构建 agent-runtime；两种架构可以同时打
FLOWER_RCODESIGN=<rcodesign 路径> node scripts/release-macos.mjs --version 0.1.33 --arch arm64 --output /绝对/新目录 --electron-zips <目录>
```

`--electron-zips` 放事先下载好的 `electron-v<版本>-darwin-<架构>.zip`，按 Electron 官方 `SHASUMS256.txt` 核对过再用；不给时从 GitHub 下载。

## 只更新「Office 文档」的技能

技能是给 AI 看的说明和脚本，可以不发应用新版单独更新，用户已有的对话继续用原来那一版。

1. 改 `workbench/official-skills/flower-office/` 里的内容，把同目录 `release.json` 的 `version` 换成新的；用到了新版应用才有的工具时同时提高 `minApp`。提交并推送。
2. 推标签。先发到测试版，用着没问题再转成稳定版；发现问题就作废，用户下次检查时退回别的版本：

   ```sh
   git push origin <提交SHA>:refs/tags/flower-office-skills-publish-v1.1.0
   git push origin <提交SHA>:refs/tags/flower-office-skills-promote-v1.1.0
   git push origin <提交SHA>:refs/tags/flower-office-skills-revoke-v1.1.0
   ```

第一次使用前要生成一次签名密钥：在 `apps/desktop` 运行 `node scripts/skills-feed.mjs new-key`，私钥直接存进仓库的流水线密钥 `FLOWER_SKILL_SIGNING_KEY`，公钥文件随应用发版。没有公钥的安装包只用自带的技能。规则见[技能单独更新](../../.trellis/spec/flower-desktop/frontend/contracts/official-skills.md)。

## 更新与重试

更新说明写在 `apps/desktop/release-notes/X.Y.Z-beta.N.txt`，每个测试版一份：第一个写这一版的全部改动，后面的只写比上一个测试版多了什么。转正时自动合并，不用另写。第一行写日期，`新功能`、`改进`、`修复`、`仅测试版` 各自单独成行作标题，下面每行一条。`仅测试版` 写只影响测试版用户的改动，合并成稳定版说明时会去掉。发行作业把它放进更新清单和更新日志，用户在「应用更新」里阅读。

```text
2026-12-28
新功能
更新渠道：可以在稳定版和测试版之间切换。
修复
删除：WSL 里的文件可以从右栏删除了。
仅测试版
启动：修好上一个测试版的闪退。
```

Windows 首装 ZIP 含顶层启动器、版本指针及运行目录。频道里的 Windows 更新 ZIP 只含一个版本的载荷。0.1.4 客户端继续读取 `flower-desktop-stable/flower-desktop-update.json`。应用自动下载校验，用户可立即重启或安排退出安装。流水线从首装 ZIP 启动真实程序；另一个并行作业用两个回环版本演练旧应用后台下载、退出安装和重开资料，两者都通过才进入汇总核验。

Mac 的 DMG 用于首次安装。应用内由 Electron 的原生 Squirrel 更新器按架构读取 `flower-desktop-mac-arm64.json` 或 `flower-desktop-mac-x64.json`，下载同一架构且签名匹配的应用 ZIP。正式标签构建会校验签名、公证票据，另以隔离身份演练两版签名应用的真实升级。原生更新就绪后，可立即重启或在正常退出时应用。

本轮平台制品以及汇总核验全部成功后才进入发布作业。版本化更新包先上传并核对远端摘要，再逐个替换本轮平台的频道清单。Windows 单独发布时只推进 `flower-desktop-update.json`。若中途出错，在同一标签上重新运行失败作业即可。已发布版本作为重试时的制品来源；更高版本已经到达频道后，较旧版本的发布与转正会被拒绝。稳定 Release 的清单需要可编辑，仓库开启强制不可变 Release 前需先迁移固定频道地址。

## 补发首装包

由 GitHub 构建时，正式标签的安装包不等版本页公开：两种免费 Mac DMG 从原始源码标签与 Windows 主包同时构建，Windows EXE 在主包完成后用本次运行的便携 ZIP 制作，各自完成原有验收。版本页公开后，上架作业先核对本次便携 ZIP 与版本页公开的摘要一致，再附加安装包；不一致时拒绝上架，改用补发标签。安装包失败不影响稳定频道。手动预演（`workflow_dispatch`）同样构建并验收安装包，但不上架。已开启正式 Mac 更新的版本只补 Windows EXE。对历史版本可推送 `flower-desktop-installers-vX.Y.Z-beta.N` 补发（0.1.34 及更早的写 `vX.Y.Z`），首装包摘要另列于 `INSTALLER-SHA256SUMS.txt`。现有版本标签及更新清单继续使用原有内容。只修订 Windows 安装界面时使用 `flower-desktop-setup-vX.Y.Z-beta.N-rM`：版本页将主下载链接指向通过验收的 `setup-rM.exe`，并附独立 `.sha256` 文件。

npm 库继续使用仓根的 Changesets 流程。桌面应用的版本由标签传给打包程序。
