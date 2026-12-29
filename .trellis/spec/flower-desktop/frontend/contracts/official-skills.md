---
applies_to: [apps/desktop/workbench/official-skills.mjs, apps/desktop/scripts/skills-feed.mjs, apps/desktop/scripts/publish-skills.py]
triggers: [技能更新, 发布技能, 技能作废, flower-office-skills]
---

# 官方插件的技能单独更新

## Scenario: 「Office 文档」的技能不等应用发版就能换，已有对话用原来那版，出问题的能作废

### 1. Scope / Trigger

- 触发：改动 `official-skills.mjs`、`official-skills/` 下的技能与 `release.json`、`main.mjs` 的 `registerSession` / `sessionSkills` / `skillVersions`、`worker.mjs` 的 `skillFolders`、`skills.mjs` 的 `folders` 参数、`scripts/skills-feed.mjs`、`publish-skills.py`、`desktop-skills.yml`。
- 为什么要 code-spec：技能会指挥 AI 运行命令，内容来自网络；同一条对话要在 Main、worker 与磁盘三处用同一版。

### 2. Signatures

```js
// 线上每个渠道一个文件：flower-office-skills.json（稳定）、flower-office-skills-beta.json（测试），与组件放在同一个地址
{ payload: "<JSON 文本>", signature: "<payload 的 Ed25519 签名，base64>" }
payload = { plugin, track, serial, versions: [{ version, minApp, needs: { 组件 id: 最低版本 }, files: { "<技能>/…": "全文" } } | { version, revoked: true }] }
createSkillUpdates({ plugin, bundled, directory, appVersion, components, publicKey?, source, track, enabled, changed, … })
  → { state() → { version, online, checking?, error? }, check(), resolve(kept?) → { version, path } }
// register 帧的 skillFolders：{ 插件 id: 目录 }；workbench.json 的 skillVersions：{ 会话 ID: 版本 }
// IPC check-official-skills → state()；state().officialPlugins["flower-office"].skills 同 state()
```

### 3. Contracts

- **只换文字**：引擎与 Python 仍跟应用走，内容核对靠应用里的摘要；技能靠签名。清单里每版写明最低应用版本和需要的组件版本，不满足就跳过，旧应用因此仍有能用的旧版——发过的版本不删、不裁剪。
- **先验签再用，存在本机的也重新验**。公钥 `official-skills/signing-key.pem` 随应用走；没有这个文件就不联网，只用自带的。`track` 与 `serial` 在签名里：测试版文件放到稳定地址不认，序号倒退、同号不同内容都不收。
- **自带的也是候选**：取能用的里面最新的一版，自带的更新就用自带的。
- **作废两个渠道合并生效**：换渠道或某个下载源还没同步时，有问题的版本不能再回来。都作废了才用自带的，保证功能还在。
- **一条对话定下一版就不换**：第一次登记时记进 `skillVersions`；分叉与改写沿用原对话的，侧边追问跟着主对话，伙伴往来与群成员各记各的。新对话、自动化用最新的。只有那一版作废或本机用不了时才换；换了更新渠道也不换，所以已有的版本要在两个渠道的清单里找，新对话才只看当前渠道。
- **运行中不换**：看历史也会登记会话，此时沿用已给的目录；否则这一轮选用的技能令牌对不上，任务中途失败。作废后从下一次提交起换；只剩后台子代理在跑时照常换，父会话此时能接着发消息。所以登记一律走 `registerSession`，不要直接发 `register`。改写首条消息会直接按新会话提交，版本要在那之前抄好。
- **每版都是真实文件夹** `components/skills/flower-office-<版本>/`，自带的也写一份，脚本才能运行。每次给出前逐字核对，缺了、多了、被改过都改对并记一条日志；「内容相同」就是写完的标志，没有临时目录。旧版本只在启动时清，运行中的对话可能还在读。
- **检查时机**：启动 15 秒后、每 4 小时、启用插件、切换更新渠道、手动。用户亲手停用后不联网、停下进行中的检查；404 当作还没发布过；失败保留手上的，原因写在卡片与诊断信息里。
- **技能页列的是最新的**：已有对话用的旧版里可能没有后来新增的技能，点「用于本次对话」时先按这条对话的清单核对，当场说明，不等发送才失败。
- **个人技能优先**：同名时用用户自己的，「复制为个人技能」连附带文件一起复制，之后不受更新影响；与工作区无关，直接对话里也能复制。

### 4. 发布

- 改完 `official-skills/flower-office/` 就换 `release.json` 的 `version`；用到新的工具或组件时同时提高 `minApp` / `needs`。`minApp` 比的是开源版本（包里的写法），企业包也按 `app.getVersion()` 比，不看企业自己的版本。随应用发布的那一份就是它，不必另外发。
- 推标签 `flower-office-skills-publish-v<版本>` 发到测试版，`-promote-` 转成稳定版（原样照抄，不重新读仓库），`-revoke-` 两边作废。只随应用发过的版本也能作废，标签要打在带着那一版的提交上（脚本核对仓库里的版本号，防止写错）。作废过的版本号不能再用。
- 三个动作排队执行（`queue: max`，缺省的排队会让后来的顶掉等着的撤回）。中断后重跑同一个任务，结果逐字节相同。
- 签名私钥只在流水线密钥 `FLOWER_SKILL_SIGNING_KEY` 里，由 `node scripts/skills-feed.mjs new-key` 生成并直接存入。换公钥要随应用发版，旧应用从此收不到新技能，一直用手上的。
- 企业下载源把两个签好的文件原样转存到 `components.baseUrl`，不需要私钥。只转存一个会让另一个渠道收不到作废。

### 5. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 签名不对、文件损坏 | 「技能清单损坏或签名不对，没有采用。」继续用手上的 |
| 渠道或插件不符 / 序号倒退 | 「…不是给这个插件或渠道的」/「下载地址给的是旧清单」 |
| 某一版写法这版应用读不懂 | 只跳过那一版 |
| 资料目录写不进去 | 直接读应用里的那一份，日志记原因 |
| 发布同版本号但内容不同、发布已作废的版本 | 发布脚本拒绝，要求换版本号 |

### 6. Tests Required

- `testing/official-skills.test.mjs`：选版、作废、各种坏清单、文件修复、停用与切渠道、超时。
- `testing/official-skills-desktop.test.mjs`：真实 Main 与 worker 里的定版、重启、分叉、侧边追问、伙伴、群成员、运行中作废。
- `testing/skills-feed.test.mjs`、`testing/test_desktop_skills.py`：三个发布动作、断在任何一步后重跑。
- Windows：`testing/verify-official-skills-windows.mjs`。
