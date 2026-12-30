# 对话附件：加入、文字提取与接着读

## Scenario: 任何文件都能加入对话，读得懂的给文字，读不懂的说明原因

### 1. Scope / Trigger

- 触发：改动 `office-text.mjs`、`attachment-assets.mjs`、`attachment-drafts.mjs`、`attachment-reader.mjs`、`workspace.mjs` 的 `readAttachmentEvidence`、`main.mjs` 的 `addPaths`、`worker.mjs` 的 `attachmentContent`、`file-tools.mjs` 的 `read_text_file`，或 `session-revision.mjs` 对附件引用的改写。
- 为什么要 code-spec：同一份附件经过 Main（加入、存副本）、worker（放进消息、供工具读取）与会话分叉（复制并改写引用）三处；任一处自己再判断一次「支不支持」，就会出现能加却发不出去，或新会话读到旧会话文件夹。

### 2. Signatures

```js
// office-text.mjs
isDocument(name) → boolean                                            // .docx .pptx .xlsx .pdf
documentText(bytes, name, signal?, { sample = false }?) → { text, truncated }  // 读不出来抛中文说明
documentFileLimit = 100 MiB
// workspace.mjs：图片给图片块，其余给一个文字块
readAttachmentEvidence(workspace, path, signal, label?) → [{ type: "image" | "text", … }]
// attachment-assets.mjs
readStoredEvidence(directory, session, ref, signal) → { evidence, path /* 副本的本机路径 */ }
// attachment-drafts.mjs
attachmentLimit = 8
```

### 3. Contracts

- **不设类型名单**：任何普通文件都能加入，`@` 补全、右栏「+」与拖动也不筛选。原来按名单拒绝时一份不认识的文件会让整批加不进去。
- **批量加入**（`addPaths`）：按选择顺序占剩余名额，单个失败不影响其余；能加的一次写入草稿，写草稿失败才回收本次的副本。有没加入的，写完草稿后再抛错说明「已加入几个、谁没加入、为什么」：选择、拖入与引用三个入口都按错误提示显示，抛错不代表什么都没加。
- **副本**：图片（PNG、JPEG、WebP）最大 4 MiB 并核对内容，因为要原样发给模型；其他文件最大 100 MiB，不解析，损坏的也照样存。
- **粘贴的长文字**：超过 1 万字或会超出输入框 16000 字上限才存成附件（`longPaste`），名字由 `pastedTextName` 定；输入框按名字认出它，给「放回输入框」，放得下才移除附件。门槛低的话，用户粘贴的要求本身变成附件，看不见也改不了。
- **只有附件、没写字**：照常发送，Main 在 `submit` 里补 `attachmentWords`（「请看附件内容。」）。运行时、队列、重试与编辑重发都要求消息有文字，不逐层放开空文字；起名用 `attachmentNaming`（粘贴的开头或文件名），不用补的这句。目标消息必须写字：目标每轮都带着，附件压缩后就看不到了。
- **放进消息**：能提取的给前 24×1024 字，没给全时提示用 `read_text_file` 接着读；没见过的扩展名按 UTF-8 或 UTF-16 试读。读不懂（损坏、加密、内容与扩展名不符、格式不认识）时给文件名、大小与原因，**不让整条消息失败**；文件不在了、没有权限、越出工作区仍然失败，用户需要知道。磁盘错误按 `error.syscall` 识别，不能看报错里有没有汉字（路径里常有）。
- **PowerPoint**：页序以 `presentation.xml` 为准，与文件编号无关；给标题、正文、表格行、SmartArt 文字与备注，标明隐藏页，图片与图表只报数量。不读宏、不取外部链接；拒绝文档类型声明，解压总量按实际字节计（64 MiB），不信压缩包声明的大小。
- **接着读**：`read_text_file` 对四种文档返回提取后的全文，沿用 `offset`/`limit`；过长的段落折成多行。只留最近一份提取结果，按实际路径、大小、修改时间与 inode 认。只读会话与计划模式同样可用，不依赖运行命令。
- **附件说明行**：`对话附件：<名>；文件工具使用引用 attachment:<编号>；命令中用 <路径>，只读，…。` 由 worker 生成，`copySessionPrefix` 按这个固定格式把编号与路径换成新会话的；改措辞要两处一起改。路径只写在这一行，不写进证据正文。WSL 工作区给 `/mnt/…` 写法，命令访问不到时不给。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 一批里有的文件不在了、过大或是文件夹 | 其余照常加入，提示写明是哪几个和原因 |
| 超过 8 个 | 加到 8 个为止，提示剩几个没加入 |
| 图片过大、内容不符或是 GIF、BMP | 图片副本过大或内容不符时加入就拒绝；工作区里的照常发送并说明原因 |
| 文档损坏或加了密码 | 照常发送，附「文件已损坏、加了密码，或者内容与扩展名不符」 |
| 文字超过 8 MiB 字 | 读到上限为止，最后注明后面没有读到 |

### 5. Tests Required

- `testing/office-text.test.mjs`：页序、隐藏页、表格、SmartArt、备注、旧版重复内容、损坏与非演示文稿、文档类型声明、嵌套过深、解压炸弹、取消，样本与全文的差别。
- `testing/composer.test.mjs`：粘贴转附件的门槛、只有附件时的发送键。
- `testing/attachment-files-desktop.test.mjs`：真实 Main 与 worker——只有附件的首条与后续消息、起名，部分失败、名额用满、损坏文件不影响整轮、只读会话里把长演示文稿读到最后一页、说明行里的路径就是那份副本。
- `testing/attachment-assets.test.mjs`、`testing/workspace-panel.test.mjs`、`testing/file-tools.test.mjs`：副本上限与归属、各类读不懂的说明、折行与改动后重新提取。
- `testing/conversation-tier3.test.mjs`：分叉后的上下文只含新会话的编号与路径。
