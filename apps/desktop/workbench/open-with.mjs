import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";

// 「默认程序」打开这些扩展名会直接运行或安装，只允许用编辑器打开或在资源管理器中显示。
// 除常见脚本与安装包外，含 Python 安装程序关联到 py.exe 的类型，以及 Windows 附件管理器列为高危的类型。
export const runnable = new Set([
	".app",
	".appref-ms",
	".bat",
	".cmd",
	".com",
	".command",
	".cpl",
	".exe",
	".hta",
	".inf",
	".jar",
	".js",
	".jse",
	".lnk",
	".msc",
	".msi",
	".msp",
	".pif",
	".pkg",
	".ps1",
	".psm1",
	".py",
	".pyw",
	".pyz",
	".pyzw",
	".reg",
	".scf",
	".scr",
	".tool",
	".url",
	".vb",
	".vbe",
	".vbs",
	".ws",
	".wsc",
	".wsf",
	".wsh",
]);

// macOS 把这些目录当作应用或安装包，「默认程序」打开即启动；其余目录照常在资源管理器中打开。
const bundles = new Set([".app", ".mpkg", ".pkg"]);

/**
 * 候选编辑器。Windows 给出固定位置或「目录前缀 + 可执行文件」，macOS 给出应用名或前缀。
 * VS Code 系用 `--goto 路径:行` 定位，JetBrains 系用 `--line 行 路径`。
 */
const candidates = [
	{
		id: "vscode",
		name: "VS Code",
		style: "goto",
		windows: [
			["LOCALAPPDATA", "Programs", "Microsoft VS Code", "Code.exe"],
			["ProgramFiles", "Microsoft VS Code", "Code.exe"],
		],
		mac: "Visual Studio Code.app",
	},
	{
		id: "cursor",
		name: "Cursor",
		style: "goto",
		windows: [
			["LOCALAPPDATA", "Programs", "cursor", "Cursor.exe"],
			["ProgramFiles", "Cursor", "Cursor.exe"],
		],
		mac: "Cursor.app",
	},
	{ id: "idea", name: "IntelliJ IDEA", style: "line", prefix: "IntelliJ IDEA", program: "idea64.exe" },
	{ id: "pycharm", name: "PyCharm", style: "line", prefix: "PyCharm", program: "pycharm64.exe" },
	{ id: "webstorm", name: "WebStorm", style: "line", prefix: "WebStorm", program: "webstorm64.exe" },
];

const present = (path) =>
	stat(path).then(
		() => true,
		() => false,
	);
const names = (directory) => readdir(directory).catch(() => []);

/**
 * 检测本机安装的编辑器，按候选顺序返回。
 * @param {object} [options] 平台、环境变量与文件系统替身，供测试注入
 * @param {string} [options.platform] process.platform 取值
 * @param {Record<string, string>} [options.env] 环境变量
 * @param {(path: string) => Promise<boolean>} [options.exists] 路径是否存在
 * @param {(directory: string) => Promise<string[]>} [options.list] 列出目录项
 * @returns {Promise<{id: string, name: string, style: string, executable: string}[]>} 已安装的编辑器
 */
export async function detectEditors({
	platform = process.platform,
	env = process.env,
	exists = present,
	list = names,
} = {}) {
	const found = [];
	for (const editor of candidates) {
		let executable;
		if (platform === "win32") {
			const paths = (editor.windows ?? [])
				.filter(([variable]) => env[variable])
				.map(([variable, ...parts]) => win32.join(env[variable], ...parts));
			// JetBrains 按版本命名目录（如「IntelliJ IDEA 2026.2」），名称倒序后较新版本在前。
			if (editor.prefix) {
				for (const base of [
					env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs"),
					env.ProgramFiles && win32.join(env.ProgramFiles, "JetBrains"),
				].filter(Boolean)) {
					const folders = (await list(base))
						.filter((name) => name.startsWith(editor.prefix))
						.sort()
						.reverse();
					paths.push(...folders.map((name) => win32.join(base, name, "bin", editor.program)));
				}
			}
			for (const path of paths) {
				if (await exists(path)) {
					executable = path;
					break;
				}
			}
		} else if (platform === "darwin") {
			for (const base of ["/Applications", env.HOME && posix.join(env.HOME, "Applications")].filter(Boolean)) {
				const apps = editor.mac
					? [editor.mac]
					: (await list(base))
							.filter((name) => name.startsWith(editor.prefix) && name.endsWith(".app"))
							.sort()
							.reverse();
				for (const app of apps) {
					if (await exists(posix.join(base, app))) {
						executable = posix.join(base, app);
						break;
					}
				}
				if (executable) break;
			}
		}
		if (executable) found.push({ id: editor.id, name: editor.name, style: editor.style, executable });
	}
	return found;
}

/**
 * 组装启动参数；路径作为独立参数传入，不经命令行拼接。
 * @param {{style: string, executable: string}} editor 已检测到的编辑器
 * @param {string} target 本机绝对路径
 * @param {object} [options] 打开方式
 * @param {boolean} [options.directory] 目标是否为目录
 * @param {number} [options.line] 文件的行号（从 1 起），目录与 macOS 忽略
 * @param {string} [options.platform] process.platform 取值
 * @returns {{command: string, args: string[]}} 启动命令
 */
export function editorLaunch(editor, target, { directory = false, line, platform = process.platform } = {}) {
	if (platform === "darwin") return { command: "/usr/bin/open", args: ["-a", editor.executable, target] };
	const at = !directory && Number.isInteger(line) && line >= 1 ? line : undefined;
	if (!at) return { command: editor.executable, args: [target] };
	return {
		command: editor.executable,
		args: editor.style === "goto" ? ["--goto", `${target}:${at}`] : ["--line", String(at), target],
	};
}

/**
 * 「默认程序」是否会直接运行这个文件或目录。
 * @param {string} path 文件或目录路径
 * @param {boolean} [directory] 是否为目录；目录只按 macOS 的应用与安装包判断
 * @returns {boolean} 扩展名属于可执行、脚本或安装包类
 */
export function runsOnOpen(path, directory = false) {
	const name = path.split(/[\\/]/).pop().toLowerCase();
	return name.includes(".") && (directory ? bundles : runnable).has(name.slice(name.lastIndexOf(".")));
}

/**
 * 以独立进程启动编辑器，不等待其退出。
 * 去掉 ELECTRON_*、NODE_OPTIONS 等变量：VS Code 等 Electron 应用继承 ELECTRON_RUN_AS_NODE 会以 Node 方式运行。
 * @param {{command: string, args: string[]}} launch editorLaunch 的结果
 * @param {object} [options] 替身
 * @param {Record<string, string>} [options.env] 环境变量
 * @param {Function} [options.start] 启动函数，缺省为 child_process.spawn
 * @returns {Promise<void>} 进程创建后完成，创建失败时拒绝
 */
export function launchEditor({ command, args }, { env = process.env, start = spawn } = {}) {
	const clean = Object.fromEntries(
		Object.entries(env).filter(([key]) => !/^(?:ELECTRON_|NODE_OPTIONS$|NODE_PATH$|FLOWER_)/i.test(key)),
	);
	return new Promise((resolve, reject) => {
		const child = start(command, args, { detached: true, stdio: "ignore", shell: false, windowsHide: false, env: clean });
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}
