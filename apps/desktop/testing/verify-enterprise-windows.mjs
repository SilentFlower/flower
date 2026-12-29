import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chooseFolder } from "./workspace-chip.mjs";

// 企业安装包验收（企业扩展底座第 2 步）。企业载荷由 package:enterprise 组合（策略带演示登录与本机 https 更新地址），
// 再经 release:windows 出受管理安装目录（旧版）与更新目录（新版）。依次验收：
// 1. 身份：可执行文件的产品名与图标换成企业的；企业版与开源版用各自的资料目录同时运行，窗口标题各是各的，策略停用的内置功能没有入口；
//    不带 --user-data-dir 时资料目录是 appData/<userDataName>（验完删掉，事先已存在则跳过）。
// 2. 登录：首次显示登录界面、未初始化；登录后开放、侧栏显示用户；右栏网页在退出登录时隐藏、重新登录后回来；
//    重启后静默登录；有效期调成 2 分钟且刷新失败时到期回到登录界面。
// 3. 阻断页：必装的登录扩展主进程入口抛错时停在阻断页，能导出诊断；修好后「重试」恢复。
// 4. 企业更新：别的企业的清单按无效报错、不下载；换成本企业的清单后下载、退出时安装，新版本仍是企业版，显示完整版本。
//    新版可以用同一开源载荷再打一次，只把企业版本加大（package:enterprise --release 1.0.0-beta.2）。
// 全程没有页面错误与页面安全策略报错。改动过的扩展入口在 finally 里还原。
// 用法：verify-enterprise-windows.mjs <企业受管理安装目录> <企业新版更新目录> <开源候选 EXE> <新证据目录> <Playwright> <证书目录>
const [rootArg, updatesArg, openArg, evidenceArg, toolingArg, certArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && certArg,
	"用法：verify-enterprise-windows.mjs <企业受管理安装目录> <企业新版更新目录> <开源候选 EXE> <新证据目录> <Playwright> <证书目录>",
);
const root = resolve(rootArg);
const updates = resolve(updatesArg);
const openExe = resolve(openArg);
const evidence = resolve(evidenceArg);
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
const current = async () => (await readFile(join(root, "current.txt"), "utf8")).trim();
const before = await current();
const versionDir = (version) => join(root, "versions", version);
const enterpriseExe = (version) => join(versionDir(version), "Flower Desktop.exe");
const policy = JSON.parse(await readFile(join(versionDir(before), "resources", "enterprise.json"), "utf8"));
const feedBytes = await readFile(join(updates, "flower-desktop-update.json"));
const feed = JSON.parse(feedBytes);
assert.equal(feed.channel, "enterprise");
assert.equal(feed.enterprise, policy.product.appId);
assert.notEqual(feed.version, before);
const manifestUrl = new URL(policy.update.manifestUrl);
assert(manifestUrl.protocol === "https:" && manifestUrl.hostname === "127.0.0.1" && manifestUrl.port);
assert.equal(policy.login?.extension, "login-demo");
const loginMain = join(versionDir(before), "resources", "extensions", "login-demo", "main.mjs");
const loginSource = await readFile(loginMain, "utf8");
const defaultProfile = join(process.env.APPDATA, policy.product.userDataName);
const defaultProfileExisted = await access(defaultProfile).then(
	() => true,
	() => false,
);
await mkdir(evidence);
const workspace = join(evidence, "企业资料");
await mkdir(workspace);
await writeFile(join(workspace, "README.md"), "# 企业资料\n");

const errors = [];
const blocked = [];
const requests = [];
// 先给别的企业的清单：企业版不认；之后换成本企业的。
let manifest = Buffer.from(JSON.stringify({ ...feed, enterprise: "other.office" }));
const updateServer = createHttps(
	{ key: readFileSync(join(certArg, "key.pem")), cert: readFileSync(join(certArg, "cert.pem")) },
	(req, res) => {
		requests.push(req.url);
		if (req.url === manifestUrl.pathname) return res.writeHead(200, { "content-type": "application/json" }).end(manifest);
		if (req.url !== `/${feed.download}`) return res.writeHead(404).end();
		res.writeHead(200, { "content-type": "application/zip", "content-length": feed.size });
		createReadStream(join(updates, feed.download)).pipe(res);
	},
);
// 右栏网页（普通 http，免得自签证书挡住内置浏览器）。
const webServer = createHttp((_req, res) =>
	res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<title>企业网页</title><h1>企业网页</h1>"),
);
const launched = new Set();
const watchdog = globalThis.setTimeout(
	() => {
		console.error("企业安装包验收超时，看门狗结束进程");
		for (const app of launched) app.process().kill();
		// 看门狗直接退出进程，finally 不会执行：同步还原改过的扩展入口。
		writeFileSync(loginMain, loginSource);
		process.exit(2);
	},
	15 * 60 * 1000,
);

async function until(check, description, timeout = 20000) {
	const end = Date.now() + timeout;
	let last;
	do {
		try {
			last = await check();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await setTimeout(100);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}（最后一次：${last?.message ?? JSON.stringify(last)}）`);
}

/**
 * 启动一个实例，记录页面错误与安全策略报错。
 * @param {string} executablePath 程序 @param {string | undefined} profile 资料目录（不给时用程序自己的）
 * @returns {Promise<{app: object, page: object}>} 实例
 */
async function launch(executablePath, profile) {
	const app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 45_000,
		// 本机 https 更新服务用自签证书。
		args: [
			...(profile ? [`--user-data-dir=${profile}`] : []),
			"--force-device-scale-factor=1",
			"--ignore-certificate-errors",
		],
	});
	launched.add(app);
	// 命令行开关之外再放行一次本机自签证书：更新检查经 Electron 网络栈，只认 127.0.0.1。
	await app.evaluate(({ session }) =>
		session.defaultSession.setCertificateVerifyProc((request, callback) =>
			callback(request.hostname === "127.0.0.1" ? 0 : -3),
		),
	);
	const page = await app.firstWindow();
	page.setDefaultTimeout(20000);
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error" && /Content Security Policy|Refused to/i.test(message.text()))
			blocked.push(message.text());
	});
	return { app, page };
}
async function close(instance) {
	if (!instance) return;
	const closed = await Promise.race([instance.app.close().then(() => true), setTimeout(10000, false)]).catch(
		() => false,
	);
	if (!closed) instance.app.process().kill();
	launched.delete(instance.app);
}
const shot = async (page, name) => {
	await setTimeout(400);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	console.log(`截图：${name}`);
};
const stateOf = (page) => page.evaluate(() => window.flower.state());
const gateOf = (page) => page.evaluate(() => window.flower.gate.state());
const loginForm = (page) => page.locator("#gate-login .login-demo-form");
/** 在登录界面登录。@param {object} page 页面 @param {string} name 用户名 */
async function signIn(page, name) {
	await until(() => loginForm(page).isVisible(), "登录界面");
	await loginForm(page).getByLabel("用户名").fill(name);
	await loginForm(page).getByRole("button", { name: "登录", exact: true }).click();
	await until(async () => (await gateOf(page)).state === "open", "登录后开放");
	await until(async () => (await stateOf(page)).ready, "登录后初始化");
	await until(async () => !(await page.locator("#gate").evaluate((node) => node.open)), "遮罩撤下");
}
/** 经侧栏底部的用户菜单退出登录。@param {object} page 页面 */
async function signOut(page) {
	await page.locator("#sidebar-user").click();
	await page.getByRole("menuitem", { name: "退出登录" }).click();
	await until(() => loginForm(page).isVisible(), "退出后回到登录界面");
}
const nativeViews = (app) =>
	app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()[0].contentView.children.map((view) => ({
			visible: view.getVisible(),
			url: view.webContents?.getURL() ?? "",
		})),
	);

let enterprise;
let open;
try {
	updateServer.listen(Number(manifestUrl.port), manifestUrl.hostname);
	webServer.listen(0, "127.0.0.1");
	await Promise.all([once(updateServer, "listening"), once(webServer, "listening")]);
	const web = `http://127.0.0.1:${webServer.address().port}/`;

	// 1. 身份：产品名与图标；与开源版同时运行。
	const productName = (exe) =>
		execFileSync(
			"powershell",
			[
				"-NoProfile",
				"-Command",
				`[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Item -LiteralPath '${exe}').VersionInfo.ProductName`,
			],
			{ encoding: "utf8" },
		).trim();
	assert.equal(productName(enterpriseExe(before)), policy.product.name);
	assert.notEqual(productName(openExe), policy.product.name);
	const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
	assert.notEqual(
		digest(join(versionDir(before), "resources", "flower.ico")),
		digest(join(dirname(openExe), "resources", "flower.ico")),
		"企业图标",
	);
	enterprise = await launch(enterpriseExe(before), join(evidence, "enterprise-profile"));
	open = await launch(openExe, join(evidence, "open-profile"));
	await until(async () => (await stateOf(open.page)).ready, "开源版就绪");
	await until(() => loginForm(enterprise.page).isVisible(), "企业版显示登录界面");
	assert.equal(await enterprise.page.title(), policy.product.name);
	assert.equal(await open.page.title(), "Flower Desktop");
	assert.equal((await stateOf(enterprise.page)).ready, false, "未登录时不初始化");
	await shot(enterprise.page, "01-login");
	await shot(open.page, "01-open-source-alongside");

	// 2. 登录、右栏网页随关卡隐藏与恢复、侧栏用户。
	await signIn(enterprise.page, "张三");
	assert.equal(await enterprise.page.locator("#sidebar-user-name").innerText(), "张三");
	await shot(enterprise.page, "02-signed-in");
	assert.equal((await stateOf(open.page)).ready, true, "开源版不受影响");
	// 策略强制停用的内置功能（用量）没有入口，开源版照常有。
	const usageEntry = (target) => target.locator('#sidebar-settings [data-setting="usage"]').count();
	assert.deepEqual([await usageEntry(enterprise.page), await usageEntry(open.page)], [0, 1]);
	await close(open);
	open = undefined;
	const { app, page } = enterprise;
	await app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, workspace);
	await chooseFolder(page);
	if (!(await page.locator("#workspace-panel").isVisible())) await page.locator("#workspace-panel-toggle").click();
	await page.locator("#panel-browser").click();
	await page.locator("#native-browser-address").fill(web);
	await page.locator("#native-browser-address").press("Enter");
	await until(async () => (await nativeViews(app)).some((view) => view.visible && view.url === web), "右栏网页显示");
	await signOut(page);
	await until(async () => (await nativeViews(app)).every((view) => !view.visible), "关卡期间网页隐藏");
	await shot(page, "03-signed-out");
	await signIn(page, "张三");
	await until(
		async () => (await nativeViews(app)).some((view) => view.visible && view.url === web),
		"重新登录后网页回来",
	);

	// 重启后静默登录：不用再输入。
	await close(enterprise);
	enterprise = await launch(enterpriseExe(before), join(evidence, "enterprise-profile"));
	await until(async () => (await stateOf(enterprise.page)).ready, "静默登录后初始化");
	assert.equal((await gateOf(enterprise.page)).user.name, "张三");
	await shot(enterprise.page, "04-silent");

	// 有效期 2 分钟且刷新失败：到期回到登录界面。
	// 要求登录时设置行隐藏、「设置」在员工菜单里（侧栏底部合成一行）。
	const openSetting = async (target, id) => {
		if (!(await target.locator("#sidebar-settings").isVisible())) {
			assert.equal(await target.locator("#theme-open").isVisible(), false, "登录后设置行并入员工行");
			await target.locator("#sidebar-user").click();
			await target.getByRole("menuitem", { name: "设置" }).click();
		}
		await target.locator(`#sidebar-settings [data-setting="${id}"]`).click();
	};
	const demoSettings = (target) => target.evaluate(() => window.flower.extensions.invoke("login-demo", "settings", []));
	const settingsPage = enterprise.page.locator("#management-page");
	await openSetting(enterprise.page, "login-demo");
	assert.equal(await settingsPage.getByText("张三", { exact: true }).count(), 1, "设置页显示当前用户");
	await settingsPage.getByLabel("令牌有效期").selectOption("2");
	await settingsPage.getByLabel("模拟刷新失败").check();
	await until(
		async () => JSON.stringify(await demoSettings(enterprise.page)) === '{"lifetime":2,"failRefresh":true}',
		"设置已保存",
	);
	await enterprise.page.locator("#settings-close-dialog").click();
	await signOut(enterprise.page);
	await signIn(enterprise.page, "张三");
	const expiresAt = (await enterprise.app.evaluate(() => Date.now())) + 2 * 60_000;
	await until(() => loginForm(enterprise.page).isVisible(), "到期回到登录界面", 170_000);
	assert.ok(Date.now() >= expiresAt - 5000, "到期之前不应回到登录界面");
	await shot(enterprise.page, "05-expired");
	await signIn(enterprise.page, "张三");
	await openSetting(enterprise.page, "login-demo");
	await settingsPage.getByLabel("令牌有效期").selectOption("30");
	await settingsPage.getByLabel("模拟刷新失败").uncheck();
	await until(
		async () => JSON.stringify(await demoSettings(enterprise.page)) === '{"lifetime":30,"failRefresh":false}',
		"设置还原",
	);
	await close(enterprise);

	// 3. 阻断页：必装的登录扩展入口抛错。
	await writeFile(loginMain, 'export function activate() { throw new Error("验收：缺少配置"); }\n');
	enterprise = await launch(enterpriseExe(before), join(evidence, "enterprise-profile"));
	const title = enterprise.page.locator("#gate-title");
	await until(async () => /企业组件 「演示登录」 未能加载/.test(await title.innerText()), "阻断页");
	assert.match(await enterprise.page.locator("#gate-problems").innerText(), /主进程部分：验收：缺少配置/);
	assert.equal((await stateOf(enterprise.page)).ready, false);
	await shot(enterprise.page, "06-blocked");
	const diagnostics = join(evidence, "阻断时的诊断.txt");
	await enterprise.app.evaluate(({ dialog }, path) => {
		dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
	}, diagnostics);
	await enterprise.page.locator("#gate-export").click();
	await until(async () => /已导出到/.test(await enterprise.page.locator("#gate-feedback").innerText()), "诊断已导出");
	const exported = await readFile(diagnostics, "utf8");
	assert.match(exported, new RegExp(`^${policy.product.name} 诊断信息`));
	assert.match(exported, /工作台尚未初始化：企业组件未能加载/);
	await writeFile(loginMain, loginSource);
	await enterprise.page.locator("#gate-retry").click();
	await until(async () => (await stateOf(enterprise.page)).ready, "重试后静默登录并初始化", 30_000);
	await shot(enterprise.page, "07-retried");

	// 4. 企业更新：别的企业的清单不认；换成本企业的清单后下载，退出时安装。
	await enterprise.page.evaluate(() => window.flower.checkDesktopUpdate());
	// 配置的地址上是别的企业的清单：按清单无效报错（更新页如实显示），不下载。
	const rejected = await until(
		async () => {
			const update = (await stateOf(enterprise.page)).desktopUpdate;
			return update?.phase === "error" ? update : undefined;
		},
		"别的企业的清单不认",
		30_000,
	);
	assert.match(rejected.error, /更新清单的产品、版本、平台或制品校验信息无效/);
	assert.ok(!requests.includes(`/${feed.download}`), "不认的清单不下载");
	assert.ok(requests.includes(manifestUrl.pathname));
	manifest = feedBytes;
	await enterprise.page.evaluate(() => window.flower.checkDesktopUpdate());
	await until(async () => (await stateOf(enterprise.page)).desktopUpdate?.phase === "ready", "更新就绪", 180_000);
	assert.ok(requests.includes(`/${feed.download}`));
	await enterprise.page.evaluate(() => window.flower.scheduleDesktopUpdate(true));
	await until(async () => (await stateOf(enterprise.page)).desktopUpdate?.scheduled, "退出时安装");
	await shot(enterprise.page, "08-update-ready");
	const exited = enterprise.app.waitForEvent("close", { timeout: 65_000 });
	await enterprise.app.evaluate(({ app }) => {
		setImmediate(() => app.quit());
	});
	await exited;
	launched.delete(enterprise.app);
	enterprise = undefined;
	await until(async () => (await current()) === feed.version, "安装新版本", 90_000);
	await stat(join(versionDir(feed.version), "resources", "enterprise.json"));
	await stat(join(versionDir(feed.version), "resources", "extensions", "login-demo", "flower-plugin.json"));
	enterprise = await launch(enterpriseExe(feed.version), join(evidence, "enterprise-profile"));
	await until(async () => (await stateOf(enterprise.page)).ready, "新版本静默登录并初始化", 30_000);
	assert.equal((await stateOf(enterprise.page)).version, feed.version);
	assert.equal(await enterprise.page.title(), policy.product.name, "更新后仍是企业版");
	// 企业包程序里是开源版本：更新状态与侧栏都要用企业自己的版本，同一份清单不再算更新。
	assert.equal((await stateOf(enterprise.page)).desktopUpdate.currentVersion, feed.version);
	assert.equal(
		await enterprise.page.locator("#desktop-version").textContent(),
		(await stateOf(enterprise.page)).desktopUpdate.currentLabel,
	);
	await enterprise.page.evaluate(() => window.flower.checkDesktopUpdate());
	await until(async () => (await stateOf(enterprise.page)).desktopUpdate?.phase === "current", "更新后已是最新", 60_000);
	await shot(enterprise.page, "09-updated");
	await close(enterprise);
	enterprise = undefined;

	// 不带 --user-data-dir：资料目录按 userDataName。
	if (!defaultProfileExisted) {
		const plain = await launch(enterpriseExe(feed.version));
		assert.equal(
			(await plain.app.evaluate(({ app }) => app.getPath("userData"))).toLowerCase(),
			defaultProfile.toLowerCase(),
		);
		await close(plain);
		await rm(defaultProfile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
	} else console.log(`跳过默认资料目录检查：${defaultProfile} 事先已存在`);

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("企业安装包验收通过");
} catch (error) {
	console.error(error);
	await enterprise?.page.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	await close(enterprise);
	await close(open);
	for (const app of launched) app.process().kill();
	if ((await readFile(loginMain, "utf8").catch(() => loginSource)) !== loginSource)
		await writeFile(loginMain, loginSource);
	updateServer.closeAllConnections();
	webServer.closeAllConnections();
	updateServer.close();
	webServer.close();
	globalThis.clearTimeout(watchdog);
}
