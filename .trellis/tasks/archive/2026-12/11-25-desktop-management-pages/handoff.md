# 管理页面交接

## 可早测入口

- 左栏的新建、搜索和工作区操作下方依次是「自动化」「技能」「扩展」，助手与会话列表在其后。折叠后同一组入口显示为有名称的图标。左下「设置」进入模型与服务商、外观、全局指令和应用更新。输入框「模型设置」及标题栏「更新就绪」仍可直接进入对应栏目。
- 用左栏的后退、前进在已访问的管理页、设置栏目和会话间移动。主区「返回工作台」回到原工作现场。打开右栏网页或终端并输入未发送草稿后进入多个页面，再返回检查原网页、终端与草稿。
- 自动化空页的「每日待办」「每周工作摘要」进入预填表单。取消后计划数保持原值。保留手工新建、编辑、即刻执行、到期执行、历史和右栏后台任务。
- 技能与扩展按当前选中工作区分别列出。页头用工作区名称，悬停可查完整路径。「格式与示例」位于目录下方。整行支持点击与回车。技能详情共用安全 Markdown 阅读器，JSON 扩展可按现有工具能力试运行。启停、卸载和对话/计划选用沿用当前工作区权限。

## 已冻结的隔离验收包

- 隔离候选入口 `/mnt/d/FlowerManagement-QA.In9ZRL/app/Flower Desktop.exe`。应用内版本为 0.1.3，复用 0.1.2 Electron 与原生模块。主窗口负责正式试用入口和实际发布频道验收。
- ASAR SHA-256 `97da5e3d91c3bed84c2fcb5b0236b7ced721a67a9ce3938bc6ffc0aac650f261`。
- 合成模型、本机网页和临时工作区均由验证脚本创建。验收脚本为 `apps/desktop/testing/verify-management-pages-windows.mjs`，参数依次是候选 EXE、独立证据目录和 Windows Playwright 工具目录。配套 `mock-model.mjs` 与脚本置于同一目录。
- ASAR 解包核对了 91 个工作台文件，与冻结时的仓库源码逐项一致。

## 验收证据

- [最终管理页面实测](/mnt/d/FlowerManagement-QA.In9ZRL/release-check/result.json) 通过四页和设置栏目的键盘访问、管理历史前后退、折叠侧栏、草稿回读、原生网页复用、设置持久化、技能及 JSON 扩展操作。1782、1282、660 像素下返回栏和标题的左边线分别为 508、311.27、206.39 像素，每组测量差为 0。
- [技能正文截图](/mnt/d/FlowerManagement-QA.In9ZRL/release-check/技能-详情.png) 显示 Markdown 标题、列表和代码。合成 HTML 图片标签按原文显示。[折叠侧栏截图](/mnt/d/FlowerManagement-QA.In9ZRL/release-check/技能-折叠侧栏.png) 与 [660 像素设置截图](/mnt/d/FlowerManagement-QA.In9ZRL/release-check/设置-660深色.png) 可直接查看。
- [最终停靠回归](/mnt/d/FlowerManagement-QA.In9ZRL/release-layout/result.json) 通过 15 项。[最终模型预设回归](/mnt/d/FlowerManagement-QA.In9ZRL/release-models/evidence.json) 捕获 15 次实际本机 Chat Completions 请求。
- [终端回读](/mnt/d/FlowerManagement-QA.In9ZRL/native-final/result.json)、[计划到期与重启](/mnt/d/FlowerManagement-QA.In9ZRL/scheduled-final/result.json)、[技能用于对话和计划](/mnt/d/FlowerManagement-QA.In9ZRL/skills-final/result.json) 通过同轮针对性验证。
- 根构建、类型检查、全仓测试、Desktop Biome 与差异检查通过。一次并发桌面回归中，旧排队/插话测试出现时序失败。随后该用例单跑通过，桌面套件复跑 147 项通过，2 项 Windows 文件占用测试在 Linux 跳过。日志在 `/tmp/flower-management-{all-tests,desktop-final,queue-recheck,desktop-recheck}.log`。

## 0.1.4 可早测

- 侧栏「工具」首次收起，展开后有「自动化」和「技能与扩展」。侧栏收窄后仍可从工具图标展开，用 Tab 到两个子入口，底部「设置」常驻。
- 目录默认展示全部。导入入口同时接收 Markdown 和 JSON。详情返回保留当前筛选，跨工作区重新显示该目录的全部安装项。输入区「使用技能」临时定位技能，返回后可继续草稿。
- 自动化空页有两列预填起点。已有计划直接「立即执行」，编辑、暂停、启用和删除归入「更多计划操作」。设置的服务商、模型清单和表单分组已按主题表面调整。
- Windows 早测入口为 `/mnt/d/FlowerLibrary-Impl.ZaJjwp/app/Flower Desktop.exe`。使用独立资料目录。产品核验和最终源码快照正在进行。

## 0.1.4 冻结交接

- [独立 Windows 候选](</mnt/d/FlowerLibrary-Impl.ZaJjwp/app/Flower Desktop.exe>)，应用内版本 0.1.4。ASAR SHA-256 为 `f0ce3a1ddf4a3ddd875de0f249c4b2a526bada2711ea6aad5cd51383d3baeeef`。
- [冻结源码文件清单](/mnt/d/FlowerLibrary-Impl.ZaJjwp/workbench-source.sha256) 记录 91 个工作台文件。解包逐项比对与冻结源码一致。清单 SHA-256 为 `be62e98c995aae44d4cbdd0bef1ef89f6d7d64178870869b299b6973aed3db2a`。
- [最终 Windows 回归](/mnt/d/FlowerLibrary-Impl.ZaJjwp/acceptance/result.json) 通过折叠与重启、混合导入与筛选、跨工作区隔离、管理历史、会话草稿与原生网页恢复、计划编辑/启停/删除/执行、Markdown、扩展试运行和收起重开。
- [0.1.3 旧安装回读](/mnt/d/FlowerLibrary-Impl.ZaJjwp/upgrade/result.json) 从旧版实物导入 Markdown 和 JSON，0.1.4 用同一份隔离资料显示两项且安装记录逐字节一致。[计划到期](/mnt/d/FlowerLibrary-Impl.ZaJjwp/final-scheduled/result.json)、[模型预设](/mnt/d/FlowerLibrary-Impl.ZaJjwp/final-models/evidence.json) 和 [技能给对话和计划使用](/mnt/d/FlowerLibrary-Impl.ZaJjwp/acceptance-skills/result.json) 通过。
- 截图包括 [未选工作区](/mnt/d/FlowerLibrary-Impl.ZaJjwp/acceptance/目录-未选工作区.png)、[已选工作区且未导入](/mnt/d/FlowerLibrary-Impl.ZaJjwp/acceptance/目录-已选工作区且未导入.png)、[试运行单主动作](/mnt/d/FlowerLibrary-Impl.ZaJjwp/acceptance/扩展-单主动作.png)、[混合目录](/mnt/d/FlowerLibrary-Impl.ZaJjwp/acceptance/目录-混合列表.png)、[660 像素深色目录](/mnt/d/FlowerLibrary-Impl.ZaJjwp/acceptance/目录-660深色.png) 和 [折叠侧栏](/mnt/d/FlowerLibrary-Impl.ZaJjwp/acceptance/工具-折叠侧栏.png)。
- 根构建、类型检查、Desktop Biome 和差异检查通过。Linux 全仓首轮已有续接超时及推理预览时序断言失败，两项定向复跑均通过。Desktop 串行复跑出现续接与会话修订的固定时限超时，相关用例单独执行均通过。与 0.1.3 ASAR 的对照显示 Host、worker 与持久化实现一致。日志在 `/tmp/flower-library-{all,targeted-runtime,desktop-serial,conversation-recheck}.log`。
