# 设计
以 flower-desktop-vX.Y.Z 为源码标签，每版在 GitHub Release 提供各平台首装。固定 flower-desktop-stable Release 承载现有 Windows 清单和版本化更新 ZIP；macOS 按架构提供原生 Squirrel 清单与签名 .app 的 ZIP。把版本化二进制先上传、再更新稳定清单。并发序列化并防止旧标签降低稳定版本；重试复用已发布制品。正式 Mac 构建采用 Developer ID，证书不入仓库。预演在原生 runner 产物中验证，公开上传交给标签事件。
