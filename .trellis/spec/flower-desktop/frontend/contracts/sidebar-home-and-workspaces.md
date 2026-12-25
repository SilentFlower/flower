# 侧栏入口、工作区分组与首页标签

## Scenario: 侧栏入口、工作区分组与首页工作区标签

### 1. Scope / Trigger

- 触发：改动 `index.html` 侧栏（`#session-search-region`、`#session-filters`、`.sidebar-view`、`#theme-open`）、首页工作区标签 `#workspace` / `#workspace-menu`、顶栏 `#title-workspace`；`ui/agent.js` 的 `sessionList` 选项、`showGroup`、`workspaceLocation`；`renderer.js` 的 `renderSessionFilter`、`focusSearch`、`clearSearch`、`openFilters`、`syncWorkspaceChip`、`openWorkspaceMenu`、`switchWorkspace`、`carryPrompt` 与发送处理器。
- 工作区标签复用 `manageSidebar("workspace", id, "create")` 与 `chooseWorkspace()`；「选择 WSL 文件夹…」另用 `wslDistros()` 与 `chooseWorkspace({ wsl })`（Main 的 `wsl-distros`、`choose-workspace`）。

### 2. Signatures

```js
// ui/agent.js → window.agentUI
sessionList(root, select, openMenu, openHit, {
	create?: (workspaceId) => void, // 组头「+」与空组「新建会话」
	folded?: string[],              // 启动时折叠的工作区 ID
	onFold?: (ids: string[]) => void, // 单组切换、全部折叠/展开、定位展开后回调；搜索中的折叠不回调
})
workspaceLocation(entry, entries) // → "" | "…\\项目甲"：只有同名工作区才返回最短可区分的上级目录
// 渲染层偏好
localStorage["flower.desktop.sidebar.folded"] = JSON.stringify(string[]) // 写入前过滤已不存在的工作区
localStorage["flower.desktop.sidebar.view"] = "session" | "workspace"   // 沿用
// renderer.js
openWorkspaceMenu(sendAfter: boolean) // 没有工作区且没有 WSL 发行版时直接 chooseWorkspace()
switchWorkspace(workspaceId?: string, sendAfter: boolean, wsl?: string) // 无 ID 时打开文件夹对话框，wsl 为起始发行版
// preload → Main
chooseWorkspace(options?: { wsl?: string }) → 草稿 ID | undefined // wsl 须在 wslDistros() 中，对话框起点为 wslHome(wsl)
wslDistros() → string[]                                           // 不是 Windows、没装 WSL 时为空
```

### 3. Contracts

- 侧栏顺序：
  - 折叠与后退、前进；
  - `#new-session`；
  - 搜索（平时与其他行同形）与筛选行；
  - `#sidebar-automation`、`#sidebar-extensions`；
  - 「伙伴」分组 `#sidebar-partner-group`（见「伙伴：目录、伙伴对话、模型与笔记」）；
  - 列表标题（`#view-sessions` / `#view-workspaces` 文字页签，`aria-pressed`，选中项 600 字重加 `::after` 强调色短线，`.sidebar-view` 无底色；排序、定位、全部折叠）；
  - 列表、`#archived-entry`；
  - `#theme-open`（头像、「设置」、只写版本号的 `#desktop-version`；齿轮只在窄侧栏显示）。企业要求登录且已登录时它隐藏，由员工行带版本号、菜单里有「设置」（见 [企业安装包](./enterprise-package.md)）。

  没有 `#sidebar-view`、`#session-search-toggle`、`#sidebar-tools`、`#assistant-home`、`#session-filter` 弹层。
- 搜索与筛选：
  - `.session-search` 的 `data-active` 与筛选行同显隐。没有 `data-active` 时：透明边框与底色、占位「搜索」为墨色、右侧 `#session-search-key`（`flowerShortcuts.keys("search")`，如「Ctrl K」）、`#session-filter-open` 隐藏；有 `data-active` 时为输入框样式，快捷键提示隐藏。聚焦时占位换成「搜索标题或内容…」，失焦恢复。点这一行除按钮外的任何位置都聚焦输入框；
  - 聚焦输入框、或点 `#session-filter-open`，置 `filtersOpen`；
  - 筛选行在 `filtersOpen` 或有关键字、状态或工作区筛选时显示，有条件时显示 `#session-search-clear`；
  - 状态标签 `[data-status]` 再点一次回到「全部」；
  - 工作区标签复用 `#sidebar-options` 与 `showMenu` 弹 `menuitemradio`；
  - `Esc`（非组字）有条件时 `clearSearch()`，否则只收起；
  - `Ctrl K` 调 `focusSearch()`，侧栏折叠时先展开。
- 收起筛选行只影响没有条件的情况，触发有三种：
  - `pointerdown` 落在 `.sidebar` 以外；
  - 侧栏内搜索区以外的 `click`（落点已确定后再收起）；
  - 搜索区 `focusout` 到区外，且不是由指针按下引起（`pointerHeld`）。

  已有的关键字和筛选只由 `Esc` 或清除按钮清空。
- 会话行：
  - `.session-indicator` 是行首第一个子元素；
  - `showIndicator(dot, label, true)` 让待批准、待回答也显示琥珀点，并保留行尾文字；
  - 空闲时 `[hidden]` 由样式改为 `visibility: hidden` 占位。
- 组头：
  - 组头不加这个参数，待处理状态仍只显示文字；
  - 折叠时显示 `.workspace-group-count`（按会话计数，不按 DOM 行），读屏名称同步追加「，N 个会话」；
  - 展开、没有会话、且不在搜索时显示 `.workspace-group-empty`。
- 首页工作区标签：
  - `#workspace` 只在 `!session || state.draft` 时显示；
  - 没有草稿时带 `data-empty`，文字为「选择工作区」；
  - 菜单置顶在前，路径从开头省略（`direction: rtl` 加 `bdi`），与标签左对齐；
  - 当前草稿带附件时提示「附件不会带到新工作区」。
  - 「选择其他文件夹…」之后，装了 WSL 时再列 WSL 项：只有一个发行版为「选择 WSL 文件夹…」，多个时每个一项「选择 WSL 文件夹（<名称>）…」。对话框从该发行版默认用户的主目录打开（`printenv HOME`，查不到时为发行版根目录）：Windows 文件夹对话框的左栏只展开起始位置所在的分支，从本地目录打开时几乎找不到 WSL。
  - 发行版在状态首次就绪时读一次（Main 初始化完成前读不到），之后每次打开菜单在后台重读，有变化且菜单还开着时重绘。
  - 没有工作区时：装了 WSL 也先弹菜单（只有「选择其他文件夹…」与 WSL 项，没有分隔线）；没装 WSL 时直接打开对话框。
- 文字转移：
  - `switchWorkspace` 只在首页或未发送草稿时置 `carryPrompt`；
  - `update()` 在切到新建草稿时，`(old === "" || carryPrompt) && created` 才把输入框文字搬过去，用后清除；
  - 「+」菜单的「切换工作区…」走同一函数。
- 发送：
  - 没有选中会话时调用 `openWorkspaceMenu(true)`；
  - 选定后先用 `ui.state()` 补同步，再 `by("send").click()` 走原首发流程，所以只产生一条会话；
  - 取消对话框或 Esc 关闭菜单时不发送，文字不动。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 折叠偏好不是 JSON 数组或含非字符串 | 读取为空数组或过滤掉非字符串；本机存储不可写时只保留当前窗口 |
| 状态未就绪时触发 `onFold` | 原样保存，不按未列出的工作区过滤 |
| 对话框取消，或 `ui.state().selected` 不是新草稿 | 不发送，`carryPrompt` 在 `finally` 中清除 |
| 选的是当前草稿的工作区 | 不新建草稿；`sendAfter` 时直接发送 |
| `chooseWorkspace({ wsl })` 的发行版不在 `wslDistros()` 中 | 「找不到这个 WSL 发行版，请确认它已安装。」 |

### 5. Scenarios and Examples

- Normal：首页写好文字，标签选「合同」，文字仍在、侧栏不新增会话；发送后会话归入「合同」。
- Base：首次启动没有任何工作区、没装 WSL，按发送直接打开文件夹对话框；选定后这条消息直接发出。装了 WSL 时先弹菜单，选「选择 WSL 文件夹…」，对话框从 `\\wsl.localhost\ubuntu\root` 打开。
- Incorrect use：渲染层加载时就调用 `wslDistros()`。Main 还在初始化，调用失败，第一次打开菜单没有 WSL 项。
- Correct handling：状态首次就绪时读，打开菜单时后台重读并在有变化时重绘。
- Incorrect use：筛选行在 `pointerdown` 时就收起。列表随之上移，Windows 在抬起时才判定点击和右键菜单，结果落到另一行（`verify-sidebar-sessions-windows.mjs` 右键会话不出菜单）。
- Correct handling：侧栏内的指针操作先保留筛选行，点到侧栏以外或键盘离开时再收起。
- Incorrect use：组头悬停状态用 `:focus-within` 隐藏。鼠标点折叠后焦点留在组头，会话数一直被「+」「⋯」遮住。
- Correct handling：用 `:is(:hover, :has(:focus-visible))`。

### 6. Tests Required

- `testing/session-list.test.mjs`：`workspaceLocation` 唯一名返回空串；同名逐级补父目录（`…\\项目甲\\阶段`）；POSIX 为 `…/a`。
- Windows `verify-sidebar-home-windows.mjs`：
  - 入口顺序与已删元素；
  - 搜索平时为透明行、占位「搜索」、快捷键提示「Ctrl K」、筛选按钮隐藏；聚焦后占位与筛选按钮切换，离开后恢复；
  - 视图页签：`.sidebar-view` 透明底，选中项字重 600、`::after` 为 `--accent`，未选项无 `::after`；
  - 顶栏工作区名，`#title` 只有会话名；
  - 搜索筛选、`Esc`、点会话区不清空；
  - 行首状态位、待批准色与标题对齐；
  - 分组路径、对齐、空组与「+」新建、折叠计数与读屏名称、重启保持；
  - 窄侧栏；
  - 工作区标签切换带文字；
  - 无工作区发送；
  - 建议卡片与字标；
- Windows 脚本点 `#workspace` 选文件夹时用 `testing/workspace-chip.mjs` 的 `chooseFolder(page)`：弹出菜单时接着点「选择其他文件夹…」。装了 WSL 的机器上，没有工作区也会弹菜单。
- Windows `verify-wsl-accel-windows.mjs` 阶段 6：新资料目录弹出菜单、两项文字、WSL 项的对话框起点与选回后进入草稿。
  - 深浅截图。
