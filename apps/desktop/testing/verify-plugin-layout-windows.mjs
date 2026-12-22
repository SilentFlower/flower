import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chooseFolder } from "./workspace-chip.mjs";

// 四边区域验收（界面开放第 1 步）：开发中的测试插件在左、右、上、下各加一块区域——区域位置与厚度对；标题栏伸到右边区域上方；
// 侧栏、主区、右栏都让出区域；右栏拖拽调宽的上限扣除左右区域；放大右栏不压住区域；窗口宽 1040 时扣除左右区域已是窄窗，
// 右栏改为抽屉且抽屉与遮罩都让出区域；侧栏换到右侧时上边区域改为横跨侧栏左边；内置浏览器视图跟着区域换位置
// （右边区域收起时视图只平移、尺寸不变，也重报）；停用插件后布局与加区域前一致。全程没有页面错误与页面安全策略报错。
// 用法：verify-plugin-layout-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plugin-layout-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "项目资料");
const folder = join(evidence, "插件", "qa-edges");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
const sizes = { left: 56, right: 48, top: 32, bottom: 28 };
const [width, height] = [1320, 860];
const titlebar = 45;

await mkdir(evidence);
await mkdir(workspace);
await mkdir(folder, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
await writeFile(
	join(folder, "flower-plugin.json"),
	JSON.stringify({
		id: "qa-edges",
		name: "四边区域",
		version: "1.0.0",
		flower: "1.0",
		renderer: "ui.mjs",
		styles: ["ui.css"],
		themes: [
			{
				id: "qa-edges-right",
				name: "侧栏在右",
				tokens: { light: { "--layout-sidebar-side": "right" }, dark: { "--layout-sidebar-side": "right" } },
			},
		],
	}),
);
await writeFile(
	join(folder, "ui.mjs"),
	`export function activate(ctx) {
	const { element, button } = ctx.components;
	const sizes = ${JSON.stringify(sizes)};
	for (const [edge, size] of Object.entries(sizes)) {
		const close = ctx.layout.addRegion({
			id: "qa-edges-" + edge,
			edge,
			size,
			render(el) {
				const box = element("div", "qa-edges-box", edge);
				if (edge === "right") box.append(button("收", () => close(), "quiet qa-edges-close"));
				el.append(box);
			},
		});
	}
}
`,
);
await writeFile(
	join(folder, "ui.css"),
	".qa-edges-box { display: flex; flex-direction: column; align-items: center; justify-content: center; width: 100%; height: 100%; background: var(--wash); color: var(--muted); font-size: var(--text-s); }\n",
);
// 内置浏览器打开的本机网页。
const server = createServer((_request, response) => {
	response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
	response.end("<!doctype html><title>区域</title><body style='background:#dfe'><h1>浏览器视图</h1></body>");
});
server.listen(0, "127.0.0.1");
await new Promise((done) => server.once("listening", done));
const origin = `http://127.0.0.1:${server.address().port}`;

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("四边区域验收超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	8 * 60 * 1000,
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
		await setTimeout(60);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}（最后一次：${last?.message ?? JSON.stringify(last)}）`);
}
const shot = async (name) => {
	await setTimeout(400);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	console.log(`截图：${name}`);
};
const resize = (w, h) =>
	app.evaluate(
		({ BrowserWindow }, [w, h]) => {
			const window = BrowserWindow.getAllWindows()[0];
			window.unmaximize();
			window.setContentSize(w, h);
		},
		[w, h],
	);
// 打开右栏前先最大化：窗口没最大化而屏幕有空时，打开右栏会把窗口扩宽，尺寸就不再确定。
const maximize = async () => {
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize());
	await until(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized()), "最大化");
	await setTimeout(300);
};
const viewport = () => page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
/** 页面元素的矩形（整数像素）。@param {string} selector 选择器 @returns {Promise<{x: number, y: number, right: number, bottom: number, width: number, height: number} | null>} 矩形 */
const rect = (selector) =>
	page.evaluate((query) => {
		const node = document.querySelector(query);
		if (!node?.getClientRects().length) return null;
		const { x, y, right, bottom, width, height } = node.getBoundingClientRect();
		return Object.fromEntries(
			Object.entries({ x, y, right, bottom, width, height }).map(([key, value]) => [key, Math.round(value)]),
		);
	}, selector);
/** 在 1 像素误差内相等。@param {object} actual 实测 @param {object} expected 期望（只比给出的键） @param {string} label 说明 */
function near(actual, expected, label) {
	assert.ok(actual, `${label}：没有显示`);
	for (const [key, value] of Object.entries(expected))
		assert.ok(
			Math.abs(actual[key] - value) <= 1,
			`${label} 的 ${key} 是 ${actual[key]}，应为 ${value}（${JSON.stringify(actual)}）`,
		);
}
const region = (edge) => rect(`[data-region="plugin"][data-id="qa-edges-${edge}"]`);
const sidebarWidth = async () => (await rect(".sidebar")).width;
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
async function togglePlugin(enabled) {
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
	const swap = page.locator('[data-plugin="qa-edges"] [role="switch"]');
	if ((await swap.getAttribute("aria-checked")) !== String(enabled)) await swap.click();
	await until(async () => (await swap.getAttribute("aria-checked")) === String(enabled), enabled ? "启用" : "停用");
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到工作台");
}
/** 当前显示的浏览器视图在窗口里的矩形。@returns {Promise<object | undefined>} 矩形 */
const browserView = () =>
	app.evaluate(({ BrowserWindow }) => {
		const view = BrowserWindow.getAllWindows()[0].contentView.children.find((item) => item.getVisible());
		if (!view) return undefined;
		const { x, y, width, height } = view.getBounds();
		return { x, y, right: x + width, bottom: y + height, width, height };
	});

try {
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error" && /Content Security Policy|Refused to/i.test(message.text()))
			blocked.push(message.text());
	});
	await app.evaluate(
		({ app, BrowserWindow, dialog }, { expected, size }) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			const window = BrowserWindow.getAllWindows()[0];
			window.unmaximize();
			window.setContentSize(...size);
			globalThis.qaPick = (path) => {
				dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
			};
		},
		{ expected: profile, size: [width, height] },
	);
	await until(() => by("prompt").isVisible(), "首页");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));
	const pick = (path) => app.evaluate((_electron, target) => globalThis.qaPick(target), path);
	await pick(workspace);
	await chooseFolder(page);
	await until(async () => (await by("workspace-label").textContent()) === "项目资料", "选好工作区");
	const baseline = { conversation: await rect(".conversation"), chrome: await rect(".desktop-chrome") };

	// 从文件夹加载测试插件。
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
	await pick(folder);
	await by("plugins-develop").click();
	await by("confirm-apply").click();
	await until(
		() => page.locator('[data-plugin="qa-edges"] .settings-row-hint').filter({ hasText: "开发中 · 已启用。" }).count(),
		"加载测试插件",
	);
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到工作台");

	// 四边位置：左边占满高度，右边从标题栏下方开始，上边在标题栏下方横跨主区，下边在左右区域之间。
	const side = await sidebarWidth();
	near(await region("left"), { x: 0, y: 0, width: sizes.left, height }, "左边区域");
	near(await region("right"), { x: width - sizes.right, y: titlebar, width: sizes.right, bottom: height }, "右边区域");
	near(
		await region("top"),
		{ x: sizes.left + side, y: titlebar, right: width - sizes.right, height: sizes.top },
		"上边区域",
	);
	near(
		await region("bottom"),
		{ x: sizes.left, right: width - sizes.right, y: height - sizes.bottom, bottom: height },
		"下边区域",
	);
	near(await rect(".desktop-chrome"), { x: sizes.left + side, right: width, height: titlebar }, "标题栏");
	near(await rect(".sidebar"), { x: sizes.left, y: 0, bottom: height - sizes.bottom }, "侧栏");
	near(
		await rect(".conversation"),
		{ x: sizes.left + side, y: titlebar + sizes.top, right: width - sizes.right, bottom: height - sizes.bottom },
		"主区",
	);
	await shot("regions-light");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("regions-dark");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 普通窗口打开右栏：屏幕有空时窗口向外扩宽、聊天列保持原宽，四边区域仍贴着窗口边；收起后窗口收回、布局复原。
	const chatBefore = (await rect(".conversation")).width;
	await by("workspace-panel-toggle").click();
	await until(() => rect("#workspace-panel"), "普通窗口打开右栏");
	await until(() => page.evaluate(() => !document.getElementById("workbench").dataset.windowFit), "扩宽结束");
	const grown = await viewport();
	near(await region("left"), { x: 0, height: grown.h }, "扩宽后的左边区域");
	near(await region("right"), { right: grown.w, y: titlebar }, "扩宽后的右边区域");
	near(await region("bottom"), { x: sizes.left, right: grown.w - sizes.right }, "扩宽后的下边区域");
	near(await rect("#workspace-panel"), { right: grown.w - sizes.right, y: titlebar + sizes.top }, "扩宽后的右栏");
	// 聊天列只让出窗口没扩出来的那部分（屏幕余地不够时只扩宽一部分，或不扩宽）。
	const granted = grown.w - width;
	const panelWidth = (await rect("#workspace-panel")).width;
	const chatExpected = chatBefore - Math.max(0, panelWidth - granted);
	assert.ok(
		Math.abs((await rect(".conversation")).width - chatExpected) <= 2,
		`扩宽 ${granted} 像素、右栏 ${panelWidth} 像素时聊天列应为 ${chatExpected}`,
	);
	console.log(`普通窗口打开右栏：窗口扩宽 ${granted} 像素，右栏 ${panelWidth} 像素`);
	await shot("panel-expanded-window");
	await by("workspace-panel-close").click();
	await until(() => page.evaluate(() => !document.getElementById("workbench").dataset.windowFit), "收回结束");
	await until(async () => (await viewport()).w === width, "窗口收回原宽");
	near(await rect(".conversation"), { width: chatBefore, right: width - sizes.right }, "收回后的主区");

	// 右栏：并排时让出区域；拖到最宽时上限扣除左右区域。
	await maximize();
	const full = await viewport();
	const wide = await sidebarWidth();
	await by("workspace-panel-toggle").click();
	await until(() => rect("#workspace-panel"), "打开右栏");
	let panel = await rect("#workspace-panel");
	near(panel, { y: titlebar + sizes.top, right: full.w - sizes.right, bottom: full.h - sizes.bottom }, "右栏");
	const handle = await rect("#workspace-panel-resize");
	await page.mouse.move(handle.x + 4, handle.y + 200);
	await page.mouse.down();
	await page.mouse.move(sizes.left + 20, handle.y + 200, { steps: 8 });
	await page.mouse.up();
	panel = await rect("#workspace-panel");
	const limit = Math.min(Math.floor(full.w * 0.62), 920, Math.floor(full.w - sizes.left - sizes.right - wide - 310));
	assert.ok(Math.abs(panel.width - limit) <= 2, `拖到最宽 ${panel.width}，上限应为 ${limit}`);
	assert.ok((await rect(".conversation")).width >= 300, "聊天区至少留出 300 像素");
	await shot("panel-widest");

	// 放大右栏：盖住侧栏与主区，不压住四边区域。
	await by("workspace-panel-expand").click();
	await until(async () => (await by("workspace-panel").getAttribute("data-maximized")) === "true", "放大右栏");
	near(
		await rect("#workspace-panel"),
		{ x: sizes.left + wide, y: titlebar + sizes.top, right: full.w - sizes.right, bottom: full.h - sizes.bottom },
		"放大的右栏",
	);
	await by("workspace-panel-expand").click();
	await until(async () => (await by("workspace-panel").getAttribute("data-maximized")) !== "true", "还原右栏");

	// 窄窗：窗口宽 1040，扣除左右区域后 936，右栏改为抽屉（只看整窗时还不是窄窗）。
	await resize(1040, height);
	await until(() => page.evaluate(() => document.getElementById("workbench").hasAttribute("data-narrow")), "窄窗");
	const narrowWidth = await page.evaluate(() => innerWidth);
	assert.ok(narrowWidth > 980, `窗口宽 ${narrowWidth}，只看整窗不是窄窗`);
	near(
		await rect("#workspace-panel"),
		{
			right: narrowWidth - sizes.right,
			y: titlebar + sizes.top,
			bottom: (await page.evaluate(() => innerHeight)) - sizes.bottom,
			width: Math.min(570, narrowWidth - sizes.left - sizes.right - 22),
		},
		"窄窗抽屉",
	);
	near(await rect("#workspace-panel-scrim"), { x: sizes.left, right: narrowWidth - sizes.right, y: titlebar }, "遮罩");
	await shot("narrow-drawer");
	await by("workspace-panel-close").click();
	await resize(width, height);
	await until(() => page.evaluate(() => !document.getElementById("workbench").hasAttribute("data-narrow")), "恢复宽窗");

	// 侧栏换到右侧：上边区域横跨侧栏左边，右边区域仍在最外侧。
	await page.evaluate(() => window.flowerTheme.use("qa-edges-right"));
	await until(async () => (await rect(".sidebar")).right === width - sizes.right, "侧栏换到右侧（贴着右边区域）");
	const rightSide = await sidebarWidth();
	near(
		await region("top"),
		{ x: sizes.left, right: width - sizes.right - rightSide, y: titlebar, height: sizes.top },
		"侧栏在右时的上边区域",
	);
	near(await rect(".desktop-chrome"), { x: sizes.left, right: width }, "侧栏在右时的标题栏");
	await shot("sidebar-right");
	await page.evaluate(() => window.flowerTheme.use("flower"));
	await until(async () => (await rect(".sidebar")).x === sizes.left, "侧栏回到左侧");

	// 内置浏览器：视图位置与页面里的视口一致；收起右边区域时右栏只平移不改尺寸，视图跟着重报。
	await maximize();
	await by("workspace-panel-toggle").click();
	await until(() => rect("#workspace-panel"), "打开右栏");
	await by("panel-browser").click();
	await by("native-browser-address").fill(`${origin}/`);
	await by("native-browser-address").press("Enter");
	const matches = async () => {
		const [view, port] = [await browserView(), await rect("#native-browser-viewport")];
		return view && port && ["x", "y", "width", "height"].every((key) => Math.abs(view[key] - port[key]) <= 1);
	};
	await until(matches, "浏览器视图与视口重合", 20000);
	const before = await browserView();
	await shot("browser-with-regions");
	await page.locator(".qa-edges-close").click();
	await until(async () => !(await region("right")), "收起右边区域");
	await until(async () => {
		const view = await browserView();
		return view && view.x === before.x + sizes.right && view.width === before.width;
	}, "视图跟着右移且尺寸不变");
	await until(matches, "收起后视图仍与视口重合");
	await by("workspace-panel-close").click();
	await resize(width, height);

	// 停用插件：区域撤下，布局与加区域前一致。
	await togglePlugin(false);
	assert.equal(await page.locator('[data-region="plugin"]').count(), 0);
	near(await rect(".conversation"), baseline.conversation, "停用后的主区");
	near(await rect(".desktop-chrome"), baseline.chrome, "停用后的标题栏");
	await shot("plugin-disabled");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("四边区域验收通过");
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
