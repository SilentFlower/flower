# macOS Actions 接口

在对应架构的 macOS runner 上，从仓根执行以下命令。arm64 与 x64 都使用目标架构的 Node 和 Electron 运行验收。

```sh
npm ci
npm run build
node apps/desktop/scripts/release-macos.mjs --version 1.2.3 --arch arm64 --output "$RUNNER_TEMP/flower-macos-arm64"
node apps/desktop/testing/verify-macos-release.mjs --version 1.2.3 --arch arm64 --output "$RUNNER_TEMP/flower-macos-arm64"
```

Intel 把两条命令中的 `arm64` 换成 `x64`。输出中包含 `Flower-Desktop-1.2.3-darwin-arm64.dmg`、`Flower-Desktop-1.2.3-darwin-arm64.zip`、`flower-desktop-mac-arm64.json`，Intel 文件名使用 `x64`。安装验证脚本直接读同目录制品。固定稳定标签为 `flower-desktop-stable`，清单的 `updateTo.url` 指向架构对应的版本化 ZIP。

正式标签任务为稳定制品的组包与验收两步设置 `FLOWER_MAC_REQUIRE_SIGNING=1`。正式组包传入以下五个变量，任一缺失都会报错。手动预演可省略全部五个变量。验收脚本可接收 `APPLE_TEAM_ID` 来核对签名身份。

- `MAC_CERTIFICATE_P12` 为 Developer ID Application 证书和私钥 PKCS#12 的 Base64。
- `MAC_CERTIFICATE_PASSWORD` 为 PKCS#12 密码。
- `APPLE_ID` 为公证账号。
- `APPLE_APP_SPECIFIC_PASSWORD` 为该账号应用专用密码。
- `APPLE_TEAM_ID` 为 Developer ID 所属十位 Team ID。

正式应用 Bundle ID 固定为 `com.silentflower.flower-desktop`。正式组包以 Developer ID Application 和安全时间戳签出应用及 DMG。应用和 DMG 分别提交 Apple 公证并装订票据。正式验收对 ZIP 解出的应用、DMG 中的应用和 DMG 核验签名及票据，同时对 ZIP 应用执行 Gatekeeper 检查。无凭据预演使用隔离的 `.preview`，更新面板显示预演状态。验收脚本从 DMG 启动应用，以独立资料目录验证中文文件预览、实际 PTY、回环模型和重启历史。

正式和 QA 签名每次都创建专用临时钥匙串，签名命令显式使用该钥匙串。导入步骤结束即删除临时 PKCS#12 文件。组包成功或报错时运行 `security delete-keychain`。临时目录始终进入清理步骤。钥匙串清理失败将使组包命令报错。

## 正式标签矩阵中的回环升级演练

两次 QA 组包使用同一 Developer ID Application 证书，只需 `MAC_CERTIFICATE_P12`、`MAC_CERTIFICATE_PASSWORD`、`APPLE_TEAM_ID`。两版使用固定 `.qa` Bundle ID、同一架构和同一回环源。QA 的签名关闭安全时间戳服务，应用、ZIP 和 DMG 均无需提交公证或装订票据。演练仅在原生 Mac runner 内使用 ZIP 和清单。将 QA 输出放到正式制品上传目录之外。

```sh
arch=arm64
source="http://127.0.0.1:43431/flower-desktop-mac-${arch}.json"
FLOWER_MAC_REQUIRE_SIGNING=0 node apps/desktop/scripts/release-macos.mjs --version 1.2.3 --arch "$arch" --output "$RUNNER_TEMP/flower-mac-previous" --qa-source "$source"
FLOWER_MAC_REQUIRE_SIGNING=0 node apps/desktop/scripts/release-macos.mjs --version 1.2.4 --arch "$arch" --output "$RUNNER_TEMP/flower-mac-next" --qa-source "$source"
node apps/desktop/testing/verify-macos-update.mjs --from-version 1.2.3 --from-dir "$RUNNER_TEMP/flower-mac-previous" --version 1.2.4 --arch "$arch" --output "$RUNNER_TEMP/flower-mac-next" --qa-source "$source"
```

脚本检查同一架构的回环 JSON 和 ZIP 请求，等待工作台进入已下载状态，正常退出后确认 Squirrel 在原位置替换应用，再用同一个隔离资料目录验证新版本。新旧应用均核对 Developer ID、完整签名和 Hardened Runtime，并比较叶证书 SHA-256 指纹。验收可用 `APPLE_TEAM_ID` 明确核对发布团队。QA 的验收条件以签名及实际升级为准。

## 本地验证

- Linux 上完成 `npm run build`、`npm run typecheck`、定向 Biome 和 `git diff --check`。
- Desktop 全量 153 项，151 项通过，2 项仅 Windows 的文件占用用例跳过。Mac 单测覆盖双架构清单、预演更新隔离、Electron 状态事件、任务忙碌门禁和显式重启交接。日志为 `/tmp/flower-mac-release-desktop-test.log`。
- 拆分回环 QA 公证路径后复跑 15 项 Mac 更新、Windows 更新和原生面板定向测试，全部通过。新增测试覆盖 QA 仅用证书签名、正式路径要求公证凭据以及模式互斥。
- 在两个干净的依赖装配轮次分别指定 Darwin arm64 和 x64，`npm ci` 均安装 307 个生产依赖。检查了对应架构的 Mach-O `spawn-helper`、`pty.node` 和实际使用的 PDF.js、Markdown、终端资源。根锁文件含目前 Biome 声明的全部 8 个可选平台包。
- Apple Silicon 和 Intel 的真实 Electron 启动、Developer ID 公证、DMG 验收和签名跨版本升级待对应原生 runner 执行。

参考 [Electron 原生更新](https://www.electronjs.org/docs/latest/tutorial/updates)、[锁定的 Squirrel 代码签名验收](https://github.com/Squirrel/Squirrel.Mac/blob/fffea30e4a339a7f7d69a3391314b72548d209bd/Squirrel/SQRLCodeSignature.m)、[Apple 直接分发打包](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution)。
