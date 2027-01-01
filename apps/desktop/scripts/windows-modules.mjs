/**
 * Windows 包里的生产依赖：安装、只留运行时要的文件、放进构建好的共享运行时。package-windows.mjs 打一个包时自己调用；
 * 一次构建要打好几个包时先单独运行它，各个包用 --modules 共用这一份，不用各装一遍：
 * node scripts/windows-modules.mjs <新目录>
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, cp, link, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { monacoResources, pruneMonaco } from "./monaco-runtime.mjs";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const repo = resolve(workspace, "../..");
const runtime = "packages/agent-runtime";

// .node、ConPTY DLL 和控制台程序由 Windows 原生加载，保留 x64 运行文件并在 ASAR 外成组放置。
export const ptyRelative = "node_modules/node-pty/prebuilds/win32-x64";
export const ptyFiles = ["conpty.node", "conpty_console_list.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"];
// 操作电脑的驱动：DLL 由系统按真实路径加载，连同它的 JS 一起放在 ASAR 外（见 workbench/computer-host.mjs）。
export const computerFiles = [
	"@trycua/cua-driver/dist/index.js",
	"@trycua/cua-driver-win32-x64-msvc/cua_driver_sdk.dll",
	"@trycua/cua-driver-win32-x64-msvc/cua_driver_node_runtime.node",
	"@trycua/cua-driver-win32-x64-msvc/node-runtime-NOTICE.md",
	"@ubjs/core/package.json",
	"@ubjs/node/typescript/dist/resolve-lib.js",
];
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

// Windows 的 npm.cmd 需要额外一层 shell，直接让当前 Node 运行同一套 npm CLI 可保留空格路径。
const npmCli = process.env.npm_execpath || join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

/** 运行 npm，失败时抛错。@param {string[]} args 参数 @param {string} cwd 目录 @returns {void} */
export function runNpm(args, cwd) {
	const [command, full] = process.platform === "win32" ? [process.execPath, [npmCli, ...args]] : ["npm", args];
	execFileSync(command, full, { cwd, stdio: "inherit" });
}

/**
 * 装好一份生产依赖。共享运行时要先构建过。
 * @param {string} scratch 临时目录，由调用方建立和清理 @returns {Promise<string>} 装好的 node_modules
 */
export async function installModules(scratch) {
	const install = join(scratch, "install");
	const lock = JSON.parse(await readFile(join(repo, "package-lock.json"), "utf8"));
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
	const prebuilds = join(modules, "node-pty", "prebuilds");
	for (const name of await readdir(prebuilds)) {
		if (name !== "win32-x64") await rm(join(prebuilds, name), { recursive: true, force: true });
	}
	const pty = join(prebuilds, "win32-x64");
	for (const file of await readdir(pty)) {
		if (file.endsWith(".pdb")) await rm(join(pty, file));
	}
	for (const file of ptyFiles) await access(join(pty, file));
	for (const file of computerFiles) await access(join(modules, file));
	// @ubjs/node 只用到找文件的 JS，自带的原生程序不用。
	await rm(join(modules, "@ubjs", "node-win32-x64-msvc"), { recursive: true, force: true });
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
	return modules;
}

/**
 * 给装好的依赖另建一份硬链接，打包只读不写，各个包可以同时用。依赖有两万多个小文件，在 Windows 上复制一遍要一分多钟、
 * 和重新安装差不多，建硬链接只要几秒。两个目录要在同一个磁盘上。
 * @param {string} source 装好的 node_modules @param {string} target 新目录 @returns {Promise<void>}
 */
export async function linkModules(source, target) {
	await mkdir(target);
	await Promise.all(
		(await readdir(source, { withFileTypes: true })).map((entry) =>
			(entry.isDirectory() ? linkModules : link)(join(source, entry.name), join(target, entry.name)),
		),
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	assert(process.argv.length === 3, "用法：node scripts/windows-modules.mjs <新目录>");
	const output = resolve(process.argv[2]);
	await access(join(repo, runtime, "dist", "index.js"));
	await mkdir(dirname(output), { recursive: true });
	// 建在目标旁边，全部弄好才改成目标的名字：中途失败时不留下缺文件的依赖给后面的包用。
	const scratch = await mkdtemp(join(dirname(output), "flower-modules-"));
	try {
		await rename(await installModules(scratch), output);
		console.log(`Windows 生产依赖已装好 ${output}`);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
