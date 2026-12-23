import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 回复扩展与公共部件验收（插件能力第 3 步）：示例插件用 pack 打包、经「安装插件…」安装后不重启即生效——设置页用公共部件
// （标题区、分组、设置行、状态行），字号与内置「插件」页一致，里面的开关能切换示例的输入框编排与卡片式回复；插件皮肤可选；主会话回复里的 hello-steps 代码块输出中标「生成中」、完成后画成步骤卡片；回复按钮完成后才出现，
// 排在内置按钮之前并靠右，点击拿到这条回复的原文；回复操作排到末尾的皮肤里插件按钮跟着排到末尾；停用插件后按钮撤下、
// 代码块变回普通代码块，设置页与输入框按钮一并撤下，重新启用后恢复。全程没有页面错误与页面安全策略报错。浅色、深色各截回复。
// 用法：verify-plugin-reply-windows.mjs <EXE> <新证据目录> <Playwright> <plugin-kit 目录>
const [exeArg, evidenceArg, toolingArg, kitArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && kitArg,
	"用法：verify-plugin-reply-windows.mjs <EXE> <新证据目录> <Playwright> <plugin-kit 目录>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const kit = resolve(kitArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const folder = join(evidence, "开发中", "hello");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
const run = promisify(execFile);

await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await cp(join(kit, "examples", "hello"), folder, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
// 第一次对话：先输出到代码块闭合，停 3 秒（回复仍在运行，插件画「生成中」），再输出最后一句并结束。
const streamed = "按这几步整理：\n\n```hello-steps\n读取明细\n分组求和\n输出汇总表\n```\n\n";
const replyText = `${streamed}静默之后的内容。`;
const model = await startMockModel({
	titleReply: () => ({ text: "整理销售数据" }),
	faults: [{ silenceMs: 3000, text: streamed }],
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
		console.error("回复扩展验收超时，看门狗结束进程");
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
/** 让选择框返回指定路径。@param {string} path 文件或文件夹 */
const pick = (path) =>
	app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, path);
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
async function openPlugins() {
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
}
async function backToConversation() {
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到会话");
}
const feedback = () => page.locator('[aria-labelledby="plugins-title"] > p.feedback').textContent();
const reply = () => page.locator('#timeline [data-part="message"][data-role="assistant"]').last();
const actionButton = () => reply().locator('[data-part="message-action"][data-id="hello-count"]');
/** 最后一条回复里插件按钮、内置按钮与正文的位置。@returns {Promise<object>} 实测值 */
const layout = () =>
	page.evaluate(() => {
		const node = [...document.querySelectorAll('#timeline [data-part="message"][data-role="assistant"]')].at(-1);
		const box = (item) => item.getBoundingClientRect();
		const action = node.querySelector('[data-part="message-action"]');
		const copy = node.querySelector(".copy-reply");
		const status = node.querySelector('[data-part="message-status"]');
		const body = [...node.querySelectorAll('[data-part="message-body"]')].at(-1);
		// 与紧随其后、显示着的内置按钮（最后一轮是重新回答）的间距。
		let next = action.nextElementSibling;
		while (next && !next.getClientRects().length) next = next.nextElementSibling;
		return {
			beforeBuiltins: action.nextElementSibling?.classList.contains("cancel-task"),
			gap: Math.round(box(next).left - box(action).right),
			sameRow: Math.abs(box(action).top - box(copy).top) < 2,
			rightAligned: Math.abs(box(copy).right - box(node).right) < 2,
			rightOfStatus: box(action).left > box(status).right,
			belowBody: box(action).top >= box(body).bottom - 1,
		};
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
	await app.evaluate(({ app, BrowserWindow }, expected) => {
		if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
			throw new Error("候选程序或隔离资料目录不匹配");
		BrowserWindow.getAllWindows()[0].setContentSize(1320, 860);
	}, profile);
	await until(() => by("prompt").isVisible(), "首页");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 示例插件打包后安装。
	const packed = join(evidence, "hello.flower-plugin");
	await run(process.execPath, [join(kit, "flower-plugin.mjs"), "pack", folder, packed], { cwd: evidence });
	await openPlugins();
	await pick(packed);
	await by("plugins-install").click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").textContent(), "安装插件「你好插件」？");
	await by("confirm-apply").click();
	await until(async () => (await feedback()) === "已安装「你好插件」1.0.0。", "安装示例插件");

	// 设置页：公共部件与内置设置页同一结构与字号；状态行点按钮后显示问候语。
	const builtinTitle = await page
		.locator("#plugins-title")
		.evaluate((node) => getComputedStyle(node).fontSize + getComputedStyle(node).fontWeight);
	await openSetting("hello");
	const pane = page.locator(".management-pane:visible");
	await until(() => pane.locator(".hello-greeting").isVisible(), "插件设置页");
	const title = pane.locator('[class="management-heading"] h2');
	assert.equal(await title.textContent(), "你好插件");
	assert.equal(
		await title.evaluate((node) => getComputedStyle(node).fontSize + getComputedStyle(node).fontWeight),
		builtinTitle,
	);
	assert.equal(await pane.locator('[data-part="settings-group"] h3').textContent(), "问候");
	// 问候、招呼次数，输入框编排、卡片式回复、自己的输入区与发送键、纯文字回复、换一种骨架的开关，共七行。
	assert.equal(await pane.locator('[data-part="settings-row"]').count(), 7);
	await pane.getByRole("button", { name: "打个招呼" }).click();
	await until(async () => (await pane.locator('p[role="status"]').textContent()).length > 0, "状态行显示问候语");
	assert.match(await pane.locator('[data-part="settings-row"]').nth(1).textContent(), /已经打过 1 次招呼。/);
	// 示例的输入框编排开关：打开后按钮栏挪到输入区上方，关掉回到 Flower 的版式。
	const onTop = pane.getByRole("switch", { name: "输入框按钮放到上面" });
	await onTop.click();
	await until(() => page.locator("#composer .hello-composer").count(), "示例输入框编排生效");
	assert.equal(
		await page.evaluate(() => document.querySelector(".hello-composer").firstElementChild.className),
		"composer-toolbar",
	);
	await onTop.click();
	await until(async () => !(await page.locator("#composer .hello-composer").count()), "关掉后恢复");
	// 示例的零件替换开关：输入区换成带字数的编辑器、发送键换成文字；关掉回到 Flower 自带的（细节由 verify-plugin-parts 验收）。
	const own = pane.getByRole("switch", { name: "自己的输入区与发送键" });
	await own.click();
	await until(() => page.locator("#composer .hello-editor").count(), "示例输入区替换生效");
	assert.equal(await page.locator("#send .hello-send").textContent(), "发送");
	await own.click();
	await until(async () => !(await page.locator("#composer .part-replacement").count()), "关掉后恢复内置输入区");
	await shot("plugin-settings");
	await backToConversation();

	// 主会话回复：代码块输出中标「生成中」，回复按钮还没出现。
	await pick(workspace);
	await chooseFolder(page);
	await by("prompt").fill("列出整理步骤");
	await until(() => by("send").isEnabled(), "可以发送");
	await by("send").click();
	await until(() => reply().locator(".hello-steps-note").isVisible(), "代码块输出中", 30000);
	assert.equal(await reply().locator(".hello-steps-note").textContent(), "生成中…");
	assert.equal(await reply().locator('[data-part="message-action"]').count(), 0);
	await shot("reply-streaming");

	// 完成后：再画一次最终结果；回复按钮出现，排在内置按钮之前并与复制按钮同一行靠右。
	await until(async () => !(await reply().locator(".cancel-task:visible").count()), "回复结束", 30000);
	await until(async () => !(await reply().locator(".hello-steps-note").count()), "完成后重画");
	assert.deepEqual(await reply().locator('[data-part="message-block"] .hello-steps li').allTextContents(), [
		"读取明细",
		"分组求和",
		"输出汇总表",
	]);
	await actionButton().waitFor();
	assert.equal(await actionButton().getAttribute("aria-label"), "统计字数");
	const top = await layout();
	assert.deepEqual(
		{ ...top, gap: top.gap >= 0 && top.gap <= 12 },
		{ beforeBuiltins: true, gap: true, sameRow: true, rightAligned: true, rightOfStatus: true, belowBody: false },
		JSON.stringify(top),
	);
	await shot("reply-done-light");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("reply-done-dark");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 点击拿到这条回复的原文。
	await actionButton().click();
	await page
		.locator('[data-part="toast-item"]')
		.filter({ hasText: `这条回复有 ${[...replyText].length} 个字符。` })
		.waitFor();

	// 示例插件的皮肤可选，变量生效。
	await page.evaluate(() => window.flowerTheme.use("hello-dusk"));
	await until(
		() =>
			page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim() === "#f6f1ea"),
		"示例皮肤生效",
	);
	await shot("reply-done-dusk");

	// 回复操作排到末尾的皮肤：插件按钮跟着内置按钮排到正文下方。
	await page.evaluate(() => window.flowerTheme.use("clear"));
	await until(async () => (await layout()).belowBody, "插件按钮排到末尾");
	const bottom = await layout();
	assert.ok(bottom.sameRow && bottom.beforeBuiltins, JSON.stringify(bottom));
	await shot("reply-done-clear");
	await page.evaluate(() => window.flowerTheme.use("flower"));

	// 示例的卡片式回复：打开后回复画成卡片，消息头隐藏，署名、状态与按钮（含插件按钮）在卡片底部；关掉回到 Flower 的版式。
	const cards = async () => {
		await openSetting("hello");
		await pane.getByRole("switch", { name: "卡片式回复" }).click();
		await backToConversation();
	};
	await cards();
	await reply().locator(".hello-card .hello-card-foot").waitFor();
	assert.equal(await reply().locator(".hello-card-foot [data-part='message-status']").isVisible(), true);
	assert.equal(
		await reply().locator(".hello-card-foot [data-part='message-action'][data-id='hello-count']").isVisible(),
		true,
	);
	assert.equal(await reply().locator(".hello-card [data-part='message-block'] .hello-steps").isVisible(), true);
	assert.equal(await reply().locator(".assistant-head").isVisible(), false);
	await shot("reply-card");
	await cards();
	await until(async () => !(await reply().locator(".hello-card").count()), "卡片式回复关掉后恢复");
	assert.equal(await reply().locator(".assistant-head").isVisible(), true);

	// 停用：按钮撤下、代码块变回普通代码块；重新启用后恢复。
	const toggle = async (enabled) => {
		await openPlugins();
		const swap = page.locator('[data-plugin="hello"] [role="switch"]');
		if ((await swap.getAttribute("aria-checked")) !== String(enabled)) await swap.click();
		await until(
			async () => (await feedback()) === `已${enabled ? "启用" : "停用"}「你好插件」。`,
			enabled ? "启用" : "停用",
		);
		await backToConversation();
	};
	const composerButton = () => page.locator('[data-part="composer-button"][data-id="hello"]');
	const settingEntry = () => page.locator('#sidebar-settings [data-setting="hello"]');
	assert.equal(await composerButton().count(), 1);
	await toggle(false);
	await until(async () => !(await reply().locator("[data-block]").count()), "代码块变回普通代码块");
	assert.equal(await reply().locator('[data-part="message-action"]').count(), 0);
	assert.equal(await composerButton().count(), 0);
	assert.equal(await settingEntry().count(), 0);
	assert.equal(await reply().locator(".code-block .code-language").textContent(), "hello-steps");
	await shot("plugin-disabled");
	await toggle(true);
	await until(async () => (await reply().locator(".hello-steps li").count()) === 3, "重新启用后恢复");
	await actionButton().waitFor();
	assert.equal(await composerButton().count(), 1);
	assert.equal(await settingEntry().count(), 1);

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("回复扩展验收通过");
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
