# 伙伴：校验矩阵与测试

## Scenario: 伙伴：目录、伙伴对话、模型与笔记（校验、场景与测试）

> 签名与契约见 [伙伴：范围与接口签名](./partners-signatures.md)、[伙伴：核心契约](./partners-contracts.md)。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 名字为空、超 20、含控制字符 / 与已有伙伴 fold 相同 | 「请填写伙伴的名字（最多 20 个字）。」/「已有叫「x」的伙伴，请换个名字。」 |
| 简介超 80 / 人设超 4000 / 权限档无效 / 模板无效 | 「简介最多 80 个字。」/「人设最多 4000 个字。」/「请选择新对话的权限。」/「无效的伙伴模板。」 |
| 头像不是 `avatarPresets` 里的 `preset`、也不是 `png`；新建时传 `keep` | 「请选择头像。」 |
| 已有 30 位时新建 | 「最多 30 位伙伴，请先删除不用的。」 |
| 头像超 5 MB、解码失败、不是 PNG 字节 | 「请选择不超过 5 MB 的 PNG、JPEG 或 WebP 图片。」 |
| 保存时换选的模型不在模型库（原样保留的缺失模型除外） | 「请选择模型库里的模型。」 |
| 伙伴不存在（打开对话、改笔记、`chooseWorkspace({ partner })`） | 「这位伙伴已删除。」 |
| `partners/index.json` 版本未知或条目不合规 | 「伙伴资料暂时无法读取，为免覆盖，本次不能修改；重启 Flower 后再试。」；状态带 `partnersUnavailable`，侧栏显示同一原因、不显示「从模板新建一位伙伴」 |
| 笔记为空 / 超 200 / 合计超 2000 / 像凭据 / 编辑成已有内容 / 条目不存在 | 「笔记不能为空。」/「每条笔记最多 200 字。」/「这位伙伴的笔记合计最多 2000 字，请合并或删除旧笔记。」/「内容像是密码、密钥或令牌，不能保存到记忆。」/「已有相同的笔记。」/「这条笔记已不存在。」 |
| 非伙伴对话写 `partner` 范围或 `p` 编号 | 普通会话的工具参数结构不含 `partner`，pi 拒绝；Main 兜底「未修改记忆：只有伙伴对话可以写笔记。」 |
| `memory-partners.json` 读不出 | 「伙伴笔记暂时无法读取，本次不能修改；重启 Flower 后再试。」，偏好照常 |
| `memory-partner-history.json` 读不出或版本未知时编辑、删除、清空（有笔记时）、恢复 | 「笔记的版本历史暂时无法读取，为免改动后找不回，本次不能修改；重启 Flower 后再试。」；新增照常；整理丢弃，日志 `partner-tidy-discarded` 的 `reason` 为 `history` |
| 恢复的版本不存在（已被挤出 20 个或伙伴被删后重建） | 「这个版本已不存在。」 |
| 同一伙伴专属技能重名 / 已有 30 个 / 记录合计 900 条 | 「这位伙伴已有同名技能「<id>」。」/「每位伙伴最多 30 个专属技能。」/「已达到技能数量上限。」 |
| 专属技能引用不是 `partner:` 或属于别的伙伴；技能页按 `ref` 操作伙伴技能 | 「技能不存在或已移除。」 |
| `partners/skills.json` 解析失败 / 版本未知或条目不合规 | 伙伴页改名备份后按空；工作进程当作没有 /「伙伴的专属技能记录格式无效。」（伙伴页原因、写操作报错，对话里只少专属技能） |
| 参考资料扩展名不支持 / 不是普通文件 / 超过 50 MB / 原文件不存在 | 「不支持这种文件，可以添加 Markdown、文本、CSV、PDF、Word（.docx）或 Excel（.xlsx）。」/「只能添加普通文件。」/「文件超过 50 MB。」/「找不到这个文件。」 |
| 扫描件（一半以上的页没有文字）/ 文本类没有可见文字 / 文件头不是 `%PDF-` / NUL 开头的「文本」/ 需要密码 / 超过 60 秒 / 解析库报错 | 「读不出文字（可能是扫描件或图片）。」/「文件里没有文字。」/「文件内容不是 PDF。」/「文件内容不是文本。」/「PDF 需要密码，无法读取。」/「读取超过 60 秒，没能读完。」/「文件无法解析：<原文>」 |
| 同名（`fold`）/ 已有 20 份 / 超出剩余额度 / 已满 | 「已有同名的参考资料，可以先删除，或对它点「重新读取」。」/「每位伙伴最多 20 份参考资料。」/「文字超出这位伙伴参考资料的剩余额度（还能添加 N 字）。」/「这位伙伴的参考资料已满 100 万字，请先删除不用的。」 |
| 重新读取时原文件不在 / 提取失败 | 「原文件已不在：<路径>。之前读取的内容已保留。」/「<原因>之前读取的内容已保留。」 |
| 资料不存在（查看、重新读取、删除）/ 工具点名的资料已删除 / 工具既没有 `query` 也没有 `document` | 「这份参考资料已不存在。」/「没有名为「x」的参考资料，可能已被删除。」/「请用 query 搜索，或用 document 指定要读的资料。」 |
| `partners/knowledge.json` 解析失败 / 版本未知或条目不合规 | 伙伴页改名备份后按空；工作进程不注册工具 /「伙伴的参考资料记录格式无效。」（伙伴页原因、添加逐个报错） |

### 5. Scenarios and Examples

- Normal：从「代码审查」模板建伙伴（a01 头像、只读、选快速服务），侧栏分组最上面出现它；点它先选文件夹后开草稿（新对话页显示它的头像、名字与简介，权限只读、模型按钮停用显示 fast-model）；首条发往快速服务，系统提示含「【伙伴身份】…「代码审查」」，它派的「调研」子代理也发往快速服务；模型调 `memory save` 不说「记住」即记为 p1，下一轮提示含「【你的笔记】… - p1 …」。
- Base：伙伴在工作区乙的对话 `search` 能找到自己在甲的对话，找不到甲里的普通会话。
- Base：删除伙伴后它的对话照常提交，发往全局模型、提示里没有伙伴身份，回复署名 Flower。
- Normal：3 条笔记整理成 2 条后伙伴页写「上次整理把 3 条合并成了 2 条。」，点「撤销整理」回到 p1–p3，版本历史顶上「恢复前 · 2 条」「整理前 · 3 条」；整理后伙伴又记了一条，「撤销整理」消失，仍可从版本历史恢复「整理前」（整理后新记的一并撤掉）。
- Incorrect use：`remember` 对 `tidy` 也按「与最近一版相同」去重：撤销整理后第二天再整理成同样结果时，最近一版仍是「恢复前」，`notes().tidy` 不出现，用户无法一键撤销。
- Correct handling：`tidy` 不去重（只在结果与当前笔记相同时整体不留版本）。
- Incorrect use：`modifyNotes` 只回滚 `notes`，或 `remember` 用 `history[partner].unshift(...)` 原地修改：笔记落盘失败后内存里多了一版，下次写历史时把这个不存在的改动写进去。
- Correct handling：`history = { ...history, [partner]: [version, ...versions].slice(0, 20) }`，失败时用浅拷贝整体换回。
- Incorrect use：在 `view()` 里总是返回 `partners: {}`，没有伙伴笔记的视图也多一个键，`memory.test.mjs` 对视图的逐字比较失败，普通会话的视图与之前不同。
- Correct handling：只在有笔记时带 `partners`（`...(Object.keys(partners).length && { partners })`）。
- Incorrect use：`webSearchState` 里另声明 `const service` 表示伙伴模型的服务商，与已有的服务名称变量重名，Main 加载即报语法错误。
- Correct handling：命名为 `nativeService`。
- Incorrect use：表单预览把节点缓存在常量里 `preview.replaceWith(node)`，第一次替换后常量指向已脱离文档的旧节点，之后换颜色、换图不再更新。
- Correct handling：每次按 ID 取 `by("partner-avatar-preview").replaceWith(node)`。
- Incorrect use：侧栏伙伴「⋯ → 新对话」先 `openPartnerChat` 再 `goToConversation(() => undefined)`：伙伴页表单有未保存修改时，Main 已经换了选中的会话才弹离开确认，选「取消」也回不去。
- Correct handling：把 `openPartnerChat` 与 `chooseWorkspace({ partner })` 放进 `goToConversation(select)` 的 `select`，确认之后才选中。
- Incorrect use：`sync` 每次状态刷新都重建侧栏行与新对话页头像，流式输出时上传的头像反复闪烁、「⋯」菜单的触发按钮被替换。
- Correct handling：按 `[partners, partnersUnavailable, 当前伙伴, 收起, 展开]` 与 `[id, name, intro, avatar]` 比较，没变就不重画。
- Incorrect use：把「全部 N 位」与空状态按钮放进 `role="list"` 的 `#sidebar-partner-list`，读屏把按钮当列表内容、项数也报错；资料读不出时 `state.partners` 为空，侧栏照常显示「从模板新建一位伙伴」，看起来像伙伴全丢了。
- Correct handling：按钮与原因放进列表之后的 `#sidebar-partner-extra`；状态带 `partnersUnavailable`，有它时只显示原因。
- Normal：给「小审」建专属技能 `review-checklist`（与个人技能同名）并添加《退货手册.md》：它的私聊里「/」菜单与 `skill` 工具都取专属的，`knowledge` 搜「退货 暗号」得到「《退货手册.md》 offset=N」与原文；它派的子代理、普通会话、另一位伙伴的工具里只有个人技能、没有 `knowledge`；群里它发言时两样都有。
- Base：选用专属技能的一轮在专属技能停用后重新回答，按名字改用同名的个人技能；没有同名本机技能时报「这一轮使用的技能已停用或卸载…」。
- Incorrect use：`partnerChats` 照旧收集带 `partner` 的全部会话：伙伴执行的自动化失败后不归档，侧栏点它打开的是那条自动化会话；每 5 分钟一次的计划让它一直排在最上。
- Correct handling：`partnerChats` 与 `sidebarPartners` 跳过 `automation`；只有 `scheduleTidies` 仍算（运行里可能写了笔记）。
- Incorrect use：搜索片段的页号取片段开头（命中处往前 150 字）之前的「第 N 页」：页面短时片段开头还在上一页，第 28 页的命中写成「第 22 页」。
- Correct handling：片段记下命中位置 `at`，页号取 `at` 之前最近的「第 N 页」；`offset` 仍给片段开头，方便续读。
- Incorrect use：工作进程读到损坏的 `partners/skills.json` 也改名备份：Main 同时在读或在改名，两边改名同一文件，一边报错、伙伴页或对话的技能整体读不出。
- Correct handling：只有 Main 的管理方法传 `repair`，工作进程只读、出错当作没有专属技能（`catalog` 里 `.catch(() => [])`）。

### 6. Tests Required

- `testing/partners.test.mjs`：字段校验与错误；新建、改名查重（不和自己比）、`avatarPresets` 与「请选择头像。」（越界编号、表情、空、新建传 `keep`）；上传与换图删旧图、保留头像、换回内置头像删图；开发期表情头像读盘换成同一张内置头像、不写盘、保存后落新格式，图片头像去掉颜色；重启读回；删除删头像、删后操作报错；30 位上限；损坏改名备份、版本未知与条目不合规不写盘。
- `testing/memory.test.mjs`：笔记 `p` 编号、重复、每条与合计上限、凭据、另存文件、删除不复用、清空与删伙伴、关闭与全部清空；`replaceNotes` 写回与保留编号、变多/重复/不合规/中途被改丢弃并记 `tidiedAt`；笔记文件读不出只停用笔记。笔记版本：编辑、删除、清空、恢复前各留一版，新增、空笔记、编辑成原样与相同内容不留，恢复沿用编号且之后新编号不复用，版本不存在报错，笔记文件只有原字段、重启读回，最多 20 个；`tidy` 出现、撤销后消失、整理后新增时消失、结果相同不留版本；全部清空与删伙伴；历史文件损坏备份、版本未知时编辑类报错、新增照常、整理 `history` 且记 `tidiedAt`、不覆盖历史文件；读不出时删伙伴与全部清空只记日志，恢复可读后读回补删并写回，笔记文件损坏时不按笔记记录筛。
- `testing/memory-tools.test.mjs`：提示段的笔记只给所属伙伴；`partnerMemoryGuide` 与原说明不同；伙伴参数缺省 `partner`、写笔记不要 `evidence`、写偏好仍要；普通会话不认 `partner`；伙伴工具写笔记不调 `spoken`、写偏好仍判定。
- `testing/first-session.test.mjs`：首发恢复带回 `partner` 与完全访问档，伙伴编号不合规按普通会话恢复。
- `testing/partner-knowledge.test.mjs`（夹具生成在 `knowledge-fixtures.mjs`）：30 页 PDF、250 段 Word、100 行 Excel 全部读出，CSV 与大写扩展名；扫描件、空白、旧 .doc、假 PDF、坏 xlsx、二进制、超额度、文件不存在的原因；同批逐个处理、同名（不分大小写）、别的伙伴可同名、记录不含文字、查看前 2 万字、40 万字余额的提示、20 份上限；重新读取换文件名、原文件不在时保留；删除与删伙伴只删自己的文字文件；工具没有资料或没有伙伴时不注册、说明的字数写法、搜索的页号与 offset、限定一份、中文、无命中、分段续读、超出末尾、缺参数、运行中删除；记录损坏时 Main 改名而工作进程不改，未知版本时报原因且不覆盖。
- `testing/tool-display.test.mjs`：`knowledge` 的步骤文案（搜索截 40 字、读取带位置、都没有时为空）。
- `testing/partners-desktop.test.mjs`（真实 Main、worker 与两个回环模型）：建伙伴与拒绝；`needWorkspace` 与 `chooseWorkspace({ partner })`；伙伴模型、身份段、子代理沿用模型、用量；自主笔记与普通会话写笔记被拒；`new-session` 得到普通草稿；跨工作区搜索；重启后整理写回与丢弃、当天不重复；`restorePartnerNotes` 撤销整理（版本为 restore、tidy，被丢弃的整理没有版本），模型 `memory update/forget` 留「修改」「删除」版本；关闭记忆后无笔记段与工具；删除伙伴后按普通会话；`state.partners` 的摘要、简介与头像，新建的排最上、发消息后回到最上、删除后不再列出。另一项：版本 2 的 `index.json` 启动后 `state.partners` 为空、`partnersUnavailable` 为原因原文、新建被拒。另一项（专属技能与参考资料）：个人技能与专属技能同名、经 `choose([路径])` 添加资料；伙伴私聊的「/」菜单与 `skill`/`knowledge` 工具定义（回环模型 `attachmentReply(messages, tools)` 拿到本次请求的工具）、搜索回执；子代理、普通会话、另一位伙伴没有；选用专属技能后删掉再重新回答被拒、再提交报「技能已停用或安装状态已变化」；群聊里只有它的成员会话有；删伙伴后 `partners/skills.json`、`knowledge.json` 为空、文字文件夹为空。
- Windows `verify-partners-windows.mjs`：见 `windows-verification.md`。

---
