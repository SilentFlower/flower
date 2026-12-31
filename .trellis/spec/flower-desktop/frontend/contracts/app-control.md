---
applies_to: [apps/desktop/workbench/app-control.mjs]
triggers: [应用自管理, 自己改设置, 对话里建定时任务, app 工具]
---

# 应用自管理（app 工具）

## Scenario: 模型查看应用自己的状态，用户点头后改设置、插件与定时任务

### 1. Scope / Trigger

- 触发：改动 `app-control.mjs`、worker 的 `appCall`、Main 的 `appCall` / `appChange` / `appSettingValues` / `applyAppSetting` / `appPlugins`；**或者新增一项设置、改名一个功能入口**（`appSettings`、`features` 要跟着改，否则模型说的与界面对不上）。

### 2. Signatures

```js
app({ action, id?, key?, value?, automation? })   // 只给主会话与伙伴对话
// action：status、updates、automations（只看）；save_automation、pause、resume、run、remove；set；plugin
// worker → Main：hostCall("web", { op: "app", session, workspaceId, requestId, runId, input, planned })
// 审批请求 { category: "app", action /* 一句话 */ }，明细在 card.rows: [名称, 内容][]
```

### 3. Contracts

- **每处改动都弹卡片**，三档权限一样（`evaluatePermission` 的 `app` 恒为 `ask`，Main 另带 `risk`）：不能记住、不交 AI 审核。模型能提高自己的权限，靠的就是这一下由用户点，不能加「不再询问」。
- 密钥、登录、代理地址、推送地址不在 `appSettings` 里，返回的文字里也没有；状态由 Main 逐项挑出，不要把设置对象整个交出去。
- 计划消息、正在自动执行的定时任务（`automation.running(会话)`）只能查看：后者没人看着，也免得任务自己再建任务。用户在那条对话里继续说话时可以改。
- 先校验完再出卡（`automation.check` 与保存同一套规则）：用户点了确认才报填错，等于白问。
- 定时任务的权限不高于当前对话：新建、改任何字段、恢复、立即运行都查（`checkPlanMode`），否则只读对话能让一项完全访问的任务照自己的意思跑。出卡前查一次，批准后在 `serializeTaskChange` 里再查一次——降权限也排这个队，在队外查会拿到旧值。
- 批准的是卡片上那一份：批准后先比对任务有没有被改过，变了就不执行、请模型重新查看，不覆盖用户在自动化页刚存的内容。
- 用户在对话里能看到全部工作区的定时任务；任务自己无人看管地运行时只给同一工作区的。
- 保存一律走设置页、自动化页的同一个处理函数（`handle()` 返回它登记的函数）。外观与外部插件的界面部分在页面里：Main 发 `theme-mode`、`app-plugin`，外部插件等到主进程的记录变了才算成功。
- 任务原文与全局指令只放卡片，不进裁决请求、审计与步骤标题。
- 用户问「最近更新了什么」走 `updates`：与更新页同一份日志（`changelogView`，随应用带的加线上取回的），断网也有。不放进 `status`，免得每次看设置都带上几千字。
- 字段格式只在 `automations`、`status` 的返回里给，工具说明只写用途：它每条消息都占用上下文，受 `context-continuity` 小窗口夹具约束。

### 4. Tests Required

- `testing/app-control.test.mjs`：设置校验、状态、更新内容与任务文字、字段合并与权限上限。
- `testing/app-control-desktop.test.mjs`：真实 Main 与 worker——三档出卡、不能记住、拒绝不改、计划消息与自动执行中只看、子代理与侧边追问没有这个工具。
