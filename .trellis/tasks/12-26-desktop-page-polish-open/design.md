# 技术方案设计：自动化、伙伴、群聊与设置页开放定制（插件接口 1.9）

路径相对 `apps/desktop/`，W = `workbench/`。

## 1. 现有约束与真实锚点

- 皮肤与插件样式只能按 `W/ui/kernel/markers.js` 的 `data-region`、`data-part` 选元素（`plugin-kit/lint.mjs` 的 `cssProblems` 检查，公开属性另有 `data-role`、`data-id`、`data-status`、`aria-current` 等）。`#automation-settings`、`#partner-settings`、`#group-settings`、`#group-chat` 里几乎没有标记。
- 页面都经 `W/ui/management.js` 的 `addPage()` 登记（设置栏目与整页同一处），面包屑经同文件 `crumbs(nav, items)`，没有上级时内容清空。
- 伙伴模板是 `W/ui/partner-settings.js` 的 `templates` 常量，`showForm(undefined, source)` 预填；自动化模板是 `W/ui/workbench-automation.js` 的 `templateGroups`，`templateNodes()` 供模板库与空计划页共用，`showPlan(template)` 预填。两者都只是预填，保存仍走主进程校验（`partners.mjs` 的 `partnerFields`、`automation.mjs`）。
- 主进程只认模板编号 `review/test/docs/research`（`partners.mjs:15`），存进伙伴的 `template` 字段；页面没有别处读它。
- 内置头像只存编号 `a01`–`a12`（`partners.mjs` 的 `avatarPresets`、`presetAvatar`），图片全部由 `partner-settings.js` 的 `presetImage()` 生成，别处都经 `window.flowerPartnerAvatar`。
- 登记表：`flowerPlugins.registry(name, { method })`，`ctx.<name>.<method>(item)` 返回注销函数，插件停用时逆序释放（`W/ui/kernel/plugins.js`）。
- 接口冻结：`testing/plugin-api.test.mjs` 要求新增接口升次版本并另存快照；同一主版本旧快照一项不少。
- 页面 CSP：`style-src 'self' flower-plugin:`、`img-src 'self' blob: flower-plugin:`，不能写内联样式，可以用构造样式表（`adoptedStyleSheets`）。

## 2. 方案对比

| 维度 | A：标记 + 换内容（采用） | B：整页可替换（`views.replace` 加 `automation`、`partners`、`group` 视图） |
| --- | --- | --- |
| 企业版怎么改样子 | 皮肤样式表按标记写 | 自己重画整页 |
| 交互与数据 | Flower 自带的，随开源版升级 | 要开放伙伴、计划、群聊的读写接口，企业版自己维护 |
| 改动 | 标记、三个登记方法、五处交互 | 大量新接口与权限边界 |

放弃 B：要改的是外观与内容，不需要重写功能；开放数据接口还会带出新的权限问题。

头像不开放新编号：主进程按固定编号校验，插件停用后新编号会没有图。只换图、编号不变，就没有存储与迁移问题。

推送渠道顺序不做成策略：只是显示顺序，直接改默认顺序。

## 3. 契约与改动

### 3.1 公开标记（新增，旧的不动）

| 标记 | 打在哪 |
| --- | --- |
| 区域 `group`、`group-composer` | `#group-chat`（群聊主区）、群聊输入框 |
| 部件 `page-body`（带 `data-id`＝页面 id） | `addPage()` 的 pane：设置各栏目与整页，含插件自己的页面 |
| `page-crumbs`、`page-header` | pane 里现成的 `.management-crumbs`、`.management-heading`（`addPage()` 统一打）；面包屑没有上级时为空，皮肤用 `:empty` 区分首层与子页 |
| `settings-form` | 伙伴、计划、群设置、推送渠道、MCP（表单与导入）、拒绝规则、偏好的表单，全局指令的内容块 |
| `list-mark` | 列表行与空状态的图标底块（`.package-mark`、`.management-empty-mark`） |
| `template-card`（带 `data-id`＝第几张，从 1 起） | 伙伴模板与自动化模板的卡片 |
| `template-note` | 伙伴模板卡上「只读／可写文件」小字 |
| `empty-state` | `.management-empty` |
| `settings-panel`（已有） | 自动化的计划、执行记录列表，推送渠道、权限规则、偏好列表（`.management-surface`） |
| `partner-row`（带 `aria-current`）、`partner-name` | 侧栏的伙伴行与群行、行里的名字 |
| `partner-avatar`、`partner-stack` | 所有伙伴头像、群的叠放头像 |
| `partner-identity`、`avatar-option` | 伙伴表单的头像区、可选头像 |
| `home-partner` | 伙伴新对话的标识 |
| `group-message`（`data-role`、`data-status`）、`group-avatar`、`group-name` | 群聊里用户与成员的发言、成员头像、成员名字 |
| `group-plan`、`group-member-option`、`group-intro` | 分工计划卡、群设置的成员卡、空群说明 |

- 群聊输入框是单独的区域 `group-composer`，里面的部件沿用 `composer-input`、`composer-button`（`data-id="mention"`、`"divide"`）、`send-button`。不复用区域 `composer`：「清朗」「暖纸」给它写了阴影，套过来会改变它们的群聊外观。
- 群聊发言**不复用** `message`：现有皮肤对 `message` 写了隐藏署名、挪动头像等规则（内置「清朗」「暖纸」隐藏 `message-author`），套到群里会看不出是谁说的。
- 打了标记的元素，内核样式不用 ID 选择器压皮肤（现有规范）；`#partner-library .directory-row .partner-avatar`、`#mcp-list .management-empty` 等改成类选择器。

### 3.2 换内容（新文件 `W/ui/kernel/starters.js`）

```js
ctx.partners.templates([{ name, description, intro?, persona, writeMode: "read" | "auto", avatar: "a01"…"a12" }])  // 1–24 个
ctx.partners.avatars({ a01: url, … })            // 只换给了的编号
ctx.automation.templates([{ title, items: [{ title, icon, description, prompt, writeMode: "read" | "auto", frequency, time?, weekday?, every?, cron? }] }])  // 1–8 组，每组 1–24 个
// 内核读取：window.flowerStarters.partners(内置) / .automation(内置) → 最上面一层或内置
```

- 模板整份替换，后登记的生效，注销露出下面一层；不合并。头像按编号各自层叠：同一编号后登记的生效，没换的编号不受影响。
- 模板的 `avatar` 写编号，登记时转成页面与主进程用的 `{ preset }`。
- 登记时校验并复制成冻结的普通对象：长度上限与主进程一致（名字 20、简介 80、人设 4000；计划名 120、任务 16000），`frequency` 只认 `daily/weekly/interval/cron` 并要有对应字段。不合规抛错，写明第几项与原因，按插件加载失败回滚。`writeMode` 不收 `full`：模板不能替用户预选完全访问。
- 执行时间直接用主进程那份 `automation-schedule.mjs` 的 `scheduleFields()`（纯计算、无依赖，页面以模块载入），模板里填不进表单的间隔、不会执行的 Cron 在登记时就报错。
- 插件模板不带 `template` 编号，伙伴照常保存；表单标题改用选中的模板对象，不再按编号回查。
- 换头像：登记后生成一张构造样式表，规则 `img[data-preset="a01"] { content: url("…") }`，`presetImage()` 给图片写 `data-preset`。页面上已显示的、移出页面的头像都跟着变，注销移除样式表即恢复，不用逐个重画。地址经 `new URL(值, document.baseURI)` 规范化，只收 `flower-plugin:` 与 `blob:`。
- 登记变化时，正开着的模板库与空计划页重画；已打开的表单不动（不覆盖用户在填的内容）。

### 3.3 交互改进

1. 新建伙伴保存成功后，状态行旁出现「开始对话」，点了离开页面并打开与它的新对话；编辑已有伙伴不出现。
2. 群设置里伙伴总数不足两位时，成员区给「新建伙伴」按钮（经已有的离开确认进入新建伙伴页）。
3. 成员卡勾选后显示发言顺序 1、2、3…，取消后重排；读屏文字随之更新。
4. 群里成员头像是按钮，点了在光标处插入「@名字 」并聚焦输入框，前面不是空白时先补一个空格（主进程只认空白或开头之后的 @；与「@」按钮共用同一段逻辑），名字按成员 id 取现在的；成员已退群或输入框停用时按钮停用。消息编排的 `avatar` 零件仍是同一个元素。@ 列表的成员带头像。
5. 群里没有记录且读取完成时显示成员头像与三句用法，有第一条发言后收起。

### 3.4 其他

- 推送渠道顺序改为钉钉、飞书、企业微信，新建时默认选钉钉；粘贴地址自动识别类型不变，已有渠道不变。
- `.memory-*`、`.permission-*` 的 720 像素上限去掉，与标题同宽。
- 接口升到 1.9：`plugin-manifest.mjs`、`ui/kernel/plugins.js`、快照、手册、`flower-plugin.mjs list`。

## 4. 并发、超时与失败回滚

- 登记同步完成；校验失败不留任何登记。启动时扩展晚于首屏加载：头像靠样式表即时生效，模板页重画。
- 头像图片加载失败时该头像为空白；图片随包提供，手册写明。不做回退（`content` 换图没有失败事件，补回退要逐张预加载）。
- 「开始对话」与「新建伙伴」都走现有的 `management.leave()`、`openChat()`、`create()`，失败提示沿用。
- 持久化：无新状态、无迁移。

## 5. 验证

- 现有断言同步：`plugin-store.test.mjs`、`package-enterprise.test.mjs` 的当前版本与未来版本拒绝用例。
- 单测：`starters` 的层叠、注销恢复、各类不合规输入、冻结副本；标记清单与静态页面、动态元素一致；接口快照与手册。
- 真实主进程 + 页面：换模板后预填与保存；五处交互；推送渠道默认项。
- 截图：默认、清朗、暖纸、紧凑与企业皮肤，浅色深色与窄窗，改动前后对照。
- 企业仓库：`npm test`、`npm run check`；Windows 实机预览包。
- 写后 `ftl red-team --mode diff` 一轮。

## 6. 写前红队（rt-my4ovxg4-85a746，REVISE）

P1 × 3、P2 × 3 全部采纳：头像字段登记时转成 `{ preset }`；执行时间复用 `scheduleFields()`；点名前补空格、按成员 id 取名字；群聊输入框改用独立区域；头像按编号层叠；同步版本断言。
