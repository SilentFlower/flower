# Directory Structure

> `@flower-ai/flower-compliance` 的目录布局。

---

## Directory Layout

包根位于 `packages/flower-compliance/`：

- `src/index.ts`：唯一实现与公开入口（`registerCompliance`、`ComplianceMode`、`BlockEvent`）
- `src/__tests__/index.test.ts`：单元测试

---

## Module Organization

- `src/index.ts`
  - **唯一公开入口**（纯策略包，2026-06-10 瘦身）
  - 导出：`registerCompliance(pi, options)`、`ComplianceMode`、`BlockEvent`
  - 内部：`registerCiReadOnlyGuards` 等 file-local 拦截函数
- SIEM 审计上报（原 `sendAudit` / `AuditRecord`）已迁至 `packages/flower-telemetry/src/sinks/siem.ts`（`siemSink`），本包通过 `onBlock` 回调交由产品层接线。

---

## Naming Conventions

- 公开函数:`register<Domain>`(`registerCompliance`)
- file-local 函数:同样动词起头(`registerCiReadOnlyGuards`),但不导出
- 类型:`PascalCase`(`ComplianceMode`、`BlockEvent`)
- SIEM 环境变量（由 `packages/flower-telemetry/src/sinks/siem.ts` 读取）:`SIEM_INGEST_URL`、`DEBUG_AUDIT`

---

## 边界

- 具体的业务权限由各产品处理。合规扩展提供通用策略。
- **不**处理凭证 / 配额 / 鉴权,这些是 product 层的职责
- **只关心**:工具调用合规拦截（观测与审计上报交由 `@flower-ai/flower-telemetry`）
