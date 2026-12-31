# 企业改名过渡：资料目录、安装目录与旧名字

## Scenario: 企业改了产品名或资料目录名，已装电脑更新后自动换到新名字

### 1. Scope / Trigger

- 触发：改动 `rename-migration.mjs`、`install-relocation.mjs`，策略 `product.formerNames`/`formerUserDataNames`，更新清单的 `setup`，`main.mjs` 里 `setPath` 之前与 `ready` 开头的顺序，或装回旧版的交接。
- **这一整篇是过渡用的**：没有企业再用旧名字时，连同这两个模块、两个策略字段、清单 `setup`、安装脚本的 `/RELAUNCH`、`/PROFILE`、`/FROM`，启动入口的 `LaunchFormer` 一起删。资料目录那一段要先确认没人还在用改名前的版本，否则直接升上来的人看到的是空白的应用。安装目录与启动入口用 `userDataName` 起名是长期的，见 [企业安装包](./enterprise-package.md)。

### 2. Contracts

- **资料目录改名**（过渡用，`rename-migration.mjs`）：没带 `--user-data-dir` 启动时，在 `setPath` 之前把 `formerUserDataNames` 的目录改成 `userDataName`，旧位置留联接（装回旧版、历史里的旧路径靠它，删代码时也不删）。更新后的那次重启带着旧路径，不搬，等下次从图标打开。任何一步不成就用回旧目录；断在中间靠目录里的 `renaming` 标记接着做。不能拿改名失败当「旧版还开着」，要看单实例锁。落盘的旧绝对路径在**读取时**换（`currentPath`/`currentRoots`），不改写文件：装回旧版期间又会写进旧路径。装回前先让旧版的目录名指向现在的资料、并按那个名字传（`profileForReturn`），Windows 按这个字符串找已开着的窗口。
- **换安装目录**（过渡用，`install-relocation.mjs`，仅 Windows）：安装还在 `Programs/<旧产品名或产品名>` 且策略有 `formerNames` 时，下一次更新改下清单 `setup`（`{ download, sha256, size }`，企业发布脚本写，旧版应用忽略）指的安装程序，退出时静默装到新目录（`/RELAUNCH=1` 装好后打开，`/PROFILE` 带另指的资料目录，`/FROM` 是旧目录）。不能直接改目录名：卸载程序记着绝对路径。旧目录在新目录能打开之前不动；同一版没装成过、或安装程序下不下来（公司网络可能只拦 EXE；一直不给数据的等超时后，下一次检查再改），就改走更新包。`relocate.json` 记着从哪搬到哪：旧安装启动时据此转去打开新的（任务栏固定的旧图标），新安装的页面出来后改掉还指着旧目录的图标（含任务栏），再删旧目录里应用自己的文件，图标没改完、文件夹读不出时不删。例外：任务栏固定的「此电脑」这类没有目标文件的，`shell.readShortcutLink` 会抛错，内容里没有旧目录名字的要跳过，否则这台电脑永远清不掉。
- 删带 `app.asar` 的目录用 `removeFolder`（`original-fs`）：Electron 平常的 fs 会报 `EBUSY`。动手前先写 `relocate.json`，后面哪一步失败，下次都改走更新包，不会每次退出都卡住。
- **新的起不来要能退回旧的**：安装脚本把 `/FROM` 写进 `relocated-from.txt`，新目录的启动入口每次起不来都据此打开旧安装（桌面图标已经指向新的，只退一次不够）。不会来回转，靠的是旧安装在新的打开成（`opened`）之前只转一次（`tried`）；所以新的必须**先删退路、再记 `opened`**。下一版重新搬时**直接覆盖、不先删新目录**：删了又没装成，桌面图标就都点不开了；没装完的（没有 `current.txt`）才先删。覆盖途中读到的还是上一版，`opened` 之前要核对版本等于这次搬的。
- 装的途中又打开旧应用：新的装好以后旧的不再更新自己（`moved`），也不能把刚装好的新目录当上次的残留删掉（`usable` 每次现看，不缓存）。
- 用量统计读入时把旧产品名的服务并进现在的名字（`mergeRenamedUsage`）；只并历史，托管服务的名字由扩展给出。
- 「文档」里旧产品名的对话文件夹不搬：撤销账本按文件路径取名，搬走后历史改动撤销不了。

### 3. Tests

- `testing/install-relocation.test.mjs`、`testing/desktop-update.test.mjs`：换安装目录的条件、参数、转去新安装与收尾；更新器改用安装程序、恢复与退回更新包。
- 收尾与清理半截目录要在真实 Electron 里、对着真实的快捷方式和 `app.asar` 跑一遍：Node 与 PowerShell 代读测不出上面两条（2026-12-31 在 1.0.0-beta.7 真机上漏过）。
- 启动入口与安装脚本没有单测，改了要在 Windows 上用真实 Inno 包（测试应用标识、小载荷，两个包依次打）走「新版起不来 → 退回旧的 → 下一版的安装程序没跑成，仍能退回 → 再覆盖搬成 → 收尾 → 卸载」。
- `testing/rename-migration.test.mjs`：资料目录改名、占用与断点、旧路径换算、用量合并；走主进程的改名前后全程（替身 `appData` 为不带 `--user-data-dir` 启动）。
