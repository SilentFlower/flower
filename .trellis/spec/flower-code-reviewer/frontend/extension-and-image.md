# 扩展注册、观测审计与镜像运行层

### 5. 注册顺序(extension.ts)

`provider → telemetry → compliance(onBlock 接 telemetry) → tools(含 gitlab) → review-trace 监听`(2026-06-10 telemetry 任务调整):

- **telemetry 必须先于 compliance**:pi 的 tool_call handler 按注册顺序执行且 `{block:true}` 短路后续 handler;telemetry 先注册才能看到被拦截的调用意图(tool_call span 进 trace)
- compliance 的拦截结论经 `onBlock` 回调 → 产品层映射(`toolName`→`tool`)→ telemetry `recordSecurityEvent`(security_block outcome + SIEM `tool_blocked`)— 修复旧架构"被拦截调用漏审计"缺陷
- review-trace 的 `pi.on(tool_call)` 仍挂在 gitlab tools `pi.registerTool` 之后

### 6. CI 日志打印与观测采集(原 observability.ts,2026-06-10 迁入 flower-telemetry)

原 `observability.ts` 已删除,逻辑拆为两层(`@flower-ai/flower-telemetry`):

- **归一化层** `pi-adapter.ts`:turn 计时聚合(首字/响应头等字段语义**不变**,见该包 `TurnTiming` JSDoc:非空 text_delta 才算首字、不可测字段 undefined)
- **打印层** `consoleSink({format:"pretty"})`:多行中文分组 turn 摘要格式逐行保持;`format:"json"` 即原 spec 预判的"机器采集结构化 JSON 输出开关"(一行一事件带 traceId,为 ops-bot 多会话并发预留)

宿主侧约定不变 + 新增:

- `FLOWER_VERBOSE` 默认开,`0/false/off/no` 显式关(装配逻辑在 `telemetry-setup.ts`,关的是 consoleSink)
- `FLOWER_TELEMETRY_FILE`(默认 `flower-review-trace.jsonl`):JSONL trace 落盘,CI artifacts 收集,是评审质量回放评估的数据基座;run.ts 收尾写 line_comment / self_check / run_summary 三类 outcome + trace_end 后 `flushTelemetry()`
- 观测字段调整必须同步 flower-telemetry 的 `console.test.ts` / `pi-adapter.test.ts`(原 observability.test.ts 已随迁移删除)

### 7. SIEM 审计(原 flower-compliance audit.ts,2026-06-10 迁入 flower-telemetry siemSink)

- metadata-only 投影与 payload 字段兼容(session_start / tool_call+inputKeys / tool_result+isError / user / host);新增 `tool_blocked` kind(拦截事件)
- fail-open 行为不变:失败默认**完全静默**(不刷屏 CI 日志),`DEBUG_AUDIT=1` 才打单行 `[audit] 上报失败: <msg> (<code>)`;`AbortSignal.timeout(2000)`
- siemSink 是 critical sink:`FLOWER_TELEMETRY=0` 总开关只关 JSONL/console,审计通道不可关

### 8. Reviewer 镜像构建和运行层

从仓库根使用 `apps/code-reviewer/Dockerfile` 构建。公司镜像路径为 `192.168.27.236/base/flower-code-reviewer:<tag>`。

#### pi 1.6.0 依赖与验收

- builder 安装 reviewer 的 workspace 依赖闭包，运行 `npx tsc --build --force apps/code-reviewer/tsconfig.json`，随后执行 `npm prune --omit=dev --no-audit --no-fund`。根 `.dockerignore` 排除本地 `node_modules`、`dist` 和 `*.tsbuildinfo`，避免本地增量产物影响镜像构建。
- pi 1.6.0 沿用 npm 的实际解析布局。运行层复制裁剪后的 `node_modules`，保留 coding-agent 的嵌套依赖、动态加载模块与 photon WASM。Flower 工作区按 `package.json` 和 `dist` 复制，reviewer 另复制 `skills`。生成的声明与映射文件按 Dockerfile 在工作区 `dist` 内清理。
- builder 在 devDependencies 裁剪后从 reviewer、GitLab、providers 三处验证导入。reviewer 与 GitLab 检查 `pi-coding-agent` 和 `typebox`，providers 检查 `pi-ai` 和 `pi-coding-agent`。任一导入失败都使构建失败。
- 最终层验证 `flower-review --help` 的默认入口和 PATH wrapper、四份评审清单，以及 pi、TypeBox、pi-schema 和 photon WASM 的可用性。受控模型测试通过真实入口校验两种评论、合规、遥测和网关失败提示。

#### 历史镜像优化（2026-05-20 起）

| commit | 优化点 | image 大小变化 |
|---|---|---|
| `ba58509` | tsc --build 指定 reviewer + transitive deps,避免顶层 tsconfig refs 未 COPY package 触发 TS5083 | — |
| `e089aed` | `npm prune --omit=dev` 砍 devDeps(biome / typescript / vitest 等)| 727 → 466 MB(本地)/ 149.3 → 90.1 MiB(Harbor)|
| `d12b7b5` | koffi multi-arch 18 个砍到 musl_x64 1 个 | 466 → 434 MB / 90.1 → 82.8 MiB |
| `5252e2e` | 加 `/usr/local/bin/flower-review` PATH wrapper(GitLab CI script 模式可调,不依赖 ENTRYPOINT) | — |
| `839236d` | observability extension 集成 | — |
| `54641cb` | audit 失败改单行 warn | — |
| `7e847ea` | audit 默认静默 + 中文等级 + HTML 注释 marker | — |
| 2026-05-28 pi 0.76 后续 | pi shrinkwrap 重复依赖去重 + runtime 只复制 dist/package.json/skills + `.dockerignore` 控制 build context | 216.61 → 80.1 MB(`CONTENT SIZE`) |

累计减重:Harbor compressed 149.3 → 82.8 MiB(**−45%**);本地 727 → 434 MB(**−40%**)。

2026-07-06 的 pi 0.76 镜像事故中，`pi-coding-agent` 被提升到根级，`pi-ai` 位于 workspace 嵌套目录。旧版固定复制路径，失败又被整条命令末尾的 `|| true` 吞掉，导致业务评审报 `ERR_MODULE_NOT_FOUND`。当时使用的手工提升、去重和 koffi 裁剪属于旧版镜像记录，布局复现留档在 `.trellis/tasks/archive` 的 hotfix-reviewer-image-pi-ai 任务。

业务方接入侧 image tag 管理:
- 默认 `latest`(浮动跟 flower 仓 main HEAD)
- 锁版本场景:Runner `pull_policy=IfNotPresent` 限制下,**必须用 sha tag 才能强制拉新**(latest cache 命中不会自动更新)— 推荐业务方 `code-review: variables: { FLOWER_IMAGE_TAG: '<sha>' }`
