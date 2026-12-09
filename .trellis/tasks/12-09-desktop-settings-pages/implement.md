# 实施计划 — 设置与管理页

开工前按 `trellis-before-dev` 读 `flower-desktop/frontend` 的 index、`workbench-contracts.md`、`windows-verification.md` 与共享 guides。范围以 `prd.md` 的 D1、D2 为准（31 条）。

## 1. Main：模型删除、批量添加与模型摘要（M1–M4）

- [x] `model-library.mjs`：
  - 新增 `removeModel`、`removeService`、`addModels`；
  - `updateService` 编辑非当前服务时保留 `activeId`；
  - `publicService` 的 `models` 每项加 `context`。
- [x] `main.mjs`：`delete-model`、`delete-service`、`add-models`，都在 `serializeTaskChange` 内先 `requireModelChange`，再 `applyLibrary`；删除服务时清掉它的 `modelCatalogs`。
- [x] `preload.cjs`：`deleteModel`、`deleteService`、`addModels`。
- [x] 单测：
  - `testing/model-library.test.mjs` 按 design.md「测试」补断言；先确认已有断言是否逐字比较 `publicService` 的 `models`，是则同步。
  - 新增 `testing/model-manage.test.mjs`（harness）。

## 2. 公共框架（S1–S6）

- [x] `index.html`：
  - 新增 `nav#sidebar-settings`，把栏目按钮从 `#settings-page` 搬过去；
  - 各面板页头统一为 `.management-heading`，加 `nav.management-crumbs`。
- [x] `ui/management.js`：
  - `managementKind`；`#settings-close-dialog` 在侧栏与 `.management-top` 之间移动；
  - `guard(pane, isDirty)`；`show`、`leave` 改为 `async`，先做离开确认；
  - 面包屑渲染辅助 `crumbs(pane, items)`。
- [x] `ui/foundation.js`：`toggle(label, checked)`。
- [x] 样式：
  - `ui/management.css`：设置侧栏、页头、面包屑、`.settings-group`、`.settings-row`、列表外框；删除窄窗胶囊规则；
  - `ui/theme.css`：`.switch`、`textarea:focus-visible`、输入框底色统一，`:root { accent-color }`。
- [x] `renderer.js`：把 `confirmAction` 交给 `flowerManagement.useConfirm`；侧栏历史前进后退走 `show`、`leave` 的离开确认。
- [x] S6：各处删除、卸载移入「⋯」，菜单项用 `.danger-item`，确认按钮用 `.danger-action`。

## 3. 模型与服务商（M1–M6）

- [x] `index.html`：
  - `#model-overview` 按 design.md 重写；
  - 删除 `#settings-service-select`、`#settings-edit-service`、`#compaction-form`；
  - 编辑表单加面包屑；
  - 新增 `#model-provider-menu`、`#model-row-menu` 两个 popover 菜单。
- [x] `renderer.js`：
  - `renderModelOverview` 渲染服务商与模型行，接上「⋯」菜单、删除确认、设为当前；
  - `showSettingsEditor` 可编辑非当前服务；
  - 「添加模型」多选标签，单选走 `saveModel`、多选走 `addModels`；
  - 自动压缩即改即存；
  - 模型编辑表单登记离开确认。
- [x] M6：
  - 复制 10 个 SVG 到 `ui/models/`；更新 `NOTICE.txt`；
  - 新增 `ui/model-icons.js`，并在 `index.html` 中先于 `renderer.js` 加载；
  - `renderer.js` 删除 `modelsWithIcons`，`modelIcon()` 改用 `flowerModelIcons.match`；
  - 新增 `testing/model-icons.test.mjs`。
- [x] `ui/model-editor.css`：服务商行、模型行、标签、多选标签。

## 4. 外观与全局指令（A1、A2、I1）

- [x] `ui/theme-settings.js`：
  - 迷你工作台预览；
  - 「色块 + 十六进制」控件；
  - 即改即存，去掉保存与取消，`managementleave` 不再回滚；
  - 「恢复默认」立即保存。
- [x] `renderer.js`：
  - 全局指令页进入时读取 FLOWER.md 状态（I1）；
  - 「在右栏打开」；
  - 全局指令表单登记离开确认。

## 5. MCP 与权限规则（C1–C3、R1–R2）

- [x] `ui/tool-settings.js`：
  - 列表行改为主按钮加开关；
  - 详情页改为面包屑、页头操作、「⋯」与 `dl`；
  - 添加、编辑、导入改为子页，添加方式用分段；
  - MCP 表单登记离开确认；
  - 权限规则分「允许」「拒绝」组，删除前确认；
  - 添加拒绝规则表单改为一行。
- [x] `index.html`、`ui/tool-settings.css` 同步。

## 6. 自动化（U1–U4）

- [x] `ui/workbench-automation.js`：
  - `window.flowerSchedule.nextRun`、`whenText`；
  - 计划行：▶ 与取消、第二行说明、启用开关、「⋯」中的危险删除；
  - 表单：面包屑、频率分段、星期按钮、时分下拉、下次执行预览、离开确认；
  - 执行记录按日分组。
- [x] `index.html`、`ui/workbench-automation.css` 同步。
- [x] 新增 `testing/automation-schedule.test.mjs`。

## 7. 技能与扩展（K1–K4）

- [x] `renderer.js`：把工作区菜单的构造抽出为首页标签与技能页共用的函数，经 `createAutomationSettings` 的 `pickWorkspace` 交给技能页。
- [x] `ui/workbench-automation.js`：
  - 文字页签与数量；
  - 工作区标签；
  - 详情改为面包屑，加启用开关、主操作与「⋯」卸载；
  - 「导入」改为分体按钮，格式与示例放进对话框。
- [x] `index.html` 同步：删除 `#extension-choose-workspace`、`#extension-detail-back`、`details#extension-format`；新增 `dialog#extension-format-dialog` 与导入菜单。

## 8. 诊断、更新与快捷键（D1–D3）

- [x] `index.html` 与 `ui/diagnostics.js`：三组设置行；非手动代理即改即存；日志目录行。
- [x] `index.html` 与 `ui/conversation-actions.js`：应用更新改为设置行，只调整版本文案。
- [x] `ui/shortcuts.js`：`reference` 三组，`render()` 分组输出；`testing/shortcuts.test.mjs` 补断言。

## 9. 验证

- [x] Linux：
  - `cd apps/desktop && npm test`；
  - `npx biome check apps/desktop`；`git diff --check`；
  - 根 `npm run build` 后 `npm run typecheck`。
- [x] 浏览器夹具：在 Linux 上用 Chrome 打开 `index.html` 并注入 `window.flower` 替身，粗看各页的浅色、深色与 660 宽排版；源码直接打开时依赖从仓根加载。
- [x] 同步 Windows 脚本中的旧选择器，清单见 design.md「兼容与迁移」，以 `grep` 结果为准。
- [x] 修正 `verify-diagnostics-windows.mjs` 的首发流程。修正前用旧版脚本对 `b3-candidate-6` 的失败记为既有漂移，写进 `verification.md`。`verify-ux-tier3-windows.mjs:379` 同样先用旧候选包核实。
- [x] 新增 `testing/verify-settings-pages-windows.mjs`：仿 `verify-right-panel-windows.mjs`，用本机假模型、私有桌面运行，数据准备沿用 `research/walkthrough-windows.mjs`。覆盖：
  1. 进入设置后，侧栏只有返回与栏目，会话列表不可见；折叠侧栏只剩图标；回到工作台恢复会话侧栏。自动化页仍显示会话侧栏。
  2. 页头标题与栏目同名；MCP 详情、模型编辑、计划表单、技能详情都有面包屑，点前一级返回列表；页内没有「返回列表」按钮。
  3. 服务商列表列出两个服务；「设为当前」切换；编辑非当前服务并保存后，当前服务不变。
  4. 模型行写出上下文与推理档位；点行设为当前；删除当前模型后改用下一个；只剩一个时「删除模型」停用；删除服务商前确认，确认后从列表消失、当前服务切换。
  5. 添加模型：读出的已添加模型停用；多选两个后添加，当前模型不变；单选一个时显示能力字段。
  6. 自动压缩开关与阈值即改即存，重启后保持。
  7. 外观：
     - 切换深色立即生效，重启后保持；
     - 输入 `#2E6FDB` 后强调色变化，输入非法值时恢复原值；
     - 预览区里有代码块与状态标签。
  8. 全局指令：有、无、超过 8000 字的 FLOWER.md 三种文案；有未保存修改时切到「外观」先确认，选「取消」留在原处。
  9. MCP：
     - 列表开关停用服务后，状态标签为「已停用」；
     - 详情「⋯」删除前确认；
     - 添加方式为分段，选「本机命令」显示命令字段。
  10. 权限规则：分「允许」「拒绝」两组；删除前确认，取消后规则仍在；添加拒绝规则的表单在一行内，工作区默认是当前会话的。
  11. 自动化：
      - 计划行有 ▶ 而不是文字按钮；
      - 第二行含「下次」与「上次」；
      - 开关暂停后写「已暂停」；
      - 表单：时分下拉、每周的星期按钮、下次执行预览；
      - 执行记录按日分组。
  12. 技能与扩展：
      - 文字页签带数量；
      - 工作区标签菜单列出已有工作区；
      - 详情启用开关；「⋯」卸载前确认；
      - 「格式与示例」在导入菜单的对话框里。
  13. 诊断：
      - 选「不使用代理」立即保存，重启后保持；
      - 「手动」出现地址行；
      - 日志目录行等宽显示；
      - 应用更新页为设置行；
      - 快捷键分三组，帮助对话框与设置页一致。
  14. 厂商图标：`doubao-seed-1.6`、`ernie-4.5-turbo` 显示对应图标；`finance-assistant-v2` 为 `unknown.svg`。
  15. 深色主题与 660 宽窗口截图；全程主文档没有 CSP 拦截，没有 `pageerror`。
- [x] 打包候选：

  ```
  npm run package:windows -w @flower-ai/flower-desktop -- <electron.zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/b4-candidate-N --version 0.1.12
  ```

  在私有桌面上跑新脚本、基线的 9 个脚本，以及 design.md「兼容与迁移」表里的其余脚本。
- [x] 结果写进 `verification.md`：候选包 ASAR 哈希、逐条对应验收、截图、既有漂移。
- [x] `ui/README.md`：更新设置、工具导航与主区管理、自动化与统一目录、诊断、快捷键等行。

## 回滚点

- 第 1 步完成后可单独提交前检查：Main 只新增函数与 IPC。
- 第 2 步改动面最大。若离开确认的 `async` 化影响到其他调用点，先回退 `guard`，保留其余框架改动。
