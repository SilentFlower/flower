import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { changelogText, readNotes } from "../workbench/changelog.mjs";
import { pluginApiVersion } from "../workbench/plugin-manifest.mjs";
import { buildComputerHelper } from "./build-computer-helper.mjs";
import { buildWslHelper } from "./build-wsl-helper.mjs";
import { monacoResources, pruneMonaco } from "./monaco-runtime.mjs";
import { buildMarker, packChannel, platform, product, versionPattern } from "./windows-release-contract.mjs";
import { writeRuntime } from "./windows-runtime.mjs";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { version: { type: "string" }, "qa-source": { type: "string" } },
});
const [zipArg, sumsArg, outputArg] = positionals;
assert(
	positionals.length === 3,
	"用法：package:windows -- <Electron zip> <SHASUMS256.txt> <新交付目录> [--version 1.2.3] [--qa-source 回环清单]",
);
const zip = resolve(zipArg);
const output = resolve(outputArg);
const workspace = fileURLToPath(new URL("../", import.meta.url));
const repo = resolve(workspace, "../..");
const runtime = "packages/agent-runtime";
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const application = await readJson(join(workspace, "package.json"));
const { electronVersion } = application.config;
const distro = `electron-v${electronVersion}-win32-x64.zip`;
const version = values.version ?? application.version;
assert(versionPattern.test(version), "版本要写成包里的样子：0.2.0 或 0.2.0-2（第 2 个测试版）");
const channel = packChannel(values["qa-source"]);
const checkedSum = (await readFile(resolve(sumsArg), "utf8"))
	.split(/\r?\n/)
	.find((line) => line.trim().split(/\s+/)[1]?.replace(/^\*/, "") === distro)
	?.split(/\s+/)[0];
assert(checkedSum, "缺少官方 Windows x64 SHA-256");
const hash = createHash("sha256");
for await (const chunk of createReadStream(zip)) hash.update(chunk);
assert.equal(hash.digest("hex"), checkedSum, "Electron zip SHA-256 与官方记录不符");
await access(join(repo, runtime, "dist", "index.js"));
await mkdir(dirname(output), { recursive: true });
await mkdir(output);
const scratch = await mkdtemp(join(tmpdir(), "flower-desktop-package-"));
const native = join(scratch, "windows");
const install = join(scratch, "install");
const bundle = join(scratch, "app");
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: "inherit" });
// Windows 的 npm.cmd 需要额外一层 shell，直接让当前 Node 运行同一套 npm CLI 可保留空格路径。
const npmCli = process.env.npm_execpath || join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const runNpm = (args, cwd) =>
	process.platform === "win32" ? run(process.execPath, [npmCli, ...args], cwd) : run("npm", args, cwd);

try {
	const lock = await readJson(join(repo, "package-lock.json"));
	await mkdir(install);
	for (const file of ["package.json", "package-lock.json", ".npmrc"]) await cp(join(repo, file), join(install, file));
	for (const group of ["apps", "packages"]) {
		for (const name of await readdir(join(repo, group))) {
			const path = `${group}/${name}`;
			if (!lock.packages[path]) continue;
			await mkdir(join(install, path), { recursive: true });
			await cp(join(repo, path, "package.json"), join(install, path, "package.json"));
		}
	}
	runNpm(
		[
			"ci",
			"--workspace",
			"@flower-ai/flower-desktop",
			"--omit=dev",
			"--ignore-scripts",
			"--bin-links=false",
			"--no-audit",
			"--no-fund",
			"--prefer-offline",
			"--os=win32",
			"--cpu=x64",
		],
		install,
	);
	const modules = join(install, "node_modules");
	for (const file of ["lib/marked.umd.js", "LICENSE"]) await access(join(modules, "marked", file));
	for (const file of ["@xterm/xterm/lib/xterm.js", "@xterm/xterm/css/xterm.css", "@xterm/addon-fit/lib/addon-fit.js"])
		await access(join(modules, file));
	// .node、ConPTY DLL 和控制台程序由 Windows 原生加载，保留 x64 运行文件并在 ASAR 外成组放置。
	const ptyRelative = "node_modules/node-pty/prebuilds/win32-x64";
	const prebuilds = join(modules, "node-pty", "prebuilds");
	for (const name of await readdir(prebuilds)) {
		if (name !== "win32-x64") await rm(join(prebuilds, name), { recursive: true, force: true });
	}
	const pty = join(prebuilds, "win32-x64");
	for (const file of await readdir(pty)) {
		if (file.endsWith(".pdb")) await rm(join(pty, file));
	}
	const ptyFiles = ["conpty.node", "conpty_console_list.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"];
	for (const file of ptyFiles) await access(join(pty, file));
	// 操作电脑的驱动：DLL 由系统按真实路径加载，连同它的 JS 一起放在 ASAR 外（见 workbench/computer-host.mjs）。
	// @ubjs/node 只用到找文件的 JS，自带的原生程序不用。
	const computerFiles = [
		"@trycua/cua-driver/dist/index.js",
		"@trycua/cua-driver-win32-x64-msvc/cua_driver_sdk.dll",
		"@trycua/cua-driver-win32-x64-msvc/cua_driver_node_runtime.node",
		"@trycua/cua-driver-win32-x64-msvc/node-runtime-NOTICE.md",
		"@ubjs/core/package.json",
		"@ubjs/node/typescript/dist/resolve-lib.js",
	];
	for (const file of computerFiles) await access(join(modules, file));
	await rm(join(modules, "@ubjs", "node-win32-x64-msvc"), { recursive: true, force: true });
	const runtimeFiles = {
		// Chromium 使用阅读器入口，Node 工作者使用 legacy 入口提取附件文字。
		"pdfjs-dist": [
			"LICENSE",
			"package.json",
			"build/pdf.mjs",
			"build/pdf.worker.mjs",
			"legacy/build/pdf.mjs",
			"legacy/build/pdf.worker.mjs",
			"cmaps",
			"iccs",
			"standard_fonts",
			"wasm",
		],
		// 渲染层加载压缩脚本、样式与字体，会话导出由 Main 导入同一脚本；命令行与源码不进安装包。
		katex: ["LICENSE", "package.json", "dist/katex.min.js", "dist/katex.min.css", "dist/fonts"],
		// 渲染层加载浏览器包与两个语言文件，Main 导入同一浏览器包并注册 ES 版语言文件；其余语言与主题不使用。
		"@highlightjs/cdn-assets": [
			"LICENSE",
			"package.json",
			"highlight.min.js",
			"languages/powershell.min.js",
			"languages/dos.min.js",
			"es/package.json",
			"es/languages/powershell.min.js",
			"es/languages/dos.min.js",
		],
		// 右栏源码与差异查看页加载 AMD 压缩构建，语言包与后台线程由 pruneMonaco 裁剪和核对。
		"monaco-editor": monacoResources,
	};
	// 只保留运行时加载的文件，缺失任一文件时 cp 报错，打包失败。
	for (const [name, resources] of Object.entries(runtimeFiles)) {
		const target = join(modules, name);
		const source = join(scratch, name);
		await mkdir(dirname(source), { recursive: true });
		await rename(target, source);
		for (const resource of resources) {
			await cp(join(source, resource), join(target, resource), { recursive: true });
		}
	}
	await pruneMonaco(modules, lock, join(workspace, "workbench", "ui", "code-viewer.js"));
	// PDF 附件只提取文字，两个入口都由 Chromium 或受限的 Node 消息端处理，无需原生 canvas。
	const nativeCanvas = ["@napi-rs/canvas", "@napi-rs/canvas-win32-x64-msvc"];
	const sharedCanvas = Object.entries(lock.packages).some(
		([path, pkg]) =>
			path !== "node_modules/pdfjs-dist" &&
			path !== "node_modules/@napi-rs/canvas" &&
			nativeCanvas.some(
				(name) => pkg.dependencies?.[name] || pkg.optionalDependencies?.[name] || pkg.peerDependencies?.[name],
			),
	);
	if (!sharedCanvas) {
		for (const name of nativeCanvas) await rm(join(modules, name), { recursive: true, force: true });
	}
	const scope = join(modules, "@flower-ai");
	const installed = join(scope, "agent-runtime");
	// 原生 npm 会把本应用也链接回临时 workspace；桌面入口已位于 ASAR 根目录。
	await rm(join(scope, "flower-desktop"), { recursive: true, force: true });
	await rm(join(scope, "flower-desktop-preview"), { recursive: true, force: true });
	await rm(installed, { recursive: true, force: true });
	await mkdir(installed);
	for (const file of ["package.json", "LICENSE", "dist"]) {
		await cp(join(repo, runtime, file), join(installed, file), { recursive: true });
	}
	await mkdir(bundle);
	await rename(modules, join(bundle, "node_modules"));
	await writeFile(join(bundle, "package.json"), JSON.stringify({ ...application, version }));
	await cp(join(workspace, "workbench"), join(bundle, "workbench"), {
		recursive: true,
		filter: (path) => !path.endsWith(".test.mjs"),
	});
	await writeFile(join(bundle, "workbench", "update-channel.json"), JSON.stringify(channel));
	await writeFile(
		join(bundle, "workbench", "changelog.json"),
		changelogText(readNotes(join(workspace, "release-notes"), version)),
	);
	await mkdir(native);
	if (process.platform === "win32") run("tar.exe", ["-xf", zip, "-C", native], scratch);
	else run("unzip", ["-q", zip, "-d", native], scratch);
	assert.equal((await readFile(join(native, "version"), "utf8")).trim(), electronVersion);
	await rm(join(native, "resources", "default_app.asar"), { force: true });
	// WSL 工作区的读取加速；找不到 Go 时直接失败，不发出缺少助手的版本。
	await buildWslHelper(join(native, "resources", "wsl"), version);
	await buildComputerHelper(join(native, "resources", "computer"));
	runNpm(
		[
			"exec",
			"--yes",
			"--package=@electron/asar@4.3.2",
			"--",
			"asar",
			"pack",
			"--unpack-dir",
			`{${ptyRelative},node_modules/@trycua,node_modules/@ubjs}`,
			bundle,
			join(native, "resources", "app.asar"),
		],
		scratch,
	);
	for (const file of ptyFiles) await access(join(native, "resources", "app.asar.unpacked", ptyRelative, file));
	for (const file of computerFiles) await access(join(native, "resources", "app.asar.unpacked", "node_modules", file));
	const icon = join(native, "resources", "flower.ico");
	await cp(join(workspace, "installer", "artwork", "flower.ico"), icon);
	await writeRuntime(join(native, "electron.exe"), join(native, `${product}.exe`), { icon, product, version });
	await rm(join(native, "electron.exe"));
	try {
		await rename(join(native, "electron_wer.dll"), join(native, `${product}_wer.dll`));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	// 插件接口版本写进标记：企业打包按载荷的版本核对随包扩展的 flower 字段，而不是打包工具自己的。
	await writeFile(
		join(native, buildMarker),
		JSON.stringify({ product, platform, version, channel: channel.id, pluginApiVersion }),
	);
	await cp(native, output, { recursive: true });
	await cp(join(workspace, "README.Windows.txt"), join(output, "使用说明.txt"));
	// 字体许可要求保留协议文本，交付目录根部另放一份便于查阅
	await cp(join(workspace, "workbench", "ui", "fonts", "LICENSE_Fonts"), join(output, "HarmonyOS-Sans-字体许可.txt"));
	await cp(
		join(workspace, "workbench", "ui", "fonts", "LICENSE_JetBrainsMono"),
		join(output, "JetBrains-Mono-字体许可.txt"),
	);
	console.log(`Windows ${version} ${channel.id} 版本载荷已生成 ${join(output, `${product}.exe`)}`);
} catch (error) {
	await rm(output, { recursive: true, force: true });
	throw error;
} finally {
	await rm(scratch, { recursive: true, force: true });
}
