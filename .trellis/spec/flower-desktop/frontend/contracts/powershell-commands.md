# Windows 本机命令：PowerShell 7 与 5.1 兼容层

## Scenario: 模型在 Windows 本机工作区运行命令

### 1. Scope / Trigger

- 触发：改动 `powershell.mjs`、`powershell-5.1.ps1`、`shell-runner.mjs` 的 `shellLaunch` / `shellName`、`text-codec.mjs` 的 `decodeMixed`，或 Main 里 `findPowerShell` 的接法。
- WSL 工作区、macOS 与 Linux 不受这里影响。执行、后台、超时与收尾见 [工作区编辑与命令工具](./workspace-edit-and-command.md)。

### 2. Signatures

```js
findPowerShell({ env?, probe? }) → { file, version } | undefined   // Main 启动时找一次，Promise 直接交给 createShellRunner({ powershell })
powershellScript(command, legacy) / powershellEnv(env) / powershellGuide(version?) / powershellHint(command, output)
shellLaunch(root, command, { platform, env, powershell }) → { file, args, cwd, env? }   // env 只有 PowerShell 有
shellName(root, { platform, powershell: version }) → string        // 写进系统提示
// Main → worker：init 帧 powershell；找到得比工作进程启动晚时补 powershell 帧 { version }
```

### 3. Contracts

- **选哪个**：默认安装位置，再按 PATH 的绝对路径；每个候选实际启动一次才算数（微软商店的 `pwsh.exe` 只是别名，在也不一定启动得了）。低于 7.3 的传双引号和 5.1 一样有毛病，不用。都没有就用系统自带的 5.1。
- **系统提示与实际运行的必须是同一个版本**：两边都来自 Main 找到的那一个，worker 没有 PATH，不要在 worker 里另找。系统提示在一轮开始时就写定，所以 `submitRun` 先等找完（`powershellReady`）再提交；去掉这个等待，刚打开就发的第一条会写成 5.1、实际却用 7。
- **兼容层只服务 5.1**，按语法树改写，不用正则改命令：
  - `a && b`、`a || b` 换成按 `$?` 判断的 `if`；圆括号里、赋值与 `if` 这类语句里的换不了，交回原文。
  - 传给 `.exe` / `.com` 的参数里的双引号写成 `\"`；已经写了 `\"` 的不动；`cmd`、`find`、`sqlcmd`、`cscript`、`wscript` 与批处理自己解析引号，不动（与 PowerShell 7 的 Windows 模式同一份名单）。
  - 单独一条程序命令、没有别的重定向、结果没被接走时去掉 `2>&1`。
  - 任何一步不成、改写后语法不对、带上后命令行放不下，都原样运行；报错只能提到模型自己写的命令。
- **退出码**：按最后一条语句；5.1 里程序写了错误输出而退出码是 0 的，按成功算。不能用 `exit` 收尾，表格输出会丢。
- **编码**：输入输出统一 UTF-8；5.1 读文件默认按 UTF-8。系统代码页是 GBK 时，按代码页读、再写回会把 UTF-8 中文写坏且不报错，所以不能退回系统默认。5.1 的 `>` 与 `-Encoding utf8` 会带 BOM，去不掉。
  - 不要用反射改 .NET 的缺省编码来去 BOM：写法与绕过杀毒扫描的脚本相同，会被拦。
  - 有的程序不管控制台编码、一律输出 GBK，`decodeMixed` 逐行认；按字节截断的首尾不能当成 GBK。
- **执行策略**：用环境变量 `PSExecutionPolicyPreference=Bypass`，只对这次启动的进程生效，组策略仍然优先。不改系统或用户的设置。
- **提示**：只按报错认得出来的几种给一句写法，5.1 的报错随系统语言，中英文都要认；命令里没有那个词就不给。

### 4. Tests Required

- `testing/powershell.test.mjs`：查找顺序、启动参数、提示、`decodeMixed` 在各平台都跑；兼容层与 GBK 读改写要在真实的 5.1 上跑，**改了 `.ps1` 或 `powershellScript` 必须在 Windows 上跑一遍**，Linux 上会跳过。
