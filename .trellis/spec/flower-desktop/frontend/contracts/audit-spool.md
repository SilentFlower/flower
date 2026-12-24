# 审计快照队列：写入、读取与附件连同内容的持久队列

## Scenario: 受信扩展经 api.spool 订阅快照，写入在写成后入队、没写退回，读取与附件带内容，没确认的重启后重投

### 1. Scope / Trigger

- 触发：改动 `audit-spool.mjs`，`extension-hooks.mjs` 的 `snapshot`/`spools`，`extension-host.mjs` 的 `api.spool`，`main.mjs` 的 `admitWrite`/`writeTickets`/`settleTicket`/`recordAudit`/`snapshotOf`/`auditSave`/`auditWrite`/`onExit`，`runtime-host.mjs` 的 `audit-write`/`audit-commit`/`audit-release`/`cancel-host-call`，`worker.mjs` 的 `auditWrite`/`auditRead`/`snapshotCopy`，`file-tools.mjs` 的 `audit`，`workspace.mjs` 的 `writeOutputs`，`workspace-files.mjs` 的 `saveEditable`，`enterprise-policy.mjs` 的 `audit`，`testing/desktop-harness.mjs` 的子进程序列化。
- 为什么要 code-spec：写入的快照要在写成之后才入队、在没写时退回，跨 worker 与 Main 两边结算；漏一处就会漏记已写的文件、记下没写的文件或一直占着容量。裁决本身见 [事件与裁决](./extension-hooks.md)。

### 2. Signatures

- 队列：`createSpool({ directory, limit, log })` → `{ ready, reserve(size), stage(seq, bytes), commit(seq, event, payload), release(seq), put(event, payload, bytes?, gap?), next, ack, close }`；`reserveSnapshots(spools, content, full, log)` → `{ deny }` 或 `{ settle(outcome, payload) }`。条目 `{ seq, event, at, payload, size?, gap?, read() }`。
- worker 帧见 [事件与裁决](./extension-hooks.md) 的 Signatures；harness 子进程用 `serialization: "advanced"`，与 Electron `utilityProcess` 一样按结构化克隆传 `Uint8Array`。

### 3. Contracts

- **写入与快照**：模型的 `write_file`/`edit_file` 在写入审批之后、内容复核之前，分析产物在建目录之前整批，右栏保存在冲突检查之后，经 `admitWrite`：开始退出后（扩展会先被关闭）一律拒绝「应用正在退出」；先问 `file.write`（只认放行，`ask` 按拒绝），再 `reserveSnapshots` 给每个订阅了 `file.written` 快照的队列预留并写好 `<seq>.part`；留不下（`full`、`too-large`、`error`）时 `gap` 记缺口，`block` 先退回全部再拒绝。提交边界：普通文件在实际替换或创建之后（账本出错不影响审计），产物在 `recordOutputs` 之后整批；失败或复核不过放弃。动过文件却没写成（新建到一半失败、产物清理后目录还在）按 `unknown` 提交；覆盖走临时文件加原子替换，失败时按没写放弃。右栏保存等完裁决再按打开时的摘要复核，冲突时放弃并返回 `changed`/`missing`。worker 的票据记在 `writeTickets`（归属工作进程实例）：`cancel-host-call` 也转成放弃；工作进程退出、主动关闭（`settleOpenWrites`，含退出时的第一轮）时按 `unknown` 入队并带 `unconfirmed: true`（不知道写没写，宁可多记）。提交后发 `file.written`。
- **读取与附件的快照**：`file.read` 的内容——文件工具是实际读到的字节，附件读入与右栏打开在读入那一刻另读原始字节（各格式解析路径不同）；`attachment.added` 取存好的副本或引用文件此刻的内容。只有有快照订阅时才读；读不出或放不下记缺口，从不拦读取与附件。
- **队列**：`spool.json` 记条目（原子替换，按提交顺序），快照是 `<seq>.bin`；`next()` 按条目记本次运行交过的（不按最大 seq：先预留的写入可能晚提交），重启后从最旧的没确认的重投；提交时快照挪不进队列记缺口 `error`；索引写不进时条目留在内存、照常投递，下次持久化带上；`ack` 先改索引再删文件，索引写不进时条目放回；`close()` 之后不再接受新条目，返回关闭前已排队的改动，退出时扩展宿主等它写完（有快照订阅即 `needsClose`）；启动时删掉 `.part`、`.tmp` 与不在索引里的快照；索引读不出时整目录挪成 `spool.bad-<时间>` 留给人工，从空队列开始。改动经同一条串行链，`stage` 核对字节数等于预留。

### 4. Validation & Error Matrix

| 情况 | 结果 |
| --- | --- |
| 队列满、快照超过 50 MB、写盘失败 | 条目照样入队、没有内容，`gap` 为 `full`/`too-large`/`error`；写入按 `audit.full`，读取与附件不拦 |
| `block` 下写入的快照留不下 | 已预留的退回，文件不动，「审计快照没能保存…」 |
| 裁决等待期间运行被取消 | 不写，预留退回 |
| 工作进程在写入中途退出 | 按 `unknown` 入队，带 `unconfirmed: true` |
| 订阅了认不出的事件、重复订阅、订阅前取 | 抛错（`不能订阅快照的事件`、`快照已订阅`、`还没有订阅快照`） |

### 5. Tests

- `testing/audit-spool.test.mjs`：预留、写入、提交与按序交出、确认删文件、容量与缺口、重启重投、孤儿清理、等待与取消、索引损坏挪开；`reserveSnapshots` 的 gap/block/放弃/超大/只结算一次。
- `testing/audit-spool-desktop.test.mjs`：真实 Main 与 worker——模型写入、产物、右栏保存的快照是写入时的内容；企业拒绝的写入不动文件、理由回到模型；读取与附件带内容；裁决等待期间取消不写且退回预留；没确认的重启后重投。
