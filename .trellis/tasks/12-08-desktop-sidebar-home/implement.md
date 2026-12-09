# 实施计划 — 侧栏搜索筛选、工作区分组与首页

开工前按 `trellis-before-dev` 读 `.trellis/spec/flower-desktop/frontend/index.md` 的 Pre-Development Checklist（墨刻 token、`hidden` 与 `display` 冲突、`softScroll`、popover 状态、尺寸查询容器）与 `workbench-contracts.md` 的会话搜索、主区工具两节。

## 1. 侧栏骨架（S1、S2、S4、S5、S8）

- [x] `index.html`：
  - 删除 `#sidebar-view`、侧栏 `#workspace`、`#session-search-toggle`、`#sidebar-tools` 外壳、`.sidebar-assistant`、`#session-filter`；
  - 搜索框常驻，加 `#session-search-clear` 与筛选行 `#session-filters`；
  - 列表标题换成 `.sidebar-view` 分段按钮；
  - `#theme-open` 改为头像、「设置」、版本号与设置图标；
  - 顶栏加 `#title-workspace`。
- [x] `ui/management.js`：去掉工具折叠逻辑，`leave()` 焦点回退到入口或 `#prompt`。
- [x] `renderer.js`：
  - 删掉 `assistant-home` 的点击、`aria-current` 和就绪启用；
  - `setSidebarView()` 同步分段按钮；
  - `update()` 写 `#title-workspace`，`#desktop-version` 只写版本号。
- [x] CSS：
  - `style.css` 侧栏段（`:860-1295`）：删除已删元素的规则，加分段按钮、设置行、顶栏工作区名；
  - `ui/management.css:495-566`：平铺工作流按钮，窄侧栏规则；
  - 墨刻 token，`[hidden]` 补 `display: none`。

## 2. 搜索与筛选（S3）

- [x] `renderer.js`：
  - `filtersOpen`、`focusSearch()`、`clearSearch()`；
  - 状态标签与工作区菜单（`#sidebar-options` + `showMenu`）；
  - `pointerdown` / `focusout` 只收起筛选行；
  - `Esc`、清除按钮、`Ctrl K`、定位按钮改用新函数；
  - 删除 `flowerSelect` 实例与悬停子菜单代码。
- [x] 保持不变：正文搜索（200ms、两个字起）、单字提示、回车打开第一条、已归档入口与返回。

## 3. 会话行与分组（S6、W1–W6）

- [x] `ui/agent.js`：
  - `sessionList(..., options)`，接收 `create`、`folded`、`onFold`；
  - 行首状态位；
  - `workspaceLocation()` 在没有同名工作区时返回空串，并导出；
  - 组头加 `+`；
  - 折叠时显示会话数；
  - 空组提示；
  - `collapseAll` 回调 `onFold`。
- [x] `renderer.js`：传入 `create`（`goToConversation` + `manageSidebar(...create)`）；读写 `flower.desktop.sidebar.folded`，写入前过滤已删除的工作区。
- [x] CSS：
  - `ui/components.css:77-170`：去掉 `::before`，加状态位占位、旋转圆环、减弱动效；
  - `style.css:1199-1248`：分组行内路径、计数、`+`、空组、去竖线、对齐。
- [x] 单测 `testing/session-list.test.mjs`：`workspaceLocation` 唯一名返回空串，同名逐级补父目录，Windows 与 POSIX 分隔符各一例。

## 4. 首页（H1–H4）

- [x] `index.html`：在 `.composer-start` 加 `#workspace` 工作区标签，加 `#workspace-menu` 菜单；建议按钮改为卡片结构（标题加说明）。
- [x] `renderer.js`：
  - `syncWorkspaceChip()`、`openWorkspaceMenu(sendAfter)`、`switchWorkspace()`、`carryPrompt`；
  - 草稿转移条件（`:1522`）；
  - 发送分支（`:2768`）；
  - 「+」菜单的「切换工作区…」在草稿里也设置 `carryPrompt`。
- [x] CSS：
  - 工作区标签（虚线空态）与菜单（`--shadow-float`）；
  - 建议 2×2 卡片，窄编辑区一列（`@container`）；
  - `.home-wordmark` 改用 `var(--brand)` 900，去掉 `scaleX`。

## 5. 验证

- [x] Linux：
  - `cd apps/desktop && npm test`；
  - `npx biome check apps/desktop`；
  - 根 `npm run build && npm run typecheck`。
- [x] 同步 Windows 脚本中的旧选择器（见 design.md「兼容与迁移」）：`verify-windows.mjs`、`verify-ux-tier1-windows.mjs`、`verify-ux-tier2-windows.mjs`、`verify-local-skills-windows.mjs`、`verify-workbench-automation-windows.mjs`、`verify-wsl-workspace-windows.mjs`。
- [x] 新增 `testing/verify-sidebar-home-windows.mjs`（仿 `verify-sidebar-sessions-windows.mjs` 的本机假模型与私有桌面运行），覆盖：
  - 侧栏入口顺序与已删入口不可见；
  - 顶栏「工作区 / 标题」；
  - 搜索常驻、`Ctrl K`、状态标签、工作区菜单、`Esc`、点会话区不清空；
  - 行首状态位：运行中、待批准、完成未读、失败；
  - 分组：唯一名一行、同名带路径、`+` 新建、折叠计数、重启后仍折叠、空组新建；
  - 设置行与窄侧栏；
  - 首页工作区标签切换时文字保留；
  - 未选工作区时发送一次即发出、只有一条会话，关闭菜单不发送；
  - 建议卡片；
  - 字标字体；
  - 深浅主题截图各一组。
- [x] 打包候选：`npm run package:windows -w @flower-ai/flower-desktop -- <Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/candidate-N --version 0.1.12`。跑上面的新脚本，以及：
  - `verify-windows.mjs`、`verify-sidebar-sessions-windows.mjs`；
  - `verify-ux-tier1-windows.mjs`、`verify-ux-tier2-windows.mjs`；
  - `verify-title-windows.mjs`、`verify-first-session-windows.mjs`；
  - `verify-workbench-automation-windows.mjs`。
- [x] 结果写进 `verification.md`，截图交用户在候选包上复验。

## 回滚点

- 第 1～4 步互相独立，都只改渲染层，可按步骤单独回退对应的 DOM、脚本与 CSS。
- 新偏好 `flower.desktop.sidebar.folded` 回退后被忽略；旧偏好 `flower.desktop.tools-expanded` 未删除，回退后仍可用。
