# Brief — npm 包经 GitHub Actions 可信发布

## Goal

- 让 Flower 的公开 npm 包在推送 tag 时由 GitHub Actions 校验并以 npm 可信发布（OIDC）发出，不再在本机登录 npm，并用这条流程发布 `@flower-ai/agent-runtime@0.3.0`。

## Scope

- 新工作流 `.github/workflows/npm-publish.yml`：推送 `@flower-ai/<包名>@<版本>` tag 触发；另留手动预演入口。
- 新发布脚本 `scripts/npm-release.mjs`（`check` / `pack` / `notes`）及其测试。
- `scripts/release-verify.mjs`：`--export-core` 推广为 `--export <包名>`，删除只服务本地发布的 `--publish-check`，同步测试。
- 根 `package.json` 删除 `release` 脚本；README「npm 发版检查」改写为新流程。
- 一并提交工作区里已准备好的 0.3.0 版本改动（9 个文件）。
- 用新流程发布 agent-runtime 0.3.0，并创建对应的 GitHub Release。

## Non-Goals

- 其它包的首次发布、发布顺序编排，以及积压的 4 份 changeset。工作流能发它们，但要等各自需要时再配置可信发布者、推 tag。
- 预发布（beta）通道；在 CI 里自动升版本或自动打 tag。

## Technical Overview

- `verify` job：解析 tag → `check`（tag 版本与 `package.json` 一致、公开包、该版本未发布、传递依赖的 `@flower-ai` 包精确版本已在 npm 上且 tarball 与本地打包一致）→ 构建与全部测试 → `pack`（Reviewer 依赖闭包内的包走 `release-verify` 仓外合成评审并导出同一份 tarball，闭包外的包隔离试装并核对入口文件）→ 抽取 CHANGELOG 段落 → 上传制品。
- `publish` job（仅 tag 推送）：再次确认版本未发布 → `npm publish <tarball> --access public --tag latest`，OIDC 自动带 provenance → `gh release create <tag> --latest=false`。
- 只有 `publish` job 有 `id-token: write` 与 `contents: write`；action 沿用仓库已固定的提交 SHA；Node 22 加固定的 `npm@11.18.0`。

## Context & Decisions

- 现状是按 README 在本机手动发布；这台机器没有登录 npm。仓库是公开仓库，`agent-runtime` 的 `repository` 指向本仓库，满足 provenance 条件。参照对象是 flower-trellis 的 `release.yml`。
- **【关键决定】一个工作流按 tag 发布任意公开的 `@flower-ai` 包，tag 沿用 Changesets 格式（上次发版已有 `@flower-ai/agent-runtime@0.2.0`）；本任务只实际发布 agent-runtime 0.3.0。**
- **【关键决定】发布成功后创建 GitHub Release，说明取自该包 CHANGELOG，不标 Latest；Desktop 自动更新读固定的 `flower-desktop-stable` 地址，不受影响。**
- **【关键决定】版本号与 CHANGELOG 仍在本地生成并提交；本地不再保留直接发 npm 的 `npm run release`，发布只能通过推 tag。**
- **【重要限制】依赖一致性比旧流程更严格：现在本地打包的 `flower-compliance@0.1.0` 与 npm 上的不一致，因此在 compliance 升版重发之前，依赖它的 Reviewer 会被拦下。本次的 agent-runtime 没有 `@flower-ai` 依赖，不受影响。**
- **【重要限制】每个包第一次走这条流程前，需要你在 npmjs.com 为它配置可信发布者（仓库 `SilentFlower/flower`，工作流 `npm-publish.yml`）。本次只需配置 agent-runtime。**
- **【重要限制】GitHub 只对默认分支 `main` 上的工作流开放手动触发，而 `main` 目前没有任何工作流文件，所以手动预演按钮要等合入 `main` 后才能用。本次正式推 tag 前，改为在本机用同一个脚本预演；推 tag 触发不受分支限制。**
- 不要用 `changeset tag`：它会给所有包的当前版本补打 tag，进而触发没准备好的包去发布。

## Risks

- **【交付风险】OIDC 发布和建 Release 只有第一次真实推 tag 时才能验证。如果在发布前失败，删掉远端 tag、修好后重打即可；如果已经发布但建 Release 失败，就手动补建。**

## Acceptance

- 推送 `@flower-ai/agent-runtime@0.3.0` 后工作流通过：npm 上出现 0.3.0 且带 provenance，仓外 `npm install --save-exact` 能装上，GitHub 出现对应的非 Latest Release。
- 脚本测试覆盖这些情况都会失败且不发布：tag 版本不一致、私有包、版本已发布、依赖未发布或与本地打包不一致。
- 正式推 tag 前，本机对 0.3.0 的 `check`、`pack`、`notes` 预演全部通过；构建、运行时、code-reviewer、Desktop 测试、脚本测试与 `release:verify` 通过。

## Next Step

- 启动任务后先写 `scripts/npm-release.mjs` 的 `check` 子命令及其失败用例。
