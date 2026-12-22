import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { chooseFolder } from "./workspace-chip.mjs";

// 主题服务验收（UI 调整 1b）：测试皮肤由页面初始化脚本在主题服务创建时登记（不进产品代码），覆盖皮肤变量与样式表、
// 用户改动优先、窗口底色与记录、图标替换、侧栏换到右侧后的右栏停靠、拖宽、放大与浏览器视图位置、设置页与窄窗，
// 同为深色的两款皮肤互切、样式表加载失败回落、首帧按快照套用、重启后快照失效回落。
// 用法：verify-ui-theme-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(process.platform === "win32" && toolingArg, "用法：verify-ui-theme-windows.mjs <EXE> <新证据目录> <Playwright>");
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "项目资料");
const themeFile = join(profile, "local-workbench", "window-theme.json");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);
await mkdir(workspace);
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
// 皮肤样式表：只改一个组件变量，用来确认样式表排在内置样式表之后并在首帧前加载完。
await writeFile(join(evidence, "skin.css"), ":root {\n\t--session-row-height: 40px;\n}\n");
const server = createServer((_request, response) => {
	response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
	response.end("<!doctype html><title>换肤网页</title><h1>换肤网页</h1>");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;
const skins = [
	{
		id: "qa-right",
		name: "验收皮肤",
		tokens: {
			light: {
				"--canvas": "#eef4fb",
				"--sidebar": "#dde8f4",
				"--accent": "#2255aa",
				"--layout-sidebar-side": "right",
			},
			dark: { "--canvas": "#0b1622", "--sidebar": "#08111b", "--layout-sidebar-side": "right" },
		},
		css: pathToFileURL(join(evidence, "skin.css")).href,
		icons: { plus: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>' },
	},
	{
		id: "qa-night",
		name: "夜",
		tokens: { dark: { "--canvas": "#000814", "--sidebar": "#000814" } },
		window: { material: "mica" },
	},
	{ id: "qa-broken", name: "坏样式表", tokens: { light: { "--canvas": "#ffeeee" } }, css: "./missing-skin.css" },
];

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("换肤验收超时，看门狗结束进程");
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

/** 测试皮肤在主题服务创建时登记，并在首帧前记下实际变量（requestAnimationFrame 在首次绘制前执行）。 */
function trap(list) {
	let theme;
	Object.defineProperty(window, "flowerTheme", {
		configurable: true,
		get: () => theme,
		set(value) {
			theme = value;
			for (const skin of list) value.register(skin);
		},
	});
	requestAnimationFrame(() => {
		const css = getComputedStyle(document.documentElement);
		window.firstFrame = Object.fromEntries(
			["--canvas", "--layout-sidebar-side", "--session-row-height"].map((name) => [
				name,
				css.getPropertyValue(name).trim(),
			]),
		);
	});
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
	await app.evaluate(
		({ app, BrowserWindow, dialog }, { expected, folder }) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			BrowserWindow.getAllWindows()[0].setContentSize(1320, 860);
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		},
		{ expected: profile, folder: workspace },
	);
	await until(() => by("prompt").isVisible(), "首页");
}
const background = () =>
	app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor().toLowerCase());
const saved = async () => JSON.parse(await readFile(themeFile, "utf8"));
const css = (name) =>
	page.evaluate((key) => getComputedStyle(document.documentElement).getPropertyValue(key).trim(), name);
const rect = (selector) =>
	page.evaluate((target) => {
		const box = document.querySelector(target).getBoundingClientRect();
		return {
			left: Math.round(box.left),
			right: Math.round(box.right),
			top: Math.round(box.top),
			width: Math.round(box.width),
		};
	}, selector);
// 并排打开或收起右栏时窗口扩宽或收回，等调整结束再量位置。
const settled = () =>
	until(() => page.evaluate(() => !document.getElementById("workbench").dataset.windowFit), "右栏扩窗结束");
/**
 * 在右栏打开或收起的过渡期间逐帧取样：窗口扩宽或收回时聊天列冻结在原宽度，侧栏始终在最右列。
 * @param {() => Promise<void>} action 打开或收起右栏 @returns {Promise<void>}
 */
async function duringFit(action) {
	await page.evaluate(() => {
		const workbench = document.getElementById("workbench");
		const box = (selector) => document.querySelector(selector).getBoundingClientRect();
		window.fitFrames = [];
		window.fitWatch = true;
		const sample = () => {
			if (workbench.dataset.windowFit) {
				const [side, chat, panel] = [".sidebar", ".conversation", "#workspace-panel"].map(box);
				window.fitFrames.push({
					rightmost: side.left >= Math.max(chat.right, panel.right) - 1,
					chat: Math.round(chat.width),
				});
			}
			if (window.fitWatch) requestAnimationFrame(sample);
		};
		requestAnimationFrame(sample);
	});
	await action();
	await settled();
	const frames = await page.evaluate(() => {
		window.fitWatch = false;
		return window.fitFrames;
	});
	assert.ok(frames.length > 0, "过渡期间应取到样");
	assert.ok(
		frames.every((frame) => frame.rightmost),
		`过渡期间侧栏应始终在最右：${JSON.stringify(frames)}`,
	);
	assert.equal(new Set(frames.map((frame) => frame.chat)).size, 1, `过渡期间聊天列应冻结：${JSON.stringify(frames)}`);
}
const use = (id) => page.evaluate((skin) => window.flowerTheme.use(skin), id);
const mode = (value) =>
	page.evaluate((next) => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: next }), value);
const shot = async (name) => {
	await setTimeout(400);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	console.log(`截图：${name}`);
};
/** 当前显示的网页视图边界与页面里浏览器占位区的位置。 */
async function browserPlacement() {
	const view = await app.evaluate(({ BrowserWindow }, prefix) => {
		const item = BrowserWindow.getAllWindows()[0].contentView.children.find(
			(child) => child.getVisible() && child.webContents?.getURL().startsWith(prefix),
		);
		return item?.getBounds();
	}, origin);
	const slot = await page.evaluate(() => {
		const box = document.querySelector(".native-browser-viewport").getBoundingClientRect();
		return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width) };
	});
	return { view, slot };
}
const placed = async () => {
	const { view, slot } = await browserPlacement();
	return view &&
		Math.abs(view.x - slot.x) <= 1 &&
		Math.abs(view.y - slot.y) <= 1 &&
		Math.abs(view.width - slot.width) <= 1
		? { view, slot }
		: undefined;
};

try {
	await launch();
	await mode("light");
	// Flower：窗口底色是会话区底色，并记下供下次创建窗口时使用。
	await until(async () => (await background()) === "#f3f3f1", "Flower 浅色窗口底色");
	await until(async () => (await saved()).light?.background === "#f3f3f1", "记下 Flower 浅色底色");
	await chooseFolder(page);

	await page.addInitScript(trap, skins);
	await page.reload();
	await until(() => by("prompt").isVisible(), "重新加载后的首页");
	// 内置示例皮肤插件另外登记了三款，这里只核对 Flower 与测试皮肤。
	assert.deepEqual(
		(await page.evaluate(() => window.flowerTheme.skins))
			.map(({ id }) => id)
			.filter((id) => id === "flower" || id.startsWith("qa-")),
		["flower", "qa-right", "qa-night", "qa-broken"],
	);
	await use("qa-right");
	await until(async () => (await css("--session-row-height")) === "40px", "皮肤样式表生效");
	assert.equal(await css("--canvas"), "#eef4fb");
	assert.equal(await css("--accent"), "#2255aa");
	assert.equal(await css("--layout-sidebar-side"), "right");
	await until(async () => (await background()) === "#eef4fb", "皮肤浅色窗口底色");
	assert.deepEqual((await saved()).light, { background: "#eef4fb", symbol: "#17181b" });
	assert.equal((await saved()).skin, "qa-right");
	assert.match(
		await page.evaluate(() => document.getElementById("icon-plus").innerHTML),
		/<circle cx="12" cy="12" r="8"/,
	);
	// 用户改过的强调色盖过皮肤；改回皮肤的颜色即恢复跟随皮肤。
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, accent: "#008040" }));
	assert.notEqual(await css("--accent"), "#2255aa");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, accent: "#2255aa" }));
	assert.equal(await css("--accent"), "#2255aa");
	assert.equal(
		await page.evaluate(() => JSON.parse(localStorage.getItem("flower.desktop.appearance.v2")).overrides.accent),
		undefined,
	);

	// 侧栏在右：标题栏占满第一行，侧栏在会话区右边、从标题栏下方开始。
	const sidebar = await rect(".sidebar");
	const conversation = await rect(".conversation");
	const titlebar = await rect(".desktop-chrome");
	assert.ok(sidebar.left >= conversation.right - 1, `侧栏应在会话区右边：${JSON.stringify({ sidebar, conversation })}`);
	assert.equal(titlebar.left, 0);
	assert.equal(titlebar.right, 1320);
	assert.ok(sidebar.top >= 44, "侧栏从标题栏下方开始，避开右上角的系统按钮");
	await shot("right-home-light");

	// 右栏：停靠在聊天区右侧时夹在聊天区与侧栏之间；拖宽按面板自己的右缘计算。
	await duringFit(async () => {
		await page.keyboard.press("Control+J");
		await until(() => by("workspace-panel").isVisible(), "右栏");
	});
	// 并排打开右栏时窗口会为面板扩宽，侧栏位置随之变化，之后每次比较都重新量。
	let panel = await rect("#workspace-panel");
	assert.ok(
		(await rect(".conversation")).right <= panel.left + 1 && panel.right <= (await rect(".sidebar")).left + 1,
		"面板在聊天区与侧栏之间",
	);
	const handle = await by("workspace-panel-resize").boundingBox();
	await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
	await page.mouse.down();
	await page.mouse.move(handle.x + handle.width / 2 - 80, handle.y + handle.height / 2, { steps: 6 });
	await page.mouse.up();
	const widened = await rect("#workspace-panel");
	assert.ok(Math.abs(widened.width - panel.width - 80) <= 3, `拖宽 80 像素：${panel.width} → ${widened.width}`);
	await shot("right-panel-right");
	await by("workspace-panel-dock").click();
	panel = await rect("#workspace-panel");
	const chat = await rect(".conversation");
	assert.ok(
		panel.right <= chat.left + 1 && chat.right <= (await rect(".sidebar")).left + 1,
		"停靠左侧：面板、聊天区、侧栏依次排列",
	);
	await shot("right-panel-left");
	// 停靠左侧时收起再打开，过渡期间同样冻结。
	await duringFit(() => page.keyboard.press("Control+J"));
	await duringFit(async () => {
		await page.keyboard.press("Control+J");
		await until(() => by("workspace-panel").isVisible(), "停靠左侧的右栏");
	});
	await by("workspace-panel-dock").click();
	await by("workspace-panel-expand").click();
	panel = await rect("#workspace-panel");
	assert.equal(panel.left, 0);
	assert.ok(Math.abs(panel.right - (await rect(".sidebar")).left) <= 1, "放大时让出右边的侧栏");
	await shot("right-panel-maximized");
	await by("workspace-panel-expand").click();

	// 浏览器视图是压在页面上的原生视图：侧栏换边只换位置、不改尺寸时也要跟着移动。
	await by("panel-browser").click();
	await by("native-browser-address").fill(`${origin}/`);
	await by("native-browser-address").press("Enter");
	const right = await until(placed, "侧栏在右时浏览器视图对齐占位区");
	await use("flower");
	const left = await until(placed, "侧栏换回左侧后浏览器视图跟着移动");
	assert.notEqual(left.view.x, right.view.x);
	await use("qa-right");
	await until(placed, "侧栏再换到右侧后浏览器视图跟着移动");
	await by("panel-files").click();
	await page.keyboard.press("Control+J");
	await settled();

	// 设置页在侧栏左边；外观页显示皮肤的强调色。
	await by("theme-open").click();
	await by("settings-appearance").click();
	assert.ok((await rect(".management-page")).right <= (await rect(".sidebar")).left + 1, "设置页在侧栏左边");
	assert.equal(await page.locator('#appearance-page input[name="accent-hex"]').inputValue(), "#2255AA");
	await shot("right-settings-appearance");
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到会话");
	await by("sidebar-toggle").click();
	await shot("right-sidebar-collapsed");
	await by("sidebar-toggle").click();
	// 窄窗：右栏是从右缘展开的抽屉。
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(900, 760));
	await page.keyboard.press("Control+J");
	await until(() => by("workspace-panel").isVisible(), "窄窗右栏");
	await shot("right-narrow-drawer");
	await page.keyboard.press("Control+J");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1320, 860));

	// 深色：同一皮肤深浅两组都记下。
	await mode("dark");
	await until(async () => (await background()) === "#0b1622", "皮肤深色窗口底色");
	const both = await saved();
	assert.deepEqual([both.mode, both.light?.background, both.dark?.background], ["dark", "#eef4fb", "#0b1622"]);
	await shot("right-home-dark");
	// 同为深色的另一款皮肤：按颜色组合同步，不因深浅相同而跳过；带材质时窗口底色透明，由系统材质铺底。
	await use("qa-night");
	await until(async () => (await saved()).dark?.background === "#000814", "另一款深色皮肤的底色");
	assert.equal((await saved()).material, "mica");
	assert.equal((await saved()).light, undefined);
	await shot("night-mica-dark");
	await use("qa-right");
	await until(async () => (await background()) === "#0b1622", "去掉材质后恢复实色底");
	// 样式表加载失败：回落 Flower 并清掉快照。
	await use("qa-broken");
	await until(async () => (await page.evaluate(() => window.flowerTheme.skin)) === "flower", "坏样式表回落 Flower");
	assert.equal(await page.evaluate(() => localStorage.getItem("flower.desktop.skin.v1")), null);

	// 首帧：重新加载时在首次绘制前已按快照套用变量与皮肤样式表。
	await use("qa-right");
	await until(async () => (await css("--session-row-height")) === "40px", "皮肤样式表再次生效");
	await page.reload();
	await until(() => by("prompt").isVisible(), "重新加载后的首页");
	assert.deepEqual(await until(() => page.evaluate(() => window.firstFrame), "首帧记录"), {
		"--canvas": "#0b1622",
		"--layout-sidebar-side": "right",
		"--session-row-height": "40px",
	});
	const before = await saved();
	assert.deepEqual([before.mode, before.skin, before.dark?.background], ["dark", "qa-right", "#0b1622"]);
	assert.deepEqual(errors, []);

	// 重启后测试皮肤不再登记（相当于插件被停用）：回落 Flower、清快照，窗口底色与记录同步回 Flower 深色。
	await app.close();
	await launch();
	await until(async () => (await page.evaluate(() => window.flowerTheme.skin)) === "flower", "快照失效回落");
	assert.equal(await page.evaluate(() => localStorage.getItem("flower.desktop.skin.v1")), null);
	assert.equal(await css("--layout-sidebar-side"), "left");
	await until(async () => (await background()) === "#131416", "回落后的 Flower 深色窗口底色");
	await until(async () => (await saved()).skin === "flower", "记录回到 Flower");
	await shot("fallback-dark");
	assert.deepEqual(errors, []);
	console.log("换肤验收通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	server.close();
	globalThis.clearTimeout(watchdog);
}
