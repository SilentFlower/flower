# 沙箱凭据隔离与生产 ACK 只读查询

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

- 同一 Pod 两个容器,同一应用入口:`flower-release-agent serve`(写凭据)与 `flower-release-agent sandbox`(只读凭据),经 `127.0.0.1:4820` 通信,不共享 `/proc`。私有部署在基础镜像上各自叠加工具:沙箱叠加 aliyun-ops 只读脚本,主容器另加 Workbench(见下一节)。
- 阶段会话(见「阶段会话运行时与运行状态网页」)的工具是 pi 内置实现的 `AgentTool` 形态:`createBashTool` / `createReadTool` / `createWriteTool` / `createEditTool`,`cwd` 为沙箱工作区,`operations` 为 `createSandbox(...).operations`(bash 关闭 `exposeSessionEnvironment`),经 `tool(...)` 擦除泛型后与 `release_*` 一起交给运行时;没有其它工具,也不加载扩展、技能、模板或上下文文件。
- 超时约定与 pi 一致:`timeout` 单位为秒,超时抛 `timeout:<秒>`,中止抛 `aborted`。
- pi 的 bash 工具按 `ctx?.cwd || cwd` 取工作目录;运行时原生授权没有扩展上下文(`ctx` 为空),所以工具定义的 `cwd` 就是沙箱工作区,不需要再做会话目录映射(改造前用 pi-coding-agent 会话时必须映射,那时会话 cwd 是主容器目录)。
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
- Incorrect use:工具 `cwd` 用主容器目录(如改造前的 pi 会话 cwd)——bash 带着主容器路径转发,沙箱返回 400,agent 拿不到 diff(B3 部署时实际出现过)。
- Correct handling:命令和文件操作全部转发到沙箱容器。

### 6. Tests Required

- `__tests__/sandbox.test.ts`:错误令牌 401;超时抛 `timeout:1` 且保留已有输出;工作区外路径被拒;文件往返;`createBashTool` / `createWriteTool` / `createReadTool` 以工作区为 cwd 经真实沙箱服务执行,`pwd` 为工作区、文件落在工作区。
- 改动会话或工具后端时,用 `createRuntimeStageRunner` + 本机沙箱服务 + 真实模型跑一次集成验证:让 agent 用 bash 执行 `pwd` 并经 `release_report_result` 上报,输出应为工作区路径(单元测试用脚本化模型,覆盖不到真实模型按工具描述调用的行为)。
- 部署后:在沙箱容器执行 `env`、`cat /proc/1/environ` 拿不到 `GITLAB_BOT_TOKEN` / `DINGTALK_ROBOT_SECRET`。

---

## Scenario: 生产 ACK 只读查询(主容器 Workbench)

### 1. Scope / Trigger

- Trigger:生产 ACK 只有内网 APIServer,k3s 访问不到,只能经 Workbench 在 ACK Worker 上执行 kubectl;Workbench 能在生产节点上执行任意命令,不能交给沙箱里由模型驱动的命令。

### 2. Signatures

```typescript
// config.ts:未配置时不注册工具
interface AckConfig { script: string; cluster: string; namespaces: string[] }
// ack.ts
createAckReader(config: () => AckConfig | undefined, run?: CommandRunner): AckReader;
interface AckReader {
  get(query: { namespace: string; resource: string; name?: string }): Promise<string>;
  secretCheck(query: SecretCheckQuery): Promise<string>;
  rolloutSnapshot(namespace: string, deployment: string): Promise<RolloutSnapshot>; // 含 replicas、strategy 与 pods,见「滚动发布就绪守卫与卡 Pending 策略自愈」
  setStrategy(change: StrategyChange, options?: { beforeRun?: () => Promise<boolean> }): Promise<boolean>;
}
summarizePod(item: unknown): PodSummary; // { name, phase, ready: "就绪/总数", restarts, images, createdAt, deleting, owner, reasons }
maskSensitive(value: unknown): unknown;
runCommand: CommandRunner; // 默认执行器:execFile + killSignal SIGINT
// agent/tools.ts:
//   StageHandlers.ackGet         → 工具 release_ack_get {namespace, resource, name?}
//   StageHandlers.ackSecretCheck → 工具 release_secret_check {left: SecretRef, right?: SecretRef}
//   SecretRef = { namespace, name, key, jsonPath?: string[] }(资源名用 name 而非 secret,避免值班台/SSE 被 maskSensitive 误打码)
```

执行:`python3 <script> get --cluster <cluster> --namespace <ns> --resource <r> [--name <n>] --format json --keep-status --via-workbench --workbench-timeout 90` 或 `python3 <script> secret-check --cluster <cluster> --left-namespace <ns> --left-secret <name> --left-key=<k> [--left-json-path=<seg> ...] [--right-...] --via-workbench --workbench-timeout 90`(key 与 jsonPath 用 `--flag=val` 传参以兼容 `-` 开头合法键名),`execFile` 不经 shell,超时 240 秒,超时用 `SIGINT` 中断。

### 3. Contracts

- `release_ack_get` 与 `release_secret_check` 在所有阶段注册,条件是 `deps.ack` 与 `config.ack` 同时存在;两者在编排层均视为只读处理函数(不置 `mutated`),并透传给 `ops_inspector` / `log_analyst` 只读子代理(不授予 `code_inspector`);配置热重读后白名单立即生效。
- 工具说明与读取器共用 `ACK_RESOURCES`，仅允许 `pods`、`deployments`、`replicasets`、`configmaps`、`secrets`、`services`、`ingresses`。命名空间必须在 `config.ack.namespaces`，资源名必须是 DNS 子域名。
- 子进程环境只传 `PATH`、`HOME`、`LANG`、`LC_ALL`、`TZ` 和 `ALIYUN_*`,不带 GitLab、钉钉等其它凭据。
- 输出先经 `maskSensitive`,凭据词为 pass / pwd / secret / token / credential / private / access_key / api_key / signature(不区分大小写):
  - env 项 `{name, value}` 中 name 含凭据词时 value 打码;以键名为键的字符串值(如 ConfigMap `data`)同样按键名打码;
  - 其它字符串值里的 `键: 值` / `键=值`(挂成文件的 YAML、properties、JDBC 参数、`-Dkey=value`)键含凭据词时值打码,值取引号内或到行尾、`,`、`;`、`&` 为止;
  - **纯环境变量占位符免打码**:在上述普通凭据赋值场景中,当值(去除外层空白与配对单/双引号后)严格匹配 `${NAME}`、`${NAME:}`、`${NAME:-}` 或 `$(NAME)` 且无非空默认值时原样保留,方便交叉核对 ConfigMap → Deployment `env` → `secretKeyRef` 引用链并区分硬编码字面量;带非空默认值(`${VAR:x}`)、混合拼接、裸 `$VAR` 或带尾注值一律继续打码为 `***`;Kubernetes `Secret` 先经 `sanitizeSecret` 收口为 `<REDACTED>` / `<EMPTY>`,绝不放行占位符;
  - 以 `{` / `[` 开头且能解析的字符串(如 `kubectl.kubernetes.io/last-applied-configuration` 注解,ack.py 不会去掉它)解析后递归打码;
  - 键只从词首匹配(`(?<![\w.-])`),证书、base64 等长串保持线性耗时;`valueFrom` 引用及已脱敏占位符 `<REDACTED>` / `<EMPTY>` 原样保留。
- 串行:同一个读取器同一时间只跑一个 ack.py(`get`、`secretCheck`、`rolloutSnapshot`、`setStrategy` 共用同一 Promise 链,前一个失败不影响后一个)。每次查询都要经 Workbench 在同一台 Worker 上上传 KubeConfig、执行、清理,agent 一轮里并发发起多个查询时会排队超过 90 秒。
- 除 Ingress 和 Secret 外，带 `name` 返回完整资源。不带 `name` 的列表返回 `{namespace, resource, note, items}` 摘要:pods 用 `summarizePod`(未就绪原因取 status=False 的条件与容器 waiting/terminated 原因,每条 300 字);deployments 为 `{name, replicas, ready, updated, available, images, conditions: ["类型=状态(原因)"]}`;replicasets 为 `{name, replicas, ready, owner, revision, images}`;configmaps 只给 `{name, keys}`;secrets 列表只给 `{name, type?, keys}`(排序后的顶层键名);services 为 `{name, type, ports: ["端口/协议->目标端口"]}`。镜像去掉仓库地址只留 `名字:tag`。ack.py 列表输出是数组,也兼容 `{items: []}`。
- `secrets` 点查由 `ack.py` 与主容器 `sanitizeSecret` 双重脱敏:剔除 `kubectl.kubernetes.io/last-applied-configuration` 注解，普通键非空返回 `<REDACTED>`、空值返回 `<EMPTY>`，JSON 对象型键(如 `credentials.json`，排除 `.dockerconfigjson`/`tls.*`/`release` 等不透明键)在宿主进程内解码并保留嵌套键名，所有叶子值强制收口为 `<REDACTED>` 或 `<EMPTY>`，严禁任何明文密钥进入模型上下文、会话快照或无登录值班台。
- `release_secret_check({left, right?})` 仅接受白名单命名空间内非不透明 Secret 键引用(支持 1~6 级 `jsonPath` 数组定位 JSON 对象字段),绝不接受明文字面量参数:`ack.py secret-check` 在单次 Workbench/直连会话内去重拉取目标 Secret,在进程内存中完成解码、长度与空白/换行检测及常量时间 `hmac.compare_digest` 比对(`equal` 与去首尾空白 `trimmedEqual`,任一侧缺失或为空时 `comparable: false, equal: null` 以防空值误判隔离);主容器 `sanitizeSecretCheckResult` 仅按封闭白名单字段(布尔/非负整数/枚举 + 已校验引用)重建 JSON 输出,`activity.ts` 同时将 `release_secret_check` 纳入外部结果脱敏摘要边界。
- `release_ack_get({namespace: "prod", resource: "ingresses", name: "portal"})` 与列表每项均返回 `{name, ingressClassName?, hasLoadBalancerAddress, routes: [{host, path?, pathType?, service, port?}]}`。从 `spec.rules[].http.paths[]` 逐条关联规则域名与 `backend.service`。端口优先取去除首尾空白后的非空 `port.name`，其次取数字 `port.number`，两者都无效时省略。
- 类名取非空的 `spec.ingressClassName`。仅当 `status.loadBalancer.ingress[]` 有非空 `ip` 或 `hostname` 时，`hasLoadBalancerAddress` 为真。摘要排除实际负载均衡地址、注解、TLS 配置和证书引用。按请求路径和匹配类型核对目标 Service，多入口时用类名及地址报告情况辅助区分。这两个字段不能单独判定公网可达或入口废弃。
- **发版前**核实私有仓库随镜像分发的 `ack.py get --help` 支持 `--resource ingresses`。使用主容器实际运行身份和 ACK 临时 KubeConfig，在目标命名空间分别核验 RBAC 对 `ingresses.networking.k8s.io` 的 `get` 与 `list` 权限。用已知 Ingress 点查和列表比对摘要，验证 `--keep-status` 生效。
- 打码后文本超过 60000 字符截断并标注「已截断」(列表已是摘要,实际只会发生在单个大资源上)。
- 超时用 `SIGINT`:Python 抛 KeyboardInterrupt 并执行 finally,ack.py 才会删掉上传到 Worker 和留在本地的临时 KubeConfig(带客户端私钥,30 分钟有效);默认 SIGTERM 会直接退出、跳过清理。execFile 超时后先关掉子进程输出管道,清理阶段的输出收不到。
- 私有部署:主容器镜像 = 基础镜像 + aliyun-ops + Workbench 二进制 + CredentialsCmd 脚本(从 `ALIYUN_ACCESS_KEY_ID/SECRET` 环境变量输出 AK);入口脚本每次启动把 profile 模板复制到 `$HOME/.workbench/config.json`。沙箱镜像不含 Workbench。
- 提示词要求查 ACK 一律用 `release_ack_get`;spec 里写的 `ack.py get` 换成同样的命名空间、资源类型和资源名调用该工具。
- 观察阶段(PRD R25):只有拿到服务异常证据(新 Pod 起不来或反复重启、错误日志明显上升、核心接口报错)才 `ok=false`;ACK / SLS 查询失败、证据不全但部署校验已通过且已有证据无异常时 `ok=true`,summary 写明未核实项。提示词写明这条优先于 spec 的其它写法,`release_report_result` 的描述同步。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|------|------|
| 未配置 `ack` | 不注册工具;直接调用读取器抛 `未配置生产 ACK 查询` |
| 命名空间不在白名单 | 抛错并列出可查命名空间,不执行命令 |
| 资源类型不在允许列表(如 `nodes`) | 抛错,不执行命令 |
| 资源名含空格、分号等 | 抛 `资源名不合法`,不执行命令 |
| 资源名为空字符串或全空白 | 按没传处理,返回命名空间列表摘要(模型列命名空间时常这样传) |
| Ingress 缺失域名、使用通配域名或没有后端 Service | 略过该路由。查不到唯一适用的入口时注明「入口未核实」 |
| `port: {name: "", number: 80}` 且未报告地址 | 摘要为 `port: 80`、`hasLoadBalancerAddress: false`，保留路由 |
| ack.py 非零退出 | 抛 `ACK 查询失败:<stderr/stdout 末尾 800 字>` |
| 超过 240 秒 | 发 SIGINT 等 ack.py 清理后退出,抛 `ACK 查询失败:超过 240 秒,已中断;…` |
| 输出不是 JSON | 抛 `ACK 查询没有返回合法 JSON` |
| 多个查询同时调用 | 依次执行;某个失败只影响它自己 |
| `release_secret_check` 传入不透明键(`.dockerconfigjson`/`tls.*`/`release`)或越界命名空间/非法键/超深 `jsonPath` | 抛错拒绝,不执行 `ack.py` |
| `release_secret_check` 任一侧 Secret/键缺失或为空/纯空白 | 返回结构化 `status` 且 `comparison.comparable=false, equal=null`,避免空值误判为「已独立隔离」 |
| `release_secret_check` 上游返回多余字段或非法状态枚举 | 主容器按封闭白名单字段重建丢弃未知字段;核心结构或枚举异常时抛 `ACK 密钥校验返回格式异常` |

### 5. Scenarios and Examples

- Normal:pre-merge 核实 chat 超时配置,agent 调 `release_ack_get {namespace: "acme-sprite", resource: "configmaps", name: "assistant-runtime-env"}`,拿到打码后的 ConfigMap。
- Normal:核对服务间共享密钥一致性或 ESC/IQS 独立凭据隔离,agent 调 `release_secret_check {left: {namespace: "acme-sprite", name: "assistant-knowledge-iqs", key: "hmac-secret"}, right: {namespace: "acme-sprite", name: "assistant-knowledge-iqs", key: "esc-hmac-secret"}}`,零明文拿到字节长度、首尾空白/换行标记与 `equal`/`trimmedEqual`。
- 仓库清单的旧域名返回 503 时，先查线上 Ingress。旧域名的响应或入口未核实均不足以单独判定故障、推迟或拦截。
- Incorrect use:把 Workbench 装进沙箱镜像让 agent 在 bash 里跑 `ack.py --via-workbench`——agent 可以直接 `workbench exec` 在生产节点上执行任意命令。
- Incorrect use:沙箱里直接跑 `ack.py get`(不带 Workbench)——连内网 APIServer 超时,agent 只能推迟(2026-12-11 !1595 实际出现过)。
- Incorrect use:只按键名打码——挂成文件的配置和 last-applied 注解里的密码会原样进入模型上下文。
- Incorrect use:在 `release_secret_check` 工具入参或返回 JSON 里把 Secret 资源名字段命名为 `secret`——`status-page.ts` 与 `activity.ts` 会再过一遍 `maskSensitive`,导致所有值班台和 SSE 里的目标名称都被误打码成 `***`；必须命名为 `name`。
- Incorrect use:分项传参 `["--left-key", key]` 调 `ack.py secret-check`——以 `-` 开头的合法 K8s 键或 JSON 键会被 Python `argparse` 误判为选项而报退出码 2；必须使用 `--left-key=<k>` / `--left-json-path=<seg>`。
- Incorrect use:用默认 SIGTERM 中断超时的 ack.py——临时 KubeConfig 留在生产 Worker 的 `/tmp`。
- Incorrect use:列表原样返回再按 60000 字符截断——2026-12-11 !1595 观察阶段 `acme-sprite` 的 Pod 列表 72KB,截断成不完整 JSON;加上并发查询在 Worker 上排队超时,agent 拿不到 ACK 证据,按旧 spec 判了失败,实际 Deployment 1/1 Ready、Pod 无重启。
- Correct handling:Workbench 只在主容器,agent 只能经白名单工具读取;列表给摘要、查询串行,证据不全时如实写明而不判失败。

### 6. Tests Required

- `__tests__/ack.test.ts`:参数拼装与子进程环境裁剪(不含 `GITLAB_BOT_TOKEN`);越出白名单的命名空间 / 资源类型 / 资源名直接拒绝且不执行命令;未配置拒绝;空字符串资源名按列表处理;非 JSON 报错;单个资源超长截断;三个并发查询峰值为 1 且第一个失败不影响后两个;Pod 列表摘要(Pending 的调度原因、删除中、属主、镜像 tag)、Deployment 摘要(副本与条件)、ConfigMap 只给键名且值不出现、Secret 列表只给名称/类型/顶层键名且点查保留嵌套 JSON 键名与 `<REDACTED>`/`<EMPTY>` 同时剔除 `last-applied-configuration` 注解并兜底打码任何未脱敏叶子值;env 与 ConfigMap 打码且保留 `valueFrom` 与纯 `${VAR}`/`${VAR:}`/`${VAR:-}`/`$(VAR)` 占位符,同时对非空默认值、混合串、裸 `$VAR` 与字面量继续打码 `***`,且 Secret 资源值不放行占位符;挂成文件的配置(YAML、properties、JDBC、`-D`)逐处打码、普通行保留;last-applied 注解里的 JSON 递归打码;30 万字符长串 2 秒内完成;`secretCheck` 参数拼装(含重复 `jsonPath`)、越界/不透明键/非法路径拒绝、与 `get` 共用串行队列峰值 1、严格字段白名单重建过滤未知字段与伪造明文;`runCommand` 超时后子进程收到 SIGINT 并完成清理(用标记文件断言);配置解析与缺 `ack.namespaces` 报错。
- `__tests__/orchestrator.test.ts` 与 `__tests__/runtime-runner.test.ts`:未配置 `ack` 时不注册 `release_ack_get` 与 `release_secret_check`;配置后主会话与 `ops_inspector` / `log_analyst` 均注册并转发至主容器读取器,`code_inspector` 不注册;提示词核对入口查验与零明文密钥校验指引。
- `__tests__/status-page.test.ts`:覆盖 `release_secret_check` 的脱敏结果摘要与目标格式化展示。
- `acme-release-agent/skills/aliyun-ops/tests/test_secret_check.py`:覆盖等值/不等值、尾随换行(`equal=false, trimmedEqual=true`)、单侧检查、JSON 嵌套路径(含带点号键名)、404/`NotFound`、空值不可比、同 Secret 去重拉取、不透明键拒绝与零明文断言。
- `__tests__/ack.test.ts` 覆盖 Ingress 点查、两种列表形态、多域名与多后端、无确定入口、空白端口名、类名与地址报告标志、地址和超长注解排除及白名单校验。`__tests__/orchestrator.test.ts` 核对各角色的入口查验提示和工具说明。
- 部署后:主容器里 `release_ack_get` 能查到 `acme-sprite` 的 Deployment;沙箱容器里没有 `workbench` 命令。

---
