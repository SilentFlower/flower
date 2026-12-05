# npm 可信发布设计

## 1. 边界

- 版本号、CHANGELOG 与依赖声明仍由本地 `npm run version-packages`（Changesets）生成、人工把关后提交。工作流只负责：校验 → 构建与测试 → 打包与试装 → 发布 → 建 Release。
- 一个工作流文件服务所有公开的 `@flower-ai` 工作区包。npm 可信发布按包配置，每个包首次使用前在 npmjs.com 绑定 `SilentFlower/flower` 与 `.github/workflows/npm-publish.yml`。
- 不在 CI 里升版本、不自动打 tag、不处理积压的 changeset；Desktop 发行工作流不变。

## 2. 触发与权限（`.github/workflows/npm-publish.yml`）

```yaml
on:
  push:
    tags: ["@flower-ai/*@*"]          # Changesets 格式，例如 @flower-ai/agent-runtime@0.3.0
  workflow_dispatch:
    inputs:
      tag: { description: "预演的 tag，例如 @flower-ai/agent-runtime@0.3.0", required: true }
concurrency: { group: "npm-publish-${{ inputs.tag || github.ref_name }}", cancel-in-progress: false }
permissions: { contents: read }
```

- 仅主仓库运行（`if: github.repository == 'SilentFlower/flower'`）。
- `verify` job（`contents: read`）：解析与校验、构建、测试、打包试装，上传 tarball 与 CHANGELOG 段落为制品。
- `publish` job（仅 `push` 事件；`needs: verify`；`id-token: write`、`contents: write`）：下载制品，`npm publish`，建 Release。预演（`workflow_dispatch`）只跑 `verify`。
- Action 沿用仓库现有工作流固定的提交 SHA：`actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6`、`actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6`、`actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7`、`actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8`。
- 工具链：Node 22（`setup-node` 配 `registry-url: https://registry.npmjs.org`）后安装固定的 `npm@11.18.0`（可信发布要求 npm ≥ 11.5.1、Node ≥ 22.14，与 flower-trellis 一致）。

## 3. 发布脚本（`scripts/npm-release.mjs`）

纯 Node 标准库与 `child_process` 调用 npm，子命令供工作流调用，核心逻辑导出供测试注入假 npm：

| 子命令 | 行为 |
|---|---|
| `check <tag>` | 解析 `@flower-ai/<name>@<x.y.z>`（只接受稳定版 semver）；定位同名工作区；校验非 private、`publishConfig.access=public`、`version` 与 tag 一致、`npm view <name>@<version>` 为 404；对（传递）`@flower-ai` 依赖逐个确认 `npm view <dep>@<ver> dist.integrity` 存在且等于本地 `npm pack -w <dep> --dry-run --json` 的 integrity。输出包名、版本、目录、是否在 Reviewer 依赖闭包内，写入 `$GITHUB_OUTPUT`。 |
| `pack <tag> <out.tgz>` | 闭包内的包：调用 `release-verify.mjs --export <name> <out>`，复用其仓外 Reviewer 合成评审，导出试装用的同一份 tarball。闭包外的包：`npm pack -w` 后在隔离目录 `npm install <tgz>`（`@flower-ai` 依赖已由 `check` 保证在 npm 上），确认 `main` 与 `bin` 指向的文件存在；不导入入口，避免服务类包（observer、ops-bot）启动监听。 |
| `notes <tag> <out.md>` | 从该包 `CHANGELOG.md` 抽取 `## <version>` 到下一个 `## ` 之间的段落；找不到时失败。 |

失败信息为中文，写明具体原因（例如“依赖 @flower-ai/flower-compliance@0.1.0 在 npm 上的内容与本地打包不一致，请先为它升版并发布”）。

## 4. `release-verify.mjs` 调整

- `--export-core <path>` 推广为 `--export <包名> <path>`：包名须在 Reviewer 依赖闭包内，导出该包本次试装用的原始 tarball（`release-verify.mjs:300-304` 的写出逻辑不变，只换成按名查找）。
- 删除 `--publish-check` 与 `checkPublishTarget`（`release-verify.mjs:204-258`）：它只服务于本地 `npm run release`，其“目标 registry 核心 SRI 等于本次试装制品”的保护由 `check` 的依赖一致性校验推广覆盖。`scripts/release-verify.test.mjs` 中对应断言一并移除，`installReviewer` 与 `startRegistry` 的测试保留。
- 无参数运行（本地预演仓外试装）保持不变。

## 5. 工作流步骤

`verify`：checkout（`persist-credentials: false`）→ setup-node → `npm ci --ignore-scripts --no-audit --no-fund` → `npm run build` → `node scripts/npm-release.mjs check "$TAG"`（依赖一致性要比较本地打包结果，须在构建之后）→ `npm test` → `node --test scripts/*.test.mjs` → `node scripts/npm-release.mjs pack "$TAG" "$RUNNER_TEMP/package.tgz"` → `notes` → 上传制品（tarball、notes、包名与版本）。

`publish`：setup-node + npm 11 → 下载制品 → 再次确认版本未发布（防止并发或重跑重复发布）→ `npm publish "$RUNNER_TEMP/package.tgz" --access public --tag latest`（绝对路径，避免被当成 GitHub 简写；OIDC 自动带 provenance）→ `gh release create "$TAG" --title "$TAG" --notes-file … --latest=false`。

## 6. 本地发版流程（README 改写）

1. 写 changeset；需要发布时运行 `npm run version-packages`，只保留本次要发的包的 changeset 被消耗（其余可暂时移出），`npm install --package-lock-only` 同步锁文件（若引入与版本无关的锁文件改动则只保留版本字段）。
2. 本地预演：`npm run release:verify`；提交并推送版本改动。
3. 首次发布某个包前，在 npmjs.com 为它配置可信发布者（仓库 `SilentFlower/flower`，工作流 `npm-publish.yml`）。
4. 预演：工作流合入默认分支 `main` 后，可在 Actions 页面手动运行“npm 发布”预演该 tag（GitHub 只对默认分支上的工作流开放手动触发）；在此之前于本机运行 `node scripts/npm-release.mjs check|pack|notes <tag> …` 预演同一套步骤。
5. 推送 tag：`git tag @flower-ai/<name>@<version> && git push origin @flower-ai/<name>@<version>`。不使用 `changeset tag`，它会为所有包的当前版本补打 tag，进而触发未准备好的包发布。

根 `package.json` 删除 `release` 脚本，保留 `release:verify` 与 `version-packages`。

## 7. 取舍

- 依赖一致性比旧流程更严格：旧流程只核对核心 SRI。现状下 `flower-compliance` 本地打包与 npm 上 `0.1.0` 不一致（本地 `sha512-dFgF…`，npm `sha512-TMze…`），因此在 compliance 升版重发前无法发布依赖它的 Reviewer。这正是要拦住的情况，不影响本次 agent-runtime（无 `@flower-ai` 依赖）。
- 发布与建 Release 分两步：发布成功、建 Release 失败时，重跑会因版本已发布而在 `check` 失败；README 写明此时手动执行 `gh release create` 补建。
- 只接受稳定版本；预发布通道以后需要时再加 dist-tag 逻辑。
- 不引入 GitHub Environment 审批：推 tag 本身是人工动作；需要二次审批时可在不改脚本的前提下给 `publish` job 加 `environment`，并在 npm 可信发布者里同步填写。

## 8. 回滚

- 工作流或脚本问题：删除 tag 不会撤回已发布版本；未发布前删除远端 tag 即停止。
- 已发布版本有问题：按 npm 规则 72 小时内可 `npm unpublish <name>@<version>`（需要有发布权限的账号在本机执行），更常见的做法是发布修复版本。
- 恢复手动发布：恢复根 `release` 脚本与 `--publish-check`（git revert 本任务提交）。
