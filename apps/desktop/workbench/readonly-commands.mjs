/**
 * 只读命令判定：「自动编辑」档下，确认只是查看（看文件、搜索、看 Git 状态）的命令不再逐条审批。
 * 判定偏保守，判断不了一律当作不是只读，照旧询问。纯函数，由 Main 在命令审批时调用。
 */

import { posix, win32 } from "node:path";

// 查看类程序与各自禁止的选项。short 为单字母短选项（可与其它短选项连写），其余按全名或「全名=」匹配。
const posixPrograms = {
	pwd: {},
	echo: {},
	printf: {},
	true: {},
	ls: {},
	cat: {},
	head: {},
	// 跟随文件会一直挂着到超时。
	tail: { short: "fF", long: ["--follow", "--retry"] },
	wc: {},
	nl: {},
	file: {},
	stat: {},
	du: {},
	// -o 把结果写进文件。
	tree: { short: "o" },
	// 这些表达式会执行程序、删除文件或写文件。
	find: { exact: ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"] },
	grep: {},
	egrep: {},
	fgrep: {},
	// --pre 用指定程序预处理每个文件。
	rg: { long: ["--pre"] },
	// -o 写文件，--compress-program 执行程序。
	sort: { short: "o", long: ["--output", "--compress-program"] },
	// 第二个操作数是输出文件。
	uniq: { operands: 1 },
	cut: {},
	tr: {},
	column: {},
	diff: {},
	cmp: {},
	basename: {},
	dirname: {},
	realpath: {},
	readlink: {},
	which: {},
	md5sum: {},
	sha1sum: {},
	sha256sum: {},
	whoami: {},
	id: {},
	uname: {},
	// -s 改系统时间。
	date: { short: "s", long: ["--set"] },
};

// git 的查看子命令。--output 写文件，-O 用分页程序打开结果。
const gitSubcommands = {
	status: {},
	diff: { long: ["--output"] },
	log: { long: ["--output"] },
	show: { long: ["--output"] },
	blame: {},
	"rev-parse": {},
	"ls-files": {},
	describe: {},
	shortlog: {},
	"cat-file": {},
	grep: { short: "O", long: ["--open-files-in-pager"] },
};
// branch、tag 带名字就是新建，只认列出用的选项；带 --list 时可跟筛选模式。
const listOptions = {
	branch: ["-a", "-r", "-v", "-vv", "-l", "--all", "--remotes", "--verbose", "--list", "--show-current", "--no-color"],
	tag: ["-l", "--list", "-n"],
};
const listPrefixes = ["--sort=", "--contains", "--no-contains", "--merged", "--no-merged", "--format=", "--points-at"];
const configReads = ["--get", "--get-all", "--get-regexp", "--list", "-l"];
const configWrites = [
	"--add",
	"--unset",
	"--unset-all",
	"--replace-all",
	"--edit",
	"-e",
	"--rename-section",
	"--remove-section",
];

// PowerShell 的查看类命令（含常用别名，不分大小写）与禁止的参数。参数名可以缩写，按前缀判断。
const powershellCommands = {
	"get-childitem": {},
	gci: {},
	ls: {},
	dir: {},
	// -Wait 会一直挂着到超时。
	"get-content": { params: ["-wait"] },
	gc: { params: ["-wait"] },
	cat: { params: ["-wait"] },
	type: { params: ["-wait"] },
	"get-item": {},
	gi: {},
	"get-location": {},
	gl: {},
	pwd: {},
	"set-location": { cd: true },
	cd: { cd: true },
	sl: { cd: true },
	chdir: { cd: true },
	"select-string": {},
	sls: {},
	"measure-object": {},
	measure: {},
	"select-object": {},
	select: {},
	"sort-object": {},
	sort: {},
	"test-path": {},
	"resolve-path": {},
	"get-filehash": {},
	"write-output": {},
	echo: {},
	write: {},
	"format-table": {},
	ft: {},
	"format-list": {},
	fl: {},
	"out-string": {},
	"get-date": {},
	git: {},
};

/**
 * 判断命令是否只读，可以在「自动编辑」下直接放行。
 * @param {string} command 命令全文
 * @param {object} scope 命令环境
 * @param {"posix" | "powershell"} scope.shell 命令语法：登录 shell 与 WSL bash 为 posix，Windows 本机工作区为 powershell
 * @param {string} scope.cwd 命令的起始目录（命令环境里的写法）
 * @param {string[]} scope.roots 工作区与附加目录在命令环境里的写法；命令里的路径都要落在其中
 * @returns {boolean} 是否只读
 */
export function readOnlyCommand(command, { shell, cwd, roots }) {
	if (typeof command !== "string" || !command.trim() || !roots?.length) return false;
	const paths = shell === "powershell" ? windowsPaths(roots) : posixPaths(roots);
	const segments = shell === "powershell" ? powershellSegments(command) : posixSegments(command);
	if (!segments?.length) return false;
	let current = cwd;
	for (const tokens of segments) {
		if (!tokens.length) return false;
		const name = shell === "powershell" ? tokens[0].toLowerCase() : tokens[0];
		const args = tokens.slice(1);
		// cd 只能进工作区内的目录，之后各段的相对路径按新目录解析。
		const cd = shell === "powershell" ? powershellCommands[name]?.cd : name === "cd";
		if (cd) {
			if (args.length !== 1 || args[0].startsWith("-")) return false;
			const target = paths.resolve(current, args[0]);
			if (!target || !paths.inside(target)) return false;
			current = target;
			continue;
		}
		if (!args.every((token) => pathsInside(token, current, paths, shell))) return false;
		if (name === "git") {
			if (!gitReadOnly(args)) return false;
		} else if (shell === "powershell") {
			const rule = powershellCommands[name];
			if (!rule) return false;
			const denied = rule.params ?? [];
			if (args.some((token) => token.startsWith("-") && denied.some((param) => param.startsWith(token.toLowerCase()))))
				return false;
		} else {
			const rule = posixPrograms[name];
			if (!rule || !optionsAllowed(args, rule)) return false;
		}
	}
	return true;
}

/** 选项是否都不在禁止集合里；「--」之后都是操作数。uniq 之类限制操作数个数。 */
function optionsAllowed(args, { short = "", long = [], exact = [], operands }) {
	let ended = false;
	let count = 0;
	for (const token of args) {
		if (!ended && token === "--") {
			ended = true;
			continue;
		}
		if (ended || !token.startsWith("-") || token === "-") {
			count++;
			continue;
		}
		if (exact.includes(token)) return false;
		if (long.some((name) => token === name || token.startsWith(`${name}=`))) return false;
		if (!token.startsWith("--") && [...short].some((letter) => token.slice(1).includes(letter))) return false;
	}
	return operands === undefined || count <= operands;
}

/** git 只认查看子命令；全局选项只允许 --no-pager（-c、-C、--git-dir 等都能改变 git 读哪份配置或执行什么）。 */
function gitReadOnly(args) {
	let index = 0;
	while (args[index] === "--no-pager") index++;
	const sub = args[index];
	const rest = args.slice(index + 1);
	if (!sub || sub.startsWith("-")) return false;
	if (gitSubcommands[sub]) return optionsAllowed(rest, gitSubcommands[sub]);
	if (sub === "branch" || sub === "tag") {
		const listing = rest.some((token) => token === "-l" || token === "--list");
		return rest.every((token) =>
			token.startsWith("-")
				? listOptions[sub].includes(token) ||
					listPrefixes.some((prefix) => token.startsWith(prefix)) ||
					(sub === "tag" && /^-n\d*$/.test(token))
				: listing,
		);
	}
	if (sub === "remote") return rest.every((token) => token === "-v" || token === "--verbose");
	if (sub === "stash") return rest.length === 1 && rest[0] === "list";
	if (sub === "reflog") return !rest.length || rest[0] === "show" || rest[0].startsWith("-");
	if (sub === "config")
		return (
			rest.some((token) => configReads.includes(token)) &&
			!rest.some((token) => configWrites.includes(token) || configWrites.some((name) => token.startsWith(`${name}=`)))
		);
	return false;
}

/**
 * 词里的路径是否都在工作区内：以根、~ 开头的词、选项值里的路径，以及含 .. 段的词都要核对。
 * 其余词（模式、修订号、数字）不当作路径。
 */
function pathsInside(token, cwd, paths, shell) {
	const candidates = [];
	if (token.startsWith("-")) {
		// 选项值：--file=/x、-Path:C:\x、-f/x。
		const value = /^-[^=:]*[=:](.*)$/.exec(token)?.[1];
		if (value !== undefined) candidates.push(value);
		else {
			const at = token.search(shell === "powershell" ? /[\\/~]/ : /[/~]/);
			if (at > 1) candidates.push(token.slice(at));
		}
	} else candidates.push(token);
	return candidates.every((value) => {
		if (!paths.looksLikePath(value)) return true;
		const target = paths.resolve(cwd, value);
		return Boolean(target) && paths.inside(target);
	});
}

/** posix 路径：/ 开头、~ 开头或含 .. 段的才当作路径；~ 一律视为工作区外。 */
function posixPaths(roots) {
	const bases = roots.map((root) => posix.normalize(root).replace(/\/+$/, "") || "/");
	return {
		looksLikePath: (value) => value.startsWith("/") || value.startsWith("~") || value.split("/").includes(".."),
		resolve: (cwd, value) => (value.startsWith("~") ? undefined : posix.resolve(cwd, value)),
		inside: (target) => bases.some((base) => target === base || target.startsWith(`${base}/`)),
	};
}

/** Windows 路径：盘符、\\ 或 / \ 开头、~ 开头、带 provider 前缀（HKLM: 等）或含 .. 段的当作路径，不分大小写。 */
function windowsPaths(roots) {
	const bases = roots.map((root) =>
		win32
			.normalize(root)
			.replace(/[\\/]+$/, "")
			.toLowerCase(),
	);
	return {
		looksLikePath: (value) =>
			/^[a-z]:/i.test(value) ||
			/^[\\/~]/.test(value) ||
			/^[a-z][\w-]+:/i.test(value) ||
			value.split(/[\\/]/).includes(".."),
		resolve: (cwd, value) =>
			value.startsWith("~") || /^[a-z][\w-]+:/i.test(value) ? undefined : win32.resolve(cwd, value),
		inside: (target) => {
			const lower = win32
				.normalize(target)
				.replace(/[\\/]+$/, "")
				.toLowerCase();
			return bases.some((base) => lower === base || lower.startsWith(`${base}\\`));
		},
	};
}

/**
 * 按 posix shell 语法切成各段的词。分隔只认 &&、||、;、| 与换行；重定向只认丢到 /dev/null 与 2>&1。
 * 出现命令替换、变量、子 shell、大括号、后台、输入重定向、注释，或以通配符、减号开头的通配词时返回空：
 * 前者会执行或展开出别的内容，后者可能展开成以「-」开头的文件名，被当成选项。
 * @returns {string[][] | undefined} 各段的词
 */
function posixSegments(command) {
	const segments = [];
	let tokens = [];
	let current = "";
	let started = false;
	let glob = false;
	const push = () => {
		if (started) {
			if (glob && (/^[*?[-]/.test(current) || dotGlob(current, /\//))) return false;
			tokens.push(current);
		}
		current = "";
		started = false;
		glob = false;
		return true;
	};
	const cut = () => {
		if (!push()) return false;
		segments.push(tokens);
		tokens = [];
		return true;
	};
	for (let index = 0; index < command.length; index++) {
		const character = command[index];
		const next = command[index + 1];
		if (character === "'") {
			const end = command.indexOf("'", index + 1);
			if (end === -1) return undefined;
			current += command.slice(index + 1, end);
			started = true;
			index = end;
		} else if (character === '"') {
			started = true;
			for (index++; index < command.length && command[index] !== '"'; index++) {
				const inner = command[index];
				if (inner === "$" || inner === "`") return undefined;
				if (inner === "\\" && index + 1 < command.length) current += command[++index];
				else current += inner;
			}
			if (index >= command.length) return undefined;
		} else if (character === "\\") {
			if (index + 1 >= command.length) return undefined;
			current += command[++index];
			started = true;
		} else if (/[ \t]/.test(character)) {
			if (!push()) return undefined;
		} else if (character === "\n" || character === "\r" || character === ";") {
			if (!cut()) return undefined;
		} else if (character === "|") {
			if (next === "&") return undefined;
			if (next === "|") index++;
			if (!cut()) return undefined;
		} else if (character === "&") {
			if (next === "&") {
				index++;
				if (!cut()) return undefined;
			} else if (next === ">") {
				// &>/dev/null
				const target = redirectTarget(command, index + 2);
				if (!target || target.value !== "/dev/null") return undefined;
				index = target.end - 1;
			} else return undefined;
		} else if (character === ">") {
			// 只认「>」「2>」「1>」接 /dev/null 或 &1、&2；>> 同理。
			if (started && !/^[12]$/.test(current)) return undefined;
			current = "";
			started = false;
			const target = redirectTarget(command, next === ">" ? index + 2 : index + 1);
			if (!target || !["/dev/null", "&1", "&2"].includes(target.value)) return undefined;
			index = target.end - 1;
		} else if ("$`(){}<".includes(character) || (character === "#" && !started)) {
			return undefined;
		} else {
			if ("*?[".includes(character)) glob = true;
			current += character;
			started = true;
		}
	}
	if (!cut()) return undefined;
	return segments.filter((segment) => segment.length);
}

/**
 * 以点开头又带通配符的一段（如 `.*`）会展开出 `..`，读到工作区外，判断不了。
 * @param {string} token 词
 * @param {RegExp} separator 路径分隔符
 * @returns {boolean} 是否有这样的段
 */
function dotGlob(token, separator) {
	return token.split(separator).some((segment) => segment.startsWith(".") && /[*?[]/.test(segment));
}

/** 重定向的目标：跳过空白后取 &1、&2 或一个不含引号与特殊字符的词。 */
function redirectTarget(command, from) {
	let index = from;
	while (command[index] === " " || command[index] === "\t") index++;
	const match = /^(?:&[12]|[^\s;|&<>()'"`$]+)/.exec(command.slice(index));
	return match ? { value: match[0], end: index + match[0].length } : undefined;
}

/**
 * 按 PowerShell 语法切成各段的词。分隔只认 ; | 与换行；重定向只认 2>&1。
 * 变量、子表达式、脚本块、类型字面量、数组、调用运算符、点源、转义符与注释都返回空。
 * @returns {string[][] | undefined} 各段的词
 */
function powershellSegments(command) {
	const segments = [];
	let tokens = [];
	let current = "";
	let started = false;
	let failed = false;
	const push = () => {
		if (started) {
			if (dotGlob(current, /[\\/]/)) failed = true;
			tokens.push(current);
		}
		current = "";
		started = false;
	};
	const cut = () => {
		push();
		if (failed) return false;
		// 点源：段首单独一个「.」。
		if (tokens[0] === ".") return false;
		segments.push(tokens);
		tokens = [];
		return true;
	};
	for (let index = 0; index < command.length; index++) {
		const character = command[index];
		if (character === "'") {
			// 单引号内按字面，两个单引号表示一个。
			started = true;
			for (index++; index < command.length; index++) {
				if (command[index] === "'" && command[index + 1] === "'") {
					current += "'";
					index++;
				} else if (command[index] === "'") break;
				else current += command[index];
			}
			if (index >= command.length) return undefined;
		} else if (character === '"') {
			started = true;
			for (index++; index < command.length && command[index] !== '"'; index++) {
				if ("$`".includes(command[index])) return undefined;
				current += command[index];
			}
			if (index >= command.length) return undefined;
		} else if (/[ \t]/.test(character)) {
			push();
		} else if (character === "\n" || character === "\r" || character === ";") {
			if (!cut()) return undefined;
		} else if (character === "|") {
			if (command[index + 1] === "|") return undefined;
			if (!cut()) return undefined;
		} else if (character === ">") {
			if (current !== "2" || command.slice(index + 1, index + 3) !== "&1") return undefined;
			current = "";
			started = false;
			index += 2;
		} else if ("$`(){}[]@&<#".includes(character)) {
			return undefined;
		} else {
			current += character;
			started = true;
		}
	}
	if (!cut()) return undefined;
	return segments.filter((segment) => segment.length);
}
