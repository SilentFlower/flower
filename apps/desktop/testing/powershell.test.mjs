import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	findPowerShell,
	powershellEnv,
	powershellGuide,
	powershellHint,
	powershellScript,
} from "../workbench/powershell.mjs";
import { createShellRunner, shellLaunch, shellName } from "../workbench/shell-runner.mjs";
import { decodeMixed } from "../workbench/text-codec.mjs";

const posix = process.platform !== "win32";

test("找 PowerShell 7：先默认安装位置再按 PATH，逐个实际启动；7.3 之前的、启动不了的跳过，相对路径不找", async () => {
	const env = {
		ProgramFiles: "C:\\Program Files",
		Path: 'bin;.;"D:\\Tools\\ps";C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps;D:\\Tools\\ps',
	};
	const search = async (versions) => {
		const tried = [];
		const found = await findPowerShell({ env, probe: async (file) => versions[tried.push(file) && file] });
		return { tried, found };
	};
	const installed = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
	const store = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe";
	assert.deepEqual(await search({ [installed]: "7.7.1", [store]: "7.6.0" }), {
		tried: [installed],
		found: { file: installed, version: "7.7.1" },
	});
	assert.deepEqual(await search({ [installed]: "7.2.9", [store]: "7.6.0-rc.1" }), {
		tried: [installed, "D:\\Tools\\ps\\pwsh.exe", store],
		found: { file: store, version: "7.6.0-rc.1" },
	});
	assert.equal((await search({ [installed]: "6.2.7", [store]: "不是版本号" })).found, undefined);
	assert.equal(await findPowerShell({ env: {}, probe: () => assert.fail("没有候选") }), undefined);
});

test("启动方式：有 PowerShell 7 就用它，没有用 5.1；只有 5.1 的命令按需带兼容层，太长时原样运行", () => {
	const at = { platform: "win32", env: { SystemRoot: "C:\\Windows" } };
	const seven = { file: "C:\\pwsh.exe", version: "7.7.1" };
	const modern = shellLaunch("C:\\proj", 'git commit -m "a" && ls', { ...at, powershell: seven });
	assert.equal(modern.file, "C:\\pwsh.exe");
	assert.match(modern.args.at(-1), /\ngit commit -m "a" && ls\n\$Host\.SetShouldExit\(/);
	assert.doesNotMatch(modern.args.at(-1), /__flower|PSDefaultParameterValues/);
	const legacy = shellLaunch("C:\\proj", "git commit -m 'it''s \"a\"'", at);
	assert.match(legacy.file, /WindowsPowerShell\\v1\.0\\powershell\.exe$/);
	assert.match(legacy.args.at(-1), /\n\$__flowerText = 'git commit -m ''it''''s "a"'''\n/);
	assert.match(legacy.args.at(-1), /else \{ Invoke-Expression \$__flowerText \}$/);
	// 说明用的注释不占命令行。
	assert.doesNotMatch(legacy.args.at(-1), /^#/m);
	assert.doesNotMatch(powershellScript("Get-ChildItem -Force", true), /__flower/);
	const long = `node a.mjs '${'"'.repeat(12_000)}'`;
	assert.ok(powershellScript(long, true).includes(`\n${long}\n`));
	// 兼容层带上后也放得进 Windows 的命令行（32767 个字符）。
	const script = powershellScript(`node a.mjs "${"字".repeat(20_000)}"`, true);
	assert.ok(script.length + script.match(/"/g).length < 31_000);
	assert.equal(shellLaunch("\\\\wsl.localhost\\Ubuntu\\home", "ls", { ...at, powershell: seven }).env, undefined);
});

test("环境变量：放开脚本只限这次的进程；Python 按 UTF-8 输出，用户自己设过的不动", () => {
	assert.deepEqual(powershellEnv({}), { PSExecutionPolicyPreference: "Bypass", PYTHONIOENCODING: "utf-8" });
	assert.deepEqual(powershellEnv({ PythonUtf8: "1" }), { PSExecutionPolicyPreference: "Bypass" });
	assert.deepEqual(powershellEnv({ PYTHONIOENCODING: "gbk" }), { PSExecutionPolicyPreference: "Bypass" });
});

test("系统提示写明版本与容易写错的地方；WSL 与其他平台不带 PowerShell 的说明", () => {
	assert.match(
		shellName("C:\\proj", { platform: "win32", powershell: "7.7.1" }),
		/^PowerShell 7\.7\.1（Windows）。按 PowerShell 写/,
	);
	const legacy = shellName("C:\\proj", { platform: "win32" });
	assert.match(legacy, /^Windows PowerShell 5\.1。[\s\S]*&& 和 \|\| 只在简单语句里能用/);
	assert.doesNotMatch(powershellGuide("7.7.1"), /&&/);
	assert.equal(
		shellName("\\\\wsl$\\Ubuntu\\home", { platform: "win32", powershell: "7.7.1" }),
		"WSL（Ubuntu）中的 bash",
	);
	assert.doesNotMatch(shellName("/w", { platform: "darwin" }), /PowerShell/);
});

test("写错时的提示：中英文报错都认，认不出来的不乱说", () => {
	const missing = (name) => `${name} : The term '${name}' is not recognized as the name of a cmdlet`;
	assert.match(powershellHint("grep a b.txt", missing("grep")), /Select-String/);
	assert.match(
		powershellHint("cat a | head -1", "head : 无法将“head”项识别为 cmdlet、函数、脚本文件或可运行程序的名称。"),
		/-First/,
	);
	assert.match(powershellHint("A=1 node x", missing("A=1")), /\$env:/);
	assert.match(powershellHint("rm -rf a", "Remove-Item : 找不到与参数名称“rf”匹配的参数。"), /-Recurse/);
	assert.match(powershellHint("node a 2>/dev/null", "Could not find a part of the path 'D:\\dev\\null'."), /2>\$null/);
	assert.match(
		powershellHint("$x = a && b", "The token '&&' is not a valid statement separator in this version."),
		/if \(\$\?\)/,
	);
	assert.match(powershellHint("$x = a && b", "标记“&&”不是此版本中的有效语句分隔符。"), /if \(\$\?\)/);
	assert.match(powershellHint("npm i", "npm.ps1，因为在此系统上禁止运行脚本。"), /npm\.cmd/);
	assert.match(powershellHint("find . -name a", "FIND: 参数格式不正确"), /find_files/);
	assert.equal(powershellHint("mytool", missing("mytool")), undefined);
	assert.equal(powershellHint("Get-Content log.txt", missing("grep")), undefined, "日志里的旧报错与这条命令无关");
	assert.equal(powershellHint("rm -rf a", ""), undefined);
});

test("输出混有 GBK 时逐行识别；截断在字符中间的 UTF-8 与二进制不当成 GBK", () => {
	const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
	const utf8 = Buffer.from("中文");
	const line = Buffer.from("\n");
	assert.equal(decodeMixed(Buffer.concat([gbk, line, utf8, line, gbk])), "你好\n中文\n你好");
	assert.equal(decodeMixed(Buffer.concat([utf8.subarray(1), line, utf8.subarray(0, 5)])), "\ufffd\ufffd文\n中\ufffd");
	assert.equal(decodeMixed(Buffer.from([0x61, 0xff, 0xff, 0x0a, 0x62])), "a\ufffd\ufffd\nb");
	assert.equal(decodeMixed(Buffer.alloc(0)), "");
});

/** 用真实的执行器在 5.1 上跑一条。 */
async function legacyRunner(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-powershell-"));
	const shells = createShellRunner({ directory: join(root, "profile") });
	t.after(async () => {
		shells.closeAll();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const put = (name, text) => writeFile(join(root, name), text);
	await Promise.all([
		put("args.mjs", "console.log(JSON.stringify(process.argv.slice(2)))"),
		put("fail.mjs", "console.log('fail-ran'); process.exit(3)"),
		put("warn.mjs", "console.error('warn-text'); console.log('ran-ok')"),
		put("gbk.mjs", "process.stdout.write(Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a])); console.log('中文')"),
		put("hello.ps1", "'script-ok'"),
	]);
	return async (command) => {
		const { text } = await shells.run({
			session: "s",
			workspace: { id: "w" },
			root,
			command,
			timeout: 60,
			background: false,
		});
		const [, code, output] = /^退出码 (-?\d+) [^\n]*\n([\s\S]*)$/.exec(text);
		return { code: Number(code), output: output.trim() };
	};
}
const given = (...values) => ({ code: 0, output: JSON.stringify(values) });

test("5.1 兼容层：传给程序的双引号、&& 与 ||、2>&1 都和 PowerShell 7 一样", {
	skip: posix,
	timeout: 120_000,
}, async (t) => {
	const run = await legacyRunner(t);
	const exact = [
		[`node args.mjs 'say "hi" now'`, given('say "hi" now')],
		[`node args.mjs '{"a": 1}' plain`, given('{"a": 1}', "plain")],
		[`node args.mjs '{\\"a\\": 1}'`, given('{"a": 1}')],
		[`$m = 'x "y"'; node args.mjs $m -m $m --flag`, given('x "y"', "-m", 'x "y"', "--flag")],
		[`node args.mjs "a 'b' $(1+1) ""q"""`, given("a 'b' 2 \"q\"")],
		[`node args.mjs @'\nfix: "1 row"\n\n第二段\n'@`, given('fix: "1 row"\n\n第二段')],
		[`$list = 'a "1"','b c'; node args.mjs $list`, given('a "1"', "b c")],
		["node args.mjs (Get-Item args.mjs).Name $null ''", given("args.mjs")],
		[`cmd /c 'echo "hi"'`, { code: 0, output: '"hi"' }],
		["node args.mjs a && node args.mjs b", { code: 0, output: '["a"]\n["b"]' }],
		["node fail.mjs && node args.mjs b", { code: 3, output: "fail-ran" }],
		["node fail.mjs && echo no || echo yes", { code: 0, output: "fail-ran\nyes" }],
		["node args.mjs a &&\n  node args.mjs b\nnode args.mjs c", { code: 0, output: '["a"]\n["b"]\n["c"]' }],
		["if ($true) { node fail.mjs && echo no }; echo end", { code: 0, output: "fail-ran\nend" }],
		["echo ok && node fail.mjs; echo tail", { code: 0, output: "ok\nfail-ran\ntail" }],
		["1..2 | ForEach-Object { node args.mjs $_ && echo ok }", { code: 0, output: '["1"]\nok\n["2"]\nok' }],
		["echo 'a && b' # x && y", { code: 0, output: "a && b" }],
		["$x = 1; exit 7", { code: 7, output: "（没有输出）" }],
		["node gbk.mjs", { code: 0, output: "你好\n中文" }],
		["$x = 1; node gbk.mjs", { code: 0, output: "你好\n中文" }],
		[".\\hello.ps1", { code: 0, output: "script-ok" }],
		["Get-Content env:OS; $x = 1", { code: 0, output: "Windows_NT" }],
	];
	const loose = [
		["node warn.mjs 2>&1", 0, /ran-ok/, /CategoryInfo/],
		["$ErrorActionPreference = 'Stop'; node warn.mjs 2>&1; echo after", 0, /after/, /CategoryInfo/],
		["node warn.mjs 2>&1 | Select-Object -Last 5", 0, /ran-ok/],
		['$o = node warn.mjs 2>&1; "got $($o.Count)"', 0, /got 2/],
		["node warn.mjs > all.txt 2>&1; Get-Content all.txt", 0, /warn-text/],
		["$x = node args.mjs 1 && echo 2", 1, /&&[\s\S]*提示：这条语句里的 &&/, /__flower/],
		['node args.mjs "unclosed', 1, /unclosed/, /__flower/],
		["$a = 1; Get-Content nope.txt", 1, /nope\.txt/],
		["$a = [int]'x'; echo after", 0, /^after$/m],
		["grep -n a args.mjs", 1, /提示：PowerShell 里没有 grep/],
	];
	const left = [
		...exact.map(
			([command, expected]) =>
				async () =>
					assert.deepEqual(await run(command), expected, command),
		),
		...loose.map(([command, code, wanted, unwanted]) => async () => {
			const result = await run(command);
			assert.equal(result.code, code, `${command}\n${result.output}`);
			assert.match(result.output, wanted, command);
			if (unwanted) assert.doesNotMatch(result.output, unwanted, command);
		}),
	];
	await Promise.all(
		Array.from({ length: 6 }, async () => {
			for (let next = left.shift(); next; next = left.shift()) await next();
		}),
	);
});

test("系统代码页是 GBK 的电脑：读改写 UTF-8 文件不会写坏", { skip: posix, timeout: 60_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-powershell-"));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	await writeFile(join(root, "说明.txt"), "第一行\n第二行\n");
	// 把 .NET 的缺省编码换成 936，等同于中文 Windows 的默认设置。
	const gbk =
		"[Text.Encoding].GetField('defaultEncoding', 'NonPublic,Static').SetValue($null, [Text.Encoding]::GetEncoding(936))";
	const command = `${gbk}; (Get-Content 说明.txt -Raw) -replace '第二', '第2' | Set-Content 说明.txt; Get-Content 说明.txt`;
	const { file, args, env } = shellLaunch(root, command);
	const output = await new Promise((resolve, reject) =>
		execFile(file, args, { cwd: root, env: { ...process.env, ...env }, windowsHide: true }, (error, stdout) =>
			error ? reject(error) : resolve(stdout),
		),
	);
	assert.match(output, /第一行\r?\n第2行/);
});
