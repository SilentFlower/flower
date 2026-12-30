/**
 * 工具调用的权限裁决。只做审批关口，不是系统沙箱：命令或 MCP 工具获批后能做什么不受这里限制。
 * 全部为纯函数，由 Main 结合会话档位、会话允许与工作区规则调用。
 */

/** 会话权限档：只读、自动编辑、完全访问。 */
export const permissionModes = Object.freeze(["read", "auto", "full"]);

/**
 * 迁移已删除的「请求批准」档：旧资料里的 ask 读为 auto（2026-12-16 用户决定），其余原样返回，由调用方按自身规则校验。
 * @param {unknown} mode 读盘得到的档位
 * @returns {unknown} 迁移后的档位
 */
export function migrateWriteMode(mode) {
	return mode === "ask" ? "auto" : mode;
}

/**
 * 工具类别。读取不经档位限制，其余按档位默认值裁决；web 为读取网页，browser 为在右栏网页上点击与输入，两者都按网站记住；
 * computer 为读取与操作电脑上的其他软件，按程序名记住；app 为改应用自己的设置、插件与定时任务，每次都问，不能记住。
 */
export const toolCategories = Object.freeze(["read", "write", "command", "mcp", "web", "browser", "computer", "app"]);

// 「自动编辑」只放行工作区内写入；命令与 MCP 可能造成工作区外的副作用，仍然询问（只读命令除外，见 readonly-commands.mjs）。
// 读取网页不改本机，只读档也可以读；但网址本身能把数据带出去，除完全访问外每个网站都先询问。
// 网页操作与写入同档：打开网站已按 web 审批，自动编辑下在网页上点击、输入、运行脚本直接放行（脚本不再每次询问，2026-12-30 用户决定）。
// 操作电脑默认关闭，用户自己打开就是同意，不再逐个软件询问（2026-12-26 用户决定）；有外部后果的几类动作另外每次确认。
const defaults = {
	read: { write: "read", command: "read", mcp: "read", web: "ask", browser: "read", computer: "read", app: "ask" },
	auto: { write: "allow", command: "ask", mcp: "ask", web: "ask", browser: "allow", computer: "allow", app: "ask" },
	full: {
		write: "allow",
		command: "allow",
		mcp: "allow",
		web: "allow",
		browser: "allow",
		computer: "allow",
		app: "ask",
	},
};

const credentialFolders = /(?:^|\/)\.(?:ssh|aws|gnupg|azure|kube)(?:\/|$)/;
const homeCredentials = [".docker/config.json", ".git-credentials", ".npmrc"];
// 命令文本里的凭据目录：前面是开头、空白、引号、分隔或路径符，后面是路径符、空白或结尾。
const credentialText = /(?:^|[\s"'`=;|&(<>\\/])\.(?:ssh|aws|gnupg|azure|kube)(?=[\\/\s"'`;|&)<>]|$)/i;
const credentialFileText = /(?:\.git-credentials|\.docker[\\/]config\.json)(?=[\s"'`;|&)<>]|$)/i;
const homeNpmrcText = /(?:~|\$HOME|\$env:USERPROFILE|%USERPROFILE%)[\\/]\.npmrc(?=[\s"'`;|&)<>]|$)/i;

const normalized = (path) => path.replaceAll("\\", "/").toLowerCase();

/**
 * 判断路径是否在 Git 内部目录里（任一段为 .git，不分大小写）。改 Git 配置或钩子能让之后的 git 命令执行任意程序，
 * 所以写入这里与写到工作区外同样处理：只有记住这一个位置的允许能放行。
 * @param {string} path 绝对路径
 * @returns {boolean} 是否在 .git 里
 */
export function isGitInternal(path) {
	return typeof path === "string" && normalized(path).split("/").includes(".git");
}

/**
 * 判断路径是否指向凭据存放位置。任意位置的凭据目录都算；单文件类凭据只认用户主目录下的那份，项目内的 `.npmrc` 不受限。
 * @param {string} path 绝对路径
 * @param {string} [home] 用户主目录
 * @returns {boolean} 是否为受保护的凭据位置
 */
export function isCredentialPath(path, home) {
	if (typeof path !== "string" || !path) return false;
	const target = normalized(path);
	if (credentialFolders.test(target)) return true;
	if (typeof home !== "string" || !home) return false;
	const base = normalized(home).replace(/\/+$/, "");
	return homeCredentials.some((name) => target === `${base}/${name}`);
}

/**
 * 判断命令文本是否引用了凭据位置。只做保守的文本匹配，无法识别经变量拼接的路径。
 * @param {string} command 命令全文
 * @returns {boolean} 是否引用凭据位置
 */
export function mentionsCredentials(command) {
	return (
		typeof command === "string" &&
		(credentialText.test(command) || credentialFileText.test(command) || homeNpmrcText.test(command))
	);
}

/**
 * 按空白切分命令，引号内的空白不切分，引号本身去掉。
 * @param {string} command 命令全文
 * @returns {string[]} 词列表
 */
export function commandTokens(command) {
	const tokens = [];
	let current = "";
	let quote = "";
	let started = false;
	for (const character of command) {
		if (quote) {
			if (character === quote) quote = "";
			else current += character;
		} else if (character === '"' || character === "'") {
			quote = character;
			started = true;
		} else if (/\s/.test(character)) {
			if (started) tokens.push(current);
			current = "";
			started = false;
		} else {
			current += character;
			started = true;
		}
	}
	if (started) tokens.push(current);
	return tokens;
}

/**
 * 判断命令是否由多段组成或带有替换、重定向。这类命令不匹配允许规则，避免 `npm test; rm -rf …` 借规则放行。
 * 单引号内按字面处理；双引号内仍可能发生命令替换，`$(` 与反引号照样计入。
 * @param {string} command 命令全文
 * @returns {boolean} 是否为复合命令
 */
export function isCompoundCommand(command) {
	let quote = "";
	for (let index = 0; index < command.length; index += 1) {
		const character = command[index];
		if (quote === "'") {
			if (character === "'") quote = "";
			continue;
		}
		if (character === "`" || (character === "$" && command[index + 1] === "(")) return true;
		if (quote === '"') {
			if (character === '"') quote = "";
			continue;
		}
		if (character === "'" || character === '"') quote = character;
		else if (/[;|&<>\r\n]/.test(character)) return true;
	}
	return false;
}

/**
 * 「始终允许」默认记录的命令前缀：前两个词，只有一个词时取一个。
 * @param {string} command 命令全文
 * @param {number} [length] 前缀词数
 * @returns {string[]} 前缀
 */
export function commandPrefix(command, length = 2) {
	return commandTokens(command).slice(0, Math.max(1, length));
}

const startsWith = (tokens, prefix) =>
	Array.isArray(prefix) && prefix.length > 0 && prefix.every((token, index) => tokens[index] === token);

// 拒绝规则对复合命令的每一段都生效；分段只用于匹配，粗略切分即可。
const commandSegments = (command) =>
	command
		.split(/&&|\|\||[;|&\r\n]/)
		.map(commandTokens)
		.filter((tokens) => tokens.length);

/**
 * 判断一条规则是否适用于本次请求。
 * @param {object} rule 规则或会话允许项
 * @param {object} request 审批请求
 * @returns {boolean} 是否命中
 */
export function matchesRule(rule, request) {
	if (!rule || rule.category !== request.category || !rule.match) return false;
	// 固定位置：请求的每个路径都与规则相同。分隔符统一、忽略大小写，与 Windows 和 macOS 默认文件系统一致。
	if (typeof rule.match.path === "string") {
		const paths = Array.isArray(request.paths) ? request.paths : [];
		return paths.length > 0 && paths.every((path) => normalized(path) === normalized(rule.match.path));
	}
	if (request.category === "web" || request.category === "browser")
		return typeof rule.match.host === "string" && rule.match.host === request.host;
	if (request.category === "computer") return typeof rule.match.app === "string" && rule.match.app === request.app;
	if (request.category === "mcp") return rule.match.server === request.server && rule.match.tool === request.mcpTool;
	if (request.category === "write") return rule.match.scope === "workspace";
	if (request.category !== "command" || typeof request.command !== "string") return false;
	// 完整命令一字不差才命中，复合命令也可以按全文记住。
	if (typeof rule.match.command === "string") return rule.decision === "allow" && request.command === rule.match.command;
	if (rule.decision === "deny")
		return commandSegments(request.command).some((tokens) => startsWith(tokens, rule.match.prefix));
	return !isCompoundCommand(request.command) && startsWith(commandTokens(request.command), rule.match.prefix);
}

/**
 * 裁决一次工具调用。顺序：凭据位置、拒绝规则、只读档、工作区外与 .git 内的写入（固定位置的允许可放行）、允许规则、
 * 自动编辑下的只读命令、档位默认值。
 * @param {object} input 裁决输入
 * @param {string} input.mode 会话权限档
 * @param {object} input.request 审批请求，含 category，以及 paths、command、server、mcpTool 等；命令请求的 readOnly 由调用方按只读判定给出
 * @param {object[]} [input.rules] 当前工作区规则
 * @param {object[]} [input.sessionAllows] 本会话允许项
 * @param {(path: string) => boolean} input.inside 路径是否位于工作区内（含工作区根）
 * @param {string} [input.home] 用户主目录
 * @returns {{ decision: "allow" | "ask" | "deny" | "read", reason: string }} 裁决与原因
 */
export function evaluatePermission({ mode, request, rules = [], sessionAllows = [], inside, home }) {
	const level = permissionModes.includes(mode) ? mode : "read";
	const category = toolCategories.includes(request?.category) ? request.category : undefined;
	if (!category) return { decision: "deny", reason: "unknown-category" };
	const paths = Array.isArray(request.paths) ? request.paths : [];
	if (paths.some((path) => isCredentialPath(path, home)) || mentionsCredentials(request.command))
		return { decision: "deny", reason: "credential" };
	if (rules.some((rule) => rule.decision === "deny" && matchesRule(rule, request)))
		return { decision: "deny", reason: "rule" };
	// 只读说的是不动文件和外部系统：读网页、改应用自己的设置仍可以，都要用户点头。
	if (!["read", "web", "app"].includes(category) && level === "read") return { decision: "read", reason: "read-only" };
	const allowed = (rule) => rule.decision === "allow" && matchesRule(rule, request);
	// 允许规则只放宽询问，不能越过工作区边界，所以工作区外先于允许规则判断；只有逐个记住的固定位置能放行。
	// 写进 .git 同样只认固定位置：「允许写入工作区」不能放过 Git 配置与钩子。
	if (level !== "full" && paths.some((path) => !inside(path) || (category === "write" && isGitInternal(path)))) {
		const fixed = (rule) => typeof rule.match?.path === "string" && allowed(rule);
		if (sessionAllows.some(fixed)) return { decision: "allow", reason: "session" };
		if (rules.some(fixed)) return { decision: "allow", reason: "rule" };
		return { decision: "ask", reason: "outside" };
	}
	if (category === "read") return { decision: "allow", reason: "read" };
	if (sessionAllows.some(allowed)) return { decision: "allow", reason: "session" };
	if (rules.some(allowed)) return { decision: "allow", reason: "rule" };
	if (level === "auto" && category === "command" && request.readOnly === true)
		return { decision: "allow", reason: "read-only-command" };
	return { decision: defaults[level][category], reason: "mode" };
}
