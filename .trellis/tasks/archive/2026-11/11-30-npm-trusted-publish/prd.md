# npm 包经 GitHub Actions 可信发布

## Goal

参照 `flower-trellis`，让 Flower 的 npm 包由 GitHub Actions 在推送 tag 时发布，用 npm 可信发布（OIDC Trusted Publishing）代替本机登录与长期 token，并附带来源证明（provenance）。首个使用者是 `@flower-ai/agent-runtime`，`0.3.0` 用这条流程发出。

## Background

### 现状

- Flower 的 npm 包按 README「npm 发版检查」在本机手动发布：`version-packages` → `npm install --package-lock-only` → `npm run release:verify -- --export-core <tgz>` → `npm publish <tgz>` → `npm run release`（`README.md:66-82`）。本机目前未登录 npm（`npm whoami` 返回 401）。
- `.github/workflows/` 只有 Desktop 的 `desktop-release.yml`（`flower-desktop-v*` tag 触发）与 `desktop-installers.yml`，没有 npm 发布工作流，也没有通用 CI 工作流。
- 仓库 `SilentFlower/flower` 为公开仓库，满足 provenance 条件。`packages/agent-runtime/package.json` 的 `repository` 已指向该仓库并带 `directory`。
- 0.2.0 发布时由 Changesets 生成了 tag `@flower-ai/agent-runtime@0.2.0`。
- `scripts/release-verify.mjs` 支持 `--export-core <tgz>`（本机临时 registry 打包 Reviewer 及其 Flower 依赖，仓外试装 Reviewer 并跑合成 MR 评审，导出试装用的核心 tarball）与 `--publish-check`（`npm run release` 前核对目标 registry 的核心 SRI）（`scripts/release-verify.mjs:204-270`）。
- registry 现状：agent-runtime `0.2.0`、compliance/providers/tools-gitlab/ops-bot `0.1.0` 已发布；code-reviewer 本地 `0.1.1`、npm `0.1.0`；telemetry 与 observer 尚未发布。`.changeset/` 另有 4 份未消耗的 changeset（observer、telemetry、pi-1.6、telemetry-http-sink）。

### 参照：flower-trellis

`/root/project/flower-trellis/.github/workflows/release.yml`：推送 `v*` tag 触发；先复用 `ci.yml` 校验；`permissions` 含 `id-token: write`；Node 22 + 固定 `npm@11.18.0`；`npm publish --tag latest|beta`；从 CHANGELOG 抽取本版段落创建 GitHub Release。版本号与 CHANGELOG 由本地生成并人工把关。一次性前置：在 npmjs.com 包设置中把仓库与该 workflow 文件配置为可信发布者，之后无需 `NPM_TOKEN`。

### npm 可信发布要点

- 需要 npm ≥ 11.5.1、Node ≥ 22.14.0，GitHub 托管 runner，workflow 声明 `id-token: write`。
- 公开仓库与公开包自动生成 provenance；打进 tarball 的 `package.json` 中 `repository.url` 必须与仓库一致。
- 发布本地 tarball 时路径须以 `./` 开头，否则 npm 11 会把它当成 GitHub 简写去克隆。直接 `npm publish` 会重新打包工作目录，发布物与试装物可能不一致，应发布已校验的 tarball。

### 待发布的 0.3.0

工作区已有未提交的 0.3.0 版本准备（9 个文件）：agent-runtime `0.2.0 → 0.3.0`，code-reviewer 与 Desktop `0.1.1 → 0.1.2`（依赖改为 `0.3.0`），三份 CHANGELOG，`package-lock.json` 五处版本号，README 安装示例，消耗 `.changeset/agent-runtime-subagents.md`。本机 `release:verify -- --export-core` 已通过。

## Decisions

- D1 覆盖范围：同一个工作流按 tag 发布任意公开的 `@flower-ai` 工作区包，tag 沿用 Changesets 格式 `@flower-ai/<包名>@<版本>`。（2026-11-30 用户确认，理由是其它包后续也走这条流程）
- D3 发布成功后创建 GitHub Release：说明取自该包 CHANGELOG 中本版本段落，不标记为 Latest，Releases 页面顶部仍是 Desktop 安装包。Desktop 自动更新读固定的 `flower-desktop-stable` 下载地址，不受影响（`apps/desktop/workbench/desktop-update.mjs:9`、`desktop-update-macos.mjs:4`）。（2026-11-30 用户确认）
- D2 本任务实际只发布 `@flower-ai/agent-runtime@0.3.0`；其它包在各自需要发布时，配置 npm 可信发布者后推对应 tag 即可，首次发布顺序与积压的 4 份 changeset 不在本任务处理。（据用户“后面我们其他包也会”推断）

## Requirements

- R1 新增 tag 触发的 npm 发布工作流：从 tag 解析包名与版本，校验通过后用可信发布推送到 npm，不使用 `NPM_TOKEN`。
- R2 发布前校验：tag 版本与该包 `package.json` 一致；包为公开包；该版本尚未发布；它（传递）依赖的 `@flower-ai` 包的精确版本都已在 npm 上，且 npm 上的 tarball 与本地打包结果一致（否则用户装到的依赖不是这次测试过的代码）。任一不满足即不发布并给出原因。该依赖一致性检查是现有“核心 SRI 核对”（`npm run release` 的 `--publish-check`）的推广。
- R3 发布前在 runner 上完成构建与全部测试；Reviewer 依赖闭包内的包（agent-runtime、compliance、providers、telemetry、tools-gitlab、code-reviewer）还要通过 `release:verify` 仓外试装，发布的正是试装用的那份 tarball；闭包外的包打包后在隔离目录试装并加载入口。
- R4 版本号与 CHANGELOG 仍在本地生成、人工把关并提交，工作流只做发布；本地不再保留直接发布到 npm 的命令，避免绕过工作流。
- R5 README 的发版说明更新为新流程，包括每个包首次使用前在 npmjs.com 配置可信发布者的步骤。
- R7 发布成功后按 D3 创建 GitHub Release。
- R8 工作流支持手动触发预演：执行全部校验、构建、测试与打包，但不发布、不建 Release。GitHub 只对默认分支（`main`）上的工作流开放手动触发，而 `main` 目前没有任何工作流文件，预演按钮要等合入 `main` 后才可用；本任务的正式推 tag 前，在本机用同一脚本完成预演。tag 推送触发使用被打 tag 的提交里的工作流，不受分支限制。
- R6 用新流程发布 `@flower-ai/agent-runtime@0.3.0`，npm 上可按精确版本安装并带 provenance。

## Acceptance Criteria

- [ ] 推送 `@flower-ai/agent-runtime@0.3.0` tag 后，工作流完成校验并发布；npm 页面显示 0.3.0 及 provenance。
- [ ] tag 版本与 `package.json` 不一致、包为私有、版本已发布，或依赖的 `@flower-ai` 版本未发布、与本地打包结果不一致时，工作流失败且不发布，日志说明原因。
- [ ] `npm install --save-exact @flower-ai/agent-runtime@0.3.0` 可在仓外安装。
- [ ] 发布后仓库出现同名 GitHub Release，说明为该版本 CHANGELOG 段落，未标记为 Latest。
- [ ] 正式推 tag 前，本机用发布脚本对 `@flower-ai/agent-runtime@0.3.0` 完成校验、打包试装与 CHANGELOG 抽取预演，全部通过。
- [ ] 本地构建、运行时、code-reviewer、Desktop 测试、脚本测试与 `release:verify` 通过。

## Out of Scope

- 其它包的首次发布、发布顺序编排与 4 份未消耗 changeset 的处理（D2）。
- 预发布版本（beta 等）通道。

