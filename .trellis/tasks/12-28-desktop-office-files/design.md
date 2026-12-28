## 技术方案设计：任何文件都能当附件，PPT 能读文字、看画面、制作修改

### 1. 现有约束与真实锚点

- 类型名单：`workspace.mjs` 的 `workspaceFileFormat` / `attachmentFileFormat` / `canAttachWorkspaceFile`；拒绝点在 `main.mjs` 的 `addPaths`（一项不支持整批失败）、`attachment-assets.mjs` 的 `storedFile` / `storeFile` / `importAttachmentFile`、`readAttachmentEvidence`；目录项与预览的 `attachable`；`@` 候选 `rankPaths(files.filter(canAttachWorkspaceFile))`。
- 上限：副本 `fileLimit` 16 MiB、图片 4 MiB；进入对话的文字统一截到 `attachmentTextLimit`（24×1024 字），Word 另有 200 段、64 KiB；PDF 24 页。截断后模型没有办法读剩下的部分。
- `read_text_file` 已支持 `attachment:` 编号（`worker.mjs` 的 `resolveInput` → `resolveStoredSource`），二进制文件返回 `binaryHint`。
- 图片结果已有先例：`browserTool` / `computerTool` 返回 `{ type: "image", mimeType: "image/jpeg" }`，只在模型 `input` 含 `image` 时提供。
- 只读与计划：`runShell` 在只读会话拒绝；`planHiddenTools` 去掉写入与命令工具；只读会话过滤 `write_report`、`edit_file`、`write_file`。这些承诺本方案不放宽。
- 子进程以 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 运行已有先例（插件 MCP）。`commandEnv` 会去掉 `FLOWER_*` 与 `ELECTRON_*`，不能靠环境变量把 Python 路径交给命令。
- 下载先例：`desktop-update.mjs` 的 `downloadArchive`（续传、大小与 SHA-256 核对、`.part` 改名）。

实测（2026-12-28，Windows，Electron 45.3.2）：`@deepseek-ai/libreoffice-kit` 0.2.5 + win32-x64 引擎 0.2.4，12 页中文 PPT 全部转 PNG 约 4 秒（首次 2 页 5 秒），`missingFonts` 为空，每页约 70 KB；Python 3.12.14 + python-pptx 等压缩后 35.5 MB，解开 2.2 秒，改标题并保存 3.1 秒，改后再转图片 2.4 秒。Mac 组件只核对了包，没有真机运行：转图片引擎压缩后 arm64 69.8 MB、x64 71.3 MB；Python 加文档库 arm64 39.6 MB、x64 35.9 MB，含 9 个软链接；arm64 的程序都带签名（Apple 芯片拒绝运行没签名的），x64 的 Python 没有签名（Intel 允许）。许可：kit 为 MPL-2.0，python-pptx 为 MIT。

### 2. 方案对比

| 维度 | A：只加 `.pptx` 文字提取 | B：三段式，组件按需下载 | C：照搬 DeepSeek Harness，全部内置 |
| --- | --- | --- | --- |
| 思路 | 名单加一种类型 | 不拒绝 + 读文字由 Flower 做 + 画面与制作靠组件 | 只给路径，模型用 Python 读写 |
| 只读/计划 | 能读文字 | 能读文字、能看画面 | 都不能（要运行命令） |
| 安装包 | 不变 | 不变，首次用时下载约 110 MB | 237 → 约 346 MB，每次更新都多下 |
| 结论 | ❌ 看不到画面、不能制作，下次遇到新格式还要再改 | ✅ 采用 | ❌ 只读与计划模式读不了文件，更新变重 |

没有采用的减法之外的抽象：不做通用「组件市场」，不做组件设置页，不存提取结果的旁路文件，不缓存页面图片。

### 3. 精确契约与接口变更

**① 附件与读文字**

- 批量加入：按选择顺序去重，先占满剩余名额（每条消息仍最多 8 个），超额与单项失败的列出原因，成功的一次写入草稿；写草稿失败时回收本次新增的副本。
- 不再有类型名单：`attachmentFileFormat`、`canAttachWorkspaceFile`、`rankWorkspaceFiles` 与返回给界面的 `attachable` 都删除，`@` 候选不再按类型过滤。
- 副本上限：图片仍为 4 MiB（要直接发给模型），其他 16 → 100 MiB。`storeFile` 对非图片不再要求能解析，损坏的 Office 文件照样保存。
- 新模块 `office-text.mjs`：`documentText(bytes, name, signal, { sample })` → `{ text, truncated }`，支持 `.docx`、`.pptx`、`.xlsx`、`.pdf`，用现有 `yauzl`、`saxes`、`exceljs`、`pdfjs-dist`。PPT 按 `presentation.xml` 的页序输出 `## 第 N 页`、标题、段落、表格行与备注，隐藏页注明。展开总量超过 64 MiB、条目超过 5000、XML 含 DTD 时报「没有提取出文字」。
- `readAttachmentEvidence`：能提取的照旧给出前 24×1024 字，截断时末尾写明「用 read_text_file 读取 attachment:… 接着看」。每个非图片附件都写明文件名与大小；副本另在附件说明行里给命令可用的路径，注明只读、要修改时在工作区另存（工作区里的文件本来就有路径）；提取失败或不认识的格式再加没有提取的原因。路径只写在说明行，分叉会话时一并改写成新会话的。不再因此让整轮失败。
- `read_text_file` 读到这四种扩展名时返回提取后的文字，沿用 `offset`、`limit`；工作区里的文件同样适用。原文件上限单独为 100 MiB（普通文本仍为 16 MiB）；超过 2000 字的段落先折成多行，不丢行尾；提取总量上限 8 MiB，超过时写明没有覆盖到哪一页。worker 只留最近一份提取结果（按实际路径、大小、修改时间认），连续翻页不重复解析。
- 提示词中「PDF、Word 请让用户作为对话附件提供」相应去掉。

**② 看画面**

- 新模块 `components.mjs`（Main）：内置清单 `{ id, version, file, size, sha256, platform }`，两项 `office-view`、`python`，各有 `win32-x64`、`darwin-arm64`、`darwin-x64` 三份。组件统一为 `.tar.gz`，用系统自带的 tar 解开（Windows 为 `%SystemRoot%\System32\tar.exe`，Mac 为 `/usr/bin/tar`），保住 Mac 上的软链接与可执行权限；内容由内置 SHA-256 锁定。安装到 `<userData>/components/<id>-<version>/`：下载到 `.part` → 核对大小与 SHA-256 → 解到临时目录 → 改名。开源版从 GitHub 固定发行页取；企业版从 `enterprise.json` 新增的可选字段 `components.baseUrl`取：https 目录地址，不带账号、查询与片段，单独定义校验，不复用要求固定文件名的 `update.manifestUrl` 规则；在 `policyFieldApi` 登记，旧载荷打包时直接报错。文件与校验和相同，不能换内容；跳转限制沿用 `releaseFetch`。
- 打组件的脚本 `scripts/build-components.mjs`：按锁定的地址与校验和取上游文件，不改动其中的程序（改了签名就失效），并检查 arm64 的每个 Mach-O 都带签名，缺一个就失败。
- `ensureComponent(id, frame, signal)`：已安装直接返回路径；没装时用现有提问卡问「需要下载 Office 预览组件（75 MB），只下载一次」，选项「下载」「这次不用」。同一组件并发只下一次。企业策略 `components.preload: true` 时改为启动后空闲时在后台下载、不询问（2026-12-28 用户定：企业版用这个，开源版先问再下）；还没下完就要用时显示进度并等它下完，失败时下次启动再试。只在当前会话能显示提问卡时才问；侧边追问、子代理、伙伴往来、自动化与没有窗口时不问，直接返回未安装（已安装时照常可用），免得工具一直等一张看不到的卡。
- 新工具 `view_document({ path, pages? })`：只在模型能看图、平台有组件时提供；`path` 同 `read_text_file`；`pages` 如 `"1,3-5"`，一次最多 6 页，缺省第 1～3 页。结果为页数说明加每页一张 JPEG（宽 1280）。归为读取：工作区外的文件走现有 `allowRead`，只读与计划模式都提供。
- 执行：Main 在私有临时目录里用 `process.execPath`（`ELECTRON_RUN_AS_NODE=1`）运行组件 CLI 的 `render`，传入文件的副本。限时 120 秒，全局一次一个，取消即结束进程树，结束后删临时目录。不经过 shell，不接受模型给的其他参数。

**③ 制作修改**

- 新工具 `prepare_python()`：确保 `python` 组件已装，返回可以直接照抄的调用前缀与库版本：Windows 为 `& "<…>\python.exe" -I`，Mac 为 `"<…>/bin/python3" -I`；WSL 工作区为 `"/mnt/<盘符>/<…>/python.exe" -I`（由 `commandPath` 换算），用的仍是 Windows 上那一份组件，工作目录与相对路径照常可用。发行版关闭了 Windows 互操作时运行会失败，如实说明原因。提交消息时由 Main 按 `writeMode` 给出资格（与 `computerOpen` 相同），执行时 Main 再核对当前权限档，中途切到只读即拒绝；计划模式加入 `planHiddenTools` 并在执行时判断 `planned()`。Windows 本机、WSL 工作区与 Mac 都提供。
- 新内置技能 `office-pptx`：先 `prepare_python`，从附件给出的路径或工作区读原件，把脚本写进工作区，用 `run_command` 以 `prepare_python` 给的前缀运行脚本；默认另存新文件，不覆盖原件；做完用 `view_document` 检查溢出与遮挡，最多返工两轮；拿不到画面时如实说明没有检查。
- 运行 Python 就是运行命令：审批、规则、审计与现在完全一样，不新增免审批通道。

**持久化**：没有新表，附件引用格式不变，不需要迁移。退回旧版时，含新类型附件的历史消息能看，再次读取该附件会报格式不支持。

### 4. 并发、超时与失败回滚

- 组件：下载中断保留 `.part` 续传；校验不符删除并报错；解包失败不留半个目录；安装目录改名是唯一的提交点。下载限时 12 分钟，取消当前轮不中断已同意的下载，下次直接可用。
- 组件被杀毒软件删掉文件：清单列出关键文件，每次使用前核对存在与大小，缺失视为未安装。重装时在同一把组件锁内先验证新包，再移走旧目录、换上新目录，旧目录随后删除；换到一半失败时下次启动按「没有完整目录」处理。
- Mac：组件由应用自己下载，按预期不带隔离标记；真机上若仍被系统拦下，如实说明原因并当作未安装，不自动去掉隔离标记。应用以临时签名分发，组件放在资料目录、不进应用包，不影响应用签名与自动更新。
- 字体：文档用到本机没有的字体时（Mac 上常见的是微软雅黑），引擎换用别的字体，`missingFonts` 随画面交给模型，说明排版可能与原样不同。
- 转图片：超时、崩溃、加密或损坏的文件都返回普通工具失败，模型仍可依据文字回答；不自动重试。
- 读取期间文件变化：沿用 `readChecked` 与副本身份核对。
- 单个附件处理失败只影响它自己；整批加入时，单项因超限等原因失败，其余照常加入并列出失败项。

### 5. 真实行为验证计划

- `office-text.test.mjs`：python-pptx 与 PowerPoint 各存一份的真实文件作夹具；页序与文件名不一致、隐藏页、合并单元格、备注、空页、损坏 ZIP、压缩炸弹、DTD。
- 桌面测试：混选多种类型一起加入；损坏文件整轮不失败；超过 1 MiB 文字与单段超长的文档能读到末尾；草稿已有 7 个附件时再选 2 个，加入 1 个并说明另 1 个；旧会话附件照读；只读与计划模式下 `view_document` 可用而 `prepare_python` 不可用，运行中切到只读也立即不可用。
- `components.test.mjs`：回环服务器上的续传、校验不符、解包失败、并发、拒绝、企业地址、缺文件后同版本重装、侧边追问不提问；用假组件验证超时与取消会结束子进程。
- WSL 工作区实测一遍制作；两个平台各实测一遍（Mac 至少一台 Apple 芯片真机，Intel 没有机器时如实标注未验）：图多字少的真实宣传 PPT；没有安装 Office 的机器；企业开发包里从询问下载到看图、制作、检查的全过程。
- 写后按 `ftl-check` 判定；②③ 涉及下载并运行程序，跑一次 `ftl red-team --mode diff`。

### 6. 写前评审

2026-12-28 由只读红队评审一轮，8 条意见全部采纳并已并入上文：只读资格由 Main 复核、附件一律给出原件路径、长文档续读、侧边追问不提问、同版本重装、企业字段兼容、附件名额、WSL 工作区（评审后实测可行，由「首版不提供」改为提供：从 WSL 调 Windows 版 Python 读写 WSL 里的中文路径文件，0.3 秒）。附件路径一条没有采用新增「复制附件」工具的建议：Python 直接读原件、另存到工作区即可，少一个工具与一次审批。

### 7. Office 作为可下载的能力（2026-12-28 用户改定，与上文冲突时以本节为准）

- 「操作电脑」这次不动，只新增 `flower-office`（带前缀，免得与已有插件重名）；以后的大件照此增加。
- 打开开关即下载，显示进度，可停用、重试、删除已下载的文件；停用后文件保留。组件（`office-view`、`python`）与能力分开，多项可共用一份。
- 企业版沿用 `builtins.enabled` 默认启用（`flower-office` 加入默认关闭的内置功能），启动后空闲时后台下载，不新增 `components.preload`；下载地址仍用 `components.baseUrl`。
- Office 没启用时模型要用到，在能显示提问卡的会话里问一次。读文档文字不属于这项能力，始终可用。
- 入口（用户定）：「插件」页最上面新增一组「官方插件」，不新增「连接器」页。连接器留给以后接外部账号（邮箱、网盘），与 WorkBuddy 的叫法一致；Cindy 没有连接器，用插件与插件市场。在线插件市场等官方插件多了再做。

### 8. 实现进度

- 2026-12-28 第 ① 步（附件与读文字）已提交（`241034e7`）；契约见活规范「对话附件」（`contracts/attachments.md`）。
- 2026-12-28 「官方插件」一组与下载管理已提交（`241034e7`）；契约见活规范「官方插件」（`contracts/official-plugins.md`）。组件清单 `components.json` 现在是空的，所以「Office 文档」还不显示；下一步打好各平台的组件并接上看画面时填入。Windows 已用模拟组件实测，Mac 未真机验证。
- 2026-12-28 第 ② 步（看画面）已实现，契约见活规范「看文档画面」（`contracts/document-view.md`）。与上文不同的地方：Excel 另加 `sheet` 与 `range`（组件不能按页看表格）；Windows 组件里带上微软 VC++ 运行库（引擎依赖它，不是每台电脑都有）；文件字节由 worker 读好交给 Main，Main 不按路径读。三个平台的组件已打好（Windows 104 MB，Apple 芯片 105 MB，Intel 104 MB），Windows 用真实组件实测通过，Mac 只核对了签名与内容、未真机验证。`components.json` 仍为空：等第 ③ 步做完、组件上传后再填，免得卡片先出现却做不了 PPT。
- 2026-12-28 第 ② 步已提交（`70347145`）。第 ③ 步（制作修改 PPT）已实现，契约见活规范「制作和修改文档」（`contracts/office-python.md`）。Windows 本机与 WSL 工作区用真实组件走完「读技能 → 备好 Python → 审批后运行 → 看成品」；没有用真实模型验证做出来的质量，Mac 未真机验证。
- 2026-12-28 第 ③ 步已提交（`3a98fa3b`）。技能改为列在「Office 文档」名下（文件仍在应用里），用户亲手停用后技能与工具一起撤下。
- 2026-12-28 六个组件包已上传到 GitHub 发行页 `flower-desktop-components`（不是「最新版」，不触发发版流程），清单已填入 `components.json`；三个平台都从公网下载核对过，Windows 正式包实测下载并做出 PPT。企业自己的下载源也已上传同样六个包并核对。组件可以在上游不变时加「-2」重发，插件卡片与诊断信息写明组件版本。用户试用没发现问题。还没做：企业版策略（要等下一个开源版本的载荷）、Mac 真机验证。
