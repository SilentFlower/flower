# 伙伴私聊：一条长期对话还是多条（2026-12-15 调研）

用户在「A 每位伙伴一条长期私聊 / B 可以开多条、每条选工作区」之间拿不准，要求调研后给结论。

## Cindy 0.1.143（只读查看解包后的 JS，B = `.vite/build/bootstrap-electron-55PAB5qk.js`，L = 简体中文文案 `common-yhtwbGXK.js`）

- 每位伙伴只有一条「主对话」：「这里是伙伴的主对话，会一直接着聊，不会另开新任务。想换个话题直接说就好」（L `companionDmNew`）；上下文太长时由引擎压缩，或在 Cindy 里「重启伙伴」（L `restart`、`codexAutomaticCompact`）。
- 伙伴有自己的文件夹：`SOUL.md`、`USER.md`、`system_prompt.md`、`skills/`、`memories/`，另有一个 git 化的 `workspace` 子目录（L `homeFolder.contents`、`homeFolder.repository.needsIdentity`）。主对话就在这个文件夹里跑。
- 项目只「关联」不进入：`list_teammate_projects` / `set_teammate_project` 让伙伴按需读取关联项目的说明与资料，工具说明写明「Linking is context only, not authorization to edit a repository, contact tasks or scan in the background」（B `set_teammate_project`）。
- 旧版曾让伙伴「需要单独做的事，伙伴会自己开后台任务」，最新版已撤掉：调度回调直接拒绝 `bot-delegation-*` 与 `bot-dm:`，原因「Buddy background tasks were retired」「Buddy direct messages were retired」（B 搜索这两句）。
- 真正改代码的项目工作在两处：普通任务（按项目开多条），以及绑定项目的群聊（「伙伴在群里回复和分工都在这个项目里做」，git 项目分工用独立 worktree，L `projectCaption`、`projectDirNote`）。
- 结论：Cindy 的单条私聊能成立，是因为私聊本身不承担「在某个项目里改代码」，它更像一个联系人；项目工作交给任务和群。

## Orca（stablyai/orca，用户提示后补查，详见父任务 `research/orca-bots.md`）

- 每个 bot 有一条 Home Chat，「open a fresh chat for each job」，记忆把上下文接起来（[Bots quickstart](https://orca.dev/docs/bots)）；源码注释「each person it works with has one ongoing Home Chat」，重置 Home 时旧对话留在历史里（`src/main/bots/bot-chat-session.ts:1-2`、`:150-152`）。
- bot 的对话在它自己的文件夹里跑，改代码交给 worker，放在 bot 下的新 git worktree，不动用户的检出目录。
- 结论：Orca 就是「多条对话 + 记忆」，另给一条缺省的 Home Chat 保留联系人的手感。

## 其他产品（网络资料）

- Character.AI：同一个角色可以「Start new chat」开多条对话，记忆属于每条对话而不属于角色；付费版可把 Facts 复制到新对话（[My Softly](https://mysoftly.ai/guides/does-character-ai-remember-conversations)）。
- ChatGPT Projects：一个项目里开多条对话，「project-only memory」让同一项目里的对话互相引用、逐步积累上下文（[OpenAI 帮助中心](https://help.openai.com/en/articles/10169521-projects-in-chatgpt)）。
- 规律：聊天软件式的联系人（Cindy、IM 机器人）用单条对话；以干活为主的工具用「多条对话 + 共享记忆」接上下文。

## Flower 现状对两种做法的约束（按代码核对）

- 会话的工作区在新建时定下，之后不能改（`main.mjs:3030-3032` 的 `enterDraft`；运行时授权按会话的工作区）。A 要换工作区只能新开一条，等于「重新开始」。
- 打开会话时一次取回全部历史，不分页（`main.mjs:4452-4456` → `worker.mjs:1447-1448`）。A 的长期私聊用几个月后，打开和渲染会越来越慢，要另做历史分页。
- 会话摘要按会话生成，有新消息就重做（规范「记忆」）。A 的单条长对话只能摘头尾，越往后丢得越多；B 每条对话各有摘要，伙伴的记忆再把它们接起来。
- Flower 的用户主要在多个工作区里做项目工作（改文件、跑命令），伙伴私聊也会用来干活，和 Cindy「私聊只关联、不改项目」的定位不同。

## 结论

选 B：和伙伴可以开多条对话，每条在新建时选工作区；不同对话靠伙伴自己的记忆接上。保留 A 的手感（与 Orca 的 Home Chat 同理）：侧栏点伙伴直接打开和它最近的那条，「新对话」缺省用最近那条的工作区。
