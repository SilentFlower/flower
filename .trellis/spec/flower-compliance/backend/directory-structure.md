# Directory Structure

> 见 `frontend/directory-structure.md`。

---

## Directory Layout

包根位于 `packages/flower-compliance/`，当前为单实现文件纯策略包：

- `src/index.ts`：唯一实现与公开入口，导出 `registerCompliance`、`ComplianceMode`、`BlockEvent`，内部实现 `registerCiReadOnlyGuards`（CI 只读工具与 bash 命令白名单拦截）。
- `src/__tests__/index.test.ts`：单元测试。

> 注：原 SIEM 审计上报（`sendAudit`、`AuditRecord`）已迁至 `packages/flower-telemetry/src/sinks/siem.ts`（`siemSink`），本包不再发起 HTTP 请求。

---

## Module Organization

`src/index.ts`（合规拦截层）与 `packages/flower-telemetry/src/sinks/siem.ts`（已迁出的 SIEM 上报层）职责边界：

- `src/index.ts`：仅做工具调用判定与拦截，经 `onBlock` 回调通知产品层；不发 HTTP、不写文件、不依赖 telemetry。
- `packages/flower-telemetry/src/sinks/siem.ts`：接收投影后的 `AuditRecord`，单向 POST 到 SIEM，自动注入 `user` / `host`，失败仅在 `DEBUG_AUDIT=1` 时 warn，不抛错、不缓存。

**不属于** `flower-compliance` 的事：

- ❌ 决定脱敏规则（由各工具与 telemetry pipeline 负责）
- ❌ 发起 HTTP / 批量缓冲（观测与上报由 `@flower-ai/flower-telemetry` 与 SIEM 负责）

---

## Naming Conventions

- 导出函数：`register<Domain>`（`registerCompliance`）
- 导出类型：`PascalCase`（`ComplianceMode`、`BlockEvent`）
- 环境变量（SIEM 侧，现位于 `packages/flower-telemetry/src/sinks/siem.ts`）：`SIEM_INGEST_URL`、`DEBUG_AUDIT`

---

## Examples

- 合规拦截实现：`src/index.ts` 中的 `registerCompliance` 与 `registerCiReadOnlyGuards`
- 已迁出的 SIEM 上报参考：`packages/flower-telemetry/src/sinks/siem.ts` 中的 `siemSink` 与 `sendAudit`
