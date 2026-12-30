# 设计：应用自管理工具

## 1. 现有约束与锚点

- worker 工具经 `hostCall("web", { op })` 交给 Main；`computerCall` 用 `authorizeVerdict(frame, signal, { request, risk, card })` 实现「每次都问」，`decide-approval` 对 `forced` 只收 `once`。
- 定时任务：`createAutomation` 的 `view/savePlan/enable/runNow/remove/preview/running`；`save-automation` 处理器另核对执行者、技能、推送渠道。
- 设置写入都在 `handle("set-…")` 里，经 `serializeTaskChange` 与 `persistChange`。
- 主会话固定开销受 `context-continuity` 小窗口夹具约束。

## 2. 方案

- 一个工具 `app`，动作：`status`、`automations`、`save_automation`、`pause`、`resume`、`run`、`remove`、`set`、`plugin`。字段格式放在 `automations` 与 `status` 的返回里，工具说明只写用途。
- 不为每个设置各做一个工具（固定开销大）；不让模型直接改配置文件（绕过校验、确认与界面同步）。
- `workbench/app-control.mjs` 只管文字与校验：把 Main 给的状态写成文字、合并定时任务字段、列出确认卡的行。读写由 Main 注入，沿用现有处理函数，不另写一份保存逻辑。

## 3. 契约

- 权限类别 `app`：三档默认都是 `ask`，任何规则都不适用；Main 总带 `risk`，所以不交 AI 审核、不能记住。
- 请求 `{ category: "app", action }`（一句话说明，进审计）；任务原文、指令全文只放 `card.rows`，不进裁决请求。
- 新建任务的工作区是当前对话的工作区；修改时没给的字段沿用原计划；`writeMode` 高于当前对话时报错，不静默降级。

## 4. 失败与并发

- 等确认期间值可能被用户自己改掉：批准后再读一次计划，已删除就报错；设置以批准的值为准。
- 运行被取消时卡片收回，不改。
- `automation.running(owner.id)` 为真（定时任务自己在跑）时拒绝改动，避免任务自我繁殖；用户在那条对话里继续说话时可以改。

## 5. 验证

- 单测：文字里没有密钥与地址、字段合并、越权报错、卡片内容。
- 真实 Main + worker：三档出卡、拒绝不改、批准生效并推送、计划消息与定时任务运行中只读、没有该工具的会话。
