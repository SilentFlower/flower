# Desktop 视觉升级第 4 批验收（设置与管理页）

## 候选包

- `b4-candidate-4`（Check-All 修复后的最终包）：同一命令输出到 `/mnt/d/FlowerSidebar-QA/b4-candidate-4`，ASAR SHA-256 `607d68e3410cd88897f9cc8076772e88bf6bd174b92fbf03fc2ef5965e24c3d0`（180,672,465 字节）。相对 `b4-candidate-3` 只含下节「Check-All 修复」的 6 项改动；补了断言的新脚本与受影响回归在它上面重跑，见该节。
- `b4-candidate-3`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/b4-candidate-3 --version 0.1.12`，ASAR SHA-256 `3a729f127b2d65daeab82473339fb630fb1488998aafea7733ea37a73270a627`（180,669,872 字节，较 `b3-candidate-6` 增加约 88 KB，主要是 10 个厂商图标）。版本号 0.1.12 仅用于本地验收。相对 `b4-candidate-2` 只删了两条已无元素的锚点样式（`#settings-service`），并去掉模型选择器服务下拉不再用到的「添加服务」参数；新脚本、`verify-model-reliability-windows.mjs`、`verify-workbench-visual-windows.mjs`、`verify-model-suite-windows.mjs` 在它上面重跑（`b4f1-*`）。
- `b4-candidate-2`：ASAR SHA-256 `bdf4d248bc5055dd8561e0c7e76e80b872bea02fa76499694bb499443dd9be5a`，下文其余回归在它上面运行。
- 过程中的候选包：`b4-candidate-1` 上新脚本第 10 步发现「添加拒绝规则」的内容输入框比两个下拉高 2px（输入框内边距撑高），改为同高后打 `b4-candidate-2`。
- 运行方式：私有桌面运行器 `D:\FlowerDesktop-UX-tier1\flower-ui-private-desktop.py`；Playwright 取自 `D:\FlowerDesktop-UX-tier1\automation`；脚本副本在 `D:\FlowerSidebar-QA\testing`，改动前的脚本副本在 `D:\FlowerSidebar-QA\testing-head`。
- 回归基线：改动前在 `b3-candidate-6` 上跑 9 个设置与管理页相关脚本，7 个通过（`D:\FlowerSidebar-QA\b4base-*`）。

## 既有漂移

- `verify-diagnostics-windows.mjs:144`：改动前的脚本在 `b3-candidate-6` 上失败。脚本选定目录后又按了一次发送，而没有模型时首发流程已直接进入模型设置（见 `windows-verification.md`「首发时选目录后再按一次发送」）。本批要用这个脚本，删掉多余的发送后通过。
- `verify-model-reliability-windows.mjs:229`：同一种首发漂移。改动前的脚本（`testing-head`，第 227 行）在 `b3-candidate-6` 上同样失败（`b4h1-reliability`）；删掉多余的发送后在 `b4-candidate-3` 上重跑。
- `verify-ux-tier3-windows.mjs:379`「非 Git 工作区撤销」：改动前的脚本在 `b3-candidate-6` 上等待「已撤销」超时；本批未改这个脚本的相关步骤，在 `b4-candidate-2` 上同一处同样失败，记为既有漂移，修脚本另行处理。

## 验收标准逐条对应

证据目录前缀为 `D:\FlowerSidebar-QA\`。除特别注明外，证据来自新脚本 `verify-settings-pages-windows.mjs` 在 `b4-candidate-3` 上的运行（`b4f1-settings`，17 步全部通过；在 `b4-candidate-2` 上同样 17 步通过，`b4n2-settings`）。

| 验收标准 | Windows 证据 |
| --- | --- |
| 设置时侧栏只有返回与栏目；返回后恢复；自动化与技能页仍是会话侧栏 | 进入设置后 `#sidebar-settings` 可见、`#sidebar-main` 与 `#theme-open` 隐藏，8 个栏目，返回按钮在设置侧栏里（截图 `01-设置侧栏.png`）；折叠侧栏后栏目文字隐藏、8 个图标可见（`01b-设置侧栏-折叠.png`）；返回后会话侧栏恢复；自动化页会话侧栏可见，返回按钮在 `.management-top` |
| 标题与栏目同名；子页有面包屑；页内没有「返回列表」 | 8 个栏目的页头标题与栏目文字相同；页面上没有「返回列表」。面包屑：编辑服务商为「模型与服务商 › 编辑「本机模型」」，MCP 添加为「MCP › 添加服务」，计划表单为「自动化 › 新建计划」，技能详情为「技能与扩展 › 提取核对项」，点前一级回到列表 |
| 没有系统蓝色的单选、复选框；输入框聚焦为强调色描边 | 单选全部改为 `.settings-segmented`（模型推理档位、MCP 添加方式、计划频率、代理）；剩下的复选框由 `:root { accent-color: var(--accent) }` 跟随强调色；`textarea:focus-visible` 与输入框同为 2px `--focus` 描边。截图 `07-外观-深色.png`、`08-全局指令.png`、`11b-自动化-表单.png` |
| 即改即存，重启后保持 | 自动压缩关、阈值 90%，外观深色、强调色 `#2e6fdb`，代理「不使用代理」：重启后都保持。MCP 列表开关停用后状态为「已停用」，计划行开关暂停后写「已暂停」，技能详情开关切换后主操作随之停用 |
| 离开确认 | 全局指令改过后点「外观」弹出「放弃未保存的修改？」，选「取消」留在全局指令且文字仍在。`verify-management-pages-windows.mjs` 另核对编辑服务商后按 Esc 与切换栏目的确认（`b4r2-management-pages`）；`verify-model-presets-windows.mjs` 核对编辑模型改过档位后 Esc 先确认（`b4r2-model-presets`）；`verify-workbench-visual-windows.mjs` 核对计划表单 Esc 先确认 |
| 删除与卸载在确认后才执行 | 删除模型、删除服务商（文案「会同时删除它的模型和已保存的 Key。」，取消后仍在）、删除允许规则（「下次同类操作会重新询问。」，取消后仍在）、MCP 删除服务、技能卸载都先弹确认，确认按钮为 `.danger-action` |
| 服务商列表、设为当前、编辑非当前服务商后当前不变 | 两个服务商行，当前的标「当前」并写「4 个模型 · 无 Key」；「设为当前」切到公司网关；编辑本机模型改名保存后，当前仍为公司网关（截图 `03-服务商列表.png`） |
| 模型行、删除当前模型、只剩一个时停用 | 模型行写「上下文… · 推理 推荐」；点 `glm-4.6` 行设为当前；删除它后改用 `qwen-max`；只剩一个时「删除模型」停用，提示「至少保留一个模型。」 |
| 删除当前服务商后切换，Key 不再保存 | 删除当前的公司网关后切到本机模型，`model.json` 不再含其地址。Key 一并删除：见 Linux 单测 `model-library.test.mjs` 与 `model-manage.test.mjs` |
| 添加模型：已添加的停用，多选后当前不变 | 读出的 `local-test`、`gpt-4.1` 标「已添加」并停用；单选 `qwen-max` 时显示上下文与推理档位；多选 `doubao-seed-1.6`、`ernie-4.5-turbo` 后提示批量规则、按钮为「添加 2 个模型」，保存后当前模型不变（截图 `05-添加模型-多选.png`） |
| 外观预览、十六进制颜色 | 预览有墨色代码块与 3 个状态标签；输入 `#2E6FDB` 回车后 `--accent` 改变并保存；输入 `#12` 时恢复为 `#2E6FDB` 并提示「请输入 #RRGGBB」（截图 `07-外观-深色.png`） |
| FLOWER.md 四种情况 | 依次为「已读取 FLOWER.md」（有「在右栏打开」）、删除后「没有 FLOWER.md」、只含空白「是空的」、8001 字「超过 8000 字」（截图 `08-全局指令.png`） |
| MCP 列表开关、详情、添加方式分段 | 添加方式点「本机命令」后出现命令字段；连接后标题旁标签为「已连接…」，详情各项分行（截图 `09-MCP-详情.png`）；列表开关停用后标签为「已停用」，详情「⋯」删除先确认（截图 `09b-MCP-列表.png`）。`verify-mcp-permissions-windows.mjs` 用分段添加 stdio 服务、连接与工具列表通过（`b4r1-mcp-permissions`） |
| 权限规则分组、一行表单、默认工作区 | 经审批卡「始终」得到一条允许规则，表单添加一条拒绝规则后，分组标题为「允许 1」「拒绝 1」；表单工作区默认为当前会话的工作区，工作区、类别、内容三个控件竖直中心对齐（截图 `10-权限规则.png`）。`verify-ink-session-windows.mjs` 核对完整命令规则的删除确认 |
| 计划行 ▶、下次与上次；执行记录按日分组 | 计划行有「立即执行 每日待办」图标按钮、没有文字「立即执行」；点后离开管理页并在右栏打开执行；完成后第二行为「每天 09:00 · 下次 … · 上次 今天 … 已完成」；开关暂停后写「已暂停」；执行记录第一组为「今天」（截图 `11-自动化.png`） |
| 计划表单：时分下拉、星期按钮、下次执行预览 | 频率选「每周」后出现星期按钮，选周三；时、分为两个主题下拉；底部「下次执行：…」（截图 `11b-自动化-表单.png`）。`verify-workbench-automation-windows.mjs` 用时分下拉建一分钟后的计划并按时执行（`b4r1-workbench-automation`） |
| 技能与扩展：文字页签与数量、工作区标签 | 页签为「全部2」「技能1」「扩展1」；工作区标签菜单列出已有工作区与「选择其他文件夹…」。`verify-management-pages-windows.mjs` 核对没有工作区时标签写「选择工作区」、经菜单切到「隔离工作区」后列表重置（`b4r2-management-pages`） |
| 技能详情开关与「⋯」卸载；格式与示例在导入菜单 | 详情开关为 `role=switch`；「⋯」卸载先确认；导入菜单「查看格式与示例」打开对话框，含 `name: weekly-report` 示例（截图 `12-格式与示例.png`）。`verify-local-skills-windows.mjs` 经开关停用、「⋯」卸载通过（`b4r2-local-skills`） |
| 诊断、应用更新、快捷键 | 选「不使用代理」立即保存、没有地址行；选「手动」出现地址行；日志目录行为 JetBrains Mono（截图 `13-诊断.png`）。应用更新为设置行，版本写「Flower Desktop …」。快捷键分「全局」「输入框」「右栏」三组，Ctrl+/ 帮助对话框的清单与设置页相同。`verify-diagnostics-windows.mjs` 核对阈值滑杆、开关、代理即改即存与重启保持（`b4r1-diagnostics`） |
| 厂商图标 | `doubao-seed-1.6` 为 `doubao-color.svg`，`ernie-4.5-turbo` 为 `wenxin-color.svg`，`finance-assistant-v2` 为 `unknown.svg`，图片都已加载。深色下 10 个新图标的核对见下节 |
| 浅色、深色与 660 宽可读，无 CSP 拦截与页面错误 | 深色 660 宽下 8 个设置栏目与自动化、技能页 `scrollWidth <= clientWidth`（截图 `15-660深色-*.png`）；全程主文档 `securitypolicyviolation` 与 `pageerror` 均为空 |

## 深色下的新图标

- 10 个新图标都是彩色版。在 Linux 浏览器夹具的深色主题下把 19 个厂商图标与灰色芯片并排渲染核对：豆包、文心、混元、MiniMax、阶跃星辰、百川、Llama、讯飞星火清晰；Gemma 的蓝色渐变偏暗但可辨认。Windows 深色截图 `15-660深色-models.png` 中豆包、文心与原有图标一致。
- 零一万物的字形是黑色（SVG 用 `currentColor`，作为图片时取黑色），深色下看不清；`style.css` 对它加 `filter: invert(1) hue-rotate(180deg)`，反色后绿点仍为绿色。原有 openai、grok、moonshot 的反色不变。

## Linux

- `cd apps/desktop && npm test`：全部通过（Windows 专用 2 项跳过）。新增与改动的单测：
  - `testing/model-library.test.mjs`：
    - `removeModel`：删非当前服务的当前模型改用下一个，删最后一个取前一个，删非当前模型不改选择；只剩一个时拒绝；未知服务、未知模型被拒；当前服务不变。
    - `removeService`：删当前服务切到下一个，删最后一个取前一个，删非当前不改；写盘后不含被删服务的加密 Key 与地址；只剩一个时拒绝。
    - `addModels`：跳过已有、去重、去首尾空白；不改当前模型；服务原本没有模型时选第一个；空列表、超过 50 个、控制字符、非数组被拒。
    - `updateService`：编辑非当前服务后 `activeId` 不变；新建服务仍成为当前。
    - `publicService`：每个模型带 `context`（`catalog` / `custom` / `fallback`）。
  - `testing/model-manage.test.mjs`：经真实 preload 与 Main 的 `deleteModel`、`deleteService`、`addModels` 写盘与状态变化；过期版本与运行中都被拒。
  - `testing/model-icons.test.mjs`：原 9 家与新增 10 家、带厂商前缀与大小写；`local-test`、`finance-assistant-v2`、`stepwise-planner`、`yimi-1` 为 `unknown`；Gemini 不被 Gemma 规则吞掉。
  - `testing/automation-schedule.test.mjs`：`nextRun` 每天在当前时刻之前、之后、恰好等于（与 Main 的到期判断一致，顺延一天）、跨年；每周本周之内、跨周、跨月；`whenText` 今天、明天、昨天、7 天内、更远；`dayLabel` 今天、昨天与日期加星期。
  - `testing/shortcuts.test.mjs`：三组都有内容；Windows 写 Ctrl、Alt、Enter，macOS 写 ⌘、⌥，带修饰键的 Enter 写 Return。
- `npx biome check apps/desktop`、`git diff --check` 通过；根目录 `npm run build` 后 `npm run typecheck` 通过。
- 浏览器夹具：用桌面 harness 导出的真实状态在 Linux Chrome 中逐页核对浅色、深色与 660 宽排版，以及外观的十六进制输入、全局指令的四种文案与离开确认、MCP 与权限规则、自动化与技能页的交互，无页面错误。

## Check-All 修复

首轮 Check-All（full）报告 6 项 P2：CHK-001 至 CHK-004、FBK-001、FBK-002，已全部修复。

| 问题 | 修复 | 验证 |
| --- | --- | --- |
| CHK-001 代理「手动」地址与添加拒绝规则没有离开确认 | 诊断页登记 `guard("diagnostics")`：选了「手动」且地址与已保存值不同（含刚从其他方式切到手动）时算未保存；权限页登记 `guard("permissions")`：添加拒绝规则表单与打开时不同即算未保存，「取消」收起后不再询问 | 夹具：填地址后切栏目弹确认，取消后留在诊断且地址仍在，切回原方式后不再询问；规则表单未改动不询问、填写后询问、「取消」后不询问。Windows 第 10、13 步新增同样断言 |
| CHK-002 即改即存的保存提示不一致 | 统一为本页状态行原位提示「已保存，…」（design.md S5 同步改为原位提示，不用 Toast：已有 8 个 Windows 脚本按原位提示断言）；MCP 开关改为「已保存，「名称」已启用/已停用。」，计划开关补「已保存，「名称」已启用/已暂停。」，技能详情开关补「已保存，「名称」已启用/已停用。」 | 夹具三处提示均出现；Windows 第 9b、11、12 步断言 MCP、计划、技能的提示 |
| CHK-003 设置栏目里 Ctrl+K 无反应 | `renderer.js` 的 `search` 快捷键在设置栏目时先 `management.leave(false)`，离开后再聚焦搜索；有未保存修改时走离开确认，取消则不聚焦 | 夹具：全局指令有修改时 Ctrl+K 弹确认、取消后留在原页；无修改时回到工作台且焦点在搜索框。Windows 第 13 步在快捷键栏目按 Ctrl+K 后 `data-management` 为空、焦点在 `#session-search` |
| CHK-004 MCP 编辑页残留详情页的失败原因 | `setHeading` 换子页时总是清空 `#mcp-detail-error`，详情页之后重新写入 | 夹具：连接失败的服务详情显示原因，进入编辑后为空，取消回到详情后原因恢复 |
| FBK-001 切换失败后「已放弃」标记未复位 | `management.release(step)` 包住整次切换：确认放弃后执行 `step`，结束或失败都在 `finally` 复位；`goToConversation` 与前进、后退改为把选会话与离开放进 `step` | 夹具：计划表单有修改时点会话、选「放弃」，`selectSession` 抛错后留在自动化页；再改表单并切到技能页，确认框再次出现 |
| FBK-002 代理即改即存失败后选项停在新值 | `saveProxy` 失败且不是「手动」时，选项恢复为实际生效的方式并同步地址行；「手动」地址保存失败仍留在地址行修改 | 夹具：`saveProxy` 抛错后显示错误，选项回到「跟随系统」 |

- Linux：`npm test` 274 通过、2 跳过。修复后第一次运行有 1 项失败，未保存输出；随后连续 3 次完整运行全部通过，没有复现。`npx biome check apps/desktop` 与 `git diff --check` 通过。
- 浏览器夹具：`/tmp/b4fix/repair.mjs` 按上表逐项核对，无页面错误。
- Windows（`b4-candidate-4`）：
  - `verify-settings-pages-windows.mjs` 补了上表断言后 17 步全部通过（`b4r1-settings`）；
  - `verify-windows.mjs` 通过（`b4r1-main`，覆盖前进、后退与设置后的 Ctrl+K）；
  - `verify-model-reliability-windows.mjs` 通过（`b4r1-reliability`）；`verify-management-pages`、`verify-mcp-permissions`、`verify-diagnostics`、`verify-workbench-automation`、`verify-local-skills` 全部通过（`b4x1-*`）。首次运行误用了已存在的前缀 `b4r1`，这 5 个脚本因证据目录已存在（`EEXIST`）未开始测试，原有证据没有被覆盖，只有运行日志 `b4r1.log` 被新运行替换；改用 `b4x1` 重跑。

## Windows 回归

| 脚本 | 候选包 | 结果 | 证据目录 |
| --- | --- | --- | --- |
| `verify-settings-pages-windows.mjs`（新） | 4、3、2 | 通过（17 步；候选包 4 上含 Check-All 修复的新增断言） | `b4r1-settings`、`b4f1-settings`、`b4n2-settings` |
| `verify-management-pages-windows.mjs` | 4、2 | 通过（候选包 2 首轮开关断言早于重绘，改为等主操作停用后重跑） | `b4x1-management-pages`、`b4r2-management-pages` |
| `verify-mcp-permissions-windows.mjs` | 4、2 | 通过 | `b4x1-mcp-permissions`、`b4r1-mcp-permissions` |
| `verify-diagnostics-windows.mjs` | 4、2 | 通过（已修既有首发漂移） | `b4x1-diagnostics`、`b4r1-diagnostics` |
| `verify-workbench-automation-windows.mjs` | 4、2 | 通过 | `b4x1-workbench-automation`、`b4r1-workbench-automation` |
| `verify-local-skills-windows.mjs` | 4、2 | 通过（候选包 2 同上开关时序，重跑） | `b4x1-local-skills`、`b4r2-local-skills` |
| `verify-model-presets-windows.mjs` | 2 | 通过（首轮逐字比较模型记录，现去掉新增的 `context` 再比较） | `b4r2-model-presets` |
| `verify-model-suite-windows.mjs` | 3、2 | 通过 | `b4f1-model-suite`、`b4r1-model-suite` |
| `verify-first-session-windows.mjs` | 2 | 通过 | `b4r1-first-session` |
| `verify-ux-tier3-windows.mjs` | 2 | 第 379 行失败，既有漂移（见上） | `b4r1-ux-tier3` |
| `verify-windows.mjs` | 4、2 | 通过 | `b4r1-main`、`b4a1-main` |
| `verify-model-reliability-windows.mjs` | 4、3 | 通过（已修既有首发漂移） | `b4r1-reliability`、`b4f1-reliability` |
| `verify-regenerate-shortcuts-windows.mjs` | 2 | 通过 | `b4a1-regenerate` |
| `verify-ux-tier2-windows.mjs` | 2 | 通过 | `b4a1-tier2` |
| `verify-ink-session-windows.mjs` | 2 | 通过 | `b4a1-ink` |
| `verify-markdown-windows.mjs` | 2 | 通过 | `b4a1-markdown` |
| `verify-write-permission-windows.mjs` | 2 | 通过 | `b4a1-write` |
| `verify-workbench-visual-windows.mjs` | 3 | 通过（脚本原以为技能页已选工作区，改为点空状态的「查看格式与示例」） | `b4f1-visual` |
| `verify-sidebar-home-windows.mjs` | 2 | 通过 | `b4a1-home` |
| `verify-sidebar-sessions-windows.mjs` | 2 | 通过 | `b4a1-sessions` |
| `verify-right-panel-windows.mjs` | 2 | 通过 | `b4a1-panel` |
| `verify-offline-windows.mjs` | 2 | 通过 | `b4a1-offline` |
| `verify-title-windows.mjs` | 2 | 通过 | `b4a1-title` |
| `verify-ux-tier1-windows.mjs` | 2 | 通过 | `b4a1-tier1` |

脚本同步要点（对应 design.md「兼容与迁移」）：

- 服务商下拉与「编辑服务」按钮改为服务商行的「设为当前」与「⋯ › 编辑」；模型卡的「编辑模型：…」改为「模型操作：…」菜单；添加模型时已添加的标签名为「模型名，已添加」且停用。
- 自动压缩：开关读 `aria-checked`，阈值滑杆用 Home、End 键；没有保存按钮。
- 外观：没有保存与取消，改动立即保存，离开不回滚；十六进制输入框回车保存。
- 代理：「跟随系统」「不使用代理」即改即存，只有「手动」点保存。
- MCP 添加方式点分段文字；连接状态读标题旁的标签。权限规则删除后点确认。
- 计划启停为行尾开关，删除项为「删除计划」；计划表单的时间为时、分下拉，频率与星期为分段与按钮；表单改过后 Esc 先确认。
- 技能详情：开关先在本地翻转、保存后重绘，断言等主操作停用或恢复；卸载在「⋯」里；面包屑返回列表。
- 设置时 `#theme-open` 与会话侧栏隐藏：在设置里要去自动化、技能或点会话时，先点「返回工作台」。
- 快捷键清单分三组，帮助对话框与设置页逐项相同。
