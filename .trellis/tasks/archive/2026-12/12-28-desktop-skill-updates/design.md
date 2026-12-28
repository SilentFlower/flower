# 技术方案：官方插件的技能单独更新

## 1. 现有约束与真实锚点

- 自带技能：`workbench/official-skills/flower-office/<技能>/SKILL.md`，在 `app.asar` 里；`main.mjs:pluginSourceLists` 把目录交给 Main 与 worker 的 `createSkills({ plugins })`，由 `skills.mjs:pluginSkills` 按目录读。`official: true` 表示随应用提供：不给模型目录（`location`）、不能打开文件夹、`copyToPersonal` 只抄 `SKILL.md`。
- 会话每次提交前都向 worker 发 `register`（`main.mjs` 七处），worker 按会话记 `sessionProfiles`；技能工具在 `workspaceScan`，选用的技能在 `withSelectedSkill` 与提交时解析。
- 下载来源与跳转规则：`official-plugins.mjs:componentRoot`（GitHub 固定发行 `flower-desktop-components`），企业用 `components.baseUrl`；`desktop-update.mjs:releaseFetch`。渠道：`desktopUpdater.state().track`。版本比较：`desktop-version.mjs:newerVersion`。企业包版本是「开源版本-构建号」，最低应用版本可以直接比。
- 规范不变量（`official-plugins.md`）：发过的文件不替换；停用后不下载；内容由应用核对，换地址换不了内容。

## 2. 方案对比

| 维度 | A：一个签名文件带全部内容（采用） | B：签名清单 + 每版一个压缩包 |
| --- | --- | --- |
| 线上文件 | 每渠道一个 JSON | 清单 + N 个包 |
| 应用侧 | 取一次、验一次、写出文件 | 再下载、核对摘要、解压、断点、清理半成品 |
| 撤回后换回旧版 | 旧版内容就在手上，断网也行 | 旧包没下过就要再下 |
| 代价 | 文件随版本数增长 | — |
| 结论 | 技能只有文本，一版约 10 KB，上限 2 MB 能放上百版；不裁剪旧版本，旧应用与已有对话都还要用 | 为大文件准备的流程，用不上 |

不做：密钥轮换协议（换公钥随应用发版）、差量、最高应用版本（应用新的情况由「自带的更新就用自带的」解决）。

## 3. 契约

### 3.1 线上文件

`flower-office-skills.json`（稳定）与 `flower-office-skills-beta.json`（测试），放在组件的发行地址：

```json
{ "payload": "<JSON 文本>", "signature": "<Ed25519，base64>" }
```

`payload`：`{ plugin: "flower-office", track: "stable" | "beta", serial: 整数, versions: [{ version, minApp, needs: { 组件 id: 最低版本 }, files: { "office-pptx/SKILL.md": "<全文>" } } | { version, revoked: true }] }`，签的是 `payload` 的 UTF-8 字节。`track` 在签名里，测试版文件放到稳定地址也不认。`serial` 按渠道每次发布加一：比手上小的、相同却内容不同的都不收。作废的版本号两个渠道合并生效。首次安装没有手上的可比，仍可能拿到镜像上的旧清单，这一点只靠来源地址。

限制：整个文件 2 MB；一版最多 64 个文件、单个 256 KB、共 1 MB；路径每段只允许字母、数字、`-`、`_`、`.` 且不以点开头，第一段是技能名，技能目录里要有能解析的 `SKILL.md`；内容是文字，不含空字符。

### 3.2 随包

- `official-skills/flower-office/release.json`：`{ version, minApp, needs }`，与同目录的技能一起就是要发布的那一版；应用里它是自带版本。当前为 1.0.0。启动时与线上的一样写成资料目录里的真实文件夹，带脚本时两边行为一致；写不出来才直接读包里的。
- `official-skills/signing-key.pem`：公钥。没有这个文件时不检查线上，只用自带的（开源仓库的复刻、还没生成密钥时）。

### 3.3 `official-skills.mjs`（新，Main 与发布脚本共用格式部分）

- `readFeed(text, { publicKey, plugin, track })` → 验过签、渠道与序号合规的内容；`checkRelease(release)` 核对一版的字段与文件。单独一版读不懂（以后加了新写法）时应用只跳过那一版。
- `createSkillUpdates({ plugin, bundled, directory, appVersion, components, publicKey, source, fetcher, track, enabled, changed, log })` → `{ state(), check(), resolve(kept) }`：
  - 构造时同步读本机存的两个渠道的文件，**重新验签**再用；目录 `<资料目录>/components/skills/`。
  - 能用的版本：没作废、`minApp` 不高于应用、`needs` 每项都不高于应用带的组件版本；自带的也在内。取最新的；自带版作废时可以退回线上更旧的一版，一个能用的都没有才用自带的。
  - `resolve(kept)` → `{ version, path }`：`kept` 仍能用就沿用，否则给最新的。每次给出前核对 `<插件>-<版本>/` 的文件与签名内容逐字相同，缺了、多了或不同就改对；「内容相同」本身就是写完的标志，不用临时目录与改名。写不了就退到下一个能用的，最后直接读包里的。
  - `check()`：以具体文件的地址请求，限时 30 秒；同一渠道同时只有一个，切渠道、停用时取消。没启用、没有公钥时不请求；404 当作还没发布；验签、格式、序号不对时保留手上的并记下原因。
  - `state()` → `{ version, online, checking?, error? }`，`version` 是新对话会用的那版，`online` 为这个包能不能检查线上。
  - 旧版本目录只在启动时清：运行中的对话可能还在读。

### 3.4 Main 与 worker

- `workbench.skillVersions`（会话 ID → 版本）：普通会话、群成员、往来记录都用这一张表，侧边追问按主对话的算；跟着下一次保存落盘，载入时去掉已不存在的会话。
- 七处 `register` 统一经一个函数，把这条会话的目录写进帧里的 `skillFolders`（插件 id → 目录），worker 单独存一张表，不依赖 `sessionProfiles`（普通会话与只读会话没有）。**会话正在跑时沿用已给的目录**：看历史也会 `register`，中途换掉会让已选用技能的核对失败；作废引起的更换等下一次提交。
- `skills.mjs` 的 `tools` / `resolve` / `available` 加末位参数 `folders`，`pluginSkills` 用它替换来源目录。没传时用当前最新的（技能页、自动化选技能）。
- 官方技能都是真实文件夹：`location` 给出目录（脚本才能运行），`copyToPersonal` 用普通文件夹的读法带上附带文件。技能页仍显示「随应用提供」，不给打开文件夹。
- 检查时机：启动 15 秒后、之后每 4 小时、启用插件时、切换更新渠道时、用户手动。条件与技能是否提供给 AI 相同：这台电脑能用且用户没停用。
- IPC `check-official-skills` → `state()`；`state().officialPlugins["flower-office"].skills` 给卡片。

### 3.5 界面与诊断

- 卡片的版本一行加「技能 1.1.0」；启用时有「检查技能更新」，结果写在原来的提示处：已是最新、已更新（新对话起生效）、失败原因。
- 诊断信息的 Office 文档一行带技能版本与上次失败原因。

### 3.6 发布

- `scripts/skills-feed.mjs <publish|promote|revoke> <版本> <目录>`：读目录里两个渠道现有的文件并验签 → 改 → 序号加一 → 用环境变量 `FLOWER_SKILL_SIGNING_KEY` 签名 → 自己再验一遍 → 写回。内容没变就不改序号，重跑得到逐字节相同的结果。`publish` 把仓库里这一版加进测试版；同版本号内容不同、或已经作废的都拒绝。`promote` 从测试版原样抄进稳定版。`revoke` 两边都换成 `{ version, revoked: true }`。
- `scripts/publish-skills.py <动作> <版本>`：取线上文件、调上面的脚本、上传。复用 `publish-desktop.py` 的 `fetch_json`（按附件列表判断有没有，改名中断时读 `.previous`）与 `replace_files`（先全部上传核对再逐个改名、可重跑）。
- `node scripts/skills-feed.mjs new-key`：生成密钥对，私钥经标准输入直接交给 `gh secret set`，不落盘不显示；公钥写进仓库。
- 流水线 `desktop-skills.yml`：推标签 `flower-office-skills-<publish|promote|revoke>-v<版本>` 触发；共用一个并发组并设 `queue: max`，缺省的排队规则会让后来的任务顶掉还在等的撤回。
- 企业转存：把两个签好的文件原样放到 `components.baseUrl`，不需要私钥。

## 4. 失败与并发

- 检查与停用、切渠道同时发生：返回后核对，不写状态。
- 写本机文件途中退出：下次用之前内容对不上，会补写；存线上文件用原子替换。
- 应用升级后自带的变新：对话记着的旧自带版本不再存在，按「不能用」换成当前的。
- 应用降级：线上版本的 `minApp` 不满足就不用。
- 用户「复制为个人技能」的是另一份，`skills.mjs` 里个人技能优先，不受影响。

## 5. 验证

- `testing/official-skills.test.mjs`：回环服务器与测试密钥：验收标准里的版本选择、自带更新、作废、断网、清单损坏、签名不对、序号倒退、测试版文件放到稳定地址、文件被改过后重写、停用不请求、切渠道丢弃旧结果。
- `testing/official-skills-desktop.test.mjs`：真实 Main 与 worker：进行中的对话两轮之间线上换了版本，仍用原来的；新对话用新的；重启后不变；作废后换掉；个人技能不受影响。
- `testing/skills-feed.test.mjs`：发布、转正、作废、重跑不变、同号不同内容拒绝、作废后不能再发。`test_desktop_skills.py`：任何一步断线后重跑得到同样结果。
- `ui-plugins.test.mjs`：卡片的版本与按钮。
- Windows 实测：开发包指向本机服务器，走一遍检查、更新、作废与诊断信息。
- 写后红队 `--mode diff`。

## 6. 写前评审

2026-12-28 只读红队一轮（`rt-my7chhew-042038`，REVISE），8 条 P1、2 条 P2：

- 采纳：目录独立下发；运行中不换版；作废两个渠道合并生效、同序号要同内容；发布复用现有的断点恢复；`queue: max`；检查可取消、限时、以具体地址请求；损坏目录能修好；签名只在发布侧。
- 换了更简单的做法：会话版本用一张表，不改五处记录结构；不裁剪旧版本；自带版作废时可以退回线上旧版，不在打包时另加核对；自带技能也落成真实文件夹。
- 不采纳：首发被接收、侧栏还没存下的瞬间崩溃时恢复技能版本（窗口只有几毫秒，结果只是换成当前版本）。

## 7. 写后评审

第一轮（`rt-my7dw4cw-733e89`，REVISE），5 条 P1、1 条 P2，全部采纳：

- 后台子代理在跑时父会话还能发消息，不能再给它作废的那版：沿用旧目录只看会话自己是不是在跑。
- 改写首条消息走首发分支、提前返回，漏了抄版本：提到分支之前。
- 切换渠道、新渠道还没取到时看历史，会把已有对话换成自带的：已有的版本在两个渠道里找。
- 只随应用发过的版本不能作废：核对仓库里的版本号后允许。
- 技能页能选到这条对话那一版里没有的新技能：点的时候按对话的清单核对。
- 文件被改过后自动改回没有记录：记一条日志。

实现中另外发现并修好（上一个任务留下的）：直接对话里技能页点开任何技能都没反应、「用于本次对话」是灰的、复制插件技能被要求先选工作区。

第二轮（`rt-my7eceua-79af09`，REVISE），1 条 P1、1 条 P2，全部采纳并补用例，按两轮上限收口：

- 伙伴有同名专属技能时，技能页选的是官方那份、实际用的是伙伴那份：连来源一起核对，当场说明。
- 改回被改过的文件时，日志在写成功之前就记了「已改回」：移到核对通过之后。
