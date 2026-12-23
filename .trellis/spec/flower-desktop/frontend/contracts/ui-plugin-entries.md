---
applies_to: [apps/desktop/workbench/ui/kernel/entries.js, apps/desktop/workbench/plugin-entries.mjs]
---
# 插件的交互入口：右键菜单、快捷键、系统通知与托盘

## Scenario: 插件在 Flower 的右键菜单、快捷键、系统通知与托盘菜单里加入口

### 1. Scope / Trigger

- 触发：改动以下任一处。
  - 渲染层：`ui/kernel/entries.js`（菜单、托盘、通知）、`ui/shortcuts.js` 的插件快捷键、`ui/kernel/messages.js` 的 `own`/`at`；
  - 菜单入口：`renderer.js` 的回复选区菜单、正文路径菜单、会话行 HTML 菜单（`openSidebarMenu`），`ui/workspace-panel.js` 的文件菜单；
  - 主进程：`plugin-entries.mjs`、`context-menu.mjs` 的 `pluginMenuItems`，`main.mjs` 的 `context-menu`、`show-path-menu`、`show-reply-menu`、托盘、`resetPageState()`。
- 为什么要 code-spec：
  - 菜单要同时经过渲染层与主进程；托盘与通知在主进程，登记却在页面。
  - 页面重新加载或崩溃后，主进程不能留着旧页面的登记。
- 设计见任务 `12-23-desktop-ui-open-2` 的 `design.md` 3.4。

### 2. Signatures

```js
ctx.menus.add({ id, title, target, order?, when?(target) → boolean, onClick(target) }) → 注销函数
// target：message { kind, surface, sessionId|groupId, turnId, role, text }、selection { kind, text, surface?, sessionId?|groupId?, turnId? }、
//         link { kind, url, text }、composer { kind, text }、session { kind, sessionId }、file { kind, sessionId, path, directory }
ctx.shortcuts.add({ id, key: "Mod+Shift+<A-Z>", title, onPress }) → 注销函数
ctx.notify({ title?, body, session?, page? }) → Promise<{ shown, reason?: "focused"|"muted"|"limited"|"unsupported" }>
ctx.tray.add({ id, title, order?, onClick }) → 注销函数
// 内核：flowerEntries.items(targets, token?) → [{ key, label }]；flowerEntries.run(key, token?) → boolean
//       flowerMessages.own(node, resolve(element))、flowerMessages.at(element) → 消息 | undefined
// IPC：plugin-menu-kinds(kinds)、plugin-menu-items(token, items)、plugin-notify(id, options)、plugin-tray(items)；
//       show-path-menu(..., extras)、show-reply-menu(extras)；主进程 → 页面：menu-target、plugin-menu、plugin-tray、plugin-page
```

### 3. Contracts

- 右键菜单保持原生菜单：剪切、粘贴的可用状态（`editFlags`）只在主进程的右键参数里，渲染层自画菜单拿不到。
  - 渲染层自己弹的菜单：回复选区（selection）、正文路径与右栏文件（file）、会话行（session）。调用方按目标取 `items()`，经 `extras` 交给主进程，选中后交回 `plugin:<key>`，再由调用方 `run(key)`。会话行是 HTML 菜单，直接追加。
  - 主进程弹的通用菜单：链接、其余选中文字、输入框、消息。
    - 页面把这几类里有条目的种类报给主进程（`plugin-menu-kinds`），主进程按右键参数预判可能用到的种类，用不到时照旧立即弹出。
    - 用得到时发 `menu-target`。页面按 `elementFromPoint` 定目标、算 `when`，经 `plugin-menu-items` 交回。
    - 主进程最多等 150 毫秒，超时只弹内置条目。新的右键（不论这次要不要等）与页面换了都作废在等的那次：不再弹出（结果为 `null`，与超时的空列表区分），迟到的条目也不收。
  - 目标：
    - 输入框里只有 composer，并且要在 `#composer` 里。
    - 其余依次是链接、选中文字、所在的消息。
    - Markdown 链接的 `href` 是 `#`，真实地址取 `a[data-markdown-url]`，没有时才用 `linkURL`。
  - 消息目标靠消息视图登记节点（`flowerMessages.own`）。
    - 只登记开启扩展的视图：主会话、侧边追问、群聊的用户发言与成员发言。
    - 主会话按点到的元素区分提问与回复。
    - 节点存在 WeakMap 里，移出页面后随之回收。
  - 条目排列：
    - 插件条目排在内置之后，前面有分隔线（前面没有内置条目时不加），标题后标插件名。
    - 每个菜单最多 8 条，按目标先后、目标内按 `order`；超出的截掉并告警。
    - `when` 出错按不显示；目标冻结。
  - 每次取条目都作废上一次的 key；主进程菜单另认 `token`。点了旧菜单或别的编号不执行，同一菜单只执行一次；菜单弹出后条目已注销（停用、开发中热重载）的也不执行。
  - 页面交来的条目在主进程整份校验，格式不对整份丢掉、不影响内置条目。
- 快捷键（`ui/shortcuts.js`）：
  - 只认 Mod+Shift+字母，按 `event.code` 匹配，动作名 `plugin-<字母>`，`tracker` 补发同样适用。
  - 保留 Z、V、I、U、F。保留键或已被占用时，弹提示并告警，这一条不生效。同一按键先登记的生效，撤下后轮到下一个。
  - `dialog[open]` 时不执行；焦点在 iframe 里时按键到不了主文档。
  - 帮助与设置栏目的「插件」分组只列生效的，登记变化时发 `flower-shortcuts` 重画。
- 通知：
  - 页面校验：标题 ≤ 64、正文 1–200 字，`session` 要是现有会话，`page` 只能是本插件登记的设置页或整页（`flowerManagement.owner`）。
  - 主进程再校验一次。插件名取主进程的生效插件记录（`livePlugins()`），不是生效插件的返回 `unsupported`。
  - 判断顺序：免打扰（不计数）→ 每插件每分钟 5 条（前台时改成的提示条也计数）→ 前台（`focused`，页面改成提示条，带「查看」）→ 系统不支持。
  - 系统通知标题为「插件名：标题」。点击先回到工作台，再按 `session` 发 `focus-session`，或按 `page` 发 `plugin-page`（带插件 id）。
  - 点击时（系统通知与提示条的「查看」）复核页面仍归发通知的插件：通知可能在通知中心留很久，停用后别的插件可能登记了同名页面；不归它或已不在时只回到工作台。
- 托盘：
  - 每插件最多 5 条，页面按插件分组（插件按首次登记先后，组内按 `order`），整份交给主进程。
  - 主进程重建菜单：打开 / 各组（组间分隔）/ 退出。点击先 `showWorkbench()` 再发 `plugin-tray`。
  - 只有 Windows 打包版有托盘，其余平台登记照常、不显示。
- 上报：
  - 同一轮里的多次登记合并成一次（微任务），内容没变不重报。
  - `plugin-menu-kinds`、`plugin-menu-items`、`plugin-tray` 列在 `immediateHandlers`：内置插件在 DOMContentLoaded 前就登记，那时本机资料还没开始加载。
- 页面换了时由 `resetPageState()` 清空：页面工具（`pageTools.reset()`）、菜单种类与在等的菜单、托盘条目，新页面按需重报。
  - 调用处是主文档 `did-start-navigation`（主框架、非同文档）、`render-process-gone`、窗口 `closed`。
  - 不放在 `dom-ready`：新页面的延迟脚本在 DOMContentLoaded 前就上报，那时清会把新页面的登记一起清掉。
  - 只在清掉了插件托盘条目时重建托盘菜单：没有插件条目时与改动前一样不碰托盘。Windows 验收脚本会把 `Menu.buildFromTemplate` 换成桩，窗口关闭时无条件重建托盘曾让主进程抛错、应用退不出去。
- 与页面工具一样不是身份边界：同页代码能直接调用 preload 桥、冒用别的插件 id。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| id 不合规或重名、标题空或超 40 字、`target` 不在六种里、`when`/`onClick`/`onPress` 不是函数、`order` 不是数字 | 登记抛错，按插件加载失败回滚 |
| 快捷键 `key` 不是 `Mod+Shift+<A-Z>` | 登记抛错 |
| 快捷键是保留键或已被占用 | 提示条与告警，不生效，插件其余照常 |
| 一个插件第 6 个托盘条目 | 登记抛错 |
| `when` 抛错、`onClick`/`onPress` 抛错或返回被拒绝的 Promise | 不显示 / 只告警 |
| 菜单插件条目超过 8 条 | 截掉后面的，告警 |
| 页面 150 毫秒内没交回条目、交回已过期的 | 只弹内置条目 / 丢掉 |
| 等待中又右键或页面换了 | 那次不弹出 |
| 菜单弹出后条目注销、通知点击时页面已归别的插件 | 不执行 / 只回到工作台 |
| 通知参数不对、会话不存在、页面不是本插件的 | Promise 被拒绝 |
| 页面重新加载、崩溃、窗口关闭 | 菜单种类、在等的菜单、托盘条目、页面工具清空 |
| 停用、升级、卸载插件 | 菜单、快捷键、托盘条目撤下并重报 |

### 5. Tests

- 单测：
  - `ui-plugins.test.mjs` 的「交互入口」：节点反查、目标与 when/order/上限、编号与一次性、Markdown 链接地址、托盘分组与点击、通知校验与提示条、停用后重报。
  - `shortcuts.test.mjs`：插件快捷键。
  - `plugin-entries.test.mjs`：菜单等待、超时与作废，通知顺序与限频，托盘校验，`reset`。
  - `context-menu.test.mjs`：插件条目拼接与丢弃。
- Windows：`verify-plugin-entries-windows.mjs`，在主进程替换 `Menu.buildFromTemplate`/`popup` 与 `Notification` 来截获菜单、托盘与通知。
  - 菜单：各目标的右键条目与点击。
  - 快捷键：按下生效并列入设置页。
  - 通知：前台时是提示条、后台时是系统通知，点击打开会话。
  - 托盘：条目与点击。
  - 重新加载时托盘先回到只有内置项、再由新页面重报；停用后撤下。
