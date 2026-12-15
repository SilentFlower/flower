# 实施计划：伙伴进侧栏、同风格头像与模板改名

前置：12 张内置头像已由用户定稿（PRD S7），原图在 `.trellis/.runtime/partner-avatars/`。

## 步骤

- [x] 1. 头像素材：把定稿的 12 张 PNG（review、test、docs、research、extra-01…08 依次对应 a01–a12）转成 256×256 WebP，放到 `apps/desktop/workbench/ui/partner-avatars/a01.webp`…`a12.webp`；核对打包脚本会带上该目录。
- [x] 2. 伙伴目录：`partners.mjs` 导出 `avatarPresets`，`avatar` 改为 `{ preset }` / `{ image }`，保存接受 `{ preset }` / `{ png }` / `{ keep }`；读盘兼容表情头像（按 id 稳定哈希取内置头像）与带颜色的图片头像。更新 `partners.test.mjs`。
- [x] 3. Main：状态加 `partners`（按 `max(createdAt, 最近对话 activeAt)` 降序，含 intro）；`partnerBadge` 去掉颜色；`save-partner` 的头像入参改为新格式；`partners-desktop.test.mjs` 断言排序与新头像格式。
- [x] 4. 侧栏分组：`index.html` 加 `#sidebar-partner-group`、去掉 `#sidebar-partners`；`renderer.js` 渲染分组（排序、前 5 位、「全部 N 位」、收起状态存 localStorage、当前伙伴高亮、空状态、「⋯」菜单）；`ui/management.js` 去掉 partners 的 primaryNav；样式含窄侧栏只显示头像。
- [x] 5. 伙伴页：去掉工具栏与列表，`createPartnerSettings` 返回 `create()`、`edit(id)`；头像选择改为内置网格 + 上传；空白新建的缺省头像；模板改名与换头像；面包屑与返回回工作台。
- [x] 6. 头像渲染与尺寸：`flowerPartnerAvatar.node` 只处理 preset 与 image；会话行、标题栏、回复头部、侧栏、表单、新对话页按三档尺寸。
- [x] 7. 伙伴新对话页：伙伴草稿时隐藏 Flower 标识，显示伙伴头像、名字、简介。
- [x] 8. Windows 验收脚本：改写 `verify-partners-windows.mjs`（侧栏分组、「＋」从模板新建、点行打开、「⋯」新对话 / 编辑 / 删除、内置头像与上传、超过 5 位的「全部 N 位」、收起后重启仍收起、窄侧栏只显示头像、新对话页标识、深色 660 不溢出）；同步 `verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages` 里的伙伴入口。
- [x] 9. 规范：`workbench-contracts.md` 伙伴一节（头像格式、`state.partners`、侧栏分组）与侧栏顺序；`windows-verification.md` 伙伴条目；`index.md` 摘要。

## 验证

```bash
node --test apps/desktop/testing/partners.test.mjs apps/desktop/testing/partners-desktop.test.mjs   # 定向
npm test -w @flower-ai/flower-desktop                                                              # 全量
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

- Windows 候选包（版本 0.1.15）在私有桌面跑 `verify-partners`、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages`，并看截图。

## 风险与回滚点

- `renderer.js` 侧栏渲染与会话列表同在一个滚动区，注意不影响会话列表的虚拟化与键盘导航；改完先跑 `verify-sidebar-home`。
- 回滚：还原本任务提交。
