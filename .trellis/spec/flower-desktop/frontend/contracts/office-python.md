# 制作和修改文档：随插件提供的 Python

## Scenario: AI 用「Office 文档」插件里的 Python 写脚本做 PPT，运行仍走命令审批

### 1. Scope / Trigger

- 触发：改动 `prepare_python`（`worker.mjs` 的 `commandTools`）、`main.mjs` 的 `preparePython` / `prepareOffice`、`shell-runner.mjs` 的 `programCommand`、技能 `official-skills/flower-office/office-pptx`，或 python 组件的内容与版本。
- 为什么要 code-spec：给模型的只是一段命令写法，真正执行在用户的命令环境里；多给一条不经审批的通道，或把路径写错一种环境，都不会在单元测试里报出来。

### 2. Signatures

```js
prepare_python()                                  // worker 工具，无参数；返回可照抄的命令写法与路径说明
// worker → Main：web 帧 op "document-python" { toolCallId } → string
prepareOffice(frame, officeUses.view | officeUses.python, signal) → true   // 询问、等下载，两处共用
programCommand(root, program, platform?) → string | undefined              // & '…'（PowerShell）或 '…'（posix 与 WSL）
pluginSourceLists() → { skills: [{ id, name, path, official? }], agents, documents: boolean }   // Main 经 plugin-sources 帧交给 worker
```

### 3. Contracts

- **只给写法，不代为运行**：脚本由 `run_command` 运行，审批、规则、AI 审核与审计和别的命令完全一样，不新增免审批。
- **谁能用**：和 `run_command` 一起给；侧边追问与只读角色没有，计划消息由 `planHiddenTools` 去掉、执行时再判断一次；只读档由 Main 拒绝，且不会先弹出下载提问。不要求模型能看图。
- **保留 `-I -X utf8`**：`-I` 不把脚本所在目录放进模块搜索路径，工作区里放一个 `pptx.py` 也顶替不了自带的库；`-X utf8` 让中文输出在代码页不是 UTF-8 的 Windows 上也不乱码。
- **WSL 工作区用 Windows 版 Python**：路径写成 `/mnt/<盘符>/…`，工作目录由系统换算，脚本里写死的 Linux 绝对路径不会，所以只让用相对路径，附件先复制进工作区。发行版关掉互操作时如实说明。
- **路径用单引号**：资料目录可能带空格、`$` 与撇号，双引号在两种 shell 里都会展开变量。
- **技能算插件的，随应用带一份并单独更新**：经「插件提供的技能」这一层列在「Office 文档」名下（`official` 标出由应用提供、不给打开文件夹，可以复制为个人技能后再改，同名时用用户的）。没有放进下载的组件：没下载的人也要让 AI 先看到它才知道请用户启用。内容写着应用自带的工具名，改用新工具时要提高最低应用版本，见 [技能单独更新](./official-skills.md)。
- **亲手停用才撤下**：`officialPlugins["flower-office"] === false` 时技能、`prepare_python` 与 `view_document` 一起不给、不再询问；从没选过的照常给，用到时问一次。下一轮生效。
- **技能内容**：示例代码必须真能跑，改过就跑 `testing/office-pptx-skill.py`；python-pptx 按页数给新页起文件名，删过页再加会重名、保存后丢页，所以加页要另取没占用的名字（保存过一次后页引用已缓存，那时重新编号反而会弄坏文件）；替换文字只动匹配到的字，不合并各段格式；中文字体要另设 `a:ea`；改已有文件时另存、不重建整页；做完用 `view_document` 看，最多返工两轮，没看过要如实说。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 只读档 | 「当前会话为只读，不能制作文档。」 |
| 没启用且不能问，或用户没同意 | 说明怎么启用，并要求不要改用系统里的 Python |
| 命令环境访问不到组件目录 | 「这个工作区的命令环境访问不到组件里的 Python」 |

### 5. Tests Required

- `testing/office-python-desktop.test.mjs`：真实主进程里询问、备好、命令审批、运行；只读拒绝、计划没有；停用插件后技能与工具一起撤下。
- `testing/shell-runner.test.mjs`：三种环境的写法与引号；`testing/skills.test.mjs`：技能标明来自插件、复制为个人技能、同名时用用户的。
- `testing/verify-office-python-windows.mjs <EXE> <证据> <Playwright> <组件目录> [WSL 新目录]`：照技能示例走完制作到看成品，本机与 WSL 各一遍，再用组件里的 Python 跑 `testing/office-pptx-skill.py`。Mac 未真机验证。
