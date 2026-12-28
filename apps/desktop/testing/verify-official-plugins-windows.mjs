/**
 * Windows 实测官方插件的下载：<EXE> <新的证据目录> <Playwright 目录>。
 * EXE 要是带 resources\flower-dev-package 标记的包（正式包不认 FLOWER_COMPONENTS）。不访问外网：组件由脚本用系统 tar 打好，经本机服务提供。
 * 资料目录带系统代码页以外的字，核对解压不受影响。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [binary, output, tooling] = process.argv.slice(2);
assert(process.platform === "win32" && tooling, "需要 Windows 应用、独立证据目录和 Playwright 路径。");
const evidence = resolve(output);
const profile = join(evidence, "资料 𠮷野家");
await mkdir(evidence);
const { _electron: electron } = createRequire(join(resolve(tooling), "package.json"))("playwright");

const tar = join(process.env.SystemRoot, "System32", "tar.exe");
const archives = new Map();
const components = {};
for (const id of ["office-view", "python"]) {
	const source = join(evidence, "源", id);
	await mkdir(join(source, "程序"), { recursive: true });
	await writeFile(join(source, "run.exe"), id);
	await writeFile(join(source, "程序", "数据.bin"), randomBytes(6 * 1024 * 1024));
	const name = `${id}-1.0.0-win32-x64.tar.gz`;
	execFileSync(tar, ["-czf", join(evidence, name), "-C", source, "."]);
	const bytes = await readFile(join(evidence, name));
	archives.set(`/${name}`, bytes);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const file = { name, size: bytes.length, sha256, disk: 6 * 1024 * 1024, check: { "run.exe": id.length } };
	components[id] = { version: "1.0.0", files: { "win32-x64": file } };
}
let broken = true;
const ranges = [];
const server = createServer(async (request, response) => {
	const body = archives.get(request.url);
	if (broken) return response.writeHead(404).end();
	const from = Number(/bytes=(\d+)-/.exec(request.headers.range ?? "")?.[1] ?? 0);
	if (from) ranges.push(from);
	response.writeHead(
		from ? 206 : 200,
		from ? { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` } : {},
	);
	// 限速，看得到进度。
	for (let at = from; at < body.length && !response.destroyed; at += 128 * 1024) {
		response.write(body.subarray(at, at + 128 * 1024));
		await delay(60);
	}
	response.end();
}).listen(0, "127.0.0.1");
await once(server, "listening");
const catalog = join(evidence, "components.json");
await writeFile(catalog, JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}/`, components }));

let application;
let page;
const watchdog = globalThis.setTimeout(() => {
	application?.process().kill();
	process.exit(2);
}, 80_000);

async function boot() {
	application = await electron.launch({
		executablePath: resolve(binary),
		args: [`--user-data-dir=${profile}`],
		env: { ...process.env, FLOWER_COMPONENTS: catalog },
	});
	page = await application.firstWindow();
	page.setDefaultTimeout(8_000);
	page.on("pageerror", (error) => console.error("页面报错", error));
	page.on(
		"console",
		(message) => ["error", "warning"].includes(message.type()) && console.error("控制台", message.text()),
	);
	await application.evaluate(({ app, BrowserWindow }, wanted) => {
		if (app.getPath("userData").toLowerCase() !== wanted.toLowerCase()) throw new Error("验收资料路径不符");
		BrowserWindow.getAllWindows()[0].setContentSize(1180, 790);
	}, profile);
	await page.locator("#new-session:not(:disabled)").waitFor();
	await page.locator("#theme-open").click();
	await page.locator('#sidebar-settings [data-setting="plugins"]').click();
	await page.locator('#plugins-official [data-plugin="flower-office"]').waitFor();
}
const card = () => page.locator('#plugins-official [data-plugin="flower-office"]');
const hint = (text) => card().locator(".settings-row-hint", { hasText: text }).waitFor();
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });

try {
	await boot();
	await hint("未启用，启用后下载约 12 MB");
	await shot("1-未启用");
	await card().locator(".switch").click();
	await hint("没有下载好：下载地址上没有这个文件");
	await shot("2-下载失败");
	broken = false;
	await card().getByRole("button", { name: "重新下载" }).click();
	// 进度每半秒推一次，具体停在哪个数不固定。
	await hint(/正在下载 [2-5] MB \/ 12 MB/);
	await shot("3-下载中");
	// 下到一半停用再启用，从断开处继续。
	await card().locator(".switch").click();
	await hint("未启用，启用后下载约");
	await card().locator(".switch").click();
	await hint("已启用 · 转图片 1.0.0 · Python 1.0.0");
	assert.equal(ranges.length, 1, "应从断开处继续一次");
	await shot("4-已启用");
	const folder = join(profile, "components");
	assert.deepEqual((await readdir(folder)).sort(), ["office-view-1.0.0", "python-1.0.0", "skills"]);
	for (const id of ["office-view", "python"])
		assert.deepEqual(
			await readFile(join(folder, `${id}-1.0.0`, "程序", "数据.bin")),
			await readFile(join(evidence, "源", id, "程序", "数据.bin")),
		);
	await application.close();
	await boot();
	await hint("已启用 · 转图片 1.0.0 · Python 1.0.0");
	await card().locator(".switch").click();
	await hint("已停用，下载的文件占用 12 MB。");
	await shot("5-已停用");
	await card().getByRole("button", { name: "删除已下载的文件" }).click();
	await hint("未启用，启用后下载约 12 MB");
	assert.deepEqual(await readdir(folder), ["skills"]);
	console.log("官方插件：失败重试、进度、停用续传、中文与生僻字目录、重启保留、删除，全部通过。");
} catch (error) {
	await shot("失败现场").catch(() => {});
	console.error(error);
	process.exitCode = 1;
} finally {
	clearTimeout(watchdog);
	await application?.close().catch(() => {});
	server.closeAllConnections();
	server.close();
}
