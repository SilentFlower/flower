# 验收记录：伙伴（新建、私聊、记忆）与子代理编辑器简化

## 本地

- 新增与改写的测试：
  - `partners.test.mjs`（新）：字段校验、名字查重、表情与单字头像、上传与换图删旧图、保留头像、重启读回、删除、30 位上限、损坏与版本未知不写盘。
  - `memory.test.mjs`：伙伴笔记 `p` 编号、重复、每条与合计上限、凭据、另存文件、删除不复用、清空、删伙伴、关闭与全部清空；`replaceNotes` 写回与保留编号、变多/重复/不合规/中途被改丢弃并记 `tidiedAt`；笔记文件读不出只停用笔记。
  - `memory-tools.test.mjs`：笔记提示段只给所属伙伴、`partnerMemoryGuide`、伙伴参数缺省 `partner` 与不要 `evidence`、写偏好仍判定、普通会话不认 `partner`。
  - `first-session.test.mjs`：首发恢复带回 `partner` 与完全访问档，坏编号按普通会话恢复。
  - `partners-desktop.test.mjs`（新，真实 Main、worker 与两个回环模型）：建伙伴与拒绝、`needWorkspace` 与 `chooseWorkspace({ partner })`、伙伴模型与身份段、子代理沿用伙伴模型、用量、自主笔记、普通会话写笔记被拒、`new-session` 得到普通草稿、跨工作区搜索、重启后整理写回与丢弃且当天不重复、关闭记忆、删除伙伴。
  - `agents.test.mjs`、`subagent-config-desktop.test.mjs`：按子代理编辑器简化改写（旧个人角色照常加载、只改内置模型、`resetPrompt`、非内置 `update` 被拒、不扫描 Claude Code agent）。
- 结果：
  - 定向测试全部通过。
  - Desktop 全量 459 项：457 通过、2 跳过、0 失败。
  - `npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop` 无问题；`git diff --check` 通过。

## Windows

### `partners-candidate-1`（ASAR `3d46c8e7…`）

- 私有桌面 `pt1-*`：
  - 通过：`verify-sidebar-home`、`verify-settings-pages`、`verify-memory`、`verify-goal-mode`、`verify-plan-mode`。
  - `verify-partners` 失败于第三步：`renderer.js` 的 `action(fn)` 不转发参数，伙伴页「对话」拿到的伙伴 ID 为空，留在伙伴页。改为 `(id, fresh) => action(async () => …)()`。
  - `verify-subagent-config` 失败于第二步：装了 WSL 的机器会列出发行版里的技能，「没有找到」的断言不成立。改为等「正在查找」消失后核对没有 agent。
  - `verify-management-pages` 失败于第 12 步「技能与扩展」选工作区：装了 WSL 时先弹工作区菜单。用 0.1.14 的 `goal-candidate-5` 与改动前的脚本对照（`pt1base`），同样失败，属已有问题；脚本补上「选择其他文件夹…」。

### `partners-candidate-2`（ASAR `3483a720…`）

- 私有桌面 `pt2-*`：`verify-subagent-config`、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages`、`verify-memory`、`verify-goal-mode`、`verify-plan-mode` 通过。
- `verify-partners` 第 1–5 步通过，第六步失败：空白的伙伴草稿上点「新建会话」，渲染层按「空白草稿不另开」只聚焦输入框，得不到普通草稿。改为伙伴草稿不算空白草稿（`renderer.js` 的 `blank` 判断加 `!state.draft.partner`）。

### `partners-candidate-3`（ASAR `f21819ac…`，186,913,930 字节）

- 私有桌面 `pt3-*`：八项全部通过——`verify-partners`（8 步）、`verify-subagent-config`（8 项）、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages`、`verify-memory`、`verify-goal-mode`、`verify-plan-mode`。
- 看截图发现伙伴表单里选中的色块被按钮的聚焦底色盖成白色，改为与外观页色块相同的内层圆点着色。

### `partners-candidate-4`（ASAR `677058b8…`，186,914,146 字节，只改色块的样式与一行 DOM）

- 私有桌面 `pt4-*`：`verify-partners`、`verify-settings-pages` 通过；截图中选中色块为绿色圆点加深色描边，深色 660 窄窗伙伴列表正常。

### Check-All 修复（CHK-001、CHK-002）与 `partners-candidate-5`（ASAR `f9345f6b…`，186,914,547 字节）

- CHK-001：「/」菜单「选择模型」在固定模型的伙伴对话里写明「这位伙伴固定用「快速服务 · fast-model」，可在伙伴页修改」。
- CHK-002：伙伴页打开对话前先确认右栏未保存的编辑，取消就留在伙伴页。
- `verify-partners-windows.mjs` 补两处断言（第三步「/model」停用说明；新增「六（续）」右栏改 notes.txt 未保存时从伙伴页点「新对话」先弹离开确认，取消留在伙伴页、会话不变，保存后打开伙伴新草稿）。
- 私有桌面 `pt5-*`：`verify-partners`（9 项）、`verify-settings-pages` 通过；`biome check apps/desktop`、`git diff --check` 通过。
