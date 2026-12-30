import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	findMacInstallation,
	macSwapScript,
	stageMacVersion,
	startMacUpdate,
} from "../workbench/mac-update-install.mjs";
import { fakeMacApp } from "./mac-fixtures.mjs";

// 模拟应用与换版脚本要符号链接与 /bin/sh，Windows 上不跑。
const skip = process.platform === "win32" && "Mac 更新安装只在类 Unix 系统上测试";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const platform = `darwin-${arch}`;
const name = "示例智能办公";
const archiveScript = fileURLToPath(new URL("../scripts/mac-archive.py", import.meta.url));
const exists = (path) =>
	lstat(path).then(
		() => true,
		() => false,
	);

/** 企业包的构建标记。@param {string} version 版本 @param {object} [extra] 覆盖的字段 @returns {object} 标记 */
const marker = (version, extra = {}) => ({
	product: "Flower Desktop",
	platform,
	version,
	channel: "enterprise",
	pluginApiVersion: "1.3",
	enterprise: { name, appId: "example.office" },
	...extra,
});

/**
 * 「应用程序」目录里装着 0.1.22 的企业包，另备资料目录。
 * @param {import("node:test").TestContext} t 测试 @returns {Promise<object>} 路径与当前安装
 */
async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-mac-update-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const applications = join(root, "Applications");
	await mkdir(applications);
	const app = await fakeMacApp(applications, { name, arch, id: "example.office", marker: marker("0.1.22") });
	const userData = join(root, "资料");
	const executable = join(app, "Contents", "MacOS", "Flower Desktop");
	const options = { executable, version: "0.1.22", appId: "example.office", userData, name };
	return { root, applications, app, userData, executable, options };
}

/**
 * 打一个新版更新包（mac-archive.py，与企业打包同一工具）并给出清单信息。
 * @returns {Promise<{zip: string, candidate: object}>} 更新包与候选版本
 */
async function release(root, version = "0.1.23", app = {}) {
	const build = await mkdtemp(join(root, "build-"));
	const path = await fakeMacApp(build, { name, arch, id: "example.office", marker: marker(version), ...app });
	const zip = join(root, `Flower-Desktop-${version}-${platform}.zip`);
	execFileSync("python3", ["-I", archiveScript, path, zip]);
	return { zip, candidate: await candidateOf(zip, version) };
}

/** 更新包对应的候选版本。@returns {Promise<object>} 候选 */
async function candidateOf(zip, version) {
	const bytes = await readFile(zip);
	return {
		version,
		channel: "enterprise",
		enterprise: "example.office",
		digest: createHash("sha256").update(bytes).digest("hex"),
		size: bytes.length,
	};
}

/**
 * 按条目清单写 zip（构造不安全的更新包）：[路径, 内容, 类型]，类型 file、dir 或 link。
 * @param {string} zip 输出 @param {[string, string, string][]} entries 条目
 */
function craft(zip, entries) {
	const code = `
import json, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    for path, content, kind in json.loads(sys.argv[2]):
        info = zipfile.ZipInfo(path); info.create_system = 3
        mode = {"file": stat.S_IFREG | 0o644, "dir": stat.S_IFDIR | 0o755, "link": stat.S_IFLNK | 0o755}[kind]
        info.external_attr = mode << 16
        z.writestr(info, content)
`;
	execFileSync("python3", ["-I", "-c", code, zip, JSON.stringify(entries)]);
}

test("找安装：认出「应用程序」里的企业包并清掉上次换下的旧版与暂存；临时位置运行或不是本企业包时给出原因", {
	skip,
}, async (t) => {
	const { applications, app, userData, options } = await fixture(t);
	await mkdir(join(applications, `.${name}.app.old`));
	await mkdir(join(applications, `.${name}.app.update`));
	const installation = await findMacInstallation(options);
	assert.deepEqual(installation, {
		app,
		root: join(userData, "mac-update"),
		version: "0.1.22",
		channel: "enterprise",
		appId: "example.office",
		platform,
	});
	assert.equal(await exists(join(userData, "mac-update")), true);
	assert.equal(await exists(join(applications, `.${name}.app.old`)), false);
	assert.equal(await exists(join(applications, `.${name}.app.update`)), false);

	assert.match((await findMacInstallation({ ...options, appId: "other.office" })).unavailable, /认不出/);
	assert.match((await findMacInstallation({ ...options, version: "0.1.21" })).unavailable, /认不出/);
	assert.match(
		(await findMacInstallation({ ...options, executable: join(app, "Flower Desktop") })).unavailable,
		/认不出/,
	);

	// 系统把没挪进「应用程序」的应用放到只读的随机位置运行：换不了包，提示先挪进去。
	const translocated = join(applications, "AppTranslocation", "1234");
	await mkdir(translocated, { recursive: true });
	const moved = await fakeMacApp(translocated, { name, arch, id: "example.office", marker: marker("0.1.22") });
	const result = await findMacInstallation({
		...options,
		executable: join(moved, "Contents", "MacOS", "Flower Desktop"),
	});
	assert.match(result.unavailable, /请先把示例智能办公拖进「应用程序」/);

	// 资料目录写不进（磁盘满、配额）时不能挡住启动，按换不了处理。
	const blocked = join(applications, "资料是个文件");
	await writeFile(blocked, "");
	assert.match((await findMacInstallation({ ...options, userData: blocked })).unavailable, /磁盘/);
});

// 模拟应用没有真实签名，macOS 上暂存成功后会被 codesign 复核拒绝。
const skipStaging = skip || (process.platform === "darwin" && "模拟应用没有真实签名，macOS 上会被 codesign 复核拒绝");

test("准备新版：核对摘要后按版本解到同目录的暂存里，保留符号链接与可执行权限；准备下一版失败不连累已准备好的", {
	skip: skipStaging,
}, async (t) => {
	const { root, applications, options } = await fixture(t);
	const installation = await findMacInstallation(options);
	const staging = join(applications, `.${name}.app.update`);
	const first = await release(root);
	const staged = await stageMacVersion(installation, first.zip, first.candidate);
	assert.equal(staged, join(staging, "0.1.23", `${name}.app`));
	const framework = join(staged, "Contents", "Frameworks", "Electron Framework.framework");
	assert.equal(await readlink(join(framework, "Versions", "Current")), "A");
	assert.equal(await readlink(join(framework, "Electron Framework")), "Versions/Current/Electron Framework");
	assert.equal((await lstat(join(staged, "Contents", "MacOS", "Flower Desktop"))).mode & 0o777, 0o755);
	assert.equal((await lstat(join(staged, "Contents", "Resources", "app.asar"))).mode & 0o777, 0o644);
	assert.equal(
		JSON.parse(await readFile(join(staged, "Contents", "Resources", "flower-desktop-build.json"))).version,
		"0.1.23",
	);

	// 已准备好 0.1.23（等退出时安装），又准备下一版：摘要不符、标记对不上、芯片不对都拒绝，0.1.23 的暂存原样在。
	const next = await release(root, "0.1.24");
	await assert.rejects(
		stageMacVersion(installation, next.zip, { ...next.candidate, digest: "0".repeat(64) }),
		/SHA-256/,
	);
	const other = await release(root, "0.1.25", { marker: marker("0.1.26") });
	await assert.rejects(stageMacVersion(installation, other.zip, other.candidate), /标识与清单不符/);
	const wrongChip = await release(root, "0.1.27", { arch: arch === "arm64" ? "x64" : "arm64" });
	await assert.rejects(stageMacVersion(installation, wrongChip.zip, wrongChip.candidate), /芯片/);
	assert.equal(await exists(join(staged, "Contents", "Resources", "flower-desktop-build.json")), true);
	for (const version of ["0.1.24", "0.1.25", "0.1.27"]) assert.equal(await exists(join(staging, version)), false);

	// 下一版准备好了也不删上一版（退出交接可能正用着它），换版脚本换好后或下次启动时再清。
	assert.equal(await stageMacVersion(installation, next.zip, next.candidate), join(staging, "0.1.24", `${name}.app`));
	assert.equal(await exists(join(staged, "Contents", "Resources", "flower-desktop-build.json")), true);

	// 用户要求装回稳定版时反过来：只收更低的，更高的带了标记也不收。
	const older = await release(root, "0.1.21");
	await assert.rejects(stageMacVersion(installation, older.zip, older.candidate), /清单/);
	const back = { ...older.candidate, returning: true };
	assert.equal(await stageMacVersion(installation, older.zip, back), join(staging, "0.1.21", `${name}.app`));
	await assert.rejects(stageMacVersion(installation, next.zip, { ...next.candidate, returning: true }), /清单/);

	// 清单信息本身不对：大小不符、不比当前新、别的企业包，都拒绝。
	await assert.rejects(stageMacVersion(installation, first.zip, { ...first.candidate, size: first.candidate.size + 1 }));
	await assert.rejects(stageMacVersion(installation, first.zip, { ...first.candidate, version: "0.1.22" }), /清单/);
	await assert.rejects(
		stageMacVersion(installation, first.zip, { ...first.candidate, enterprise: "other.office" }),
		/清单/,
	);
});

test("准备新版：拒绝指向包外的符号链接、链接下的条目、大小写重名、多个顶层目录与缺文件的更新包", {
	skip,
}, async (t) => {
	const { root, applications, options } = await fixture(t);
	const installation = await findMacInstallation(options);
	const top = `${name}.app`;
	const base = [
		[`${top}/Contents/Info.plist`, "plist", "file"],
		[`${top}/Contents/MacOS/Flower Desktop`, "x", "file"],
		[`${top}/Contents/Resources/flower-desktop-build.json`, JSON.stringify(marker("0.1.23")), "file"],
	];
	const cases = [
		["指向包外", [...base, [`${top}/Contents/escape`, "../../../../etc", "link"]], /符号链接不安全/],
		["绝对目标", [...base, [`${top}/Contents/absolute`, "/etc/passwd", "link"]], /符号链接不安全/],
		[
			"链接下的条目",
			[...base, [`${top}/Contents/dir`, "Resources", "link"], [`${top}/Contents/dir/x`, "x", "file"]],
			/冲突/,
		],
		["大小写重名", [...base, [`${top}/Contents/info.plist`, "plist", "file"]], /冲突/],
		["多个顶层", [...base, ["Other.app/Contents/x", "x", "file"]], /不安全/],
		["顶层不是应用", [["Folder/Contents/Info.plist", "x", "file"]], /不安全/],
		["缺主程序", base.filter(([path]) => !path.endsWith("Flower Desktop")), /缺少/],
	];
	for (const [label, entries, pattern] of cases) {
		const zip = join(root, `${label}.zip`);
		craft(zip, entries);
		await assert.rejects(stageMacVersion(installation, zip, await candidateOf(zip, "0.1.23")), pattern, label);
		assert.equal(await exists(join(applications, `.${name}.app.update`)), false, label);
	}
});

test("换版：没准备好不启动脚本", { skip }, async (t) => {
	const { root, options } = await fixture(t);
	const installation = await findMacInstallation(options);
	const { candidate } = await release(root);
	await assert.rejects(startMacUpdate(installation, candidate, { restart: false }), /尚未通过本机安装复核/);
});

/**
 * 实跑换版脚本：pid 是要等的进程。
 * @returns {Promise<number>} 退出码
 */
async function swap(root, pid, app, staged, failure, limit) {
	const script = join(root, "apply-update.sh");
	await writeFile(script, macSwapScript, { mode: 0o700 });
	const child = spawn("/bin/sh", [script, String(pid), app, staged, failure, "exit", ...(limit ? [String(limit)] : [])]);
	const [code] = await once(child, "exit");
	return code;
}

test("换版脚本：等进程退出后换上新版，旧版留作 .old；换入失败还原旧版；等待超时不动应用", { skip }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-mac-swap-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const app = join(root, `${name}.app`);
	const staging = join(root, `.${name}.app.update`);
	const staged = join(staging, "0.1.23", `${name}.app`);
	const failure = join(root, "last-update-error.txt");
	const reset = async () => {
		await rm(root, { recursive: true, force: true });
		await mkdir(app, { recursive: true });
		await writeFile(join(app, "版本"), "旧版");
		await mkdir(staged, { recursive: true });
		await writeFile(join(staged, "版本"), "新版");
		await mkdir(join(staging, "0.1.22", `${name}.app`), { recursive: true });
	};

	await reset();
	const sleeper = spawn("sleep", ["0.3"]);
	assert.equal(await swap(root, sleeper.pid, app, staged, failure), 0);
	assert.equal(await readFile(join(app, "版本"), "utf8"), "新版");
	assert.equal(await readFile(join(root, `.${name}.app.old`, "版本"), "utf8"), "旧版", "旧版留到新版启动后再删");
	assert.equal(await exists(staging), false, "换好后整个暂存目录（含之前准备过的别的版本）删掉");
	assert.equal(await exists(failure), false);

	await reset();
	await rm(staged, { recursive: true });
	assert.equal(await swap(root, 999999, app, staged, failure), 1);
	assert.equal(await readFile(join(app, "版本"), "utf8"), "旧版", "换入失败还原旧版");
	assert.match(await readFile(join(failure), "utf8"), /已还原旧版/);

	await reset();
	await rm(failure, { force: true });
	const waiting = spawn("sleep", ["30"]);
	t.after(() => waiting.kill());
	assert.equal(await swap(root, waiting.pid, app, staged, failure, 3), 1);
	assert.equal(await readFile(join(app, "版本"), "utf8"), "旧版");
	assert.equal(await readFile(join(staged, "版本"), "utf8"), "新版");
	assert.match(await readFile(failure, "utf8"), /等待应用退出超时/);
});
