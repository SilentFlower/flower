/**
 * 快捷方式的 Windows 实机验收：退出时把旧名字改成现在的产品名，把指向某一版程序的改回启动入口，通知要用的标识保留。
 * 用法：<企业包的安装目录，策略里要有 product.formerNames> [Playwright 目录]
 * 桌面与开始菜单换成临时目录，不碰这台电脑真正的快捷方式；资料也是临时的。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [rootArg, tooling] = process.argv.slice(2);
assert(process.platform === "win32" && rootArg, "参数为企业包的安装目录");
const { _electron: electron } = createRequire(tooling ? join(resolve(tooling), "package.json") : import.meta.url)(
	tooling ? "playwright" : "playwright-core",
);
const root = resolve(rootArg);
const version = (await readFile(join(root, "current.txt"), "utf8")).trim();
const executable = join(root, "versions", version, "Flower Desktop.exe");
const launcher = join(root, "Flower Desktop.exe");
const { product } = JSON.parse(await readFile(join(root, "versions", version, "resources", "enterprise.json"), "utf8"));
const [former] = product.formerNames;
const temporary = await mkdtemp(join(tmpdir(), "flower-shortcuts-"));
const desktop = join(temporary, "desktop");
const programs = join(temporary, "appdata", "Microsoft", "Windows", "Start Menu", "Programs");
await Promise.all([mkdir(desktop), mkdir(programs, { recursive: true })]);
const launch = () =>
	electron.launch({
		executablePath: executable,
		args: [`--user-data-dir=${join(temporary, "profile")}`],
		chromiumSandbox: true,
		timeout: 45_000,
	});
const identity = { appUserModelId: product.appId, toastActivatorClsid: "{0E1B2F6C-3A54-4B7E-9C0D-5D6F7A8B9C01}" };
const made = [
	{ path: join(desktop, `${former}.lnk`), options: { target: launcher, cwd: root, ...identity } },
	{ path: join(programs, `${former}.lnk`), options: { target: executable, ...identity } },
	{ path: join(desktop, "别的程序.lnk"), options: { target: process.execPath } },
];

let app;
try {
	app = await launch();
	await app.firstWindow();
	await app.evaluate(
		({ app: main, shell }, { links, folders }) => {
			main.setPath("desktop", folders.desktop);
			main.setPath("appData", folders.appData);
			for (const { path, options } of links)
				if (!shell.writeShortcutLink(path, "create", options)) throw new Error(`没有建成 ${path}`);
		},
		{ links: made, folders: { desktop, appData: join(temporary, "appdata") } },
	);
	const closed = app.waitForEvent("close", { timeout: 65_000 });
	await app.evaluate(({ app: main }) => setImmediate(() => main.quit()));
	await closed;

	assert.deepEqual((await readdir(desktop)).sort(), [`${product.name}.lnk`, "别的程序.lnk"].sort());
	assert.deepEqual(await readdir(programs), [`${product.name}.lnk`]);
	app = await launch();
	await app.firstWindow();
	const read = (path) => app.evaluate(({ shell }, file) => shell.readShortcutLink(file), path);
	for (const folder of [desktop, programs]) {
		const link = await read(join(folder, `${product.name}.lnk`));
		assert.equal(link.target.toLowerCase(), launcher.toLowerCase());
		assert.equal(link.cwd.toLowerCase(), root.toLowerCase());
		assert.deepEqual([link.appUserModelId, link.toastActivatorClsid.toUpperCase()], Object.values(identity));
	}
	assert.equal((await read(made[2].path)).target.toLowerCase(), process.execPath.toLowerCase());
	console.log("快捷方式：旧名字改成现在的产品名，指向某一版的改回启动入口，标识保留，别的程序不动，全部通过。");
} finally {
	await app?.close().catch(() => {});
	await rm(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
}
