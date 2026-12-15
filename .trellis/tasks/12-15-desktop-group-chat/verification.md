# 验收记录：伙伴群聊讨论

## 本地

- 测试：
  - `group-turns.test.mjs`（11 项）：@ 识别（最长名字、所有人、邮箱）；点名与 @所有人只走一遍；开放接话多圈、轮到时跳过没有新内容的成员、3 圈上限；接力与 10 条上限；停止；提示各原因、第一次与截断；最后一条回复切取；NO_REPLY 判定；未看过的消息。
  - `groups.test.mjs`（4 项）：字段校验；追加、修改、清空、删除与重启读回；1000 条上限、running 改 interrupted 并写回；损坏备份、版本未知不写盘、不合规条目丢弃。
  - `request-history.test.mjs` 新增 1 项：群请求的原话只取 `group.spoken`。
  - `group-chat-desktop.test.mjs`（1 项、11 段）：建群与拒绝、群不进会话列表；点名与提示段（伙伴身份、群聊、没有浏览器说明）；开放接话、NO_REPLY 不留痕、接力与第二圈；只读拒绝、请求批准的审批带 `member` 与 `group`、改伙伴权限下一次生效；笔记；插话重排；停止；成员在跑时 `git-pull` 被拦；继续讨论；重启后中断；删伙伴移出与不足 2 位；改名加人、清空、删群与 lane 文件清理。
  - 相邻回归：`partners-desktop`、`queue-side-chat`、`permission-approval`、`memory-desktop`、`ask-user`、`subagent-config-desktop`、`workspace-panel` 共 28 项通过。
- 结果：
  - Desktop 全量第一次 478 项：475 通过、2 跳过、1 失败。失败的是 `multi-protocol-host.test.mjs` 的收尾钩子（`rm` 临时目录时 `memory-summaries` 正被写入，ENOTEMPTY），测试正文通过；单独重跑：改动后 10 次中 1 次、基线 10 次中 0 次出现，判断为收尾时序偶发，不涉及群聊代码。
  - `npm run build`、`npm run typecheck` 退出码 0；`biome check apps/desktop` 无问题；`git diff --check` 通过。

## Windows

### `gc-candidate-1`～`gc-candidate-3`

- `gc1`：群设置页渲染正常；没有工作区时工作区下拉只有「选择文件夹…」，选它不触发选择 → 加「请选择工作区」占位；成员改为按勾选先后排序。
- `gc2`：前三步通过；审批卡没写伙伴名、档位说明用了输入框的档 → prompt 带 `member.writeMode`，卡片标题写「允许「测试」…」；提问卡同样标伙伴名。
- `gc3`：10 步通过。看截图发现：停止的发言显示「NO_REPLY」（停止时审批被收回、运行时又调了一次模型）→ 说完后正文等于 NO_REPLY 也不显示；出审批卡时消息区被挤成 0 高、输入框底部被裁（首页的 `.composition` 留白套到了群聊输入区，调试脚本量得 `group-scroll` 高 0、`group-composition` 高 787 > 面板 755）→ 首页规则限定在 `.conversation-body` 内，群聊面板 `overflow: auto`。

### `gc-candidate-4`（ASAR `a59d593a…`，187,199,183 字节）

- 调试脚本：出审批卡时 `group-scroll` 高 232、`group-composition` 高 523，消息区、审批卡与输入框完整显示。
- 私有桌面 `gc4-*`：`verify-group-chat`（10 项）、`verify-partners`、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages`（17 步）全部通过。
- 看截图：新建群聊表单、点名回答（@ 高亮）、轮流接话与「伙伴们说完了 · 继续讨论」、群里的审批卡（「允许「测试」新建文件？」「当前权限「请求批准」」）、停止后「已停止」不再显示 NO_REPLY、窄侧栏群头像、深色 660 群聊都正常。

### Check-All 修复（CHK-001～004、FBK-001～002）与 `gc-candidate-5`（ASAR `28ebf405…`，187,201,462 字节）

- CHK-001：停止后、被停下的那位结束前发来的消息记在旧轮次的 `pending` 上，`finish` 写完「这一轮已停止」后再开新一轮；停止会清掉停止前插话攒下的新一轮。
- CHK-002：选中群时「新建会话」改为 `selectSession("")` 回到首页新对话。
- CHK-003：`sidebarPartners` 时间相同时后建的在上；`multi-protocol-host`、`web-access-desktop` 收尾 `rm` 加 `maxRetries: 3`。
- CHK-004：`#group-chat` 也用 `softScroll`。
- FBK-001：伙伴资料读不出时 `state.group.blocked` 与发送、继续讨论的报错用伙伴目录的原因。
- FBK-002：`advance` 每次 `await` 后核对轮次仍有效，清空或删群时撤下占位、不再提交，提交期间作废的 lane 交回 `retire`。
- 本地：`group-chat-desktop.test.mjs` 增加「停止后立刻再发」断言（结束行之后另开一轮、没有残留 running 占位）与「伙伴资料读不出」一项；定向 19 项通过；Desktop 全量连跑两次均为 479 项：477 通过、2 跳过、0 失败；build、typecheck 退出码 0；`biome check apps/desktop`、`git diff --check` 通过。
- 私有桌面 `gc5-*`：`verify-group-chat`（11 项，新增「群里点新建会话回到首页、再点群行回来」）、`verify-partners`、`verify-sidebar-home`、`verify-management-pages`、`verify-settings-pages`（17 步）全部通过。
