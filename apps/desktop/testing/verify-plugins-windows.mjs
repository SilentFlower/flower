import assert from "node:assert/strict";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

// 用户插件验收（插件能力第 1 步）：在「插件」页选包安装，确认框写明来源与能力；不重启即生效（设置页、输入框按钮、
// 样式表与图片、皮肤，入口模块经插件协议加载并引入包内相对模块）；选插件皮肤后重新加载首帧即是该皮肤；停用撤下、启用恢复；
// 升级换新代码且皮肤保持；新版本入口出错时保留旧版；同版本重装换新代码；坏包拒装；确认框取消不留暂存；
// 模拟上次加载插件中途退出后安全启动（不套插件皮肤、不加载外部插件、快照保留），在原页一键恢复；卸载清文件与存储。全程无页面安全策略报错。
// 用法：verify-plugins-windows.mjs <EXE> <新证据目录> <Playwright> <插件包目录（testing/plugin-fixtures.mjs 生成）>
const [exeArg, evidenceArg, toolingArg, fixturesArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && fixturesArg,
	"用法：verify-plugins-windows.mjs <EXE> <新证据目录> <Playwright> <插件包目录>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const fixtures = resolve(fixturesArg);
const profile = join(evidence, "profile");
const pluginRoot = join(profile, "local-workbench", "plugins");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("插件验收超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	10 * 60 * 1000,
);

async function until(check, description, timeout = 15000) {
	const end = Date.now() + timeout;
	let last;
	do {
		try {
			last = await check();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await setTimeout(120);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}（最后一次：${last?.message ?? JSON.stringify(last)}）`);
}

async function launch() {
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on("pageerror", (error) => errors.push(error.message));
	// 页面安全策略拦下的加载会记成控制台错误。
	page.on("console", (message) => {
		if (message.type() === "error" && /Content Security Policy|Refused to/i.test(message.text()))
			blocked.push(message.text());
	});
	await app.evaluate(({ app, BrowserWindow }, expected) => {
		if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
			throw new Error("候选程序或隔离资料目录不匹配");
		BrowserWindow.getAllWindows()[0].setContentSize(1320, 860);
	}, profile);
	await until(() => by("prompt").isVisible(), "首页");
}
const shot = async (name) => {
	await setTimeout(400);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	console.log(`截图：${name}`);
};
const css = (name) =>
	page.evaluate((key) => getComputedStyle(document.documentElement).getPropertyValue(key).trim(), name);
const skin = () => page.evaluate(() => window.flowerTheme.skin);
const skins = () => page.evaluate(() => window.flowerTheme.skins.map(({ id }) => id));
const row = (id) => page.locator(`[data-plugin="${id}"]`);
const feedback = () => page.locator('[aria-labelledby="plugins-title"] > p.feedback').textContent();
const installs = async () => (await readdir(join(pluginRoot, "qa-hello")).catch(() => [])).length;
const staging = async () => (await readdir(pluginRoot)).filter((name) => name.startsWith(".staging-")).length;
const exists = (path) =>
	stat(path).then(
		() => true,
		() => false,
	);

/** 打开设置里的某一页。@param {string} id 设置页 id */
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
async function openPlugins() {
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
}
/** 等插件加载完（外部插件异步加载）。@returns {Promise<void>} */
const loaded = () =>
	until(
		() => page.evaluate(() => window.flowerPlugins.list().some((item) => item.id === "qa-hello" && !item.loading)),
		"外部插件加载完",
	);

/**
 * 选包并打开安装确认框，记下标题、说明与确认按钮是否为危险色。
 * @param {string} name 插件包文件名（不含扩展名） @returns {Promise<{title: string, detail: string, danger?: string}>} 确认框内容
 */
async function choose(name) {
	await app.evaluate(
		({ dialog }, file) => {
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
		},
		join(fixtures, `${name}.flower-plugin`),
	);
	await by("plugins-install").click();
	await by("confirm-dialog").waitFor();
	return {
		title: await by("confirm-title").textContent(),
		detail: await by("confirm-detail").textContent(),
		danger: await by("confirm-apply").getAttribute("data-tone"),
	};
}
async function apply(expected) {
	await by("confirm-apply").click();
	await until(async () => (await feedback()) === expected, `安装结果：${expected}`, 20000);
}
/** 打开插件的设置页，核对文字、样式表与包内图片。@param {string} text 应显示的文字 */
async function expectHello(text) {
	await openSetting("qa-hello");
	await until(async () => (await by("qa-hello-text").textContent()) === text, `插件设置页显示「${text}」`);
	const look = await page.evaluate(async () => {
		const card = document.getElementById("qa-hello-text");
		const style = getComputedStyle(card);
		const url = style.backgroundImage.match(/url\("(.+)"\)/)?.[1];
		return { color: style.color, url, status: url && (await fetch(url)).status };
	});
	assert.equal(look.color, "rgb(12, 34, 56)", "插件样式表生效");
	assert.match(look.url, /^flower-plugin:\/\/qa-hello\/[a-f0-9]{12}\/icon\.svg$/);
	assert.equal(look.status, 200, "包内图片可读");
	await openPlugins();
}

try {
	await launch();
	await openPlugins();
	assert.equal(await by("plugins-installed").isHidden(), true, "没装插件时不显示已安装分组");
	await shot("plugins-empty");

	// 安装：确认框写明来源「未验证」、包含的内容与界面代码能做什么，确认按钮用危险色。
	const first = await choose("qa-hello-1.0.0");
	assert.equal(first.title, "安装插件「问候卡片」？");
	assert.match(first.detail, /qa-hello · 1\.0\.0 · 发布者：Flower QA/);
	assert.match(first.detail, /包含：界面代码、1 个样式表、1 款皮肤。/);
	assert.match(first.detail, /未验证的插件。它能读取会话和工作区文件、修改文件、执行本机终端命令、批准操作/);
	assert.equal(first.danger, "danger");
	await shot("install-confirm");
	await apply("已安装「问候卡片」1.0.0。");
	assert.match(await row("qa-hello").textContent(), /问候卡片 1\.0\.0.*未验证 · 已启用/);
	assert.equal(await page.locator('[data-part="composer-button"][data-id="qa-hello"]').count(), 1);
	assert.deepEqual(await skins(), ["flower", "clear", "paper", "compact", "qa-dusk"]);
	await shot("installed");
	await expectHello("你好，版本 1.0.0");
	assert.equal(await page.evaluate(() => localStorage.getItem("flower.plugin.qa-hello.starts")), "1");

	// 插件皮肤：变量与样式表生效，插件样式表排在皮肤样式表之前。
	await page.evaluate(() => window.flowerTheme.use("qa-dusk"));
	assert.equal(await css("--canvas"), "#f4efe6");
	assert.equal(
		await page.evaluate(() => getComputedStyle(document.querySelector('[data-region="app"]')).accentColor),
		"rgb(1, 2, 3)",
	);
	assert.deepEqual(
		await page.evaluate(() =>
			[...document.head.querySelectorAll("link[data-plugin], link[data-skin]")].map((link) =>
				link.dataset.skin ? `skin:${link.dataset.skin}` : "plugin",
			),
		),
		["plugin", "skin:qa-dusk"],
	);

	// 首帧：重新加载时插件还没加载，快照里的插件皮肤已按变量与样式表套用；插件加载完后核对快照仍保留它。
	// 首帧回调可能早于页面主体解析：主体还没出来就顺延到下一帧再记（变量在根元素上，首帧前已套用）。
	await page.addInitScript(() => {
		const record = () => {
			const app = document.querySelector('[data-region="app"]');
			if (!app) return requestAnimationFrame(record);
			window.firstFrame = {
				canvas: getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim(),
				accent: getComputedStyle(app).accentColor,
			};
		};
		requestAnimationFrame(record);
	});
	await page.reload();
	assert.deepEqual(await until(() => page.evaluate(() => window.firstFrame), "首帧记录"), {
		canvas: "#f4efe6",
		accent: "rgb(1, 2, 3)",
	});
	await loaded();
	assert.equal(await skin(), "qa-dusk");
	await shot("skin-reloaded");

	// 停用：入口、按钮、样式表与皮肤撤下并调用收尾函数；启用：重新激活，入口模块不再加载。
	await openPlugins();
	await row("qa-hello").locator(".switch").click();
	await until(async () => (await feedback()) === "已停用「问候卡片」。", "停用");
	assert.equal(await skin(), "flower");
	assert.equal(await page.locator('#sidebar-settings [data-setting="qa-hello"]').count(), 0);
	assert.equal(await page.locator('[data-part="composer-button"][data-id="qa-hello"]').count(), 0);
	assert.equal(await page.locator("link[data-plugin]").count(), 0);
	assert.equal(await page.evaluate(() => window.qaHelloCleanups), 1);
	await row("qa-hello").locator(".switch").click();
	await until(async () => (await feedback()) === "已启用「问候卡片」。", "启用");
	assert.equal(await page.evaluate(() => localStorage.getItem("flower.plugin.qa-hello.starts")), "3");
	await page.evaluate(() => window.flowerTheme.use("qa-dusk"));

	// 升级：不重启换成新代码，选中的插件皮肤保持，旧安装目录删除。
	const upgrade = await choose("qa-hello-1.1.0");
	assert.equal(upgrade.title, "把「问候卡片」从 1.0.0 升级到 1.1.0？");
	await apply("已安装「问候卡片」1.1.0。");
	await expectHello("你好，版本 1.1.0");
	assert.equal(await skin(), "qa-dusk");
	assert.equal(await installs(), 1);

	// 新版本入口出错：保留旧版本，界面照常。
	const broken = await choose("qa-hello-2.0.0-broken");
	assert.equal(broken.title, "把「问候卡片」从 1.1.0 升级到 2.0.0？");
	await apply("「问候卡片」2.0.0 加载失败，已保留 1.1.0：验收：入口故意出错");
	assert.match(await row("qa-hello").textContent(), /问候卡片 1\.1\.0.*未验证 · 已启用/);
	await expectHello("你好，版本 1.1.0");
	assert.equal(await skin(), "qa-dusk");
	assert.equal(await installs(), 1);
	await shot("upgrade-failed");

	// 同版本重装：安装标识不同，执行的是新代码。
	const again = await choose("qa-hello-1.1.0-again");
	assert.equal(again.title, "重新安装「问候卡片」1.1.0？");
	await apply("已安装「问候卡片」1.1.0。");
	await expectHello("你好，版本 1.1.0（重装）");

	// 坏包：不弹确认框，说明原因，不留暂存；确认框里取消也不留暂存。
	await app.evaluate(
		({ dialog }, file) => {
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
		},
		join(fixtures, "qa-escape.flower-plugin"),
	);
	await by("plugins-install").click();
	await until(async () => (await feedback()).startsWith("没有安装："), "坏包被拒");
	assert.equal(await by("confirm-dialog").isVisible(), false);
	console.log(`坏包原因：${await feedback()}`);
	await choose("qa-hello-1.1.0");
	await page.keyboard.press("Escape");
	await until(async () => (await staging()) === 0, "取消后暂存删除");
	assert.equal(await installs(), 1);

	// 安全启动：模拟上次加载插件中途退出（标记残留）。首帧不套插件皮肤、不加载外部插件，快照保留；一键恢复。
	await app.close();
	await writeFile(join(pluginRoot, ".loading"), "");
	await launch();
	await until(() => page.locator(".toast-text", { hasText: "本次没有加载外部插件" }).isVisible(), "安全启动提示");
	assert.equal(await skin(), "flower");
	assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("flower.desktop.skin.v1"))).id, "qa-dusk");
	assert.equal(await page.evaluate(() => window.flowerPlugins.list().some((item) => item.id === "qa-hello")), false);
	await openPlugins();
	assert.match(await by("plugins-installed").textContent(), /本次没有加载外部插件/);
	await shot("safe-mode");
	// 恢复在原页加载插件，不重新加载页面（右栏没保存的编辑不受影响）。
	await page.evaluate(() => {
		window.qaSamePage = true;
	});
	await by("plugins-installed").getByRole("button", { name: "重新加载插件" }).click();
	await loaded();
	await until(() => page.evaluate(() => window.flowerTheme.skin === "qa-dusk"), "恢复后插件皮肤回来");
	assert.equal(await page.evaluate(() => window.qaSamePage), true, "恢复没有重新加载页面");
	assert.doesNotMatch(await by("plugins-installed").textContent(), /本次没有加载外部插件/);

	// 卸载：撤下全部、删文件与本机存储；重启后不再出现。
	await openPlugins();
	await row("qa-hello").getByRole("button", { name: "卸载" }).click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").textContent(), "卸载「问候卡片」？");
	await by("confirm-apply").click();
	await until(async () => (await feedback()) === "已卸载「问候卡片」。", "卸载");
	assert.equal(await skin(), "flower");
	assert.equal(await by("plugins-installed").isHidden(), true);
	assert.equal(await page.evaluate(() => localStorage.getItem("flower.plugin.qa-hello.starts")), null);
	await until(async () => !(await exists(join(pluginRoot, "qa-hello"))), "插件目录删除");
	await app.close();
	await launch();
	assert.deepEqual(JSON.parse(await readFile(join(pluginRoot, "plugins.json"), "utf8")).installed, []);
	assert.equal(await page.evaluate(() => window.flowerPlugins.list().some((item) => item.external)), false);

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("插件验收通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	globalThis.clearTimeout(watchdog);
}
