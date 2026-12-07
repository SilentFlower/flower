# 开源桌面发行验收

| 验收项 | 本轮证据 |
| --- | --- |
| 公开候选范围 | 基于 `origin/v2@52c93b67`，独立 Git 索引生成 109 项差异，文件列于 `preview-files.txt`。 |
| Linux 构建与回归 | 根工作区 `npm run build`、`npm run typecheck`、`npm test` 均通过。全仓 858 项通过，2 项 Windows 专属用例跳过。更新器和安装契约另跑 35 项通过。 |
| 工作流与发布器 | actionlint v1.7.12 通过，Desktop 157 个文件通过 Biome，发行 Python 测试 5 项通过。覆盖错误摘要、错误架构下载地址、预演身份、版本倒退和频道切换恢复。 |
| 原生 Windows 构建 | 在 Windows Node 24 上用锁文件安装依赖、编译共享核心并打包。稳定模式的 0.1.5 首装 ZIP、最终 QA 模式的 0.0.2 首装 ZIP 均从解压目录顶层启动器打开了标记版本的实际窗口。 |
| 原生 Windows 更新 | 隔离桌面上旧 0.0.1 使用回环清单下载 0.0.2。正常关窗后顶层指针前移，重新打开新版可读回旧版设置。Windows 原生更新契约 28 项通过，2 项 POSIX 专属用例跳过。 |
| macOS 实测范围 | GitHub 上 Apple Silicon 和 Intel 两种原生 runner 均通过预演，核对 DMG 与 ZIP，启动应用并验收中文终端、工作区预览、回环模型和重启历史。Developer ID 签名、公证与签名跨版本替换属于正式标签验收。 |
| GitHub 三端预演 | [运行 45542968550](https://github.com/SilentFlower/flower/actions/runs/45542968550) 对应候选提交 `41cab8be28ca5cf72292091004a0262702e2fc44`，运行结论为成功。Windows runner 实测从首装 ZIP 启动 0.0.1，后台下载、退出安装 0.0.2 并读回旧设置。汇总作业通过五项发布器测试及九项制品校验。此次事件为 PR，三个 Actions 制品使用预演版本。 |
| GitHub 正式发行 | 按用户确认独立发布 Windows x64，macOS 暂缓。源码标签 `flower-desktop-v0.1.5` 对应 `e0a0092b7bfa6c85add60d9d528e888c277d95fd`。[正式运行](https://github.com/SilentFlower/flower/actions/runs/45552182754)在同一标签重跑发布作业后完成。已匿名读取版本页的四个附件，并核对稳定清单、更新包及版本页的 SHA-256。 |
| 公网自动升级 | 在 Windows 隔离桌面启动原 0.1.4 稳定版副本，从实际 GitHub 稳定频道下载 216124988 字节并进入 ready。正常关窗后指针变为 0.1.5，重新启动新版后读回旧版设置。 |

原生证据位于 `D:\FlowerPublicRelease-QA-D3zbzJ` 的 `smoke.log`、`smoke-final.log`、`retry-upgrade.log` 和 `native-contract-final.log`。验收完成后清理各轮构建素材，保留运行日志。

首装 ZIP 公开直链下载结果为 216241161 字节，SHA-256 与版本页的 SHA256SUMS.txt 一致。见本目录 evidence/。首发草稿短暂不可见的问题已在维护提交中改为按 ID 等待；[后续回归](https://github.com/SilentFlower/flower/actions/runs/45553882895)通过 Windows 原生验收和 7 项发布器测试。
