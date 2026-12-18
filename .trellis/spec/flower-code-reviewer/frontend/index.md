# Frontend Development Guidelines

> `@flower-ai/flower-code-reviewer` 的对外接口/入口层(CLI、prompt、skill 装配)开发规范。

---

## Overview

本项目是 Node.js / TypeScript 后端项目,**没有浏览器前端**。
本目录(`frontend/`)在本项目里重新解读为"**面向用户/调用方的入口层**":

| 通用前端概念 | 本项目对应物 |
|--------------|---------------|
| 页面 / 路由 | CLI 子命令、`process.argv` 解析(`src/args.ts`) |
| 组件 | 入口模块(`cli.ts`、`run.ts`、`extension.ts`) |
| Hook | pi 扩展工厂、`pi.on()` 事件订阅、`pi.registerTool()` |
| State Management | CLI 参数对象(`CliArgs`)、运行期上下文 |
| Accessibility | CLI 输出可读性、错误信息可操作性、`--help` 完整度 |
| Type Safety | TypeScript strict、`Type.Object` schema、参数 parse 校验 |

### 包定位

- 形态:**CLI 应用**,运行在 GitLab CI 容器内,跑完即退出
- 入口:`apps/code-reviewer/src/cli.ts` → `dist/cli.js`(可执行 `flower-review`)
- 依赖:`@flower-ai/agent-runtime` 调度评审，`@earendil-works/pi-coding-agent` 公开 SDK 装配 print 会话
- 触发:CI 注入 `CI_PROJECT_ID` / `CI_MERGE_REQUEST_IID`,bot 评审 MR 并发评论

---

## Guidelines Index

| Guide | 说明 |
|-------|------|
| [Directory Structure](./directory-structure.md) | `src/` 目录布局与文件职责 |
| [Component Guidelines](./component-guidelines.md) | 入口模块(cli/run/extension)的拆分与签名约定 |
| [Hook Guidelines](./hook-guidelines.md) | pi 扩展工厂的注册顺序、`pi.on` 钩子用法 |
| [State Management](./state-management.md) | CLI 参数、环境变量、运行期上下文如何流转 |
| [Quality Guidelines](./quality-guidelines.md) | Biome 风格、强制要求与禁止模式 |
| [Type Safety](./type-safety.md) | TypeScript strict、`Type.Object` schema、`any` 的边界 |
| [Comment & Evidence Contracts](./comment-and-evidence-contracts.md) | 评论模板、GitLab 版本探测、Edge case 防御、trace 与 harness 依据校验 |
| [Prompt Context Contracts](./prompt-context-contracts.md) | 跨项目上下文（harness）与行内评论行号来源 prompt 硬约束 |
| [Extension & Image](./extension-and-image.md) | 扩展注册顺序、观测与 SIEM 迁移、Reviewer 镜像构建与运行层 |
| [Reviewer Self Tools](./reviewer-self-tools.md) | Agent 自审工具范式与 `reviewer_*` 命名空间 |
| [GitLab E2E SOP](./gitlab-e2e-sop.md) | e2e reviewer 真跑验证步骤 SOP |
| [GitLab REST Cheatsheet](./gitlab-rest-cheatsheet.md) | GitLab REST 查询速查 SOP |

---

## 写作目标

子 agent(`trellis-implement` / `trellis-check`)读完这些 spec 后应当能:

1. 知道 `cli.ts` → `run.ts` → `extension.ts` 的职责边界,不会把业务逻辑塞进 `cli.ts`
2. 写新工具时按 `defineTool({ name, label, description, parameters, execute })` 的标准结构
3. 不在 `cli.ts` / `run.ts` 里直接 console.log 评审意见(必须走 GitLab 工具;dry-run `--dry-run` 是例外)
4. 改 prompt 时知道必要的硬约束:
   - **severity 词表 = `blocker | major | minor`**(对齐 flower-tools-gitlab `severitySchema` 与 `comments/render.ts`,**禁止**残留旧词表 `info | warning | blocker`)
   - 工具优先(评论必须经 GitLab 工具发出)/ 不重复评论 / 禁止 `^/<quick-action>` 行 / 评论前必须读取相关行窗 `gitlab_get_file_content(path, ref, startLine, endLine)` / 行内评论行号必须优先来自 `gitlab_get_mr_diff` 的 `add` / `ctx` 标记 / diff 截断时必须写 N/M 截断说明
   - 评审结束后必须先发代码评审 walkthrough,再单独发第二条「面向测试的变更说明」整体评论

---

---

**语言**:本目录文档用中文,代码示例 / 文件路径 / 工具名保持英文。
