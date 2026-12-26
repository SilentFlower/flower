# 设置与管理页交互

## Scenario: 设置与管理页：模型库增删、离开确认与即改即存

### 1. Scope / Trigger

- 触发：改动 `model-library.mjs` 的 `removeModel`、`removeService`、`addModels`、`updateService`，Main 的 `delete-model`、`delete-service`、`add-models` 处理器，渲染层 `window.flowerManagement`（`guard`、`release`、`back`、`crumbs`），设置栏目侧栏，或管理页里即改即存的控件。

### 2. Signatures

```js
// preload → Main：在 serializeTaskChange 内先 requireModelChange(revision)，再 applyLibrary(next)
deleteModel(serviceId, modelId, revision)
deleteService(serviceId, revision)
addModels(serviceId, ids, revision)                   // ids：1–50 个模型名
// model-library.mjs（纯函数，返回新服务库）
removeModel(library, serviceId, modelId)
removeService(library, serviceId)
addModels(library, serviceId, ids)
replaceService(library, service, activeId = service.id)
// 渲染层 window.flowerManagement
show(section, trigger) / leave(restore) / back(go)    // → Promise<boolean>，是否已切换
guard(section, isDirty)                               // isDirty: () => boolean
release(step)                                         // step 可为 async；→ Promise<boolean>
crumbs(nav, [{ text, go? }])                          // 最后一项为当前页，空数组隐藏
```

### 3. Contracts

- 模型库：
  - `publicService(service).models[]` 带 `context`（`describeContextWindow(model)` 的结果）与 `pricing`（`describePrice(baseUrl, model)` 的结果，都按模型条目解析目录 ID），只用于展示，不写入 `model.json`；逐字比较持久化记录的测试（含 Windows 脚本 `verify-model-presets-windows.mjs` 的 `savedModels`）要先去掉这两项。
  - 删除当前模型改选同服务的下一个，删最后一个取前一个；当前服务商不变。
  - 删除当前服务商时 `activeId` 移到下一个，删最后一个取前一个；Main 同时丢弃该服务的 `modelCatalogs` 缓存，写盘后不再含其地址与加密 Key。
  - `addModels` 去首尾空白、去重并跳过已有 ID；全部已有时返回原服务库；不改当前模型，服务原本没有模型时选第一个；不改 `activeId`。
  - `updateService` 编辑非当前服务商时保留 `activeId`；新建服务商成为当前。
- 离开确认：
  - `show`、`leave`、`back` 在当前页没有未保存修改时同步切换，调用者紧接着移焦点仍按原顺序生效；有修改时先调用注入的确认框：「放弃未保存的修改？」「「<栏目>」里的修改还没有保存。」，按钮「放弃」。
  - 登记了 `guard` 的表单：全局指令、模型编辑、MCP 添加与编辑、计划表单、代理「手动」地址（选了手动且与已保存值不同）、添加拒绝规则（与打开表单时不同）、记忆页的个人资料与偏好表单、伙伴编辑表单（`guard("partners", …)`）。表单里的「取消」是明确放弃，不再询问。
  - 跨多步的切换（先选会话再离开管理页、导航前进后退）用 `release(step)` 包住整次切换：确认后执行 `step`，期间的 `leave`、`show` 不再重复询问；结束或失败都在 `finally` 复位，失败留在原页时下次离开重新确认。
- 即改即存：开关、分段、色卡、滑杆保存成功后在本页状态行原位提示，文字以「已保存」开头（如「已保存，「每日待办」已暂停。」「已保存外观。」）；失败时控件回到实际生效的值并显示原因。
- 设置栏目：`workbench.dataset.managementKind` 为 `settings` 时 `#sidebar-settings` 取代 `.sidebar-main` 与 `.sidebar-footer`（搜索框随之隐藏），Ctrl+K 先 `leave(false)`，离开后再聚焦 `#session-search`；自动化、技能与扩展、伙伴为 `page`，仍是会话侧栏。返回按钮只有一个 `#settings-close-dialog` 节点，随模式移到 `#sidebar-settings` 或 `.management-top`。
- 设置搜索（`ui/settings-search.js`）：`#settings-search` 在设置栏目标题下，聚焦时从各栏目元素重建索引（页面名、`.settings-group-head h3`、`.settings-row` 的名称与说明、单选卡 `.settings-choice`、`label.settings-field` 自己的文字），只收录所属页里当前看得见的项（页内祖先没有 `hidden`：编辑子页打开时的总览、跟随系统时的代理地址都不收）；插件页只按页面名。输入时 `#sidebar-settings[data-searching]` 隐藏栏目导航，结果是不带 `data-setting` 的按钮（栏目数不变）；打开走 `show` 并过离开确认，目标仍可见才 `scrollIntoView` 并标 `data-located` 2 秒。Esc 只清空搜索（`preventDefault`，不返回工作台）；侧栏折叠时搜索收起、导航照常。
- 面板样式在 `ui/settings-panels.css`：成块内容用 `.settings-panel`（内容自己留边距，文字不贴边）、单选卡 `.settings-choice`、列表筛选 `.settings-tabs`、小标签 `.settings-tag`、图标底块 `.settings-tile`；设置行放进面板时写 `.settings-rows.settings-panel`。只有用量、联网、技能与扩展、插件四页用了面板，其余设置页仍是细线分隔的行。
- 技能与扩展的列表按「当前工作区 / 个人 / 插件提供 / 内置」分组（`[data-package-group]`），一行里点名称进详情、行尾直接启停，与详情页共用 `enableSwitch`；行按钮带 `data-package-kind`、`data-package-place`。「当前工作区」没有内容也留着，换工作区的入口在它的标题里；JSON 扩展一个都没装时不显示「扩展」筛选。内置子代理的 `description` 写给模型，界面用 `summary`。
- 插件页：外部插件一张卡（说明与「提供什么」标签来自清单，经 `external({ description, kinds })`），内置功能一格一个开关；基础插件合成「始终开启」一行、没有开关，加载失败时仍单独成格写明原因。
- 已自定义与恢复默认：`flowerUI.customized(anchor, changed, reset)` 把「已自定义」「恢复默认」放在 `anchor` 后面，各页在刷新显示与保存成功后调用，恢复走原有即改即存的保存路径。覆盖：自动压缩开关与阈值（分别恢复，默认开、80%）、使用记忆与自动归纳（默认开）、摘要模型（默认跟随当前模型）、AI 自动审核（默认开）、联网方式（默认 `native`）、代理连接方式（默认跟随系统）。用户自建的列表、全局指令、外观颜色（整页「恢复默认」）与「退出时更新」（macOS 由系统更新器决定）不在内。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 有运行或排队中的任务、正在压缩 | 「请等待运行和排队任务结束后再更改模型设置。」 |
| `revision` 不是当前 `modelRevision` | 「模型设置已变化，请重新打开模型选择。」 |
| 服务商不存在 | 「模型服务已变化，请重新打开设置。」 |
| 模型不存在 | 「模型已变化，请重新打开设置。」 |
| 删除服务的最后一个模型 | 「至少保留一个模型。」（界面上该菜单项停用并以 `title` 说明） |
| 删除最后一个服务商 | 「至少保留一个模型服务。」 |
| `ids` 为空、超过 50 个、不是数组或含无效模型名 | 「请选择要添加的模型。」 |
| 离开确认选「取消」 | 留在原页，输入保留，Promise 为 `false` |

### 5. Scenarios and Examples

- Normal：删除当前模型 `glm-4.6` → 当前模型改为下一个 `qwen-max`，`state.modelSettings` 与模型行同步。
- Base：只剩一个服务商时「删除服务商」停用；多选两个模型添加后当前模型不变。
- Incorrect use：

  ```js
  if (!(await management.release())) return;
  await select();                       // 抛错时页面留在原处
  await management.leave(false);
  ```

  选会话失败时「已放弃」标记残留，用户继续编辑后再离开不再确认，修改被直接丢弃。
- Correct handling：

  ```js
  await management.release(async () => {
    await select();
    await management.leave(false);
  });
  ```

### 6. Tests Required

- `testing/model-library.test.mjs`：`removeModel`、`removeService`、`addModels` 的选择规则与拒绝条件；编辑非当前服务后 `activeId` 不变；`publicService` 的 `context`。
- `testing/model-manage.test.mjs`：经真实 preload 与 Main 写盘；过期 `revision` 与运行中被拒。
- Windows `verify-settings-pages-windows.mjs`：全局指令、拒绝规则、代理手动地址改过后切栏目弹出确认，选「取消」留在原页；MCP、计划、技能开关的「已保存，…」提示；在设置栏目按 Ctrl+K 后 `data-management` 为空、焦点在 `#session-search`；删除服务商与规则的确认文案。应用更新就绪：经 `app.evaluate` 向窗口发 `flower:update` `{ kind: "desktop-update", update: { phase: "ready", version, notes, canRestart: true, … } }` 模拟（不需要真实更新源，重启后消失），断言「退出时更新 / 立即重启更新」在 `#desktop-update-notes` 上方（按钮与「更新状态」对齐，说明 `grid-column: 1 / -1` 铺满整行），说明按行分为 `li`、冒号前的字为 `strong` 标题，6 条时只显示前 3 条、`#desktop-update-notes-toggle` 为「展开全部」，点开后 6 条都在、按钮为「收起」且 `aria-expanded="true"`；3 条及以下不显示该按钮。

---
