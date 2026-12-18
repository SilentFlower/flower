# Directory Structure

> 见 `frontend/directory-structure.md`。本节聚焦后端模块边界。

---

## 后端核心模块

- `src/handler.ts`：消息处理主流程（input → `agent.prompt` + 持久化）
- `src/agent-factory.ts`：Agent 构造 / `pickModel` / `persistAgent`
- `src/session-store.ts`：Redis 后端 + 内存降级 + `closeSessionStore`
- `src/prompts.ts`：`OPS_SYSTEM_PROMPT`
- `src/dingtalk/signature.ts`：HMAC-SHA256 + 防重放

---

## 模块依赖关系

- 单向主链：`src/server.ts` → `src/dingtalk/webhook.ts` → `src/handler.ts` → `src/agent-factory.ts` → `src/session-store.ts`
- 横向依赖：`src/dingtalk/webhook.ts` 调用 `src/dingtalk/push.ts`；`src/agent-factory.ts` 依赖 `@flower-ai/flower-providers`
- **禁止反向 import**。

---

## Module Organization

- **`handler.ts`** 是协调者,集中了"订阅 agent 事件 → 调 onChunk → 持久化"流程
- **`agent-factory.ts`** 是装配点,**集中**了 Agent 构造、model 选择、状态恢复 / 持久化
- **`session-store.ts`** 隔离了存储实现,handler/factory **只用 `getSession` / `saveSession` / `closeSessionStore`**,不直接接 ioredis

---

## Naming Conventions

- module-level 单例:`backend`、`redis` 等用短名(无前缀)
- helper 私有:小写,不带前缀
- 工厂函数:`create<Backend>Backend`(`createRedisBackend`、`createInMemoryBackend`)
- 单例 getter:`get<Resource>`(`getBackend`)
- Redis key:`flower:ops-bot:session:<conversationId>`(`buildKey`)

---

## Examples

- 典型工厂函数 + 惰性单例：`src/session-store.ts` 中的 `getBackend`
- 典型订阅循环：`src/handler.ts` 中的 `handleMessage`
