# 执行计划：伙伴（新建、私聊、记忆）与子代理编辑器简化

按顺序做，每步做完跑对应的定向测试。路径相对 `apps/desktop/`。

1. [x] **子代理编辑器简化**（独立提交，见 `design.md` 第 8 节与 `research/ui-patterns-and-subagent-editor.md` 第 B 节）：
   - `workbench/agents.mjs`：删 `create`、`copyToPersonal`、`syncFrom`、`syncState` 及只给它们用的函数；`update` 改为 `{ model, resetPrompt? }` 且只收内置。
   - `workbench/skill-sources.mjs`：删 agent 扫描与 `agentPreview`。
   - `workbench/main.mjs`：删 `create-agent`、`copy-agent-to-personal`；`update-agent` 只收内置；`claude-skill-preview`/`import-claude-skills` 只处理技能。`workbench/preload.cjs` 删两项。
   - `workbench/index.html`、`ui/agent-editor.js`、`ui/workbench-automation.js`、`ui/skill-editor.js`、`ui/skill-editor.css`：删入口与字段，改文案；内置提示词只读显示，保留「恢复默认提示词」。
   - 测试：`testing/agents.test.mjs`、`testing/subagent-config-desktop.test.mjs` 改写；`testing/verify-subagent-config-windows.mjs` 改为预置工作区角色与内置提示词覆盖。
2. [x] **伙伴目录** `workbench/partners.mjs`：`createPartners(directory, { now, log })` 的 `load/list/get/save/remove/avatar/close`，校验与错误表（`design.md` 第 2.1、9 节）；`testing/partners.test.mjs`。
3. [x] **伙伴笔记**：`workbench/memory.mjs` 加 `memory-partners.json` 与 `notes/saveNote/deleteNote/clearNotes/replaceNotes/removePartner`，`view()`/`state()`/`clear({all})` 扩展；`testing/memory.test.mjs` 补用例。
4. [x] **会话带 `partner`**（Main）：
   - `enterDraft` 第三参数、草稿提升、修订分叉与重发、`first-session.mjs`（带 `partner`，补 `"full"`）；
   - `new-session` 得到普通草稿、`manage-sidebar` create 不继承伙伴对话的档、伙伴草稿换工作区时保留 `partner`；
   - `state()` 的行与顶层 `partners`、`sessionModel`；
   - IPC 与 preload（`design.md` 第 7 节），`partners-changed` 推送；删伙伴时清笔记。
5. [x] **worker**：
   - `register` 帧带 `partner`、`modelRef`（`main.mjs` 的 `getSessionRuntime`）；
   - `worker.mjs` 的 `sessionProfiles`、`authorize` 选模型（子会话沿用父会话的 `modelRef`）、`composePrompt` 人设段与笔记段；
   - `workbench/memory-tools.mjs`：`memoryFrom` 保留 `partners`、`memoryPrompt` 笔记段、伙伴对话的 scope 与 `partnerMemoryGuide`、笔记写入跳过原话门槛；
   - Main `sessionTarget(owner)` 用于 `requireImageSupport`、`webSearchState().native`，worker 截图检查用 `grant.model`。
   - 测试：`testing/memory-tools.test.mjs` 补用例。
6. [x] **Main 记忆**：`memoryCall` 的 `partner` 范围与拒绝规则、`searchMemory`/`readMemory` 的伙伴范围与说明文字；`openMemoryStream` 的 `maxTokens` 参数化；`tidyQueue`、每小时检查、`tidyPartner` 与写回校验；退出时关闭；`testing/mock-model.mjs` 按「整理伙伴笔记」标记分流。
7. [x] **界面**：
   - `index.html`：`#icon-people`、`#sidebar-partners`、`#partner-settings` 结构；`ui/management.js` 登记；
   - `ui/partner-settings.js` 与 `ui/partner-settings.css`：列表、模板库（四个模板的名字、表情、颜色、缺省权限与人设：代码审查与调研为只读，测试与文档为自动编辑）、编辑表单、头像、笔记、删除；`renderer.js` 接入（`goToConversation`、`needWorkspace` 时 `chooseWorkspace`）；
   - `ui/agent.js`：会话行头像、回复气泡作者；`renderer.js`：标题栏、草稿占位、输入框模型标签；`conversation-export.mjs`、`ui/conversation-actions.js` 的作者名；
   - `ui/memory-settings.js` 与 `index.html` 的「全部清空」说明。
8. [x] **桌面测试** `testing/partners-desktop.test.mjs`（`design.md` 第 11 节各项）。
9. [x] **全量验证**：定向测试 → Desktop 全量、`npm run build`、`npm run typecheck`、`npx biome check apps/desktop`、`git diff --check`。
10. [x] **Windows**：
    - 新 `testing/verify-partners-windows.mjs`：从模板建伙伴、改表情颜色、上传图片头像；「对话」在工作区里开草稿、首条后侧栏行带头像、气泡作者为伙伴；回环模型核对人设段、所选模型、自主写笔记；伙伴页笔记的编辑删除；删除伙伴后对话保留；深色与窄窗截图。
    - 改 `verify-sidebar-home-windows.mjs`（侧栏顺序加 `#sidebar-partners`）、`verify-management-pages-windows.mjs`（窄侧栏 Tab 顺序）、`verify-settings-pages-windows.mjs`（660px 不溢出循环加入新入口）、`verify-subagent-config-windows.mjs`（第 1 步）。
    - 打包候选包，私有桌面跑上面五个，再回归 `verify-memory`、`verify-goal-mode`、`verify-plan-mode`。
11. [x] **规范**：`workbench-contracts.md` 新增「伙伴」一节（六段式），改「子代理可配置」「记忆」「侧栏入口」；`windows-verification.md` 加伙伴、改子代理；`index.md` 摘要。

验证命令：
- `node --test apps/desktop/testing/partners.test.mjs apps/desktop/testing/memory.test.mjs apps/desktop/testing/memory-tools.test.mjs apps/desktop/testing/agents.test.mjs`
- `node --test apps/desktop/testing/partners-desktop.test.mjs apps/desktop/testing/memory-desktop.test.mjs apps/desktop/testing/subagent-config-desktop.test.mjs`
- `npm test -w @flower-ai/flower-desktop`
- `npm run build && npm run typecheck`
- `npx biome check apps/desktop`
- `git diff --check`

风险与回滚点：
- `worker.mjs` 的 `authorize`/`composePrompt`：没有伙伴时提示词与模型必须与现在逐字相同（既有记忆、子代理、计划、目标测试不改即通过）。
- `memoryCall`/`searchMemory`：非伙伴对话的行为不变（`memory-desktop.test.mjs` 不改即通过）。
- 子代理简化是第 1 步的独立提交，可单独回退。

开始前确认：子任务 1 不单独发版（父任务 D4），做完后接着规划子任务 2。
