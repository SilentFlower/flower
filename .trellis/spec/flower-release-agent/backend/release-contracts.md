# Release Contracts

> 上线 agent 的可执行契约。改动合并、点 job、面板、沙箱或模型配置时先读本文件。

---

## Scenario: 受守卫的合并与逐个点 job

### 1. Scope / Trigger

- Trigger:agent 可以合并 prod MR、点击上线 job,属于生产写操作;守卫必须写在工具里,不能只靠提示词。

### 2. Signatures

```typescript
// src/gitlab.ts(主容器,机器人 Maintainer 令牌)
mergeMergeRequest(project: string, iid: number, sha: string): Promise<string>; // PUT /merge_requests/:iid/merge {sha}
playJob(project: string, jobId: number): Promise<Job>;                        // POST /jobs/:id/play

// src/orchestrator.ts(私有,经 release_merge / release_play_jobs 工具调用)
guardedMerge(project, iid): Promise<string>;
guardedPlay(project, iid): Promise<string>; // 每次只点下一个
```

### 3. Contracts

- `release_merge` 不变量:`state.status === "queued"`、`state.approved` 存在且 `approved.userId` 在 `config.approvers`、MR `opened`、`mr.sha === approved.sha`;合并请求带 `approved.sha`。
- `release_play_jobs` 不变量:
  - `state.status === "deploying"` 且有 `mergeCommitSha`;
  - 只在 `ref=targetBranch` 最新一条流水线点,该流水线 sha 必须是 `mergeCommitSha` 或其后代(沙箱 `git merge-base --is-ancestor`);
  - 按 `jobs.selected` 顺序只点下一个未点的 job;上一个 job 的 verify 未 `success` 时拒绝;
  - 只对 `manual` 状态调用 `playJob`;每点一个立即把 `played[name] = jobId`、`pipelineId` 写回面板。
- agent 只触发第一个 job;后续 job 由 `stepDeploy` 在前一个 verify 通过后调用同一个 `guardedPlay`。
- GitLab 写请求不自动重试;网络异常后回读 MR / job 状态再决定。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 批准后 HEAD 变化,或合并返回 409 | 退回 `pending_confirm`,清空 `confirmed` / `approved` |
| 合并返回其它错误且回读未合并 | `blocked`,通知提单人 |
| 合并请求网络异常但回读已合并 | 记录 `mergeCommitSha`,进入 `deploying` |
| 最新流水线不包含本次合并 | 拒绝点 job;打包等待超时后 `failed` |
| 上一个 job verify 未通过时再次调用 `release_play_jobs` | 抛错,不点击 |
| 任一 job 的 submit 或 verify `failed`/`canceled` | 停止,诊断后 `failed`,结果里列出未点击的 job |

### 5. Scenarios and Examples

- Normal:选中 `deploy-submit-a`、`deploy-submit-b` → 点 a → a 的 `deploy-verify-a` success → 点 b → b verify success → `observing`。
- Base/boundary:重启时 `played` 已有 a、`pipelineId` 已记录 → 只等 a 的 verify,再点 b;不会重复合并或重复点 a。
- Incorrect use:在 `flower-tools-gitlab` 里加 `gitlab_merge_mr` 工具,或一次循环点完全部 job。
- Correct handling:写能力放在 `src/gitlab.ts` + `orchestrator.ts` 守卫里;逐个点击,失败即停。

### 6. Tests Required

- `__tests__/orchestrator.test.ts`:完整一单只点已选 job;两个 job 逐个上线;第一个 verify 失败时第二个未点击且结果含“未点击的 job”;批准后 HEAD 变化不合并;最新流水线不包含合并时 `plays` 为空;重启后 `merges`、`plays` 均为空。

---

## Scenario: 面板状态签名与事件操作者鉴权

### 1. Scope / Trigger

- Trigger:状态写在组员可编辑的 MR 描述里,必须防止伪造批准。

### 2. Signatures

```typescript
encodeState(state: PanelState, key: string): string;          // `<base64url JSON>.<base64url HMAC-SHA256>`
decodeState(token: string, key: string): PanelState | undefined; // 签名不符或结构异常返回 undefined
readState(description: string, key: string): PanelState | undefined;
decide(state: PanelState | undefined, event: PanelEvent, context: DecideContext): Decision;
```

### 3. Contracts

- 标记:`<!-- release-agent:state:v1:<token> -->`,位于 `<!-- release-agent:panel:start:v1 -->` 与 `...:end:v1 -->` 之间;面板外的作者内容按原样保留(`extractPanel` / `replacePanel` 往返不变)。
- 勾选框行尾键:`<!-- ra:confirm -->`、`<!-- ra:approve -->`、`<!-- ra:reject -->`、`<!-- ra:job:<name> -->`;只认键,不认可见文字。
- 勾选差异以本服务最近写入的状态为基准(缓存 → 改动前描述里的有效标记 → 当前描述),不以事件前描述为基准。
- 授权:确认 / 改 job 只认 `event.actorId === mr.authorId`;批准 / 驳回只认 `config.approvers`;机器人自身事件(`config.gitlab.botUserId`)直接丢弃;`X-Gitlab-Event-UUID` 去重。
- 签名密钥 `RELEASE_STATE_KEY` 只在主容器。
- `persist` 写回前重新读取 MR 描述与标签,只替换面板部分。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 非作者确认或改 job | 复位,结果行写原因 |
| 非审批人批准 / 驳回 | 复位,结果行写原因 |
| 一次事件改了多项操作 | 整体拒绝 |
| 确认后改 job | 回到 `pending_confirm` |
| 状态标记被改动(签名失败) | 用基准状态重绘;重启后无有效标记时重新分析 |
| `features.execute=false` | 面板不渲染操作勾选框,任何勾选被拒绝;`persist` 不发群通知(只写面板和标签) |
| MR 为草稿 | `analyze` 直接返回,不写面板;转为正式 MR 后由定时对账补做分析 |

### 5. Scenarios and Examples

- Normal:作者勾 confirm → `pending_approval` 并 @审批人;审批人勾 approve → `queued`,记录 `approved.sha = mr.sha`。
- Base/boundary:作者与审批人是同一人时,两步都允许。
- Incorrect use:读取描述里的 `approved` 字段就入队上线。
- Correct handling:只有真实批准事件产生 `enqueueRelease`;恢复时只信签名有效的标记。

### 6. Tests Required

- `__tests__/panel.test.ts`:伪造标记解码为 undefined;作者内容往返不变;只读试运行无操作勾选框。
- `__tests__/transition.test.ts`:非作者 / 非审批人被拒、多项操作拒绝、确认后改 job 回退、HEAD 变化不批准。
- `__tests__/orchestrator.test.ts`:用错误密钥伪造 `queued` 后 `merges` 为空;通知期间作者补充的描述被保留。

---

## Scenario: 沙箱凭据隔离

### 1. Scope / Trigger

- Trigger:agent 读取组员可控的 MR 内容并能执行命令;写凭据不能被命令读到。

### 2. Signatures

```typescript
startSandboxServer(options: { token: string; workspace: string; port: number; host?: string }): Promise<Server>;
createSandbox(baseUrl: string, token: string): Sandbox; // operations: bash / read / write / edit
```

HTTP(`Authorization: Bearer <SANDBOX_EXEC_TOKEN>`):`POST /exec {command, cwd, timeoutSeconds}`、`POST /fs/read|write|mkdir|access {path,...}`、`GET /healthz`。

### 3. Contracts

- 同一 Pod 两个容器,同一镜像:`flower-release-agent serve`(写凭据)与 `flower-release-agent sandbox`(只读凭据),经 `127.0.0.1:4820` 通信,不共享 `/proc`。
- pi 会话把 `createBashToolDefinition` / `createReadToolDefinition` / `createWriteToolDefinition` / `createEditToolDefinition` 的 `operations` 换成沙箱转发,作为同名 `customTools` 覆盖内置工具,并用 `tools` 白名单只启用这些名字;内置工具定义用 `defineTool(...)` 包一层以收敛类型。
- 会话资源目录是主容器空目录:`noSkills` / `noPromptTemplates` / `noThemes` / `noContextFiles`。
- 超时约定与 pi 一致:`timeout` 单位为秒,超时抛 `timeout:<秒>`,中止抛 `aborted`。
- pi 的 bash 工具按 `ctx?.cwd || cwd` 取工作目录(会话 cwd 优先于工具定义的 cwd),文件工具也按会话 cwd 解析相对路径;会话 cwd 是主容器里专供资源发现的空目录,所以转发前必须经 `bindToWorkspace(operations, hostCwd, workspaceDir)` 把会话目录映射到沙箱工作区。
- spec 只经 `release_update_spec` 由主进程校验后提交;审批人等配置在只挂主容器的 ConfigMap。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 令牌不对 | 401 `unauthorized` |
| 命令 `cwd` 不在工作区 | 400 `bad_request` |
| 文件路径不在工作区 | 403 `path_outside_workspace` |
| 文件不存在 | 404,客户端还原为 `code=ENOENT` 的错误 |
| 命令超时 | 进程组 SIGKILL,客户端抛 `timeout:<秒>` |

### 5. Scenarios and Examples

- Normal:agent `bash` 执行 `git -C <repo> diff --stat ...`,命令在沙箱容器运行。
- Incorrect use:在主容器里只用 `spawnHook` 替换环境变量后执行 agent 命令——同 uid 仍能读 `/proc/1/environ`。
- Incorrect use:直接把 `sandbox.operations` 交给 pi 工具——bash 带着主容器的会话 cwd 转发,沙箱返回 400,agent 拿不到 diff(B3 部署时实际出现过)。
- Correct handling:命令和文件操作全部转发到沙箱容器。

### 6. Tests Required

- `__tests__/sandbox.test.ts`:错误令牌 401;超时抛 `timeout:1` 且保留已有输出;工作区外路径被拒;文件往返;未映射的会话 cwd 被拒(400)、`bindToWorkspace` 映射后 `pwd` 为工作区且文件落在工作区。
- 改动会话或工具后端时,用真实 pi 会话 + 本机沙箱服务 + 真实模型跑一次集成验证:让 agent 用 bash 执行 `pwd` 并经自定义工具上报,输出应为工作区路径(单元测试用假沙箱,覆盖不到 pi 对 cwd 的处理)。
- 部署后:在沙箱容器执行 `env`、`cat /proc/1/environ` 拿不到 `GITLAB_BOT_TOKEN` / `DINGTALK_ROBOT_SECRET`。

---

## Scenario: prod 流水线判定

### 1. Scope / Trigger

- Trigger:依赖部署模板的父子流水线结构(plan-pipeline 生成子流水线);判定错误会让每单误判失败或在旧流水线点 job。

### 2. Signatures

```typescript
packageState(jobs: Job[], selected: string[]): { kind: "waiting" } | { kind: "ready" } | { kind: "failed"; reason: string };
deployState(jobs: Job[], selected: string[]): { kind: "waiting" } | { kind: "done" } | { kind: "failed"; jobs: string[] };
verifyJobName(submitJob: string): string; // deploy-submit- → deploy-verify-,FC 同样适用
findTestMerges(sandbox: Sandbox, ref: RepoRef, sha: string): Promise<string[]>;
```

### 3. Contracts

- 合并后父流水线先跑 `plan-pipeline`,桥接 job 生成子流水线前 `getDownstreamPipelineId` 返回 undefined;子流水线 job 为空时 `packageState` 必须返回 `waiting`。
- 子流水线已有 job 但缺少选中的 job → `failed`;package / build 阶段 failed/canceled → `failed`;submit `manual` / `running` / `success` → 就绪。
- `deployState`:submit 或 verify `failed`/`canceled` → failed;verify `success` 才算完成。
- 合入过 test 的判定:`git rev-list origin/<target>..<sha>` 与 `git rev-list --first-parent origin/<test> ^origin/<target>` 有交集;依赖仓库 `merge_method=merge`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 子流水线未生成 / job 为空 | 等待,直到打包超时(默认 30 分钟) |
| 选中 job 不在已生成的子流水线 | 失败 |
| 源分支 merge 过 test 或从 test 拉出 | 分析与合并前都拦截,列出 test 上的提交 |
| 功能分支本身合入过 test | 不拦截(提交只在 test 第二父链) |

### 5. Scenarios and Examples

- Normal:合并后前几次轮询子流水线不存在 → 等待 → job 出现且 submit 为 `manual` → 就绪。
- Incorrect use:把空 job 列表当成"流水线里没有 job"直接判失败。
- Correct handling:空列表等待,非空且缺 job 才失败。

### 6. Tests Required

- `__tests__/checks.test.ts`:真实 git 仓库覆盖干净分支、已合入 test 的功能分支、merge 过 test、从 test 拉出四种情况;`packageState` 空列表等待、缺 job 失败;`verifyJobName` 覆盖 FC。
- `__tests__/orchestrator.test.ts`:子流水线延迟 3 轮出现后仍正常上线。

---

## Scenario: 模型配置与启动期校验

### 1. Scope / Trigger

- Trigger:模型配置错误若只在阶段运行时暴露,会被当作"agent 未给出结论",服务看似健康。

### 2. Signatures

```typescript
resolveModelConfig(): { provider: string; modelId: string; thinkingLevel: ModelThinkingLevel };
```

### 3. Contracts

- `serve()` 启动时调用 `resolveModelConfig()`,失败即退出。
- 依次使用 `getDefaultModel()`(`LLM_PROVIDER` / `LLM_MODEL` 与协议匹配)、`buildHavefunModel()`(`LLM_BASE_URL`)、`LLM_API_KEY` 必填、`getDefaultReasoningEffort(modelId)`(`LLM_REASONING_EFFORT` 或模型默认)。
- 阶段会话把 `thinkingLevel` 显式传给 `resolveCliModel` 与 `createAgentSessionFromServices`,不落到 pi 内置默认。

主容器环境变量:

| 变量 | 必填 | 说明 |
|------|------|------|
| `GITLAB_BOT_TOKEN` | 是 | 机器人写令牌 |
| `GITLAB_WEBHOOK_SECRET` | 是 | 校验 `X-Gitlab-Token` |
| `RELEASE_STATE_KEY` | 是 | 状态标记签名 |
| `DINGTALK_ROBOT_WEBHOOK` / `DINGTALK_ROBOT_SECRET` | 是 | 群机器人 |
| `SANDBOX_EXEC_TOKEN` | 是 | 沙箱共享令牌 |
| `LLM_PROVIDER` / `LLM_MODEL` / `LLM_BASE_URL` / `LLM_API_KEY` | 是 | 模型 |
| `LLM_REASONING_EFFORT` | 否 | 推理强度 |
| `SANDBOX_URL` / `RELEASE_AGENT_CONFIG` / `RELEASE_AGENT_STATE_DIR` / `SANDBOX_WORKSPACE` / `PORT` | 否 | 默认 `http://127.0.0.1:4820` / `/etc/release-agent/release-agent.json` / `/var/lib/release-agent` / `/workspace` / `3000` |

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 缺 `LLM_PROVIDER` 或非法值 | 启动失败,提示合法值 |
| 缺 `LLM_BASE_URL` / `LLM_API_KEY` | 启动失败 |
| 配置文件改坏 | 保留上一份有效配置并告警(首次加载失败则启动失败) |

### 5. Scenarios and Examples

- Normal:`LLM_REASONING_EFFORT=low` → 会话推理强度 low,启动日志打印模型与推理强度。
- Incorrect use:每个阶段才调用 `getDefaultModel()`,异常被吞成"agent 未给出分析"。
- Correct handling:启动期校验,阶段内复用同一解析函数。

### 6. Tests Required

- `__tests__/model-config.test.ts`:推理强度取 env;缺 `LLM_PROVIDER` / `LLM_BASE_URL` / `LLM_API_KEY` 时抛错。
- 镜像冒烟:其它凭据齐全、缺 `LLM_PROVIDER` 时 `serve` 启动即退出。
