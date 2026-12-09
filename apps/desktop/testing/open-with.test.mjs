import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { detectEditors, editorLaunch, launchEditor, runsOnOpen } from "../workbench/open-with.mjs";

test("Windows 按固定位置与 JetBrains 版本目录检测编辑器，较新版本优先", async () => {
	const files = new Set([
		"C:\\Users\\qa\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
		"C:\\Program Files\\JetBrains\\IntelliJ IDEA 2025.3\\bin\\idea64.exe",
		"C:\\Program Files\\JetBrains\\IntelliJ IDEA 2026.2\\bin\\idea64.exe",
		"C:\\Users\\qa\\AppData\\Local\\Programs\\PyCharm Community\\bin\\pycharm64.exe",
	]);
	const folders = {
		"C:\\Users\\qa\\AppData\\Local\\Programs": ["Microsoft VS Code", "PyCharm Community"],
		"C:\\Program Files\\JetBrains": ["IntelliJ IDEA 2025.3", "IntelliJ IDEA 2026.2"],
	};
	const editors = await detectEditors({
		platform: "win32",
		env: { LOCALAPPDATA: "C:\\Users\\qa\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
		exists: async (path) => files.has(path),
		list: async (directory) => folders[directory] ?? [],
	});
	assert.deepEqual(
		editors.map(({ id, executable }) => [id, executable]),
		[
			["vscode", "C:\\Users\\qa\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"],
			["idea", "C:\\Program Files\\JetBrains\\IntelliJ IDEA 2026.2\\bin\\idea64.exe"],
			["pycharm", "C:\\Users\\qa\\AppData\\Local\\Programs\\PyCharm Community\\bin\\pycharm64.exe"],
		],
	);
	// 缺少环境变量时不拼出相对路径，也不报错。
	assert.deepEqual(
		await detectEditors({ platform: "win32", env: {}, exists: async () => true, list: async () => [] }),
		[],
	);
});

test("macOS 在应用目录与用户应用目录中查找，用 open -a 打开", async () => {
	const apps = new Set(["/Applications/Cursor.app", "/Users/qa/Applications/WebStorm 2026.1.app"]);
	const editors = await detectEditors({
		platform: "darwin",
		env: { HOME: "/Users/qa" },
		exists: async (path) => apps.has(path),
		list: async (directory) => (directory === "/Users/qa/Applications" ? ["WebStorm 2026.1.app"] : ["Cursor.app"]),
	});
	assert.deepEqual(
		editors.map(({ id }) => id),
		["cursor", "webstorm"],
	);
	assert.deepEqual(editorLaunch(editors[0], "/srv/项目/a.js", { line: 12, platform: "darwin" }), {
		command: "/usr/bin/open",
		args: ["-a", "/Applications/Cursor.app", "/srv/项目/a.js"],
	});
});

test("文件带行号、目录不带：VS Code 系用 --goto，JetBrains 系用 --line", () => {
	const code = { style: "goto", executable: "C:\\Code.exe" };
	const idea = { style: "line", executable: "C:\\idea64.exe" };
	const options = { platform: "win32" };
	assert.deepEqual(editorLaunch(code, "D:\\资料\\a b.js", { ...options, line: 42 }).args, [
		"--goto",
		"D:\\资料\\a b.js:42",
	]);
	assert.deepEqual(editorLaunch(idea, "D:\\资料\\a.js", { ...options, line: 42 }).args, [
		"--line",
		"42",
		"D:\\资料\\a.js",
	]);
	assert.deepEqual(editorLaunch(code, "D:\\资料\\a.js", { ...options, line: 1 }).args, ["--goto", "D:\\资料\\a.js:1"]);
	assert.deepEqual(editorLaunch(code, "D:\\资料\\a.js", options).args, ["D:\\资料\\a.js"]);
	assert.deepEqual(editorLaunch(idea, "D:\\资料", { ...options, directory: true, line: 42 }).args, ["D:\\资料"]);
	assert.deepEqual(editorLaunch(code, "D:\\资料\\a.js", { ...options, line: 2.5 }).args, ["D:\\资料\\a.js"]);
});

test("「默认程序」对双击即运行的文件停用", () => {
	for (const name of ["启动.bat", "a.CMD", "setup.ps1", "x.exe", "y.vbs", "z.js", "D:\\资料\\快捷方式.lnk", "安装.msi"])
		assert.equal(runsOnOpen(name), true, name);
	// Python 安装程序把默认动作关联到 py.exe；其余为 Windows 附件管理器列出的高危类型。
	for (const name of [
		"build.py",
		"工具.PYW",
		"app.pyz",
		"gpedit.msc",
		"a.vb",
		"b.ws",
		"c.wsc",
		"d.scf",
		"e.pif",
		"驱动.inf",
	])
		assert.equal(runsOnOpen(name), true, name);
	for (const name of ["补丁.msp", "部署.appref-ms"]) assert.equal(runsOnOpen(name), true, name);
	for (const name of ["报告.md", "数据.xlsx", "a.ts", "图.png", "README", ".gitignore", "a.pyc", "需求.pyi"])
		assert.equal(runsOnOpen(name), false, name);
	// 目录只拦 macOS 的应用与安装包，名为 three.js 的项目文件夹照常打开。
	for (const name of ["/Users/qa/计算器.app", "安装.PKG", "旧安装.mpkg"])
		assert.equal(runsOnOpen(name, true), true, name);
	for (const name of ["three.js", "启动.bat", "资料"]) assert.equal(runsOnOpen(name, true), false, name);
});

test("启动时去掉 Electron 与 Node 的环境变量，不经 shell，进程独立运行", async () => {
	const calls = [];
	const start = (command, args, options) => {
		const child = new EventEmitter();
		child.unref = () => calls.push("unref");
		calls.push({ command, args, options });
		queueMicrotask(() => child.emit("spawn"));
		return child;
	};
	await launchEditor(
		{ command: "C:\\Code.exe", args: ["D:\\a.js"] },
		{
			env: { PATH: "C:\\bin", ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--inspect", FLOWER_HOME: "x", LANG: "zh_CN" },
			start,
		},
	);
	assert.equal(calls[0].command, "C:\\Code.exe");
	assert.deepEqual(calls[0].args, ["D:\\a.js"]);
	assert.deepEqual(calls[0].options.env, { PATH: "C:\\bin", LANG: "zh_CN" });
	assert.equal(calls[0].options.shell, false);
	assert.equal(calls[0].options.detached, true);
	assert.equal(calls[0].options.stdio, "ignore");
	assert.equal(calls[1], "unref");

	const failing = () => {
		const child = new EventEmitter();
		queueMicrotask(() => child.emit("error", new Error("ENOENT")));
		return child;
	};
	await assert.rejects(launchEditor({ command: "C:\\missing.exe", args: [] }, { start: failing }), /ENOENT/);
});
