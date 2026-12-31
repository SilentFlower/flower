# Frontend Development Guidelines

> `@flower-ai/flower-desktop` Windows 与 macOS 桌面工作台（Electron 45，原生 DOM）开发规范。

---

## Overview

| 层 | 位置 | 职责 |
|---|---|---|
| Main | `workbench/main.mjs` | 窗口、原生菜单与通知、preload IPC 处理器；逐项复核发送窗口、当前会话、请求归属与工作区路径 |
| Host | `workbench/runtime-host.mjs` | 管理 worker 子进程，转发事件、模型流、工具审批（`approval`）、MCP 请求（`mcp-tools` / `mcp-call`）与命令请求（`shell` / `shell-job`） |
| Worker | `workbench/worker.mjs` | 装配共享运行时、工作区工具与附件读取；推理预览等瞬时信息在此旁路 |
| Renderer | `workbench/renderer.js`、`workbench/ui/*.js` | 界面与交互；组件目录见 [workbench/ui/README.md](../../../../apps/desktop/workbench/ui/README.md) |

渲染层的权限请求默认一律拒绝，唯一例外是随安装包提供的扩展声明了麦克风时的「只要声音」请求（见 [受信扩展](./contracts/trusted-extensions.md)）；CSP 只允许 `self` 与 `blob:` 图片：剪贴板、通知、右键菜单、文件定位都经 Main IPC 完成，图片用 blob URL 显示。

---

## Guidelines Index
## Guidelines Index

| Guide | 说明 |
|-------|------|
| [开源发版与自动更新](./public-release.md) | GitHub Actions 触发条件、三端制品、签名与公证、稳定频道投放和失败恢复 |
| [开发前踩坑检查清单](./pre-dev-checklist.md) | Electron 45 / DOM / CSS / preload / desktop-harness / 滚动跟随 / Biome 退出码等必读踩坑点 |
| [Windows Verification](./windows-verification.md) | Playwright `_electron` 实机验收核心 SOP：私有桌面运行、主进程替身、收尾与超时、公开发行验收 |
| [Windows 专项验收：WSL / 联网 / 记忆 / 浏览器 / 目标 / 子代理](./windows-verification-scenarios.md) | WSL 加速、联网、记忆、内置浏览器、目标模式、子代理可配置专项 Windows 验收 |
| [Windows 专项验收：伙伴 / 群聊 / 审批 / 自动审核 / 分工](./windows-verification-partners.md) | 伙伴、伙伴群聊、只读命令共享审批、AI 自动审核、群聊分工专项 Windows 验收 |
| [Windows 验收排查与已知漂移矩阵](./windows-verification-pitfalls.md) | Windows 实机脚本常见现象、根因与既有漂移处理矩阵 |
| [工作台跨层契约索引](./contracts/index.md) | 工作台全部跨层契约（对话/推理/侧栏/右栏/Git/权限/MCP/技能/自动化/联网/浏览器/记忆/伙伴/群聊分工/界面插件与插件能力），按功能域拆分子文档 |
