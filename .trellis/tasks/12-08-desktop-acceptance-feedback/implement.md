# 实施计划

按顺序做，每步结束跑一次相关单测。路径相对 `apps/desktop/`。

## 1. Ctrl+, 补发（A）

- [ ] `workbench/ui/shortcuts.js`：记录 `keydown` 命中的 `code`；新增 `keyup` 判断，按下被吃掉时补发。
- [ ] `workbench/renderer.js:1243-1247`：注册 `keyup` 监听，复用 `shortcutActions`。
- [ ] 单测：模拟只有 `keyup` 的 Ctrl+,，命中 `settings`；正常 `keydown` 加 `keyup` 只触发一次；先松开 Ctrl 不触发；组字中不触发。

## 2. 权限规则与裁决（D1、D2 的 Main 部分）

- [ ] `workbench/permission-rules.mjs`：`normalizeRule` 接受 `match.command`（复合命令也可）与 `match.path`。
- [ ] `workbench/permissions.mjs`：
  - `matchesRule` 支持全文与固定位置两种匹配；
  - `evaluatePermission` 的工作区外分支先查固定位置的允许。
- [ ] `workbench/main.mjs`：
  - `rememberedRule` 按请求类型返回前缀、全文、固定位置等规则；
  - `authorizeTool` 中 `remember` 恒为 `true`，并下发 `match`。
- [ ] `workbench/main.mjs` 的 `set-write-mode`：
  - 去掉忙碌拒绝；
  - 保存成功后重新判断该会话等待中的审批。
- [ ] 单测：
  - 新规则形状的读写；
  - 复合命令全文匹配，多一个字不匹配；
  - 工作区外固定位置的放行；
  - 拒绝规则与凭据仍优先；
  - 运行中切到完全访问，等待项放行；切到只读，返回 `read`；切到自动编辑，命令继续等待，工作区内写入放行。

## 3. 墨刻底座

- [ ] 取 JetBrains Mono 2.304 发布包中的无连字版 TTF（Regular、Bold）与许可，放入 `workbench/ui/fonts/`，记录 sha256；`scripts/package-windows.mjs` 复制许可到安装目录。
- [ ] `workbench/ui/tokens.css`：换浅色值，新增 `--mono`、代码区、语义浅底、字号阶梯、`--radius-s` 等 token，`--shadow: none`。
- [ ] `workbench/ui/theme.css`：换深色值，对话框去阴影、改圆角。
- [ ] `workbench/ui/theme-preload.js`：新增预设「花红」`#c8304f` 并设为默认；已保存的设置不变。
- [ ] 基础组件：按钮、弹出菜单、对话框、Toast、徽标的写死阴影与颜色改用 token（`ui/components.css`、`style.css`、`ui/theme.css`）。
- [ ] Windows 冒烟截图：首页、会话、设置页、右栏、管理页在深浅两种主题下都可读，没有残留的大阴影或旧圆角错位。这一步只做观察，精修留给后续批次。

## 4. 回复区

- [ ] `workbench/ui/markdown.js:180-186`：代码块标题栏无语言时显示「文本」；复制按钮带图标，复制后显示「已复制」。
- [ ] `workbench/ui/components.css`：代码块墨色（`color-scheme: dark`）、行内代码、表格、公式按设计第 3 节调整；代码用 `--mono`。
- [ ] 确认导出 HTML 与「复制为图片」输出不变（`testing/markdown.test.mjs` 与 `verify-markdown-windows.mjs:471`）。

## 5. 审批卡与权限菜单（D1、D2 的界面部分）

- [ ] `workbench/index.html:231-251`：审批卡结构改为头部、明细、三张范围卡、前缀芯片、规则说明、底部按钮。
- [ ] `workbench/renderer.js:1564-1700`：
  - `renderApproval` 按新结构填充，主按钮文字随范围变化；
  - 去掉前缀下拉与 `redrawPrefix`；
  - 去掉 `syncWriteControls` 中的忙碌禁用。
- [ ] `workbench/index.html:799` 起与 `renderer.js` 的权限菜单：
  - 菜单头与说明；
  - 等待批准的数量提示；
  - 完全访问的菜单内确认；
  - 切换后的提示。
- [ ] `workbench/ui/tool-settings.js`：权限规则列表显示「完整命令」与「固定位置」。
- [ ] 样式：审批卡、权限菜单、档位芯片、输入区按样式稿第二段（`style.css` 与 `ui/components.css`）。

## 6. 撤销与变更卡片（D6）

- [ ] `workbench/turn-changes.mjs`：
  - 逐文件撤销的恢复目录改为 `recoveryRoot(directory)` 下 `<YYYYMMDD-HHmmss>-<8 位随机>/`；
  - 账本记绝对路径，兼容旧的相对路径。
- [ ] `workbench/main.mjs`：
  - `undo-turn-changes` 去掉原生对话框；
  - 新增 `turn-recovery` IPC（`open` / `copy`），只接受该请求变更记录里列出、且位于恢复根目录下的目录。
- [ ] `workbench/preload.cjs`：暴露 `turnRecovery(session, requestId, location, operation)`。
- [ ] `workbench/ui/turn-changes.js` 与 `ui/turn-changes.css`：
  - 卡片内确认（新建 N、修改 M）；
  - 结果条带「打开恢复位置」「复制路径」；
  - 文件行显示恢复目录内的相对路径。
- [ ] 单测：
  - `testing/file-tools.test.mjs:214-246` 改为断言恢复目录在资料目录；
  - 旧的相对路径账本仍判为已撤销；
  - `turn-recovery` 拒绝恢复根目录以外的路径。

## 7. 侧栏会话行与已归档入口（D5）

- [ ] `workbench/ui/agent.js` 的 `sessionList` 与 `workbench/renderer.js`：
  - 列表底部的「已归档（N）」入口；
  - 已归档视图顶部的「返回」条；
  - 空列表提示。
- [ ] `workbench/renderer.js:158-162`：归档 Toast 带「撤销」。
- [ ] 会话行样式按样式稿第三段（`style.css`、`ui/components.css`）。
- [ ] 单测：底部入口的显示条件与计数；点击后只列已归档；「撤销」取消归档。

## 8. 验证

- [ ] Linux：
  - `npm test -w @flower-ai/flower-desktop`；
  - `npm run build`；
  - `npm run typecheck`；
  - `npx biome check apps/desktop`。
- [ ] Windows：打包候选（`npm run package:windows -w @flower-ai/flower-desktop -- …/electron-v45.3.2-win32-x64.zip …/SHASUMS256.txt /mnt/d/FlowerSidebar-QA/candidate-N --version 0.1.11`）后：
  - 更新并跑 `verify-windows.mjs` 的配色断言；
  - 跑 `verify-write-permission-windows.mjs`（含基线 `:141`、`:272` 的修复）、`verify-markdown-windows.mjs`、`verify-sidebar-sessions-windows.mjs`、`verify-regenerate-shortcuts-windows.mjs`、`verify-ux-tier1-windows.mjs`。
- [ ] 新增 `testing/verify-ink-session-windows.mjs`，覆盖：
  - 运行中切换权限，等待项按新档位结束；
  - 复合命令「本会话内」记住后不再询问；
  - 撤销后工作区无新增 `.flower-撤销-*`，「打开恢复位置」可用；
  - 已归档入口；
  - 只发 `keyup` 的 Ctrl+, 能打开设置。
- [ ] 深浅主题各截图一组，与样式稿对照，交给用户在候选包上复验。

## 回滚点

- 第 1、2、6 步改行为，第 3～5、7 步只改界面。任一界面步骤出问题可单独回退对应的 CSS 与 DOM，不影响行为改动。
- 规则文件不升 `schemaVersion`。新规则形状只在用户点了「本会话内 / 始终」后才写入，回退代码后这类规则会让旧版把规则文件判为无法读取，需要在规则页删除新规则后再降级。
