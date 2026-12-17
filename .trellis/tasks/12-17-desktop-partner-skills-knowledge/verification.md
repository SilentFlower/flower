# 验收记录：伙伴专属技能与参考资料

## 候选包

- `psk-candidate-1`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/psk-candidate-1 --version 0.1.13`。
  - ASAR SHA-256 `13bc27d7f37271682b3d27e6ce7f783db0ab5ba9d9f8cdcaaef534537eaf22e3`，187,447,132 字节。
  - 版本号 0.1.13 仅用于本地验收，避免启动时从公开频道下载更新。
  - 打包后只改了 `partner-knowledge.mjs` 一处 Biome 格式（换行），行为不变。

## 本地

- `npm test -w @flower-ai/flower-desktop`：547 项，544 通过、2 跳过、1 失败。失败的是 `goal-mode-desktop.test.mjs` 收尾删临时目录时 `ENOTEMPTY`（`memory-summaries` 仍在写），与本任务无关；同时段在跑 Windows 打包与验收。单独重跑通过；改动 UI 前的第一次全量为 545 通过、2 跳过、0 失败。
- 新增与改动的测试：
  - `skills.test.mjs` 12 项（新增 3 项：专属技能只在传了伙伴时生效、同名胜过个人技能、停用后让回；管理的重名、30 个上限、编辑保留头部、删除与删伙伴；记录损坏与格式未知）。
  - `partner-knowledge.test.mjs` 5 项：全部页 / 全部段落 / 全部行的提取与拒收；添加的同名、20 份与 100 万字；重新读取与删除；工具的搜索、页号与续读；记录损坏与格式未知。
  - `partners-desktop.test.mjs` 新增一项端到端：私聊、普通会话、另一位伙伴、子代理、群聊里的工具定义；「/」菜单；选用后删除不能重答；删伙伴一并删除。
  - `tool-display.test.mjs` 新增参考资料工具的步骤文案。
- `npm run build`、`npm run typecheck`：退出码 0。
- `npx biome check apps/desktop`：无问题（修过一处格式后）。
- `git diff --check`：无问题。

## Windows

### `verify-partners-windows.mjs`（`psk1`，`psk-candidate-1`，夹具 `D:\FlowerSidebar-QA\psk-fixtures`）

- 全部 12 段通过，新增「七（再续）」：
  - 技能一节：新建（名称不规范写明原因）、编辑后说明更新、从文件夹导入 lint-rules 并停用标「已停用」；技能表单未保存就离开伙伴页先确认。
  - 参考资料一节：一次选 5 个文件，扫描件写明「读不出文字（可能是扫描件或图片）。」，其余 PDF（30 页）、Word（250 段）、Excel（100 行）、Markdown 4 份添加，从选完到列出 1023 毫秒；查看文字有第 28 页内容；改原文件后「重新读取」拿到新内容。
  - 伙伴私聊「/review」列出专属技能；查阅参考资料搜到《产品手册.pdf》第 28 页；工具定义里有专属技能与资料、没有停用的；普通草稿没有。
  - 深色 660 窄窗两节不溢出（截图 `05e`）。
  - 删除伙伴后 `partners/skills.json`、`partners/knowledge.json` 里没有它的条目。
- 证据：`D:\FlowerSidebar-QA\psk1-partners`（`伙伴验收.json`，截图 `05d`～`05f`）。
- 交付风险「Main 里提取文字」：4 份（含 30 页 PDF）约 1 秒，验收期间界面无卡顿，不改到独立进程。

### 回归（`psk2`）

- `verify-local-skills-windows.mjs`：通过。
- `verify-skills-plus-windows.mjs`（基线 `ap-candidate-2`）：通过，含旧版导入的技能升级、从 Claude Code 同步、深色窄窗。
