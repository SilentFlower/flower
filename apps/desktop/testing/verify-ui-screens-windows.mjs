import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 界面截图对照：同一套固定页面（首页、会话、菜单、右栏、设置各栏、确认框）在浅色与深色下各截一张，
// 用同一窗口尺寸、同一假模型与工作区，供改动前后的版本逐张比较（如样式收口、换肤）。只截图不断言外观，
// 结尾断言页面没有脚本错误。给出皮肤 id 时整套都在该皮肤下截（如示例皮肤与参照截图并排对照）。
// 用法：verify-ui-screens-windows.mjs <EXE> <新证据目录> <Playwright> [皮肤 id]
const [exeArg, evidenceArg, toolingArg, skinArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-ui-screens-windows.mjs <EXE> <新证据目录> <Playwright>",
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
await writeFile(join(workspace, "README.md"), "# 项目资料\n\n本周整理销售数据，输出汇总表。\n");
await writeFile(join(workspace, "销售.csv"), "地区,金额\n华东,120\n华南,80\n");
const reply = [
	"## 总结",
	"",
	"- 资料说明本周要**整理销售数据**。",
	"- 需要输出一份汇总表。",
	"",
	"```js",
	"const total = rows.reduce((sum, row) => sum + row.amount, 0);",
	"```",
	"",
	"| 地区 | 金额 |",
	"| --- | --- |",
	"| 华东 | 120 |",
	"| 华南 | 80 |",
].join("\n");
const model = await startMockModel({
	titleReply: () => ({ text: "整理销售数据" }),
	attachmentReply(messages) {
		if (messages.at(-1).role === "tool") return { text: reply };
		return { toolCall: { name: "read_text_file", args: { path: "README.md" } } };
	},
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
const shots = [];
const errors = [];
let mode = "light";
const shot = async (name) => {
	await setTimeout(450);
	// 外观页进入时会按已保存的偏好重绘，截图前核对实际深浅，避免把浅色页面记成深色。
	assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), mode, `${name} 的深浅不对`);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	shots.push(name);
	console.log(`截图：${name}`);
};
const watchdog = globalThis.setTimeout(
	() => {
		console.error("截图超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	10 * 60 * 1000,
);

async function until(check, description, timeout = 20000) {
	const end = Date.now() + timeout;
	do {
		try {
			if (await check()) return;
		} catch {}
		await setTimeout(120);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}`);
}

/** 切换浅色或深色并写入隔离资料目录的外观偏好（进入外观页也不会被改回）。@param {"light"|"dark"} next 模式 @returns {Promise<void>} */
async function scheme(next) {
	mode = next;
	await page.evaluate((value) => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: value }), next);
}
/** 打开弹层截图后按 Esc 关掉。@param {string} trigger 触发按钮 ID @param {string} name 截图名 @returns {Promise<void>} */
async function popover(trigger, name) {
	await by(trigger).click();
	await shot(name);
	await page.keyboard.press("Escape");
	await setTimeout(200);
}
/** 依次截设置各栏。@param {string} suffix 名字后缀 @param {string[]} [only] 只截这些栏目 @returns {Promise<void>} */
async function settings(suffix, only) {
	await by("theme-open").click();
	await until(() => by("sidebar-settings").isVisible(), "设置导航");
	for (const key of await page
		.locator("#sidebar-settings [data-setting]")
		.evaluateAll((nodes) => nodes.map((node) => node.dataset.setting))) {
		if (only && !only.includes(key)) continue;
		await page.locator(`#sidebar-settings [data-setting="${key}"]`).click();
		await shot(`settings-${key}-${suffix}`);
	}
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到会话");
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
	await app.evaluate(
		({ app, BrowserWindow, dialog }, { expected, folder }) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			BrowserWindow.getAllWindows()[0].setContentSize(1320, 860);
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ expected: profile, folder: workspace },
	);
	await until(() => by("prompt").isVisible(), "首页");
	if (skinArg) await page.evaluate((id) => window.flowerTheme.use(id), skinArg);
	await scheme("light");
	await shot("home-light");

	await chooseFolder(page);
	await by("prompt").fill("请读 README.md 并总结");
	await until(() => by("send").isEnabled(), "可以发送");
	await by("send").click();
	await until(() => page.locator(".assistant-message .markdown-reply table").count(), "回复完成", 60000);
	await until(async () => !(await page.locator(".assistant-message .cancel-task:visible").count()), "运行结束");
	await shot("conversation-light");
	// 动态部件标记要打在真实节点上（守卫测试只看得到源码）。
	const parts = await page.evaluate(() => ({
		row: document.querySelector('[data-part="session-row"] [data-part="session-title"]')?.textContent,
		user: document.querySelector('[data-part="turn"] [data-part="message"][data-role="user"]')?.textContent,
		header:
			document.querySelector('[data-part="message"][data-role="assistant"] > [data-part="message-header"]') !== null,
		body:
			document.querySelector('[data-part="message"][data-role="assistant"] [data-part="message-body"] table') !== null,
		steps: document.querySelector('[data-part="message"][data-role="assistant"] [data-part="step-list"]') !== null,
		thinking: document.querySelector('[data-part="message"][data-role="assistant"] [data-part="thinking"]') !== null,
	}));
	// 改造前的版本没有标记，只截图对照；有标记的版本逐项核对。
	if (await page.locator('[data-region="app"]').count()) {
		assert.equal(parts.row, "整理销售数据");
		assert.match(parts.user, /请读 README\.md 并总结/);
		assert.deepEqual([parts.header, parts.body, parts.steps, parts.thinking], [true, true, true, true]);
	}
	await page.locator(".step-list summary").first().click();
	await shot("conversation-steps-light");

	await popover("composer-add", "menu-composer-add-light");
	await popover("model-picker-open", "menu-model-light");
	await popover("write-mode-open", "menu-permission-light");
	await page.locator(".managed-row").first().hover();
	await page.locator(".managed-row .sidebar-options").first().click();
	await shot("menu-session-light");
	await page.locator('#sidebar-options [data-operation="delete"]').click();
	await shot("dialog-delete-light");
	await by("sidebar-cancel").click();

	await page.keyboard.press("Control+J");
	await until(() => by("workspace-panel").isVisible(), "右栏");
	await shot("panel-files-light");
	await by("panel-git").click();
	await shot("panel-git-light");
	await page.keyboard.press("Control+J");

	await settings("light");

	await scheme("dark");
	await shot("conversation-dark");
	await popover("composer-add", "menu-composer-add-dark");
	await popover("model-picker-open", "menu-model-dark");
	await page.keyboard.press("Control+J");
	await until(() => by("workspace-panel").isVisible(), "右栏");
	await shot("panel-files-dark");
	await page.keyboard.press("Control+J");
	await settings("dark", ["models", "appearance", "mcp", "permissions"]);
	await page.keyboard.press("Control+N");
	await until(() => by("empty").isVisible(), "首页");
	await shot("home-dark");

	assert.deepEqual(errors, []);
	await writeFile(join(evidence, "screens.json"), JSON.stringify({ shots, errors }, null, "\t"));
	console.log(JSON.stringify({ shots: shots.length }));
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
