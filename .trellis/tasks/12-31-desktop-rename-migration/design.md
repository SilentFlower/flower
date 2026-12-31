# 技术方案设计：企业改名后的迁移（过渡用）

## 1. 现有约束与真实锚点

- 资料目录：`workbench/main.mjs` `launchWorkbench` 在没有 `--user-data-dir` 时 `app.setPath("userData", appData/<userDataName>)`，随后 `requestSingleInstanceLock()`、`setAppLogsPath()`。
- **更新后的那次重启带 `--user-data-dir=<旧路径>`**（`PortableLauncher.cs` `ApplyUpdate`、`startPortableUpdate` 的 `relaunch`），平常从快捷方式打开不带。
- 「装回稳定版」（`returnToStable`）会让旧版本重新运行，旧版只认旧资料目录名。
- 安装目录：`installer/windows.iss` `DefaultDirName={userpf}\{#DirName}`，AppId 相同时沿用上次目录。Inno 的卸载记录 `unins000.dat` 存绝对路径，`CurUninstallStepChanged` 用 `{app}`（记录里的旧值）清版本目录。
- 启动器只在安装时放下、更新换不掉；`DirectoryAt(Root)` 拒绝链接，安装器 `HasReparsePoint` 也拒绝，所以安装目录**不能**用链接过渡。
- **Windows 上程序运行时，所在目录可能照样能改名**（2026-12-31 实测：运行中的 exe 不挡住上级目录改名；打开着的文件句柄才挡）。3.1、3.3 都不能拿改名失败当「还在运行」的唯一依据：资料目录另看 `lockfile` 能不能独占打开，旧安装目录看主程序能不能以写方式打开。
- 更新清单：`candidateOf` 逐项取字段，不认识的忽略，给清单加字段不影响旧版。安装程序已随每版传到更新源（`xiaoxian` 的 `setupName`），但清单里没有它的摘要。
- 直接对话：`direct-chat.mjs` 默认放在 `文档/<product>/<日期>/<名字>`，`product` 已是新名字；旧对话的 `workbench.json` `sessions[].workspace.root` 与 `.from.root` 仍指向 `文档/<旧名>/…`。
- 撤销账本按路径取名：`files/<fileKey(path)>.json`、`snapshots/<fileKey(path)>.bin` 与 `record.path` 互相校验，文件搬走后旧轮次就撤销不了（`turn-changes.mjs`）。
- 撤销恢复：`sessions/turn-changes/<会话>/<请求>/files/<id>.json` 的 `recovery` 是资料目录下的绝对路径；`turn-recovery` 按字面比较 `dirname(recovery) === recoveryRoot(...)`，留链接也过不了，必须改写。
- 用量：`usage.json` `days[日期]` 的键是 `服务名\0模型\0币种`，旧服务名会单独成一组。
- 托管服务名每次启动由扩展 `provide` 给出（`mergeManaged`），不用迁。
- 快捷方式：`windows-shortcuts.mjs` 已会改名；只认指向 `installation.root` 的，任务栏固定的不碰。
- 过渡机制：`product.formerNames`（接口 1.15）与企业仓库 `scripts/flower.mjs` 的 `retirement`（1.1.0 起提醒，不拦发版）。

- 单实例：Windows 上按资料目录的**字符串**找已有窗口，锁文件另算；同一目录用两种写法打开时，后开的会静默退出、唤不起窗口。
- 旧版本：`versions/` 只增不减，没有任何清理（本机实测 10 个版本、每个约 574 MB，共 5.7 GB）。

## 2. 方案对比

| 部分 | A：采用 | B：放弃的做法 |
| --- | --- | --- |
| 资料目录 | 启动最早处同盘改名，旧位置留目录联接（Mac 用符号链接） | 复制后删除：占双份空间，中断后两份不一致 |
| 旧对话的文件夹（`文档/<旧名>`） | **不搬**，新对话已经放在 `文档/<新名>` | 逐条搬：要同时改撤销账本的文件名、快照、六处工作区字段和首发恢复记录，分叉对话还共用文件夹；任何一处漏改，历史改动就撤销不了 |
| 历史路径 | 读取时把旧资料目录前缀换成新的，不改写文件 | 一次性改写加完成标记：装回旧版期间新写的记录会漏掉 |
| 安装目录 | 静默运行同版本的正式安装程序装到新目录，切换后删旧目录 | 退出后改目录名：卸载记录里是旧绝对路径，卸载会留下整个程序 |

## 3. 精确契约

过渡代码集中在新模块 `workbench/rename-migration.mjs`；旧版本清理是长期功能，放在 `portable-update-install.mjs`，单独提交。

- 策略新增 `product.formerUserDataNames`（1～8 个，写法同 `userDataName`，不能有现在的名字），`policyFieldApi` 登记下一个接口版本。安装目录用已有的 `formerNames`。
- 企业清单新增可选 `setup: { download, sha256, size }`，由 `publish-update` 写入、`promote-update` 带过去。旧版应用忽略它。
- **安装目录不带中文**（用户 2026-12-31 定）：企业包的 `DirName` 由产品名改为 `product.userDataName`，即 `<userpf>\xiaoxianWork`；`build-windows.ps1` 传值。Inno 对已装的沿用原目录，所以只影响新装与 3.3。产品名只留在快捷方式、「已安装的应用」与「文档」里的对话文件夹。
- **顶层启动器改名**（用户 2026-12-31 提出）：企业安装包放 `<userDataName>.exe`（小仙为 `xiaoxianWork.exe`），快捷方式、任务栏与重新启动都用它；同时留一份原名 `Flower Desktop.exe`（约 40 KB），0.1.32 等旧版的 `verifyCurrent`、换版与装回都只认原名。应用按「新名在就用新名，否则原名」找启动器。开源版不变。
- **`versions/<版本>/Flower Desktop.exe` 这次不改**：已装电脑上的启动器（`InspectVersion`、`VersionExecutable`）写死了它，而启动器更新换不掉，改名后的更新包在旧安装上打不开。要等旧启动器都换掉以后再改。

### 3.1 资料目录 `migrateProfile`（同步，`setPath` 之前）

1. 命令行带 `--user-data-dir` 时不做，留给下次平常打开。
2. 新目录不存在、旧目录是真实目录：旧目录里先写标记 `renaming`，改名，建联接，删标记。**建联接失败就改名回去**，这次继续用旧目录。
3. 新目录带标记（上次断在中间）：旧位置空着就补建联接；旧位置又被旧版建了目录时，把它改名为 `<旧名>-保留-<时间>` 留着，再建联接。以带标记的新目录为准，什么都不删。
4. 改名失败（被占用、没权限）：短暂重试 3 次，仍失败就用旧目录，下次再试；不复制、不合并。
5. 没有标记而两个都是真实目录：用新的，旧的原样留着，记日志。
6. Mac 改名不会被占用拦住：旧目录的 `SingletonLock` 指向仍在运行的进程时按第 4 条处理。
- 联接长期留着，删过渡代码时不删它。
- 装回低版本时，`startPortableUpdate` 的 `relaunch` 传旧名字的路径（联接还在时），与旧版平常打开时的写法一致，单实例才唤得起窗口。

### 3.2 读取时换前缀 `currentPath(path)`

- 只换以旧资料目录开头的绝对路径。用在：`turn-changes` 读出的 `recovery`；`workbench.json` 与 `.first-send` 里会话、侧边追问、群聊的 `workspace.root`、`from.root`、`folders[].root`（「文档」写不了时的备用位置在资料目录里，`workspace.mjs` 会比较真实路径）。
- 边界：用过备用位置的对话，迁移前那些轮次的文件改动不能再撤销，显示为找不到文件。
- 用量：`usage-ledger` 读入时把旧服务名并进新服务名，同一天都有时各数字相加；不设完成标记。

### 3.3 安装目录 `relocateInstallation`（仅 Windows 便携安装）

目标是 `<userpf>\<userDataName>`。触发：`installation.root` 恰好是 `<userpf>\<旧名或现在的产品名>`（1.0.0-beta.2 起新装的在 `小仙办公`，同样要搬）；所在渠道清单的版本与正在运行的相同且带 `setup`；更新器处于「已是最新」、没有任务在跑。

1. **由更新器执行**：复用清单校验、同源下载、续传与取消，期间检查、切渠道、装回、重启更新都报「正在整理安装位置，稍后再试」。
2. 写 `relocate.json`（目标、阶段），用 `reg export` 存下卸载登记，记下现有快捷方式的目标。
3. 目标不存在、为空，或是 `relocate.json` 记着的上次残留（先删）才继续；是别的内容就放弃。
4. 运行 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /DIR=<新目录>`；桌面没有图标时加 `/MERGETASKS=!desktopicon`。**安装程序一开始运行就算切换开始**，之后任何失败都按第 6 步恢复。
5. 退出码 0 且新目录逐项核对通过：任务栏固定与其余快捷方式改到新启动器，阶段记为 `done`；旧安装里的应用不再检查更新，直到员工下次打开。
6. 失败：导回卸载登记，快捷方式改回旧启动器，删掉这次建的新目录，记 `relocate-failed` 与原因；下一个版本再试一次。
7. 从新目录启动、阶段为 `done`：旧目录带本产品标记、各版本主程序都能以写方式打开时，删掉程序自己的文件，用户放进去的保留。
- 安装期间员工退出应用：安装程序照常跑完，下次启动按 `relocate.json` 核对后接着做第 5 或第 6 步。

### 3.4 旧版本清理 `pruneVersions`（长期功能，开源版也有）

- 保留：正在运行的、`current.txt`、`previous.txt` 指向的、已备好待装的。其余带本产品标记、频道与应用标识相符的删除；认不出的目录不碰。
- 时机：启动并完成一次更新检查之后、更新器空闲时。先改名为 `.remove-<版本>` 再删，中断后启动器也不会选到半个版本；还在运行的跳过（主程序不能以写方式打开），下次再删。上次解压断在中间留下的 `.prepare-*` 一并清掉。
- 影响：「装回稳定版」本来就重新下载，稳定版不在保留之列时照旧能用。

## 4. 并发、超时与失败回滚

- 旧版仍在运行：Windows 改名失败 → 用旧目录 → 单实例命中 → 唤起旧窗口后退出，与现在相同。
- 装回旧版后：经联接读写同一份资料；再升回来时没有完成标记可漏，读取时换前缀照常生效。
- 断电：3.1 靠标记、3.3 靠 `relocate.json` 接着做；3.2 不写盘。
- 安全软件拦下安装程序、断网、空间不足：旧安装不动。

## 5. 到期与删除

- 安装目录、读取时换前缀、用量合并、快捷方式改名：到 1.1.0 由 `npm run check` 提醒删除。
- **资料目录改名要另看线上版本**：有人从 0.1.32 直接升到 1.1.0 时，没有这段就会看到空白的应用。提醒里写明先查审计库最近 30 天有没有早于本次发布的版本，没有才删。
- 3.4 不删。

## 6. 真实行为验证计划

- 单测（真实临时目录）：3.1 各情形与每个中断点；3.2 换前缀与同日合并；3.3 用替身安装程序覆盖摘要不符、退出码非 0、复核失败后的恢复、残留重试、与更新器互斥；3.4 保留与删除、认不出的不碰、中断后重来。
- 测试替身支持「平常打开」与「带 `--user-data-dir`」两种启动，单实例锁可设为失败；`verify-return-data.mjs` 走平常打开。
- Windows 真机（隔离目录与测试用应用标识，不碰本机已装的小仙）：0.1.32 → 更新 → 平常打开 → 迁移 → 静默安装 → 任务栏图标 → 收进托盘后再点图标 → 装回稳定版 → 再升级 → 卸载。
- 写后 `ftl red-team --mode diff`。

## 7. 写前审查记录（`rt-myayj91n-afe125`，1 轮）

结论 `REVISE`，8 项 P1、2 项 P2，核对源码后全部成立：
- 1、2、3、7、8、9、10 采纳，写进 3.1、3.2、3.3 与第 6 节；
- 4、5、6 都来自搬 `文档/<旧名>`，改为不搬，只保留资料目录内备用位置的换前缀。
3.4 是审查之后加的，没有经过这一轮。
