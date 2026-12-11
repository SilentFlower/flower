# Flower

Flower 基于 [pi-mono](https://github.com/earendil-works/pi-mono) 构建。仓库包含 GitLab 代码评审、钉钉运维机器人、上线助手和 Observer 观测服务。

## 应用入口

| 应用 | 当前能力 | 运行方式 |
| --- | --- | --- |
| [GitLab 代码评审](apps/code-reviewer/README.md) | 根据 MR 变更选择评审清单并读取相关代码，通过 GitLab 工具提交行内和整体评论。已接入只读约束、审计和评审 trace。 | `flower-review`，通常由 GitLab CI 启动，一次评审后退出。 |
| [钉钉运维机器人](apps/ops-bot/README.md) | 接收钉钉 webhook，按会话管理历史并流式回复。配置 `REDIS_URL` 后使用 Redis 保存会话。 | `flower-ops-bot`，默认监听 `3000`，健康检查为 `/healthz`。 |
| [上线助手](apps/release-agent/README.md) | 在 prod MR 描述顶部生成上线面板，作者确认、审批人批准后自动合并、点上线 job、跟踪部署并观察线上，结果写回 MR 并通知钉钉群。agent 命令在只读沙箱容器中执行。 | `flower-release-agent serve` 与 `flower-release-agent sandbox` 两个容器同 Pod 部署，默认监听 `3000`，Webhook 为 `/hooks/gitlab`。 |
| [Flower Desktop](apps/desktop/README.Windows.txt) | 本地工作区、Agent 会话与文件交付。可配置模型、主题和首页内容。 | Windows x64 安装 EXE、便携 ZIP 及两种 Mac 架构的手动安装 DMG 通过 [GitHub Releases](https://github.com/SilentFlower/flower/releases) 分发，详见[桌面发行说明](apps/desktop/RELEASE.md)。 |
| [Observer](apps/observer/README.md) | 接收遥测与审计事件，经 SQLite 幂等入库，提供 trace 列表、回放和指标页面。 | Node 常驻服务，默认监听 `4810`。访问 `/traces`、`/metrics` 和 `/healthz`。 |

评审 CLI 通过 `pi-coding-agent` 的 print 模式运行。钉钉机器人直接使用 `pi-agent-core` 的 `Agent`，根据用户提供的信息和会话历史给出运维排查建议。评审 trace 可写入 JSONL，配置 HTTP sink 后可发送给 Observer。更早的设计和源码样例见 [架构手册](docs/intro.html)。

## 仓库结构

```text
flower/
├── apps/
│   ├── code-reviewer/       # CLI、评审清单、GitLab CI 示例及 Dockerfile
│   ├── ops-bot/             # 钉钉 webhook、会话与 Dockerfile
│   ├── release-agent/       # MR 上线面板、受守卫的合并与上线、沙箱与 Dockerfile
│   ├── observer/            # 事件接收、SQLite、页面资源与 Dockerfile
│   └── desktop/             # Electron 工作台、界面组件与 Windows 打包
├── packages/
│   ├── agent-runtime/       # 企业与桌面共享的 pi 核心
│   ├── flower-providers/    # 提供方注册和模型配置
│   ├── flower-tools-gitlab/ # GitLab 读取、评审评论与快捷指令转义
│   ├── flower-compliance/   # 工具调用合规策略
│   └── flower-telemetry/    # 事件归一化和遥测输出
├── docs/
└── .trellis/
```

npm 工作区包含八个公开包（原三个应用与五个共享包）和私有的 Flower Desktop。现有应用保留 `@flower-ai/flower-*` 包名，共享核心使用 `@flower-ai/agent-runtime`。Flower Desktop 0.1.5 提供 Windows x64 安装 EXE、便携 ZIP 和手动更新的 Mac DMG，聚合用的根包 `flower` 保持 `private`。三个 Dockerfile 均以仓库根目录作为构建上下文。

开源分支 `v2` 的桌面直接进入本地工作台。企业桌面的员工身份及公司网关在 `v2-company` 维护。

## 本地开发

需要 Node.js `22.19.0` 或更高版本及 npm `10` 或更高版本。开发和测试命令从仓库根目录运行。

```bash
npm ci
npm run build
npm test
```

构建后可单独运行 Node 双宿主验收。

```bash
npm run test --workspace @flower-ai/agent-runtime -- test/dual-host.test.ts
```

```bash
# 查看评审 CLI 的参数
node apps/code-reviewer/dist/cli.js --help

# 本地启动钉钉机器人和 Observer，分别在不同终端执行
npm run dev --workspace @flower-ai/flower-ops-bot
npm run dev --workspace @flower-ai/flower-observer
```

评审试跑、钉钉 webhook 和观测接流的变量见各应用说明及 [环境变量样例](.env.example)。运行 `npm run build` 会同时准备 Observer 随包分发的静态资源。修改布局或资源后，可从根目录运行 `npm pack --dry-run --workspaces` 检查发布包清单。

## npm 发版检查

npm 包由 GitHub Actions 的 [npm 发布工作流](.github/workflows/npm-publish.yml) 发出：推送 `@flower-ai/<包名>@<版本>` tag 后，工作流校验、构建、测试并试装，再用 npm 可信发布（OIDC）推送到 npm，附带 provenance，最后创建不标 Latest 的 GitHub Release，说明取自该包 CHANGELOG 的本版本段落。本地不再直接发布到 npm。

发布一个包：

1. 写好 changeset 后运行 `npm run version-packages`，只让本次要发的包的 changeset 被消耗（其余可暂时移出 `.changeset/` 再放回），再用 `npm install --package-lock-only` 同步锁文件；若锁文件出现与版本无关的改动，只保留版本字段。应用对 Flower 工作区依赖使用精确版本，Changesets 升版时同步依赖声明。
2. 本地预演：`npm run build` 后依次运行 `node scripts/npm-release.mjs check <tag>`、`pack <tag> <tarball 路径>`、`notes <tag> <输出文件>`，再提交并推送版本改动。
3. 包第一次走这条流程前，在 npmjs.com 的包设置中添加可信发布者：仓库 `SilentFlower/flower`，工作流 `npm-publish.yml`，环境留空。
4. 推送 tag：`git tag @flower-ai/<包名>@<版本> && git push origin @flower-ai/<包名>@<版本>`。不要用 `changeset tag`，它会给所有包的当前版本补打 tag，触发尚未准备好的包去发布。

工作流的发布前校验会拒绝：tag 版本与该包 `package.json` 不一致、私有包、已发布的版本，以及传递依赖的 `@flower-ai` 包未发布或 npm 上的内容与本地打包不一致（用户安装时拿到的依赖必须就是本次测试过的代码，此时先为该依赖升版并发布）。Reviewer 及其依赖的 Flower 工作区包随 `npm run release:verify` 的仓外试装一起验证：它在临时本机 registry 中提供这些制品，全新的仓外目录只安装 Reviewer，用安装出来的 `flower-review` 对合成 MR 跑正常评审，检查两条评论和 Observer 回读；发布的就是试装用的那份 tarball。其它包打包后在隔离目录试装，并核对入口文件。

工作流合入默认分支 `main` 后，可在 Actions 页面手动运行“npm 发布”预演某个 tag（只校验、构建、测试与打包，不发布）。发布前失败时删除远端 tag，修复后重打；已发布但创建 Release 失败时，手动运行 `gh release create <tag> --title <tag> --notes-file <说明文件> --latest=false` 补建。脚本测试：`node --test scripts/*.test.mjs`。宿主可通过 `npm install --save-exact @flower-ai/agent-runtime@0.4.0` 安装核心。

## v2 计划

整理现有应用与共享库的布局后，验证企业端和 Desktop 加载同一份 pi 核心。随后分批接入实际企业业务、公司 CI 和 Desktop。运维机器人进一步诊断、告警响应和巡检的设想见 [运维机器人后续规划](apps/ops-bot/README.md#后续规划)。

## License

[MIT](LICENSE) © silentflower
