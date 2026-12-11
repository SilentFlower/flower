# 实施计划：Desktop 重新回答与快捷键

> 设计见 `design.md`；需求与验收见 `prd.md`。按顺序实施，每步完成后跑对应的定向验证。

## 1. 共享运行时（design A）

- [x] `src/context-window.ts`：导出 `checkpointWithin(history, checkpoint)`，带 JSDoc。
- [x] `src/types.ts`：`SubjectRuntime.removeLastTurn(sessionId, requestId)`，JSDoc 写明只在空闲时可用、不发事件。
- [x] `src/index.ts`：`bindSubject` 返回对象接入；`SessionRunner.removeLastTurn(requestId)` 按设计 A.2 的校验表与五个步骤实现（`withAccess` 内完成，`commit(snapshot, [])`）。
- [x] `test/context-window.test.ts` 新增 `describe("移除最后一轮")`，覆盖设计 F 第一行。
- 验证：`npm run build -w @flower-ai/agent-runtime && npm test -w @flower-ai/agent-runtime && npm test -w @flower-ai/flower-code-reviewer`

## 2. Desktop worker 与存储（design B）

- [x] `workbench/request-history.mjs` `save`：允许请求数减一并删去对应 `desktopMessages`，其余减少报错。
- [x] `workbench/worker.mjs`：`case "remove-last-turn"`。
- [x] `testing/request-history.test.mjs`：减一、一次减少多条、无原话追加三种情形。
- 验证：`cd apps/desktop && node --test testing/request-history.test.mjs`

## 3. Main 编排（design C）

- [x] `workbench/turn-changes.mjs`：导出 `discardTurnChanges(directory, session, requestId)`。
- [x] `workbench/main.mjs`：`handle("regenerate-turn", …)`，按 C.1 顺序：校验 → 技能与图片 → 列出改动 → 弹窗（C.2 两种按钮组）→ 撤销 → `remove-last-turn` → 清理账本 → `submitRequest`，失败时 `writeDraft` 并返回 `draft`。
- [x] `workbench/preload.cjs`：`regenerateTurn`；同时加 `platform: process.platform`（E.1）。
- [x] 新 `testing/regenerate-turn.test.mjs`（harness，设计 F 第三行）。技能用 `testing/fixtures/weekly-report.SKILL.md`，经 `desktop.choose` + `api.installLocalExtension(session, "skill")` 安装；弹窗答案用 `desktop.confirm(n)`，并断言 `desktop.prompts` 的按钮组。
- 验证：`cd apps/desktop && node --test testing/regenerate-turn.test.mjs testing/conversation-tier3.test.mjs testing/turn-changes.test.mjs`

## 4. 渲染层重新回答（design D）

- [x] `ui/agent.js`：`message()` 新按钮与 `update(next, last)`；`thread.update` 传 `last` 并删除不在列表中的 view。
- [x] `renderer.js`：把 `restoreDraft` 提为具名函数，`conversationActions.mount` 与新动作共用；新增 `regenerate` 动作与 `regenerateView()`；状态重绘条件补 `writeModeBusy` 与队列长度。
- [x] 若按钮样式需要，`ui/conversation-actions.css` 复用 `.tier3-revise-turn` 尺寸规则（含 `[hidden]`）。
- 验证：`cd apps/desktop && node --test testing/navigator.test.mjs testing/composer.test.mjs`（`agent.js` 仍可加载）

## 5. 快捷键与帮助（design E）

- [x] 新 `ui/shortcuts.js`：`table`、`match(event, mac)`、`render(container, mac)`，挂 `window.flowerShortcuts`；`index.html` 在 `renderer.js` 前 `defer` 加载；更新 `ui/README.md` 组件目录。
- [x] `renderer.js`：替换 Ctrl/Cmd+K 处理为统一分派（E.3 表）；启动时按平台写 `aria-keyshortcuts`。
- [x] `index.html`：`#shortcut-dialog`；设置导航「快捷键」与 `#shortcut-settings` 栏目；删去写死的 `aria-keyshortcuts`。
- [x] `ui/management.js`：`panes.shortcuts`。
- [x] 必要样式：清单排版 `.shortcut-list` 放 `ui/components.css`（对话框与设置栏目共用），按钮的 `[hidden]` 与靠右规则放 `ui/conversation-actions.css`。
- [x] 新 `testing/shortcuts.test.mjs`（设计 F 第四行）。
- 验证：`cd apps/desktop && node --test testing/shortcuts.test.mjs`

## 6. 全量验证

```bash
npm run build && npm run typecheck
npm test -w @flower-ai/agent-runtime && npm test -w @flower-ai/flower-code-reviewer
cd apps/desktop && npm test
npx biome check apps/desktop packages/agent-runtime
```

## 7. Windows 实机验收

- [x] 新 `testing/verify-regenerate-shortcuts-windows.mjs`，参照 `verify-markdown-windows.mjs` 的启动、主进程替身（`dialog.showMessageBox`、剪贴板）与收尾写法；覆盖设计 F 第五行。
- [x] 打包：`npm run package:windows -w @flower-ai/flower-desktop -- /mnt/d/FlowerUpdate-QA-Uxelf2/electron/electron-v45.3.2-win32-x64.zip /mnt/d/FlowerUpdate-QA-Uxelf2/electron/SHASUMS256.txt /mnt/d/FlowerRegenerate-QA/candidate-N --version 0.1.11`（输出路径用 `/mnt/d` 形式）。
- [x] 经私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py` 运行新脚本与回归：`verify-sidebar-windows.mjs`、`verify-ux-tier3-windows.mjs`、`verify-edit-command-windows.mjs`、`verify-markdown-windows.mjs`。
- [x] 结果写入 `verification.md`：逐条对应验收标准，注明 macOS 未实机验证。

## 回退点

- 第 1 步独立：运行时新方法无人调用时无行为变化。
- 第 2–4 步一起构成重新回答；撤销 `regenerate-turn` 与按钮即可停用。
- 第 5 步独立：恢复 `renderer.js` 原 Ctrl/Cmd+K 处理并移除新组件与标记。

## 开工前检查

- [x] 读 `.trellis/spec/agent-runtime/backend/index.md` 与 `event-persistence.md`（不新增事件种类）。
- [x] 读 `.trellis/spec/flower-desktop/frontend/index.md` Pre-Development Checklist（preload 两侧、`[hidden]` 规则、harness 约定）。
