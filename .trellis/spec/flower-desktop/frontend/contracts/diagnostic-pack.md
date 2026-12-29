---
applies_to: [apps/desktop/workbench/diagnostic-pack.mjs, apps/desktop/workbench/diagnostic-packs.mjs, apps/desktop/workbench/diagnostic-host.mjs, apps/desktop/workbench/diagnostic-timeline.mjs, apps/desktop/workbench/session-trace.mjs, apps/desktop/workbench/ui/diagnostics.js, apps/desktop/scripts/open-diagnostics.mjs]
triggers: [诊断包, 诊断, 导出对话, 排查问题, 用户反馈]
---

# 诊断包：带上原始对话

## Scenario: 用户选中出问题的对话，导出一个 zip；开发者只凭它就能指出哪一轮、哪一步出错

### 1. Scope / Trigger

- 触发：改动诊断包的内容或脱敏、调用记录、可疑处的判断、诊断页与导出弹窗；**或者在应用里新增一处保存密钥的地方、在对话快照里新增带用户内容的字段**。运行日志与不带对话的文本诊断见 [网络代理、运行日志与诊断导出](./network-proxy-and-diagnostics.md)。

### 2. Signatures

- `sessions/trace/<会话>.jsonl`：`{ t, setup: { version, service, model, api, effort, mode, tools, skills } }`（变了才写）与 `{ t, c, request, purpose, stop?, … }`（每次模型调用的每种结局）。`createSessionTrace` → `setup`、`add`、`copy`、`remove`、`flush`。
- `preparePack(job)` 写脱敏后的文件夹，`zipPack({ folder, target, temporary })` 压缩；都在子进程 `diagnostic-host.mjs` 里跑，`createDiagnosticPacks` 管启动、超时与清理。
- IPC：`diagnostic-checks`、`diagnostic-sessions`、`diagnostic-contents(ids)`、`prepare-diagnostic-pack({ sessions, note, attachments })`、`open-diagnostic-pack`、`save-diagnostic-pack`、`discard-diagnostic-pack`。
- 包内：`说明.md`、`诊断信息.txt`、`清单.json`（`format` 为格式版本）、`对话/NN-关系.json`、`对话/NN-关系.调用.jsonl`、`日志/*.log`、`日志/所选对话.log`、`附件/*`。
- 开发者：`node apps/desktop/scripts/open-diagnostics.mjs <包.zip> [新目录]` → `时间线.md` 与终端里的可疑处。

### 3. Contracts

- **先整理成文件夹，再压缩**：预览打开的、保存的是同一份。用户没看过的内容不会混进去，在文件夹里删掉的文件也不会出现在包里。
- **每个字符串落盘前都脱敏**，按字段值处理，不在序列化后的文字上替换（会弄坏 JSON，转义也会让密钥漏过去）；日志与调用记录逐行解析后同样处理。依次是：应用里存着的密钥原文、密钥类字段名、日志规则、命令行里空格隔开的密钥参数、主目录的各种写法。
- **存密钥的地方都要能报出原文**：模型 Key、`mcp.secrets()`（含 `${变量}` 展开后的值与已信任的工作区配置）、`webSearch.secrets()`、`notify.secrets()`、`pluginConfig.secrets()`、`extensionHost.secrets()`，在 `main.mjs` 的 `storedSecrets()` 汇总。**新增保存密钥的地方时同步加进去**，否则它出现在命令输出里就会漏。要读磁盘上存着的，不能只给这次运行里用过的。`Bearer`、`Basic` 这类方式名不算密钥，替换掉它们后面的令牌就认不出来了。
- 密钥只在内存里交给子进程，不写进任何文件；少于 6 个字符的不替换，会误伤普通文字。
- **附件正文嵌在消息里**：带附件的提问与插话，内容第一块是用户的话，后面是附件说明与提取出的正文；没勾选附件时正文换成字数。工具读附件的结果属于工具结果，保留。勾选后附件是原样复制的，不脱敏，界面写明。
- 用到的记忆只留编号；**记忆工具的结果是别的对话的原文**，在 `messages`、未完成请求的 `toolResults` 与 `flowerToolReceipt` 三处都换成说明；图片换成类型与大小；签名与加密思考只留长度。
- 姓名、业务内容不打码，界面必须写明。只在用户主动导出时才带对话，不上传。
- **每次模型调用的每种结局都有一行**：成功、重试、失败，以及被停止、被企业拒绝、上下文超限（`model-stopped`）。新增直接调用 `openModelStream` 的地方，属于某条对话就传 `sessionLog(session, request, purpose)`，代搜与审核要写自己的用途。`session` 是**实际发起调用的会话**（子代理是子会话），与计费归属的 `owner` 分开。
- 记录失败静默，不影响对话；删除会话时一起删，分叉时按保留轮次复制。
- 失败、取消的轮次运行时不存消息，时间线按步骤与工具结果写，并说明没有工具参数，不要猜。早期版本的成功记录没有 `userMessageIndex`，按历史附件的规则（`messageForRequest`）定位，对不上就写明「缺少定位信息」。
- 去掉旧消息要从某一轮的提问处断开，并改写留下轮次的 `userMessageIndex`；去掉的标 `messagesOmitted`，否则回答会配给别的提问。
- 可疑处只有 `diagnostic-timeline.mjs` 一份判断，导出与开发者命令共用。
- 阻断页与登录页仍用 `export-diagnostics` 的文本：那时读不到对话。
- 子进程最多 3 分钟；同时只做一件，新的来了停下旧的。准备好的文件夹只留最近一份，关弹窗、启动与退出时清空 `diagnostics/`。清理排在子进程退出之后；收集数据途中被取消的那次不再往下走；压缩的临时路径由主进程给出，子进程被结束时由主进程删，`close()` 要等到它删完。
- 弹窗每次打开换一个标记，上一次打开时还没返回的列表与整理结果一律丢弃，否则会导出别的对话。
- **一次最多选 20 条对话**，界面与主进程都限制。选中的排在最前，按顺序装、装不下的整份略去，所以先保住选中的，再轮到它们的子代理与侧边追问；附属记录用 `owner` 写明属于第几条，选了多条时说明与可疑处都带编号，否则分不清是哪一条的问题。
- 联网检查探测的是搜索服务的**接口主机**，不是官网。从某条对话打开弹窗时列表一定包含它并先勾上，已删除时请用户重选，不自动换成别的对话。

### 4. Validation & Error Matrix

| 情形 | 结果 |
| --- | --- |
| 对话在选择后被删除 | 「这条对话已经不在了，请重新选择。」 |
| 某条记录读不出或损坏 | 其余照常导出，说明里写明 |
| 超过上限 | 先缩短大段文字，再去掉旧消息；次要对话、旧日志、附件整份略去；`说明.md` 与 `清单.json` 都写明 |
| 子进程退出或超时 | 弹窗里报错，可重试；不留半个压缩包 |
| 没有调用记录的旧对话 | 「当时的配置：没有记录」 |
| 别人发来的包里有越界或过大的条目 | 开发者命令拒绝展开 |

### 5. Tests Required

- `testing/diagnostic-pack.test.mjs`：密钥、主目录、附件正文、记忆、图片都搜不到；预览与压缩一致；上限；展开与越界。
- `testing/diagnostic-timeline.test.mjs`：各类可疑处与不误报。`testing/session-trace.test.mjs`：记录、复制、删除与脱敏规则。
- `testing/diagnostics-desktop.test.mjs`：真实主进程里从日志对到对话与轮次。`testing/diagnostics-ui.test.mjs`：诊断页与弹窗。
- Windows `testing/verify-diagnostic-pack-windows.mjs`：三处入口、搜索与多选、清理、约 60 MB 对话整理期间主进程仍能及时回应、窄窗。
