# 开源 Desktop 发版
用户要求从 GitHub Actions 自动生成 Windows 和 macOS 的首装与更新制品，随桌面三段版本标签发布到 SilentFlower/flower。Windows x64 0.1.4 现有客户端继续读取既定稳定清单。macOS 支持 Apple Silicon 与 Intel。应用内检查、后台下载、提示重启或正常退出更新沿用现有桌面交互，运行任务时保留现场。手工验证路径仅构建验收制品，不影响稳定频道。公开制品应对应标签提交，两个系统均构建成功后才进入稳定发布。

本次 0.1.5 按用户确认仅发布 Windows x64 首装和稳定更新。macOS 正式发行暂缓，双平台能力保留供后续选择。
