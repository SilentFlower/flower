# 设计：伙伴进侧栏、同风格头像与模板改名

## 边界

- 只改伙伴的入口、头像与模板，以及伙伴新对话页的标识；伙伴对话、模型、权限、笔记、记忆的行为不变（沿用子任务 1）。
- 群聊放在侧栏哪里由子任务 2 决定，本任务不预留群的行。
- 子任务 1 还没发版，伙伴数据格式可以调整；仍兼容开发期已有的表情头像条目（读时换成内置头像，不让整个目录停用）。

## 侧栏「伙伴」分组（S1、S5）

- DOM：`index.html` 在 `.sidebar-workflows` 与 `.session-list` 之间加 `<section class="sidebar-partners" id="sidebar-partner-group">`：
  - 标题行：`#partner-group-toggle`（文字「伙伴」，`aria-expanded`，点了整组收起或展开）与 `#partner-add`（「＋」，`aria-label="新建伙伴"`）。
  - 列表 `#sidebar-partner-list`：每行 `button.sidebar-partner[data-partner]`，内含头像、名字与「⋯」（`.sidebar-partner-more`）。当前会话或草稿属于这位伙伴时 `aria-current="true"`。
  - 超过 5 位时末尾一行 `#partner-group-more`：「全部 N 位」/「收起」；展开状态只在本次运行内保留。
  - 没有伙伴时只显示 `#partner-group-empty`：灰字按钮「从模板新建一位伙伴」。
- 去掉 `#sidebar-partners` 导航按钮；`ui/management.js` 的 `primaryNav` 去掉 partners（伙伴页仍是管理页面板，由「＋」「编辑」打开）。
- 收起状态存 `localStorage` 的 `flower.sidebar.partners-folded`（与侧栏折叠、排序同一做法，`renderer.js:1203`、`:1314`）。
- 窄侧栏（`.workbench[data-sidebar="collapsed"]`）：隐藏标题行、名字、「⋯」与「全部」，只显示前 5 位的头像，`title` 为名字。
- 交互：
  - 点行 → 现有 `openChat(id)`（先确认右栏未保存编辑 → `open-partner-chat` → 需要时选工作区 → `goToConversation`）。
  - 「⋯」用现有 `showMenu`：新对话（`openChat(id, true)`）、编辑（打开伙伴页表单）、删除（沿用现有确认文案与 `remove-partner`）。
  - 「＋」与空状态按钮 → 打开伙伴页的模板库视图（4 个模板 + 「空白伙伴」）。
- 数据：Main 的状态加 `partners: [{ id, name, intro, avatar, activeAt }]`，按 `max(createdAt, 最近一条对话的 activeAt)` 降序（新建的、刚聊过的在上）。`partnerBadge` 不变；`partnerChats` 已按 `activeAt` 排序（`main.mjs:4121`）。伙伴增删改沿用 `partnersChanged()` → `announce()`，状态随之刷新。

## 伙伴页（去掉列表）

- `#partner-settings` 去掉 `#partner-toolbar` 与 `#partner-list`，保留模板库 `#partner-library` 与表单 `#partner-form`（含笔记区）。
- 打开方式：`partnerSettings.create()` → 模板库；`partnerSettings.edit(id)` → 表单。面包屑与「返回工作台」回到工作台，不再回列表；保存后留在表单并提示「已保存」，侧栏随状态刷新。
- 删除入口：侧栏「⋯」。正在编辑的伙伴被删除时，伙伴页回到工作台。
- 离开确认沿用 `management.guard("partners", …)`。

## 头像（S2、S3、S4、S6）

- 素材：`apps/desktop/workbench/ui/partner-avatars/a01.webp`…`a12.webp`，256×256 WebP（由 Codex 生成的 1254×1254 PNG 一次性转换，质量约 85）。a01–a04 依次给模板 代码审查 / 测试 / 文档 / 调研，a05–a12 为通用角色。打包随 `workbench/ui` 一起带上（与 `flower-avatar.webp` 相同）。
- 数据：`avatar` 改为 `{ preset: "a01" }` 或 `{ image: "<id>-<时间>.png" }`，去掉 `emoji`、`color`。
  - `partners.mjs` 导出 `avatarPresets`（12 个编号）；保存时 `preset` 必须在表内，否则报「请选择头像。」。
  - 保存输入：`{ preset }`、`{ png }`（Main 规范后的 PNG）或 `{ keep: true }`。
  - 读盘兼容：`{ emoji, color }` → `{ preset: avatarPresets[序号] }`（按伙伴 id 的稳定哈希取一张），`{ image, color }` → `{ image }`；不写盘，下次保存时落成新格式。
- 渲染：`window.flowerPartnerAvatar.node(badge)`：`preset` → `<img src="./ui/partner-avatars/<preset>.webp">`；`image` → 现有 blob 地址缓存。去掉表情与颜色分支。
- 表单：大预览 + 12 张内置头像的单选网格（`#partner-presets`，`role="radiogroup"`，每项 `aria-label="头像 N"`）+「上传图片…」。去掉表情输入、色块与「改用表情」。
- 空白新建的缺省：按 a05…a12、a01…a04 的顺序取第一张没被其他伙伴用的；都用过时取 a05。模板新建用模板自带的那张。
- 尺寸统一为三档：小 18px（会话行、标题栏）、中 24px（侧栏伙伴、回复头部）、大 56px（新对话页、表单预览）；内置头像网格 44px。

## 模板改名（R3）

- `ui/partner-settings.js` 的 4 个模板：名字改为「代码审查」「测试」「文档」「调研」，头像改为 a01–a04；简介、人设、权限不变。名字输入框占位改为「例如 代码审查」。

## 伙伴新对话页（R4）

- 伙伴草稿（`state.draft.partner`）时，`#empty` 里隐藏 `.home-identity`（Flower 头像与 FLOWER 字样）和自定义标题，显示 `#home-partner`：大头像、名字、简介（取自 `state.partners`）。权限与模型已在输入框的档位与模型按钮上显示，不重复。
- 普通草稿不变。

## 兼容与回滚

- 子任务 1 未发版，无已发布用户数据需要迁移；开发期的表情头像按上面的读盘兼容处理。
- 回滚：整体还原本任务提交即可，伙伴数据里的 `preset` 条目在旧代码下会被判为不合规（旧代码只认表情与图片），但旧代码同样未发版。

## 头像来源

- 由 Codex（内置 image_gen）以 `ui/flower-avatar.webp` 为风格参照生成，提示词与挑选记录见 `research/avatar-generation.md`。
