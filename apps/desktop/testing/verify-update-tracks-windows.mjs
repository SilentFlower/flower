/**
 * 更新渠道的 Windows 实机验收：稳定版 → 测试版 → 切回稳定版（不退回旧版本）→ 稳定版追上。
 * 用法：<0.0.1 的安装目录> <0.0.2 的更新目录> <0.0.3 的更新目录> <打包时的回环清单地址> <新的证据目录> [Playwright 目录]
 * 三个包都用 package-windows.mjs --qa-source 与 release-windows.mjs 生成；应用只访问本机服务。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

const [rootArg, betaArg, nextArg, source, evidenceArg, tooling] = process.argv.slice(2);
assert(process.platform === "win32" && evidenceArg, "参数为安装目录、两个更新目录、回环清单地址和新的证据目录");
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
const old = { ...beta, version: before, download: `Flower-Desktop-${before}-win32-x64.zip` };
const archives = new Map([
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
	response.writeHead(200, { "content-length": feeds[track].size });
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
const status = (text) => by("desktop-update-feedback").filter({ hasText: text }).waitFor({ timeout: 120_000 });
const pick = (track) => page.locator(`#desktop-update-track input[value="${track}"]`).click();
const kinds = () => by("update-notes-body").locator(".changelog-kind").allInnerTexts();
/** 等弹窗的出现动画放完，截图才是最后的样子。 */
const settled = () =>
	by("update-notes-dialog").evaluate((dialog) =>
		Promise.all(dialog.getAnimations({ subtree: true }).map((animation) => animation.finished)),
	);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时");
	app?.process().kill();
	process.exit(2);
}, 540_000);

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
	await pick("stable");
	await status(`当前版本比稳定版的 ${before} 新`);
	await shot("6-换回稳定版不退回");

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
	console.log("更新渠道：切换、换回不退回、立即退出不误装、稳定版追上、日志与标记，全部通过。");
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
