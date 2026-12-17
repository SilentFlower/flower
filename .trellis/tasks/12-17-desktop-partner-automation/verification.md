# 验收记录：伙伴执行自动化

## 候选包

- `pau-candidate-3`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/pau-candidate-3 --version 0.1.13`。
  - ASAR SHA-256 `6318dc19c7b455df74bf717a39ac3d2558383c6981e64d567112396217a60eaf`，187,459,722 字节。
  - 版本号 0.1.13 仅用于本地验收，避免启动时从公开频道下载更新。
  - 打包历史：candidate-1 之后改了「执行」下拉读到列表前的占位（用侧栏里的伙伴名）；candidate-2（ASAR `a1aa5ebd…e704`）上跑过第一轮验收与回归；Check-All 的 CHK-001 修复（`renderer.js` 收到 `partners-changed` 时刷新自动化页）后打 candidate-3。candidate-1、2 已删除。

## 本地

- `npm test -w @flower-ai/flower-desktop`：549 项，547 通过、2 跳过、0 失败。
- 之后改了 `ui/workbench-automation.js` 一处占位与验收脚本，补跑 `automation-schedule`、`automation`、`partner-automation-desktop`：19 项全部通过。
- 新增与改动的测试：
  - `automation.test.mjs` 新增一项：执行者字段校验与不带键、执行记录复制、`executor` 在保存/立即执行/启用时调用而暂停不调用、`removePartner` 只暂停它启用的计划、改选 Flower 后可以启用。
  - 新文件 `partner-automation-desktop.test.mjs`（真实 Main、worker 与两个回环模型）：技能按执行者列出与复核；立即执行走伙伴的模型、身份、笔记说明、专属技能正文与 `knowledge`；运行里写笔记成功、写偏好被拒；侧栏顺序与对话数不变、`openPartnerChat` 不打开自动化会话；删伙伴后暂停与拒绝、改选 Flower 后按 Flower 执行且不带 `partner`。
  - 回跑 `automation-plus-host`、`partners-desktop`、`partner-group-journey-desktop`、`memory-tools`：24 项全部通过。
- `npm run build`、`npm run typecheck`：退出码 0。
- `npx biome check apps/desktop`：退出码 0。
- `git diff --check`：无问题。

## Windows

### `verify-partners-windows.mjs`（`pau5`，`pau-candidate-3`，夹具 `D:\FlowerSidebar-QA\psk-fixtures`）

- 全部 13 段通过，新增「七（三续）」：
  - 伙伴页「自动化」空状态；「新建自动化」的表单执行者是代码审查、权限只读，技能有 `review-checklist`；权限改自动编辑后换 Flower 不动、技能里没有它，换回后权限回到只读。
  - 保存后计划行是它的头像与「代码审查执行」（截图 `05g`）；立即执行发往快速服务，带伙伴身份、所选专属技能正文与 `knowledge`，成功后自动归档。
  - 取消归档后会话行带头像，侧栏点伙伴打开的是它以前的私聊，这条的回复署名代码审查（`05h`）；伙伴页列出「发版巡检」，「编辑」回填名称与执行者；深色 660 下伙伴页与计划表单不溢出（`05i`）。
  - 删除伙伴的确认文案含「它执行的自动化会暂停」；开着自动化页删除，计划行马上改写「执行者已删除」、不再是它的头像（CHK-001 的回归断言）；重新进入后「执行者已删除 · … · 已暂停」，启用被拒并写原因（`05j`）。
- 证据：`D:\FlowerSidebar-QA\pau5-partners`（`伙伴验收.json`，截图 `05g`～`05j`）；`pau3-partners` 为 candidate-2 上的同一轮（不含 CHK-001 断言）。
- CHK-001 的断言在修复前的 candidate-2 上跑（`pau6`）停在第八段：等不到「执行者已删除」，计划行仍是删除前的样子；修复后的 candidate-3 通过。
- 前两轮（`pau1`、`pau2`）新段都通过，失败在第九段：新段「立即执行」打开了右栏任务列表，窄窗下右栏成抽屉、侧栏 `inert`，第九段点不到「＋」。脚本改为运行后关掉右栏、删除伙伴段检查完回到会话，第三轮通过。产品行为无需改动。

### 回归（`pau4`，`pau-candidate-2`）

- CHK-001 的修复只在收到 `partners-changed` 时多刷新一次自动化页，这两份脚本不涉及伙伴，沿用 candidate-2 上的结果。

- `verify-automation-plus-windows.mjs`：通过（模板库、Cron、推送渠道、自动归档与推送、复制、深色窄窗）。
- `verify-workbench-automation-windows.mjs`：通过。
