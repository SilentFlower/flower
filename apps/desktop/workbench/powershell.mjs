import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { win32 } from "node:path";

const probeTimeout = 8000;
// 命令行最长 32767 个字符，兼容层放不下时原样运行。
const scriptLimit = 30_000;
// 只有命令里出现这些写法才可能需要改写：双引号、变量、&&、||、2>&1。
const legacySyntax = /["$]|&&|\|\||2>&1/;
let legacyLayer;

/**
 * 5.1 兼容层的脚本，去掉整行注释与缩进后常驻内存。
 * @returns {string} 脚本
 */
function compatibility() {
	legacyLayer ??= readFileSync(new URL("./powershell-5.1.ps1", import.meta.url), "utf8")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"))
		.join("\n");
	return legacyLayer;
}

/** 单引号字符串，里面的内容不展开。@param {string} text 内容 @returns {string} PowerShell 字面量 */
const literal = (text) => `'${text.replaceAll("'", "''")}'`;

/**
 * 按最后一条语句给退出码：成功为 0，程序失败取它的退出码，其余失败为 1。
 * 不能用 exit：Select-Object 等按表格显示的对象要到脚本结束才输出，当场退出会让整段输出丢掉。
 * @param {string} succeeded 判断是否成功的表达式
 * @param {boolean} legacy 是否 5.1：程序往错误输出写了字、退出码却是 0 时，5.1 会把它记成失败，这里按成功算
 * @returns {string} 收尾语句
 */
function closing(succeeded, legacy) {
	const noise = legacy
		? " elseif ($Error.Count -and $Error[0].FullyQualifiedErrorId -like 'NativeCommandError*') { 0 }"
		: "";
	return `$Host.SetShouldExit($(if (${succeeded}) { 0 } elseif ($global:LASTEXITCODE) { $global:LASTEXITCODE }${noise} else { 1 }))`;
}

/**
 * PowerShell 的执行脚本：输入输出统一为 UTF-8，加宽到 300 列免得长路径被截断。
 * 5.1 另把读写文件的默认编码改成 UTF-8（原来按系统代码页，中文 Windows 上会写坏 UTF-8 文件），并按需带上兼容层。
 * @param {string} command 模型给出的命令
 * @param {boolean} legacy 是否 Windows PowerShell 5.1
 * @returns {string} 脚本
 */
export function powershellScript(command, legacy) {
	const opening = [
		"$ProgressPreference = 'SilentlyContinue'",
		// 受限语言模式（AppLocker、WDAC）下设不了这两项，不能让每条命令都先报一次错。
		"try { [Console]::OutputEncoding = [Console]::InputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
		"try { $Host.UI.RawUI.BufferSize = [System.Management.Automation.Host.Size]::new(300, 3000) } catch {}",
		...(legacy
			? [
					"'Get-Content', 'Out-File', 'Import-Csv', 'Export-Csv', 'Select-String' | ForEach-Object { $PSDefaultParameterValues[$_ + ':Encoding'] = 'utf8' }",
					// 这两个按 utf8 写会带 BOM：系统代码页本来就是 UTF-8 时不用改，其余宁可多个 BOM 也不能写成 GBK。
					"try { if ([System.Text.Encoding]::Default.CodePage -ne 65001) { 'Set-Content', 'Add-Content' | ForEach-Object { $PSDefaultParameterValues[$_ + ':Encoding'] = 'utf8' } } } catch {}",
					"'Invoke-WebRequest', 'Invoke-RestMethod' | ForEach-Object { $PSDefaultParameterValues[$_ + ':UseBasicParsing'] = $true }",
					// 7 里没有这两个别名：curl、wget 应该是真正的程序。
					"Remove-Item alias:curl, alias:wget -ErrorAction Ignore",
				]
			: ["$PSStyle.OutputRendering = 'PlainText'"]),
	];
	const plain = [...opening, "$Error.Clear()", "$global:LASTEXITCODE = 0", command, closing("$?", legacy)].join("\n");
	if (!legacy || !legacySyntax.test(command)) return plain;
	const adapted = [
		...opening,
		compatibility(),
		`$__flowerText = ${literal(command)}`,
		"$__flowerChained = $false",
		"$__flowerErrors = $null",
		"try { $__flowerText = __flowerNative (__flowerChain $__flowerText) } catch { $__flowerChained = $false }",
		// 语法有错时只报模型写的命令错在哪，不带出这里的收尾语句；受限语言模式下查不了，直接运行。
		"try { [void][System.Management.Automation.Language.Parser]::ParseInput($__flowerText, [ref]$null, [ref]$__flowerErrors) } catch {}",
		`$__flowerText += "\`n" + $(if ($__flowerChained) { ${literal(closing("$__flowerOk", true))} } else { ${literal(closing("$?", true))} })`,
		"$Error.Clear()",
		"$global:LASTEXITCODE = 0",
		"if ($__flowerErrors) { [Console]::Error.WriteLine([System.Management.Automation.ParseException]::new($__flowerErrors).Message); $Host.SetShouldExit(1) } else { Invoke-Expression $__flowerText }",
	].join("\n");
	// Node 会把脚本里的双引号写成 \"，一个算两个。
	return adapted.length + (adapted.match(/"/g)?.length ?? 0) > scriptLimit ? plain : adapted;
}

/**
 * 运行 PowerShell 要另加的环境变量。
 * 执行策略只对这次启动的进程生效：默认的 Restricted 会拦下 npm.ps1 这类脚本；组策略统一设置的仍然优先。
 * Python 接管道时按系统代码页输出，中文会乱码，用户自己设过的不动。
 * @param {object} env 已有的环境变量
 * @returns {object} 要加的变量
 */
export function powershellEnv(env) {
	const own = (name) => Object.keys(env).some((key) => key.toUpperCase() === name);
	return {
		PSExecutionPolicyPreference: "Bypass",
		...(!own("PYTHONIOENCODING") && !own("PYTHONUTF8") && { PYTHONIOENCODING: "utf-8" }),
	};
}

/**
 * 找这台电脑上能用的 PowerShell 7：默认安装位置，再按 PATH（含微软商店装的）。每个候选都实际启动一次：
 * 商店的 pwsh.exe 只是一个别名，文件在也不一定启动得了。
 * 7.3 之前传双引号的毛病和 5.1 一样，不用。
 * @param {object} [options] 环境，测试可替换
 * @param {object} [options.env] 环境变量
 * @param {(file: string) => Promise<string | undefined>} [options.probe] 返回候选的版本号，不存在或启动不了时为空
 * @returns {Promise<{file: string, version: string} | undefined>} 程序与版本，没有时为空，用系统自带的 5.1
 */
export async function findPowerShell({ env = process.env, probe = (file) => versionOf(file, env) } = {}) {
	const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
	const folders = [
		...[env.ProgramW6432, env.ProgramFiles].filter(Boolean).map((root) => win32.join(root, "PowerShell", "7")),
		// 相对路径会随当前目录变，不能拿来找要执行的程序。
		...path
			.split(";")
			.map((entry) => entry.trim().replace(/^"|"$/g, ""))
			.filter((entry) => /^[a-z]:[\\/]/i.test(entry)),
	];
	for (const file of new Set(folders.map((folder) => win32.join(folder, "pwsh.exe")))) {
		const version = await probe(file);
		const [, major, minor] = /^(\d+)\.(\d+)\./.exec(version ?? "") ?? [];
		if (Number(major) > 7 || (Number(major) === 7 && Number(minor) >= 3)) return { file, version };
	}
	return undefined;
}

/** 启动一次并读出版本号。@param {string} file 程序 @param {object} env 环境变量 @returns {Promise<string | undefined>} 不存在、启动不了或太慢时为空 */
async function versionOf(file, env) {
	// 商店的别名是重解析点，stat 会因目标的权限失败，lstat 看得到。
	const found = await lstat(file).catch(() => undefined);
	if (!found || found.isDirectory()) return undefined;
	return new Promise((resolve) => {
		const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"];
		const child = spawn(file, args, {
			env,
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
			timeout: probeTimeout,
		});
		let text = "";
		child.stdout.on("data", (chunk) => {
			text += chunk;
		});
		child.on("error", () => resolve(undefined));
		child.on("close", (code) => resolve(code === 0 ? text.trim() : undefined));
	});
}

/**
 * 写进系统提示的命令环境：名称，以及模型最容易按 Bash 习惯写错的几处。
 * @param {string} [version] PowerShell 7 的版本，为空时是系统自带的 5.1
 * @returns {string} 说明，结尾不带句号
 */
export function powershellGuide(version) {
	return [
		version ? `PowerShell ${version}（Windows）` : "Windows PowerShell 5.1",
		"按 PowerShell 写，不要用 Bash 写法：没有 grep、sed、head、tail、touch、which，ls、rm、cp 不认 -la、-rf；设环境变量用 $env:名字 = '值'，丢弃报错用 2>$null，多行文字用 @'…'@（结尾的 '@ 顶格），路径带方括号时用 -LiteralPath",
		...(version ? [] : ["&& 和 || 只在简单语句里能用，其余写成 if ($?) { … }；没有三元运算符和 ??"]),
		"看、找、改文件用 read_text_file、search_files、find_files、edit_file、write_file，不要用命令读改写",
	].join("。");
}

// PowerShell 里没有的常用命令，与对应写法。
const replacements = {
	grep: "用 Select-String 或 search_files 工具",
	egrep: "用 Select-String 或 search_files 工具",
	sed: "用 -replace 运算符或 edit_file 工具",
	awk: "用 ForEach-Object 与 -split",
	head: "用 Select-Object -First 行数",
	tail: "用 Select-Object -Last 行数",
	wc: "用 Measure-Object -Line",
	xargs: "用 ForEach-Object",
	touch: "用 New-Item -ItemType File",
	which: "用 Get-Command",
	export: "设环境变量用 $env:名字 = '值'",
	unzip: "用 Expand-Archive",
	zip: "用 Compress-Archive",
	chmod: "Windows 上不需要这一步",
};

/**
 * 命令按 Bash 习惯写错时，告诉模型在 PowerShell 里该怎么写，免得它原样重试。只看报错认得出来的几种。
 * @param {string} command 命令
 * @param {string} output 输出；5.1 的报错随系统语言，中英文都要认
 * @returns {string | undefined} 一句提示
 */
export function powershellHint(command, output) {
	const missing = /The term '([^'\r\n]{1,60})' is not|无法将[“"]([^”"\r\n]{1,60})[”"]项识别/.exec(output);
	const name = missing?.[1] ?? missing?.[2];
	if (name && command.includes(name)) {
		if (Object.hasOwn(replacements, name)) return `PowerShell 里没有 ${name}：${replacements[name]}。`;
		if (/^\w+=/.test(name)) return "PowerShell 不能把变量写在命令前面：先 $env:名字 = '值'，再运行命令。";
	}
	if (/(?:^|[;|&\n])\s*find\s/.test(command) && /^FIND: /m.test(output))
		return "Windows 的 find 是另一个程序：找文件用 find_files 工具或 Get-ChildItem -Recurse -Filter。";
	if (/<<-?\s*['"]?\w/.test(command) && /ParserError|RedirectionNotSupported|MissingFileSpecification/.test(output))
		return "PowerShell 没有 <<EOF：多行文字用 @'…'@，写文件用 write_file 工具。";
	if (/\/dev\/null/.test(command) && /[\\/]dev[\\/]null/.test(output))
		return "PowerShell 里没有 /dev/null：用 2>$null。";
	if (/\s-(?:rf|fr|la|al|lah|ltr)\b/.test(command) && /NamedParameterNotFound|parameter name '|参数名称/.test(output))
		return "ls、rm、cp 在这里是 Get-ChildItem、Remove-Item、Copy-Item 的别名：用 -Recurse、-Force。";
	if (/&&|\|\|/.test(command) && /[“']?(?:&&|\|\|)[”']?[^\r\n]*(?:statement separator|语句分隔符)/.test(output))
		return "这条语句里的 && 或 || 在 PowerShell 5.1 里用不了：拆成几句，用 if ($?) { … } 判断上一句是否成功。";
	if (/running scripts is disabled|禁止运行脚本/.test(output))
		return "这台电脑由管理员禁止运行 .ps1：改用同名的 .cmd（如 npm.cmd、npx.cmd）。";
	return undefined;
}
