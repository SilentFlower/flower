# Mac 企业包：Linux 上组包与不依赖苹果证书的自动更新

## Scenario: 开源 Mac 免费分发版 + 企业目录组合成企业 Mac 包，企业频道由自己的换版脚本更新

### 1. Scope / Trigger

- 触发：改动 `scripts/package-enterprise-mac.mjs`、`scripts/mac-archive.py`、`workbench/mac-update-install.mjs`，`desktop-update.mjs` 的 `platform`，以及 `main.mjs` 里的 `macInstallation`、`nativeMacUpdater`、Mac 的 `appVersion`。
- 为什么要 code-spec：没有苹果开发者证书，只能用临时签名，Squirrel.Mac 用不了；而 Electron 在 Mac 上靠包内名字找辅助进程，改错一处，应用一启动就退出，而且只有真机才看得出来。策略、身份与通用企业更新见 [企业安装包](./enterprise-package.md)；上位设计见企业仓库任务 12-25-mac-enterprise 的 design.md。

### 2. Signatures

- 打包：`packageEnterpriseMac({ dmg, arch, version, source, output, release?, notes?, tools })`
  - `tools.extract`/`sign` 缺省为 `7zz x -snl`、`rcodesign sign`，按 `FLOWER_7ZIP`/`FLOWER_RCODESIGN` 或 PATH 查找。
  - CLI：`npm run package:enterprise-mac -- --dmg … --arch arm64|x64 --version <开源版本> <企业目录> <新输出目录> [--release 企业版本] [--notes 文件]`。
  - 输出 `Flower-Desktop-<版本>-darwin-<arch>.zip` 与 `flower-desktop-update-darwin-<arch>.json`，清单字段同 Windows 清单。
  - 企业目录校验（`readEnterpriseSource`）与输出检查（`outputTarget`）和 Windows 共用。
- 更新：
  - `desktopUpdateChannel({ id: "enterprise", manifestUrl, appId, platform: "darwin-<arch>" })` 读策略地址同目录的 `flower-desktop-update-<platform>.json`；
  - `findMacInstallation({ executable, version, appId, userData, name })` → `{ app, root, version, channel, appId, platform }` 或 `{ unavailable: 原因 }`；
  - `stageMacVersion`/`startMacUpdate` 按更新器的 `stage`/`startInstall` 契约注入；
  - `macSwapScript` 为换版脚本。

### 3. Contracts

- **载荷**：开源版本页的 `*-darwin-<arch>-manual.dmg`。`CFBundleIdentifier` 是开源标识（含 `.preview`），`CFBundleShortVersionString` 等于 `--version`，主程序 Mach-O 架构等于 `--arch`。组合后的 `CFBundleShortVersionString` 是企业版本去掉 `-N`（转正后同一个包仍对），程序读的是标记，规则同 [Windows 企业包](./enterprise-package.md)。DMG 里没有构建标记，所以接口版本用同版本工具源码的 `pluginApiVersion`，企业侧保证源码 ref 与载荷同版本。
- **身份**：
  - **`CFBundleName`、`CFBundleExecutable`、辅助程序目录与可执行文件名一律不改**。Electron 按主包未本地化的 `CFBundleName` 找 `<名字> Helper*.app/Contents/MacOS/<同名>`，找不到就 `LOG(FATAL)`。打包前后各断言一次四个 Helper 都在。
  - `CFBundleDisplayName` 登记的是「文件名应该叫什么」：访达只在它与实际文件名相同时才显示 `InfoPlist.strings` 里的名字，否则显示文件名（2026-12-30 在 macOS 26.2 实测）。自动更新不改文件名，所以写了 `product.formerNames` 时登记第一个旧名：改名前装的显示新名，新装的文件名本来就是新名。
  - 只改外层目录名、`CFBundleDisplayName`、主包 `CFBundleIdentifier`（换成 `appId`）与辅助程序标识（开源前缀整体换成 `appId`）。菜单栏名字靠每个 `*.lproj/InfoPlist.strings`（UTF-16 带 BOM）。
  - plist 只按键替换，每个键要恰好命中一次。
- **企业内容**：`Contents/Resources/` 下放 `enterprise.json`、`extensions/`、头像，标记为 `flower-desktop-build.json`（platform `darwin-<arch>`）。`product.macIcon` 覆盖 `CFBundleIconFile` 指向的图标。改完后 `rcodesign` 递归重做临时签名，不带 entitlements，与开源免费版一致。
- **主进程**：
  - Mac 企业包的 `appVersion` 读 `process.resourcesPath` 里的标记。
  - 有企业更新地址时建通用更新器（`findInstallation: () => macInstallation`），开源 Mac 仍走 Squirrel。
  - 「立即重启」只有 Squirrel（`nativeMacUpdater`）走 `onQuit` 交接，其它一律 `app.quit()`，在 `will-quit` 交接一次。
  - 企业版回退状态不带 `installPolicy: "on-exit"`（那是 Squirrel 的说法）。
- **密钥不进系统钥匙串**（`workbench/local-secrets.mjs`，开源 Mac 版同样）：钥匙串按签名认程序，没有 Team ID 的包（临时签名、自签名都算）每次更新都被当成新程序，要重新输开机密码，取消就读不出登录凭据。主进程一律用 `vault`，Mac 上是 `local-workbench/secrets.key`（0600）加密，别处是 `safeStorage`；新代码不要直接用 `safeStorage`，碰一下就会弹系统框。
  - 旧密文由 `adoptKeychain` 在第一次读取之前搬完，搬之前先向用户说明；新增存密文的文件不用加进去，它只搬以前的。用户拒绝系统弹框时（`isEncryptionAvailable()` 为假）整个停下、下次再问；钥匙串打开了仍解不开的只跳过那一条并改掉标记，不再为它问。
  - 代价是整个资料目录被拷走时解得开；有了开发者证书可以换回。
- **找安装**：可执行文件要是 `<应用>.app/Contents/MacOS/Flower Desktop`，标记的版本、频道、平台与 `appId` 都要对上。下列情况返回原因，更新器 `publish("unavailable", 原因)` 不联网：
  - 路径含 `/AppTranslocation/`（没拖进「应用程序」）；
  - 应用所在目录不可写；
  - 认不出当前安装。
  - 能认出时顺手删掉 `.<应用名>.old` 与 `.<应用名>.update`。
- **暂存**：
  - 先用同一句柄核对 `size` 与 SHA-256，再解到同目录的 `.<应用名>.update/<版本>/`（同卷，换版只需改名）。按版本分目录：已准备好的版本等退出时安装，又准备下一版时，下一版失败只删自己的目录；准备阶段不删别的版本（退出交接可能正用着），换版脚本换好后删整个暂存目录（只删 `.update` 结尾的），下次启动时也会清。
  - 条目只收文件、目录与符号链接，全部在唯一的顶层 `*.app/` 下；大小写与 Unicode 折叠后不许重名；链接目标要是相对路径、落在应用内；链接下不许有条目，链接最后才建。
  - 解完核对标记与芯片，macOS 上再跑 `codesign --verify --deep --strict`。
  - 回执恢复时每次都重新解压；文件 API 用 `original-fs`（包里有 `app.asar`）。
- **换版**：
  - `macSwapScript` 等进程退出（最多 60 秒，超时不动应用），然后 `rm -rf .old` → `mv 应用 .old` → `mv 暂存 应用`。第二次失败就改回去；需要时 `/usr/bin/open`。
  - 任一步失败写 `<资料目录>/mac-update/last-update-error.txt`，下次启动由更新页显示；还原也失败时写明旧版所在的隐藏路径。换好后重新打开失败不写（新版已就位，下次启动报错反而误导）。
  - `findMacInstallation` 建 `mac-update/` 失败（磁盘满、配额）时返回原因，不能抛错挡住建窗。
  - 旧版留到新版下次启动才删，新版起不来时可以手动恢复。没用原子交换（RENAME_SWAP 没有命令行入口），窗口只在两次改名之间。

### 4. Validation & Error Matrix

| 情况 | 结果 |
| --- | --- |
| DMG 的版本、芯片或标识不对，Helper 缺失，包里已有企业文件 | 打包失败，不留输出 |
| Mac 清单的平台或包名与芯片不符 | 拒绝该候选 |
| 摘要或大小不符；更新包有包外链接、链接下的条目、重名、多个顶层、缺必要文件 | 拒绝，暂存目录不留 |
| 第二次改名失败 / 等待退出超时 / 「App 管理」拦下改名 | 还原旧版或不动应用，写说明，员工可到下载页手动替换 |

### 5. Tests

- `testing/package-enterprise-mac.test.mjs`：
  - 改名与标识、内部名字不变；
  - `InfoPlist.strings`、图标、标记；
  - zip 里的链接与权限位、企业版本与 `base`；
  - 版本、芯片、标识不符时拒绝。
- `testing/mac-update-install.test.mjs`：
  - 找安装、给出原因与清理；
  - 暂存的摘要与条目检查；
  - 换版脚本用 `/bin/sh` 实跑（换版、还原、超时）。
- `testing/desktop-update.test.mjs`：Mac 频道地址与平台核对，`unavailable` 原因。
- `testing/local-secrets.test.mjs`：加解密、密钥文件损坏与读不了、搬迁、跳过与拒绝、按 Mac 启动。
- 未覆盖，需要真机：临时签名的放行与启动、「App 管理」对换版的拦截、更新后系统权限是否要重新授权、旧密钥从钥匙串搬出来的过程。
