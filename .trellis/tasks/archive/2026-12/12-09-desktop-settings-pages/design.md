# 技术方案 — 设置与管理页

## 边界

- 渲染层：
  - `workbench/index.html`：侧栏增加设置栏目区，设置页、自动化页、技能与扩展页的结构；
  - `ui/management.js`：设置模式、返回按钮的位置、未保存修改的离开确认；
  - `renderer.js`：模型与服务商、全局指令、自动压缩、外观以外的设置接线；
  - `ui/theme-settings.js`（A1、A2、S5）、`ui/tool-settings.js`（C1–C3、R1–R2）、`ui/workbench-automation.js`（U1–U4、K1–K4）、`ui/diagnostics.js`（D1）、`ui/conversation-actions.js`（D2）、`ui/shortcuts.js`（D3）；
  - 新增 `ui/model-icons.js`（M6）；`ui/foundation.js` 增加开关控件；
  - 样式：`ui/management.css`、`ui/tool-settings.css`、`ui/model-editor.css`、`ui/theme.css`、`ui/workbench-automation.css`、`style.css`。
- Main 与 preload（只为 M1–M4）：
  - `model-library.mjs`：`removeModel`、`removeService`、`addModels`；`updateService` 编辑非当前服务时不改当前服务；`publicService` 给每个模型带上下文窗口说明；
  - `main.mjs`：`delete-model`、`delete-service`、`add-models` 三个 IPC；
  - `preload.cjs`：`deleteModel`、`deleteService`、`addModels`。
- 资源：`ui/models/` 新增 10 个 SVG，`NOTICE.txt` 补清单（M6）。
- 不改：MCP、权限规则、自动化、技能与扩展、诊断、更新的 Main 接口与安全边界。

## 框架（S1–S6）

### S1-A：设置时侧栏换成设置栏目

`index.html` 在 `.sidebar` 里、`.sidebar-main` 之后新增：

```
nav#sidebar-settings.sidebar-settings[aria-label=设置栏目][hidden]
  （#settings-close-dialog 在设置模式下移到这里）
  h2 设置
  button[data-setting=models|appearance|instructions|mcp|permissions]
  hr
  button[data-setting=update|diagnostics|shortcuts]
```

- 栏目按钮从 `#settings-page > nav.settings-categories` 原样搬入，保留各自的 `id`、`data-setting`、`aria-controls`；删除原 `nav`。`#settings-page` 只剩内容区，单列，`max-width: 760px`。
- `management.js`：
  - `settingsTabs` 改为查 `#sidebar-settings`；
  - `setActive()` 写 `workbench.dataset.managementKind = "settings" | "page"`，`#sidebar-settings` 只在设置时显示；
  - 返回按钮只有一个节点 `#settings-close-dialog`。设置时把它 `prepend` 到 `#sidebar-settings`，自动化与技能页时放回 `.management-top`。这样各脚本里的 `#settings-close-dialog` 照常可用，也只有一个点击处理器。
- 设置时搜索框随 `.sidebar-main` 隐藏：`renderer.js` 的 Ctrl+K 先 `management.leave(false)` 回到工作台（有未保存修改时确认），离开后再聚焦搜索；取消则不聚焦。
- 样式：
  - `.workbench[data-management-kind="settings"]` 隐藏 `.sidebar-main` 与 `.sidebar-footer`，`.management-top` 也隐藏（返回按钮已移走）；
  - 侧栏折叠时（`data-sidebar="collapsed"`）只显示图标，`h2` 与文字隐藏，按钮保留 `aria-label`、`title`；
  - 删除 `@media (max-width: 900px)` 下栏目改胶囊的规则。
- 自动化、技能与扩展仍显示会话侧栏，入口与现状相同。

### S2：页头与面包屑

所有面板统一为：

```
nav.management-crumbs[aria-label=位置][hidden]   子页时显示：前一级为按钮，当前为文字
header.management-heading
  div > h2[tabindex=-1] + p（一行说明，可省）
  div.management-actions（本页主操作）
```

- 替换 `.settings-heading`、`.tool-settings-heading`、`.tier3-heading`（`#desktop-update` 内）三种写法；`#shortcut-dialog` 等对话框里的 `.tier3-heading` 不动。
- 标题与栏目同名：「模型设置」改为「模型与服务商」；应用更新页的版本号移到设置行（D2）。
- 子页与面包屑：
  - 模型：「模型与服务商 › 添加服务商 / 编辑「名称」 / 添加模型 / 模型名」；
  - MCP：「MCP › 名称 / 添加服务 / 编辑「名称」 / 从其他应用导入」；
  - 自动化：「自动化 › 新建计划 / 编辑计划」；
  - 技能与扩展：「技能与扩展 › 名称」。
- 面包屑前一级按钮的行为等于原来的「返回列表」或「取消」，同样经过 S5 的离开确认。删除页内的 `#extension-detail-back` 与 MCP 详情里的「返回列表」。
- 子页时页头说明与列表页的主操作隐藏。

### S3：分组与设置行

新增公共样式（`ui/management.css`）：

```
section.settings-group
  div.settings-group-head > h3 + （可选）按钮
  div.settings-rows
    div.settings-row
      div.settings-row-label > span.settings-row-name + span.settings-row-hint
      div.settings-row-control
```

- 行间 1px `--line` 分隔，组间 18px；窄于 470px（`@container`）时控件换到名称下方。
- 列表类内容（服务商与模型、MCP、计划、技能与扩展、执行记录）保留一个 `.management-surface` 外框，行内不再套卡片。
- 自动压缩、外观、诊断、应用更新、快捷键、计划表单的频率、时间、权限都用设置行。

### S4：控件跟随主题

- `ui/foundation.js` 新增 `toggle(label, checked)`，返回 `button.switch[role=switch][aria-checked]`。点击时切换 `aria-checked`，并派发冒泡的 `change` 事件；样式在 `ui/theme.css`。
- 二选一和多选一的原生单选改用现有 `.settings-segmented`：MCP 添加方式、计划频率。
- 剩下的复选框（MCP 导入勾选）依靠 `:root { accent-color: var(--accent) }` 跟随强调色。
- 聚焦：`ui/theme.css:68-71` 的规则补上 `textarea:focus-visible`，与输入框一样是 2px `--focus`。
- 输入框、`.theme-select` 下拉、`textarea` 统一用 `--surface` 底、`--line` 边框。

### S5-A：即改即存与离开确认

即改即存（改完立即保存，在本页的状态行原位提示「已保存，…」；失败时控件回到实际生效的值并提示原因）：

| 页面 | 控件 | 调用 |
| --- | --- | --- |
| 模型与服务商 | 自动压缩开关、触发阈值滑杆（`change` 时） | `saveCompaction(auto, threshold)` |
| 外观 | 模式、强调色、状态色、首页标题与提示（`change` 时） | `flowerTheme.save(draft)` |
| 诊断 | 代理「跟随系统」「不使用代理」 | `saveProxy(mode, "")` |
| MCP | 列表行与详情页的启用开关 | `toggleMcpServer(id, enabled)` |
| 自动化 | 计划行的启用开关 | `enableAutomation(id, enabled)` |
| 技能与扩展 | 详情页的启用开关 | `enableLocalExtension(session, id, enabled)` |

仍用「保存」的表单：
- 全局指令；
- 服务商与模型编辑；
- 代理「手动」的地址；
- MCP 添加与编辑；
- 计划新建与编辑；
- 添加拒绝规则。

离开确认：
- `management.js` 新增 `guard(pane, isDirty)`，各表单登记一个判断函数，比较当前值与进入时的快照。登记的有全局指令、模型、MCP、计划，以及诊断（选了「手动」而地址未保存）和权限规则（添加拒绝规则表单有改动）。
- 跨多步的切换（先打开会话再离开管理页、导航前进后退）用 `release(step)` 包住整次切换：确认放弃后执行 `step`，结束或失败都复位放弃标记，失败留在原页时下次离开重新确认。
- `show()` 与 `leave()` 改为 `async`。任一已登记面板脏时，先用 `confirmAction("放弃未保存的修改？", "<页面名>里的修改还没有保存。", "放弃")` 询问，选「取消」则留在原处。
- 面包屑前一级和 Esc 同样询问；表单里的「取消」按钮视为明确放弃，不再询问。
- 外观改为即改即存后不再有草稿：去掉底部「取消」「保存」，只留页头「恢复默认」（立即生效并保存）。`managementleave` 不再回滚主题。

### S6：危险操作

- 删除、卸载都放在「⋯」菜单末尾，菜单项用 `.danger-item` 样式，执行前确认：
  - 服务商、模型（M3）；
  - MCP 服务（C2）；
  - 计划（已在菜单里，改为危险样式）；
  - 技能与扩展（K3）。
- 权限规则行的「删除」悬停或聚焦时才出现，执行前确认（R1）。
- 确认框复用 `#confirm-dialog`，确认按钮为 `.danger-action`。文案写清后果：
  - 删除服务商：「会同时删除它的模型和已保存的 Key。」；
  - 删除允许规则：「下次同类操作会重新询问。」；
  - 删除拒绝规则：「不再拦截这类操作。」。

## 模型与服务商（M1–M6）

### Main（M3、M4，以及 M1、M2 所需的数据）

`model-library.mjs`：

```js
/** 删除一个模型；删的是该服务的当前模型时改用下一个，只剩一个时拒绝。 */
export function removeModel(library, serviceId, modelId) → library
/** 删除一个服务及其凭据；删的是当前服务时切到下一个，只剩一个时拒绝。 */
export function removeService(library, serviceId) → library
/** 给服务批量登记模型，能力按推荐、上下文自动识别；不改当前模型（服务原本没有模型时选第一个）。 */
export function addModels(library, serviceId, ids) → library
```

- 「下一个」：取被删项之后的一项，没有则取之前的一项。
- `removeModel` 与 `addModels` 不改变 `activeId`。`removeService` 只在删的是当前服务时改 `activeId`。
- `updateService`：编辑已存在、且不是当前的服务时，保留原 `activeId`。新建服务和编辑当前服务的行为不变：保存后选用该服务。M1 之前没有编辑非当前服务的入口，所以不影响现有流程。
- `publicService`：`models` 每项加 `context: describeContextWindow(id, contextWindow)`，返回 `{ limit, source: custom | catalog | fallback }`。其余字段不变。

`main.mjs`：

```js
handle("delete-model", (serviceId, modelId, revision) => serializeTaskChange(() => { requireModelChange(revision); return applyLibrary(removeModel(library, serviceId, modelId)); }))
handle("delete-service", (serviceId, revision) => serializeTaskChange(() => { requireModelChange(revision); modelCatalogs.delete(serviceId); return applyLibrary(removeService(library, serviceId)); }))
handle("add-models", (serviceId, ids, revision) => serializeTaskChange(() => { requireModelChange(revision); return applyLibrary(addModels(library, serviceId, ids)); }))
```

- 三者都返回新的 `modelRevision`。运行中、排队中或压缩中时，`requireModelChange` 拒绝，与切换模型相同。
- `preload.cjs`：`deleteModel(serviceId, modelId, revision)`、`deleteService(serviceId, revision)`、`addModels(serviceId, ids, revision)`。

| 条件 | 结果 |
| --- | --- |
| `serviceId` 不存在 | 「模型服务已变化，请重新打开设置。」 |
| `modelId` 不在该服务中 | 「模型已变化，请重新打开设置。」 |
| 服务只剩一个模型时删除模型 | 「至少保留一个模型。」 |
| 只剩一个服务时删除服务 | 「至少保留一个模型服务。」 |
| `ids` 不是 1–50 个有效模型名 | 「请选择要添加的模型。」 |
| 运行中或 `revision` 过期 | 沿用 `requireModelChange` 的文案 |

### 渲染层（M1、M2、M4、M5）

`#model-overview` 改为：

```
header：标题「模型与服务商」，说明，主操作 #settings-add-service「添加服务商」
section.settings-group「服务商」
  div#model-providers.management-surface
    每个服务：div.provider-row[data-service]
      图标、名称、等宽一行「地址 · N 个模型 · Key 已保存 / 无 Key / Key 无法解密」
      当前服务显示「当前」标签；其他服务悬停出现「设为当前」
      「⋯」：编辑、设为当前、删除服务商
    当前服务下展开 ul#settings-model-cards
      标题行：「模型」与 #settings-add-model「添加模型」
      每个模型：li.model-row[data-model]，内容为图标、名称、「上下文 128K · 推理 推荐」，当前模型带「当前」标签
        点行或按 Enter 设为当前（chooseModel）
        「⋯」：编辑、设为当前、删除模型（只剩一个时停用，并提示「至少保留一个模型」）
section.settings-group「对话」：自动压缩开关、触发阈值滑杆（50–90，步长 5）
```

- 删除 `#settings-service-select`、`#settings-edit-service`、`#compaction-form`。
- 编辑非当前服务时，`showSettingsEditor("service", service)` 取 `state.modelServices` 中的对应项。
- 上下文写法：`custom` 与 `catalog` 显示「上下文 128K」；`fallback` 显示「上下文未识别」。推理写法：`auto` 为「推荐」，`standard` 为「手动 · 低、中」（列出所选档位），`none` 为「服务默认」。
- M4「添加模型」子页：
  - 「读取模型列表」后，返回的模型显示为可多选的标签（带厂商图标），已添加的标「已添加」并停用；也可以手动输入模型名。
  - 选了一个（或只手动输入一个）时，显示上下文窗口与推理档位，保存走原 `saveModel`：新模型成为当前模型，与现状相同。
  - 选了多个时隐藏这两项，并提示「批量添加按推荐档位、自动识别上下文，添加后可分别编辑」。保存走 `addModels`，当前模型不变。

### M6：厂商图标

- 新增 `ui/model-icons.js`，在 `renderer.js` 之前加载，导出 `window.flowerModelIcons = { match(id) → { family, file } }`。原 `renderer.js:95-105` 的 `modelsWithIcons` 移入这个文件，`modelIcon()` 改为调用它。
- 补充规则（模型名转小写后匹配开头）：

| 厂商 | 规则 | 文件 |
| --- | --- | --- |
| 豆包 | `^(?:bytedance\/)?doubao` | `doubao-color.svg` |
| 文心 | `^(?:baidu\/)?(?:ernie\|wenxin)` | `wenxin-color.svg` |
| 混元 | `^(?:tencent\/)?hunyuan` | `hunyuan-color.svg` |
| MiniMax | `^(?:minimax\/)?(?:minimax\|abab)` | `minimax-color.svg` |
| 零一万物 | `^(?:01-ai\/)?yi-` | `yi-color.svg` |
| 阶跃星辰 | `^(?:stepfun\/)?step-` | `stepfun-color.svg` |
| 百川 | `^(?:baichuan-inc\/)?baichuan` | `baichuan-color.svg` |
| Llama | `^(?:meta-llama\/)?llama` | `meta-color.svg` |
| Gemma | `^(?:google\/)?gemma` | `gemma-color.svg` |
| 讯飞星火 | `^(?:iflytek\/)?(?:spark\|generalv)` | `spark-color.svg` |

- 文件取自 `@lobehub/icons-static-svg` 1.102.0 的 `icons/`，原样复制。`NOTICE.txt` 列出全部文件名。深色主题反色 `openai`、`grok`、`moonshot` 三个单色图标；新增的都是彩色版，深色下逐个核对后，零一万物的字形用 `currentColor`（作为图片取黑色），另加 `invert(1) hue-rotate(180deg)`，绿点保持绿色（`style.css`）。
- 其他模型仍显示 `unknown.svg`。

## 外观与全局指令（A1、A2、I1）

- A1：去掉旧的首页预览，改为迷你工作台 `.theme-preview-workbench`。它由静态 DOM 组成，样式全部取 token：
  - 侧栏三行，当前会话行和一个未读点；
  - 一条提问气泡、一句回答；
  - 墨色代码块，复用 `code-highlight.css` 的分词类；
  - 「运行中 / 已完成 / 执行出错」三个状态标签；
  - 输入框和发送按钮。

  主题改动经 `theme.apply()` 写到根元素，预览随之变化，不另写同步逻辑。首页标题与提示在「首页」分组里，用预览下方一行小字显示当前值。
- A2：每个颜色一组控件：
  - 色块按钮打开系统取色器（隐藏的 `input[type=color]`）；
  - 旁边是十六进制输入框，失焦或回车时校验 `/^#[0-9a-f]{6}$/i`，有效才保存，无效时恢复原值并提示「请输入 #RRGGBB」。

  强调色的预设色卡保留。
- I1：全局指令页在文本框下显示当前会话工作区的 FLOWER.md 情况。用现有的 `previewWorkspaceFile(selected.id, "FLOWER.md")` 读取，按 `worker.mjs:103-126` 的规则判断：

| 情况 | 文案 |
| --- | --- |
| 没有选中会话或草稿 | 不显示 |
| 读取失败（文件不存在） | 「当前工作区「名称」没有 FLOWER.md。」 |
| 去掉首尾空白后为空 | 「当前工作区「名称」的 FLOWER.md 是空的，不会读取。」 |
| 超过 8000 字（按 Unicode 字符计）或预览被截断 | 「当前工作区「名称」：FLOWER.md 超过 8000 字，只读取开头部分。」 |
| 其他 | 「当前工作区「名称」：已读取 FLOWER.md，排在全局指令之后。」 |

  后三种情况右侧有「在右栏打开」：`management.leave(false)` 后调用 `workspacePanel.preview("FLOWER.md", trigger)`。

## MCP 与权限规则（C1–C3、R1–R2）

- C1：`#mcp-list` 每行从 `button.directory-row` 改为 `div.mcp-row`：
  - 主按钮 `button.mcp-row-main[data-mcp-server]`（图标、名称、命令或网址）打开详情；
  - 状态标签（「已连接 · N 个工具」「连接中」「连接失败」「需要登录」「已停用」）；
  - 启用开关 `toggleMcpServer`；
  - 箭头。
- C2：详情页
  - 面包屑「MCP › 名称」；标题旁是状态标签；连接失败时，原因显示在标题下。
  - 页头操作：「连接 / 重新连接」，需要登录时为「在浏览器中登录」（登录中为「取消登录」）；「⋯」里是编辑、退出登录（已登录的 HTTP 服务）、删除服务。
  - 正文 `dl`：来源、命令或网址、环境变量或请求头（只列名称）、启用（开关）。
  - 「工具 N」分组：每个工具一行，写名称与说明，只读工具带标签。
- C3：添加、编辑、导入都是子页，只换页头、显示面包屑，逻辑不变。添加方式改为 `.settings-segmented`，`name="mcp-mode"` 与 `value` 不变。
- R1：每个工作区下分「允许 N」「拒绝 N」两组；行内是类别、等宽的匹配内容、悬停出现的删除。删除前确认，确认后 `deletePermissionRule`。
- R2：`#permission-form` 改为列表上方的一行（窄时两行）：工作区（默认当前会话的工作区）、类别、内容、取消、保存。类别为「工作区内写入」时隐藏内容框。Main 仍只接受拒绝规则。

## 自动化（U1–U4）

- `ui/workbench-automation.js` 新增纯函数，挂到 `window.flowerSchedule` 供单测：

```js
/** 计划在 now 之后的下一次执行时刻（本机时间）。@returns {number} 毫秒时间戳 */
nextRun({ frequency, weekday, time }, now) → number
/** 「今天 09:00」「明天 09:00」「周五 17:30」「12 月 15 日 09:00」：7 天内写星期，更远写日期。 */
whenText(at, now) → string
```

- U1：每行一个 ▶ 图标按钮，`aria-label`「立即执行 计划名」，点击后的行为不变（离开管理页并打开右栏任务）。这个计划有进行中的执行时，按钮换成方块「取消执行」（`cancelAutomation(runId)`）。页头「新建计划」是全页唯一的强调色按钮。
- U2：计划行第二行写「工作区 · 每天 09:00 · 下次 明天 09:00 · 上次 今天 15:10 已完成」。
  - 「上次」取 `runs` 中该计划最新的一条；没有执行过时省略。
  - 暂停的计划写「已暂停」，不写「下次」。
  - 行尾是启用开关，「⋯」里是编辑、删除计划。
- U3：表单子页，面包屑「自动化 › 新建计划 / 编辑计划」。
  - 名称、工作区与「选择目录」、任务、技能不变。
  - 频率用分段（每天、每周）；每周时显示一排「一」到「日」的单选按钮。
  - 时间用时（00–23）、分（00–55，步长 5）两个下拉。原计划的分钟不是 5 的倍数时，把它加进选项。
  - 隐藏的 `#automation-time`、`#automation-weekday`、`#automation-frequency` 仍是提交时的来源。
  - 表单底部一行「下次执行：明天 09:00」，随输入更新。
- U4：「最近执行」按本机日期分组：「今天」「昨天」「12 月 5 日 周五」。每行写时间、计划名、状态、回复第一句；「查看任务」「取消」悬停或聚焦时出现。

## 技能与扩展（K1–K4）

- K1：`#extension-filters` 的三个按钮改为文字页签（字重与强调色短线同侧栏「会话 | 工作区」），后面带数量。`data-package-filter` 与 `aria-pressed` 不变。
- K2：页头下方是工作区标签 `button#extension-workspace`，写当前工作区名，悬停显示完整路径。点击后弹出与首页工作区标签相同的菜单（已有工作区，以及「选择其他文件夹…」）。
  - 实现：`renderer.js` 把菜单构造抽成 `workspaceMenuItems(current, pick)`，首页标签与技能页共用。技能页经 `createAutomationSettings` 的新参数 `pickWorkspace(trigger)` 调用。
  - 选择后调用 `manageSidebar("workspace", id, "create")` 或 `chooseWorkspace()`，与首页标签相同：在该工作区新建草稿并选中，返回工作台时停在这个草稿。
  - 删除 `#extension-choose-workspace`。没有选中工作区时，标签写「选择工作区」。
- K3：详情是子页，面包屑「技能与扩展 › 名称」。
  - 标题旁是类型标签，说明在标题下。
  - 页头操作依次为：启用开关 `#extension-detail-toggle`（`role=switch`）、主操作（技能为「用于本次对话」，扩展为「试运行」）、「⋯」（卸载）。
  - 删除 `#extension-detail-back`，Esc 与面包屑返回列表。
- K4：「导入」改为分体按钮：
  - 主按钮 `#extension-install` 行为不变；
  - 箭头菜单里有「选择文件导入…」「查看格式与示例」；
  - 格式与示例从 `details#extension-format` 移进 `dialog#extension-format-dialog`；
  - 空状态里给出同一入口。

## 诊断、更新与快捷键（D1–D3）

- D1：三组设置行。
  - 「版本信息」：组标题右侧是 `#diagnostics-copy`「复制诊断信息」；正文是 `dl#diagnostics-facts`，去掉「日志目录」一项。
  - 「网络代理」：一行分段 `name="proxy-mode"`。选「跟随系统」「不使用代理」时立即保存；选「手动」时出现地址行（`#proxy-url` 与「保存」），保存前不改变当前生效的设置。
  - 「运行日志」：「日志目录」行显示等宽路径，右侧是 `#diagnostics-open-logs`「打开」；「导出诊断文件」行写清内容，右侧是 `#diagnostics-export`「导出」。
- D2：`#desktop-update` 改为一组设置行。
  - 第一行：`#desktop-update-version`「Flower Desktop 0.1.12 · 稳定渠道」，右侧 `#desktop-update-check`；
  - 第二行：状态 `#desktop-update-feedback`、进度 `#desktop-update-transfer`、新版本与公告 `#desktop-update-candidate`，右侧 `#desktop-update-schedule`、`#desktop-update-restart`；
  - 便携包与预演构建的说明放在状态行。

  `conversation-actions.js` 只调整 `#desktop-update-version` 的文案拼接，其余 ID 与逻辑不变。
- D3：`ui/shortcuts.js` 新增只用于展示的 `reference` 清单，`render()` 分「全局」「输入框」「右栏」三组输出；`#shortcut-dialog` 与设置栏目共用。
  - 输入框：Enter 发送、Shift+Enter 换行、↑/↓ 召回本会话已发的输入、Esc 恢复草稿、Alt+↑/↓ 调整排队消息顺序；
  - 右栏：Ctrl+Enter 提交 Git 变更（macOS 为 ⌘ Return）、文件树 →/← 展开与折叠、源码中 Ctrl+F 查找。

  只是列出现有按键，`match()` 与 `table` 不变。

## 兼容与迁移

- 本机数据不迁移：模型库格式不变，`removeModel` 等只是新的写入路径；外观偏好仍是 `flowerTheme` 的本机存储。
- 改动或删除的 DOM，需同步 Windows 脚本（实施时以 `grep` 为准）：

| 现状 | 改后 | 受影响脚本 |
| --- | --- | --- |
| `#settings-service`、`#settings-service-select`、`#settings-edit-service` | `#model-providers` 中的服务行与「⋯」 | `verify-model-suite`、`verify-model-presets`、`verify-windows`、`verify-management-pages` |
| `#settings-model-cards` 的卡片、`.catalog-model-select` | `#settings-model-cards .model-row[data-model]` | `verify-model-suite`、`verify-model-presets` |
| `#compaction-form`、`#compaction-auto`、`#compaction-threshold` | 开关 `#compaction-auto`（`role=switch`）、滑杆 `#compaction-threshold`，没有保存按钮 | `verify-diagnostics`、`verify-regenerate-shortcuts`、`verify-ux-tier2` |
| `input[name="mcp-mode"]` 的 `check()` | 分段里的同名单选，改为点 `label` | `verify-mcp-permissions` |
| MCP 详情的「停用」「删除」按钮 | 「⋯」菜单 | `verify-mcp-permissions` |
| 权限规则行的「删除」 | 悬停按钮加确认 | `verify-mcp-permissions`、`verify-ink-session` |
| `#extension-choose-workspace`、`#extension-detail-back`、`#extension-detail-toggle` 的文字 | 工作区标签、面包屑、开关的 `aria-checked` | `verify-management-pages`、`verify-local-skills` |
| 计划行的「立即执行」文字按钮 | ▶ 图标按钮 `[aria-label^="立即执行"]` | `verify-management-pages`、`verify-local-skills` |
| `#automation-time` 文本框 | 时、分下拉，隐藏输入仍在 | `verify-workbench-automation` |
| 代理「保存」 | 非手动时即改即存 | `verify-diagnostics`、`verify-model-reliability` |
| 外观「保存」「取消」 | 即改即存；离开时不再回滚 | `verify-management-pages`、`verify-windows` |

- `verify-diagnostics-windows.mjs:144` 在本批之前就失败（脚本按旧首发流程再点发送）。本批要用它，一并修正；用改动前的脚本对 `b3-candidate-6` 的失败记作既有漂移。

## 测试

- 单测：
  - `testing/model-library.test.mjs`：
    - `removeModel`：删当前模型时改用下一个，删最后一个时取前一个；只剩一个时拒绝；未知服务、未知模型被拒；不改变 `activeId`。
    - `removeService`：删当前服务时切到下一个；只剩一个时拒绝；被删服务的 `encryptedKey` 不再出现在写盘内容里。
    - `addModels`：跳过已有、去重；不改当前模型；服务原本没有模型时选第一个；空列表、超过 50 个、无效名称被拒。
    - `updateService`：编辑非当前服务后，`activeId` 不变；新建服务仍成为当前。
    - `publicService`：每个模型带 `context`。
  - 新增 `testing/model-icons.test.mjs`：原 9 家与新增 10 家各一例；带厂商前缀与大小写；`local-test`、`finance-assistant-v2` 为 `unknown`；`step-` 不误认 `stepwise-…`。
  - 新增 `testing/automation-schedule.test.mjs`：`nextRun` 覆盖每天在当前时刻之前、之后、恰好等于，以及每周跨周和跨月；`whenText` 覆盖今天、明天、7 天内、更远。
  - `testing/shortcuts.test.mjs`：`reference` 三组都有内容；按平台写出修饰键。
  - 新增 `testing/model-manage.test.mjs`，用 `desktop-harness.mjs` 与真实 preload：`deleteModel`、`deleteService`、`addModels` 写盘后 `state().modelServices` 随之变化；revision 过期与运行中都被拒绝。
- Windows：新增 `testing/verify-settings-pages-windows.mjs`（见 implement.md），并跑上表受影响的脚本与基线的 9 个脚本。

## 回滚

- Main 的变更只新增函数与 IPC，`updateService` 只多了一个条件，可以单独回退。渲染层的改动按页面分开提交前的工作区快照，必要时整体回退本批。
- 新增的 10 个图标不影响已有图标的匹配：新规则排在原规则之后，原 9 家的匹配结果不变。
