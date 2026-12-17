# Design — 伙伴执行自动化

## 边界

- `automation.mjs`：计划与执行记录多一个可选 `partner`；新增执行者校验回调与 `removePartner`。调度、账本、推送不动。
- `main.mjs`：执行者校验、`launchAutomation` 给会话带伙伴、`save-automation`/`automation-skills` 按执行者、删除伙伴时暂停计划、`memoryCall` 放行自动化里的伙伴笔记、「和它的对话」三处不算自动化会话。
- `preload.cjs`：`automationSkills(workspace, partner?)` 多一个参数。
- 渲染层：`index.html` 自动化表单的「执行」、伙伴页的「自动化」一节；`ui/workbench-automation.js`（表单、计划行、对外的 `openPlan`）；`ui/partner-resources.js`（「自动化」一节）；`ui/partner-settings.js`（删除文案）；`renderer.js`（把 `openPlan` 交给伙伴页）；CSS。
- worker 不改：会话带 `partner` 后，身份、模型、笔记、专属技能与资料已经按 `register` 帧给到（父任务调研 2.4、上个子任务）。

## 数据

```js
// automation.json（格式与版本不变）
plan = { …原字段, partner?: <伙伴 UUID> }      // 没有时与之前逐字相同（Flower 执行）
run  = { …原字段, partner?: <伙伴 UUID> }      // newRun 复制，运行中改计划不影响这一次
```

- `planInput`：`partner` 不是 `undefined` 时必须是 UUID 字符串，否则「请选择有效的执行者。」；有值才写进计划（`...(partner && { partner })`）。
- 回退旧版：旧版 `load` 不校验计划字段，`enable`、到期派发在原对象上改，`partner` 留着；旧版 `newRun` 不复制它，所以按 Flower 执行；旧版编辑保存经 `planInput` 重建，丢掉 `partner`。这是 PRD R5 写明的限制，不另存文件（拆开账本要改调度、保留期和推送，代价远大于收益）。

## `automation.mjs`

```js
createAutomation({ …, executor = () => {} })
// executor(partner)：执行者不可用时抛出中文原因；savePlan（有 partner 时）、runNow（计划有 partner 时）、enable(true)（计划有 partner 时）调用
automation.removePartner(partner) → Promise<number>   // 把 partner 相同且启用的计划改为暂停（cursor 照 enable 的写法更新），返回暂停的个数；计划保留 partner
```

- `enable(id, true)` 先 `executor`，失败抛原因；`enable(id, false)` 不校验（删除伙伴后仍能暂停）。
- `runNow` 在 `workspace(plan.workspaceId)` 之后 `executor(plan.partner)`。
- 到期派发不调用 `executor`：启动时由 Main 的 `launchAutomation` 判断，失败记在这次运行上（与「工作区已移除」相同的路径）。

## Main

- 执行者校验（同一个函数，传给 `createAutomation` 的 `executor`，`save-automation` 与 `launchAutomation` 也用）：

  ```js
  function requireExecutor(id) {
  	if (partners.get(id)) return;
  	throw new Error(
  		partners.unavailable()
  			? "伙伴资料暂时无法读取，不能由伙伴执行；重启 Flower 后再试。"
  			: "执行这项自动化的伙伴已删除，请重新选择。",
  	);
  }
  ```

  伙伴目录读不出时 `partners.get` 一律为空，原文案「为免覆盖，本次不能修改」说的是改伙伴，这里另写原因。
- `launchAutomation`：`automationWorkspace` 之后、核对工作区之前 `if (run.partner) requireExecutor(run.partner)`；`addAcceptedSession({ …, automation: true, ...(run.partner && { partner: run.partner }) })`。其余不变：`submitRequest(run.id, { input, skill })` 已按 `partnerOf(owner)` 复核技能，`getSessionRuntime` 的 `partnerFrame` 给身份与模型，`subagents` 仍为 `inline`。
- `save-automation`：工作区处理之后，`if (input?.partner !== undefined) requireExecutor(input.partner)`，再 `skills.resolve(workspace, input.skill, undefined, undefined, input?.partner)`（技能按执行者复核）。
- `automation-skills(workspaceId, partner?)`：`skills.available(workspace, partners.get(partner)?.id)`；伙伴已删除时只列本机技能（表单里「已删除的伙伴」那项也能列技能）。
- `remove-partner`：知识删除之后 `await automation.removePartner(id).catch((error) => log({ category: "partner-automation-pause-failed", reason: error.message }))`。账本 `changed` 会推 `automation-changed`。
- `memoryCall`：先判断写笔记分支（`scope === "partner"` 或 `p` 编号）再判断 `owner.automation`：

  ```js
  if (!owner) throw new Error("只有主会话可以修改记忆。");
  if (note) { if (!partner) throw …; 写笔记 }
  if (owner.automation) throw new Error("只有主会话可以修改记忆。");
  ```

  偏好在 worker 已被「自动化运行只能查看记忆。」拦下，这里是兜底。侧边追问仍因 `!owner` 被拒。
- 「和它的对话」不含自动化会话：`partnerChats(id)` 过滤 `!entry.automation`（`open-partner-chat` 的最近一条与新对话工作区、`partnerView.chats` 都用它）；`sidebarPartners` 收集 `latest` 时跳过 `automation`。`scheduleTidies` 改为按 `entry.partner === id` 的全部会话（含自动化）取最新活动，因为自动化运行里可能写了笔记。

## 渲染层

- 自动化表单（`index.html`）：工作区那一行之后加 `<label class="settings-field" for="automation-partner">执行<select id="automation-partner"></select></label>`，进 `themeFields`（「执行」）。
  - `showPlan(plan)` 读 `host.listPartners()`（有 `writeMode`），选项为「Flower」（值 `""`）与各位伙伴；`plan.partner` 不在列表时加一项「已删除的伙伴」。读到之前先用侧栏 `state.partners` 里的名字占住原值。伙伴列表读不出时只有「Flower」，并在 `editStatus` 写原因。
  - 换执行者：选了伙伴时 `automation-permission` 设为它的 `writeMode`；再 `syncSkills()`（`host.automationSkills(workspace, partner)`），换工作区同样带上执行者。
  - `formFields` 加执行者；提交体 `...(partner && { partner })`。
  - `openPlanMenu` 的「复制」沿用 `plan.partner`。
- 计划行：`plan.partner` 在 `state.partners` 里时 `package-mark` 换成 `window.flowerPartnerAvatar.node(badge)`，说明在工作区之后插「<名字>执行」；不在时插「执行者已删除」（`state.partnersUnavailable` 时也按这个写，原因由伙伴页给出）。
- 对外：`automationSettings.openPlan({ plan?: id, partner?: { id, writeMode } }, trigger)`：`await management.show("automation", trigger)`（经离开确认，被取消时返回）；有 `plan` 时读 `automationState()` 找到后 `showPlan`，已删除写「这项自动化已删除。」；否则 `showPlan({ partner: partner.id, writeMode: partner.writeMode })`。
- 伙伴页（`ui/partner-resources.js`，与两节同一个 `show/hide`）：`#partner-automations`（标题「自动化」、`#partner-automations-meta`「N 项」、`#partner-automation-new`「新建自动化」、`#partner-automations-list`、`#partner-automations-status`）。行写名称与「每天 09:00 · 下次 12-18 09:00」或「… · 已暂停」，行内「编辑」。频率与时刻文字复用自动化页的写法：`workbench-automation.js` 把 `timingText` 移到模块级，与 `whenText` 一起挂在已有的 `window.flowerSchedule` 上，避免两份。`createPartnerResources(host, { confirm, openPlan })`，`renderer.js` 传 `automationSettings.openPlan`（`partner-settings.js` 转交）。
- 删除确认文案改为 PRD R4 的写法。

## 兼容与回退

- 没有执行者的计划、执行记录、会话与 `register` 帧逐字不变；worker、提示词、工具不改。
- 代码回退：删掉 `partner` 字段即回到原状；由伙伴执行时生成的会话带 `partner`，旧版按伙伴私聊显示（与伙伴私聊会话同样的回退表现）。

## 测试

- `testing/automation.test.mjs`：`partner` 非 UUID 报错、没有时计划与执行记录没有这个键；`newRun` 复制；`executor` 在保存、立即执行、启用时调用，暂停不调用，抛出时原样报错；`removePartner` 只暂停它的、返回个数、计划保留 `partner`。
- 新文件 `testing/partner-automation-desktop.test.mjs`（真实 Main、worker 与两个回环模型，写法同 `partners-desktop.test.mjs`）：伙伴 A 固定快速服务、权限自动编辑、有专属技能与资料；`automationSkills(workspace, A)` 含专属技能；保存带 `partner` 的计划；立即执行：请求发往快速服务、系统提示含「【伙伴身份】」与笔记段、工具含 `skill` 清单里的专属技能与 `knowledge`、会话 `partner` 摘要；回环模型在运行里 `memory save` 记下笔记成功、`scope: "workspace"` 被拒；`openPartnerChat(A)` 不选中自动化会话；`state.partners` 的 `activeAt` 不变、`listPartners` 的对话数为 0；删除 A 后计划 `enabled: false`、启用与立即执行被拒、改为 Flower 保存后可以启用，执行时没有伙伴段；没有执行者的计划的系统提示、工具定义与另一条普通会话相同。
- Windows `verify-partners-windows.mjs` 新增一段（在删除伙伴之前）：伙伴页「新建自动化」跳到预选执行者与权限的表单、保存后计划行是头像与「<名字>执行」；立即执行后会话行带头像、回复署名伙伴；伙伴页「自动化」一节列出它、「编辑」打开表单；侧栏点伙伴打开的不是这条。删除伙伴一段加：计划行「执行者已删除」、启用被拒。深色 660 窄窗不溢出。回跑 `verify-automation-plus-windows.mjs`、`verify-workbench-automation-windows.mjs`。
