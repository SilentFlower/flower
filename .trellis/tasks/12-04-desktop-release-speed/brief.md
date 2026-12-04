# Brief — Desktop 发版提速：更新实测并行、安装包提前、macOS 排队

## Goal

- 缩短从推送版本标签到「稳定频道可更新」和「首装安装包上架」的时间，不减少任何验收。

## Scope

- 发行工作流 `desktop-release.yml`：Windows 更新实测拆为与主包并行的作业；安装包的构建与验收不再等版本页公开，新增上架作业在版本页公开后执行。
- 新的可复用构建工作流 `desktop-installer-builds.yml`：承接 Windows 安装器与两种 macOS DMG 的构建验收，Windows 可从版本页或同一次运行的制品取便携包。
- 安装包工作流 `desktop-installers.yml`：补发、修订标签与 PR 预演改为调用上述构建工作流，行为不变。
- `apps/desktop/installer/publish.py`：上架前核对便携包摘要与版本页一致，并补测试。
- 规范 `public-release.md` 与维护者说明 `apps/desktop/RELEASE.md`。

## Non-Goals

- 删除或跳过任何验收（包括更新实测）。
- 改动稳定频道的发布顺序与切换逻辑。
- 把 macOS 两种架构合并到同一台运行机（x64 只能经 Rosetta 验收）。
- 自托管运行机。

## Technical Overview

- 标签推送后，`version` 之后同时启动：Windows 主包、Windows 更新实测、两种 macOS DMG；Windows 主包完成后立刻开始 Windows 安装器。
- `verify` 等待主包与更新实测都成功，`publish` 仍只依赖 `verify`。
- 新的 `installers-publish` 等版本页公开且安装包验收通过后上架：先核对本次便携包与版本页上公开的便携包摘要一致，再上传安装包与 `INSTALLER-SHA256SUMS.txt`。

## Context & Decisions

- 0.1.8 实测：全程 27 分钟。
  - Windows 主包 11 分 41 秒，其中更新实测 6 分 29 秒。
  - 安装包要等版本页公开后才开工，用时 13 分 20 秒，其中 Apple 芯片 DMG 排队 10 分钟。
- **【关键决定】macOS 两种架构仍在各自原生运行机上组包与验收，只是改为和 Windows 主包同时开工，让排队时间与主包构建重叠。验收强度不变。**
- **【关键决定】安装包失败仍不阻断稳定频道：`publish` 不依赖任何安装包作业。已安装的用户照常收到更新，安装包可以事后补发。**
- **【重要限制】版本页公开后重跑、本次重建的便携包与公开的不一致时，上架作业拒绝上传，并提示用 `flower-desktop-installers-vX.Y.Z` 补发，保证安装器包裹的就是公开的便携包。**
- **【关键决定】`workflow_dispatch` 预演额外构建并验收安装包（不上架），用于事前演练提前开工的路径，会多占约 7 分钟 macOS 运行机时间。PR 预演不跑安装包，与现在一致。**
- 预期：打标签到稳定频道约 9～10 分钟，全程约 11～15 分钟，取决于 macOS 排队。

## Risks

- **【交付风险】工作流改动只能在 GitHub 上实跑验证。检查阶段会把改动推到临时分支 `ci/desktop-release-speed`，向 `v2` 开 PR，并手动触发一次发行工作流预演；这些预演不发布版本，会消耗 Actions 时长。通过后关闭 PR、删除分支。**
- 可复用工作流读取调用方同一次运行的制品，由预演实际验证。
- 实际提速幅度要到下一次正式发版才能完整测得。

## Acceptance

- 预演中更新实测与 Windows 主包同时运行，`verify` 等待两者。
- Windows 安装器在主包完成后开始，macOS DMG 在 `version` 之后立即开始，都通过原有验收；`publish` 与上架作业在预演中跳过。
- 便携包摘要一致时上架，不一致时拒绝并给出补发指引（单元测试覆盖）。
- 补发、修订标签与 PR 触发的安装包流程不变，临时分支 PR 的安装包预演通过。
- 下一次正式发版记录各作业起止时间，与 0.1.8 对比。

## Next Step

- 先改 `publish.py` 并补摘要核对测试，再拆分工作流。
