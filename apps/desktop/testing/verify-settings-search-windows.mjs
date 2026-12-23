import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 设置搜索、恢复默认、动效与提示时长验收（功能整理第 3、4 步）：设置栏目顶部搜「压缩」打开模型页并高亮「自动压缩」那一行，
// Esc 只清空搜索、栏目导航回来；自动压缩阈值、AI 自动审核、自动归纳、联网方式、代理改过后标「已自定义」，点「恢复默认」立即改回、
// 标记消失并已保存；弹窗、菜单与设置页打开时淡入（关闭立即消失），「减少动效」时动效时长为 0；「已复制回复原文。」约 2 秒后消失。
// 全程没有页面错误与页面安全策略报错。截图：搜索定位、带标记的设置页。
// 用法：verify-settings-search-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-settings-search-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
const model = await startMockModel({
	titleReply: () => ({ text: "打个招呼" }),
	attachmentReply: () => ({ text: "你好，有什么要处理的？" }),
});
await writeFile(
	join(store, "model.json"),
	JSON.stringify({
		version: 2,
		activeId: "local",
		services: [
			// 模型多到「自动压缩」排在模型页首屏以下，搜索打开后要靠滚动才能看到。
			{
				id: "local",
				name: "本机模型",
				baseUrl: model.baseUrl,
				modelId: model.modelId,
				models: [{ id: model.modelId }, ...Array.from({ length: 30 }, (_, index) => ({ id: `备用模型-${index + 1}` }))],
			},
		],
	}),
);

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("设置搜索验收超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	6 * 60 * 1000,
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
const pick = (path) =>
	app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, path);
const animation = (selector) =>
	page.evaluate((target) => getComputedStyle(document.querySelector(target)).animationName, selector);
/** 打开一个设置栏目。@param {string} id 栏目 */
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
/**
 * 改一项设置后应标「已自定义」，点「恢复默认」改回：标记跟在 anchor 后面。
 * @param {string} anchor 设置名元素的选择器 @param {() => Promise<void>} change 改动 @param {() => Promise<boolean>} restored 已改回
 */
async function customizeAndReset(anchor, change, restored) {
	const mark = page.locator(`${anchor} + .settings-custom`);
	assert.equal(await mark.count(), 0, `${anchor} 没改过时不应标记`);
	await change();
	await mark.getByText("已自定义").waitFor();
	await mark.getByRole("button", { name: "恢复默认" }).click();
	await until(restored, `${anchor} 恢复默认`);
	await until(async () => !(await mark.count()), `${anchor} 恢复后标记消失`);
}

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
	await app.evaluate(({ app, BrowserWindow }, expected) => {
		if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
			throw new Error("候选程序或隔离资料目录不匹配");
		BrowserWindow.getAllWindows()[0].setContentSize(1320, 860);
	}, profile);
	await until(() => by("prompt").isVisible(), "首页");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 提示时长：「已复制回复原文。」约 2 秒后淡出消失。
	await pick(workspace);
	await chooseFolder(page);
	await by("prompt").fill("你好");
	await until(() => by("send").isEnabled(), "可以发送");
	await by("prompt").press("Enter");
	await page.locator('#timeline [data-part="message-status"][data-state="succeeded"]').waitFor({ timeout: 30000 });
	await page.mouse.move(10, 10);
	await page.locator("#timeline .copy-reply:not(.copy-input)").last().click();
	const copied = page.locator('[data-part="toast-item"]').filter({ hasText: "已复制回复原文。" });
	await copied.waitFor();
	const shownAt = Date.now();
	await page.mouse.move(10, 10);
	await copied.waitFor({ state: "detached", timeout: 8000 });
	const stayed = Date.now() - shownAt;
	assert.ok(stayed >= 1500 && stayed <= 3500, `短提示停留 ${stayed} 毫秒，应约 2 秒`);

	// 菜单与弹窗打开时淡入，关闭立即消失。
	await by("composer-add").click();
	await page.locator("#composer-add-menu:popover-open").waitFor();
	assert.equal(await animation("#composer-add-menu"), "motion-fade-in");
	await page.keyboard.press("Escape");
	await page.evaluate(() => document.getElementById("shortcut-dialog").showModal());
	assert.equal(await animation("#shortcut-dialog"), "motion-surface-in");
	await page.keyboard.press("Escape");
	assert.equal(await page.locator("dialog[open]").count(), 0);

	// 设置搜索：搜「压缩」打开模型页，「自动压缩」那一行滚到视口里并高亮；设置页内容淡入。
	await by("theme-open").click();
	await by("sidebar-settings").waitFor();
	const search = by("settings-search");
	await search.fill("压缩");
	const result = by("settings-search-results").getByRole("button", { name: "模型与服务商 › 自动压缩" });
	await result.waitFor();
	assert.equal(await page.locator("#sidebar-settings [data-setting]:visible").count(), 0, "搜索时结果代替栏目导航");
	await result.click();
	const row = page.locator(".settings-row").filter({ has: by("compaction-auto-label") });
	await until(() => row.evaluate((node) => node.hasAttribute("data-located")), "自动压缩一行高亮");
	// 按实际滚动的容器判断：这一行完整落在它的可见范围里，而且确实滚动过（首屏放不下）。
	await until(
		() =>
			row.evaluate((node) => {
				let scroller = node.parentElement;
				while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
				if (!scroller || scroller.scrollTop <= 0) return false;
				const [box, view] = [node.getBoundingClientRect(), scroller.getBoundingClientRect()];
				return box.top >= view.top && box.bottom <= view.bottom;
			}),
		"自动压缩一行滚到可见范围里",
	);
	assert.equal(await animation("#model-dialog"), "motion-fade-in");
	await shot("settings-search");
	// Esc 只清空搜索，留在设置页，栏目导航回来；栏目数不变。
	await search.press("Escape");
	assert.equal(await search.inputValue(), "");
	assert.equal(await page.locator("#sidebar-settings [data-setting]:visible").count(), 13);
	assert.equal(await by("model-dialog").isVisible(), true);
	// 页内按条件隐藏的项搜不到：代理跟随系统时没有地址行。
	await search.fill("HTTP 代理地址");
	await by("settings-search-results").getByText("没有找到相关设置").waitFor();
	await search.press("Escape");

	// 已自定义与恢复默认。
	const state = () => page.evaluate(() => window.flower.state());
	await customizeAndReset(
		'label[for="compaction-threshold"]',
		() =>
			by("compaction-threshold").evaluate((node) => {
				node.value = "70";
				node.dispatchEvent(new Event("input"));
				node.dispatchEvent(new Event("change"));
			}),
		async () => (await by("compaction-threshold").inputValue()) === "80" && (await state()).compaction?.threshold === 80,
	);

	await openSetting("permissions");
	const review = page.locator("#auto-review-toggle-slot [role=switch]");
	await customizeAndReset(
		"#auto-review-title",
		() => review.click(),
		async () => (await review.getAttribute("aria-checked")) === "true" && (await state()).autoReview?.enabled === true,
	);

	await openSetting("memory");
	const learn = page.locator("#memory-auto-slot [role=switch]");
	await customizeAndReset(
		"#memory-auto-label",
		() => learn.click(),
		async () => (await learn.getAttribute("aria-checked")) === "true",
	);

	await openSetting("web");
	await customizeAndReset(
		"#web-mode-heading",
		async () => {
			await page.locator('#web-mode label:has(input[value="service"])').click();
			await shot("settings-customized");
		},
		() => page.locator('#web-mode input[value="native"]').isChecked(),
	);

	await openSetting("diagnostics");
	await customizeAndReset(
		"#proxy-mode-title",
		() => page.locator('#proxy-mode label:has(input[value="direct"])').click(),
		() => page.locator('#proxy-mode input[value="system"]').isChecked(),
	);

	// 「减少动效」时动效时长为 0。
	await page.emulateMedia({ reducedMotion: "reduce" });
	assert.equal(
		await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--motion-fast").trim()),
		"0ms",
	);

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("设置搜索、恢复默认、动效与提示时长验收通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	await model.close();
	globalThis.clearTimeout(watchdog);
}
