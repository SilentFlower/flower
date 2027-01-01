# 工作台跨层契约索引

> `@flower-ai/flower-desktop` 的跨层契约按功能域分文档；按改动模块按需读取。

| 文档 | 覆盖范围 |
|------|----------|
| [自动化调度与推送（校验矩阵与测试）](./automation-verification.md) | 自动化执行、伙伴执行者与通知推送的错误矩阵、场景与测试清单 |
| [自动化调度、模板库与推送（契约与签名）](./automation.md) | 间隔与 Cron 调度、模板库、自动归档与飞书/钉钉推送渠道契约 |
| [操作电脑](./computer-use.md) | `computer` 工具：驱动子进程、四类动作确认、停止与审计脱敏，操作各类软件的实测写法 |
| [应用自管理](./app-control.md) | `app` 工具：看版本、设置、插件与定时任务；改动每次弹卡片，密钥与登录不碰 |
| [Agent 操作右栏浏览器](./browser-agent.md) | `browser` 工具的审批、动作、上传、运行占用与结果附注（对话框、下载） |
| [内置浏览器宿主](./builtin-browser.md) | 原生 `WebContentsView`、持久分区、标签与休眠、CDP 连接与弹窗注入、下载、标签记录与右栏界面 |
| [Git 拉取、推送与分支切换](./git-sync-and-branches.md) | `gitSync` 阻断顺序、只快进、推送确认哈希与上游、联网互斥与分支切换 |
| [目标模式续轮与清单](./goal-mode.md) | 目标模式开关、续轮、清单、目标条与计划模式互斥 |
| [长会话的时间线渲染](./long-session-rendering.md) | 屏幕外轮次跳过渲染与例外、滚动锚定、按轮次恢复阅读位置、跳转前排好沿途轮次、流式只更新动过的轮次、重绘路径值没变不写 |
| [Markdown 代码高亮与公式渲染](./markdown-and-katex.md) | 渲染库打包裁剪、共享分词、裸网址截断、表格外框、KaTeX 与复制导出 |
| [记忆、偏好与会话摘要（校验矩阵与测试）](./memory-verification.md) | 记忆工具、自动归纳与摘要整理的错误矩阵、场景与测试清单 |
| [记忆、偏好与会话摘要（契约与签名）](./memory.md) | 资料与偏好、`memory` 工具、自动归纳、本次用到的记忆与整理以前会话契约 |
| [模型请求重试、空闲超时与失败分类](./model-retry-and-errors.md) | 正文前重试、空闲超时、`model-retry` 帧与失败分类落盘 |
| [直接对话：不选工作区也能用](./direct-chat.md) | 每条对话自己的文件夹、共用编号的比较与缓存、备用位置、清理与回收站 |
| [多目录工作区与附加目录权限](./multi-dir-workspace.md) | 附加目录管理、工作区路径解析与跨目录权限边界 |
| [多协议服务商接口与鉴权](./multi-protocol-providers.md) | 多协议接口、地址规范、鉴权方式与输出上限 |
| [应用自身的运行记录](./app-events.md) | 白屏、闪退、点了没反应时怎么看日志；`app-events.mjs` 的统一记录点、显卡卡住的自动处理 |
| [网络代理、运行日志与诊断导出](./network-proxy-and-diagnostics.md) | `network.json`/`net.fetch`/代理与运行日志脱敏、诊断导出 |
| [诊断包：带上原始对话](./diagnostic-pack.md) | 调用记录、整理与脱敏、可疑处判断、导出弹窗与开发者展开命令；新增保存密钥的地方要登记 |
| [伙伴之间当场委派](./partner-delegation.md) | 交给伙伴工具、往来记录、往来卡片与审批归属 |
| [伙伴群聊与轮流发言](./partner-group-chat.md) | 群组、成员隐藏会话、轮流发言与群聊面板 |
| [伙伴群聊分工（校验矩阵与测试）](./partner-group-division-verification.md) | 群聊分工错误矩阵、典型场景与桌面/Windows 测试清单 |
| [伙伴群聊分工：负责人、计划卡与交接（契约与签名）](./partner-group-division.md) | 群负责人、自动/手动拟计划、逐步交接、暂停/恢复与界面状态契约 |
| [伙伴：核心契约](./partners-contracts.md) | 伙伴目录、私聊隔离、模型回退、笔记版本、专属技能、参考资料、定时整理与管理页契约 |
| [伙伴：范围与接口签名](./partners-signatures.md) | 伙伴目录、对话、模型、笔记、专属技能、参考资料与头像接口签名 |
| [伙伴：校验矩阵与测试](./partners-verification.md) | 伙伴模块错误矩阵、典型场景与单元/桌面/Windows 测试要求 |
| [计划模式开关与审阅卡](./plan-mode.md) | 计划模式开关、计划消息授权与审阅卡交互 |
| [本机排队插话与侧边追问会话](./queue-steer-and-sidechat.md) | 运行中本机排队消息与插话（steer）、侧边追问会话 |
| [推理档位与关闭思考请求字段](./reasoning-effort.md) | Anthropic / Gemini / Responses 推理档位与关闭思考请求字段映射 |
| [重新回答与全局快捷键](./regenerate-and-shortcuts.md) | `regenerate-turn` 先移除再撤销、失败并入草稿、`flowerShortcuts` 与 inert 守卫 |
| [官方插件](./official-plugins.md) | 安装包外另下载的能力（Office 文档）：组件清单、续传与核对、启停与删除、企业下载地址 |
| [官方插件的技能单独更新](./official-skills.md) | 签名清单、选版与作废、一条对话定下一版不换、发布动作 |
| [看文档画面](./document-view.md) | `view_document`：PPT、Word、PDF、Excel 转成图片给模型看，没启用时询问、组件进程与打组件 |
| [制作和修改文档](./office-python.md) | `prepare_python`、插件技能 `office-pptx`、三种命令环境的写法与审批边界 |
| [对话附件](./attachments.md) | 任何文件都能当附件、批量加入部分失败、文档文字提取与接着读、读不懂时的说明、分叉时改写附件引用 |
| [回复路径核对、@ 补全与交付卡片](./reply-paths-and-mentions.md) | 回复路径核对 IPC、输入框 @ 文件补全清单、交付卡片元信息 |
| [右栏文件编辑、目录操作与全文搜索](./right-panel-editor-and-search.md) | 右栏文件在线编辑保存、新建/改名/删除与全文搜索 |
| [右栏仓库参数、打开方式与 Monaco 查看](./right-panel-monaco-and-openwith.md) | Git `repo` 参数、差异全文、`open-with`、1 MiB 文本预览、Monaco 内嵌页与终端 |
| [正文索引、会话搜索与删除确认](./session-search-and-lifecycle.md) | 正文全文索引、会话搜索、中断恢复与删除会话先确认 |
| [会话标题、全局指令与统一扩展目录](./session-titles-and-instructions.md) | 会话自动标题与 AI 重命名、全局指令与 FLOWER.md、主区工具与统一技能扩展目录 |
| [更新渠道与更新日志](./update-tracks.md) | 稳定版/测试版只决定读哪份清单、切换同步完成、回执分文件、不降级、日志合并与测试版判断 |
| [设置与管理页交互](./settings-and-management.md) | 模型库增删、`flowerManagement` 离开确认、即改即存与 Ctrl+K |
| [界面变量、区域标记、公共样式与主题服务](./ui-tokens-and-markers.md) | 皮肤可覆盖的公开变量与区域、部件标记清单，写死值守卫，危险样式与菜单统一外观；皮肤登记、层叠与快照回落，窗口底色同步，侧栏换边 |
| [渲染层插件内核与登记入口](./ui-plugin-kernel.md) | 插件定义与激活、出错隔离、作用域与停用确认，设置栏目、整页与侧栏入口由登记生成，内置插件守卫 |
| [插件的界面编排：四边区域、输入框与消息版式](./ui-plugin-layout.md) | 插件在窗口四边加区域（网格留内边距、固定层与右栏宽度扣边、扣边后的窄窗判定、浏览器视图重报） |
| [插件的整体骨架与标题栏编排](./ui-plugin-skeleton.md) | 网格模板重排侧栏、主区、右栏与插件区域（ID 级规则不动内置网格、轨道变量表达各状态、大零件不搬 DOM），停靠方向、放大与抽屉、设置页让位，标题栏内容编排 |
| [插件的交互入口：右键菜单、快捷键、系统通知与托盘](./ui-plugin-entries.md) | 原生右键菜单的插件条目（主进程菜单 150 毫秒内向页面要条目、只认最近一次菜单），Mod+Shift+字母快捷键与撞键提示，通知限频与前台改提示条，托盘分组，页面换了 resetPageState |
| [插件的零件替换：输入区、发送键与回复正文](./ui-plugin-parts.md) | 外层保留、插件挂载加更新，`#prompt` 仍是文字来源（写入拦截、按键与组字桥接、切会话作废旧接口），正文替换期间内置 Markdown 暂停 |
| [插件的回复扩展与公共部件](./ui-plugin-messages.md) | 主会话回复的插件按钮、按语言渲染代码块（占位保留与重画条件）、设置页公共部件 |
| [用户插件：插件包、安装与加载](./user-plugins.md) | 插件包清单与接口版本、三步安装与回滚、插件协议与 CSP、安全启动、卸载 |
| [插件能力层：技能、子代理、MCP、模型预填、配置项与网络请求](./plugin-capabilities.md) | 清单 contributes/network、主进程记录启停与发布闸、来源分层、插件 MCP 目标与 plugin:<id>/<服务> 审批、配置加密、ctx.fetch 逐跳核对 |
| [企业安装包：策略、必装扩展、登录关卡与企业更新](./enterprise-package.md) | enterprise.json 校验与身份并存、package:enterprise、企业更新频道、插件限制、三条件初始化与阻断页、登录关卡与运行拦截 |
| [Mac 企业包](./enterprise-mac.md) | Linux 组包与 Mac 换版 |
| [企业改名过渡](./enterprise-rename.md) | 改产品名或资料目录名后：资料目录改名与联接、安装目录随更新换新、旧图标与用量，什么时候能删 |
| [受信扩展的会话接口](./extension-sessions.md) | api.sessions 派活、补记、代用户裁决，通话标记与首发互斥 |
| [受信扩展的事件与裁决](./extension-hooks.md)、[审计快照队列](./audit-spool.md) | api.on 事件、api.intercept 裁决、api.spool 快照 |
| [受信扩展：随安装包提供的扩展与主进程接口](./trusted-extensions.md) | resources/extensions、主进程 activate(api)、扩展工具走 MCP 审批（ext:<id>）、系统提示、页面调用 |
| [侧栏入口、工作区分组与首页标签](./sidebar-home-and-workspaces.md) | 常驻搜索筛选、`sessionList` 折叠、`carryPrompt` 与工作区菜单 |
| [侧栏会话时间、归档与免打扰](./sidebar-time-archive-dnd.md) | `createdAt`/`activeAt` 日期分组、归档与撤销、免打扰提醒策略 |
| [目录型技能、范围同步与「/」菜单](./skills-and-slash-menu.md) | 个人/工作区/伙伴目录型技能、覆盖优先级、导入导出与「/」菜单 |
| [子代理可配置角色与工作流](./subagents-configurable.md) | 个人与工作区角色目录、模型覆写、点名、汇报与工作流 |
| [子代理接入契约](./subagents-integration.md) | 子会话授权与存储、审批路由、删除回收、卡片复用与右栏归并 |
| [推理预览与思考时间线](./thinking-preview.md) | 推理预览旁路、`detail`/`parent` 转发与历史 `thoughts` |
| [工具权限与 MCP（校验矩阵与测试）](./tool-permissions-and-mcp-verification.md) | 工具权限、AI 自动审核与 MCP 错误矩阵、场景示例与测试清单 |
| [工具权限、AI 自动审核与 MCP（契约与签名）](./tool-permissions-and-mcp.md) | 三档裁决、完整命令/固定位置规则、运行中切换权限、AI 自动审核与 MCP/OAuth 契约 |
| [用量与费用统计](./usage-and-cost.md) | `price` 解析顺序、`onUsage` 归属、`usage.json` 与 `sessions/usage/` 账本 |
| [联网：读取网页与搜索（校验矩阵与测试）](./web-access-verification.md) | 联网读取、代搜、自带搜索回退的错误矩阵、反模式与测试清单 |
| [联网：读取网页与搜索（契约与签名）](./web-access.md) | `net.request` 下载与隐藏窗口渲染（带右栏浏览器的登录）、Readability 提取、搜索服务与服务商自带搜索契约 |
| [输入框工具栏布局](./composer-toolbar.md) | 主输入框工具栏按自身宽度逐级收起、右侧整组换行与发送按钮不重叠的规则 |
| [工作区编辑与命令工具](./workspace-edit-and-command.md) | 路径校验与审批、撤销账本（`turn-recovery`）、命令执行与收尾、搜索匹配 |
| [Windows 本机命令](./powershell-commands.md) | PowerShell 7 的查找、5.1 兼容层、编码与退出码、写错时的提示 |
| [WSL 助手：批量读取与诊断](./wsl-helper.md) | WSL 工作区 Go 助手协议、批量读取/搜索加速与降级诊断 |
