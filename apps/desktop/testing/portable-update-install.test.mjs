import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import JSZip from "jszip";
import {
	findPortableInstallation,
	prunePortableVersions,
	stagePortableVersion,
	startPortableUpdate,
} from "../workbench/portable-update-install.mjs";
import { useProfileAliases } from "../workbench/rename-migration.mjs";

const oldVersion = "0.1.0";
const newVersion = "0.1.1";
const executable = "Flower Desktop.exe";
const markerName = "flower-desktop-build.json";
const validMarker = (version) => ({ product: "Flower Desktop", platform: "win32-x64", channel: "qa", version });

function windowsExecutable(id, machine = 0x8664) {
	const header = Buffer.alloc(96);
	header.writeUInt16LE(0x5a4d, 0);
	header.writeUInt32LE(64, 60);
	header.writeUInt32LE(0x00004550, 64);
	header.writeUInt16LE(machine, 68);
	header.writeUInt16LE(0x020b, 88);
	return Buffer.concat([header, Buffer.from(id)]);
}

async function fixture(context, version = oldVersion) {
	const base = await mkdtemp(join(await realpath(tmpdir()), "flower-stage-"));
	context.after(() => rm(base, { recursive: true, force: true }));
	const root = join(base, "Portable Flower");
	const current = join(root, "versions", version);
	await mkdir(join(current, "resources"), { recursive: true });
	await Promise.all([
		writeFile(join(root, executable), "MZ root"),
		writeFile(join(root, ".flower-desktop-managed"), "flower-desktop-portable-1\n"),
		writeFile(join(root, "current.txt"), `${version}\n`),
		writeFile(join(current, executable), windowsExecutable("current")),
		writeFile(join(current, "resources", "app.asar"), "old archive"),
		writeFile(join(current, markerName), JSON.stringify(validMarker(version))),
	]);
	const running = join(current, executable);
	const installation = await findPortableInstallation(running, version, "qa");
	assert.deepEqual(installation, { root, version, channel: "qa" });
	return { base, root, installation, running, destination: join(root, "versions", newVersion) };
}

async function release(base, edit = () => {}, editArchive = () => {}) {
	const zip = new JSZip();
	zip.file(executable, windowsExecutable("new"));
	zip.file(markerName, JSON.stringify(validMarker(newVersion)));
	zip.file("resources/app.asar", "new archive");
	zip.file("locales/zh-CN.pak", "语言");
	zip.file("resources/empty.txt", "");
	edit(zip);
	const bytes = await zip.generateAsync({ type: "nodebuffer", platform: "UNIX", compression: "DEFLATE" });
	editArchive(bytes);
	const zipFile = join(base, "release.zip");
	await writeFile(zipFile, bytes);
	return {
		zipFile,
		candidate: {
			version: newVersion,
			digest: createHash("sha256").update(bytes).digest("hex"),
			size: bytes.length,
			channel: "qa",
		},
	};
}

test("准备真实 ZIP 后从新进程条件完整复核，当前文件和指针保持有效", async (context) => {
	const { base, root, installation, running, destination } = await fixture(context);
	const { zipFile, candidate } = await release(base);
	assert.equal(await stagePortableVersion(installation, zipFile, candidate), destination);
	assert.equal(await readFile(join(destination, "resources", "app.asar"), "utf8"), "new archive");
	assert.equal(await readFile(join(destination, "locales", "zh-CN.pak"), "utf8"), "语言");
	assert.equal(await readFile(join(root, "current.txt"), "utf8"), `${oldVersion}\n`);
	assert.deepEqual(await readFile(running), windowsExecutable("current"));

	const reopened = await findPortableInstallation(running, oldVersion, "qa");
	assert.equal(await stagePortableVersion(reopened, zipFile, candidate), destination);
	await writeFile(join(destination, "resources", "app.asar"), "old archive");
	await assert.rejects(startPortableUpdate(reopened, candidate, { restart: true, userData: base }), /已变化/);
	await assert.rejects(stagePortableVersion(reopened, zipFile, candidate), /已变化/);
	assert.equal(await readFile(join(root, "current.txt"), "utf8"), `${oldVersion}\n`);
});

test("拒绝复用带多余文件的目标及篡改或失效的更新包", async (context) => {
	const { base, root, installation, destination } = await fixture(context);
	const { zipFile, candidate } = await release(base);
	await assert.rejects(stagePortableVersion(installation, zipFile, { ...candidate, digest: "0".repeat(64) }), /SHA-256/);
	await assert.rejects(
		stagePortableVersion(installation, zipFile, { ...candidate, size: candidate.size - 1 }),
		/大小无效/,
	);
	await assert.rejects(stagePortableVersion(installation, zipFile, { ...candidate, version: "0.0.9" }), /版本/);
	const signal = AbortSignal.abort();
	await assert.rejects(stagePortableVersion(installation, zipFile, candidate, signal), { name: "AbortError" });
	assert.deepEqual(await readdir(join(root, "versions")), [oldVersion]);
	await stagePortableVersion(installation, zipFile, candidate);
	await writeFile(join(destination, "foreign.dll"), "extra");
	await assert.rejects(stagePortableVersion(installation, zipFile, candidate), /清单之外/);
	await assert.rejects(startPortableUpdate(installation, candidate, { restart: true, userData: base }), /清单之外/);
});

test("只识别运行中的原生便携版本树、频道和当前指针", async (context) => {
	const { root, running } = await fixture(context);
	assert.equal(await findPortableInstallation(join(root, executable), oldVersion, "qa"), undefined);
	assert.equal(await findPortableInstallation(running, oldVersion, "stable"), undefined);
	await writeFile(join(root, "current.txt"), `${newVersion}\n`);
	assert.equal(await findPortableInstallation(running, oldVersion, "qa"), undefined);
});

test("拒绝不安全 Windows ZIP 文件、碰撞和错误的包内身份", async (context) => {
	const { base, root, installation } = await fixture(context);
	const invalid = [
		["越界", (zip) => zip.file("../escape.txt", "逃逸", { createFolders: false }), /invalid relative path/],
		["设备名", (zip) => zip.file("locales/COM¹.txt", "设备"), /不安全/],
		["ADS", (zip) => zip.file("locales/test.txt:backup", "ADS"), /不安全/],
		["尾随点", (zip) => zip.file("locales/name.", "."), /不安全/],
		["别名碰撞", (zip) => zip.file("Locales/other.pak", "目录"), /冲突/],
		["同名碰撞", (zip) => zip.file("locales/ZH-cn.pak", "文件"), /冲突/],
		["软链接", (zip) => zip.file("symlink", "..", { unixPermissions: 0o120777 }), /不安全/],
		["特殊文件", (zip) => zip.file("fifo", "", { unixPermissions: 0o010644 }), /不安全/],
		["缺少应用", (zip) => zip.remove("resources/app.asar"), /缺少必要/],
		["错误版本", (zip) => zip.file(markerName, JSON.stringify(validMarker(oldVersion))), /清单不符/],
		[
			"错误平台",
			(zip) => zip.file(markerName, JSON.stringify({ ...validMarker(newVersion), platform: "linux-x64" })),
			/清单不符/,
		],
		["错误架构", (zip) => zip.file(executable, windowsExecutable("wrong", 0xaa64)), /不是 Windows x64/],
		[
			"错误频道",
			(zip) => zip.file(markerName, JSON.stringify({ ...validMarker(newVersion), channel: "stable" })),
			/清单不符/,
		],
	];
	for (const [name, edit, expected] of invalid) {
		await context.test(name, async () => {
			const { zipFile, candidate } = await release(base, edit);
			await assert.rejects(stagePortableVersion(installation, zipFile, candidate), expected);
			assert.deepEqual(await readdir(join(root, "versions")), [oldVersion]);
			assert.equal(await readFile(join(root, "current.txt"), "utf8"), `${oldVersion}\n`);
		});
	}
});

test("摘要匹配的 ZIP 也拒绝损坏内容与超限声明", async (context) => {
	const { base, root, installation } = await fixture(context);
	const central = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
	const edits = [
		["错误 CRC", (bytes, offset) => bytes.writeUInt32LE(0, offset + 16), /文件校验失败/],
		["大于 512 MiB 的单文件", (bytes, offset) => bytes.writeUInt32LE(512 * 1024 ** 2 + 1, offset + 24), /超限文件/],
	];
	for (const [name, edit, error] of edits) {
		await context.test(name, async () => {
			const { zipFile, candidate } = await release(base, undefined, (bytes) => {
				const offset = bytes.indexOf(central);
				assert.ok(offset >= 0);
				edit(bytes, offset);
			});
			await assert.rejects(stagePortableVersion(installation, zipFile, candidate), error);
			assert.deepEqual(await readdir(join(root, "versions")), [oldVersion]);
		});
	}
});

test("中途取消解压回收临时版本，之后可重新从发布包准备", async (context) => {
	const { base, root, installation, destination } = await fixture(context);
	const { zipFile, candidate } = await release(base, (zip) => {
		zip.file("resources/synthetic.bin", Buffer.alloc(6 * 1024 ** 2, 0x3f));
	});
	const cancellation = new AbortController();
	const installing = stagePortableVersion(installation, zipFile, candidate, cancellation.signal);
	const aborted = assert.rejects(installing, { name: "AbortError" });
	void aborted.catch(() => {});
	const deadline = Date.now() + 10000;
	while (!cancellation.signal.aborted && Date.now() < deadline) {
		if ((await readdir(join(root, "versions"))).some((name) => name.startsWith(".prepare-"))) cancellation.abort();
		else await setTimeout(2);
	}
	await aborted;
	assert.deepEqual(await readdir(join(root, "versions")), [oldVersion]);
	assert.equal(await stagePortableVersion(installation, zipFile, candidate), destination);
});

test("目标版本目录为符号链接时拒绝复用", { skip: process.platform === "win32" }, async (context) => {
	const { base, root, installation, destination } = await fixture(context);
	const { zipFile, candidate } = await release(base);
	await symlink(join(root, "versions", oldVersion), destination, "dir");
	await assert.rejects(stagePortableVersion(installation, zipFile, candidate), /目录位置无效/);
	assert.equal(await readFile(join(root, "current.txt"), "utf8"), `${oldVersion}\n`);
});

test("助手必须确认本次父进程、动作和资料目录后才可退出", { skip: process.platform === "win32" }, async (context) => {
	const { base, root, installation } = await fixture(context);
	const { zipFile, candidate } = await release(base);
	const argsFile = join(root, "received");
	const launcher = join(root, executable);
	await writeFile(
		launcher,
		`#!/bin/sh
printf '%s\\n' "$@" > received
printf '%s\\n' "$7" > ".flower-update-$7.ready"
sleep 1
`,
	);
	await chmod(launcher, 0o700);
	await stagePortableVersion(installation, zipFile, candidate);
	// 检查下一版失败后，已经准备好的候选仍可按原授权安装。
	await assert.rejects(
		stagePortableVersion(installation, zipFile, { ...candidate, version: "0.1.2", digest: "0".repeat(64) }),
		/SHA-256/,
	);
	const profile = join(base, "用户资料");
	const alias = join(base, "profile-alias");
	await mkdir(profile);
	await symlink(profile, alias, "dir");
	await startPortableUpdate(installation, candidate, { restart: true, userData: alias });
	const args = (await readFile(argsFile, "utf8")).trimEnd().split("\n");
	assert.deepEqual(args.slice(0, 6), [
		"--flower-apply-update",
		String(process.pid),
		oldVersion,
		newVersion,
		"restart",
		profile,
	]);
	assert.match(args[6], /^[a-f0-9]{32}$/);
	assert.equal(await readFile(join(root, "current.txt"), "utf8"), `${oldVersion}\n`);
});

test("装回稳定版：只收更低的版本；不经启动器的更新助手，先记上一版再换启动指针，退出后重新打开启动器", {
	skip: process.platform === "win32",
}, async (context) => {
	// 正在用的比稳定版高：旧启动器的更新助手会拒绝，所以只能换它平常打开时读的指针。
	const { base, root, installation } = await fixture(context, "0.9.0");
	const { zipFile, candidate } = await release(base);
	await assert.rejects(stagePortableVersion(installation, zipFile, candidate), /清单/, "没有用户要求时不降级");
	const back = { ...candidate, returning: true };
	await stagePortableVersion(installation, zipFile, back);
	const launched = [];
	const options = { restart: true, userData: base, relaunch: (options) => launched.push(options) };
	await assert.rejects(startPortableUpdate(installation, candidate, options), /清单/);
	assert.equal(await readFile(join(root, "current.txt"), "utf8"), "0.9.0\n");
	await startPortableUpdate(installation, back, options);
	assert.equal(await readFile(join(root, "current.txt"), "utf8"), `${newVersion}\n`);
	assert.equal(await readFile(join(root, "previous.txt"), "utf8"), "0.9.0\n", "稳定版起不来时启动器按它换回来");
	assert.deepEqual(launched, [{ execPath: join(root, executable), args: [`--user-data-dir=${base}`] }]);
	assert.deepEqual(
		(await readdir(root)).filter((name) => name.startsWith(".current") || name.startsWith(".previous")),
		[],
	);

	// 改过资料目录名：旧版的名字下是另一份资料时不换指针；换成指向现在的资料后按旧版的名字传。
	const renamed = await fixture(context, "0.9.0");
	const profile = join(renamed.base, "newWork");
	const former = join(renamed.base, "OldOffice");
	const older = await release(renamed.base, (zip) =>
		zip.file("resources/enterprise.json", JSON.stringify({ product: { userDataName: "OldOffice" } })),
	);
	const wanted = { ...older.candidate, returning: true };
	await stagePortableVersion(renamed.installation, older.zipFile, wanted);
	for (const path of [profile, former]) await mkdir(path);
	context.after(() => useProfileAliases("", []));
	useProfileAliases(profile, [former]);
	const again = { ...options, userData: profile };
	await assert.rejects(startPortableUpdate(renamed.installation, wanted, again), /另一份资料/);
	assert.equal(await readFile(join(renamed.root, "current.txt"), "utf8"), "0.9.0\n");
	assert.equal(launched.length, 1);
	await rm(former, { recursive: true });
	await startPortableUpdate(renamed.installation, wanted, again);
	assert.equal(await realpath(former), profile);
	assert.deepEqual(launched[1].args, [`--user-data-dir=${former}`]);

	// 已经在更低或相同的版本上：标记也不放行。
	const lower = await fixture(context);
	await assert.rejects(stagePortableVersion(lower.installation, zipFile, back), /清单/);
	const same = await fixture(context, newVersion);
	await assert.rejects(stagePortableVersion(same.installation, zipFile, back), /清单/);
});

test("清理旧版本：留下正在用的、上一个和备好待装的；别的产品、认不出的和用户放的都不碰，断在中间的下次接着删", async (context) => {
	const { base, root, installation } = await fixture(context, "1.0.5");
	const versions = join(root, "versions");
	const place = async (name, marker = validMarker(name)) => {
		await mkdir(join(versions, name, "resources"), { recursive: true });
		await writeFile(join(versions, name, "resources", "app.asar"), "archive");
		await writeFile(join(versions, name, executable), windowsExecutable(name));
		if (marker) await writeFile(join(versions, name, markerName), JSON.stringify(marker));
	};
	for (const name of ["0.9.0", "1.0.3", "1.0.4", "1.0.5-2", "1.0.6"]) await place(name);
	await place("1.0.1", { ...validMarker("1.0.1"), channel: "stable" });
	await place("1.0.2", null);
	await place("0.8.0", { ...validMarker("0.8.0"), version: "0.7.0" });
	await place("我的备份", validMarker("我的备份"));
	// 上次更新或清理断在中间留下的。
	await place(".prepare-ab12", null);
	await place(".remove-0.1.0", null);
	await writeFile(join(versions, "保留我的文件.txt"), "用户的文件");
	// 链接不跟过去：外面的目录即使带着像样的标记也不删。
	const outside = join(base, "外面");
	await mkdir(outside);
	await writeFile(join(outside, markerName), JSON.stringify(validMarker("0.5.0")));
	await symlink(outside, join(versions, "0.5.0"), "junction");
	await writeFile(join(root, "previous.txt"), "1.0.4\n");

	assert.deepEqual((await prunePortableVersions(installation, "1.0.6")).sort(), ["0.9.0", "1.0.3", "1.0.5-2"]);
	const left = ["0.5.0", "0.8.0", "1.0.1", "1.0.2", "1.0.4", "1.0.5", "1.0.6", "保留我的文件.txt", "我的备份"];
	assert.deepEqual((await readdir(versions)).sort(), left);
	assert.deepEqual(await readdir(outside), [markerName]);
	// 没有待装的版本时，之前备好的也不再需要。
	assert.deepEqual(await prunePortableVersions(installation), ["1.0.6"]);
	assert.deepEqual(await prunePortableVersions(installation), []);
});

// 只有 Windows 拦住对运行中程序的写入，而便携安装也只在 Windows 上有。
test("清理旧版本：还在运行的旧版一个文件都不动，退出后下次再清", {
	skip: process.platform !== "win32",
}, async (context) => {
	const { root, installation } = await fixture(context, "1.0.5");
	const old = join(root, "versions", "1.0.3");
	await mkdir(old);
	await writeFile(join(old, markerName), JSON.stringify(validMarker("1.0.3")));
	const program = join(old, executable);
	await copyFile(process.execPath, program);
	await chmod(program, 0o755);
	const running = spawn(program, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	context.after(() => running.kill());
	await once(running, "spawn");
	assert.deepEqual(await prunePortableVersions(installation), []);
	assert.deepEqual((await readdir(old)).sort(), [executable, markerName].sort());
	running.kill();
	await once(running, "exit");
	assert.deepEqual(await prunePortableVersions(installation), ["1.0.3"]);
});

test("清理旧版本：读不出上一个版本，或当前安装对不上启动指针时，什么都不删", async (context) => {
	const { root, installation } = await fixture(context, "1.0.5");
	const old = join(root, "versions", "1.0.4");
	await mkdir(old);
	await writeFile(join(old, markerName), JSON.stringify(validMarker("1.0.4")));
	await mkdir(join(root, "previous.txt"));
	await assert.rejects(prunePortableVersions(installation));
	await rm(join(root, "previous.txt"), { recursive: true });
	await writeFile(join(root, "current.txt"), "1.0.4\n");
	await assert.rejects(prunePortableVersions(installation), /指针/);
	assert.deepEqual(await readdir(old), [markerName]);
});

test("企业安装：频道为 enterprise 且带应用标识；更新清单与更新包里的应用标识都要与当前安装一致", async (context) => {
	const { base, root, running, destination } = await fixture(context);
	const company = (version, appId = "example.office") => ({
		...validMarker(version),
		channel: "enterprise",
		enterprise: { name: "示例智能办公", appId },
	});
	await writeFile(join(root, "versions", oldVersion, markerName), JSON.stringify(company(oldVersion)));
	assert.equal(await findPortableInstallation(running, oldVersion, "enterprise"), undefined, "企业频道必须带应用标识");
	assert.equal(await findPortableInstallation(running, oldVersion, "enterprise", "other.office"), undefined);
	assert.equal(await findPortableInstallation(running, oldVersion, "qa"), undefined, "企业载荷不按开源频道认");
	const installation = await findPortableInstallation(running, oldVersion, "enterprise", "example.office");
	assert.deepEqual(installation, { root, version: oldVersion, channel: "enterprise", appId: "example.office" });

	const { zipFile, candidate } = await release(base, (zip) => zip.file(markerName, JSON.stringify(company(newVersion))));
	const wanted = { ...candidate, channel: "enterprise", enterprise: "example.office" };
	await assert.rejects(stagePortableVersion(installation, zipFile, { ...wanted, enterprise: "other.office" }), /频道/);
	await assert.rejects(stagePortableVersion(installation, zipFile, { ...candidate, channel: "enterprise" }), /频道/);
	assert.equal(await stagePortableVersion(installation, zipFile, wanted), destination);

	// 更新包里是别的企业包（清单被替换成同版本的另一份）：解压后核对标记即拒绝。
	await rm(destination, { recursive: true, force: true });
	const other = await release(base, (zip) => zip.file(markerName, JSON.stringify(company(newVersion, "other.office"))));
	await assert.rejects(
		stagePortableVersion(installation, other.zipFile, {
			...other.candidate,
			channel: "enterprise",
			enterprise: "example.office",
		}),
		/与清单不符/,
	);
});

test("企业构建号：认 versions/<版本-构建号>/ 的便携安装，更新到更大的构建号，相同或更旧的不收", async (context) => {
	const installed = "0.1.1-2";
	const company = (version) => ({
		...validMarker(version),
		channel: "enterprise",
		enterprise: { name: "示例智能办公", appId: "example.office" },
	});
	const { base, root, running } = await fixture(context, installed);
	await writeFile(join(root, "versions", installed, markerName), JSON.stringify(company(installed)));
	assert.equal(await findPortableInstallation(running, "0.1.1", "enterprise", "example.office"), undefined);
	const installation = await findPortableInstallation(running, installed, "enterprise", "example.office");
	assert.deepEqual(installation, { root, version: installed, channel: "enterprise", appId: "example.office" });

	const rebuilt = "0.1.1-3";
	const { zipFile, candidate } = await release(base, (zip) => zip.file(markerName, JSON.stringify(company(rebuilt))));
	const wanted = { ...candidate, version: rebuilt, channel: "enterprise", enterprise: "example.office" };
	for (const version of ["0.1.1", "0.1.1-2", "0.1.0-9"])
		await assert.rejects(
			stagePortableVersion(installation, zipFile, { ...wanted, version }),
			/更新清单的版本、频道或校验信息无效/,
			version,
		);
	assert.equal(await stagePortableVersion(installation, zipFile, wanted), join(root, "versions", rebuilt));
	assert.equal(await readFile(join(root, "current.txt"), "utf8"), `${installed}\n`, "准备好之前不切换");
});
