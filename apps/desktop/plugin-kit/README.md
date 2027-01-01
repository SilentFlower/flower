# Flower 插件作者手册

插件接口 **1.18**（1.0 起稳定，见「1.0 稳定接口」；1.1 新增了企业版登录用的接口，1.2 新增了受信扩展的托管模型服务，1.3 新增了托管服务的图标、说明、目录模型与默认档，企业版的助手名字、头像与默认皮肤，以及模型与推理强度选择器的标记，1.4 新增了上下文详情卡的替换、在用量页加内容与设置页面板的标记，企业版的显示币种与可用搜索服务，1.5 新增了托管模型服务的请求改写，1.6 新增了插件自己的图标，1.7 新增了「操作电脑」的裁决类别，1.8 新增了企业版默认开启内置功能的策略，1.9 新增了伙伴模板、自动化模板与内置头像的替换，以及自动化、伙伴、群聊与设置各页的标记，1.10 新增了企业版 Windows 安装界面的策略，1.11 新增了官方插件「Office 文档」与它的企业下载地址，1.12 新增了企业版用积分显示花费的策略，1.13 新增了「调整应用自己」的裁决类别，1.14 新增了受信扩展读应用版本，1.15 新增了企业版改名后更正快捷方式的策略，1.16 新增了插话那一行的标记，1.17 新增了企业版改资料目录名的策略）。这份手册是插件接口的唯一说明：清单字段、`ctx` 上的接口、可用的变量与标记、生命周期和限制。写插件时以这里和 `node flower-plugin.mjs list …` 的输出为准，不以 Flower 源码里的内部写法为准。

## 能做什么

| 想做的事 | 用什么 |
| --- | --- |
| 换一套配色、字号、圆角、布局 | 清单里的 `themes`（皮肤），或代码里 `ctx.theme.register` |
| 改 Flower 自带界面的样子 | 皮肤样式表或插件样式表，只按 `data-region`、`data-part` 标记选元素 |
| 用自己的图标 | `ctx.icons.add` |
| 换图标 | 皮肤的 `icons`，或 `ctx.icons.replace` |
| 加设置页、整页、侧栏入口、右栏页签 | `ctx.settings.add`、`ctx.pages.add`、`ctx.sidebar.add`、`ctx.panel.add` |
| 在窗口四边加自己的区域（应用栏、公告条、状态栏） | `ctx.layout.addRegion` |
| 重排整体骨架（侧栏放右边、右栏放左边、顶上加一排导航、隐藏侧栏改用自己的导航），重排标题栏里的内容 | `ctx.layout.arrange`、`ctx.layout.titlebar` |
| 在输入框加按钮、在「+」菜单加条目 | `ctx.composer.addButton`、`ctx.composer.addMenuItem` |
| 重新安排主会话输入框（按钮挪位、去掉不用的按钮、换版式） | `ctx.composer.layout` |
| 在回复的操作条里加按钮（如朗读、导出、转发） | `ctx.messages.addAction` |
| 把回复里某种语言的代码块画成图表、卡片、表单 | `ctx.messages.addBlock` |
| 重新安排主会话的提问气泡与回复卡片（卡片式回复、操作按钮放到底部、去掉不用的部分） | `ctx.messages.layout` |
| 用自己的实现换掉输入区、发送键或回复正文（富文本编辑器、文字发送键、自己的正文渲染），其余照旧 | `ctx.composer.replace`、`ctx.messages.replace` |
| 让回复按钮、代码块、消息编排与正文替换也作用于侧边追问、群聊（群聊成员的发言有自己的一套零件） | 登记时写 `surfaces`，群聊成员发言用 `ctx.messages.layout` 的 `member` |
| 插件自己的页面和 Flower 设置页长得一样 | `ctx.components` 的 `heading`、`group`、`row`、`feedback` |
| 浮在界面上的挂件 | `ctx.overlay.add` |
| 在右键菜单、快捷键、系统通知与托盘菜单里加入口 | `ctx.menus.add`、`ctx.shortcuts.add`、`ctx.notify`、`ctx.tray.add` |
| 换掉首页建议、新对话标识、会话行、消息署名 | `ctx.views.replace` |
| 换掉「新建伙伴」与自动化模板库里的模板，把内置的伙伴头像换成自己的图 | `ctx.partners.templates`、`ctx.automation.templates`、`ctx.partners.avatars` |
| 发消息、打开会话或页面、往输入框里加字 | `ctx.actions` |
| 给 AI 加技能、子代理、MCP 服务（远程或插件自带的程序） | 清单 `contributes` 的 `skills`、`agents`、`mcpServers`，见「给 AI 加能力」 |
| 给 AI 加工具 | 在页面里执行的用 `ctx.tools.register`；不开界面也要能用的写成插件程序（`mcpServers` 本机命令，配合 `flower-tools.mjs`），见「给 AI 加工具」 |
| 给「添加服务商」加一键预填项 | 清单 `contributes.models` |
| 让用户填配置（地址、令牌、开关） | 清单 `contributes.settings`，「插件」页自动给出填写区；代码里用 `ctx.config` |
| 请求远程接口、显示远程图片 | 清单 `network` 声明地址，代码里用 `ctx.fetch` |
| 给对话加工具、追加系统提示、保存密钥（仅随安装包提供的扩展） | 主进程入口的 `api.tools.register`、`api.prompts.add`、`api.secrets`，页面经 `ctx.invoke` 调用，见「受信扩展」 |

做不到的：从零重写整个输入框或整条消息（可以编排零件，并替换输入区、发送键与回复正文）；挪动标题栏（它固定在最上面、占满宽度，Windows 的系统按钮在右上角），或让右栏与主区不在同一行；改登录、权限审批和会话运行这些核心部分；页面直接加载远程脚本，或不经 `ctx.fetch` 直接请求远程地址、引用远程图片；用内联 `<style>` 或 `style="…"` 属性。

扩展点之外直接改页面元素（按 Flower 的类名或 ID 取元素、改结构）属于**后门**：能用，但 Flower 升级后可能失效，要自己维护。`check` 会把这类写法列为提醒。

## 插件包与清单

插件是一个文件夹，根目录放 `flower-plugin.json`；发给别人时用 `pack` 打成 `.flower-plugin`（zip）。

```json
{
	"id": "hello",
	"name": "你好插件",
	"version": "1.0.0",
	"description": "一句话说明",
	"publisher": "发布者",
	"flower": "1.0",
	"renderer": "ui.mjs",
	"styles": ["ui.css"],
	"themes": [{ "id": "hello-dusk", "name": "暮色", "tokens": { "light": {}, "dark": {} }, "css": "dusk.css", "icons": {} }]
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 小写字母、数字与连字符，最长 40；不能与内置插件或随安装包提供的扩展重名。也是你自己的类名、变量名前缀 |
| `name` | 显示名，最长 40 |
| `version` | 三段数字 `x.y.z`。同一 `id` 装更高版本即升级 |
| `flower` | 需要的插件接口版本 `主.次`：主版本须与 Flower 相同、次版本不高于 Flower |
| `main` | 仅随安装包提供的扩展可用。主进程入口（`.mjs`），导出 `activate(api)`，见「受信扩展」 |
| `microphone` | 仅随安装包提供的扩展可用，且要有 `main`。写 `true` 后页面可以用 `getUserMedia({ audio })` 取麦克风，见「受信扩展」（1.18 起） |
| `renderer` | 可选。入口模块（`.mjs` 或 `.js`），导出 `activate(ctx)` |
| `styles` | 可选。插件启用期间始终加载的样式表 |
| `themes` | 可选。不需要代码的皮肤：`tokens.light`/`tokens.dark` 只认公开变量，`css` 是皮肤样式表，`icons` 是「图标名: SVG 文本」 |
| `network` | 可选。`ctx.fetch` 可以访问的地址，最多 20 个：`https://主机`、`https://*.主机`（只匹配子域）可带端口，或本机的 `http://127.0.0.1:端口`、`http://localhost:端口` |
| `contributes` | 可选。给 AI 加的能力与配置项，见「给 AI 加能力」 |

至少要有 `main`、`renderer`、`styles`、`themes`、`contributes` 中的一样。清单里出现其他字段会被拒绝。

限额：最多 2000 个文件，合计 50 MB，单文件 20 MB。文件名不能有 `# % < > : " \ | ? *`、不能以点或空格结尾，不能有链接。点开头的文件和 `node_modules` 不打进包。

## 给 AI 加能力

清单的 `contributes` 让插件不写代码也能给 Flower 加能力，示例见 [examples/team-kit](./examples/team-kit/)。插件启用时生效、停用即撤下、卸载不留痕；不会写进用户自己的技能、子代理与 MCP 列表，从下一轮对话起生效。

```json
"contributes": {
	"skills": "skills",
	"agents": "agents",
	"mcpServers": {
		"orders": { "command": "server/orders.mjs", "env": { "ORDERS_TOKEN": "${setting:token}" } },
		"docs": { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${setting:token}" } }
	},
	"models": [{ "name": "示例服务商", "api": "openai-completions", "baseUrl": "https://api.example.com/v1", "models": ["model-a"] }],
	"settings": [{ "key": "token", "label": "访问令牌", "type": "secret", "description": "在管理后台生成" }]
}
```

| 字段 | 说明 |
| --- | --- |
| `skills` | 包内目录，格式同 `.claude/skills`：每个技能一个子目录，里面的 `SKILL.md` 开头用 YAML 头写 `name` 与 `description`。在技能列表里标「插件」、只读（可「复制到个人」后修改），对话里用「/」调用 |
| `agents` | 包内目录，格式同 `.claude/agents`：每个 `.md` 一个子代理，YAML 头写 `name`（小写英文、数字和连字符）、`description`，可选 `tools`、`disallowedTools`。同名时项目与个人的优先 |
| `mcpServers` | 「服务名: 配置」，最多 10 个，服务名用字母、数字、下划线与连字符（不能叫 `page`、`process`）。远程服务写 `url`（https）与可选 `headers`；本机程序写 `command`（`node` 或包里的 `.mjs`/`.js`/`.cjs` 脚本）、可选 `args` 与 `env`。程序用 Flower 自带的运行时以 Node 方式启动（用户不必装 Node），只拿到最小的系统环境变量与 `FLOWER_PLUGIN_ID`、`FLOWER_PLUGIN_DATA`（插件的数据目录，卸载时删除），工作目录也是这个数据目录：要运行包里的脚本就把它写在 `command`（`args` 是传给脚本的参数），包内其他文件用 `new URL("./x", import.meta.url)` 取。包里不带 `node_modules`，脚本要零依赖或先打包成单文件 |
| `models` | 「添加服务商」里的一键预填项，最多 10 个：`name`、`api`（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`）、`baseUrl`、`models`（1～50 个模型名）。用户选中后只需填 Key；添加后归用户所有，停用或卸载插件不影响 |
| `settings` | 配置项，最多 20 个：`key`（小写字母开头，字母、数字与下划线）、`label`、`type`（`text`、`secret`、`toggle`、`select`）、可选 `description`，`select` 要有 `options`。插件启用时「插件」页该插件旁有「配置」；`secret` 用系统加密保存，界面上只显示是否已填 |

`headers` 与 `env` 的值里可以写 `${setting:键}`，换成该配置项的当前值（开关为 `true`/`false`，没填为空）；不认其他 `${…}`，读不到 Flower 的环境变量。改了配置项，旧连接关掉，下次用到时按新值连接（本机程序随之重启）。

插件的 MCP 工具与 MCP 页添加的服务一样走审批：审批卡写「插件 · 名称 · 服务名」，「始终允许」按插件记住、不与同名的 MCP 服务串用；只读会话不提供，只读角色与计划模式只拿只读工具（MCP 工具的 `annotations.readOnlyHint`）。MCP 页「插件提供」列出这些服务的连接状态，不能在那里编辑。

## 给 AI 加工具

两种写法，审批与上面的 MCP 工具相同；插件升级或重新加载期间已批准的调用会被要求重试，不执行新代码。

**页面工具**：入口模块里 `ctx.tools.register({ name, description, inputSchema, readOnly, timeout, run })`，在页面里执行，能直接用 `ctx` 的其他接口（如 `ctx.config`、`ctx.fetch`）。模型看到的名字是 `plugin__<id>__<name>`（合计不超过 64 个字符，`name` 用小写字母、数字与下划线）；审批卡写「插件 · 名称 · 页面」。`run(input, { signal, session })` 返回文字、可转成 JSON 的值或 `{ content: [{ type: "text", text }], isError }`，抛错按工具错误交回模型；`timeout` 是秒数（1～600，缺省 60），超时、对话里取消、插件停用时 `signal` 中止。页面工具要界面开着才能用。

**插件程序**：写在 `mcpServers` 里的本机命令。用 plugin-kit 的 [flower-tools.mjs](./flower-tools.mjs)（零依赖，复制进插件包）几行就是一个合格的 MCP 程序：

```js
import { serve } from "./flower-tools.mjs";
serve({ name: "orders", tools: [{ name: "find_order", description: "按订单号查询", inputSchema: { … }, readOnly: true, run: async (input, { signal }) => "…" }] });
```

程序意外退出或启动失败后 Flower 按 1、5、15 秒自动重启；10 分钟内退出 3 次即停止，「插件」页标红说明并给「重新启动」（改配置或重新启用插件也会重新计数）。停用、卸载、退出 Flower 时程序被关闭（退出时最多等 3 秒）。程序的网络不受清单 `network` 限制，请在插件说明里写清它会访问哪里。

## 入口与 ctx

```js
import { helper } from "./lib/helper.mjs"; // 包内相对路径照常 import

export function activate(ctx) {
	ctx.settings.add({ … });
	return () => { /* 可选：停用时收尾 */ };
}
```

- `activate` 必须**同步**完成：返回 Promise 会按加载失败处理。需要异步准备的，先同步登记，再在回调里更新内容。
- 经 `ctx` 登记的一切（页面、按钮、监听、皮肤、样式表）在停用、升级、卸载时自动撤下；直接改过的页面元素要靠返回的收尾函数自己还原。
- 加载超过 5 秒或抛错只影响你的插件，「插件」页会显示原因。
- 包内的图片、字体等资源用 `new URL("./icon.svg", import.meta.url)` 取地址。

### 1.0 稳定接口

插件接口从 1.0 起冻结：下表的 `ctx` 接口与事件、「样式与皮肤」里的公开变量与标记、可替换视图，以及清单的顶层字段、皮肤字段与 `contributes` 的字段都记在 `plugin-kit/api-1.0.json`（之后每个次版本另有一份，如 `api-1.1.json`），图标记在 `plugin-kit/api-icons.json`，Flower 每次改动都逐项比对，不会悄悄改名或删掉（更深一层的清单字段按「插件包与清单」各节的说明，不在逐项比对里）。版本规则：

- **新增**（`ctx` 的接口与方法、`ctx.actions`、`ctx.components` 的键、事件、公开变量、标记、视图、上面这几层清单字段）升次版本，如 1.1，另记一份 `api-1.1.json`。用到新增部分的插件在清单里写 `"flower": "1.1"`，装到旧 Flower 上会提示先更新 Flower；写 1.0 的插件照常能用。
- **改名或删除**：先在次版本里加上新名、旧名照常能用，用旧名时在控制台告警；到下一个主版本（2.0）才删掉旧名。主版本变了，按旧主版本写的插件要作者更新后才能加载（「插件」页会说明）。
- **图标**可以随版本增加、不升版本（记进 `api-icons.json`），已有的不删。
- 后门（见本节末尾）不在稳定接口里，随时可能变。
- **1.1 新增**：`ctx.identity()`、`identity` 事件与 `login` 视图（企业版登录，见「受信扩展」）。只在企业版里有意义；开源版里 `ctx.identity()` 总是 `undefined`。
- **1.2 新增**：受信扩展的 `api.models.provide`（托管模型服务），企业要求登录时事件与快照带 `user`（见「受信扩展」）。页面接口与 1.1 相同；用到托管模型服务的扩展写 `"flower": "1.2"`，打进 1.1 的开源载荷时打包直接失败，不会装上去才报错。
- **1.3 新增**：`api.models.provide` 的 `icon`、`description` 与模型的 `catalog`、`effort`（见「托管模型服务」）；企业策略的 `models.allowCustom`、`product.shortName`、`product.avatar` 与 `appearance.skin`（见「企业安装包」）；模型与推理强度选择器的标记（区域 `model-picker`，部件 `effort-label`、`effort-track`、`effort-rail`、`effort-fill`、`effort-stops`、`effort-knob`）、侧栏顶部一排 `sidebar-top`、侧栏底部 `sidebar-footer` 与企业版员工行 `sidebar-user`（`sidebar-user-mark` 员工标记、`sidebar-user-name` 姓名）、可选的 `[aria-current]` 与 `[data-sidebar]`（见「样式与皮肤」）；视图的 `render` 可返回 `null`，`home` 视图数据带 `allowCustom`。用到这几项的扩展写 `"flower": "1.3"`——旧版 Flower 会忽略这些字段，扩展照常运行而图标、说明与模型能力悄悄降级，写了 1.3 打进旧载荷时打包直接失败。
- **1.4 新增**：`context` 视图（输入框里上下文圆环的详情卡）、`ctx.settings.addSection`（在用量页加内容）；标记：区域 `context` 与部件 `context-amount`、`context-bar`、`context-items`、`context-foot`（详情卡），部件 `settings-panel`（设置页里成块的面板与卡片）、`settings-choice`（单选卡片）、`settings-tabs`（列表上方的筛选）；企业策略的 `usage` 与 `web`（见「企业安装包」）。用到的插件写 `"flower": "1.4"`。
- **1.5 新增**：`api.models.provide` 的 `request`（发送前改写发往本服务的请求）与模型的 `webSearch`（声明不支持自带搜索），见「托管模型服务」。用到的扩展写 `"flower": "1.5"`——旧版 Flower 会忽略这两项，写了 1.5 打进旧载荷时打包直接失败。
- **1.6 新增**：`ctx.icons.add`（插件自己的图标，见「入口与 ctx」）；公开变量 `--layout-home-width`（首页输入框与建议的最大宽度）；部件标记 `sidebar-search`（侧栏的搜索框）。用到的插件写 `"flower": "1.6"`。
- **1.7 新增**：内置功能多了「操作电脑」（id `computer`，默认关闭），企业策略可用 `builtins.disabled` 停用；`tool.call` 与 `approval.decided` 多一类 `computer`，只带 `app`（小写程序名，Mac 上是应用名）、`operation`（动作）与 `sensitive`（每次都要用户确认的动作），不带窗口标题、控件名与输入的文字。
- **1.8 新增**：企业策略的 `builtins.enabled`（见「企业安装包」）。页面接口与 1.7 相同。
- **1.9 新增**：`ctx.partners.templates`、`ctx.partners.avatars`、`ctx.automation.templates`（见下表）；标记：区域 `group`（群聊页）与 `group-composer`（群聊的输入框；里面的部件 `composer-input`、`composer-button`、`send-button` 与主会话同名，`composer` 区域仍只指主会话的输入框），各页共用的部件 `page-body`（设置页与整页的内容，`data-id` 是页的 id）、`page-header`、`page-crumbs`、`settings-form`（整张表单）、`list-mark`（行首图标）、`empty-state`、`template-card`（模板卡，`data-id` 是它在页面上的序号，从 1 开始、自动化的模板跨组连续编号，换了顺序会跟着变）、`template-note`（只读｜可写文件），伙伴的部件 `partner-row`、`partner-name`、`partner-avatar`、`partner-stack`（群的叠放头像）、`partner-identity`（设置里的头像区）、`avatar-option`、`home-partner`（伙伴新对话的头部），群聊的部件 `group-message`（`data-role` 为 `user` 或 `assistant`；成员发言另带 `data-status`：`running`、`spoke`、`stopped`、`failed` 等）、`group-avatar`、`group-name`、`group-plan`、`group-intro`（空群的说明）、`group-member-option`。用到的插件写 `"flower": "1.9"`。
- **1.10 新增**：企业策略的 `installer`（见「企业安装包」）。页面接口与 1.9 相同。
- **1.11 新增**：官方插件「Office 文档」（id `flower-office`，默认关闭，启用时才下载文件），企业策略可用 `builtins` 停用或默认启用；企业策略的 `components` 与 `update.betaManifestUrl`（见「企业安装包」）。页面接口与 1.10 相同。
- **1.12 新增**：企业策略的 `usage.points`（见「企业安装包」）。页面接口与 1.11 相同。
- **1.13 新增**：`tool.call` 与 `approval.decided` 多一类 `app`（在对话里改应用自己的设置、插件或定时任务），只带 `action`（一句话说明），不带任务原文与设置内容；`browser` 类在网页里运行脚本时另带 `script`（`{ code, files: [{ name, size }] }`）。页面接口与 1.12 相同。
- **1.14 新增**：受信扩展的 `api.appVersion`（见「受信扩展」）。页面接口与 1.13 相同。
- **1.15 新增**：企业策略的 `product.formerNames`（见「企业安装包」）。页面接口与 1.14 相同。
- **1.16 新增**：部件标记 `message-steer`（回复里的一条插话，占一整行、气泡在里面靠右）。给回复加框的皮肤按它把框断开，让插话像提问一样单独成行。`data-status` 写明上下有没有内容，用 `~=` 匹配：`above`、`below` 是紧接着另一条插话，`last` 是回复到此为止（如刚插话就取消），这些地方不用再画框。用到的插件写 `"flower": "1.16"`。
- **1.17 新增**：企业策略的 `product.formerUserDataNames`（见「企业安装包」）。页面接口与 1.16 相同。
- **1.18 新增**：`ctx.actions.insertPrompt()`（往输入框插入会变的文字），受信扩展清单的 `microphone`、`api.sessions` 与事件 `attention.needed`（见「受信扩展」）；公开变量 `--layout-home-top`（首页内容离顶部的距离，标题区比内置的高时调小，免得整体偏低）。部件标记 `message-progress`（过程中说的一条进展）：运行中按先后与步骤交替平铺，整轮完成后连同步骤收进 `step-list`；`message-body` 与 `ctx.messages.replace` 拿到的是最后的答复，没有进展的回复与以前一样。

| 接口 | 说明 |
| --- | --- |
| `ctx.id` | 插件 id |
| `ctx.settings.add({ id, title, icon, group, order, mount })` | 设置页。`group` 为 `"main"` 或 `"system"`；`mount(pane)` 往 `pane` 里放内容，返回 `{ dirty?, dispose? }`：`dirty()` 返回真表示有未保存的修改，离开、停用、升级前会先问用户 |
| `ctx.settings.addSection({ page, id, order?, render(el) })` | 在内置设置页里加一块内容，排在合计下面（1.4 起）。目前 `page` 只能是 `"usage"`（用量页，例如显示账户余额），别的页面登记即报错。`render` 须同步，往 `el` 里放内容，可返回收尾函数；抛错按插件加载失败处理。这段时间没有用量时随合计一起隐藏 |
| `ctx.pages.add({ id, title, mount })` | 整页，`mount` 同上；配合 `ctx.sidebar.add({ page })` 或 `ctx.actions.openPage(id)` 打开 |
| `ctx.sidebar.add({ id, title, icon, order, page?, onClick? })` | 侧栏入口，指向整页或自己处理点击 |
| `ctx.panel.add({ id, title, icon, order, mount })` | 右栏页签。`mount(el)` 返回 `{ show(context), hide(), release?(), dispose? }`：可见时调 `show`、看不见时调 `hide`；`release()` 返回 `false` 可拦住切走 |
| `ctx.composer.addButton({ id, title, icon, side, order, onClick })` | 主会话输入框里的图标按钮，`side` 为 `"start"`（默认）或 `"end"`；也可用 `render(el)` 自己画 |
| `ctx.composer.addMenuItem({ id, label, icon, order, onSelect })` | 「+」菜单条目，排在分隔线之后 |
| `ctx.composer.layout({ render(parts) })` | 编排主会话输入框：`render` 拿到 Flower 的零件，放进自己的元素后返回它（零件只移动、不要复制或重建）。`parts`：`input`（输入区）、`attachments`（附件）、`chips`（技能与点名标签）、`toolbar`（整条按钮栏）、`start`、`end`（左右两组按钮，含插件按钮）、`add`、`workspace`、`permission`、`plan`、`goal`、`web`、`context`（上下文用量与详情）、`model`、`send`。放进一组就带着组里的全部按钮。**没放的按钮隐藏但照常工作**（如没放发送键，回车仍发送；没放输入区就没法打字）；**附件与技能标签没放时仍显示在输入框顶部**，避免带着看不见的内容发出去。按钮挪出按钮栏后不再随宽度自动收起文字。`render` 须同步，抛错时按加载失败处理；后登记的编排生效，停用后露出前一个或内置版式。群聊输入框不受影响 |
| `ctx.layout.arrange({ areas, columns, rows, regions? })` | 用网格模板重排**标题栏以下**的界面（标题栏固定在最上面、占满宽度，Flower 自动加在模板前面）。`areas` 每行一串区域名、空格分隔（`.` 为空格子），同 CSS 的 `grid-template-areas`：`sidebar`（侧栏）、`main`（主区）、`panel`（右栏）与 `regions` 里你自己的区域名（小写字母、数字与连字符，以字母开头）；每个区域要是一块矩形，**`main` 与 `panel` 必须有、且在同一行**（右栏在 `main` 左边就停靠在左边，拖宽、窄窗抽屉与放大都按这一侧），`sidebar` 可以不放（隐藏；进设置页时暂时回到 Flower 的布局，好用设置导航和返回）。`columns`、`rows` 是列宽与行高。`columns` **每一列写一个轨道、列数与 `areas` 每行的格数相同（不要用 `repeat()`）**；**`main` 与 `panel` 各独占一列，这两列的轨道分别正好写 `var(--track-main)`、`var(--track-panel)`，别的列不能用这两个变量**（右栏收起时为 0、开着时按用户拖的宽度、窄窗时为 0 改成抽屉、扩窗时冻结主区，都由 Flower 按状态改；写错列时右栏一收起主区就会被压没，所以登记时就报错）。侧栏列宽建议用 `var(--track-sidebar)`（折叠时变窄）。主区与右栏以外的列也算进窄窗判定：这些列占掉后主区留不出 310、右栏留不出 320 时，右栏改成抽屉。`regions` 为 `{ 区域名: render(el) }`，`render` 往空容器里放内容，须同步，可返回 `{ dispose }`，容器带 `data-region="plugin"` 与 `data-area`。四边区域照常在外圈。右栏放大时盖住标题栏以下的整块，侧栏与你的区域暂不可操作；停靠按钮不显示，用户的停靠偏好不变。后登记的生效，停用后露出前一个或 Flower 的布局。侧栏换边皮肤（`--layout-sidebar-side`）在你的骨架下不起作用 |
| `ctx.layout.titlebar({ render(parts) })` | 编排标题栏里的内容：`parts` 为 `title`（标题组：伙伴、群、工作区与会话名）、`update`（更新提示）、`actions`（导出与分享），放进自己的元素后返回它（零件只移动），可以加自己的按钮、页签。标题栏整块可拖动窗口，你放进去的按钮、链接、输入框会自动排除在拖动之外；右上角留给系统按钮，内容宽度不会伸过去。没放的零件隐藏但照常工作；须同步，抛错时按加载失败处理；后登记的生效 |
| `ctx.composer.replace({ part, mount(el, api) })` | 用自己的实现替换主会话输入框的一个零件，`part` 为 `"send"`（发送键）或 `"input"`（输入区）。Flower 保留零件的外层（发送键按钮、输入区）、ID、事件与在编排里的位置，`mount` 往外层里的空容器放内容，返回 `{ update?(state), focus?(), dispose?() }`，状态变化时调 `update`（同一轮里的多处变化合并成一次）。**发送键**：`state` 为 `{ state, label, disabled }`，`state` 是 `"send"`、`"queue"`（排队）或 `"stop"`；点击、回车与禁用仍由按钮自己处理，内容里不能再放按钮或链接。**输入区**：Flower 的输入框隐藏但仍是文字来源（发送、草稿、召回、补全都读它）。`api.sync(text, caret)` 把编辑器的文字与光标写回（每次输入都调，只移光标也调）；`api.key(event)` 把编辑器的 keydown 交给 Flower，返回 `true` 时 Flower 已处理（回车发送、↑↓/Esc 召回、补全列表的方向键与确认），请 `event.preventDefault()`，组字中的按键不处理；`api.text()` 取当前文字。Flower 自己改了文字（召回、选中补全项、发送后清空）时调 `update({ text, caret, placeholder, disabled, maxLength })`，以它为准；`maxLength` 是输入框的长度上限，请让编辑器按它限制（超长的长粘贴才会自动变成附件）。组字与失焦由 Flower 自动处理；Flower 要聚焦输入框时调你的 `focus()`，没给时聚焦容器里第一个可聚焦元素。**切换会话时重新挂载**：旧的 `api` 作废（`text`、`sync`、`key` 都返回 `false`），拿到新会话的文字；有定时器的在 `dispose` 里清掉。粘贴与拖放照常变成附件。`mount` 须同步，抛错时按加载失败处理；`update` 抛错时这一层作废、露出前一个或内置实现。后登记的生效，停用后恢复内置零件。被替换的零件外层带 `data-part-replaced`，样式可按它调整（如发送键放文字时按内容变宽） |
| `ctx.overlay.add({ id, render(el) })` | 铺满窗口、不拦点击的悬浮层，内容自己定位 |
| `ctx.layout.addRegion({ id, edge, size, order, render(el) })` | 在窗口一条边上加区域，Flower 的界面整体让出位置：`edge` 为 `left`（占满窗口高度）、`right`（从标题栏下方开始，右上角留给系统按钮）、`top`（标题栏下方，横跨主区与右栏）、`bottom`（窗口底部）；`size` 是厚度，整数像素，左右最多 160、上下最多 120；同一边多块按 `order` 并排、厚度相加。`render(el)` 往空容器里放内容，须同步完成（要等数据的先放占位，拿到后再填），可返回 `{ dispose }`。要收起就调用登记返回的注销函数 |
| `surfaces`（`ctx.messages` 各登记的可选字段） | 作用的地方：`"main"`（主会话）、`"side"`（侧边追问）、`"group"`（群聊）组成的数组，**不写时只在主会话**。交给插件的 `reply`、`turn` 与正文状态都带 `surface`；侧边追问的 `sessionId` 是它所属的主会话；群聊的没有 `sessionId`，改带 `groupId`，成员发言另带 `member: { id, name }`（发言的伙伴）。群聊发言的 `status` 为 `running`（在说）、`spoke`（说完）、`failed`、`stopped`、`interrupted`；没话说的发言 `text` 为空。只声明了某几处的登记变化时，别处的回复不重画 |
| `ctx.messages.addAction({ id, title, icon, order, when?, onClick, surfaces? })` | 助手回复操作条里的图标按钮，排在内置按钮之前（群聊排在复制按钮之前）。`when(reply)` 返回真才显示，不给时回复结束后显示；回复状态或登记变化时重新判断，抛错按不显示。点击调 `onClick(reply, button)`。主会话的 `reply` 为 `{ surface, sessionId, turnId, text, status }`：`text` 是回复原文，`status` 为 `running`、`succeeded`、`failed`、`cancelled`、`interrupted` 等；侧边追问与群聊见 `surfaces` |
| `ctx.messages.addBlock({ lang, render(code, el, { done }), surfaces? })` | 回复里语言为 `lang`（围栏后的第一个词，不分大小写）的代码块交给插件画：`code` 是代码原文，`el` 是空容器，`done` 表示整条回复已完成。输出中原文变了会换新容器再画；原文不变时回复完成后再画一次（`done` 为真）。`render` 须同步，抛错时显示普通代码块；同一语言后登记的生效；停用后变回普通代码块。`el` 随时可能被换掉，不要在别处留着引用 |
| `ctx.messages.layout({ prompt?(parts, turn), reply?(parts, turn), member?(parts, turn), surfaces? })` | 编排提问气泡、回复卡片与群聊成员发言的内容（`surfaces` 不写时只在主会话；侧边追问与主会话同一套零件）。**群聊**：用户发言用 `prompt`，`parts` 只有 `tags`（分工标记）与 `text`（整个气泡）；成员发言用 `member`（要在 `surfaces` 里写 `"group"`），`parts`：`header`（整个发言头）、`avatar`（头像）、`name`（名字）、`handoff`（第几步交接）、`status`、`actions`（复制与插件按钮）、`steps`、`body`（正文）、`files`（改过的文件）、`failure`；`turn` 为 `{ surface, groupId, turnId, info() }`，成员发言的 `info()` 返回 `{ text, status, member }`、用户发言的返回 `{ text }`。主会话与侧边追问：Flower 保留轮次与提问、回复两个容器（`[data-part="message"]`），函数拿到容器里的零件，放进自己的元素后返回它（零件只移动、不要复制或重建）。回复的 `parts`：`header`（整个消息头）、`author`（署名）、`status`（状态）、`usage`（本轮用量）、`actions`（操作按钮组，含插件按钮）、`steps`（步骤、子代理与伙伴卡片；有插话时，之后的跟着插话排在 `content` 里）、`content`（正文，含插话与之后的各段、进展）、`plan`（计划卡）、`failure`（失败说明与压缩入口）、`details`（联网搜索与用到的记忆）、`deliverables`（交付文件）、`changes`（本轮改动）；提问的 `parts`：`tags`（计划与点名标签）、`text`（提问原文）、`files`（附件）、`copy`（复制按钮）、`select`（分享时的勾选框）。放进一组就带着组里的全部内容（如放了 `header`，署名、状态、用量与按钮都在里面，也可单独挪出）。`turn` 为 `{ sessionId, turnId, info() }`，`info()` 返回 `{ text, status, input }` 的最新值（刚发出的一轮首次调用时提问与回复可能都还是空的，版式不要依赖内容，要用内容时在点击等时机再取）。每轮首次显示与登记变化时调用，**不随流式输出调用**：之后的内容、状态与显隐都由 Flower 原地更新，要按状态变样式用 `[data-part="turn"][data-status="…"]`。**没放的零件隐藏但照常更新**（没放 `actions` 就点不到取消、重试）。须同步；后登记的生效，某轮抛错时这一轮用前一个编排或内置版式；停用后放回内置版式。编排过的回复不再套用皮肤的「操作在回复末尾」排布 |
| `ctx.messages.replace({ part: "body", mount(el, api), surfaces? })` | 用自己的实现替换回复的正文（`surfaces` 不写时只在主会话；群聊替换的是成员发言的正文）。每段正文挂载一次：首段，以及每条插话之后的一段。`mount` 往正文里的空容器放内容，返回 `{ update?(state), dispose?() }`；`update` 在原文或状态变化时调用（**流式输出中逐帧调用，内容不变时不调**），`state` 为 `{ surface, text, done, status, segment, sessionId, turnId }`（群聊没有 `sessionId`，改带 `groupId` 与 `member`）：`text` 是这一段的原文，`done` 表示整条回复已完成，`segment` 为 0 起的段号。`api.openLink(url)` 经 Flower 打开链接（窗口本身不跳转）。替换后 Flower 不再渲染这段 Markdown：其他插件的代码块（`addBlock`）与正文里的工作区路径链接都要你自己处理；选中文字工具条、分享勾选、复制原文与消息编排照常。`mount` 须同步；某段挂载或更新抛错时只这一段露出前一个或内置正文；停用后按最新原文画回内置正文 |
| `ctx.views.replace({ view, render(data) })` | 替换视图：`home`（首页建议，`{ connected, allowCustom }`，`allowCustom` 为假表示企业策略只允许公司提供的模型服务、不要引导员工添加服务商，1.3 起）、`empty`（新对话标识，`{ partner, title }`）、`session-row`（会话行内容，`{ id, title, pinned, archived, active, … }`）、`message-header`（消息署名，`{ author }`）、`context`（输入框里上下文圆环的详情卡，1.4 起：`{ tokens, limit, percent, level, state, tone, hint, compactPercent, fallback, items }`。`tokens` 还没有估算时为 `null`；`level` 为 `normal`、`warn`、`danger`；`state` 与 `hint` 是内置卡片用的一句状态和说明；`compactPercent` 是自动压缩的触发位置，关闭自动压缩时为 `null`；`items` 是带入的全局指令、`FLOWER.md` 与记忆，每项 `{ id, name, detail }`。底部的说明与「压缩」按钮始终由 Flower 提供）、`login`（企业版登录界面，`{ product }`；**只收企业策略指定的登录扩展**，别的插件登记即报错，1.1 起）。`render` 返回一个元素；只想替换一部分数据时（如伙伴的新对话照旧）返回 `null`，露出下一层（1.3 起，之前返回非元素按出错处理）；后登记的生效，出错时露出下一层 |
| `ctx.menus.add({ id, title, target, order?, when?, onClick })` | 右键菜单条目，`onClick(target)` 拿到右键的对象（冻结的普通对象）。`target` 为：`message`（一条提问或回复，主会话、侧边追问与群聊：`{ kind, surface, sessionId 或 groupId, turnId, role: "user" 或 "assistant", text }`）、`selection`（选中的文字 `{ kind, text }`，在回复里选的另带 `surface`、`sessionId` 或 `groupId`、`turnId`）、`link`（链接 `{ kind, url, text }`，回复里的链接给真实地址）、`composer`（主会话输入框 `{ kind, text }`）、`session`（侧栏的会话行 `{ kind, sessionId }`）、`file`（右栏文件、回复里的路径与交付文件 `{ kind, sessionId, path, directory }`）。条目排在 Flower 的条目之后、前面有分隔线，**标题后自动标插件名**（「标题 · 插件名」），标题最多 40 字；`when(target)` 返回假时不显示，出错按不显示；按 `order` 排，**每个菜单的插件条目最多 8 条**，多出的截掉并在控制台告警。链接、选中文字、消息与输入框的菜单由 Flower 先问页面再弹出，最多多等 0.15 秒；没登记这几类条目时不等 |
| `ctx.shortcuts.add({ id, key, title, onPress })` | 快捷键。**`key` 只能是 `"Mod+Shift+<A-Z>"`**（Mod 在 macOS 为 Cmd、其余为 Ctrl，按键盘上的位置认，不受键盘布局影响）：单个修饰键会和文字编辑与 Flower 自带的快捷键冲突，Ctrl+Alt 在 Windows 上等于 AltGr、会吃掉一些键盘输入的字符。Z、V、I、U、F 保留（重做、无格式粘贴、开发者工具、输入法用的组合），已被别的插件占用的也不生效：这两种情况弹提示并在控制台告警，插件其余照常；同一按键先登记的生效，它停用后轮到下一个。对话框打开或焦点在终端、代码编辑器里时不触发。生效的快捷键列在帮助与「快捷键」设置页的「插件」分组（标题后标插件名），标题最多 40 字 |
| `ctx.notify({ title?, body, session?, page? })` | 发系统通知，返回 `Promise<{ shown, reason? }>`。标题最多 64 字、正文最多 200 字，**系统通知的标题写成「插件名：标题」**。窗口在前台时不发系统通知，改成页面提示条（`reason: "focused"`）；`session` 开了免打扰时不发（`"muted"`）；**每个插件每分钟最多 5 条**（`"limited"`，提示条也算）；系统不支持通知时为 `"unsupported"`。点击回到工作台：给了 `session` 打开这个会话，给了 `page` 打开这个页面（只能是本插件用 `ctx.pages.add`、`ctx.settings.add` 登记的）。会话不存在、页面不是自己的或参数不对时 Promise 被拒绝 |
| `ctx.tray.add({ id, title, order?, onClick })` | 系统托盘菜单的条目（Windows 版有托盘，其余平台照常登记、不显示）：排在「打开」与「退出」之间，按插件分组、组间有分隔线，标题后标插件名；**每个插件最多 5 条**，标题最多 40 字。点击时先回到工作台再调 `onClick`。停用插件或页面重新加载时撤下 |
| `ctx.theme.register({ id, name, tokens, css?, icons? })` | 登记皮肤，在外观页「皮肤」里选用 |
| `ctx.partners.templates(list)` | 换掉「新建伙伴」里的模板（1.9 起），「空白伙伴」始终保留。每项 `{ name, description, intro?, persona, writeMode, avatar }`：名字（最多 20 字）、卡片说明（80 字）、简介（80 字）、人设（4000 字）、`"read"`（只读）或 `"auto"`（自动编辑）、内置头像编号 `"a01"`～`"a12"`。1～24 项，**整份替换**内置模板；多个插件登记时后登记的生效，注销露出前一份。模板只预填表单，用户改过再保存；某一项不合格时登记直接报错并写明是第几项 |
| `ctx.partners.avatars({ a01: url, … })` | 把内置的伙伴头像换成自己的图（1.9 起），只写要换的编号。地址用包里的图片 `new URL("./a01.svg", import.meta.url).href` 或 `blob:` 地址，方形、小图里也认得出。只换图不改编号：**用户已经建好的伙伴会跟着变**，自己上传的头像不变，停用插件即恢复 |
| `ctx.automation.templates(groups)` | 换掉自动化的模板库（1.9 起），还没有计划时的首屏也用它。每组 `{ title, items }`，每项 `{ title, icon, description, prompt, writeMode, frequency, … }`：`description` 写清楚什么时候执行，`frequency` 为 `"daily"`（带 `time: "09:00"`）、`"weekly"`（带 `time` 与 `weekday`，0 是周日）、`"interval"`（带 `every`，分钟数，可选值同界面上的间隔）或 `"cron"`（带 5 段的 `cron`）。最多 8 组、每组 24 项；替换与报错的规则同 `ctx.partners.templates` |
| `ctx.icons.add(name, svg)` | 加一个自己的图标（1.6 起）。之后凡是填图标名的地方（设置页、整页、侧栏入口、按钮、菜单、`ctx.components.icon`）都写 `"<插件 id>:<图标名>"`，如 `"hello:user"`；要先加再用。`name` 用小写字母、数字与连字符；`svg` 是 SVG 文本，要求同皮肤图标（见「样式与皮肤」）。与内置图标统一的画法：`viewBox="0 0 24 24"`，只写线条、不写颜色。图标放在包里时，在入口模块顶层读：`const user = await fetch(new URL("./user.svg", import.meta.url)).then((file) => file.text())` |
| `ctx.icons.replace(name, svg)` | 替换一个内置图标，用到它的地方都会变（`list icons` 查名字；SVG 要求见「样式与皮肤」） |
| `ctx.styles.add(href)` | 动态加一张样式表（一般用清单里的 `styles` 即可） |
| `ctx.on(event, fn)` | 订阅事件：`theme`（换肤或深浅变化）、`navigate`（打开的设置页或整页 id）、`session`（切换到的会话 id）、`plugins`（插件列表变化）、`identity`（企业版登录、换人或退出登录，拿到与 `ctx.identity()` 相同的值，1.1 起） |
| `ctx.identity()` | 企业版登录后的当前用户 `{ user: { id, name, avatar? } }`（冻结的副本，不含令牌）；没有登录要求或未登录时为 `undefined`。1.1 起 |
| `ctx.storage.get(name)`、`set(name, value)`、`remove(name)` | 本插件的本机存储，值存成 JSON；没存过时 `get` 返回 `null`；卸载时清除 |
| `ctx.tools.register({ name, description, inputSchema, readOnly, timeout, run })` | 给 AI 加一个在页面里执行的工具，见「给 AI 加工具」 |
| `ctx.fetch(url, { method, headers, body })` | 由 Flower 代发请求，返回标准 `Response`：只放行清单 `network` 声明的地址（跳转后的每一跳也要在范围内，最多 5 跳），跟随 Flower 的代理设置，不带 Cookie 与登录凭据；请求体与响应体各不超过 20 MB，30 秒超时。远程图片取回后用 `URL.createObjectURL(await response.blob())` 显示，不用时 `URL.revokeObjectURL` |
| `ctx.config.values()`、`set(key, value)` | 读写清单 `settings` 里的配置项（异步）：`values()` 返回「键: 值」，`secret` 只给是否已填（`true`/`false`），原文只交给插件的 MCP 程序与请求头；`set` 按类型校验，空文字表示清除 |
| `ctx.actions.openSession(id)`、`newSession()`、`openSettings(id)`、`openPage(id)`、`openPanel(id, context)` | 打开会话、新会话、设置页、整页、右栏页签 |
| `ctx.actions.cancelRun(sessionId, turnId, runId?)` | 停下一轮回复，与点「停止」相同：`turnId` 是回复按钮、消息编排与右键菜单拿到的那一轮，`runId` 可省（排队中的直接取消，运行中的停下当前这次）；之后这个会话的排队暂停 |
| `ctx.actions.appendPrompt(text)` | 把文字接在输入框内容之后，超长时返回 `false` |
| `ctx.actions.insertPrompt()` | 在光标处开始插入一段**会变的文字**（如边说边出的识别结果，1.18 起），返回 `{ set(text), close({ keep }), signal }`。`set` 把这一段整个换成新文字，返回是否写入；`close()` 结束并留下文字，`close({ keep: false })` 撤掉这一段。用户改了输入框、切换会话、消息已发送、超过长度上限或又开始了一次新的插入时**立即作废**：`signal`（`AbortSignal`）触发，之后 `set` 返回 `false`，已写入的文字留着。占着麦克风等资源时要监听 `signal` 马上释放，不要等下一次 `set`。打开着群聊、或首条消息还在等受理时不能插入，返回的 `signal.aborted` 一开始就是 `true`，先看它再打开麦克风 |
| `ctx.actions.submit(text)` | 像用户一样发送，返回 `Promise<boolean>`（要 `await`）；输入框里有没发的内容、没有工作区或模型时为 `false` |
| `ctx.components.element(tag, className, text)`、`button(text, onClick, variant)`、`icon(name)`、`toggle(label, checked)` | 与 Flower 一致的元素、按钮、图标与开关 |
| `ctx.components.heading(title, description, ...actions)`、`group(title, ...actions)`、`row(name, hint, ...controls)`、`feedback()` | 与 Flower 设置页一致的标题区、设置分组（返回 `{ node, rows }`，设置行放进 `rows`，`actions` 在小标题右侧）、设置行（`name`、`hint` 传文字或元素，要随时改的提示传自己的元素）与状态行（返回 `{ node, show(text, tone) }`，`tone` 为 `"error"` 时显示为错误，没内容时不占位） |
| `ctx.components.confirm(title, detail, apply, danger)`、`choose(title, detail, { apply, alternate })`、`toast(text, { tone, action })` | 确认框、三选框与提示条 |

`ctx.state()`、`ctx.host` 与 `ctx.on("state" | "push")` 交出的是 Flower 内部数据，字段随版本变化，属于后门；`ctx.plugins` 是「插件」设置页自用的管理接口，同样不在稳定接口里。

## 样式与皮肤

- **选元素**：改 Flower 的界面只用 `[data-region="…"]`、`[data-part="…"]`，可配合 `[data-id]`、`[data-role]`、`[data-status]`（轮次的回复状态，取值同回复按钮的 `status`）、`[data-part-replaced]`（被插件替换的零件，值为零件名）、`[aria-current="true"]`（当前项：当前会话行、当前模型，1.3 起）、`[data-region="app"][data-sidebar="collapsed"]`（侧栏折叠，取值 `expanded` 或 `collapsed`，1.3 起）与元素名；深浅用 `:root[data-scheme="dark"]`。`list markers` 查可用标记。
- **你自己的元素**：类名、ID 与自定义变量以 `<id>-` 开头（如 `.hello-card`、`--hello-gap`），不会与 Flower 冲突。
- **变量**：颜色、字号、圆角、间距、布局用公开变量 `var(--canvas)` 等，`list tokens` 查清单与说明。用户在外观里改的强调色总在最上层。
- **皮肤**：`tokens` 分 `light`、`dark` 两套；浅色代码区要连同 `--code-scheme: light` 一起写。皮肤样式表排在所有样式表最后。同一时间只生效一款皮肤；插件的 `styles` 不管选哪款皮肤都在。内置皮肤在外观页叫「默认」，企业策略指定了默认皮肤时叫「经典」（id 都是 `flower`）。
- **图标**：SVG 根元素要带 `xmlns="http://www.w3.org/2000/svg"` 与 `viewBox`，只用 `path`、`circle`、`g` 等图形元素，不能有 `style` 属性、事件属性与外部链接，否则不替换。`effort-petal` 是推理强度滑杆里飘动的装饰，填充图形（`fill="currentColor"`）而不是描边。
- **限制**：不能用 `<style>` 元素和 `style="…"` 属性；代码里改样式用 `element.style.xxx = …` 或切换自己的类名。包里所有 `.css`（含 `@import` 引入的）都按上面的规则检查。

## 生命周期

| 时机 | 发生什么 |
| --- | --- |
| 安装 | 用户确认后立即启用，调用 `activate` |
| 停用 | 撤下全部登记、调用收尾函数，技能、子代理与 MCP 服务一并撤下（已填的配置项保留）；入口模块不会再执行，直到重新启用 |
| 升级 | 撤下旧版本，加载新版本；新版本出错时自动恢复旧版本。选中的皮肤保持 |
| 卸载 | 撤下全部登记与技能、子代理、MCP 服务，删除插件文件、`ctx.storage` 里的数据与配置项 |
| 启动时卡死或崩溃 | 下次启动跳过所有外部插件（安全启动），用户可在「插件」页恢复 |

## 安全与信任

插件的界面代码与 Flower 界面在同一环境运行，能做用户在界面上能做的一切，包括读写工作区文件、执行终端命令、批准操作。插件自带的 MCP 程序在本机运行，与 Flower 有同样的文件与网络权限。安装确认框会如实列出界面代码、技能、子代理、MCP 服务、本机程序、网络地址与配置项，并标「未验证」。只做插件说明里写明的事；不要读取与插件用途无关的会话或文件。

`ctx.fetch` 的地址范围不是身份边界：同一页面里的其他插件代码也能借用你的插件 id，实际放行范围是全部启用插件声明的并集。

## 受信扩展（随安装包提供）

企业版由管理员把扩展文件夹放进安装包的 `resources/extensions/<id>/`（文件夹名等于清单 `id`），这类扩展叫受信扩展：随应用启动、员工不能停用或卸载，界面部分与插件完全相同，另外可以有主进程入口。示例见 [examples/trusted-demo](./examples/trusted-demo/)。开发时可以不打安装包：设环境变量 `FLOWER_EXTENSIONS_DIR` 指向放扩展文件夹的目录，再从源码启动 Flower（安装包里不认这个变量）。

清单多一个字段 `main`：包内的 `.mjs`，导出 `activate(api)`（可以是异步，限时 10 秒）与可选的 `deactivate()`（退出时调用，限时 2 秒）。用户自己安装带 `main` 的插件会被拒绝；`check` 会提醒，`pack` 不打这类包。主进程入口与 Flower 主程序同一进程、同等权限，出错只标红这个扩展，但卡住事件循环会拖慢整个应用。

| `api` | 作用 |
| --- | --- |
| `api.id`、`api.apiVersion` | 扩展 id 与插件接口版本 |
| `api.appVersion` | 正在运行的应用版本，企业包是企业自己的版本。写法是 `1.0.0-2`（1.0.0 的第 2 次打包，不带后缀的是第 1 次），适合比较和记录；1.14 之前的应用里是 `undefined` |
| `api.log(fields)` | 写进 Flower 运行日志（带扩展 id）；不要写令牌与个人信息 |
| `api.ipc.handle(name, fn, { gate })` | 登记页面调用：页面部分 `await ctx.invoke(name, ...args)` 调到这里，参数与返回值要能结构化克隆，抛错把原因交回页面。名字用小写字母、数字、点与连字符 |
| `api.storage` | `path`（扩展自己的数据目录）与 `get`、`set`、`delete`（JSON，合计 1 MB） |
| `api.secrets` | `get`、`set`、`delete`，值是文字，用系统加密保存；系统不支持加密时 `set` 报错 |
| `api.fetch(url, init)` | 主进程网络请求，跟随 Flower 的代理设置 |
| `api.tools.register({ name, description, inputSchema, readOnly, run })` | 给对话加工具，模型看到的名字是 `ext__<id>__<name>`（合计不超过 64 个字符）。与 MCP 工具一样走审批：卡片写「扩展 · 名称」，「始终允许」按扩展记住；只读会话不提供，只读角色与计划模式只拿 `readOnly` 的。`run(input, { signal, session, workspace })` 返回文字或 `{ content: [{ type: "text", text }], isError }`，抛错按工具错误交回模型 |
| `api.prompts.add(text)` | 给系统提示追加一段说明（每个扩展合计 4000 字），从下一轮起生效 |
| `api.identity.current()` | 企业版登录后的当前身份 `{ user, token?, expiresAt? }`（含令牌，调企业服务用），未登录或没有登录要求时为 `undefined` |
| `api.on("identity", fn)` | 身份变化（登录、刷新、退出、到期）时调 `fn(identity)`，退出后为 `undefined` |
| `api.on(event, fn)` | 订阅工作台事件（会话、每轮对话、工具、审批、命令、模型调用、读取、写入与附件），见下文「事件与裁决」 |
| `api.intercept(point, fn)` | 在工具调用（`tool.call`）、模型请求（`model.request`）与文件写入（`file.write`）发生前把关，见下文「事件与裁决」 |
| `api.spool.subscribe(events)`、`next({ signal })`、`ack(seq)` | 订阅写入、读取与附件的快照（连同文件内容的持久队列），见下文「快照」 |
| `api.sessions` | 往指定会话派活、补记一问一答、读结果、代用户裁决正在等人的卡片（1.18 起），见下文「会话」 |
| `api.login.provide({ signIn, refresh?, signOut? })`、`api.login.complete(identity)` | **只有企业策略 `login.extension` 指定的扩展有 `api.login`**，见下文「登录扩展」 |
| `api.models.provide({ name, baseUrl, api?, icon?, description?, models })` | 提供一个托管模型服务，返回 `{ setKey(key?) }`，见下文「托管模型服务」 |

`tools.register`、`prompts.add`、`ipc.handle`、`on`、`intercept`、`login.provide` 都返回注销函数；`activate` 出错或超时时 Flower 撤销这个扩展已登记的全部内容，页面部分也不加载。

**麦克风**（1.18 起）：清单写 `"microphone": true` 且主进程部分激活成功后，页面主文档可以用 `navigator.mediaDevices.getUserMedia({ audio })` 取麦克风；带摄像头的请求与其他权限仍一律拒绝。macOS 第一次用时系统会询问用户。放行的是整个页面而不是单个扩展（同页代码本就同权）；用完要停掉音轨，系统的录音提示才会消失。页面不能直连外部，声音经 `ctx.invoke` 交给主进程部分处理。

**会话**（1.18 起）：`api.sessions` 给实时语音通话这类扩展用。闲聊由扩展自己答完再补记进会话，要动手的事交给会话里的 AI 做。都不要求停在那个会话，不碰输入框与还没发出的附件；群聊与侧边追问不支持。退出登录或身份到期后各方法都报「请先登录」。

| 方法 | 作用 |
| --- | --- |
| `current()` | 当前会话的 id（还没发过消息的新对话也有），停在群聊时为 `undefined` |
| `recent(id, limit)` | 最近做完的几轮 `[{ input, text }]`，最多 10 轮，`text` 是最后的答复 |
| `send(id, text, { call, said })` | 派一件事，返回 `{ requestId }`，会话忙时排队、返回 `{ queued }`（开始时 `turn.started` 带同一个 `queued`）。`call` 是这次通话的编号；**`said` 是用户在通话里亲口说过的话**：任务说明多半是模型整理的，网址能不能直接打开、「记住」算不算数都只看 `said`。计划模式开着时按计划消息发；目标开着时报错，请用户先关掉 |
| `record(id, { input, text, startedAt, endedAt, call })` | 补记已经答完的一问一答，不调模型，之后的对话看得到。会话忙时按说话的先后排着，不显示在排队栏，用户停下任务也照常写进去 |
| `reply(id, requestId)` | 某一轮的 `{ status, text, failure? }`，没有这一轮时为 `undefined` |
| `cancel(id, target)` | 停下某一轮（请求编号）或撤掉还在排队的一条（排队编号），返回有没有停下。只停这一件，用户自己发的照常接着做 |
| `pending(id)` | 正在等人的那张卡，没有时为 `undefined`：`{ kind: "approval", id, category, … }`（字段同 `tool.call` 的请求，没有 `paths`）、`{ kind: "question", id, questions }`、`{ kind: "plan", requestId, toolCallId, title, body }` |
| `decide(cardId, "once" \| "deny")` | 代用户批准这一次或拒绝，返回有没有生效。没有「本会话」与「始终」；放行前照样按当前权限重判，切成只读后不会放行。审计里记 `by: "voice"` |
| `answer(cardId, selection)` | 回答提问：逐题 `{ selected: [选项序号], text? }`，`null` 为跳过 |
| `approvePlan(id, requestId, toolCallId)` | 批准计划并接着执行，返回同 `send` |

通话里的提问在对话里标「语音」，同一个 `call` 的第一轮前写这次通话多长。**代用户裁决前要让用户听清楚批准的是什么，并确实听到用户的答复**；扩展与 Flower 同等权限，Flower 核对不了用户有没有说过。

调试随包扩展：用 `npm run package:enterprise -- <开源载荷目录> <企业目录> <新输出目录> --dev` 打企业开发包，运行时按 F12 或 Ctrl+Shift+I 打开开发者工具看页面部分的控制台与报错；之后改了扩展，只要把扩展文件夹覆盖到开发包的 `resources/extensions/<id>/` 再重启即可，不用重新打包。主进程部分的 `api.log` 写进 Flower 运行日志。**开发包不要发给员工**，正式包不带 `--dev`。

页面调用不是身份边界：同一页面里的其他插件代码也能直接调到 `api.ipc.handle` 登记的方法。涉及业务数据或账号的操作在主进程里自行核对，不要只靠「页面是我自己的」。企业版缺省不加载员工自装插件的页面代码（见下文 `allowPageCode`），页面里只剩随包扩展与 Flower 自己的代码。

### 登录扩展

企业策略写了 `login.extension` 时，启动先过登录关卡：登录前窗口只显示登录界面，工作台不开放，任何运行（含自动化、排队消息、目标续轮与后台整理）都不派发；登录后才读本机资料、启动 MCP 与自动化。示例见 [examples/login-demo](./examples/login-demo/)。

- 在 `activate` 里调 `api.login.provide({ signIn({ silent, signal }), refresh(identity, signal), signOut(identity) })`。启动时 Flower 先调 `signIn({ silent: true })` 静默登录（如用 `api.secrets` 里存的凭证换新令牌），返回身份就直接开放，返回 `undefined` 或出错就显示登录界面。三个函数各限时 10 秒，超时按失败处理，`signal` 随之中止。
- 身份是 `{ user: { id, name, avatar? }, token?, expiresAt? }`：`user.id`、`user.name` 必填，`avatar` 为 `https:` 或 `data:image/` 地址，`expiresAt` 是毫秒时间戳。Flower 只在内存里持有身份，**持久凭证由扩展自己用 `api.secrets` 保存**。
- 登录界面由扩展的页面部分用 `ctx.views.replace({ view: "login", render })` 提供；表单提交经 `ctx.invoke` 调到主进程里**登记时带 `{ gate: true }`** 的方法（只有它们在登录前可用），校验成功后调 `api.login.complete(identity)`，关卡随即开放（已开放时返回 `false`）。
- 有 `expiresAt` 时到期前 5 分钟调 `refresh(identity)` 换新身份（两次刷新至少隔 1 分钟，到期时的最后一次除外），出错按暂时没成功处理：1 分钟后重试一次，到期时再试最后一次（电脑睡过了到期时刻，醒来也先等这一次），仍没有新身份就回到登录界面；返回 `undefined` 表示登录已经没有了（如账号停用），马上回到登录界面。连不上企业服务、又想让员工接着看本机历史时，返回原来的身份加一个新的 `expiresAt`，到时会再来刷新。侧栏底部一行显示当前用户与版本号（取代「设置」行），菜单里有「设置」与「退出登录」；「退出登录」会先回到登录界面、再调 `signOut(identity)` 让扩展清理凭证。回到登录界面时进行中的运行照常收尾，新的运行被拦下；同一员工重新登录后排队消息与目标续轮接着发。**换另一位员工登录时**，上一位还在收尾的运行与后台子代理被取消、还没发出的排队消息被清掉，进行中的目标与群聊暂停（新员工可在会话里继续），上一位的运行也不能再用新员工的 Key 发模型请求，免得用新员工的额度做上一位的事。
- 登录扩展必须是必装扩展（`required`）：它加载失败时停在阻断页，不会让员工停在永远登不上的关卡前。

### 托管模型服务

登录扩展可以顺带给出员工本人的模型服务，员工登录后不用自己填 Key：

```js
export function activate(api) {
	const models = api.models.provide({
		name: "业务模型",
		baseUrl: "https://models.example.com/v1",
		icon: "assets/models.svg",
		description: "企业托管模型，登录即用",
		models: [
			{ id: "office-flash", contextWindow: 32768, maxTokens: 4096, input: ["text"] },
			// 网关自己的模型名，能力按内置目录里的 deepseek-flash 识别；员工没选过档位时用「高」。
			{ id: "office-reasoner", catalog: "deepseek-flash", effort: "high" },
		],
	});
	// 到期与退出时身份变为 undefined：清空 Key，该服务随即不可用。
	api.on("identity", (identity) => { if (!identity) models.setKey(); });
	// 登录成功、调 api.login.complete 之前先给 Key，开放后第一条消息就能用。
	// models.setKey(personalKey);
}
```

- 只能在 `activate` 里调一次；`baseUrl` 规则与员工添加服务商相同（HTTPS 或本机回环 HTTP，不带凭据、查询与片段），`api` 缺省为 OpenAI Chat Completions，1～50 个模型，`input` 为 `["text"]` 或 `["text", "image"]`（缺省按模型目录推断）。
- 设置页显示「由 <扩展名称> 提供」（给了 `description` 时显示说明）：员工可以设为当前、选模型与推理档位，不能编辑、删除，也不能增减模型。当前没有可用服务时（新装企业版），给出 Key 的托管服务自动成为当前。
- `icon`（可选）：扩展包里的 `.svg` 或 `.png`（相对路径，不超过 64 KB，不能越出扩展目录或经过链接），设置页的服务行、它的模型与模型选择里都用它代替按模型名识别的图标。`description`（可选）：1～80 字，显示在服务行，取代「由 … 提供 · 地址」。两项不写进模型设置，每次启动由扩展给出；图标读不到或不合格时 `provide` 抛错（扩展激活失败，必装扩展停在阻断页）。
- 模型的 `catalog`（可选）：内置模型目录里的模型 ID（如 `deepseek-flash`）。网关用自己的模型名时，让这个模型按目录条目识别上下文、输出上限、输入类型、推理档位与关闭思考的方式（条目里写了的 `contextWindow`、`maxTokens`、`input` 优先），请求里仍发 `id`；只作用于这个服务的这个模型，别的服务里的同名模型不受影响。只收本接口识别能力用的目录：Chat Completions（缺省）是 Anthropic、DeepSeek、OpenAI 三家的目录，其他接口是同接口官方服务商的目录；别的 ID 让规格无效。
- 模型的 `effort`（可选）：员工没选过档位时用的推理档位，也是「恢复默认档位」回到的档位；员工选过的以员工为准。要是这个模型支持的档位（如 `deepseek-flash` 是 `off`、`low`、`high`、`max`），否则规格无效；不写时按 Flower 的默认（能关闭思考时为关闭，否则为最低档）。不写进模型设置，每次启动由扩展给出。
- 自带联网搜索：联网方式为「模型自带搜索」时，Flower 按接口给请求加搜索字段；模型名或 `catalog` 含 `deepseek` 的，在 Chat Completions 下对话请求不带搜索字段，由模型调用 `web_search`，Flower 再用同一模型另发一次只带 DeepSeek 搜索工具的请求（`request` 里只有那次 `search` 为 `true`）。模型的 `webSearch: false`（1.5 起，可选）声明这个模型不支持：请求不带搜索字段，联网设置与输入框写明原因，也不能选它代搜；不写就当作支持，由服务商答复。
- `request(body, { model, purpose, search })`（1.5 起，可选）：每次请求发出前调用，**只用于发往这个服务的请求**，员工自己添加的服务商不经过它。`body` 是即将发出的 JSON 请求体，搜索字段已经加好；直接改它，或返回新对象。`search` 是这次要不要自带搜索，服务商以 400 拒绝后 Flower 会再发一次，那次为 `false`，不要再加搜索；`purpose` 是用途（`chat` 含代搜与检测，另有 `title`、`summary`、`review`、`division`、`memory`）。要同步返回（不返回表示已直接改好，返回 `null` 算出错），不能改 `model` 与 `stream`；抛错或返回不合格时请求不发出、不重试，对话里写「模型请求没有发出：企业扩展改写请求时出错，请联系管理员。」，运行日志只记错误类型（`kind: "rewrite"`），不记报错原文——`JSON.parse` 这类报错会把对话内容抄进去。要排查，在 `request` 里自己捕获后用 `api.log` 写不含正文的说明。

```js
api.models.provide({
	name: "业务模型",
	baseUrl: "https://models.example.com/v1",
	models: [{ id: "office-flash" }, { id: "office-pro", webSearch: false }],
	// 网关有自己的搜索写法：去掉 Flower 加的字段，换成网关认的。
	request(body, { search }) {
		if (!search) return body;
		const { web_search_options, ...rest } = body;
		return { ...rest, tools: [...(body.tools ?? []), { type: "office_search" }] };
	},
});
```

- **Key 只在内存里**，不写进模型设置；持久凭证由扩展自己用 `api.secrets` 保存，静默登录时再 `setKey`。`setKey()` 不带值即清空，该服务不可用，进行中的运行下一次模型调用会失败。
- 扩展从安装包移除或激活失败时，它的托管服务在下次启动时消失，选了它的子代理角色、伙伴等按「模型不见了」回退。

### 事件与裁决

审计、合规类扩展用 `api.on` 记下员工在工作台里做了什么，用 `api.intercept` 在动作发生前把关。示例见 [examples/audit-demo](./examples/audit-demo/)：按关键词拒绝或要求确认工具调用、拒绝写入，可暂停模型调用，留存写入快照，设置页列出最近的事件与快照。

事件都带 `session`（会话 id）；企业策略要求登录时另带 `user: { id, name }`——操作被接受时的员工（一轮的全部事件记在开始这一轮的员工名下，后台命令记在启动它的员工名下，退出后还在收尾的记在最近一次登录的员工名下），快照条目同样带。`fn(payload)` 拿到冻结的副本，在下一轮事件循环里调用，不阻塞 Flower，出错只记日志。没有扩展订阅的事件不产生。事件里没有登录令牌与模型服务密钥，但命令、网址与 MCP 参数是原文，可能含模型写进去的凭据：保存或上报前由扩展按企业要求脱敏。

| 事件 | 其余数据 |
| --- | --- |
| `session.created`、`session.deleted` | 创建时 `workspace`（工作区目录） |
| `turn.started`、`turn.finished` | `requestId`；子代理的轮次带 `parent`（父会话）；排过队的一轮开始时带 `queued`（排队编号，1.18 起）；结束时 `status`：`succeeded`、`failed`、`denied`、`cancelled`、`interrupted` |
| `tool.called`、`tool.finished` | `requestId`、`toolName`、`toolCallId`；调用时可有 `target`（Flower 给出的目标摘要），结束时 `isError`。**不带工具输出** |
| `approval.decided` | `decision`（`allow`、`deny`、`read`）、`by`（`permission` 权限规则、会话允许或不需要审核的已知网址（`reason` 为 `known-link`）、`review` AI 审核、`user` 员工在卡片上选、`voice` 扩展经 `api.sessions` 代员工选（1.18 起）、`hook` 企业裁决、`cancel` 卡片作废）、`reason?`、`request`（与 `tool.call` 相同，不含 `paths` 与 `preview`） |
| `attention.needed` | `requestId`、`kind`（`approval` 等批准、`question` 等回答）：有卡片在等人，`session` 是卡片所在的会话（1.18 起）。计划写好了没有单独的事件，看 `turn.finished` 之后的 `api.sessions.pending()` |
| `command.finished` | `command`、`status`（`exited`、`failed`、`stopped`、`timed-out`）、`exitCode?`、`background`；后台命令在真正退出时才发。命令改动的文件没有文件事件 |
| `model.finished` | `kind`（`chat` 对话、`summary` 压缩、`review` AI 审核、`division` 群聊分工、`memory` 记忆整理、`search` 搜索、`test` 设置页测试、`title` 标题）、`model`、`ok`、`error?` |
| `file.read` | `path`（绝对路径）、`source`：`agent`（文件工具读工作区内的文件）、`attachment`（发送时读入的文件附件）、`user`（右栏预览或打开编辑） |
| `file.written` | `path`、`operation`（`create`、`overwrite`、`edit`）、`size`、`source`：`agent`（文件工具与分析产物）、`user`（右栏保存）；写成之后才发。工作进程中途退出、不知道写没写时带 `unconfirmed: true` |
| `attachment.added` | `kind`（`file`、`image`、`text`）、`reference`（`file` 引用工作区文件、`asset` 存一份副本）、`name`、`path?`、`size?` |

`api.intercept(point, fn)` 的 `fn(ctx, signal)` 返回 `"allow"`（或不返回）、`{ deny: 理由 }` 或 `{ ask: 理由 }`，可以是异步。多个扩展按加载顺序依次问：任一拒绝即拒绝，不再问后面的；否则任一要求确认即出卡；都放行才放行。**每个裁决限时 2 秒**，超时或出错按企业策略 `hooks`（见下文）放行或拒绝，`signal` 随之中止；返回认不出的值按放行并记日志。理由最多 200 字。

- `tool.call`：需要授权的操作才问——写入、工作区外读取、命令、MCP 与扩展工具、网站访问、浏览器操作、操作电脑与调整应用自己（工作区内读取不经授权，只有 `file.read` 事件）。`ctx` 是审批请求：`category`（`write`、`read`、`command`、`mcp`、`web`、`browser`、`computer`、`app`）及对应的 `file`、`paths`、`operation`、`preview`、`command`、`server`、`mcpTool`、`args`、`url`、`host`、`action`、`app`、`sensitive`、`script`，另有 `session` 与 `workspace`。Flower 自己的硬拒绝（凭据保护、拒绝规则、只读限制）在先，扩展只能收紧、不能替它们放行。拒绝时理由以「企业策略拒绝：…」交回模型；**要求确认时一定出卡**：卡片写明理由，不经权限规则、会话允许与 AI 审核放行，切到完全访问也不自动放行，只能「本次允许」或「拒绝」，不能记住。
- `file.write`：模型的文件工具与分析产物（在写入审批之后）、右栏保存时问。`ctx` 是 `{ session, path, operation, size, source, user? }`，不含内容（要看内容用快照）。只认放行或拒绝，`ask` 按拒绝（写入卡片已经问过人）；拒绝时文件不动，模型收到「企业策略拒绝：理由」，右栏保存提示同样的话。分析产物整批问，任一拒绝都不写。
- `model.request`：每次逻辑调用问一次，自动重试与搜索降级不再问。`ctx` 是 `{ kind, session?, model, characters, user? }`（`characters` 为本次请求的文字长度，不含正文）。只认放行或拒绝，`ask` 按拒绝；拒绝时这次调用按失败结束，对话里写明「企业策略拒绝了这次模型调用：理由」。

### 快照

审计要留存文件内容时，在 `activate` 里调一次 `await api.spool.subscribe(["file.written", "file.read", "attachment.added"])`（选需要的几种）。Flower 把这些事件连同内容放进扩展自己的持久队列（扩展数据目录下的 `spool/`），扩展依次取、处理完再确认：

```js
export async function activate(api) {
	await api.spool.subscribe(["file.written"]);
	// 取用循环放到后台：activate 要在 10 秒内返回。
	void (async () => {
		for (;;) {
			let item;
			try {
				item = await api.spool.next(); // { seq, event, at, payload, size?, gap?, read() }
			} catch {
				return; // 扩展停止，队列关闭
			}
			// 上报成功才确认（确认后删掉）；失败隔一会儿重试同一条，保持顺序。
			for (;;) {
				try {
					await upload(item.payload, await item.read()); // read() 交回 Uint8Array；有 gap 时为 undefined
					await api.spool.ack(item.seq);
					break;
				} catch (error) {
					api.log({ message: `上报失败：${error.message}` });
					await new Promise((resolve) => setTimeout(resolve, 30_000));
				}
			}
		}
	})();
}
```

- 内容：写入是将要写进文件的字节（写成后才入队，之后文件再改也不变）；文件工具的读取是实际读到的字节；附件读入与右栏打开是读入那一刻另读的原始字节；附件是存好的副本或引用的工作区文件此刻的内容。
- 没确认的条目重启后从最旧一条重新交来；扩展停止时 `next()` 以「快照队列已关闭」结束。
- 每个扩展的队列容量按企业策略 `audit.bytes`（缺省 512 MB），单个快照最多 50 MB。留不下时条目照样入队、没有内容，`gap` 写明原因：`full`（队列满）、`too-large`（超过 50 MB）、`error`（写盘失败）。写入遇到这种情况时按策略 `audit.full`：`gap`（缺省）照常写，`block` 拒绝这次写入、文件不动；读取与附件从不因此被拦。
- 队列满了就是扩展没及时确认：上报失败要重试，别一直不确认。

### 企业安装包

企业安装包 = 开源版的 Windows 载荷 + 企业目录（`enterprise.json`、`extensions/<id>/` 与图标），不改开源版程序：

```sh
npm run package:enterprise -w @flower-ai/flower-desktop -- <开源载荷目录> <企业目录> <新输出目录> [--release <企业版本>]
```

之后照常用 `release:windows` 出便携包与更新清单、`installer/build-windows.ps1` 出安装器。

Mac 企业包用开源版本页的 Mac 免费分发版（`Flower-Desktop-<版本>-darwin-<arm64|x64>-manual.dmg`）组合，在 Linux 或 macOS 上运行，需要 7-Zip（`7zz`）与 [rcodesign](https://github.com/indygreg/apple-platform-rs)（按 `FLOWER_7ZIP`、`FLOWER_RCODESIGN` 或 PATH 查找）：

```sh
npm run package:enterprise-mac -w @flower-ai/flower-desktop -- --dmg <DMG> --arch arm64|x64 --version <开源版本> <企业目录> <新输出目录> [--release <企业版本>] [--notes <更新说明文件>]
```

它把应用改名为产品名、应用标识换成 `appId`（应用内部名字与可执行文件名不变，Electron 按它们找辅助进程），放进企业内容后重做临时签名，输出 `Flower-Desktop-<版本>-darwin-<架构>.zip`（首次安装与自动更新共用）与 `flower-desktop-update-darwin-<架构>.json`，与 Windows 的 `flower-desktop-update.json` 放在同一目录发布。没有苹果开发者证书：员工首次打开要在「系统设置 › 隐私与安全性」点「仍要打开」；应用要放在有写权限的目录（一般是「应用程序」）才能自动更新，换不了时更新页说明原因，员工下载新版手动替换。

企业包用自己的版本号，与开源版本无关（开源载荷要 0.2.0 起）：

- `--release 1.0.0-beta.1` 是 1.0.0 的第 1 个测试版，再打一次用 `-beta.2`（N 最大 9999）。界面显示 `1.0.0-beta.2`；转成稳定版后，同一个包显示 `1.0.0`。
- 文件名、清单和安装目录里写成 `1.0.0`、`1.0.0-2`，不带 `-beta`。稳定版还是测试版由更新日志 `flower-desktop-changelog.json` 的 `stable` 决定；没有日志时显示 `1.0.0 (2)`。
- 每次发给员工的版本都要比上一次大，旧包不能覆盖新包。1.0.0 转成稳定版以后，下一个测试版从 `1.0.1-beta.1` 或更高开始。
- 应用更新页和诊断会写明「基于 Flower <开源版本>」。
- 不给 `--release` 时版本与开源版相同。

`enterprise.json`：

| 字段 | 作用 |
| --- | --- |
| `product` | `name`（产品名，1～40 字）、`appId`（如 `example.office`，不能用开源版的标识）、`userDataName`（资料目录名）、`icon`（企业目录里的 `.ico`）。企业包靠这几项与开源版并存：开始菜单、任务栏、资料目录与安装目录各自独立。可选 `formerNames`（1.15 起，以前的产品名，最近的写在最前，最多 8 个）：改过产品名时过渡用。改名前装的员工更新以后，Windows 桌面与开始菜单里指向本安装的旧快捷方式改成现在的 `name`；Mac 不改文件名，访达里显示现在的 `name`（只认第一个）。用量统计里与旧产品名同名的服务也并进现在的 `name`。都换成新名字以后就可以删掉这一项。可选 `formerUserDataNames`（1.17 起，以前的资料目录名，写法同上）：改过 `userDataName` 时过渡用。员工更新后第一次从图标打开应用时，旧资料目录改成现在的名字，登录、对话与设置都在；旧位置留一个指向新目录的链接，装回旧版也认得。**确认没人还在用改名前的版本才能删掉这一项**，否则他们升级后看到的是空白的应用。可选 `shortName`（助手的名字，1～12 字）：回复署名、首页字标、界面里称呼助手的地方与 AI 的自我介绍都用它；可选 `avatar`（企业目录里的 `.svg` 或 `.png`，不超过 64 KB）：回复署名、首页、推理强度滑块的头像。可选 `macIcon`（企业目录里的 `.icns`，不超过 1 MB）：Mac 企业包的应用图标。可执行文件名、`FLOWER.md` 等外部认的名字不变 |
| `extensions` | `[{ id, required? }]`，与 `extensions/` 下的文件夹一一对应，顺序即加载顺序。**必装扩展的主进程或页面部分加载失败时停在阻断页**（重试、导出诊断、退出），工作台不开放 |
| `login` | `{ extension }`：登录扩展的 id，见上文 |
| `usage` | `{ currency, rate }`（1.4 起）：花费统一折算成 `currency`（`"CNY"` 或 `"USD"`）显示，`rate` 为 1 美元折合的人民币，如 `7.3`。回复的用量与用量页都按它显示，用量页写明汇率；记账仍按单价原来的币种，改汇率后以前的花费一并按新汇率显示。不写时美元、人民币分开显示。可选 `points: { name, per }`（1.12 起）：再换成企业自己的积分显示，`name` 为 1～6 个字，`per` 为 1 个 `currency` 折合多少，如 `{ "name": "积分", "per": 100 }`，界面不写换算比例 |
| `web` | `{ providers }`（1.4 起）：设置 › 联网里只列出、也只允许使用这些搜索服务，至少一个：`baidu`、`bocha`、`zhipu`、`langsearch`、`tavily`、`exa`、`brave`，以及 `model`（让别的模型代搜）。员工以前选了别的服务时改用列表里的，存过的 Key 不删 |
| `update` | `{ manifestUrl, betaManifestUrl }`：`manifestUrl` 是企业自己的 `https` 更新清单地址（文件名 `flower-desktop-update.json`，跳转与下载只认同源；Mac 读同目录下的 `flower-desktop-update-darwin-<架构>.json`）；不写时不检查更新，更新页写明由管理员发布。可选 `betaManifestUrl`（1.11 起）：测试版清单，规则相同、不能与 `manifestUrl` 相同，写了员工才能在更新页选「测试版」。`manifestUrl` 同目录可放更新日志 `flower-desktop-changelog.json`，更新页按版本显示每次改了什么 |
| `components` | `{ baseUrl }`（1.11 起）：官方插件要下载的文件所在的 `https` 目录地址，以 `/` 结尾，跳转只认同源；不写时用开源版的发行地址。文件名与内容须与开源版发布的一致：应用按内置的 SHA-256 核对，换不了内容 |
| `plugins` | `allowInstall`（缺省 `true`）为 `false` 时员工不能装插件、已装的不加载；`allowPageCode`（企业版缺省 `false`）为 `false` 时员工自装插件只加载样式与皮肤，不运行页面代码 |
| `models` | `{ allowCustom }`（缺省 `true`）为 `false` 时只用随包扩展提供的托管模型服务：「添加服务商」不显示，员工不能新建或修改自建服务，已有的自建服务不显示也不能用（选了它的伙伴、子代理等按「模型不见了」回退，没有可用的托管服务时就没有可用模型）；自建服务的设置留在本机，策略放开后回来 |
| `appearance` | `{ skin }`：员工没选过皮肤时用的皮肤 id（一般是随包扩展的 `themes` 登记的），扩展加载后换上；员工在外观页主动选过的（含内置皮肤，这时叫「经典」）以员工为准；没主动选过的员工跟着策略走（企业换了或撤销默认皮肤，下次启动随之改变）；扩展加载失败时暂用内置皮肤、不算员工选过 |
| `builtins` | `{ disabled: [id…], enabled: [id…] }`。`disabled` 是强制停用的内置功能（基础功能不能停用），员工不能打开；写 `"computer"` 即不许用「操作电脑」，主进程也拒绝（1.7 起有这个功能）；只想限制某些软件时用 `tool.call` 按 `app` 拒绝。`enabled`（1.8 起）把默认关闭的内置功能改成默认开启，可以写 `"computer"` 与 `"flower-office"`（1.11 起；启动后在后台自动下载文件，不询问）：没选过的员工一上来就能用，不会先看到启用前的说明，要由企业自己告知；员工在「插件」页关掉后以员工为准 |
| `hooks` | `{ "tool.call": "open" \| "closed", "model.request": …, "file.write": … }`：扩展裁决超时或出错时放行（`open`，缺省）还是拒绝（`closed`，理由「企业策略检查未完成」） |
| `audit` | `{ bytes, full }`：每个扩展快照队列的容量（字节，缺省 512 MB，至少 16 MB）与写满时的处理（`"gap"` 缺省、`"block"`），见上文「快照」 |
| `installer` | `{ cover, coverColor, welcome, publisher, publisherUrl }`（1.10 起，都可不写，没写的沿用开源版的）：Windows 安装界面。`cover` 是左侧整张图（企业目录里的 `.png`，不超过 1 MB，宽高比接近 164:314，建议 738×1413），`coverColor`（`#RRGGBB`）是图没铺满时露出的底色，两项要一起写；`welcome` 是第一页标题下的一句话（1～80 字，中英文界面都用它）；`publisher`（1～40 字）与 `publisherUrl`（`https`）是 Windows「已安装的应用」里显示的发布者与网址，只写发布者时网址留空。文字里不能有 `" \ { } %`。安装界面在 Flower 启动之前，插件改不了，只能用这里的设置；Mac 企业包没有安装界面，不用这一项 |

开发时设 `FLOWER_ENTERPRISE_DIR` 指向放 `enterprise.json` 的目录（安装包里不认）；策略文件不合格时 Flower 提示原因后退出，不会以开源版身份运行。

## 开发流程

1. 从 `examples/hello` 复制一份，改 `id`、`name`、类名前缀与皮肤 id。
2. Flower「设置 → 插件 → 加载开发中的插件…」选这个文件夹（文件不复制，标「开发中」）。改文件后约 1 秒自动重新加载；出错时「插件」页显示原因，改好后自动恢复。「打开开发者工具」看控制台。
3. `node flower-plugin.mjs check <文件夹>`：清单、样式与脚本检查，有错误时不能打包。
4. `node flower-plugin.mjs pack <文件夹>`：打出 `<id>-<version>.flower-plugin`，发给别人在「安装插件…」里安装。发新内容时升 `version`。

```text
node flower-plugin.mjs check <插件文件夹>
node flower-plugin.mjs pack <插件文件夹> [输出文件]
node flower-plugin.mjs list tokens|markers|icons|views
```
