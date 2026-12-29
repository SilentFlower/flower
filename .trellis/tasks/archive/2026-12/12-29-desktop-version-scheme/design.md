# 设计：桌面版版本号

## 1. 现有约束

- `workbench/desktop-version.mjs`：`versionPattern` 收 `X.Y.Z` 与 `X.Y.Z-N`（N 为 2～9999），`newerVersion` 把不带 N 的当第 1 次。
- `scripts/PortableLauncher.cs`：同样的写法，标签 0.1.21 起才有；读标记时忽略不认识的字段。启动器只在安装时放下，自动更新不换它。
- `installer/windows.iss` 的 `ParseVersion`、`mac-update-install.mjs`、`portable-update-install.mjs` 都按上面的写法。
- 有没有发过稳定版只有线上日志（`flower-desktop-changelog.json` 的 `stable`）知道；随包的一份不带这一项。
- 企业包不改 app.asar：程序里是开源版本，完整版本写在 `flower-desktop-build.json`。

## 2. 方案对比

| | A：包里仍写 `X.Y.Z-N`，只改显示与发布入口 | B：包里真写 `X.Y.Z-beta.N` |
| --- | --- | --- |
| 旧客户端 | 直接能更新 | 清单、启动器、安装器都不认，要重装 |
| 转正 | 同一个包 | 版本写在包里，要重新打包 |
| 代价 | 文件名里看到 `-N`；没取到日志时显示 `X.Y.Z (N)` | 过渡版、两套比较规则 |

取 A。对外的地方（界面、标签、发布页标题、说明文件名）都写 `-beta.N`，只有文件名与包内标记写 `-N`。

## 3. 契约

- `desktop-version.mjs` 新增：
  - `versionLabel(version, stable)`：`stable` 为真 → `X.Y.Z`；为假 → `X.Y.Z-beta.N`；不知道 → `X.Y.Z (N)`，N 为 1 也写 `(1)`，不冒充稳定版。0.0.x、0.1.x 原样返回。
  - `parseLabel(label)`：`X.Y.Z-beta.N` → 包里的版本；0.0.x、0.1.x 只收原来的写法；其余为空。
  - `packagedVersion`：标记的 `base` 等于程序版本时用标记的 `version`，否则用程序版本。新程序不会配上没有 `base` 的旧标记（两者一起打包），不留旧分支。
  - `sameRelease(left, right)`：是不是同一个号。
- 企业标记加 `base`（所用开源版本）。`package:enterprise`、`package:enterprise-mac` 的 `--build N` 换成 `--release <企业版本>`，不给时与开源版本相同；开源载荷低于 0.2.0 时拒绝 `--release`（那时的程序不认 `base`，装上后再也收不到更新）。
- 「Office 文档」技能的最低版本比的是开源版本：改传 `app.getVersion()`。
- 更新状态加 `currentLabel`、`label`、`base`，`ahead` 与日志的 `latest` 给显示用的写法；日志视图每一版加 `label`。原来的 `version`、`currentVersion` 不变，仍作键与比较。
- 开源标签：`flower-desktop-v<标签写法>`、`flower-desktop-promote-v…`、`flower-desktop-installers-v…`、`flower-desktop-setup-v…-rN`，由 `scripts/version.mjs` 换成包里的版本；流水线把包里的版本与标签写法分开传（`number`、`label`）。推送发版标签时不带后缀的一律拒绝；0.1.x 的补发与转正照旧。
- 发布页标题：测试版 `Flower Desktop X.Y.Z-beta.N`，转正时改成 `Flower Desktop X.Y.Z`。
- 说明文件：`release-notes/X.Y.Z-beta.N.txt`；`readNotes` 用 `parseLabel` 认文件名，0.1.x 照旧。
- 企业仓库：版本写在 `package.json` 的 `version`（`1.0.0-beta.1`），两个平台的作业都读它，去掉流水线变量 `BUILD`。
- 检查：稳定频道已经是 `X.Y.Z`（任意 N）时，拒绝再发同一个 `X.Y.Z` 的别的 N；转正只能转这个号最新的测试版，且只能转一次；重跑同一版不受影响。
- 开源 Mac 原生更新器不读日志，主进程启动后和每 4 小时另取一次，否则认不出自己是测试版。

## 4. 失败与兼容

- 旧客户端读新清单、新日志：版本写法没变，字段只加在企业标记里，旧更新器与启动器不看多出的字段。
- 0.1.20 及更早安装的开源 Windows 版：启动器不认 `-N`，更新到带 N 的版本时留在原版并提示失败，要重装一次。企业版最早发出的是 0.1.25，不受影响。
- 回退到旧程序：旧程序不认 `base`，但它的标记也是旧的，各读各的。
- 下载页（另一仓库）直接显示清单里的版本：企业版第一次转正前要改成去掉 `-N`。

## 5. 验证

- 单测：写法互换、三种显示、企业标记、日志视图、发布器的标签与检查、流水线脚本。
- 真实包：旧版 → 企业 1.0.0（同一开源载荷，`--release`）→ 1.0.0-2，在 Windows 上走一遍更新与显示。
