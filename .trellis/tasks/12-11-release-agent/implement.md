# 上线助手 agent 执行计划

分两个阶段：

- **阶段 A**：在 flower `v2` 写通用应用代码，全部用假对象做单元测试，本地就能验证，不碰任何外部系统。
- **阶段 B**：准备私有仓库并接入真实环境。每一步都有外部副作用（建仓库、令牌、Webhook、部署、合并 prod），**逐步向本人确认后再执行**。

## 阶段 A：flower 应用代码（`apps/release-agent`）

每个模块都配同名的 `__tests__/*.test.ts`，用 vitest，和 code-reviewer 一致。

- [x] **A1 脚手架**
  - `package.json`：`@flower-ai/flower-release-agent`，`private: true`，`type: module`，bin 为 `flower-release-agent`，scripts 有 build、dev、start、test。
  - `tsconfig.json` 参照 ops-bot；根 `tsconfig.json` 增加 references。
  - 应用 README，根 README 的应用表加一行。
- [x] **A2 `config.ts`**
  - 读取并校验 `release-agent.json`：先按 `unknown` 处理再逐字段窄化，不用 `as` 直接断言。
  - 监听文件变化后重读，变化在下一个处理周期生效。
  - 读取必需的环境变量，缺失时启动失败。
- [x] **A3 `gitlab/client.ts`（应用内的写客户端）**
  - 能力：读写 MR（描述、标签）、带 sha 合并、查 prod 流水线、bridges、子流水线 job、play job、读 job 日志、补齐标签、给 issue 加标签。
  - 响应一律先当 `unknown` 再窄化；GitLab 地址从配置透传，不硬编码。
- [x] **A4 `panel/`**
  - 面板渲染和解析、状态标记的编解码、两份描述之间的勾选差异。
  - 作者内容保持原样：面板外的字节不变。
- [x] **A5 `transition.ts`（纯函数）**
  - 输入：事件、旧状态、配置；输出：新状态、要执行的副作用、结果行。
  - 测试覆盖：非作者确认、非审批人批准或驳回、确认后改 job 勾选、批准后改 job、推新提交重置状态、机器人自身事件、重复的 `X-Gitlab-Event-UUID`、只读试运行模式。
- [x] **A6 `sandbox/`**
  - `sandbox` 子命令：一个 HTTP exec 服务，接口有 exec、readFile、writeFile、mkdir、access；用令牌认证，路径限制在工作区内。
  - 主进程侧实现 pi 的 `BashOperations`、`ReadOperations`、`WriteOperations`、`EditOperations`，全部转发到沙箱。
- [x] **A7 `checks/`**
  - 是否合入过 test：design 5.1 的交集规则。
  - 选流水线：design 5.2 的"最新且包含合并提交"规则。
  - 解析 git 输出要用真实样例做固定输入的测试。
- [x] **A8 `notify/dingtalk.ts`**：加签名、`at.atUserIds`、通知键去重。
- [x] **A9 `specs/`**
  - front matter 解析、发现器打分。
  - `release_update_spec` 的路径校验，以及在主进程 clone 里提交、推送。git 操作用临时仓库测试。
- [x] **A10 `agent/`**
  - 按阶段创建 pi 会话（参照 `apps/code-reviewer/src/review-execution.ts:139`）、阶段提示词、各阶段的 release_* 工具。
  - **守卫测试**：未批准时合并被拒；SHA 不一致时合并被拒并回到待确认；不在已批准列表里的 job 被拒；旧流水线被拒；已经点过的 job 跳过。
- [x] **A11 `server.ts` 与 `orchestrator.ts`**
  - Webhook 校验 `X-Gitlab-Token`、先应答再入队；交互队列和上线队列；对账器；30 秒轮询；超时处理；`/healthz`。
  - **编排测试**：用假的 GitLab 和假 agent 跑通一单完整流程；模拟中途重启后能恢复，而且不重复合并、不重复点 job。
- [x] **A12 工单打标**：工单链接正则和打标调用。
- [x] **A13 镜像**：`apps/release-agent/Dockerfile` 一个镜像跑两个容器（`serve` / `sandbox` 子命令），带 bash、git、python3、curl，以仓库根目录为构建上下文。公司的沙箱镜像在私有仓库里基于它扩展 aliyun-ops（见 B2）。

### 阶段 A 验证命令

```bash
npm run build
npm run typecheck
npm run check
npm run test --workspace @flower-ai/flower-release-agent
```

**验收覆盖**：AC2、AC3、AC4、AC5、AC8、AC11 的判定逻辑由 A5、A7、A10、A11 的单元测试覆盖；AC1、AC6、AC7、AC9 的组装由 A11 的编排测试覆盖。真实效果到阶段 B 再确认。

### 阶段 A 回滚点

全部是新增目录，只改了根 `tsconfig.json` 的 references 和 README 的应用表。回滚就是删掉 `apps/release-agent` 并撤销这两处改动。

## 阶段 B：私有仓库与上线接入（每步先确认）

- [ ] **B1 本人准备的前置条件**：
  1. 一个单独的 GitLab 机器人身份（推荐管理员新建一个用户，统一显示为"上线机器人"；建不了就改用项目访问令牌）。在三个业务仓上给 Maintainer，在 workorders 上给 Reporter，在私有仓库上给 Developer。
  2. 一个 Reporter 只读令牌，给沙箱用。
  3. 在预备组添加钉钉自定义机器人，开启加签，拿到 Webhook 地址和密钥。
  4. 阿里云 RAM 只读 AK，只给 ACK 和 SLS 的只读权限。
- [ ] **B2 新建私有仓库**（名称待确认，暂定 `digital-ai-projects/xhgj-release-agent`），内容包括：
  - `config/release-agent.json`，成员映射需要补上 workorders 映射里还没有的新成员；
  - `specs/` 初始 spec：先用 aliyun-ops 只读查询核实各组件对应的 ACK 和 SLS；900s 长任务的查法从 sprite 代码确认，确认不了就把这条写成"提醒本人确认"；
  - `deploy/k8s/`：namespace、Deployment（双容器、PVC、单副本、Recreate）、Service、Ingress、ConfigMap；
  - `Dockerfile.sandbox`：基于 `flower-release-agent` 镜像加入 aliyun-ops。
- [ ] **B3 构建并推送镜像到 Harbor**，在集群里创建 Secret（不进仓库），apply 部署清单，确认 `/healthz` 正常。在沙箱容器里执行 `env`、`cat /proc/1/environ`，确认拿不到写凭据（AC10）。
- [ ] **B4 配置项目 Webhook**：在三个业务仓上添加 MR 事件 Webhook，指向 Ingress 地址，带上 Secret token。
- [ ] **B5 只读试运行**（`execute=false`）：观察几天真实 prod MR 的面板。重点看推荐 job 和「发布范围」是否一致、test 检查有没有误判。这一步确认 AC1、AC2、AC4。
- [ ] **B6 开启执行**（`execute=true`）：先确认开关改完无需重启就生效（AC11）。第一单本人在场。确认 AC3、AC5、AC6、AC7（可以挑一个影响小的组件）、AC8（上线中途重启 Pod）、AC9。

### 阶段 B 回滚点

- 把 `execute` 改回 false，退回只读试运行；
- `kubectl scale deploy/release-agent --replicas=0`，回到人工流程；
- 删除三个仓库的 Webhook。

已经合并、已经上线的变更按现有人工流程处理，agent 不做自动回滚。

## 收尾

- 新增 `.trellis/spec/flower-release-agent/`：记录面板、守卫和沙箱的约束，以及与 `flower-tools-gitlab` 写工具禁令的关系。
- 阶段 A 完成、检查通过后，按 trellis-push 提交 flower 的改动；阶段 B 的产物提交到私有仓库。
