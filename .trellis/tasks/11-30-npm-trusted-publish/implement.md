# npm 可信发布执行计划

## 前置

- 设计见 [design.md](design.md)。工作区已有 0.3.0 版本准备改动（9 个文件，见 PRD「待发布的 0.3.0」），本任务一并提交。
- 发布相关的外部动作（推 tag 触发发布）在代码提交后单独确认。

## 步骤

1. **发布脚本**：新建 `scripts/npm-release.mjs`（`check` / `pack` / `notes` 三个子命令，核心逻辑导出、可注入假 npm），新建 `scripts/npm-release.test.mjs`：tag 格式与预发布拒绝、工作区不存在、private、版本不一致、版本已发布、依赖未发布、依赖 integrity 不一致、闭包判定、CHANGELOG 段落抽取与缺失。
2. **试装脚本**：`scripts/release-verify.mjs` 的 `--export-core` 推广为 `--export <包名> <path>`；删除 `--publish-check` 与 `checkPublishTarget`，同步调整 `scripts/release-verify.test.mjs`。
3. **工作流**：新建 `.github/workflows/npm-publish.yml`（`verify` / `publish` 两个 job，tag 与 `workflow_dispatch` 触发，固定 action SHA，Node 22 + `npm@11.18.0`，`publish` 才有 `id-token: write` 与 `contents: write`）。
4. **入口与文档**：根 `package.json` 删除 `release` 脚本；README「npm 发版检查」改写为新流程（版本准备、预演、首次配置可信发布者、推 tag、建 Release 失败时补建）。
5. **本机预演**：`node scripts/npm-release.mjs check @flower-ai/agent-runtime@0.3.0`、`pack … "$tmp/package.tgz"`、`notes … "$tmp/notes.md"` 全部通过；反例：对 `@flower-ai/flower-desktop@0.1.2`（private）、`@flower-ai/agent-runtime@0.2.0`（tag 与 `package.json` 不一致）、`@flower-ai/flower-compliance@0.1.0`（已发布）、`@flower-ai/flower-code-reviewer@0.1.2`（依赖 agent-runtime 0.3.0 未发布）、`@flower-ai/flower-observer@0.1.0`（依赖 telemetry 未发布）运行 `check` 均失败并给出原因。
6. **规范**：在 `trellis-update-spec` 阶段评估是否新增 npm 发布契约文档。

## 验证命令

```bash
node --test scripts/*.test.mjs
npx tsc --build
npm test -w @flower-ai/agent-runtime
npm test -w @flower-ai/flower-code-reviewer
npm test -w @flower-ai/flower-desktop
npm run release:verify
npx biome check scripts package.json
python3 -c "import yaml,sys; yaml.safe_load(open('.github/workflows/npm-publish.yml'))"
```

## 发布（提交后单独确认）

1. 你在 npmjs.com 为 `@flower-ai/agent-runtime` 配置可信发布者：仓库 `SilentFlower/flower`，工作流 `npm-publish.yml`，环境留空。
2. 推送 tag `@flower-ai/agent-runtime@0.3.0`，观察工作流；成功后核对 npm 页面的 0.3.0 与 provenance、仓外 `npm install --save-exact`、GitHub Release（非 Latest）。

## 风险与回滚点

- 首次真实运行才能验证 OIDC 发布与 `gh release create`；本机预演覆盖其余步骤。
- 工作流失败在发布前：删除远端 tag，修复后重新打同名 tag。发布成功但建 Release 失败：手动 `gh release create`。
- 回滚到手动发布：git revert 本任务提交。
