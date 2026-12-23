# 技术设计：功能整理

## 1. 现有约束与真实锚点

- 子代理派发：`packages/agent-runtime/src/subagents.ts` `tool()` 的 `taskProperties`（`agent/task/title/model`），`TaskInput`、`link`（`types.ts` `SubagentLink`，持久化在父会话快照）；子会话授权时宿主拿到 `scope.parent`（即 link）。桌面 `worker.mjs` 授权时按角色定 `route`（`ref`、`offline`），`streamModel` 发 `model` 帧（`reasoningOff`、`modelRef`、`offline`），`runtime-host.mjs` `modelRequest` 逐字段透传给 Main `gateway()`，Main 用 `modelFor(ref)` 或当前 `{settings, model, reasoning}`，`reasoning` 来自 `model-library.mjs` `runtimeSelection` → `selection()`（模型条目存的 `effort`，失效时落到最左档）。档位全集 `levels = off…max`，规范 `reasoning-effort.md`、`agent-runtime/backend/subagents.md`、`subagents-configurable.md`。桌面不开放子代理选模型（`subagentPolicy` 不给 `models`）。
- 卡片：`ui/subagents.js` `summaryRow` 的 `subagent-meta`（状态 · 耗时），行数据来自 `worker.mjs` `subagentRow()`；档位中文名在 `renderer.js` `effortNames`。
- 验收：`verify-usage-windows.mjs` 第 3 阶段推 `null, {status: 400}`，期望该轮失败；自 `nativeOn` 对回环模型也开启自带搜索后，网关 `openModelStream` 遇 400 会去掉搜索字段重试一次（`gateway.mjs`「服务商不认搜索字段」），这次 400 被吸收。`verify-markdown-windows.mjs` 断言流式后 `#thread-scroll.scrollTop` 不变；长会话任务开启滚动锚定后，浏览器靠改 scrollTop 让视口内容不动（实测：旧版 scrollTop 不变但视口内容上移 4px，新版 scrollTop 1600→1596 而内容不动）。
- 设置：内置设置页是内置插件经 `ctx.settings.add` 登记，`management.js` `renderSettingsNav` 只增删 `[data-setting], hr`；设置行多为 `index.html` 里静态的 `.settings-group/.settings-row`，外观页由 `theme-settings.js` 生成；进入设置时侧栏会话搜索隐藏，Ctrl+K 先离开设置再聚焦会话搜索（`settings-and-management.md`）。验收依赖：`verify-settings-pages-windows.mjs` 断言恰好 13 个 `[data-setting]`、`verify-ui-screens-windows.mjs` 遍历 `[data-setting]`。
- 有固定默认值的简单设置：自动压缩 `{auto: true, threshold: 80}`（Main `ui.saveCompaction`）、使用记忆与自动归纳（默认开，`host.setMemoryEnabled/AutoLearn`）、摘要模型（`null` 为默认模型）、AI 自动审核（默认开，`setAutoReview`）、联网方式（`setWebMode`，缺省模型自带搜索）、代理（缺省 `system`）。都是即改即存。「退出时更新」不算：macOS 上由原生更新器的准备状态决定，改不回去。这些控件的位置各页不同（有的在分组标题旁，摘要模型是独立的 `label`），没有统一的行结构。
- 动效：`--motion-fast/normal/slow`（120/160/220ms），「减少动效」时归零；已有 `@starting-style` + `allow-discrete` 的先例（模型选择弹层）。提示条 `ui/toast.js` `durations = {neutral: 4000, error: 8000, action: 8000}`，悬停暂停、最多 3 条，移除时直接 `remove()`；`ui/README.md` 写着时长。

## 2. 方案对比

| 项 | 最简方案（采用） | 放弃的方案与原因 |
| --- | --- | --- |
| 子代理档位 | 工具参数 `thinking`（宿主在 policy 里声明可选值），经 link → 授权 route → model 帧 → `gateway` 覆盖档位，Main 就近取该模型支持的档 | 在角色设置里固定档位：主代理按任务难易选才是要的能力，固定档位做不到；也不开放选模型 |
| 就近取档 | `selection(service, catalog, wanted)` 增一个可选参数，档位不在 `available` 时按 `levels` 下标取最近一档（并列取低） | 另写一套档位映射：会和各协议的 `thinkingLevelMap`、关思考方式分叉 |
| usage 验收 | 改推 `{status: 401}`（不重试、不触发搜索回退） | 推两次 400：会依赖网关回退的实现细节 |
| markdown 验收 | 记下视口顶部的元素，比较它相对滚动区的位置（≤1px） | 关掉滚动锚定再比 scrollTop：等于不测真实行为 |
| 设置搜索 | 打开设置时从各页元素里读出页面名、分组名、行名与说明建索引，结果显示在设置导航位置 | 维护一份手写的设置清单：和页面会漂移 |
| 已自定义 | 共用一个小函数 `flowerUI.customized(row, changed, reset)` 在行里显示标签与按钮，各页在刷新显示时传入「是否不同于默认」与恢复方法 | 统一的设置模型与默认值注册表：各设置分散在 Main 不同存储，改造面过大 |
| 提示时长 | 普通提示按字数：`2000 + 80 × max(0, 字数 − 10)`，上限 6000；错误与带操作 8 秒不变 | 新增 success 色调逐处改调用：调用点多，且仍要处理长的普通提示 |
| 动效 | 弹窗、菜单弹层用 `@starting-style` 与 `allow-discrete` 做进出；设置与管理页内容、右栏内容淡入；窄窗抽屉滑入；提示条退出淡出 | 侧栏与右栏宽度动画：会让原生浏览器视图、打开右栏时扩宽窗口与冻结聊天列、长会话排版逐帧重算，`verify-panel-layout` 的宽度比较也会失准 |

## 3. 精确契约

- `subagents.ts`：`SubagentPolicy.thinking?: readonly string[]`（宿主允许的档位，不给则工具不提供该参数）；`taskProperties.thinking = { type: "string", enum: policy.thinking, description: "可选的推理档位，缺省按子代理所用模型的设置" }`（单个派发与 `tasks[]` 都可用）；不在名单内由工具参数的枚举校验整批拒绝（pi 先于运行时校验，不另写运行时检查），一个也不派出；`TaskInput.thinking`、`SubagentLink.thinking?`（续跑、追加沿用同一 link）。`capabilities` 动作返回 `thinking` 名单。
- 桌面 `worker.mjs`：`subagentPolicy` 给 `thinking: ["off", "low", "medium", "high"]`；授权时 `route.thinking = scope.parent?.thinking`；`streamModel` 的 model 帧带 `thinking`（摘要请求 `reasoningOff` 时不带）；`subagentRow()` 带 `thinking`。
- `runtime-host.mjs` 透传 `thinking`（只认 `levels` 里的字符串）；`main.mjs` `gateway({..., thinking})`：有 `thinking` 时当前模型分支为 `{ settings, ...runtimeSelection(settings, catalogFor(settings), thinking) }`，指定模型分支为 `modelFor(ref, thinking)`（同样带 `settings`），否则不变；`reasoningOff` 仍最后生效。
- `model-library.mjs`：`selection(service, catalog, wanted?)`、`runtimeSelection(service, catalog, wanted?)`、模块内部 `nearestEffort(available, wanted)`（`available` 为空返回 `undefined`；`wanted` 在内原样；否则按 `levels` 下标距离最近，并列取低），经 `runtimeSelection` 测真实结果。不支持推理的模型 `available` 为空，结果没有 `reasoning`，与现在一致。
- 卡片：`summaryRow` 的 meta 在有 `thinking` 时追加「思考 高」（名称取 `effortNames`，经 `actions.subagents` 传入 `effortName(level)`，不在 `subagents.js` 里另抄一份）。
- 设置搜索：`#sidebar-settings` 标题下加 `input#settings-search`（`type="search"`，placeholder「搜索设置」）与结果列表 `#settings-search-results`（`role="listbox"`，条目不带 `data-setting`）。查询非空时隐藏导航按钮、显示结果；条目文字「页面 › 设置项」；回车或点击打开页面（`flowerManagement.show(id)`，过离开确认），把匹配的 `.settings-row`/`.settings-group` 滚到视口并加 `data-located` 2 秒高亮；Esc 清空并 `preventDefault()`（不触发管理页的 Esc 退出）。索引在每次聚焦搜索框时重建：各设置页的标题、`h3` 分组名、`.settings-row` 的名称与说明，只收录在所属页里当前看得见的（排除页内另开的编辑子页、按条件隐藏的字段，如代理为跟随系统时的地址框；所属页本身因别的页显示而隐藏不算）；插件页只用页面名。打开后目标仍不可见时只打开页面、不定位。侧栏折叠时搜索框与结果收起、导航恢复。Ctrl+K 不变。
- 已自定义：`foundation.js` 增 `customized(holder, changed, reset)`：`holder` 是各页指定的挂载元素（开关所在的分组标题、行名或摘要模型的 `label` 旁），在里面放 `span.settings-custom`「已自定义」与 `button.settings-reset`「恢复默认」，`changed` 为假时移除；重复调用只更新显隐。各页在现有刷新显示的位置与保存成功后调用；`reset` 调各自已有的保存接口写默认值（自动压缩的开关与阈值分别恢复，保留另一项当前值）。
- 提示：`durations.neutral` 改为按字数计算（见上），`error`、`action` 与显式 `duration` 不变；移除时加 `data-leaving`（立即 `inert`，操作按钮不能再点）淡出 `--motion-fast` 后再 `remove()`（减少动效时立即移除）。`ui/README.md` 同步。
- 动效：`dialog` 与 `::backdrop`、`[data-region="menu"]:popover-open` 与权限、联网选择框（`.write-mode-picker` 等不带菜单标记的弹层）进出用 `--motion-fast` 的透明度（弹窗另加 0.98→1 缩放），退出沿用模型选择弹层已有的 `display`、`overlay` 离散过渡写法，`close()`/`hidePopover()` 仍同步完成（`open` 属性立即去掉，脚本与验收看到的状态不变）；`.management-pane:not([hidden])`（栏目切换只换子页）与 `#workspace-panel:not([hidden]) > *` 内容只做透明度淡入（不改位置，`getBoundingClientRect` 不受影响，原生浏览器视图定位不变）；窄窗抽屉不加位移动画（位移会让 Main 按瞬时位置裁剪原生视图）。全部引用 `--motion-*`，「减少动效」时为 0。不新增变量。

## 4. 并发、失败与回滚

- 档位：旧会话快照里的 link 没有 `thinking`，行为不变；`thinking` 不合法时整批拒绝、不派出任何子代理（与 `model` 一致）。模型改了或档位能力变了，按请求时的 `available` 就近取，不存派生结果。前台、异步、后台与续跑同一 link，档位不变。
- 设置搜索：打开结果走 `flowerManagement.show`，原有离开确认照常；页面在结果打开后才挂载的（插件页）只跳页面。索引只读 DOM，不缓存跨页面状态。
- 已自定义：恢复默认走与用户手动切换相同的保存路径，失败时沿用该页现有的错误提示，标记按保存后的真实值刷新。
- 动效：只改样式与提示条移除时机；提示条淡出期间同文案再次提示时先完成移除再新建（队列逻辑不变）。

## 5. 真实行为验证计划

- 单测：`agent-runtime` 子代理测试（`thinking` 进 link、非法档位经参数校验整批拒绝且零派发、没有 `thinking` 名单时参数不出现）；`model-library` 就近取档（在内、取最近、并列取低、空集）与 `runtimeSelection` 覆盖档位；桌面 `subagents.test.mjs`（派发带 `thinking` 时 model 帧带档位、Main 发请求的 `reasoning` 为就近档；摘要请求不带）；`toast.test.mjs`（按字数的时长、错误 8 秒、淡出后移除）；设置搜索与已自定义的 linkedom 单测（索引、结果、跳转后 `data-located`、`customized` 显隐与恢复调用）。
- Windows：usage、markdown 修正后通过（markdown 选稳定的正文段落作参照，正在增长的代码块节点会被替换；横向滚动断言保留）；子代理验收里派一次带 `thinking: "high"`（夹具给模型声明 `capability: { mode: "standard", levels: ["off", "high"] }`，回环模型记录请求的 `reasoning_effort`，父请求与子请求各自核对；另保留无推理能力的情形）；新增设置搜索与恢复默认验收；ui-screens 截图对照（弹窗、菜单截图等待已有 450ms）、settings-pages、panel-layout、management-pages、model-suite、plugins、subagents、subagent-config 回归与长会话。
- 写后 `ftl red-team --mode diff`（两轮停损）。

## 6. 分步实现

1. 验收修正（usage、markdown），在当前版本上跑通。
2. 子代理推理档位（运行时、桌面工作进程与 Main、卡片、规范 `subagents.md`、`subagents-configurable.md`、`reasoning-effort.md`）。
3. 设置搜索与已自定义、恢复默认（规范 `settings-and-management.md`）。
4. 动效与提示时长（`ui/README.md`、`ui-tokens-and-markers.md` 动效一节）。

每步单测与对应 Windows 验收；全部完成后一次写后红队与回归，确认后提交（可按步拆成几个提交）。

## 7. 写前红队修订记录（第 1 轮，全部采纳）

- P1 当前模型分支覆盖档位时丢 `settings` → 当前模型分支保留 `settings`，`reasoningOff` 最后生效。
- P1 设置搜索命中页内条件隐藏的项（编辑子页、代理地址）→ 只收录所属页里当前看得见的项，打开后仍不可见只打开页面。
- P1「已自定义」假定统一行结构 → `customized(holder, …)` 由各页指定挂载位置；自动压缩保存后刷新、两项分别恢复。
- P1「退出时更新」macOS 上恢复不了 → 移出范围。
- P1 窄窗抽屉位移动画让原生浏览器错位 → 不做抽屉位移，右栏只淡入。
- P2 非法档位由 pi 的参数校验先拒绝 → 不另写运行时检查，验收看整批拒绝与零派发；验收夹具声明推理档位；栏目切换与权限、联网选择框补上动效。

## 8. 实现记录（2026-12-23）

- 验收修正：usage 改推 401；markdown 改为在测试侧记下视口顶部顶层块的序号与开头文字，比较它相对滚动区的位置（不改页面 DOM）。排查确认两项都是脚本过时：400 被自带搜索回退吸收；开启滚动锚定后旧版 scrollTop 不变但内容上移 4px，新版 scrollTop 1600→1596 而内容不动。
- 子代理推理档位：按 §3 落地；桌面卡片标签用独立类名 `.subagent-thinking`（与「后台」同样式，`.subagent-mode` 在验收里按唯一元素定位）。
- 设置搜索与已自定义：按 §3 落地；外部插件的设置页由 `management.js` 在导航按钮上标 `data-external`，搜索不收录页内内容；Esc 处理覆盖搜索框与结果区；自动压缩保存失败后按最新状态回填。
- 动效：与设计的差异——弹窗、菜单与选择框只做入场淡入，关闭立即消失（原生视图在弹层关闭时立即恢复，淡出会被盖住；关闭后残留期间元素在自动化里仍算可见，会让验收偶发失败）。提示条保留淡出（自己控制移除时机）。
- 测试内存事故与修正：两次 WSL 卡死（单个测试进程 7.9 GB、10.4 GB）均因断言失败时 Node 以 `depth: 1000`、`getters: true` 打印 linkedom 节点，把互相引用的文档图反复展开（两个元素的文档也要 786 MB）；变异检查故意让测试失败时触发。修正：新增 `testing/dom-assert.mjs`（含节点时按引用比较、失败只打印简短描述），9 个用 linkedom 的测试改从它导入，`test-guards.test.mjs` 守卫；直接比较节点的 26 处断言另改为布尔判断。之后单测一律逐个文件、限堆 1 GB、超时 120 秒并记录峰值（各文件 57–168 MB），复现原场景由 10.4 GB 降到 88 MB。
- 写后红队：第 1 轮（因内存事故中途停止后重跑）P1 × 3（守卫漏掉辅助函数返回的节点、自动压缩恢复保存失败后界面与实际不一致、markdown 验收给参照节点加属性致其被替换）、P2 × 3（外部插件页内容被收录、结果上 Esc 退出设置、设置搜索验收视口判断不准）全部采纳；第 2 轮 PASS。新测试与守卫均做过去掉修复即失败的反证。
