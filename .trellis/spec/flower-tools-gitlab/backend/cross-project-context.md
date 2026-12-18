# 跨项目上下文工具与 Harness 自动发现

## 场景: 跨项目上下文工具(2026-05-27)

### 1. 范围 / 触发

- 触发:新增 `gitlab_list_group_projects` / `gitlab_list_project_branches` / `gitlab_prepare_project_workspace` 三个工具,让 reviewer 按需读取同 namespace 内 harness 等权威业务文档。
- 这是 infra integration + 工具签名变更,必须记录 env、白名单、安全边界和返回契约。

### 2. 签名

- 客户端:
  - `listGroupProjects(group, { includeSubgroups?, search? }): Promise<GitlabProjectSummary[]>`
  - `listProjectBranches(project, { search? }): Promise<GitlabBranchSummary[]>`
  - `prepareProjectWorkspace(input: PrepareProjectWorkspaceInput): Promise<PreparedProjectWorkspace>`
- 工具:
  - `gitlab_list_group_projects({ group, includeSubgroups?, search? })`
  - `gitlab_list_project_branches({ project, search? })`
  - `gitlab_prepare_project_workspace({ project, ref, alias, depth? })`
- workspace helper:
  - `prepareProjectWorkspace(host, token, input)`
  - `resolveAllowedProjectPrefixes()`
  - `assertAllowedProject(project, allowedPrefixes?)`
  - `assertAllowedGroup(group, allowedPrefixes?)`

### 3. 契约

- `FLOWER_GITLAB_CONTEXT_PROJECT_PREFIXES`:可选,逗号分隔的允许 namespace 前缀;优先级最高。
- `CI_PROJECT_NAMESPACE`:未显式配置 prefix 时,默认白名单为其**祖先链**(`resolveNamespaceAncestors`,业务组级即止;2026-06-10 起,原"单一 namespace"行为已变更)。
- `CI_PROJECT_PATH`:没有 `CI_PROJECT_NAMESPACE` 时取去掉最后一段项目名后的 namespace,同样展开祖先链。
- `FLOWER_GITLAB_CONTEXT_ROOT`:可选,默认 `/tmp/review-context/repos`。
- `project`:必须是 `namespace/project` 路径,不能是 URL;允许 `.git` 后缀输入,内部会去掉。
- `group`:必须是 GitLab namespace/path,不能是 URL 或 `.git` 仓库地址。
- `alias`:只允许 `[A-Za-z0-9._-]+`,最终路径必须落在 context root 下。
- `ref`:branch / tag / commit sha;不能为空、不能以 `-` 开头、不能包含空白、控制字符、反斜杠或 `..`。
- `depth`:默认 1,必须是 1..100 的整数。
- Git 认证:Git smart HTTP 使用 Basic header,通过 `GIT_CONFIG_KEY_0=http.extraHeader` + `GIT_CONFIG_VALUE_0=Authorization: Basic <base64("oauth2:<token>")>` 传给 `git`;REST API 仍使用 `PRIVATE-TOKEN`。不要把 token 写入 URL、remote、日志、工具返回值或未脱敏异常。
- `gitlab_prepare_project_workspace` 返回文本必须包含 `path/project/ref/commit/reused`;`details` 返回同结构对象。

### 4. 校验与错误矩阵

| 条件 | 结果 |
|------|------|
| 未配置任何白名单来源 | throw `未配置跨项目上下文白名单...` |
| `project` / `group` 不在允许 namespace 内 | throw `不在跨项目上下文白名单内...` |
| 输入 URL、路径穿越、反斜杠 | throw `不能是 URL 或包含路径穿越` |
| `alias` 含路径分隔符或为 `.` / `..` | throw `alias 只能包含...` |
| `ref` 为空、以 `-` 开头或含空白 / `..` | throw `ref 不能为空或包含可疑路径片段` |
| `depth` 非整数或超出 1..100 | throw `depth 必须是 1 到 100 之间的整数` |
| 目标目录存在但不是 Git 仓库 | throw `目标目录已存在但不是 Git 仓库...` |
| `git` 执行失败 | throw `git 命令执行失败...`,错误信息必须 redact token |

### 5. 正常 / 基线 / 错误用例

- 正常:当前 MR 在 `digital-biz-projects/iqs/xhgj-iqs-boot`,先 `gitlab_list_group_projects({group:"digital-biz-projects/iqs",search:"harness"})`,再 `gitlab_list_project_branches({project:"digital-biz-projects/iqs/iqs-harness",search:"v1.4"})`,最后 prepare 到 `/tmp/review-context/repos/iqs-harness` 并用 `rg` 搜文档。
- 基线:已存在同 alias Git 仓库时允许复用,但必须 `remote set-url origin <repoUrl>`、`fetch` 指定 ref、`checkout --detach --force FETCH_HEAD`、`clean -fdx`。
- 错误:传 `http://gitlab.xhgjdev.com/group/repo.git`、`../../repo`、`alias="../repo"`、`ref="--upload-pack=sh"` 都必须拒绝。

### 6. 必需测试

- `workspace.test.ts`:覆盖白名单来源优先级、project/group 归一化、alias/ref/depth 安全校验、repo URL 不含 token。
- `workspace.test.ts`:覆盖 git Basic auth header 构造与错误信息脱敏,包括明文 token 和 base64 header。
- `cross-project-tools.test.ts`:覆盖 3 个工具注册、TSV 文本返回、非白名单拒绝、prepare 返回不含 token。
- `client.test.ts`:覆盖 `listGroupProjects` / `listProjectBranches` 请求路径 encode、query 参数和响应映射。
- 真实验证可选但推荐:用本地 PAT 对企业 GitLab 跑一次 `prepareProjectWorkspace("digital-biz-projects/iqs/iqs-harness","v1.4")`,确认能 checkout 到具体 commit。

### 7. 错误与正确示例

#### 错误

```typescript
await execFile("git", ["clone", `http://oauth2:${token}@gitlab/repo.git`, "/tmp/repo"]);
```

#### 正确

```typescript
await execFile("git", ["-C", target, "fetch", "--depth", "1", "origin", ref], {
	env: {
		...process.env,
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "http.extraHeader",
		GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}`,
	},
});
```

## 场景: harness 自动发现与祖先链白名单(2026-06-10)

### 1. 范围 / 触发

- 触发:2026-06-10 诊断(xhgj-iqs-ui job 17580)发现 reviewer 从不主动查 harness;SRM 嵌套分组(`digital-biz-projects/srm/fronts/*`)下父分组 harness 被旧"单一 namespace 白名单"硬拦截。
- 变更:白名单默认值推导 + 新增 `harness-discovery.ts` 宿主发现模块,属 infra + 安全边界变更,必须记录。

### 2. 签名

- `resolveNamespaceAncestors(namespace: string): string[]`(workspace.ts,导出)
  - `"a/b/c"` → `["a/b/c", "a/b"]`(由近到远,段数 ≥ 2 即业务组级即止);`"a/b"` → `["a/b"]`;`"a"` → `["a"]`(单段保留自身);空入参 → `[]`
- `discoverHarnessProject(): Promise<HarnessDiscoveryResult | null>`(harness-discovery.ts,导出)
- `HarnessDiscoveryResult = { project: string | null; defaultBranch: string | null; branches: string[]; branchesTruncated: boolean; candidates: string[]; searchedGroups: string[] }`

### 3. 契约

- 三态语义:返回 `null` = 完全无法探测(无 CI namespace / 白名单为空);`project: null` = 已探测未发现(`searchedGroups` 供 prompt 如实引用);`project` 非空 = 命中。
- 发现链与白名单同源:探测链 = `resolveNamespaceAncestors(CI_PROJECT_NAMESPACE)` 过滤 `assertAllowedGroup`;显式配置 `FLOWER_GITLAB_CONTEXT_PROJECT_PREFIXES` 收紧时探测范围同步收紧。
- 逐跳 `listGroupProjects(group, { search: "harness", includeSubgroups: true })`,就近优先;命中即停,不继续上钻。
- 客户端兜底过滤:只认项目路径尾段含 `harness` 的结果(服务端 search 会匹配描述);排除 `CI_PROJECT_PATH` 自身。
- 同跳多命中消歧:优先 `<group尾段>-harness` 精确命名;其余进 `candidates`。
- 分支清单:`listProjectBranches` 结果 default 置首,上限 50 条(`branchesTruncated` 标记);拉取失败返回空清单不影响主结果。
- **永不抛错**:单跳 API 失败 `console.warn`(前缀 `[harness-discovery]`,错误信息已由 client 截断且不含 token)后继续上钻。

### 4. 校验与错误矩阵

| 条件 | 结果 |
|------|------|
| 无 `CI_PROJECT_NAMESPACE` 且 `CI_PROJECT_PATH` 不可推导 | 返回 `null`,不发任何请求 |
| 祖先链全部不在白名单内 | 返回 `null` |
| 某跳 listGroupProjects 403/404/网络错 | warn + 继续下一跳 |
| 全链未命中 | `{ project: null, searchedGroups: <全链> }` |
| 命中但分支拉取失败 | `project` 正常返回,`branches: []` |
| 顶层 group(单段祖先) | 永不出现在探测链(除非 namespace 本身单段) |

### 5. 正常 / 基线 / 错误用例

- 正常(IQS 平铺):namespace `digital-biz-projects/iqs` → 第一跳命中 `digital-biz-projects/iqs/iqs-harness`(2026-06-10 真实实例验证通过,分支含 `v1.4` / `v1.4-p1`)。
- 基线(SRM 嵌套):namespace `digital-biz-projects/srm/fronts` → 第一跳未命中 → 上钻 `…/srm` 命中 `srm-harness`(真实实例验证通过);白名单同时放行 `…/srm/fronts` + `…/srm`,拒绝 `digital-biz-projects` 顶层与跨业务组。
- 错误:MR 项目本身名含 harness(如评审 `iqs-harness` 自己的 MR)→ 排除自指,返回 `project: null`。

### 6. 必需测试

- `workspace.test.ts`:祖先链推导(3 级/2 级/1 级/空)、`resolveAllowedProjectPrefixes` 祖先链默认值、SRM 场景放行/拒绝矩阵。
- `harness-discovery.test.ts`:平铺第一跳命中、嵌套第二跳命中、多命中消歧、排除自身、单跳失败继续、全链未命中、无 CI env 返回 null 且零请求、显式白名单收紧探测链、分支截断标记、分支失败降级。

### 7. 错误与正确示例

#### 错误

```typescript
// 发现失败抛错会阻塞整个评审主流程
export async function discoverHarnessProject(): Promise<HarnessDiscoveryResult> {
	const projects = await gitlabClient().listGroupProjects(group, { search: "harness" }); // 403 → 抛
	...
}
```

#### 正确

```typescript
// 单跳失败 warn 后继续上钻;全程降级不抛,主流程永不被探测阻塞
try {
	projects = await gitlabClient().listGroupProjects(group, { search: "harness", includeSubgroups: true });
} catch (err) {
	console.warn(`[harness-discovery] 探测 group "${group}" 失败,继续上钻:${message}`);
	continue;
}
```
