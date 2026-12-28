# 看文档画面：把页面转成图片交给模型

## Scenario: 用「Office 文档」插件的组件把 PPT、Word、PDF 的页面或 Excel 的一块区域给 AI 看

### 1. Scope / Trigger

- 触发：改动 `document-view.mjs`、`file-tools.mjs` 的 `view_document`、`worker.mjs` 的 `documentViewer`、`main.mjs` 的 `prepareOffice` 与 `document-prepare` / `document-view`，或升级转图片组件（`scripts/build-components.mjs`、`scripts/components/`）。
- 为什么要 code-spec：权限在 worker 判断，组件与询问在 Main，排版由另外下载的程序完成；任一处放松，就会绕过读取审批、弹出没人看得到的提问，或留下结束不了的进程。

### 2. Signatures

```js
view_document({ path, pages?, sheet?, range? })   // worker 工具；pages 如 "1,3-5"，一次最多 6 页，缺省前 3 页
fileTools({ …, view?: { prepare(toolCallId, signal), render({ name, title, bytes, pages, sheet, range }, signal) } })
// worker → Main：web 帧 op "document-prepare" { toolCallId }；op "document-view" { input, bytes: Uint8Array }
createDocumentViewer({ directory, jpeg, environment, log?, execPath?, timeout? })
  → { render({ engine: () => 目录, name, title, bytes, pages?, sheet?, range? }, signal) → { text, images: [{ label, data: base64 JPEG }] }, close() → Promise | undefined }
// 插件目录帧的 documents: boolean：这台电脑有组件，且用户没有亲手停用（见 office-python.md）
```

### 3. Contracts

- **属于读取**：路径解析、工作区外的批准、凭据位置与 `file.read` 审计和 `read_text_file` 走同一个 `locate`；只读档、计划消息、侧边追问与子代理都能用。实测转图片时不会去取文档里的外链图片，升级组件后要重测，否则不能再算读取。
- **只给能看图的模型**，且这台电脑有组件（企业停用时没有）、用户没有亲手停用插件。
- **worker 读文件，Main 只收字节**：Main 不按 worker 给的路径读用户文件，读到的就是批准的那份。
- **先认文件再问**：文件不存在、格式不对时不弹提问、不下载。
- **没启用时问一次**：由 Main 发提问卡，写明还要下载多少；用户没同意，这个会话在本次运行期间不再问。看不到提问卡的地方（侧边追问、子代理、群聊、伙伴往来、自动化、没有窗口）不问，直接说明没有启用。
- **等下载**：进度写到正在进行的步骤上；取消只停止等待，已同意的下载继续。上次下载失败的重试一次。
- **组件进程**：应用自己以 Node 方式运行组件的命令行，参数是数组、不经 shell；环境只给最小系统变量，配置与中间文件都在每次新建的私有目录里，结束即删。全局一次一个，轮到时才取组件目录：排队期间插件可能被停用。取消、超时、退出时结束整棵进程树：Windows 靠 libuv 的作业对象，其他系统结束进程组（所以要 `detached`）。启动前先看信号有没有取消：已取消的信号不会再通知后来的监听器。
- **退出**：`will-quit` 等 `close()` 收好尾（最多 3 秒），不把用户的文件副本留在临时目录。
- **页数**：组件遇到超出范围的页会整次报错，从说明里的总页数截掉再来一次；说明文字随组件版本锁定，升级时要核对。
- **表格要写工作表名**：组件自选的范围不含图表，还会把大表切成很多张，所以固定缺省 `A1:P40`。
- **打组件**：`node scripts/build-components.mjs <目录>`，来源按锁文件与摘要取，不改动上游程序（改了签名就失效，Apple 芯片拒绝运行）；同样输入得到逐字节相同的包。Windows 的引擎旁放一份微软 VC++ 运行库，没装过的电脑才能用。`.bin` 里的软链接要去掉，Windows 普通用户解不开。
- **发布顺序**：先上传组件，再把 `components.json` 放进 `workbench/`；反过来会让用户点了启用却下载不到。内容有变就换组件版本号，不能替换同名文件。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 页码写法不对、超过 6 页、表格没写工作表 | 当场说明，不启动组件 |
| 要的页都不存在 | 「这份文档只有 N 页。」 |
| 加密、损坏、区域太大、超时、组件启动不了 | 普通工具失败，各有原因，提示可改用 `read_text_file`；不自动重试 |
| 缺字体 | 照常出图，写明缺哪些字体、排版可能不同 |

### 5. Tests Required

- `testing/document-view.test.mjs`：假组件（`office-view-fixture.mjs`）上的页码、表格、错误说明、取消与超时后不留进程和临时目录、排队。
- `testing/document-view-desktop.test.mjs`：真实主进程里不同意、同意后下载出图、只读与计划可用、工作区外要批准、看不了图的模型没有。
- `testing/build-components.test.mjs`：没签名的 arm64 程序认得出、来源都锁定。
- `testing/verify-document-view-windows.mjs <EXE> <证据> <Playwright> <组件目录> <演示文稿>`：真实组件，核对运行库取自组件、取消与退出后不留引擎和副本（退出这条只有真机测得出）。Mac 未真机验证。
