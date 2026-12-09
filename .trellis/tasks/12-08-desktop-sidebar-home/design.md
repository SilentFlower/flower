# 技术方案 — 侧栏搜索筛选、工作区分组与首页

## 边界

- 只改渲染层：`workbench/index.html`、`renderer.js`、`ui/agent.js`、`ui/management.js`、`style.css`、`ui/components.css`、`ui/management.css`。
- Main 与 preload 不新增接口：工作区标签用现有 `manageSidebar("workspace", id, "create")`（`main.mjs:1972`，在该工作区开新草稿）和 `chooseWorkspace()`（`main.mjs:1812`）。
- 本机偏好仍由 `renderer.js` 读写 `localStorage`，每次读写包 `try/catch`；`ui/agent.js` 只通过参数拿初始值和回调。

## 侧栏结构（S1、S2、S4、S5、S8）

`index.html` 侧栏改为：

```
.sidebar-top        #sidebar-toggle  .sidebar-history(#sidebar-back #sidebar-forward)
.sidebar-main
  #new-session
  .sidebar-scroll
    #interrupted-banner
    .sidebar-actions   .session-search（常驻）  #session-filters（筛选行）
    .sidebar-workflows #sidebar-automation  #sidebar-extensions
    nav.session-list   .session-list-head(.sidebar-view[#view-sessions #view-workspaces] #sessions-sort #sessions-locate #sessions-collapse)
                       提示 / #archived-head / #sessions / #archived-entry
.sidebar-footer     #update-reminder  #theme-open
```

- 删除：`#sidebar-view`、侧栏的 `#workspace` 按钮（连同 `#workspace-label`、`#workspace-hint`）、`#session-search-toggle`、`#sidebar-tools` 与 `#sidebar-tool-links` 外壳、`.sidebar-assistant`（`#assistant-home`）、`#session-filter` 弹层。
- `nav.session-list` 的 `aria-labelledby="sessions-title"` 改为 `aria-label="会话列表"`。分段按钮用 `aria-pressed`，点击调用现有 `setSidebarView()`，偏好键 `flower.desktop.sidebar.view` 不变。
- `ui/management.js` 去掉工具折叠逻辑（`toolToggle`、`toolLinks`、`flower.desktop.tools-expanded`、`data-current`），`leave()` 的焦点回退改为入口本身或 `#prompt`；`primaryNav` 照旧标 `aria-current`。
- `#theme-open` 内容：头像（22px）、`<span>设置</span>`、`<small id="desktop-version">`（只写版本号）、设置图标。展开时隐藏图标，窄侧栏只显示图标。`aria-label` 仍带「版本 x」。
- 窄侧栏规则（`ui/management.css:535-566`、`style.css:1283-1294`）：去掉对已删元素的选择器；`.sidebar-workflows` 两个按钮在窄侧栏下居中只显示图标。

顶栏工作区名（S2）：在 `.chrome-content` 的 `#title` 前加 `<span id="title-workspace" class="title-workspace" hidden>`。`update()` 中有会话时写入 `selected.workspace` 并显示，后接分隔符「/」（CSS 伪元素）。`#title` 的文字和悬停提示不变，`verify-title-windows.mjs:127` 不受影响。

## 搜索与筛选（S3）

状态：

- `sessionFilter = { status, workspace }` 不变；新增 `filtersOpen`（筛选行是否展开）。
- 筛选行显示条件：`filtersOpen || 有关键字 || 有筛选`。有关键字或筛选时显示 `#session-search-clear`。

行为：

- 输入框 `focus` 或筛选按钮点击，把 `filtersOpen` 设为真（按钮再次点击收起）。
- 收起筛选行（只影响没有条件时）：捕获阶段 `pointerdown` 落在侧栏以外，或搜索区 `focusout` 到区外且不是由指针按下引起（`pointerHeld`）。侧栏内的点击先保留筛选行：它在列表上方，按下时收起会让列表上移，抬起时（Windows 右键菜单也在抬起时）落到另一行。不再清空已有搜索；原 `showSearch(false)` 的「点结果列表不收起」例外随之不需要。
- `Esc`（非组字）与清除按钮调用 `clearSearch()`：清空关键字、正文结果、`sessionFilter`，焦点留在输入框。
- `Ctrl K` 调用 `focusSearch()`：侧栏折叠时先展开，然后聚焦并全选；被 `inert` 遮住时不执行（沿用 `renderer.js:1253` 的判断）。
- 状态标签是带 `data-status` 的按钮，`aria-pressed` 反映 `sessionFilter.status`；再点一次已选中的标签回到「全部」。
- 工作区标签点击后，用现有 `#sidebar-options` 与 `showMenu()` 弹出 `menuitemradio` 列表（「所有工作区」+ `state.workspaces`，带路径悬停提示），形式与排序菜单一致（`renderer.js:1012-1037`）。标签文字显示所选工作区名。
- 已归档入口与 `#archived-head` 照旧，`showArchived()` 只改 `sessionFilter.status`，筛选行随之显示「已归档」选中。
- 定位按钮：当前会话被筛掉时调用 `clearSearch()` 再 `reveal`（原为 `showSearch(false)`）。

删除 `flowerSelect` 两个实例、悬停子菜单循环与 `filterPanel` 相关代码（`renderer.js:1147-1215`）。`renderSessionFilter()` 改为同步状态标签与工作区标签。快捷键 `aria-keyshortcuts` 列表去掉 `session-search-toggle`。

## 会话行与工作区分组（S6、W1–W6）

`ui/agent.js` 的 `sessionList(root, select, openMenu, openHit, options)` 新增可选参数：

```js
options = {
	create(workspaceId) {},   // 组头「+」与空组「新建会话」
	folded: string[],         // 启动时折叠的工作区 ID
	onFold(ids) {},           // 折叠集合变化（单组切换、全部折叠/展开）
}
```

- S6 会话行：状态点移到行首（`control.append(dot, name, tag, quiet, badge)`），去掉 `.session-row::before`。行首状态位始终占位：`showIndicator(dot, indicator, { waiting: true })` 在待批准、待回答时也显示琥珀点。没有状态时由 CSS `.session-row > .session-indicator[hidden] { display: block; visibility: hidden }` 保留宽度。组头仍按原规则：待处理显示文字，其余显示点。
- 运行中状态：`border: 1.5px solid var(--accent)` 加 `border-right-color: transparent` 并旋转；`prefers-reduced-motion: reduce` 时为静止圆环。
- W1：`workspaceLocation()` 没有同名工作区时返回空串，有同名时沿用现有逐级补父目录规则。导出给单元测试。组头路径改为行内小字，空串时隐藏。
- W2：`managedRow` 对 `workspace` 类型在「⋯」前加 `+` 按钮（`aria-label="在「名称」新建会话"`），可见性与「⋯」相同（悬停或键盘聚焦）。点击调用 `options.create(id)`；渲染层接到 `goToConversation(() => ui.manageSidebar("workspace", id, "create"))`，与右键菜单的「新建会话」相同。
- W3：组上记会话数 `entry.count`，按会话计，不按 DOM 行计，因为正文命中片段也是行。折叠时在组头显示 `.workspace-group-count`，展开时隐藏。
- W4：`collapsed` 用 `options.folded` 初始化，单组切换与 `collapseAll` 后调用 `onFold([...collapsed])`。渲染层写入 `flower.desktop.sidebar.folded`（JSON 数组），写入前过滤掉 `state.workspaces` 里已不存在的 ID。搜索时的 `searchCollapsed` 逻辑不变。
- W5：`.workspace-group-entries` 去掉竖线、外边距和内边距。组头箭头盒宽与行首状态位同为 8px，左内边距与间距相同，组名与会话标题左对齐。
- W6：展开、没有会话、且不在搜索或筛选时，组下显示 `.workspace-group-empty`：文字「暂无会话 · 」加按钮「新建会话」，点击走 `options.create`。

## 首页（H1–H4）

工作区标签：

- 在 `.composer-start` 的 `#composer-add` 之后加 `<button id="workspace" class="button workspace-chip" aria-haspopup="menu">`，内部有图标、`#workspace-label`、箭头。沿用 `id="workspace"`：Windows 脚本以 `#workspace:not(:disabled)` 作就绪信号，就绪时启用的列表（`renderer.js:1464`）保留它。
- 菜单用新的 `#workspace-menu`（`popover="auto" role="menu"`，样式同 `#sidebar-options`），由 `showMenu()` 定位，`menuNavigation` 提供方向键。
- `syncWorkspaceChip()`（在 `update()` 中调用）：
  - 标签只在 `!session || state.draft?.id === session` 时显示；
  - 有草稿时显示草稿的工作区名，悬停为路径；
  - 否则加 `data-empty` 显示「选择工作区」（强调色虚线）。

`openWorkspaceMenu(sendAfter)`：

- `state.workspaces` 为空时直接 `chooseWorkspace()`。
- 否则按「置顶在前、原顺序其次」列出工作区，每项为 `menuitemradio`，带名称、路径和当前项勾选，然后是分隔线和「选择其他文件夹…」。
- `sendAfter` 为真时，顶部加说明「选好工作区后接着发送这条消息」。
- 当前草稿带附件时，顶部加提示「附件不会带到新工作区」。

`switchWorkspace(target, sendAfter)`：

- 目标是当前草稿的工作区时只关菜单。
- 否则置 `carryPrompt = true`，调用 `goToConversation(() => manageSidebar(...create))`；「选择其他文件夹…」时调用 `chooseWorkspace()`。
- 拿到新 ID 后，若 `session !== id`，则 `update(await ui.state())`，与 `renderer.js:2723-2727` 相同。
- `sendAfter` 时随后 `by("send").click()`。
- 取消（对话框返回空）或出错时清掉 `carryPrompt` 与待发送，文字不动。

草稿文字转移（`renderer.js:1522`）：条件由 `old === "" && created` 改为 `(old === "" || carryPrompt) && created`，用后清掉 `carryPrompt`。`carryPrompt` 只在旧会话是草稿或首页时设置，所以新建会话按钮和「+」菜单在已有会话里的行为不变；「+」菜单的「切换工作区…」在草稿里同样设置它，与标签一致。

发送（H2）：`renderer.js:2768` 的 `await ui.chooseWorkspace(); return;` 改为 `return openWorkspaceMenu(true)`。之后再次 `click` 时 `session` 已是新草稿，走原来的首发流程，所以只产生一条会话。

建议卡片（H3）：

- 每个按钮内为图标、`<strong>` 标题、`<span>` 说明，`data-suggestion` 不变，点击处理（`renderer.js:1286`）不改。
- CSS `grid-template-columns: repeat(2, minmax(0, 1fr))`；窄于 560px 的首页编辑区排成一列（用 `.conversation-body` 尺寸查询，见 spec 关于 `@container` 的约定）。

字标（H4-A）：`.home-wordmark` 字体改为 `900 … var(--brand)`，去掉 `transform: scaleX(0.68)` 与负字距，方点尺寸按新字形微调。外观预览沿用同一个类，自动跟随。

## 兼容与迁移

- 旧偏好 `flower.desktop.tools-expanded` 不再读取，留在本机无害。新增 `flower.desktop.sidebar.folded`。
- Windows 验收脚本中引用已删元素的位置需要同步：
  - `#assistant-home`：`verify-windows.mjs:506/534/540`；
  - `#desktop-version` 文案：`verify-windows.mjs:341`；
  - `#sidebar-view`：`verify-ux-tier1-windows.mjs`；
  - `#session-search-toggle`：`verify-ux-tier2-windows.mjs`；
  - `#sidebar-tools`：`verify-local-skills-windows.mjs`、`verify-workbench-automation-windows.mjs`；
  - 点击 `#workspace` 期望弹对话框：`verify-wsl-workspace-windows.mjs:30/38`、`verify-local-skills-windows.mjs:66`、`verify-workbench-automation-windows.mjs:48`，改为在菜单里点「选择其他文件夹…」，或在没有工作区时直接弹出。
- spec 待更新：`workbench-contracts.md` 中搜索入口文案（`:292`）与「工具」折叠偏好（`:497`）。

## 取舍

- 工作区标签切换只带文字、不带附件：附件副本按草稿 ID 落盘（`main.mjs:2444-2448`），搬移需要新增 Main 接口来复制并回收旧副本。这里用菜单提示代替，范围保持在渲染层。
- 原地改草稿工作区（保留草稿 ID）可以连附件一起保留，但右栏文件浏览按同一 ID 不重载（`ui/workspace-panel.js:1016`），还要处理 MCP 预热与读取中止，所以不采用。
