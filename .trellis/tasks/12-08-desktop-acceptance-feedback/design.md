# 技术设计：墨刻底座、会话区、审批与撤销

路径相对 `apps/desktop/workbench/`，行号为 `v2`（`c168ab6e`）。

## 1. 墨刻 token 与字体

### 现状

- `ui/tokens.css` 定义浅色 token 与 HarmonyOS Sans SC 的 `@font-face`；深色在 `ui/theme.css:1-16` 的 `:root[data-scheme="dark"]` 里覆盖同名 token。
- 强调色可由用户在外观设置里选（`ui/theme-preload.js:4-18`，预设 6 种，默认「花瓣紫」`#6c54b4`），运行时写到根元素的 `--accent`、`--accent-hover`、`--accent-tint`、`--on-accent`。
- 全部 CSS 约 7800 行，写死的颜色只有 106 处，圆角多为 `var(--radius)`（29 处），字号集中在 12px（87 处）与 13px（65 处），`box-shadow` 共 32 处。大部分界面已经走 token。

### 方案

- **保留现有 token 名，只换值**，未精修的界面自动跟随。
  - 浅色与深色值取自样式稿 `.dir-b`，以及它的深色变体（`research/style-mockup.html:99-160`）：
    - `--canvas`、`--sidebar`、`--surface`、`--wash`、`--hover` 改为中性灰阶；
    - `--ink`、`--muted`、`--line`、`--edge` 同步调整；
    - `--good`、`--danger`、`--warn` 换成样式稿的值。
  - 实现时逐对核对正文对比度不低于 4.5。
- **形状与层级**：
  - `--radius` 由 8px 改为 6px，`--radius-l` 由 14px 改为 8px，新增 `--radius-s: 4px`。
  - `--shadow` 改为 `none`，卡片与输入框不用阴影。
  - 新增 `--shadow-float`：只给悬浮在内容上的菜单、弹窗与提示用一层轻阴影，与样式稿的菜单一致。原先写死的浮层阴影都改用它。
- **新增 token**：
  - `--mono`：代码字体栈；
  - `--code-bg`、`--code-ink`、`--code-line`、`--code-muted`：墨色代码区，浅深主题都用深底；
  - `--warn-tint`、`--danger-tint`、`--good-tint`；
  - 字号阶梯 `--text-xs: 11px`、`--text-s: 12px`、`--text-m: 13px`、`--text-l: 14px`、`--text-xl: 16px`、`--text-2xl: 20px`。
  - 精修的组件改用阶梯，其余写死字号留给第 2～4 批。
- **强调色**：
  - 新增预设「花红」`#c8304f`，放在第一位，并设为默认值。
  - 外观设置里已保存过的强调色、成功色、危险色保持不变，不迁移用户的选择。
- **写死的阴影与颜色**：
  - 本批只清理基础组件与会话区文件中的写死值：`ui/components.css`、`style.css` 中会话区与侧栏会话行的部分、`ui/turn-changes.css`、`ui/theme.css` 的对话框。
  - 其余文件第 2～4 批再清理。
- **字体**：
  - 把 JetBrains Mono 2.304 官方发布包里的无连字版（`JetBrainsMonoNL-Regular.ttf`、`JetBrainsMonoNL-Bold.ttf`，各约 210KB）与 OFL 许可放进 `ui/fonts/`，在 `ui/tokens.css` 声明 `@font-face`。
  - 用无连字版是因为默认版会把 `=>`、`!=` 画成箭头与不等号，与复制出的原文不一致。不用 fontsource 子集：子集缺少制表符（├──），目录树会回退到全角中文字体而错位。
  - `--mono` 依次回退：`"JetBrains Mono"`、`"HarmonyOS Sans SC"`、`Consolas`、`monospace`；中文落到 HarmonyOS。
  - 来源：GitHub 发布包 `JetBrainsMono-2.304.zip`（sha256 `6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf`），不加运行时依赖。
  - `scripts/package-windows.mjs:234` 已经把 HarmonyOS 的许可复制到安装目录，JetBrains Mono 的许可照此处理。macOS 包里许可随 `ui/fonts/` 进应用，与 HarmonyOS 一致，不另外复制。
  - `ui/` 整目录随应用打包，字体文件不需要另配。
- **CSP**：字体走本地相对路径，不需要放开 `font-src`。

## 2. 基础组件

本批统一以下组件，选择器位置实现时按文件逐个替换，不新增组件库：

- **按钮**：`.button` 及 primary、secondary、文字按钮。主按钮用强调色底；新增 `.danger-action`，用于撤销变更、切到完全访问等不可撤回的确认。
- **弹出菜单与 popover**：如 `#write-mode-picker`、侧栏菜单、排序菜单。细线边框、`--surface` 底，去掉阴影；菜单项悬停用 `--hover`。
- **对话框**：`.flower-settings` 圆角由 16px 改为 `--radius-l`，去掉 `box-shadow`。
- **Toast**：`ui/toast.js` 已支持一个操作按钮（`ui/toast.js:37`）。样式改为墨刻，操作按钮用强调色文字。
- **徽标、芯片**：`--radius-s`，用语义浅底（`--warn-tint` 等）。

## 3. 回复区

- **代码块**（`ui/markdown.js:180-186`，`ui/components.css:591-640`）：
  - `.code-block` 设 `color-scheme: dark`，配 `--code-bg`、`--code-ink`、`--code-line`。
  - 高亮配色 `ui/code-highlight.css` 全部用 `light-dark()`，代码块内会自动取深色那组，不改高亮文件。
  - 标题栏左侧显示语言名（无语言时显示「文本」），右侧「复制」带图标，复制后短暂显示「已复制」。
  - 代码与行内代码都用 `--mono`。
- **行内代码**：透明底、细线边框、`--radius-s`，前景用 `--ink`。
- **表格**：表头用 `--wash` 底，行线 `--line`，外框沿用细线圆角。
- **公式**：只跟随前景色，不改 KaTeX。
- **导出与「复制为图片」不变**：`conversation-export.mjs` 与 `ui/markdown-syntax.mjs` 的配色是给外部阅读的，本批不改。

## 4. 审批卡与「记住」规则（D1）

### 现状

- 审批由 `main.mjs:1046-1093` 的 `authorizeTool` 发起：
  - 先经 `permissionDecision`（`main.mjs:924-938`）调用 `evaluatePermission`（`permissions.mjs:158-175`）裁决；结果为 `ask` 时生成审批卡数据，放进 `approvals`。
- `remember`（`main.mjs:1056-1059`）对两类请求为 `false`，审批卡只给「仅本次」：
  - 有工作区外路径的请求（文件读写）；
  - 复合命令。
- 命令请求没有 `paths`，「工作区外」只对文件读写生效（`main.mjs:873-896`）。
- 规则结构（`permission-rules.mjs:18-30`）只支持三种：
  - 命令前缀 `{prefix: [...]}`；
  - MCP `{server, tool}`；
  - 工作区写入 `{scope: "workspace"}`。
- 允许规则不匹配复合命令（`permissions.mjs:144`）。
- 工作区外判断在允许规则之前（`permissions.mjs:169`）。

### 规则扩展

- 新增两种匹配：
  - **完整命令**：`{category: "command", match: {command: "<全文>"}}`。全文与请求一字不差才命中，复合命令也可以用。上限与请求相同，16000 字。
  - **固定位置**：`{category: "read" | "write", match: {path: "<绝对路径>"}}`。请求的每个路径都与规则相同才命中；Windows 下比较前统一分隔符并忽略大小写。
- `normalizeRule` 接受这两种形状。`matchesRule` 遇到 `match.command` 按全等比较，遇到 `match.path` 按路径比较；拒绝规则仍只按前缀，规则页只添加拒绝前缀，这一点不变。
- `evaluatePermission` 的顺序改为：
  1. 凭据；
  2. 拒绝规则；
  3. 只读；
  4. 工作区外——全部工作区外路径都被固定位置的会话允许或规则覆盖时，返回 `allow`（原因 `session` 或 `rule`），否则 `ask`；
  5. 允许规则；
  6. 档位默认值。

### 记住什么

`rememberedRule(request, prefixLength)` 改为：

| 请求 | 记住的规则 |
| --- | --- |
| 简单命令 | 前缀，词数由卡片上的选项决定（不变） |
| 复合命令 | 完整命令 |
| 工作区外的读写 | 固定位置 |
| 工作区内写入 | `scope: workspace`（不变） |
| MCP | 服务与工具（不变） |

- `remember` 恒为 `true`。下发的审批卡数据新增 `match`（`prefix` / `command` / `path` / `workspace` / `tool`）供界面写说明；工作区外的路径照旧以 `file` 展示。
- `decide-approval`（`main.mjs:1663-1697`）不变，仍只接受 `prefixLength` 一个参数，界面无法传入任意规则内容。

### 规则页

- 「设置 → 权限规则」（`ui/tool-settings.js`）的列表要能显示新规则：
  - 「完整命令」显示首行并截断，悬停看全文；
  - 「固定位置」显示路径。
- 删除沿用规则 ID。

### 兼容

- 规则文件 `schemaVersion` 仍为 1；旧规则全部照常读取。
- 降级到旧版本时，旧版 `normalizeRule` 不认识新形状，会把规则文件判为无法读取（`permission-rules.mjs:69-70`），降级期间按询问处理，见风险。

### 审批卡界面（按样式稿第二段）

`index.html:231-251` 与 `renderer.js:1601-1660` 改为：

- **头部**：图标、标题（如「允许运行这条命令？」），副标题「当前权限「自动编辑」下，命令需要你确认」。
- **明细**：
  - 工作区；
  - 文件类请求显示「涉及位置」，工作区外用 `--warn-tint` 芯片标出；
  - 命令全文用墨色等宽块；
  - 写入预览沿用 diff 块。
- **记住这次选择**：三张单选卡「仅这一次 / 本会话内 / 始终」，各带一行说明。
  - 简单命令在非「仅这一次」时显示前缀芯片（前 1～4 个词），取代原来的下拉框 `#approval-prefix`。
  - 下方一行规则说明，例如「本会话内，以「npm run」开头的命令自动允许；关闭会话后失效。」「此工作区内，完整命令一字不差时自动允许；保存到「设置 → 权限规则」，可随时删除。」
- **底部**：
  - 左侧「取消任务」（子代理为「停止子代理」）；
  - 右侧「拒绝」与主按钮，主按钮文字随选择变为「允许一次 / 本会话允许 / 始终允许」。
- 保留「命令获批后能做什么不受 Flower 限制，它造成的文件改动不能撤销。」与「还有 N 项待批准」。
- 命令不推断「涉及位置」：命令里的路径要靠猜，可能误导，只在文件类请求上显示。

## 5. 运行中切换权限（D2）

- `set-write-mode`（`main.mjs:1637-1661`）去掉 `sessionBusy` 与 `subagentsBusy` 两条拒绝。
  - 档位本来就在每次工具调用时从 `owner.writeMode` 读取（`permissionDecision`），子代理也按父会话读取，所以改完从下一个操作起生效，正在运行的命令不受影响。
- 保存成功后，重新判断该会话（含其子代理）等待中的审批：
  - 对 `approvals` 中 `prompt.session === session` 的每一项再跑一次 `permissionDecision(owner, entry.request)`；
  - 结果不是 `ask` 就用该结果结束等待：`allow` 放行，`read` 按只读拒绝，`deny` 拒绝；
  - 调用方收到 `read` 时已有只读提示（如 `main.mjs:991`），模型会看到「当前会话为只读」。
- 这条通用规则在样式稿的命令场景下即「完全访问自动允许、只读自动拒绝、其余档位继续等待」。
  - 另有一种情况：从「请求批准」切到「自动编辑」时，等待中的工作区内文件改动也会自动允许，这正是「自动编辑」的含义；命令仍继续等待。
- `state().writeModeBusy` 仍保留，供「重新回答」的禁用说明使用（`renderer.js:766`），权限菜单不再读取它。

### 权限菜单界面（按样式稿第二段）

- `#write-mode-picker`（`index.html:799` 起）改为：
  - 菜单头「本会话权限」，下面一行说明「任务运行中也能切换，从下一个操作起生效。」；有等待批准的请求时追加「等你批准的 N 个请求会按新权限重新判断。」
  - 四个 `menuitemradio`：图标、名称、一句说明、选中勾。
- 选「完全访问」时不立即切换，在菜单底部展开确认区：「完全访问会自动允许所有操作，包括删除文件和工作区外的命令。确认切换？」，配「取消」和「切换到完全访问」。确认后再调用 `setWriteMode`。
- 切换成功后提示「已切换到「X」，从下一个操作起生效」；去掉 `#write-mode-busy` 与按钮禁用。
- 输入区的档位芯片按样式稿重画：图标、名称、下拉箭头，展开时用强调色描边。

## 6. 输入区

- 只改样式：
  - 外框细线、`--radius-l`、无阴影；
  - 发送按钮与工具按钮统一为墨刻按钮；
  - 附件芯片用 `--radius-s`。
- 结构与行为不变。

## 7. 文件变更卡片与撤销（D6）

### 现状

- 撤销入口 `undo-turn-changes`（`main.mjs:2695-2725`）用原生 `dialog.showMessageBox` 确认，再调用 `undoTurnChanges`。
- 逐文件撤销（`turn-changes.mjs:286-312`）在工作区根建 `.flower-撤销-<uuid>/`：
  - 修改过的文件先把当前内容写进恢复目录，再写回快照；
  - 新建的文件移入恢复目录，跨盘时 `EXDEV` 已回退为复制加删除（`turn-changes.mjs:226-233`）。
  - 账本的 `recovery` 字段记工作区相对路径。
- 分析产物文件夹的整组撤销（`workspace.mjs:1050-1088`）同样在工作区内建恢复目录，靠同盘 `rename` 保证整组原子移动。
- 变更卡片在 `ui/turn-changes.js:85-110` 显示「恢复位置：<相对路径>」。
- 修订流程（`main.mjs:2839`、`:2922`）也调用 `undoTurnChanges`，它们有自己的确认。

### 恢复位置

- 逐文件撤销的恢复目录改到 Main 资料目录下的 `撤销恢复/<YYYYMMDD-HHmmss>-<8 位随机>/`：
  - 工作区内文件保持相对路径；
  - 工作区外的仍放在 `工作区外/<文件名>`。
- 恢复根目录由 `turn-changes.mjs` 的 `recoveryRoot(directory)` 从会话存储目录推出：`<资料目录>/sessions` 的同级 `撤销恢复`。调用方签名不变；测试夹具同样按 `<临时根>/sessions` 布局，各测试的恢复目录互不干扰。
- 列表与撤销结果的每个文件带 `recoveryPath`（绝对路径），在恢复根下的还带 `recovery`（本次撤销的目录）。
- 账本 `recovery` 新记录写绝对路径。
  - 旧记录是工作区相对路径，读取时按工作区根解析，状态判断不受影响（`inspectFileChange` 只用它判断已撤销）。
  - 已留在工作区里的旧 `.flower-撤销-*` 不迁移、不删除，共用遍历器照旧跳过它们（规范 `workbench-contracts.md:752`）。
- 工作区可能在 WSL（UNC 路径），而资料目录在 Windows 本机：
  - 修改过的文件本来就是写副本，不受影响；
  - 新建的文件 `rename` 会得到 `EXDEV`，走已有的复制加删除分支。
- **分析产物文件夹不改**：整组撤销依赖同盘原子 `rename` 与目录身份核对，改到资料目录要重写为复制、核对、删除。它只出现在「生成文件」类请求中，这类撤销仍留在工作区，见 Non-Goals。

### 卡片内确认

- 撤销按钮点击后，卡片内展开确认区，取代 Main 的原生对话框：
  - 「撤销本轮的文件变更？将删除 N 个新建的文件，还原 M 个修改过的文件；之后又被修改的文件会保留。」
  - N 与 M 来自 `turn-changes` 列表的 `kind`（`create` / `edit`）。
  - 配「取消」与危险色的「撤销变更」。
- 逐个撤销（单文件按钮）同样走卡片内确认。
- Main 的 `undo-turn-changes` 去掉 `dialog.showMessageBox`：渲染层确认后才调用。参数校验、只读与运行中拒绝保持不变。

### 结果

- 撤销完成后，卡片顶部显示结果条：
  - 「已撤销 K 个文件，撤销前的内容保存在 <恢复目录>」；
  - 配「打开恢复位置」「复制路径」。
- 新增 IPC `turn-recovery(session, requestId, location, operation)`，`operation` 为 `open` 或 `copy`：
  - Main 重新列出该请求的变更，`location` 必须等于其中某个文件的 `recovery`，且直接位于恢复根下，否则报「恢复位置无效。」；
  - 分别调用 `shell.openPath` 或 `clipboard.writeText`。
  - 渲染层传来的路径只用于比对，无法借此打开任意位置。
- 每个文件行的「恢复位置」改为显示恢复目录内的相对路径，悬停看完整路径。

## 8. 侧栏会话行与已归档入口（D5）

- **会话行样式**按样式稿第三段重画：
  - 选中行 `--surface` 底，左侧 2px 强调色条；
  - 未读点、待批准徽标用语义浅底；
  - 免打扰与已归档的标记用 `--muted`。
  - DOM 不变，只改 `style.css` 与 `ui/components.css` 的相关规则。
- **列表底部新增「已归档（N）」入口**：
  - 只在有已归档会话、且当前不是搜索或已归档筛选时显示；
  - 点击设置状态筛选为 `archived`（复用 `matchingSessions` 的现有分支，`renderer.js:804-820`）；
  - 列表顶部出现「已归档 · 返回」条，「返回」清除该筛选。
- **归档提示**（`renderer.js:158-162`）：文案改为「已归档「<名称>」」，带 Toast 操作「撤销」，点击调用 `manageSidebar(type, key, "archive", false)`。
- 空列表提示（`renderer.js:922`）改为指向底部入口。

## 9. Ctrl+, 打开设置（A）

- 根因：输入法吃掉了 Ctrl+, 的 `keydown`，`keyup` 照常送达（见 PRD Background A）。
- `ui/shortcuts.js` 增加一个函数，供 `renderer.js` 注册 `keyup` 监听，用来补发按下被吃掉的快捷键：
  - `keydown` 命中快捷键时，记下这次按键的 `code`；
  - `keyup` 时，如果同一 `code` 的按下没被记下，且按键与修饰键满足 `match` 的条件（Ctrl 或 Cmd 仍按住），就按命中处理；
  - 之后清除记录。
- 只补发表中的 6 个快捷键。打开对话框、输入法组字时与原规则一样不触发。
- 先松开 Ctrl 再松开逗号时，`keyup` 不带 Ctrl，不补发：这时无法区分是不是快捷键，宁可不触发。
- 不改快捷键表与 `openModelSettings` 的行为，已在设置页时再按不关闭。

## 10. 规范与测试的影响

- `.trellis/spec/flower-desktop/frontend/workbench-contracts.md` 要更新的地方：
  - 撤销恢复目录（`:749`）；
  - 忙碌约束里「改写入权限」一条（`:534`）；
  - 审批与规则匹配的相关场景；
  - Update-Spec 阶段按实际改动写入。
- 单测：
  - `testing/file-tools.test.mjs:214-246` 断言恢复目录在工作区内，改为资料目录；
  - 权限相关单测补新规则形状与工作区外放行；
  - 快捷键单测补 `keyup` 补发。
- Windows 脚本：
  - `testing/verify-windows.mjs:245-270`、`:389-394` 断言旧配色，更新为墨刻值；
  - `verify-write-permission-windows.mjs` 中审批卡与权限菜单的选择器随界面改动；
  - 它在基线上已有的 `:141`、`:272` 失败一并修好，因为这两处正好落在本批改动的权限菜单上。
