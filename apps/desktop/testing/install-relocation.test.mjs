import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRelocation, finishRelocation, handOver, movedInstallation } from "../workbench/install-relocation.mjs";

const executable = "Flower Desktop.exe";
const appId = "example.office";
const setupBytes = Buffer.from("安装程序");
const installer = { digest: createHash("sha256").update(setupBytes).digest("hex"), size: setupBytes.length };
const candidate = { version: "1.0.6", setup: installer, installer };

function windowsExecutable() {
	const header = Buffer.alloc(96);
	header.writeUInt16LE(0x5a4d, 0);
	header.writeUInt32LE(64, 60);
	header.writeUInt32LE(0x00004550, 64);
	header.writeUInt16LE(0x8664, 68);
	header.writeUInt16LE(0x020b, 88);
	return header;
}

/** 在一个位置放一份安装，像安装程序装出来的那样。 */
async function place(root, versions, extra = []) {
	for (const version of versions) {
		const path = join(root, "versions", version);
		await mkdir(join(path, "resources"), { recursive: true });
		await writeFile(join(path, executable), windowsExecutable());
		await writeFile(join(path, "resources", "app.asar"), "archive");
		await writeFile(
			join(path, "flower-desktop-build.json"),
			JSON.stringify({
				product: "Flower Desktop",
				platform: "win32-x64",
				channel: "enterprise",
				version,
				enterprise: { name: "示例", appId },
			}),
		);
	}
	for (const name of [executable, "unins000.exe", "unins000.dat", "使用说明.txt", ...extra])
		await writeFile(join(root, name), "MZ");
	await writeFile(join(root, ".flower-desktop-managed"), "flower-desktop-portable-1\n");
	await writeFile(join(root, "current.txt"), `${versions.at(-1)}\n`);
	return { root, version: versions.at(-1), channel: "enterprise", appId };
}

async function fixture(t, name = "示例工作台") {
	const base = await mkdtemp(join(await realpath(tmpdir()), "flower-relocate-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	const programs = join(base, "Programs");
	const directory = join(base, "updates");
	await mkdir(directory);
	const installation = await place(join(programs, name), ["1.0.4", "1.0.5"]);
	const file = join(directory, "setup.exe");
	await writeFile(file, setupBytes);
	const started = [];
	const open = (options = {}) =>
		createRelocation({
			installation,
			programs,
			folder: "officeWork",
			names: ["示例工作台", "示例办公"],
			directory,
			desktopIcon: () => true,
			start(path, args) {
				started.push([path, args]);
				const child = Object.assign(new EventEmitter(), { unref() {} });
				queueMicrotask(() => child.emit("spawn"));
				return child;
			},
			...options,
		});
	return { base, programs, directory, installation, file, started, open, target: join(programs, "officeWork") };
}

test("只搬默认位置、还叫旧产品名的安装；装回旧版、清单没带安装程序、新位置有别的东西时不搬", async (t) => {
	const { base, installation, open, target } = await fixture(t);
	const relocation = open();
	assert.equal(relocation.wants(candidate), true);
	assert.equal(relocation.wants({ version: "1.0.6" }), false);
	assert.equal(relocation.wants({ ...candidate, returning: true }), false);
	assert.equal(open({ names: ["别的名字"] }), undefined);
	assert.equal(open({ installation: { ...installation, root: join(base, "自选位置", "示例工作台") } }), undefined);
	assert.equal(open({ installation: { ...installation, root: target } }), undefined, "已经在新目录");
	await mkdir(target);
	assert.equal(relocation.wants(candidate), true, "空文件夹可以用");
	await writeFile(join(target, "用户的文件.txt"), "");
	assert.equal(relocation.wants(candidate), false);
	await assert.rejects(relocation.install(candidate, "", { restart: true }));
	assert.deepEqual(await readdir(target), ["用户的文件.txt"]);
});

test("启动安装程序：指定新目录，桌面图标照现在的有无，要重启时显示进度并由它打开；文件变了不运行", async (t) => {
	const { base, directory, installation, file, started, open, target } = await fixture(t);
	await open().stage(candidate, file);
	await open().install(candidate, file, { restart: true });
	const common = ["/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", `/DIR=${target}`, `/FROM=${installation.root}`];
	assert.deepEqual(started, [[file, ["/SILENT", ...common, "/MERGETASKS=desktopicon", "/RELAUNCH=1"]]]);
	assert.deepEqual(JSON.parse(await readFile(join(directory, "relocate.json"), "utf8")), {
		version: "1.0.6",
		from: installation.root,
		target,
	});
	const profile = join(base, "隔离资料");
	// 同一版没装成：不再用安装程序，改走平常的更新；下一版再试，上次没装完留下的先清掉。
	await mkdir(join(target, "versions", "1.0.6"), { recursive: true });
	const again = open({ desktopIcon: () => false, profile });
	assert.equal(again.wants(candidate), false);
	const next = { ...candidate, version: "1.0.7" };
	assert.equal(again.wants(next), true);
	await again.install(next, file, { restart: false });
	assert.deepEqual(started[1][1], ["/VERYSILENT", ...common, "/MERGETASKS=!desktopicon", `/PROFILE=${profile}`]);
	await assert.rejects(readdir(target), { code: "ENOENT" });

	await writeFile(file, "被换掉的!!");
	await assert.rejects(open().install({ ...candidate, version: "1.0.8" }, file, { restart: true }));
	assert.equal(started.length, 2);
	assert.equal((await readdir(installation.root)).includes("current.txt"), true, "旧安装一直没动");
});

test("从旧图标打开：装完了转去新的，没装完或没搬过时照常用旧的", async (t) => {
	const { directory, installation, file, open, target } = await fixture(t);
	assert.equal(await movedInstallation(installation, directory), undefined);
	await open().install(candidate, file, { restart: true });
	assert.equal(await movedInstallation(installation, directory), undefined, "还没装");
	const moved = await place(target, ["1.0.6"]);
	await rm(join(target, "current.txt"));
	assert.equal(await movedInstallation(installation, directory), undefined, "启动指针最后才写");
	await writeFile(join(target, "current.txt"), "1.0.6\n");
	assert.deepEqual(await movedInstallation(installation, directory), moved);
	assert.equal(await movedInstallation(moved, directory), undefined, "新安装自己不转");
	assert.equal(await movedInstallation({ ...installation, appId: "other.office" }, directory), undefined);
});

test("装的途中又打开旧应用：新的装好后旧的不再更新自己，也不把新目录当残留删掉", async (t) => {
	const { installation, file, open, target } = await fixture(t);
	await open().install(candidate, file, { restart: true });
	// 旧应用在装完之前打开，那时新目录还不完整。
	await mkdir(join(target, "versions", "1.0.6"), { recursive: true });
	const running = open();
	const next = { ...candidate, version: "1.0.7" };
	assert.equal(await running.moved(), false);
	assert.equal(running.wants(next), true);
	await rm(target, { recursive: true });
	await place(target, ["1.0.6"]);
	assert.equal(await running.moved(), true);
	assert.equal(running.wants(next), false);
	await assert.rejects(running.install(next, file, { restart: true }), /已有其他文件/);
	assert.equal((await readdir(join(target, "versions"))).length, 1);
	assert.equal((await readdir(installation.root)).includes("current.txt"), true);
});

test("新的起不来：旧图标只转一次，再点留在旧的，旧的照常更新，下一版重新搬；新的打开成过就一直转", async (t) => {
	const { directory, installation, file, open, target } = await fixture(t);
	await open().install(candidate, file, { restart: true });
	const moved = await place(target, ["1.0.6"]);
	assert.deepEqual(await handOver(installation, directory), moved);
	assert.equal(await handOver(installation, directory), undefined);
	const old = open();
	assert.equal(await old.moved(), false);
	assert.equal(old.wants(candidate), false, "同一版不再试");
	const next = { ...candidate, version: "1.0.7" };
	assert.equal(old.wants(next), true);

	// 重新搬时不先删：图标已经指向新目录，这次再装不成，要靠它的启动入口退回旧的。
	await writeFile(join(target, "relocated-from.txt"), installation.root);
	await old.install(next, file, { restart: false });
	const kept = await readdir(target);
	assert.deepEqual([kept.includes(executable), kept.includes("relocated-from.txt")], [true, true]);
	assert.equal(await old.moved(), false, "还没覆盖完，读到的是上次那一版");
	assert.equal(open().wants({ ...candidate, version: "1.0.8" }), true, "覆盖到一半断了，再下一版还能搬");
	await writeFile(join(target, "current.txt"), "1.0.6\n");
	await old.install({ ...candidate, version: "1.0.6" }, file, { restart: false });
	assert.deepEqual(await handOver(installation, directory), moved);
	await rm(join(target, "relocated-from.txt"));

	const links = { read: () => undefined };
	const locked = join(target, "relocated-from.txt");
	await mkdir(join(locked, "占用"), { recursive: true });
	const finish = (folders) =>
		finishRelocation({ installation: moved, directory, launcher: join(target, "x.exe"), folders, links });
	await assert.rejects(finish([]), "退路删不掉");
	assert.equal(await handOver(installation, directory), undefined, "退路还在时不算打开过，免得两边来回转");
	await rm(locked, { recursive: true });
	await writeFile(locked, installation.root);
	await assert.rejects(finish([file]), { code: "ENOTDIR" }, "图标文件夹读不出时不当成空的");
	assert.equal((await readdir(installation.root)).includes("current.txt"), true, "旧目录没删");
	assert.equal((await readdir(target)).includes("relocated-from.txt"), false, "打开成了，不用再退回");
	for (let click = 0; click < 2; click++) assert.deepEqual(await handOver(installation, directory), moved);
	assert.equal(await finish([]), true);
});

test("收尾：旧目录的图标都改到新入口，再清掉应用自己的文件，用户放的留下；没有要收的不动", async (t) => {
	const { base, directory, installation, file, open, target } = await fixture(t);
	const old = installation.root;
	const shortcuts = join(base, "TaskBar");
	await mkdir(shortcuts);
	const store = new Map([
		["固定的.lnk", { target: `${old}\\${executable}`, toast: 1 }],
		["某一版.lnk", { target: `${old}\\versions\\1.0.5\\${executable}`.toUpperCase() }],
		["新名字.lnk", { target: `${old}\\officeWork.exe` }],
		["别的程序.lnk", { target: `${old}\\我的工具.exe` }],
		["别处.lnk", { target: `D:\\别处\\${executable}` }],
	]);
	for (const name of [...store.keys(), "不是快捷方式.txt"]) await writeFile(join(shortcuts, name), "");
	const nameOf = (path) => path.slice(shortcuts.length + 1);
	// 任务栏固定的「此电脑」没有目标文件，Electron 读它会抛错；内容里有旧目录名字的才当成自己的。
	const unreadable = new Map([
		["此电脑.lnk", "::{20D04FE0-3AEA-1069-A2D8-08002B30309D}"],
		["坏的.lnk", old],
	]);
	const unread = (name) => writeFile(join(shortcuts, name), Buffer.from(unreadable.get(name), "utf16le"));
	await unread("此电脑.lnk");
	let broken = true;
	const links = {
		read(path) {
			if (unreadable.has(nameOf(path))) throw new Error("Failed to read shortcut link");
			return store.get(nameOf(path));
		},
		update(path, change) {
			if (broken && nameOf(path) === "某一版.lnk") throw new Error("正被占用");
			store.set(nameOf(path), { ...store.get(nameOf(path)), ...change });
		},
	};
	const launcher = join(target, "officeWork.exe");
	const finish = (from = moved) =>
		finishRelocation({ installation: from, directory, launcher, folders: [shortcuts, join(base, "没有")], links });
	const moved = await place(target, ["1.0.6"], ["officeWork.exe"]);
	assert.equal(await finish(), true, "没搬过");
	await rm(target, { recursive: true });
	await open().install(candidate, file, { restart: true });
	await place(target, ["1.0.6"], ["officeWork.exe"]);
	assert.equal(await finish(installation), true, "在旧安装里不收");

	await writeFile(join(old, "我的工具.exe"), "用户放的");
	await assert.rejects(finish(), /占用/);
	assert.equal((await readdir(join(old, "versions"))).length, 2, "图标没改完时不删旧目录");
	broken = false;
	await unread("坏的.lnk");
	await assert.rejects(finish(), /Failed to read/);
	assert.equal((await readdir(join(old, "versions"))).length, 2, "可能是自己的图标读不出时不删旧目录");
	await rm(join(shortcuts, "坏的.lnk"));
	assert.equal(await finish(), true, "读不出「此电脑」不挡清理");
	const now = { target: launcher, cwd: target, icon: launcher, iconIndex: 0 };
	assert.deepEqual(store.get("固定的.lnk"), { ...now, toast: 1 });
	assert.deepEqual([store.get("某一版.lnk"), store.get("新名字.lnk")], [now, now]);
	assert.equal(store.get("别的程序.lnk").target, `${old}\\我的工具.exe`);
	assert.equal(store.get("别处.lnk").target, `D:\\别处\\${executable}`);
	assert.deepEqual(await readdir(old), ["我的工具.exe"]);
	assert.deepEqual((await readdir(directory)).sort(), ["setup.exe"], "搬家记录已清掉");
	assert.equal((await readdir(target)).includes("officeWork.exe"), true);
});
