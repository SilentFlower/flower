# Orca（stablyai/orca）的 Bots 与编排（2026-12-15 调研）

- 来源：用户提示「看看 ocra（Orca）」。仓库 [stablyai/orca](https://github.com/stablyai/orca)（MIT，TypeScript，2026-12-15 约 18.5 万星），文档 [orca.dev/docs](https://orca.dev/docs)。只读查看 README、文档页与少量源码（`src/main/bots/bot-chat-session.ts`），未安装运行。
- 另有同名的 [fmfsaisai/orca](https://github.com/fmfsaisai/orca)（tmux 上的 1 个 Lead + N 个 Worker，8 星），规模小，不作参照。

## Bots：常驻的伙伴（[Bots quickstart](https://orca.dev/docs/bots)）

- 身份：「Each bot has a name, a purpose, a memory and automations, and lives in a folder on one computer」。新建时给名字和头像，「Who it is and what it does」可选，也可以在第一条对话里说明；第一件事做完后它把用途记下来，「so every later chat starts from the same place」。
- 运行：跑在用户自己的 Claude Code、Codex 等上，设置里可换 Agent、模型和推理档。
- 对话组织（与本任务「私聊形态」直接相关）：
  - 每个 bot 有一条 **Home Chat**；「open a fresh chat for each job」，「keeps what it learns in its memory, so you can start a new chat for each job without repeating yourself」。
  - 源码注释：「An agent's sessions are native chats in its home folder; each person it works with has one ongoing Home Chat」；重置 Home 时「the old conversation stops and leaves the tab bar but stays in history」（`src/main/bots/bot-chat-session.ts:1-2`、`:150-152`）。
  - 来自 Slack、GitHub、Linear 的对话各自是 bot 下的一条对话。
  - 任意 Orca 对话里可以用 `@` 把 bot 拉进来；Group rooms 里可以有多个 bot。
  - bot 的 Home 面板列出「Needs you」、进行中、计划中、已结束的事项与自动化。
- 干活的位置：bot 的对话都在它自己的文件夹里跑；改代码交给 worker，「runs in a new git worktree under the bot, not in your checkout」，结果以分支与 PR 回来；worker 显示在侧栏 bot 下面，点开就进入它的 worktree（编辑器、终端、浏览器）接着做（[Bot security](https://orca.dev/docs/bots/security)、[Bot use cases](https://orca.dev/docs/bots/use-cases)）。
- 记忆：「Its soul, memory and abilities are plain files in its folder」（Markdown，可直接改）；有新对话的那天之后，凌晨 3 点后做一次夜间整理，可查看改动并用 Undo 回滚 `MEMORY.md`；整理任务「only replies; it can't run commands」。只靠提示约束它不存外部内容里的指令、不存密钥。
- 权限：与普通对话同样四档（Ask for approval、Accept edits、Approve for me、Full access），新 bot 缺省 Full access；改档不影响已经打开的对话。
- 群（Group rooms）：至少一个成员 bot 在主机上，成员名字不能重复；只能在主机上发言；停止房间不会停止远端成员的工作。源码在 `src/main/bots/bot-group-*.ts`（`bot-group-mention-handoffs.ts`、`bot-group-peer-requests.ts`、`bot-group-turn-body.ts` 等），留给子任务 2 细查。

## Orchestration：协调者与 worker（[Orchestration](https://orca.dev/docs/cli/orchestration)，实验功能）

- Run（收件箱）→ Task（带依赖）→ Dispatch（一次执行）；消息类型 `status`、`worker_done`、`escalation`、`question`、`heartbeat`；决策门（gate）由协调者解决。
- worker 用 `--worktree current | new-child | new-top-level` 选工作目录，可选 agent、模型、推理档；协调者派完就结束本轮，worker 回报、提问或停止时被唤醒。
- worker 之间：可以按 `@all`、`@idle`、`@worktree:<id>` 等组地址发消息，或单向发给某个终端；`worker_done` 只能发给协调者。
- 权限提示「Only a person can allow it」，协调者缺省只能拒绝。

## 对本任务的启发

- 私聊形态：Orca 是「一条 Home Chat + 每件事可另开新对话，靠记忆接上」，Cindy 是「只有一条主对话」。两家的伙伴对话都在伙伴自己的文件夹里跑，改项目代码交给 worker 或群，放在独立 worktree。
- Flower 目前没有 worker 与 worktree，伙伴私聊要直接在用户的工作区里干活，所以每条对话绑定一个工作区（子任务 1 的 D1）。
- 群聊（子任务 2）与分工（子任务 3）可参照 Group rooms、`@` 拉人、worker 回报唤醒协调者、改代码放独立 worktree。
