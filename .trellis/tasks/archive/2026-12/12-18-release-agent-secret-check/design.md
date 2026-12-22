# Technical Design: release-agent 占位符免打码与零明文密钥一致性校验

## 1. 架构与仓库边界

本能力横跨两个仓库（与此前 `11c546a1` + `c5073d63` 的 Secret 脱敏改造模式一致）：

1. **`/root/project/acme-release-agent`**（主容器内置运维脚本层）：
   - [skills/aliyun-ops/scripts/ack.py](file:///root/project/acme-release-agent/skills/aliyun-ops/scripts/ack.py)：新增只读子命令 `secret-check`，负责经 Workbench（或直连 APIServer）拉取 Kubernetes Secret，在 Python 进程内存中完成 base64 解码、JSON 路径提取、格式元数据计算和常量时间比对，**绝不输出任何明文或无盐哈希**。
   - `skills/aliyun-ops/tests/test_secret_check.py`：覆盖 `secret-check` 的全部功能、边界与零明文回归测试。
2. **`/root/project/flower`**（`release-agent` 服务与运行状态网页层）：
   - [apps/release-agent/src/ack.ts](file:///root/project/flower/apps/release-agent/src/ack.ts)：扩展 `maskSensitive` 支持纯占位符免打码；在 `AckReader` 新增 `secretCheck`，执行白名单前置校验、串行调度与结果字段白名单重建。
   - [apps/release-agent/src/agent/tools.ts](file:///root/project/flower/apps/release-agent/src/agent/tools.ts)：`StageHandlers` 新增 `ackSecretCheck`，注册 `release_secret_check` 工具。
   - [apps/release-agent/src/orchestrator.ts](file:///root/project/flower/apps/release-agent/src/orchestrator.ts) & [apps/release-agent/src/agent/session.ts](file:///root/project/flower/apps/release-agent/src/agent/session.ts)：仅在 `deps.ack && config.ack` 时装配 `ackSecretCheck`，标记只读不置 `mutated`，并向 `ops_inspector` / `log_analyst` 只读子代理透传。
   - [apps/release-agent/src/agent/prompts.ts](file:///root/project/flower/apps/release-agent/src/agent/prompts.ts)：补充 `release_secret_check` 使用指引。
   - [apps/release-agent/src/activity.ts](file:///root/project/flower/apps/release-agent/src/activity.ts) & [apps/release-agent/ui/assets/view.js](file:///root/project/flower/apps/release-agent/ui/assets/view.js)：事件摘要防线、工具调用目标描述与值班台图标/中文标签。
   - [.trellis/spec/flower-release-agent/backend/release-contracts.md](file:///root/project/flower/.trellis/spec/flower-release-agent/backend/release-contracts.md)：同步更新契约文档。

## 2. 设计细节：能力 1 —— 纯环境变量占位符免打码

### 2.1 判定规则（`isPureEnvPlaceholder`）

```typescript
const PURE_ENV_PLACEHOLDER =
	/^(?:\$\{[A-Za-z_][A-Za-z0-9_.-]*(?::-?)?\}|\$\([A-Za-z_][A-Za-z0-9_]*\))$/;

function isPureEnvPlaceholder(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed.length < 4 || trimmed.length > 256) return false;
	const first = trimmed[0];
	const last = trimmed[trimmed.length - 1];
	const unwrapped =
		(first === "\"" && last === "\"") || (first === "'" && last === "'")
			? trimmed.slice(1, -1)
			: trimmed;
	return PURE_ENV_PLACEHOLDER.test(unwrapped);
}
```

### 2.2 各打码入口的行为一致性

1. **容器 `env` `{ name, value }`**（[ack.ts:445](file:///root/project/flower/apps/release-agent/src/ack.ts#L445)）：
   - 当 `SENSITIVE_KEY.test(record.name)` 且 `typeof item === "string"`：
     - `isPureEnvPlaceholder(item)` 为真 → 保留原值（如 `$(ESC_HMAC_SECRET)` 或 `${ESC_HMAC_SECRET}`）；
     - 否则 → `"***"`。
2. **对象敏感键字符串值（如 ConfigMap 扁平 `data`）**（[ack.ts:447](file:///root/project/flower/apps/release-agent/src/ack.ts#L447)）：
   - 当 `SENSITIVE_KEY.test(key)` 且 `typeof item === "string"`：
     - `isPureEnvPlaceholder(item)` 为真 → 保留原值；
     - 否则 → `"***"`。
3. **文本内 `键: 值` / `键=值`（YAML / properties / JDBC / `-D`）**（[ack.ts:465](file:///root/project/flower/apps/release-agent/src/ack.ts#L465)）：
   - `text.replace(SENSITIVE_ASSIGNMENT, (match, prefix: string, value: string) => (isPureEnvPlaceholder(value) ? match : `${prefix}***`))`。
   - 示例：
     - `secret: ${IQS_PROD_HMAC_SECRET}` → 保留 `secret: ${IQS_PROD_HMAC_SECRET}`
     - `secret: "${ESC_HMAC_SECRET:}"` → 保留 `secret: "${ESC_HMAC_SECRET:}"`
     - `url: jdbc:postgresql://h:5432/db?user=u&password=${DB_PWD}&ssl=true` → 保留 `password=${DB_PWD}`
     - `secret: ${ESC_HMAC_SECRET:hardcoded}` → 打码 `secret: ***`
     - `secret: hardcoded-value` → 打码 `secret: ***`
4. **Kubernetes `Secret` 不可绕过**：
   - `get()` 中 `resource === "secrets"` 先经 `sanitizeSecret(body)` 将所有叶子值强制收口为 `<REDACTED>` / `<EMPTY>`，再经 `maskSensitive`；即使 Secret 中存储的明文碰巧形如 `${FOO}`，也早已变为 `<REDACTED>`，绝不会放行。

### 2.3 兼容与性能

- 所有既有字面量打码输出保持 `"***"`，100% 兼容现有单元测试和运行状态网页展示；
- `isPureEnvPlaceholder` 仅在正则已命中敏感键后调用，且有 `length <= 256` 长度短路，对 30 万字符长串保持原有线性耗时。

## 3. 设计细节：能力 2 —— `ack.py secret-check` 与 `release_secret_check`

### 3.1 `ack.py secret-check` CLI 契约

```bash
python3 /opt/skills/aliyun-ops/scripts/ack.py secret-check \
  --cluster <cluster-id> \
  --left-namespace <ns> --left-secret <name> --left-key <key> [--left-json-path <seg> ...] \
  [--right-namespace <ns> --right-secret <name> --right-key <key> [--right-json-path <seg> ...]] \
  --via-workbench --workbench-timeout 90
```

- 传参设计选择独立具名参数而非 `ns/secret:key:path` 拼接串：避免键名含 `:`、`.` 或 `/` 时出现解析歧义，完全消除 shell 注入或转义问题。
- 参数完整性约束：
  - `--right-namespace`、`--right-secret`、`--right-key` 必须同时提供或同时省略；未提供 right 主参数时若传 `--right-json-path` 直接报错。
  - `--left-key` / `--right-key` 必须匹配 `^[A-Za-z0-9._-]{1,253}$`，且不在 `OPAQUE_SECRET_KEYS`（`.dockerconfigjson`、`.dockercfg`、`release`、`tls.key`、`tls.crt`、`ca.crt`）内。
  - `--left-json-path` / `--right-json-path` 最多 6 段，每段非空且长度 <= 128、不含 `\r` / `\n` / `\0`。

### 3.2 `ack.py` 拉取与内存比对流程

```mermaid
flowchart LR
  A["参数校验 & 拒绝 OPAQUE_SECRET_KEYS"] --> B["去重 (namespace, secret) 集合 (1~2 个)"]
  B --> C{"via_workbench?"}
  C -- "是" --> D["单次 workbench_kubectl_session 逐个 kubectl get secrets"]
  C -- "否" --> E["单次 fetch_kubeconfig + k8s_request GET"]
  D --> F["NotFound -> None; 其它错误抛 AckError"]
  E --> F
  F --> G["内存 base64 解码 & JSON 路径提取 (异常绝不带原值)"]
  G --> H["计算单侧元数据: exists/status/nonEmpty/byteLength/whitespace/newline"]
  H --> I["若提供 right 且两侧均 nonEmpty 可比: hmac.compare_digest(raw & strip)"]
  I --> J["stdout 输出纯元数据 JSON"]
```

- **单侧目标输出结构（`SecretSideResult`）**：
  ```json
  {
    "namespace": "acme-sprite",
    "secret": "assistant-knowledge-iqs",
    "key": "hmac-secret",
    "jsonPath": ["customer-brand-mapping"],
    "secretExists": true,
    "keyExists": true,
    "pathExists": true,
    "status": "ok",
    "nonEmpty": true,
    "byteLength": 44,
    "isUtf8": true,
    "hasEdgeWhitespace": false,
    "hasNewline": false
  }
  ```
  - `jsonPath` 与 `pathExists` 仅在请求携带 `jsonPath` 时出现；
  - `status` 封闭枚举：`"ok" | "empty" | "binary" | "secret_not_found" | "key_not_found" | "invalid_base64" | "invalid_json" | "json_path_not_found" | "non_string_leaf"`；
  - `byteLength` / `isUtf8` / `hasEdgeWhitespace` / `hasNewline` 仅在成功解出目标值时返回（`isUtf8 === false` 时 `hasEdgeWhitespace` 与 `hasNewline` 省略或 `null`）。
- **双侧比对输出结构（`comparison`，仅提供 `right` 时出现）**：
  ```json
  {
    "comparable": true,
    "equal": false,
    "trimmedEqual": false
  }
  ```
  - 不可比时：`{ "comparable": false, "equal": null, "trimmedEqual": null, "reason": "<closed-enum>" }`；
  - `reason` 封闭枚举：`"left_unavailable" | "right_unavailable" | "both_unavailable" | "left_empty" | "right_empty" | "both_empty"`（当任一侧缺失/解析失败/非字符串叶子时归 `*_unavailable`，当两侧均存在但至少一侧为空白/空串时归 `*_empty`）；
  - 当一侧是 UTF-8 文本、另一侧是合法但非 UTF-8 二进制字节时，`equal` 仍可用原始字节 `hmac.compare_digest` 比较，`trimmedEqual` 置为 `null`。

### 3.3 `ack.ts` 契约与纵深防御

```typescript
/** 单侧 Kubernetes Secret 键引用 */
export interface SecretRef {
	namespace: string;
	secret: string;
	key: string;
	/** 当 Secret 键内容为 JSON 对象时，逐级对象键名路径(1~6 级) */
	jsonPath?: string[] | undefined;
}

/** 零明文 Secret 校验请求 */
export interface SecretCheckQuery {
	left: SecretRef;
	right?: SecretRef | undefined;
}

export interface AckReader {
	get(query: AckQuery): Promise<string>;
	secretCheck(query: SecretCheckQuery): Promise<string>;
	rolloutSnapshot(namespace: string, deployment: string): Promise<RolloutSnapshot>;
	deletePod(deletion: PodDeletion): Promise<void>;
}
```

- **前置校验（在调用 `serial` / `run` 之前）**：
  1. `config()` 必须存在；
  2. `left.namespace`（以及 `right?.namespace`）必须在 `ack.namespaces` 白名单内；
  3. `left.secret`（以及 `right?.secret`）必须满足 `NAME_PATTERN`；
  4. `left.key`（以及 `right?.key`）必须满足 `SECRET_KEY_PATTERN = /^[A-Za-z0-9._-]{1,253}$/` 且不在 `OPAQUE_SECRET_KEYS` 集合内；
  5. `jsonPath` 若提供：非空数组、长度 `1..6`、每项非空且长度 `<= 128` 且不含 `\r`/`\n`/`\0`。
- **纵深防御重建（`sanitizeSecretCheckResult`）**：
  - 不直接 `JSON.stringify(maskSensitive(body))` 透传未知字段；
  - 严格按请求里的已校验 `SecretRef` + 响应中经过类型与封闭枚举校验的布尔/非负整数/枚举值重建对象；任何不符合预期的字段一律丢弃，缺少核心结构时抛 `Error("ACK 密钥校验返回格式异常")`。
- **错误输出防护**：
  - `runCommand` 的错误信息若包含敏感模式，由调用处或 `runCommand` 经 `maskSensitive` 处理（保证即使 `ack.py` 崩溃也不会泄露凭据）。

### 3.4 工具定义、编排、子代理与 UI 展示

- **`tools.ts`**：
  - `StageHandlers` 新增 `ackSecretCheck?: (query: SecretCheckQuery) => Promise<string>`；
  - `createReleaseTools` 注册 `release_secret_check`，参数 schema 使用 TypeBox 声明 `left`（必填 `SecretRef`）与 `right`（可选 `SecretRef`），不暴露任何明文字面量参数；
  - description 明确说明用途（核对服务间密钥一致性、新旧调用方凭据隔离性、首尾空白/换行符检查）、只读零明文边界、支持 `jsonPath` 与禁止并发调用。
- **`orchestrator.ts` & `session.ts`**：
  - `orchestrator.ts` 在 `ack && config.ack` 时构造 `ackSecretCheck = (query: SecretCheckQuery) => ack.secretCheck(query)`，在 `trackedHandlers` 包装循环中与 `ackGet` 一并豁免 `mutated = true`，并传给 `this.deps.runStage({ ..., ackGet, ackSecretCheck })`；
  - `session.ts` 在 `StageRun` 与 `ActiveTurn` 增加 `ackSecretCheck?: StageRun["ackSecretCheck"]`，并在 `authorize(scope)` 中为 `ops_inspector` 和 `log_analyst` 一并装配 `createReleaseTools({ ackGet: parentTurn.ackGet, ackSecretCheck: parentTurn.ackSecretCheck })`。
- **`prompts.ts`**：
  - 在 `SYSTEM_PROMPT` 与 `SUBAGENT_PROMPTS.ops_inspector` / `SUBAGENT_PROMPTS.log_analyst` 的 ACK 查询规则中增加一条简明指引：需要核对服务间密钥是否一致、新旧调用方是否独立凭据，或排查密钥首尾空白/换行污染时，调用 `release_secret_check`（不要并发调用，绝不输出任何凭据）。
- **`activity.ts` & `ui/assets/view.js`**：
  - `activity.ts`：
    - `OWN_TOOL = /^release_(?!(?:ack_get|secret_check)$)/;`（让 `release_secret_check` 的 SSE 摘要也过一遍 `maskSensitive`）；
    - `describeToolCall` 增加 `case "release_secret_check":`，格式化为 `ns/secret:key[.a.b]`（有 `right` 时拼接 ` vs ns2/secret2:key2[.c]`）。
  - `ui/assets/view.js`：
    - `toolIcons.release_secret_check = "lock"`
    - `toolTitles.release_secret_check = "校验密钥"`

## 4. 兼容性、发布与回滚

- **向后兼容**：
  - `AckReader` 在测试 mock 中增加了 `secretCheck` 方法（或可选？为保持类型严密，建议在 `AckReader` 声明必填 `secretCheck`，并同步更新 `orchestrator.test.ts` 里两处手写 mock `AckReader`；没有外部消费者依赖此内部接口）。
  - 既有 `release_ack_get`、`maskSensitive` 对字面量的 `***` 打码行为完全保持不变。
- **发布顺序依赖**：
  - 生产部署通过 `/root/project/acme-release-agent/scripts/deploy.sh` 联合打包 `flower` HEAD 与 `acme-release-agent` HEAD，两个仓库代码需配套提交后再由用户决定发布时机；若旧镜像只有 `flower` 新代码而无新 `ack.py`，调 `release_secret_check` 会返回 `ack.py` 未知子命令错误，不影响既有 `release_ack_get` 与上线主链路。
- **回滚方式**：
  - 如需回滚，分别回退两个仓库提交后重新执行 `scripts/deploy.sh` 即可，无数据库/配置结构迁移。
