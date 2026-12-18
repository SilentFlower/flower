# 模型配置与启动期校验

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
| `DINGTALK_APP_CLIENT_ID` / `DINGTALK_APP_CLIENT_SECRET` | 否 | 钉钉企业内部应用:卡片和全部群通知(配合 `config.dingtalkApp`) |
| `DINGTALK_ROBOT_WEBHOOK` / `DINGTALK_ROBOT_SECRET` | 否 | 自定义机器人,只在没有企业内部应用时发群通知;两种至少配一种 |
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
| 企业内部应用和自定义机器人都没配 | `selectNotifier` 抛 `群通知未配置`,启动失败 |

### 5. Scenarios and Examples

- Normal:`LLM_REASONING_EFFORT=low` → 会话推理强度 low,启动日志打印模型与推理强度。
- Incorrect use:每个阶段才调用 `getDefaultModel()`,异常被吞成"agent 未给出分析"。
- Correct handling:启动期校验,阶段内复用同一解析函数。

### 6. Tests Required

- `__tests__/model-config.test.ts`:推理强度取 env;缺 `LLM_PROVIDER` / `LLM_BASE_URL` / `LLM_API_KEY` 时抛错。
- 镜像冒烟:其它凭据齐全、缺 `LLM_PROVIDER` 时 `serve` 启动即退出。

---
