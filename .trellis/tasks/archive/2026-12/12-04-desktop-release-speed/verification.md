# 发版提速验收

## 本地

- `python3 -m unittest discover -s apps/desktop/testing -p 'test_desktop_installers.py'`：4 项通过，新增「便携包摘要须与版本页一致」：不一致时抛出补发指引且不上传，一致时上传安装器与 `INSTALLER-SHA256SUMS.txt`。
- `python3 -m unittest discover -s apps/desktop/testing -p 'test_desktop_release.py'`：7 项通过。
- 三个工作流经 PyYAML 解析；静态核对 `needs` 引用、表达式中的 `needs.X` 均已声明依赖、可复用工作流的必填输入与传入输入一致。
- `publish.py` 原有位置参数调用（含空 `revision`）仍可解析。

## 线上预演（临时分支 `ci/desktop-release-speed`，提交 `466ba43e`，已删除；PR #2 已关闭未合并）

| 运行 | 结果与时间 |
| --- | --- |
| 发行工作流 · 手动预演 47254312890 | 全部成功，7 分 42 秒。`windows` 02:47:45–02:53:07（5 分 22 秒）与 `windows-update` 02:47:45–02:54:59（7 分 14 秒）同时开始；`installer-macos` arm64 02:47:44–02:49:12、x64 02:47:46–02:52:56，在 `version` 后立即开工；`installer-windows` 02:53:09 在主包完成后开始，执行「取本次运行的便携包」并通过真实安装、启动、卸载验收，02:54:45 结束；`verify` 02:55:01 在 `windows-update` 之后开始；`publish`、`installers-publish` 跳过。制品含 `desktop-windows-x64`、`installer-win32-x64`、`installer-darwin-arm64`、`installer-darwin-x64`。 |
| 发行工作流 · PR 预演 47254310920 | 全部成功。`windows` 与 `windows-update` 同时开始，`verify` 在两者之后；安装包作业、`publish`、`installers-publish` 跳过。 |
| 安装包工作流 · PR 预演 47254310868 | 全部成功，3 分 39 秒。`builds` 以 `source: release` 从 0.1.5 版本页取便携包（「取本次运行的便携包」跳过），Windows 与两种 macOS 通过原有验收；`publish` 跳过。 |

对照 0.1.8（Windows 主包 11 分 41 秒、版本页公开后安装包另需 13 分 20 秒）：本次预演到 `verify` 结束为 7 分 42 秒，安装包在此之前已全部验收完毕。正式发版另有 `publish`（约 1.5 分）与上架（约 1 分），实际耗时以下次正式发版记录为准。
