import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 输入框编排验收（界面开放第 2 步）：开发中的测试插件把输入框改成「上排模型与权限、下排 + 输入区 发送」，不放计划、目标、联网与上下文——
// 零件在插件版式里且都在输入框内；没放的按钮看不见；「@」补全工作区文件、「/」菜单、粘贴长文本变成附件且附件显示在输入框顶部、
// 回车发送、运行中排队、↑ 召回上一条、打开模型菜单都照常；上下文用量放在最左时详情卡向右展开、完整可见；
// 开发重载换编排时正在输入的输入框不丢焦点与文字；停用插件后输入框回到内置结构，工具栏宽度重新计算。
// 全程没有页面错误与页面安全策略报错。浅色、深色各截编排后的输入框。
// 用法：verify-plugin-composer-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plugin-composer-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const folder = join(evidence, "插件", "qa-composer");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await mkdir(folder, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
await writeFile(
	join(folder, "flower-plugin.json"),
	JSON.stringify({
		id: "qa-composer",
		name: "输入框编排",
		version: "1.0.0",
		flower: "1.0",
		renderer: "ui.mjs",
		styles: ["ui.css"],
	}),
);
await writeFile(
	join(folder, "ui.mjs"),
	`export function activate(ctx) {
	const { element } = ctx.components;
	ctx.composer.layout({
		render(parts) {
			const top = element("div", "qa-composer-top");
			top.append(parts.context, parts.model, parts.permission, parts.workspace);
			const bottom = element("div", "qa-composer-row");
			bottom.append(parts.add, parts.input, parts.send);
			const box = element("div", "qa-composer-box");
			box.append(top, bottom);
			return box;
		},
	});
}
`,
);
await writeFile(
	join(folder, "ui.css"),
	[
		".qa-composer-box { display: grid; gap: 6px; }",
		".qa-composer-top { display: flex; gap: 6px; }",
		".qa-composer-row { display: flex; align-items: flex-end; gap: 8px; }",
		".qa-composer-row textarea { flex: 1; }",
	].join("\n"),
);
// 第一条消息回复前停 3 秒（运行中再发一条应进入排队），之后的立即回复。
const model = await startMockModel({
	titleReply: () => ({ text: "整理资料" }),
	attachmentReply: () => ({ text: "收到。" }),
	faults: [{ silenceMs: 3000, text: "正在处理" }],
});
await writeFile(
	join(store, "model.json"),
	JSON.stringify({
		version: 2,
		activeId: "local",
		services: [
			{ id: "local", name: "本机模型", baseUrl: model.baseUrl, modelId: model.modelId, models: [{ id: model.modelId }] },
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
		console.error("输入框编排验收超时，看门狗结束进程");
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
const pick = (path) =>
	app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, path);
async function openPlugins() {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator('#sidebar-settings [data-setting="plugins"]').click();
	await until(() => by("plugins-install").isVisible(), "插件页");
}
async function backToWorkbench() {
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到工作台");
}
/** 输入框的直接子元素（ID 或类名），核对内置结构。@returns {Promise<string[]>} 顺序 */
const structure = () =>
	page.evaluate(() => [...document.getElementById("composer").children].map((node) => node.id || node.className));
const visible = (id) => by(id).isVisible();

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
	const builtin = await structure();

	// 加载测试插件：输入框换成插件的版式。
	await openPlugins();
	await pick(folder);
	await by("plugins-develop").click();
	await by("confirm-apply").click();
	await until(
		() => page.locator('[data-plugin="qa-composer"] .settings-row-hint').filter({ hasText: "开发中 · 已启用。" }).count(),
		"加载测试插件",
	);
	await backToWorkbench();
	assert.deepEqual(await structure(), [
		"mention-list",
		"attachment",
		"composer-chips",
		"composer-layout",
		"composer-stash",
	]);
	assert.equal(
		await page.evaluate(() =>
			["send", "prompt", "composer-add"].every((id) =>
				document.querySelector(".qa-composer-row").contains(document.getElementById(id)),
			),
		),
		true,
	);
	for (const id of ["plan-mode", "goal-mode", "web-mode-open", "context-meter"])
		assert.equal(await visible(id), false, `${id} 没放应看不见`);
	await shot("composer-layout-light");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("composer-layout-dark");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 选工作区（工作区按钮在插件版式的上排）。
	await pick(workspace);
	await chooseFolder(page);
	await until(async () => (await by("workspace-label").textContent()) === "项目资料", "选好工作区");

	// 「@」补全工作区文件，「/」菜单。
	await by("prompt").fill("@READ");
	await by("mention-list").locator(".mention-option").filter({ hasText: "README.md" }).waitFor();
	const [list, box] = [await by("mention-list").boundingBox(), await by("composer").boundingBox()];
	assert.ok(list.y + list.height <= box.y + 1, "补全列表浮在输入框上方");
	await by("prompt").press("Enter");
	// 选中的文件作为附件标签加到输入框顶部（插件没放附件区也看得见）。
	await by("attachment").getByText("README.md").waitFor();
	assert.equal(await by("prompt").inputValue(), "");
	await by("prompt").fill("/pla");
	await by("mention-list").locator(".mention-option").filter({ hasText: "/plan" }).waitFor();
	await by("prompt").fill("");

	// 粘贴长文本变成附件，附件显示在输入框顶部（插件没放附件区也看得见）。
	const lines = Array.from({ length: 25 }, (_, index) => `第 ${index + 1} 行资料${"，补充说明".repeat(100)}`);
	await by("prompt").evaluate((node, text) => {
		const data = new DataTransfer();
		data.setData("text/plain", text);
		node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
	}, lines.join("\r\n"));
	await by("attachment").getByText("粘贴的文本（25 行）.txt").waitFor();
	assert.equal(await visible("attachment"), true);
	await shot("composer-attachment");

	// 回车发送；运行中 Ctrl + 回车再发一条进入排队；结束后排队的发出。
	await by("prompt").fill("整理一下资料");
	await until(() => by("send").isEnabled(), "可以发送");
	await by("prompt").press("Enter");
	await until(async () => (await by("send").getAttribute("data-state")) === "stop", "运行中发送键变为停止");
	await by("prompt").fill("再补一句");
	await by("prompt").press("Control+Enter");
	await until(() => by("queue").isVisible(), "排队");
	await shot("composer-queue");
	await until(
		async () => (await page.locator('#timeline [data-part="message"][data-role="assistant"]').count()) >= 2,
		"排队的一条也发出",
		30000,
	);
	await until(async () => (await by("send").getAttribute("data-state")) !== "stop", "运行结束", 30000);

	// ↑ 召回上一条；模型菜单能打开。
	await by("prompt").focus();
	await page.keyboard.press("ArrowUp");
	assert.equal(await by("prompt").inputValue(), "再补一句");
	await page.keyboard.press("Escape");
	await by("model-picker-open").click();
	await until(() => by("model-picker").isVisible(), "模型菜单");
	await page.keyboard.press("Escape");

	// 上下文用量在最左：悬停时详情卡向右展开，完整落在会话区里。
	await until(() => by("context-usage").isVisible(), "上下文用量出现", 20000);
	await by("context-usage").hover();
	await until(() => by("context-detail").evaluate((node) => getComputedStyle(node).visibility === "visible"), "详情卡");
	const [card, area] = [await by("context-detail").boundingBox(), await page.locator(".conversation").boundingBox()];
	assert.ok(
		card.x >= area.x && card.x + card.width <= area.x + area.width,
		`详情卡 ${JSON.stringify(card)} 应在会话区 ${JSON.stringify(area)} 里`,
	);
	await shot("composer-context");
	await page.mouse.move(10, 10);

	// 开发重载（改插件文件）换一次编排：正在输入的输入框不丢焦点，没发的文字还在。
	await by("prompt").fill("还没发出去的话");
	await by("prompt").focus();
	const stamp = () =>
		page.evaluate(() => document.querySelector('link[data-plugin][href*="//qa-composer/"]')?.getAttribute("href") ?? "");
	const before = await stamp();
	await writeFile(join(folder, "ui.css"), `${await readFile(join(folder, "ui.css"), "utf8")}\n/* 改一下 */\n`);
	await until(async () => {
		const now = await stamp();
		return now && now !== before;
	}, "开发重载");
	await until(() => page.locator(".qa-composer-row").count(), "重载后编排生效");
	assert.equal(await page.evaluate(() => document.activeElement?.id), "prompt");
	assert.equal(await by("prompt").inputValue(), "还没发出去的话");
	await by("prompt").fill("");

	// 停用：回到内置结构，工具栏宽度重新计算（先写一个认得出的值，重算后应被换掉）。
	await page.evaluate(() =>
		document.querySelector("#composer .composer-toolbar").style.setProperty("--composer-end-min", "4321px"),
	);
	await openPlugins();
	const swap = page.locator('[data-plugin="qa-composer"] [role="switch"]');
	await swap.click();
	await until(async () => (await swap.getAttribute("aria-checked")) === "false", "停用");
	await backToWorkbench();
	assert.deepEqual(await structure(), builtin);
	for (const id of ["plan-mode", "goal-mode", "web-mode-open"]) assert.equal(await visible(id), true, `${id} 应回来`);
	await until(
		() =>
			page.evaluate(() => {
				const value = document.querySelector("#composer .composer-toolbar").style.getPropertyValue("--composer-end-min");
				return value && value !== "4321px" && Number.parseFloat(value) > 0;
			}),
		"工具栏宽度重新计算",
	);
	await shot("composer-restored");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("输入框编排验收通过");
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
