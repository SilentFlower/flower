# Desktop 发版提速：更新实测并行、安装包提前、macOS 排队

## Goal

缩短 Flower Desktop 从推送版本标签到「稳定频道可更新」和「首装安装包上架」的时间，不降低现有验收强度。

## Background（0.1.8 实测，run 47117801434）

- 全程 27 分钟。`windows` 作业 11 分 41 秒，其中「生成首装包与更新包」215 秒、「实测 Windows 后台下载、退出安装及重启回读」389 秒。`verify` 13 秒，`publish` 1 分 21 秒。13:51 稳定频道切换完成，距打标签 13 分钟。
- 安装包工作流在 `publish` 成功后才被调用（`.github/workflows/desktop-release.yml:239-247`），用时 13 分 20 秒。其中 `macos (arm64, macos-15)` 13:52:07 创建、14:02:12 才分到运行机，排队 10 分钟，实际运行 2 分 21 秒。
- 更新实测（`desktop-release.yml:98-118`）另打 `0.0.1`、`0.0.2` 两个 QA 包并运行 `verify-windows-update.mjs`，不依赖本次正式包，只需要 Electron zip 与源码。
- 安装包工作流的 `version` 作业要求版本页已公开（`desktop-installers.yml:66`），这是 macOS 与 Windows 安装包都要等 `publish` 的原因。
- macOS 手动 DMG 从源码标签按架构组包（`desktop-installers.yml:139-144`），不使用版本页制品；验收脚本要求原生架构（`apps/desktop/testing/verify-macos-release.mjs:30`），规范要求两种架构「在各自 runner 验收」。
- Windows 安装器读取版本页的便携 ZIP 与 `SHA256SUMS.txt`，核对便携包与公开摘要一致（`apps/desktop/installer/build-windows.ps1:6-10`）。主发行作业的 `desktop-windows-x64` 制品包含同一便携 ZIP（`apps/desktop/scripts/release-windows.mjs:107`）。首次公开时发布器用这份制品生成并上传 `SHA256SUMS.txt`（`apps/desktop/scripts/publish-desktop.py:201-205`）；版本页已公开后重跑，发布器以版本页为准，本次重建的便携包字节可能不同。
- 安装包失败目前不影响稳定频道：它在 `publish` 之后运行。
- 维护者说明 `apps/desktop/RELEASE.md:48` 写明「版本页公开后，安装包工作流会…」。

## Requirements

- R1 更新实测并行：把 Windows 更新实测拆成与 `windows` 主包并行的作业，仍然是 `verify` / `publish` 的前置条件，失败时阻断发布。
- R2 安装包提前开工：正式发版时，安装包的构建与验收不再等版本页公开；Windows 安装器改用同一次运行的便携包制品。上架仍在版本页公开之后，上架前核对本次便携包的摘要与版本页上公开的便携包一致，不一致时拒绝上架并提示用 `flower-desktop-installers-vX.Y.Z` 补发。
- R3 macOS 排队：两种架构仍在各自原生运行机（`macos-15`、`macos-15-intel`）上组包与验收，改为在 `version` 之后立即开工，与 Windows 主包同时进行，让排队时间与主包构建重叠。
- R4 不变项：PR 预演、`flower-desktop-installers-v*` 补发与 `flower-desktop-setup-v*-rN` 修订标签的行为不变；安装包失败仍不阻断稳定频道；验收项目一项不减。`workflow_dispatch` 预演额外构建并验收安装包（不上架），用于事前演练提前开工的路径。

## Acceptance Criteria

- `workflow_dispatch` 预演中，更新实测作业与 `windows` 主包作业同时运行，`verify` 等待两者；安装包的 Windows 构建在主包完成后开始，macOS 构建在 `version` 之后立即开始，三者都通过原有验收。
- 正式发版的安装包上架作业只在版本页公开后执行；便携包摘要与版本页不一致时失败，并给出补发指引（`test_desktop_installers.py` 覆盖）。
- 补发与修订标签触发的安装包工作流仍从版本页下载便携包并完成原有验收；临时分支 PR 触发的安装包预演通过。
- 下一次正式发版记录各作业起止时间，与 0.1.8 对比。

## Out of Scope

- 删除或跳过任何验收步骤（包括更新实测）。
- 修改 `publish-desktop.py` 的发布顺序与稳定频道切换逻辑。
- macOS 两种架构合并到同一运行机（会使 x64 只能经 Rosetta 验收）。
- 切换到自托管运行机。
