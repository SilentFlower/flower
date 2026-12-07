# 设计：Desktop 发版提速

## 作业图

```
desktop-release.yml（标签推送）
version ─┬─ windows（主包、首装与托盘验收、上传 desktop-windows-x64）─┬─ verify ─ publish ─┐
         ├─ windows-update（打 0.0.1/0.0.2，更新实测）─────────────────┘                     │
         ├─ installer-macos（uses builds: macos，源码 = github.sha）────────────────────────┤
         └─（windows 完成后）installer-windows（uses builds: windows，source=run）───────────┴─ installers-publish
```

- `verify.needs` 增加 `windows-update`，条件要求其 `success`；`publish` 不依赖任何安装包作业，安装包失败不影响稳定频道。
- `installer-*` 只在 `push`（标签）和 `workflow_dispatch` 运行；`installers-publish` 只在标签推送、本仓库且 `publish` 成功时运行。`installer-macos` 只在 `target == windows`（免费手动 DMG）时运行，与现在的 `manual_mac` 一致。

## 可复用构建工作流 `desktop-installer-builds.yml`

`workflow_call` 输入：`version`、`sha`（macOS 检出的源码提交）、`platform`（`all` / `windows` / `macos`）、`manual_mac`（布尔）、`source`（`release` / `run`）。

- `windows` 作业（`platform` 为 `all` 或 `windows`）：`source=release` 时沿用现有步骤，从版本页下载便携包与 `SHA256SUMS.txt`；`source=run` 时用 `actions/download-artifact` 取同一次运行的 `desktop-windows-x64`，只保留便携包，并按其实际摘要写本地 `SHA256SUMS.txt`，`build-windows.ps1` 的核对不改。Inno Setup 下载、构建、`verify-setup-windows.ps1`、截图与 `installer-win32-x64` 制品不变。
- `macos` 作业（`platform` 为 `all` 或 `macos`，且 `manual_mac`）：原样迁移，矩阵与原生运行机不变，检出 `inputs.sha`。
- 作业内容从 `desktop-installers.yml` 平移，不改步骤语义。

## `desktop-installers.yml`（补发、修订、PR 预演）

保留 `version` 与 `publish` 作业及全部触发器，中间两个构建作业改为一次 `uses: ./.github/workflows/desktop-installer-builds.yml`（`platform: all`、`source: release`、`sha`/`manual_mac` 取自 `version` 输出）。`publish.needs` 改为 `[version, builds]`，条件用 `needs.builds.result == 'success'`。`workflow_call` 入口移除：主发行工作流改为直接调用构建工作流。PR 触发路径增加 `desktop-installer-builds.yml`。

## 上架核对

`apps/desktop/installer/publish.py` 增加可选参数 `--portable-sha <hex>`：给出时，取版本页 `Flower-Desktop-V-win32-x64-portable.zip` 附件的 `digest`，必须等于 `sha256:<hex>`，否则抛出「安装器所含便携包与已公开版本不一致，请推送 flower-desktop-installers-vV 补发」，不上传任何文件。CLI 改用 `argparse`，原有 `folder version manual_mac [revision]` 位置参数兼容。

`installers-publish` 作业：检出、下载 `installer-*` 到安装包目录、下载 `desktop-windows-x64` 到另一目录并计算便携包 SHA-256，运行 `test_desktop_installers.py`，再执行 `publish.py <目录> <版本> <manual_mac> "" --portable-sha <hex>`。并发组沿用 `flower-desktop-installers-<版本>`。

## 兼容与回退

- 补发、修订标签与 PR 预演的输入、产物名和发布脚本参数不变。
- 回退：还原三个工作流文件与 `publish.py`，即恢复「版本页公开后调用安装包工作流」。
- 风险：可复用工作流与调用方共享同一次运行的制品，`source=run` 依赖这一点；预演会实际验证。

## 预期时间

关键路径约为 `max(windows ≈ 5 分, windows-update ≈ 8 分) + verify/publish ≈ 1.5 分`，打标签到稳定频道约 9～10 分钟；安装包在 publish 前已完成时，上架只需约 1 分钟，全程约 11～15 分钟，取决于 macOS 排队。
