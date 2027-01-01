import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { changelogText, readNotes } from "../workbench/changelog.mjs";
import { pluginApiVersion } from "../workbench/plugin-manifest.mjs";
import { buildComputerHelper } from "./build-computer-helper.mjs";
import { buildWslHelper } from "./build-wsl-helper.mjs";
import { computerFiles, installModules, linkModules, ptyFiles, ptyRelative, runNpm } from "./windows-modules.mjs";
import { buildMarker, packChannel, platform, product, versionPattern } from "./windows-release-contract.mjs";
import { writeRuntime } from "./windows-runtime.mjs";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	// --modules：windows-modules.mjs 先装好的生产依赖，一次构建打好几个包时共用，要和系统临时目录在同一个磁盘上；不带就自己装。
	options: { version: { type: "string" }, "qa-source": { type: "string" }, modules: { type: "string" } },
});
const [zipArg, sumsArg, outputArg] = positionals;
assert(
	positionals.length === 3,
	"用法：package:windows -- <Electron zip> <SHASUMS256.txt> <新交付目录> [--version 1.2.3] [--qa-source 回环清单] [--modules <装好的依赖>]",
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
const bundle = join(scratch, "app");
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: "inherit" });

try {
	const modules = values.modules ? resolve(values.modules) : await installModules(scratch);
	await mkdir(bundle);
	// 共用的那份还要给别的包用，不能搬走。
	if (values.modules) await linkModules(modules, join(bundle, "node_modules"));
	else await rename(modules, join(bundle, "node_modules"));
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
