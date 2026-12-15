# 伙伴页可复用的界面模式与子代理编辑器的改动点（2026-12-15 只读核对）

路径相对 `apps/desktop/workbench/`。

## A. 伙伴页

### 侧栏入口与页面容器
- `index.html:188-191` 的 `nav.sidebar-workflows` 里有 `#sidebar-automation`（`aria-controls="automation-settings"`）与 `#sidebar-extensions`；新入口 `#sidebar-partners` 放在 :190 之后。窄侧栏只显示图标（`ui/management.css:708`、`:722`）。图标库没有人物图标，要在 `index.html:140-148` 附近加 `<symbol>`。
- 页面都在 `#management-page > .management-inner`（`index.html:448-1120`）；`#automation-settings` :894-980、`#extension-settings` :981-1118；新页放在 :1118 之后。结构：`.management-pane hidden aria-labelledby` → `nav.management-crumbs` → `header.management-heading`（标题、说明、`.management-actions`）→ `div.tier3-scroll`。
- 路由 `ui/management.js`（`window.flowerManagement`）：`panes`（:11-26）、`primaryNav`（:28-31）、`names`（:32-36，离开确认文案 :90）都要登记；`setActive` :58-72、`enter` :112-126、`exit/leave` :128-151；`primaryNav` 自动接点击（:198）；Esc :200-208；API :210-222（`show/leave/release/back/guard/crumbs/current/useConfirm`）。
- 前进后退 `renderer.js:1343-1355`（`rememberVisit`）与 :1379-1412，新页自动加入。
- 从管理页打开对话：`goToConversation(select)`（`renderer.js:1358-1377`）；「打开最近」参照自动化的 `openSession`（`renderer.js:354`）；「新对话」参照 `writeSkill`（`renderer.js:361-377`，`ui.chooseWorkspace`/`ui.newSession`）。Main 侧 `enterDraft(workspace, writeMode)`（`main.mjs:3030-3036`）、`new-session`（:3080-3088）、`storedWriteMode`（:167-168）。
- 离开确认：打开表单时存快照，`management.guard(key, () => !form.hidden && fields() !== snapshot)`；Esc 与面包屑走 `management.back(go)`；「取消」直接放弃。最小的完整模板是 `ui/notify-settings.js`（265 行；`setHeading`+`crumbs` :65-74、`showList/backToList` :76-89、Esc+guard+`managemententer` :250-261；`renderer.js:383` 接入）——伙伴页照它写 `ui/partner-settings.js`。
- 即改即存：`invoke(control, status, async () => { await host.X(); feedback(status, "已保存，…") })`，失败把控件改回实际值（`ui/workbench-automation.js:640-654`、`ui/agent-editor.js:152-191`）；提示以「已保存」开头（规范「设置与管理页」）。
- 脚本标签 `index.html:33-74`（放在 `renderer.js` 前）；样式 `ui/management.css`（`.management-pane:24`、`.management-heading:174`、`.automation-examples:360`、`.management-empty:380`、`.package-mark:404`、`.directory-row:578`）。

### 模板库
- `templateGroups`（`ui/workbench-automation.js:56-149`）：`[{ title, items: [{ title, icon, description, …预填字段 }] }]`；`templateNodes()`（:577-584）、`directoryRow`（:710-719）、`showLibrary()`（:586-590）、`showView`（:354-367）、`#automation-templates`（`index.html:900`，:1327）；选模板走 `showPlan(template)`（:456-478，没有 `id` 即新建）；没有条目时库内嵌在「从模板开始」下（:549）；库视图 Esc 回列表（:1254-1257）。

### 模型下拉
- `ui/memory-settings.js:43-55`（`#memory-model`，「跟随当前模型」措辞）与 `ui/agent-editor.js:68-80`（`fillModels`，值为 `JSON.stringify([serviceId, modelId])`，已不存在的模型追加「（已不存在，改用当前模型）」）；数据源 `state.modelServices`（`main.mjs:682`）。
- `window.flowerSelect.mirror(field, label)`（`ui/select.js:118-138`）把原生 select 换成主题下拉。
- 校验 `validModel`（`agents.mjs:159-168`），`missing` 由 Main `agentView` 补（`main.mjs:3875-3881`，`modelChoices()` :514-524）。

### 权限档
- 表单版本照 `#automation-permission`（`index.html:956-959`：只读 / 请求批准 / 自动编辑 / 完全访问），主题下拉 `themeFields`（`ui/workbench-automation.js:227-258`）；Main 校验 `writeModes`/`storedWriteMode`（`main.mjs:167-168`，缺省 auto）。
- 输入框的 `#write-mode-picker`（`index.html:1260-1278`）绑定会话，不能直接复用，但图标与「完全访问」确认文案可以照抄。

### 头像
- 没有现成的用户头像上传；`#theme-open` 用静态图（`index.html:239`）。
- CSP `img-src 'self' blob:`（`index.html:6`），不允许 `data:`：Main 经 IPC 给字节，渲染层 `URL.createObjectURL(new Blob([bytes], {type}))`（`renderer.js:414-420`、`ui/image-viewer.js:57`）。
- 选文件 `dialog.showOpenDialog`（`main.mjs:3738-3742`、`:4318-4329`）；安全读文件 `readSelectedFile`（`attachment-assets.mjs:59-85`，未导出，图片 4 MiB、扩展名 :15-17）；魔数 `workspace.mjs:51-100`；Main 解码缩放 `nativeImage.createFromBuffer → resize → toPNG`（`main.mjs:4374-4392`）。
- 表情加颜色：颜色预设 `theme.presets`（`ui/theme-preload.js:5`、:135），色块按钮 `ui/theme-settings.js:150-160`（CSS `ui/theme.css:181-210`）。
- 会话行在 `ui/agent.js:302-330` 生成，`.session-indicator` 必须是第一个子元素（规范「侧栏入口」）。

### 受影响的规范与验收
- `workbench-contracts.md`：:515（窄侧栏只显示两个图标）、:1419（侧栏顺序）、:557（用 guard 的表单）、:1488-1502（`verify-sidebar-home-windows.mjs`）。
- `testing/verify-sidebar-home-windows.mjs:214`（顺序数组）、`verify-management-pages-windows.mjs:462-469`（窄侧栏 Tab 顺序）、`verify-settings-pages-windows.mjs:616`（660px 不溢出循环）。

## B. 子代理编辑器简化（父任务 D5）

- 渲染层：
  - 去掉 `#agent-new`（`index.html:1152`，`ui/workbench-automation.js:1310`）；改写导入对话框文案（`index.html:1196-1197`）与页面说明（:986）。
  - `#agent-form`（`index.html:1071-1116`）去掉名称/说明、范围、可写、联网、MCP 各行，保留 `#agent-model`、`#agent-reset`、取消与保存；提示词只读显示。样式 `ui/skill-editor.css:24-41`。
  - `ui/agent-editor.js`：删 name/description/web/mcp/write/place 字段与 `syncPlace`；`fields()` 只剩模型（与重置）；`edit()` 只给内置；提交只调 `updateAgent`；运行策略（:152-191）不变。
  - 详情 `showPackage`（`ui/workbench-automation.js:943-1084`）：「停用」保留；「用于本次对话」保留；「⋯」菜单（:837-859）「编辑」只给内置、删「复制为个人子代理」、「删除」保留给个人；来源说明（:975-982）不再提从 Claude Code 同步。
  - 同步对话框 `ui/skill-editor.js`（:96-111、:119-122、:134-140）去掉子代理分支与文案。
  - 「@」点名（`renderer.js:900-918`、`:841`）不变。
- preload：删 `createAgent`（:129）、`copyAgentToPersonal`（:133）；其余保留。
- Main：删 `create-agent`（`main.mjs:3903-3910`）、`copy-agent-to-personal`（:3929-3935）；`update-agent`（:3911-3916）只收内置；`claude-skill-preview`（:3948-3954）去掉 `agentPreview`；`import-claude-skills`（:3955-3985）只按目录、删 `row.file` 分支、文案改为只同步技能；:94 去掉 `agentPreview` 导入。
- `skill-sources.mjs`：删 `agentFiles`（:37-44）及在 `scanHome` 的使用（:56、:70-71）、`agentPreview`（:171-192）与只给它用的导入。
- `agents.mjs`：删 `create`（:530-558）、`copyToPersonal`（:642-652）、`syncFrom`（:659-673）、`syncState`（:678-685）；`update`（:567-604）只留内置分支，输入可改为 `{ model, resetPrompt? }`；保留 `validIndex` 对 `origin` 的接受与 `publicAgent.origin`，已有个人角色照常加载；`list/detail/effective/current/setEnabled/remove/setRuntime` 与内置提示词覆盖（:410-413）保留。
- 测试：
  - `agents.test.mjs`：测试 1（:65-151）改为直接写 `index.json` 与文件来造个人角色；测试 2（:153-194）删除；测试 3 保留运行策略部分，Claude Code agent 扫描部分删除或改为断言不扫描。
  - `subagent-config-desktop.test.mjs:120-127` 改为工作区 `.claude/agents/code-reviewer.md`，按角色选模型改用内置角色演示。
  - `verify-subagent-config-windows.mjs`（规范 `windows-verification.md:80-87`）步骤一、二、三、八要改（预置工作区角色与内置提示词覆盖）。
  - 不变：`skills-host.test.mjs:177-190`、`composer.test.mjs:361`、`wsl-parity.test.mjs:313-330`、`skill-sources.test.mjs`、`verify-skills-plus-windows.mjs`（核对改写后的文案）、`verify-settings-pages-windows.mjs:519-525`。
- 规范「子代理可配置」要改：签名 :3013-3026，契约 :3035、:3037、:3045，错误表 :3052、:3054，示例 :3064，测试 :3078、:3081；`windows-verification.md:80-87`。
