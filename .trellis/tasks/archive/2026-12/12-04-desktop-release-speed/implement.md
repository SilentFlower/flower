# 实施计划：Desktop 发版提速

## 步骤

1. `apps/desktop/installer/publish.py`：CLI 改 `argparse`，`publish()` 增加 `portable` 参数与版本页便携包摘要核对；`apps/desktop/testing/test_desktop_installers.py` 补一致与不一致两例（不一致时不上传）。
2. 新建 `.github/workflows/desktop-installer-builds.yml`：从 `desktop-installers.yml` 平移 `windows`、`macos` 作业，加 `platform`、`source`、`sha` 输入与 `source=run` 分支。
3. `desktop-installers.yml`：构建作业改为调用可复用工作流，`publish` 依赖与条件同步；去掉 `workflow_call`；PR 路径加入新文件。
4. `desktop-release.yml`：拆出 `windows-update` 作业；`verify` 依赖与条件加入它；去掉对 `desktop-installers.yml` 的调用，新增 `installer-macos`、`installer-windows`、`installers-publish`。
5. 文档：`public-release.md`（发布顺序、首装安装包一节、Windows 升级验收所在作业）、`apps/desktop/RELEASE.md:48`。

## 验证

- `python3 -m unittest discover -s apps/desktop/testing -p 'test_desktop_installers.py'`、`-p 'test_desktop_release.py'`。
- 静态：三个工作流用 PyYAML 解析；脚本核对每个 `needs` 引用的作业存在、`uses` 指向的文件存在、调用输入与 `workflow_call` 声明一致。
- 线上预演（检查阶段，不动 `v2`）：把工作区改动提交到临时分支 `ci/desktop-release-speed` 并推送，向 `v2` 开 PR，触发 `desktop-release.yml`（0.0.1，核对 `windows` 与 `windows-update` 同时开始、`verify` 等待两者）与 `desktop-installers.yml`（0.1.5 样本，`source=release`）预演；再执行 `gh workflow run desktop-release.yml --ref ci/desktop-release-speed -f version=0.0.1`，核对两个安装包构建按预期时机开始并通过，`publish` 与 `installers-publish` 跳过。
- 预演通过后关闭 PR、删除临时分支；正式提交仍按 Push 流程提交到 `v2`。

## 回退点

- 单个提交；回退即还原上述文件。
- 预演失败时不打正式标签，修复后重跑预演。
