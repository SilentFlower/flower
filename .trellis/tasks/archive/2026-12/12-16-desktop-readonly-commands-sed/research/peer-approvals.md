# Cindy、Orca、QoneAgent 的命令审批（2026-12-16 调研，只读）

- 方式：只读，未运行被调研产品。
  - Cindy：安装包 `D:\cindy`（0.1.143）解包后的压缩 JS（`/tmp/cindy-inspect-XuQuSfVy/app/.vite/build/index-oQ6MfpMI.js`、文案 `.vite/renderer/main_window/assets/common-yhtwbGXK.js`）。
  - Orca：`gh api repos/stablyai/orca/contents/<path>` 按需取文件。
  - QoneAgent：本机 `/root/project/QoneAgent`（c4788b2）。
  - Claude Code：本机 `/root/project/claude-code`。

## Cindy

- 档位：默认权限 / 自动审批 / 完全访问（`modes:{ask:"默认权限",auto:"自动审批",bypassPermissions:"完全访问"}`）。审批卡：允许一次 / 本任务总是允许 / 拒绝（`allowOnce`、`alwaysAllowForSession`、`deny`）。
- 自有命令分类 `classifyShellCommand(command, roots, {cwd, platform})` 返回 `auto-approve` / `prompt` / `prompt-each-time`：
  - 读 `.env`、高影响执行、`ALWAYS_ASK_PATTERNS`、云元数据、工作区外破坏 → `prompt-each-time`（每次都问）。
  - `rm -rf`、`find -delete`、`git push --force`、`git reset --hard`、`git clean -f` → `prompt`。
  - 逐段：`cd`/`pushd` 只能进工作区内；首词在 `SAFE_READONLY_BINS`（ls pwd echo cat head tail wc stat file which type date whoami hostname uname basename dirname realpath readlink true false test id tty grep egrep fgrep rg ag find tree du df ps diff cmp sort uniq cut tr column nl tac jq yq base64 md5 md5sum sha256sum cksum）、git 分类、`gh` 只读子命令、`sed` 只读写法才 `auto-approve`。
  - `isSafeReadonlySed`：选项只能是 `-[nEr]+`，脚本必须匹配 `/^\d+(?:,(?:\d+|\$))?p$/`（单个按行打印），可带文件。
  - 大括号：`BRACE_EXPANSION=/\{[^}]*(?:,|\.\.)[^}]*\}/` 才算展开，`^{commit}` 这类不带逗号的按字面。
  - awk：脚本含 `system(`、`ENVIRON`、`getline`、`close(`、管道即视为会执行（`AWK_SCRIPT_EXECUTES_COMMANDS`）。
- `prompt` 在「自动审批」档交给 Cindy 的自动审阅（AI）：「主任务和 Worker 的操作将交由 Cindy 自动审批。审批要求人工确认或拒绝时仍会暂停；这不是完全访问。」（`autoTaskDetail`）。
- 截图那条 `cd … && sed -n '30,32p' 文件` → `auto-approve`，不弹。

## Orca（stablyai/orca）

- 档位：Ask for approval / Accept edits / Approve for me（「Reviews approval requests for you」）/ Full access（`mobile/src/bots/mobile-permission-mode-copy.ts`），默认 `ask`（`src/shared/agent-launch/permissions/agent-chat-permission-mode.ts` 的 `publishedLegacyChatPermissionMode`）。
- 不自己判定命令，交给引擎：Claude Code 的 permission mode（`src/main/claude/structured/permissions/claude-permission-mode-ladder.ts`：default / auto / bypassPermissions 的回退顺序），Codex 的沙箱（`src/main/codex/structured/launch/codex-structured-auto-sandbox.ts`：`workspaceWrite`，可写根与 `network_access` 默认 false）。
- Bot 的档位同步到它的 Home 对话（`src/main/bots/bot-home-permission-sync.ts`）。
- 截图那条：推断不弹（Claude Code 的只读判定放行 `sed -n 'N,Mp'`；Codex 在沙箱里直接跑）。

## Claude Code（Orca 用的引擎之一）

- `src/tools/BashTool/sedValidation.ts`：
  - 按行打印（`isLinePrintingCommand`）：必须带 `-n`/`--quiet`/`--silent`，选项只允许 `-n -E -r -z` 与长写法、`--posix`；脚本按 `;` 拆开后每条匹配 `/^(?:\d+|\d+,\d+)?p$/`；可带文件。
  - 替换（`isSubstitutionCommand`）：不带文件、不带 `-i`；单条表达式，以 `s/` 开头（只认 `/` 分隔）、恰好两个未转义分隔符，标记匹配 `/^[gpimIM]*[1-9]?[gpimIM]*$/`。
- `readOnlyValidation.ts` 不含 awk；xargs 只允许指定的目标命令。

## QoneAgent（c4788b2）

- 档位：请求批准（「修改、命令和联网操作先询问」）/ 帮我批准（「项目内写入和只读浏览自动批准」）/ 完全访问（`apps/desktop/src/i18n/zh-CN.ts:1155-1160`）。
- 本机 bash/powershell 在帮我批准下一律询问：`autoApprovesCapability` 只对写文件工具的工作区内写入返回 true（`apps/agent-runtime/src/permissions.ts:147-153`）。只读放行只用于远程服务器命令 `isReadOnlyServerCommand`（`servers/server-command-policy.ts:131`）。
- 另给模型 read / grep / find / ls 工具，默认放行（`permissions.ts:58-61`）。
- 审批卡只有批准 / 拒绝（`tool.approve`、`tool.reject`）；要不问只能切完全访问（本次会话 / 始终允许）。
- 截图那条：弹。
