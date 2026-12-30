/**
 * 更新渠道的 Windows 实机验收：稳定版 → 测试版 → 换回稳定版（确认后下载，没重启时仍可装回）→ 再升测试版 → 稳定版追上；
 * 另核对装回的稳定版起不来时，启动器自己换回测试版并说明原因。
 * 用法：<0.0.1 的安装目录> <0.0.1 的更新目录> <0.0.2 的更新目录> <0.0.3 的更新目录> <打包时的回环清单地址> <新的证据目录> [Playwright 目录]
 * 三个包都用 package-windows.mjs --qa-source 与 release-windows.mjs 生成；0.0.1 用当前稳定版的源码打，才测得到已经装出去的
 * 启动器和旧版读新版的资料。应用只访问本机服务。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

const [rootArg, oldArg, betaArg, nextArg, source, evidenceArg, tooling] = process.argv.slice(2);
assert(process.platform === "win32" && evidenceArg, "参数为安装目录、三个更新目录、回环清单地址和新的证据目录");
const { _electron: electron } = createRequire(tooling ? join(resolve(tooling), "package.json") : import.meta.url)(
	tooling ? "playwright" : "playwright-core",
);
const origin = new URL(source);
const root = resolve(rootArg);
const evidence = resolve(evidenceArg);
await mkdir(evidence);
const feedOf = async (folder) =>
	JSON.parse(await readFile(join(resolve(folder), "flower-desktop-update.json"), "utf8"));
const beta = await feedOf(betaArg);
const next = await feedOf(nextArg);
const before = (await readFile(join(root, "current.txt"), "utf8")).trim();
const old = await feedOf(oldArg);
assert.equal(old.version, before, "安装目录与第一个更新目录要是同一版");
const archives = new Map([
	[old.download, join(resolve(oldArg), old.download)],
	[beta.download, join(resolve(betaArg), beta.download)],
	[next.download, join(resolve(nextArg), next.download)],
]);
const notes = {
	[before]: "2026-12-28\n改进\n起点：这是最早的稳定版",
	[beta.version]:
		"2027-01-02\n新功能\n更新渠道：可以在稳定版和测试版之间切换\n更新日志：按新功能、改进、修复分组\n仅测试版\n启动：修好上一个测试版的闪退",
	[next.version]: "2027-01-05\n修复\n删除：WSL 里的文件可以从右栏删除了\n改进\n诊断：导出时可以带上对话",
};
let feeds = { stable: old, beta };
let stableVersions = new Set([before]);
const online = [before, beta.version];
const requests = [];
const server = createServer(async (request, response) => {
	requests.push(request.url);
	const track = request.url.startsWith("/beta/") ? "beta" : "stable";
	const name = request.url.split("/").at(-1);
	if (name === "flower-desktop-changelog.json")
		return response.end(
			JSON.stringify({
				product: "Flower Desktop",
				versions: online.map((version) => ({
					version,
					date: notes[version].slice(0, 10),
					stable: stableVersions.has(version),
					notes: notes[version],
				})),
			}),
		);
	if (name === "flower-desktop-update.json") return response.end(JSON.stringify(feeds[track]));
	if (!archives.has(name)) return response.writeHead(404).end();
	const { size } = [old, beta, next].find(({ download }) => download === name);
	response.writeHead(200, { "content-length": size });
	await pipeline(createReadStream(archives.get(name)), response).catch(() => response.destroy());
});
const zips = () => requests.filter((url) => url.endsWith(".zip"));
const profile = await mkdtemp(join(tmpdir(), "flower-tracks-"));
const current = async () => (await readFile(join(root, "current.txt"), "utf8")).trim();
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
async function until(check, message, ms = 60_000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(message);
		await delay(100);
	}
}
const update = () => page.evaluate(() => window.flower.desktopUpdateState());
async function boot(version) {
	app = await electron.launch({
		executablePath: join(root, "versions", version, "Flower Desktop.exe"),
		args: [`--user-data-dir=${profile}`],
		chromiumSandbox: true,
		timeout: 45_000,
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	page.on("pageerror", (error) => console.error("页面错误", error));
	await until(async () => (await page.evaluate(() => window.flower?.state()))?.ready, `${version} 的工作台未就绪`);
	await by("theme-open").click();
	await by("settings-update").click();
	await by("desktop-update-version")
		.filter({ hasText: `Flower Desktop ${version}` })
		.waitFor();
}
async function quit() {
	const closed = app.waitForEvent("close", { timeout: 65_000 });
	await app.evaluate(({ app }) => setImmediate(() => app.quit()));
	await closed;
	app = undefined;
}
/** 从这个安装目录启动、用这份资料的主进程（不含子进程）。@returns {{pid: number, path: string}[]} 进程 */
function running() {
	const script =
		"Get-CimInstance Win32_Process -Filter \"Name='Flower Desktop.exe'\" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
	const text = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8" }).trim();
	return (text ? [JSON.parse(text)].flat() : [])
		.filter(
			({ ExecutablePath: path, CommandLine: line }) =>
				path?.toLowerCase().startsWith(join(root, "versions").toLowerCase()) &&
				// 系统给的临时目录可能是 8.3 短路径，应用重启时展开成长路径：按目录名认。
				line?.includes(basename(profile)) &&
				!line.includes("--type="),
		)
		.map(({ ProcessId: pid, ExecutablePath: path }) => ({ pid, path }));
}
/** 等应用自己重新打开成某一版，再结束它，交还给 Playwright 打开。@param {string} version 版本 */
async function reopened(version) {
	const path = join(root, "versions", version, "Flower Desktop.exe").toLowerCase();
	const found = await until(() => running().find((item) => item.path.toLowerCase() === path), `没有自己打开 ${version}`);
	// 让它启动完、资料写稳再结束；只结束刚核对过路径与资料目录的这一个。
	await delay(6000);
	assert.deepEqual(
		running().map((item) => item.pid),
		[found.pid],
		"只有这一版在运行，没有退出",
	);
	execFileSync("taskkill", ["/PID", String(found.pid), "/T", "/F"], { stdio: "ignore" });
	await until(() => running().length === 0, "没有结束");
}
const status = (text) => by("desktop-update-feedback").filter({ hasText: text }).waitFor({ timeout: 120_000 });
const pick = (track) => page.locator(`#desktop-update-track input[value="${track}"]`).click();
const kinds = () => by("update-notes-body").locator(".changelog-kind").allInnerTexts();
/** 等弹窗的出现动画放完，截图才是最后的样子。 */
const settled = (id = "update-notes-dialog") =>
	by(id).evaluate((dialog) =>
		Promise.all(dialog.getAnimations({ subtree: true }).map((animation) => animation.finished)),
	);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时");
	app?.process().kill();
	process.exit(2);
}, 1_200_000);

try {
	server.listen(Number(origin.port), origin.hostname);
	await once(server, "listening");
	await boot(before);
	await status("当前已是最新的稳定版");
	await by("desktop-update-history-list").getByText("起点").waitFor();
	assert.equal(await by("desktop-update-beta").isVisible(), false);
	await shot("1-稳定版");

	// 换到测试版：先问，取消不变；确认后立即检查并下载。
	await pick("beta");
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal((await update()).track, "stable");
	assert.equal(await page.locator('#desktop-update-track input[value="stable"]').isChecked(), true);
	await pick("beta");
	await shot("2-换到测试版确认");
	await by("confirm-dialog").getByRole("button", { name: "换到测试版", exact: true }).click();
	await by("desktop-update-restart").waitFor({ timeout: 180_000 });
	assert.equal(await by("desktop-update-release").innerText(), `新版本 ${beta.version}`);
	await by("desktop-update-notes").getByText("更新渠道").waitFor();
	await shot("3-测试版就绪");
	await by("desktop-update-notes-open").click();
	assert.deepEqual(await kinds(), ["新功能", "仅测试版"]);
	await settled();
	await shot("4-测试版日志");
	await by("update-notes-dialog").getByRole("button", { name: "关闭", exact: true }).click();

	// 已安排退出时更新，再换回稳定版并立刻退出：不能装上测试版。
	await by("desktop-update-schedule").click();
	await until(async () => (await update()).scheduled, "没有安排退出时更新");
	await pick("stable");
	await quit();
	await delay(3000);
	assert.equal(await current(), before, "换回稳定版后退出，不能装上测试版");
	await boot(before);
	assert.equal((await update()).track, "stable", "渠道选择重启后保留");
	console.log("换回稳定版后立即退出：没有装上测试版");

	// 再换到测试版：同一个包已在本机，不重新下载。
	const downloaded = zips().length;
	await pick("beta");
	await by("confirm-dialog").getByRole("button", { name: "换到测试版", exact: true }).click();
	await by("desktop-update-restart").waitFor({ timeout: 180_000 });
	console.log(`再次换到测试版时下载次数：${zips().length - downloaded}`);
	await by("desktop-update-schedule").click();
	await until(async () => (await update()).scheduled, "没有安排退出时更新");
	await quit();
	await until(async () => (await current()) === beta.version, "测试版没有装上");

	await boot(beta.version);
	await by("desktop-update-beta").waitFor();
	assert.equal((await by("theme-open").innerText()).includes("测试版"), true, "侧栏版本号带测试版");
	await status("当前已是最新的测试版");
	await by("update-reminder-title")
		.filter({ hasText: `已更新到 ${beta.version}` })
		.waitFor({ state: "attached" });
	await shot("5-装上测试版");
	await page.evaluate(() => window.flower.saveCompaction(true, 60));
	const answer = (name) => by("confirm-dialog").getByRole("button", { name, exact: true }).click();
	const ready = () => by("desktop-update-restart").filter({ hasText: "重启并装回" }).waitFor({ timeout: 180_000 });
	/** 点「重启并装回」，等这个窗口关掉。 */
	const restartBack = async () => {
		const closed = app.waitForEvent("close", { timeout: 65_000 });
		await by("desktop-update-restart").click();
		await closed;
		app = undefined;
	};
	/** 用着更新的测试版时点「稳定版」。要等页面知道稳定版比它低，才会先问再装回。 */
	const pickStable = async () => {
		await page.locator(".update-track-latest", { hasText: `最新 ${before}` }).waitFor();
		await pick("stable");
		await settled("confirm-dialog");
	};

	// 点「稳定版」先问：取消时渠道不变、不下载；确认后下载更低的版本，由用户再点重启。
	await pickStable();
	await shot("6-换回稳定版确认");
	const fetched = zips().length;
	await answer("取消");
	await delay(500);
	assert.deepEqual([(await update()).track, zips().length], ["beta", fetched], "取消后仍是测试版渠道，不下载");
	await pickStable();
	await answer("换回稳定版");
	await ready();
	assert.equal((await update()).track, "stable");
	assert.equal(await by("desktop-update-schedule").isVisible(), false, "不能等退出时再装");
	assert.equal(await by("desktop-update-candidate").isVisible(), false);
	await shot("6a-稳定版已备好");
	// 备好了但主动退出：不换版。再打开时渠道是稳定版、程序仍是测试版，写明并给「装回稳定版」。
	await quit();
	await delay(2000);
	assert.equal(await current(), beta.version, "主动退出不会顺带装回");
	await boot(beta.version);
	await status(`现在仍是测试版 ${beta.version}，稳定版是 ${before}`);
	const back = () => by("desktop-update-return");
	assert.equal(await back().innerText(), `装回稳定版 ${before}`);
	await shot("6b-没重启时仍可装回");
	await back().click();
	await answer("装回稳定版");
	await ready();
	await restartBack();
	const pointer = async (name) => (await readFile(join(root, name), "utf8")).trim();
	await reopened(before);
	assert.deepEqual([await current(), await pointer("previous.txt")], [before, beta.version]);
	await boot(before);
	await status("当前已是最新的稳定版");
	assert.equal((await update()).track, "stable");
	const kept = await page.evaluate(async () => (await window.flower.state()).compaction);
	assert.deepEqual(kept, { auto: true, threshold: 60 }, "测试版里改的设置还在");
	await shot("6c-已装回稳定版");
	console.log("装回稳定版：确认、下载、重启、指针与资料都对");

	// 再升到测试版：装回不影响以后换渠道。
	const upgrade = async () => {
		await pick("beta");
		await by("confirm-dialog").getByRole("button", { name: "换到测试版", exact: true }).click();
		await by("desktop-update-restart").waitFor({ timeout: 180_000 });
		await by("desktop-update-schedule").click();
		await until(async () => (await update()).scheduled, "没有安排退出时更新");
		await quit();
		await until(async () => (await current()) === beta.version, "测试版没有装上");
	};
	await upgrade();

	// 装回的稳定版打不开：启动器按上一版换回测试版，更新页留着原因。
	await boot(beta.version);
	await pickStable();
	await answer("换回稳定版");
	await ready();
	await restartBack();
	await reopened(before);
	const asar = join(root, "versions", before, "resources", "app.asar");
	await rename(asar, `${asar}.bak`);
	spawn(join(root, "Flower Desktop.exe"), [`--user-data-dir=${profile}`], { detached: true, stdio: "ignore" }).unref();
	await reopened(beta.version);
	assert.equal(await current(), beta.version, "启动器换回测试版");
	await rename(`${asar}.bak`, asar);
	console.log("稳定版起不来：启动器自己换回测试版");
	// 原因文件已被刚才那次启动读走，这里照样写一份，看页面在自动检查以后还留着它。
	await writeFile(join(root, "last-update-error.txt"), "当前版本启动失败，已恢复上一版。");
	await boot(beta.version);
	await until(async () => (await update()).checkedAt, "没有自动检查");
	await status(`上次换版没成功：当前版本启动失败，已恢复上一版。现在仍是测试版 ${beta.version}`);
	assert.equal(await back().isVisible(), true, "可以再试一次");
	await shot("6d-换回后说明原因");

	// 稳定版追上：转正的版本带合并说明。
	online.push(next.version);
	stableVersions = new Set([before, next.version]);
	feeds = { stable: { ...next, notes: "" }, beta: next };
	await by("desktop-update-check").click();
	await by("desktop-update-restart").waitFor({ timeout: 180_000 });
	await by("desktop-update-notes-open").click();
	assert.deepEqual(await kinds(), ["改进", "修复"]);
	await settled();
	await shot("7-稳定版日志");
	await page.emulateMedia({ colorScheme: "dark" });
	await by("update-notes-dialog").getByRole("button", { name: "关闭", exact: true }).click();
	await by("desktop-update-schedule").click();
	await until(async () => (await update()).scheduled, "没有安排退出时更新");
	await quit();
	await until(async () => (await current()) === next.version, "稳定版没有装上");
	await boot(next.version);
	await status("当前已是最新的稳定版");
	assert.equal(await by("desktop-update-beta").isVisible(), false);
	// 从提醒卡看这次更新的内容；窄窗与深色没有横向溢出。
	await page.evaluate(() => {
		document.documentElement.dataset.scheme = "dark";
	});
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await delay(400);
	assert.equal(
		await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
		true,
	);
	await shot("8-稳定版追上-深色窄窗");
	await by("desktop-update-history-list").locator("button").first().click();
	await settled();
	await shot("9-历史日志-深色窄窗");
	console.log("更新渠道：切换、立即退出不误装、装回稳定版、起不来自动换回、稳定版追上、日志与标记，全部通过。");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	globalThis.clearTimeout(watchdog);
	await app?.close().catch(() => {});
	server.closeAllConnections();
	server.close();
	await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
}
