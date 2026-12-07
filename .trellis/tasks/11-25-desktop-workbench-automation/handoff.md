# 实施与独立验收

## 第一阶段

- 右栏加号接工作台视图。后台任务从本机会话快照、运行事件及已保存的会话队列读取，按工作区展示，可回到会话；运行中请求可按标识取消。
- Git 宿主已实现按文件暂存与取消暂存。提交显示分支、范围和说明，按确认时的真实暂存树及分支指针复核。Git 定向用例正在补齐。
- 终端与浏览器在独立模块实施。终端以已授权目录启动用户自己的交互 Shell。浏览器用未持久化的独立渲染上下文。Windows 原生链和视觉待验。

## 第二阶段

- 日周调度计划和运行记录驻留本机资料。启动时恢复结果及标记错过的计划时刻。到期任务使用共享 pi 模型及现有工作区授权，结果进入右栏后台任务。
- 本地扩展使用有版本的声明包。安装、启用、停用与卸载会变更工作流实际可调用的工具。实现及证据将继续追加。

## 可早测的 Windows 阶段包

- 隔离候选 `/mnt/d/FlowerNativePanels-QA.L86WaF/candidate/Flower Desktop.exe`，同目录原生运行文件一起使用。ASAR SHA-256 `db791e6894c70eb17f4e44657b108a71b1a8dc31871a11bafeda9222f4d984e0`。
- 工作台右上先打开文件浏览器，再用右栏标题里的加号切换终端、浏览器、Git 或后台任务。模型设置顶部有自动化入口。终端需要已选工作区，浏览器可从首页使用。
- Linux 自动化定向三项通过，覆盖真实 pi 和回环、历史回读及本地时钟去重。扩展核心通过真实 pi 工具循环。阶段包使用旧版 JSON 扩展，`SKILL.md` 补充进入后续最终候选。

## 原生能力与视觉复核

- 原生终端和浏览器阶段证据为 `/mnt/d/FlowerNativePanels-QA.L86WaF/product-frozen/result.json`。该候选验证真实 ConPTY 多轮输入和中断、HTTP 302、浏览历史、会话切换清理和隔离。
- Git 实物验收 `/mnt/d/FlowerGitUI-QA.OaRSUC/evidence/result.json`。包括真实暂存、取消暂存、取消确认、提交和两个工作区。
- 主窗口界面反馈已落源码。右栏菜单用线性图标与当前标记，自动化编辑为独立视图，输入复用主题控件，技能和计划在侧栏直达。设置保留工作台导航。
- Windows 真实定时任务已到期执行并记录结果。初轮验收定位了同文隐藏节点，已把断言收紧到已导航会话的消息流。最终包会复跑同一正常链路。
- 技能增量的定向回归通过。支持任意文件名 Markdown 技能、声明式 JSON 工具、按工作区启停和卸载。显式技能用于会话或自动化会读取说明，历史保存用户原话。

## 调度返修前的界面验证候选

- Windows 双击入口 `/mnt/d/FlowerWorkbench-Ready.Uqc9GJ/install/Flower Desktop.exe`。测试工具直连内部 Electron `/mnt/d/FlowerWorkbench-Ready.Uqc9GJ/install/versions/0.1.1/Flower Desktop.exe`。同目录 `updates` 包含既有便携更新链所需的 ZIP 与清单。
- ASAR SHA-256 `4c892286a7114cad20868dbcad040128659c326ae51c5b8554b272dd0a6f6eff`。89 个工作台文件逐字节一致，且核对了配套的 ASAR 外置 Windows ConPTY 文件。
- 最终 Windows 视觉结果 `/mnt/d/FlowerWorkbench-Ready.Uqc9GJ/proof-workbench-visual/result.json`。同目录含普通窗口带图标右栏菜单、660 像素深色新建计划、设置入口及技能格式。验证键盘、当前态、编辑视图和零渲染异常。
- 最终 Windows 技能实测 `/mnt/d/FlowerWorkbench-Ready.Uqc9GJ/proof-local-skills/result.json`。任意文件名周报 Markdown 经输入框加号导入，可查看正文。普通对话与自动化模型请求均收到所选技能，历史保留用户原话，重启后可停用和卸载。
- Linux Desktop 全量 146 通过、2 项 Windows 专用测试跳过。构建、类型与变更文件 Biome 检查通过。日志 `/tmp/flower-workbench-audit-6jQN2E/desktop-final.log`。

## 调度收口与冻结

- 2026-11-25 08:37（UTC+8）冻结调度源码。空队列检查和退出派发之间若收到新唤醒，现由正在退出的派发交接。到期扫描可等待本次任务进入运行时。下一次轮询保持周期职责。
- 调度文件 SHA-256 `2cf5afd0be5f05818eca2cfa7d7b2a888f4d4d310ceb6a7eb6ef7b634ad46a84`。新增并发回归在空转扫描与到期扫描交错时入队手动任务，用 Promise 屏障放行，无需等待下一次定时器即可核对两个任务各派发一次。
- 冻结 Windows 入口 `/mnt/d/FlowerWorkbench-Frozen.Ypo07F/install/Flower Desktop.exe`，内部 Electron `/mnt/d/FlowerWorkbench-Frozen.Ypo07F/install/versions/0.1.1/Flower Desktop.exe`。ASAR SHA-256 `5bc0dc346a6de9cb8aced297bb9f977765f360aad9f9b9915ee2b19bb1afff6f`，89 个工作台文件及 ASAR 解包原生依赖已核对。更新 ZIP 与清单位于同级 `updates`。
- 冻结包 Windows 定时验收 `/mnt/d/FlowerWorkbench-Frozen.Ypo07F/proof-workbench-automation/result.json`。本机时刻到期触发，通过真实回环模型完成。由后台任务进会话，重开后保存的运行和回复可回读且仅有一次到期记录。
- 冻结包真实终端和浏览器 `/mnt/d/FlowerWorkbench-Frozen.Ypo07F/proof-native/result.json`，技能导入及对话/自动化的实际调用 `/mnt/d/FlowerWorkbench-Frozen.Ypo07F/proof-local-skills/result.json`，宽窗及 660 像素深色截图 `/mnt/d/FlowerWorkbench-Frozen.Ypo07F/proof-workbench-visual`。
- 原生独立入口已启动 0.1.1 实际 Electron，并关闭指定标题与进程归属的测试窗口。证据 `/mnt/d/FlowerWorkbench-Frozen.Ypo07F/launcher-result.json`。
- 冻结后 Desktop 完整复测 147 通过，2 项 Windows 专用测试在 Linux 跳过。调度与原队列/侧边追问用例连续三次均为 5 项通过。记录 `/tmp/flower-workbench-audit-6jQN2E/desktop-frozen.log` 和同目录 `scheduler-regression-*.log`。
