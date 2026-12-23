import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chooseFolder } from "./workspace-chip.mjs";

// 插件骨架验收（界面开放二期第 3 步）：开发中的测试插件把侧栏放到右边、右栏放到主区左边、顶上加一排插件导航，
// 另有一块上边区域与标题栏编排（插件页签放进标题栏）。核对：标题栏仍在最上面、占满宽度，上边区域、导航、侧栏、主区按模板摆放；
// 标题栏里插件的按钮可点（不被窗口拖动吃掉）；右栏在左并排、停靠按钮隐藏、拖宽停在几何上限（主区仍留 310 像素）；放大盖住标题栏以下整块、
// 侧栏与导航不可操作；窄窗时右栏从左边作为抽屉滑出；设置页落在主区；内置浏览器视图与页面视口重合，浏览器开着时换成右栏尺寸不变、
// 位置右移的骨架再撤回，视图都跟着重报；停用插件后右栏换到右边时视图跟着重报；
// 停用后回到内置布局。全程没有页面错误与页面安全策略报错。浅色、深色各截骨架界面。
// 用法：verify-plugin-skeleton-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plugin-skeleton-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "项目资料");
const folder = join(evidence, "插件", "qa-skeleton");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
const [width, height] = [1320, 860];
const titlebar = 45;
const top = 30;
const nav = 40;

await mkdir(evidence);
await mkdir(workspace);
await mkdir(folder, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
await writeFile(
	join(folder, "flower-plugin.json"),
	JSON.stringify({
		id: "qa-skeleton",
		name: "插件骨架",
		version: "1.0.0",
		flower: "1.0",
		renderer: "ui.mjs",
		styles: ["ui.css"],
	}),
);
await writeFile(
	join(folder, "ui.mjs"),
	`export function activate(ctx) {
	const { element, button } = ctx.components;
	window.qaTabClicks = 0;
	const regions = {
		nav(el) {
			el.append(element("div", "qa-skeleton-nav", "插件导航"));
		},
	};
	const rows = "${nav}px minmax(0, 1fr)";
	ctx.layout.arrange({
		areas: ["nav nav nav", "panel main sidebar"],
		columns: "var(--track-panel) var(--track-main) var(--track-sidebar)",
		rows,
		regions,
	});
	// 第二套骨架：侧栏挪到最左，右栏仍在主区左边、尺寸不变，只整体右移一个侧栏宽（停靠方向与各属性都不变）。
	window.qaShift = () => {
		window.qaUnshift = ctx.layout.arrange({
			areas: ["nav nav nav", "sidebar panel main"],
			columns: "var(--track-sidebar) var(--track-panel) var(--track-main)",
			rows,
			regions,
		});
	};
	ctx.layout.addRegion({
		id: "qa-skeleton-top",
		edge: "top",
		size: ${top},
		render(el) {
			el.append(element("div", "qa-skeleton-top", "公告"));
		},
	});
	ctx.layout.titlebar({
		render(parts) {
			const row = element("div", "qa-skeleton-title");
			row.append(button("看板", () => window.qaTabClicks++, "quiet qa-skeleton-tab"), parts.title, parts.update, parts.actions);
			return row;
		},
	});
}
`,
);
await writeFile(
	join(folder, "ui.css"),
	[
		".qa-skeleton-title { display: flex; flex: 1; align-items: center; gap: 8px; min-width: 0; }",
		".qa-skeleton-nav, .qa-skeleton-top { display: flex; align-items: center; height: 100%; padding-inline: 16px; border-bottom: 1px solid var(--line); background: var(--surface); color: var(--muted); font-size: var(--text-s); }",
	].join("\n"),
);
// 内置浏览器打开的本机网页。
const server = createServer((_request, response) => {
	response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
	response.end("<!doctype html><title>骨架</title><body style='background:#dfe'><h1>浏览器视图</h1></body>");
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
		console.error("插件骨架验收超时，看门狗结束进程");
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
/** 页面元素的矩形（整数像素）。@param {string} selector 选择器 @returns {Promise<object | null>} 矩形 */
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
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
async function back() {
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
const viewMatches = async () => {
	const [view, port] = [await browserView(), await rect("#native-browser-viewport")];
	return view && port && ["x", "y", "width", "height"].every((key) => Math.abs(view[key] - port[key]) <= 1);
};
const below = titlebar + top + nav;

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
	const baseline = {
		sidebar: await rect(".sidebar"),
		chrome: await rect(".desktop-chrome"),
		conversation: await rect(".conversation"),
	};

	// 加载测试插件。
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
	await pick(folder);
	await by("plugins-develop").click();
	await by("confirm-apply").click();
	await until(
		() => page.locator('[data-plugin="qa-skeleton"] .settings-row-hint').filter({ hasText: "开发中 · 已启用。" }).count(),
		"加载测试插件",
	);
	await back();

	// 标题栏在最上面、占满宽度；上边区域、导航、侧栏与主区按模板摆放。
	await until(
		() => page.evaluate(() => document.getElementById("workbench").dataset.skeleton === "qa-skeleton"),
		"骨架生效",
	);
	near(await rect(".desktop-chrome"), { x: 0, y: 0, right: width, height: titlebar }, "标题栏");
	near(
		await rect('[data-region="plugin"][data-id="qa-skeleton-top"]'),
		{ x: 0, right: width, y: titlebar, height: top },
		"上边区域",
	);
	near(await rect('[data-area="nav"]'), { x: 0, right: width, y: titlebar + top, height: nav }, "插件导航");
	const sidebar = await rect(".sidebar");
	near(sidebar, { right: width, y: below, bottom: height }, "侧栏在右");
	near(await rect(".conversation"), { x: 0, right: sidebar.x, y: below }, "主区");
	// 标题栏里插件的按钮可点（标题栏整块能拖动窗口，按钮要排除在外）。
	const tab = page.locator(".qa-skeleton-tab");
	assert.equal(await tab.evaluate((node) => getComputedStyle(node).getPropertyValue("-webkit-app-region")), "no-drag");
	await tab.click();
	assert.equal(await page.evaluate(() => window.qaTabClicks), 1);
	assert.ok(await page.locator(".qa-skeleton-title #title").count(), "标题组在插件的标题栏里");
	await shot("skeleton-light");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("skeleton-dark");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 右栏在主区左边并排，停靠按钮隐藏；拖到最宽时主区至少留 310。
	await maximize();
	const full = await viewport();
	await by("workspace-panel-toggle").click();
	await until(() => rect("#workspace-panel"), "打开右栏");
	await until(() => page.evaluate(() => document.getElementById("workbench").dataset.panelSide === "left"), "右栏在左");
	let panel = await rect("#workspace-panel");
	const side = await rect(".sidebar");
	near(panel, { x: 0, y: below, bottom: full.h }, "右栏");
	near(await rect(".conversation"), { x: panel.right, right: side.x }, "并排的主区");
	assert.equal(await by("workspace-panel-dock").isVisible(), false, "停靠按钮隐藏");
	// 高分屏上默认宽度可能已到 920 上限：先用键盘调到最小（320），拖宽才有变化可比。
	await by("workspace-panel-resize").focus();
	await page.keyboard.press("Home");
	await until(async () => Math.abs((await rect("#workspace-panel")).width - 320) <= 1, "键盘调到最小");
	panel = await rect("#workspace-panel");
	// 几何上限：主区留 310 后的剩余，再与 62% 窗宽、920 取小（侧栏宽不变，右栏与主区之和拖动前后相同）。
	const limit = Math.min(Math.floor(full.w * 0.62), 920, panel.width + (await rect(".conversation")).width - 310);
	assert.ok(limit > panel.width + 40, `上限 ${limit} 离最小宽度太近，拖宽检查无效`);
	const handle = await rect("#workspace-panel-resize");
	await page.mouse.move(handle.x + 4, handle.y + 200);
	await page.mouse.down();
	await page.mouse.move(full.w - 20, handle.y + 200, { steps: 8 });
	await page.mouse.up();
	panel = await rect("#workspace-panel");
	const chat = await rect(".conversation");
	assert.ok(chat.width >= 309, `主区宽 ${chat.width}，应至少 310`);
	assert.ok(Math.abs(panel.width - limit) <= 2, `拖到最宽后右栏宽 ${panel.width}，应停在上限 ${limit}`);
	await shot("skeleton-panel");

	// 放大：盖住标题栏与上边区域以下的整块，侧栏与插件导航不可操作。
	await by("workspace-panel-expand").click();
	await until(async () => (await by("workspace-panel").getAttribute("data-maximized")) === "true", "放大右栏");
	near(await rect("#workspace-panel"), { x: 0, y: titlebar + top, right: full.w, bottom: full.h }, "放大的右栏");
	assert.deepEqual(
		await page.evaluate(() => [
			document.querySelector(".sidebar").inert,
			document.querySelector('[data-area="nav"]').inert,
		]),
		[true, true],
	);
	await shot("skeleton-maximized");
	await by("workspace-panel-expand").click();
	await until(async () => (await by("workspace-panel").getAttribute("data-maximized")) !== "true", "还原右栏");
	assert.deepEqual(
		await page.evaluate(() => [
			document.querySelector(".sidebar").inert,
			document.querySelector('[data-area="nav"]').inert,
		]),
		[false, false],
	);

	// 设置页落在主区，侧栏仍在右边。
	await openSetting("appearance");
	await until(() => rect("#management-page"), "设置页");
	const settingsSide = await rect(".sidebar");
	near(await rect("#management-page"), { x: 0, right: settingsSide.x, y: below }, "设置页");
	await shot("skeleton-settings");
	await back();

	// 内置浏览器：视图与页面视口重合；停用插件后右栏换到右边，视图跟着重报。
	await until(() => rect("#workspace-panel"), "右栏还开着");
	await by("panel-browser").click();
	await by("native-browser-address").fill(`${origin}/`);
	await by("native-browser-address").press("Enter");
	await until(viewMatches, "浏览器视图与视口重合", 20000);
	const before = await browserView();
	assert.ok(before.x < 10, `右栏在左时视图应贴左（${JSON.stringify(before)}）`);
	await shot("skeleton-browser");
	// 浏览器开着时换成尺寸相同、位置不同的骨架：视图尺寸不变（ResizeObserver 不触发），只能靠 flower-layout 重报到新位置。
	const shift = (await rect(".sidebar")).width;
	await page.evaluate(() => window.qaShift());
	await until(async () => (await browserView()).x > before.x + 10 && viewMatches(), "换骨架后视图重报");
	near(
		await browserView(),
		{ x: before.x + shift, y: before.y, width: before.width, height: before.height },
		"右移后的浏览器视图",
	);
	// 撤回第二套：露出第一套，视图回到原位。
	await page.evaluate(() => window.qaUnshift());
	await until(async () => (await browserView()).x < 10 && viewMatches(), "撤回骨架后视图重报");
	near(await browserView(), before, "撤回后的浏览器视图");
	await by("workspace-panel-close").click();

	// 窄窗：右栏从左边作为抽屉滑出，遮罩从标题栏下方开始。
	await resize(940, height);
	await until(() => page.evaluate(() => document.getElementById("workbench").hasAttribute("data-narrow")), "窄窗");
	const narrow = await viewport();
	await by("workspace-panel-toggle").click();
	await until(() => rect("#workspace-panel"), "打开抽屉");
	near(
		await rect("#workspace-panel"),
		{ x: 0, y: titlebar + top, bottom: narrow.h, width: Math.min(570, narrow.w - 22) },
		"左边的抽屉",
	);
	near(await rect("#workspace-panel-scrim"), { x: 0, right: narrow.w, y: titlebar }, "遮罩");
	await shot("skeleton-narrow");
	await by("workspace-panel-close").click();

	// 停用：回到内置布局；重新打开右栏时在右边，浏览器视图按新位置重报。
	await maximize();
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
	const swap = page.locator('[data-plugin="qa-skeleton"] [role="switch"]');
	await swap.click();
	await until(async () => (await swap.getAttribute("aria-checked")) === "false", "停用");
	await back();
	await until(
		() => page.evaluate(() => !document.getElementById("workbench").hasAttribute("data-skeleton")),
		"回到内置布局",
	);
	assert.equal(await page.locator('[data-area="nav"]').count(), 0);
	assert.equal(await page.locator(".qa-skeleton-tab").count(), 0);
	await by("workspace-panel-toggle").click();
	await until(() => rect("#workspace-panel"), "打开右栏");
	await until(
		() => page.evaluate(() => document.getElementById("workbench").dataset.panelSide === "right"),
		"右栏回到右边",
	);
	await by("panel-browser").click();
	await until(viewMatches, "停用后视图与视口重合", 20000);
	assert.ok((await browserView()).x > 300, "视图跟着右栏到了右边");
	near(await rect(".sidebar"), { x: 0 }, "侧栏回到左边");
	await by("workspace-panel-close").click();
	await resize(width, height);
	await until(async () => (await viewport()).w === width, "窗口复原");
	near(await rect(".sidebar"), { x: baseline.sidebar.x, width: baseline.sidebar.width }, "停用后的侧栏");
	near(await rect(".desktop-chrome"), { x: baseline.chrome.x, right: baseline.chrome.right }, "停用后的标题栏");
	await shot("skeleton-restored");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("插件骨架验收通过");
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
