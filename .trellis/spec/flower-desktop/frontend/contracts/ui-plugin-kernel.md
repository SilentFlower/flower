# 渲染层插件内核与登记入口

## Scenario: 内置与外部插件经 ctx 登记界面入口

### 1. Scope / Trigger

- 触发：改动 `ui/kernel/plugins.js`、`ui/management.js` 的登记入口、`ui/plugins/*/plugin.js`、`renderer.js` 里激活插件与发事件的位置，或新增设置栏目、整页、侧栏工具入口。
- 为什么要 code-spec：设置导航、整页与侧栏入口不再写在 `index.html`，而由插件登记生成；内置功能与外部插件走同一套接口，停用、出错隔离与离开确认都靠内核的作用域管理。决定见任务 `design.md` 第 3.5–3.6 节与第 8 节「第 ② 步」。

### 2. Signatures

```js
flowerPlugins.define({ id, name, basic?, order?, apply(ctx) })   // 内置插件在 ui/plugins/<id>/plugin.js 里调用，元数据只写这一份
flowerPlugins.registry(name, (item, plugin) => ({ dispose(), release?() → Promise<boolean> }))  // 内核模块在激活前提供
flowerPlugins.activate(kernel); flowerPlugins.setEnabled(id, enabled) → Promise<boolean>; flowerPlugins.list(); flowerPlugins.emit(event, payload)
ctx.settings.add({ id, title, icon, group: "main"|"system", order, mount(pane) → { element?, dirty?(), dispose?() } })
ctx.settings.addSection({ page: "usage", id, order?, render(el) → 收尾函数? })   // 在内置设置页里加内容
ctx.pages.add({ id, title, mount(pane) → { element?, dirty?(), dispose?() } })
ctx.sidebar.add({ id, title, icon, order, page? | onClick? })
ctx.panel.add({ id, title, icon, order, builtin?: true, mount?(el) → { show(context), hide(), release?() → Promise<boolean>, dispose?() } })
ctx.actions.openPanel(id, context) → Promise<boolean>; ctx.actions.submit(text) → Promise<boolean>; ctx.actions.cancelRun(sessionId, requestId, runId)
ctx.composer.addButton({ id, title, icon, side: "start"|"end", order, onClick?(button) | render?(el) }); ctx.composer.addMenuItem({ id, label, icon, order, onSelect })
ctx.overlay.add({ id, render(el) }); ctx.icons.add(name, svg); ctx.icons.replace(name, svg); ctx.views.replace({ view: "home" | "empty" | "context" | "session-row" | "message-header", render(data) → Element })
ctx.messages.addAction(…)、addBlock(…)；ctx.components.heading/group/row/feedback —— 见 [回复扩展与公共部件](./ui-plugin-messages.md)
ctx.layout.addRegion(…) —— 见 [界面编排](./ui-plugin-layout.md)
ctx.actions.appendPrompt(text) → boolean
ctx.actions.insertPrompt() → { set(text) → boolean, close({ keep = true }), signal }   // 1.18
ctx.on("state"|"session"|"push"|"theme"|"navigate"|"plugins", fn); ctx.storage.get/set/remove; ctx.actions; ctx.components; ctx.theme.register
```

### 3. Contracts

- 激活：`renderer.js` 建好内核动作后、首个状态推送前调用 `activate`，按 `order` 依次 `apply`；`apply` 只支持同步，可返回收尾函数（停用时调用）。用户安装的外部插件经 `external`/`undefine` 登记与撤销，见 [用户插件](./user-plugins.md)。单个插件抛错时回滚它已登记的项、记入 `list()` 的 `error`，其余插件照常。内核启动后再调用 `registry` 报错。
- 作用域：`ctx` 上的登记与监听都记在插件作用域里，停用时先逐项过 `release()`（设置页、整页正在显示时走管理页的离开确认），任一项返回假即不停用；确认后逆序 `dispose`。重新启用即重新 `apply`，监听只有一份；启用时激活失败则保持停用，`setEnabled` 返回 `false`。
- 登记项清理不靠插件配合：`mount` 抛错时内核收回空容器；插件的 `dispose` 抛错时，内核负责的容器、导航按钮照常移除。
- 能力在主进程的内置插件（`computer`、`flower-office`）写 `backend: { state, set, consent?, official? }`（`official` 见 [官方插件](./official-plugins.md)）：启停只看主进程的状态，`renderer.js` 每次收到工作台状态经 `flowerPlugins.sync` 交来（先让它们跟上再发 `state` 事件）；用不了的不列，`consent` 在启用前给用户确认。它们不进下面的本机名单。
- 停用状态存 `localStorage["flower.desktop.plugins.v1"]` 的 `disabled`；`basic` 插件不能停用，也不受该记录影响。基础插件：模型与服务商、外观、插件三个设置页，自动化、技能与扩展、伙伴、群聊四个整页（背后有仍在运行的能力或是默认页）。
- 右栏页签栏由 `panel` 登记生成，页签 ID 为 `panel-<id>`、带 `data-part="panel-tab"`。`builtin: true` 只认 files、git、terminal、browser、tasks、side，内容由右栏模块渲染；subagent、delegate 是任务页签下的伪页签，插件不能占用。停用正在显示的页签后回到文件页签；停用终端页签会结束正在运行的终端。
- 右栏里一切切换（页签按钮、`openPanel`、文件预览、子代理、委派、追问、Agent 打开网页）都走同一个离开确认：先问正在显示的插件页签的 `release()`，再过文件编辑的保存确认；异步确认期间又切换、收起右栏或换会话，这次切换作废。调用方要等结果，切不过去就不做后续动作（如不把排队消息转为追问）。
- 插件页签的 `show(context)`/`hide()` 按实际可见成对调用：收起右栏、进管理页即 `hide`，重新可见再 `show`；上下文只交给打开后的那一次 `show`。
- 生成的 `panel-<id>`、`sidebar-<id>` 与页面里已有元素重名时登记失败（按插件加载失败处理），不抢走原元素。
- 输入框与悬浮层（`ui/kernel/slots.js`）：插件按钮只带图标，起始一侧排在内置按钮之后、末尾一侧排在上下文与模型之前，发送键始终在最后；只作用于主会话输入框。「+」菜单的插件条目在分隔线之后，选中先关菜单再调 `onSelect`，菜单的通用点击处理跳过带 `data-plugin` 的条目。悬浮层铺满窗口不拦点击，内容自己定位。内置的计划、目标、联网、权限按钮不可停用（停用后的模式语义随企业策略再定）。
- 视图替换（`ui/kernel/views.js`）：视图位 `home`（`#home-suggestions`，数据 `{ connected }`）与 `empty`（`#empty`，数据 `{ partner, title }`），以及 `context`（`#context-body`，上下文详情卡的内容，数据由 `renderer.js` 的 `showContextUsage` 交来；底部说明与「压缩」按钮在替换范围外，插件换不掉），数据由拥有它的模块经 `flowerViews.refresh` 交来；逐项视图 `session-row`（会话行按钮的内容，数据 `{ id, title, indicator, pinned, archived, muted, partner, at, active }`）与 `message-header`（助手消息头的署名 `.message-author`，数据 `{ author }`），生成方在数据或 `flowerViews.version` 变化时调 `fill`，登记变化经 `watch` 通知重画。外层元素、事件与标记由内核保留（会话行的点选、选项菜单与读屏名字照旧，消息头的状态与操作按钮不在替换范围），`render` 的返回元素放进 `display: contents` 的外壳。同一视图后登记的生效，注销或渲染抛错时露出下一层；全部注销时露出内置内容（替换期间内置元素仍在原处只是不显示，旧模块照常按 ID 写入）。首页建议本身是内置插件 `home`（随机 4 条、换一批、「不再显示」即停用本插件并可撤销、没有可用模型时显示连接卡片），停用后建议区为空。
- `settings.addSection` 只收 `management.js` 的 `extras` 里列出的页面（目前只有 `usage` 的 `#usage-extra`），先 `render` 再挂载，抛错时页面不留空块。整页替换不提供：内置设置页没有对应的公开数据接口，换掉整页等于让插件重写一遍。
- `appendPrompt` 把文字另起一行接在输入框已有内容之后并记进草稿；超过输入框上限时不加入、提示并返回 `false`。
- `insertPrompt`（`ui/prompt-insert.js`）在光标处反复替换同一段文字，同一时刻只有一个。作废判断只有两处：`syncSend()` 开头比对「会话 + 全文是否还是它写成的样子」，`sendPrompt()` 等受理之前直接停手。比对全文而不监听 `input`：恢复草稿、追加建议、切会话这些程序写入不触发 `input`，漏掉时迟到的文字会盖掉别人的内容或写进别的会话；因此新增写输入框的路径都要照旧调 `syncSend()`。打开着群聊（各群会话标识都是空的）或首条消息等受理时返回一开始就 `aborted` 的句柄。插在末尾时跟着滚到最新一行（程序写入不会让输入框自己滚动），用户往上翻着看时不拉回来。它放在 `ctx.actions`，不走 `ctx.composer` 的登记：登记机制会把返回值换成注销函数。
- 插件自己的图标（`ctx.icons.add`，1.6）放进同一个精灵，id 为 `icon-<插件 id>:<图标名>`：冒号不在内置图标名、`replace` 与皮肤图标允许的字符里，三者不会互相覆盖；所有接收图标名的入口都拼 `#icon-<名字>`，不用逐处支持。
- 插件替换的图标（`ctx.icons.replace`）盖在皮肤图标之上，同名后登记的生效，注销后露出下面一层；登记时即按皮肤图标的规则校验，不合格抛错。
- 起步内容（`ui/kernel/starters.js`，1.9）：伙伴与自动化模板整份替换、后登记的生效，注销露出下面一层或内置的；登记时就按主进程的同一套上限与 `scheduleFields()` 核对，出错写明第几项，权限只收 `read`、`auto`（模板不能替用户预选完全访问）。模板只预填表单，已打开的表单不随登记变化，页面被模板库或表单盖着时也要重画。内置头像只换图、不开放新编号：`img[data-preset]` 经构造样式表按编号换 `content`，已保存的伙伴不用迁移，停用即恢复；地址只收 `flower-plugin:` 与 `blob:`，登记时就拒绝页面 CSP 不放行的远程图片。
- `submit` 与发送键共用 `sendPrompt()`，返回是否已提交或已排队；输入框里有用户没发的文字或附件、没有工作区或模型、工作台未就绪、推理强度保存中、首条消息正在发出时直接返回 `false`，不改输入框也不转去配置。
- 设置导航按 `group`（主栏目在前、系统栏目在分隔线后）与 `order` 排列，按钮带 `data-setting`，ID 为 `settings-<id>`（页面里已有同名元素时不设）；侧栏工具入口 ID 为 `sidebar-<id>`，指向整页的随页面切换标 `aria-current`。
- 内置页面以 `mount` 交回页面里已有的静态元素；停用后入口与登记撤掉、页面隐藏，元素留在原处（旧模块仍按 ID 写入）。导航按钮等由登记生成的元素可能尚未生成或已移除，旧模块要按 ID 现取并容忍为空，不能在载入时缓存。
- `management.show` 与 `openSettings`/`openPage` 指向未登记的页面时返回 `false`；离开确认结束后再核对一次目标，期间被停用就留在原页。访问历史的前进后退先用 `management.has` 判断，指向已停用页面的历史项直接去掉，不切换会话。
- 内置插件只经 `ctx` 使用内核：不引用内核全局（preload 桥 `flower` 与工作台脚本挂到 `window` 上的全部名字，只许 `window.flowerPlugins.define`），也不引用 `renderer.js` 的顶层函数与常量（调用、取成员、当回调传都算）；守卫扫描插件目录下全部脚本。载入顺序在登记入口（`management.js`）之后、`renderer.js` 之前。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 插件 id 不合规、重复定义、缺 `apply` | `define` 抛错 |
| `apply` 抛错 | 回滚该插件的登记项，「插件」页显示「加载失败：原因」，其余插件照常 |
| 登记的页面 id 重复或不合规 | 该次登记抛错，按上一行回滚整个插件 |
| 停用时目标页面有未保存的修改且用户取消 | `setEnabled` 返回 `false`，插件保持启用 |
| 重新启用时 `apply` 仍抛错 | `setEnabled` 返回 `false`，保持停用，「插件」页提示加载失败 |
| 插件的 `mount` 或 `dispose` 抛错 | 收回容器与导航，错误按插件加载失败或释放告警处理 |
| 停用状态写不进本机存储 | 告警，只在本次运行内生效 |
| 单个监听抛错 | 告警，不影响其他监听与内核 |
| 替换不存在的视图位、缺 `render` | 该次登记抛错，按插件加载失败回滚 |
| 视图的 `render` 抛错或没返回元素 | 告警，露出下一层或内置内容 |

### 5. Tests Required

- `testing/ui-plugins.test.mjs`：内置插件守卫与载入顺序；激活顺序、出错回滚、离开确认取消、停用释放与持久化、重新启用不重复监听、下次启动不激活已停用的；监听出错隔离与存储前缀；在真实页面结构上核对设置导航顺序与分组、沿用的 ID、侧栏入口、停用后入口消失而页面留在原处、重新启用回到原位。
- `testing/verify-ui-plugins-windows.mjs`：测试插件经初始化脚本定义，实机验登记、状态事件、出错标红、离开确认、停用内置页面后状态推送不报错、停用跨重启保持与重新启用。
