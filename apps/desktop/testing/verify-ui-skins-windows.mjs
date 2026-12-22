import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 示例皮肤验收（UI 调整第 ④ 步）：外观页选皮肤；清朗、暖纸、紧凑三款的变量与样式表在真实页面上生效
// （会话卡片、回复操作排到末尾且不署名、浅色代码块按浅色高亮、衬线正文、紧凑刻度）；同为深色的两款皮肤互切时窗口底色跟着变；
// 重新加载时首帧已按快照套用；停用插件立即回落 Flower，重启时快照里的皮肤没登记也回落。每款皮肤浅色、深色各截首页、会话、菜单与外观页。
// 用法：verify-ui-skins-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(process.platform === "win32" && toolingArg, "用法：verify-ui-skins-windows.mjs <EXE> <新证据目录> <Playwright>");
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const themeFile = join(store, "window-theme.json");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n\n本周整理销售数据，输出汇总表。\n");
await writeFile(join(workspace, "汇总.js"), "const total = rows.length;\n");
const reply = [
	"## 汇总方法",
	"",
	"用 `reduce` 按地区累加金额，步骤如下：",
	"",
	"- 读取**销售明细**。",
	"- 按地区分组求和。",
	"- 输出汇总表。",
	"",
	"```js",
	"const total = rows.reduce((sum, row) => sum + row.amount, 0);",
	'console.log("合计", total);',
	"```",
	"",
	"| 地区 | 金额 |",
	"| --- | --- |",
	"| 华东 | 120 |",
	"| 华南 | 80 |",
].join("\n");
const plain = (message) =>
	typeof message.content === "string"
		? message.content
		: (message.content ?? []).map((part) => part.text ?? "").join("\n");
const model = await startMockModel({
	titleReply: (body) => ({ text: body.includes("慢：") ? "核对预算" : "整理销售数据" }),
	attachmentReply(messages) {
		const last = messages.at(-1);
		// 「慢：」开头的提问与插话先推理几秒，留出插话已送达、后面正文还没到的窗口；回复很短，用来看用量明细的浮出方向。
		if (plain(last).includes("慢："))
			return { reasoning: ["先核对。", "再汇总。"], reasoningDelay: 4000, text: `已处理：${plain(last).slice(2, 8)}` };
		if (last.role === "tool") return { text: reply };
		return { toolCall: { name: "read_text_file", args: { path: "README.md" } } };
	},
	usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 },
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
const watchdog = globalThis.setTimeout(
	() => {
		console.error("示例皮肤验收超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	12 * 60 * 1000,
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
const use = (id) => page.evaluate((skin) => window.flowerTheme.use(skin), id);
const skin = () => page.evaluate(() => window.flowerTheme.skin);
let scheme = "light";
const mode = async (value) => {
	scheme = value;
	await page.evaluate((next) => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: next }), value);
};
const shot = async (name) => {
	await setTimeout(450);
	assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), scheme, `${name} 的深浅不对`);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	console.log(`截图：${name}`);
};
/** 最后一条回复里各部分的位置与样式，供核对排布。@returns {Promise<object>} 实测值 */
const replyLayout = () =>
	page.evaluate(() => {
		const reply = [...document.querySelectorAll('[data-part="message"][data-role="assistant"]')].at(-1);
		const box = (node) => node?.getBoundingClientRect();
		const bodies = [...reply.querySelectorAll('[data-part="message-body"]')];
		const copy = reply.querySelector(".copy-reply");
		const status = reply.querySelector('[data-part="message-status"]');
		const block = reply.querySelector(".code-block");
		const keyword = reply.querySelector(".hljs-keyword");
		const table = reply.querySelector(".markdown-table-scroll");
		const style = (node) => getComputedStyle(node);
		return {
			author: style(reply.querySelector('[data-part="message-author"]')).display,
			copyBelowBody: box(copy).top >= box(bodies.at(-1)).bottom - 1,
			copyBelowStatus: box(copy).top >= box(status).bottom - 1,
			statusDivider: style(status).borderBottomWidth,
			codeBackground: style(block).backgroundColor,
			codeBorder: style(block).borderTopColor,
			keyword: style(keyword).color,
			tableBorder: style(table).borderTopWidth,
			bodyFont: style(bodies[0]).fontFamily,
		};
	});
/** 从侧栏打开那段会话，等回复显示出来。@returns {Promise<void>} */
async function openConversation() {
	await page.locator('[data-part="session-row"]').filter({ hasText: "整理销售数据" }).first().click();
	await until(() => page.locator('[data-part="message-body"] table').count(), "回到会话");
}
/** 浅色、深色各截首页、会话、两个菜单与外观页。@param {string} id 皮肤 @returns {Promise<void>} */
async function tour(id) {
	await openConversation();
	await shot(`${id}-conversation-${scheme}`);
	for (const [trigger, name] of [
		["model-picker-open", "menu-model"],
		["composer-add", "menu-add"],
	]) {
		await by(trigger).click();
		await shot(`${id}-${name}-${scheme}`);
		await page.keyboard.press("Escape");
		await setTimeout(200);
	}
	await by("theme-open").click();
	await page.locator('#sidebar-settings [data-setting="appearance"]').click();
	await until(() => page.locator(".theme-skins input").count(), "外观页");
	await shot(`${id}-appearance-${scheme}`);
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到会话");
	await page.keyboard.press("Control+N");
	await until(() => by("empty").isVisible(), "首页");
	await shot(`${id}-home-${scheme}`);
}

try {
	await launch();
	await mode("light");
	await chooseFolder(page);
	await by("prompt").fill("请读 README.md 并说明怎么汇总");
	await until(() => by("send").isEnabled(), "可以发送");
	await by("send").click();
	await until(() => page.locator('[data-part="message-body"] table').count(), "回复完成", 60000);
	await until(async () => !(await page.locator(".assistant-message .cancel-task:visible").count()), "运行结束");
	await page.screenshot({ path: join(evidence, "flower-conversation-light.png") });

	// 外观页：列出已登记的皮肤，点选即换并提示。
	await by("theme-open").click();
	await page.locator('#sidebar-settings [data-setting="appearance"]').click();
	await until(() => page.locator(".theme-skins input").count(), "皮肤选项");
	assert.deepEqual(await page.locator(".theme-skins label").allTextContents(), ["Flower", "清朗", "暖纸", "紧凑"]);
	await page.locator(".theme-skins").getByText("清朗", { exact: true }).click();
	await until(async () => (await skin()) === "clear", "外观页换成清朗");
	await page.locator(".theme-feedback").filter({ hasText: "已换成「清朗」皮肤。" }).waitFor();
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到会话");

	// 清朗浅色：白色会话卡片、回复操作在末尾且不署名、状态下有分隔线、浅色代码块按浅色高亮、表格无外框。
	assert.equal(await css("--canvas"), "#ffffff");
	await until(async () => (await background()) === "#ffffff", "清朗浅色窗口底色");
	const card = await page.evaluate(() => ({
		app: getComputedStyle(document.querySelector('[data-region="app"]')).backgroundColor,
		corner: getComputedStyle(document.querySelector('[data-region="main"]')).borderTopLeftRadius,
		newSession: getComputedStyle(document.querySelector('[data-part="new-session"]')).borderTopWidth,
	}));
	assert.deepEqual(card, { app: "rgb(247, 248, 250)", corner: "20px", newSession: "1px" });
	const clearLight = await replyLayout();
	assert.deepEqual(
		{ ...clearLight, bodyFont: undefined },
		{
			author: "none",
			copyBelowBody: true,
			copyBelowStatus: true,
			statusDivider: "1px",
			codeBackground: "rgb(246, 247, 249)",
			codeBorder: "rgba(0, 0, 0, 0)",
			keyword: "rgb(207, 34, 46)",
			tableBorder: "0px",
			bodyFont: undefined,
		},
	);
	// 源码查看器跟着代码区深浅：浅色底，关键字用浅色一组的语法色。
	await page.keyboard.press("Control+J");
	await until(() => by("workspace-panel").isVisible(), "右栏");
	await page.locator("#workspace-panel").getByText("汇总.js", { exact: true }).click();
	const viewer = page.frameLocator(".panel-code-frame");
	await until(async () => (await viewer.locator(".view-line").count()) > 0, "源码查看器");
	// Monaco 异步着色，等关键字出现浅色一组的颜色。
	const monaco = () =>
		viewer
			.locator(".monaco-editor")
			.first()
			.evaluate((node) => ({
				background: getComputedStyle(node.querySelector(".monaco-editor-background")).backgroundColor,
				colors: [...node.querySelectorAll(".view-line span span")].map((span) => getComputedStyle(span).color),
			}));
	await until(async () => (await monaco()).colors.includes("rgb(207, 34, 46)"), "源码查看器按浅色取关键字颜色");
	assert.equal((await monaco()).background, "rgb(246, 247, 249)");
	await shot("clear-viewer-light");
	await page.keyboard.press("Control+J");

	// 插话：气泡仍按内容收窄、靠右；插话送达而后面的正文还没到时，回复操作另起一行，不挤进气泡那一行。
	await page.keyboard.press("Control+N");
	await until(() => by("empty").isVisible(), "首页");
	await by("prompt").fill("慢：核对二月预算");
	await by("send").click();
	const slow = page.locator('[data-part="turn"]').filter({ hasText: "慢：核对二月预算" });
	await slow.locator('[data-part="message-status"][data-state="running"]').waitFor();
	await by("prompt").fill("慢：改成二月");
	await by("send").click();
	await page
		.locator("#queue .queue-item")
		.filter({ hasText: "慢：改成二月" })
		.getByRole("button", { name: "插话" })
		.click();
	await slow.locator(".steer-message").waitFor({ timeout: 30000 });
	const steer = await slow.evaluate((turn) => {
		const reply = turn.querySelector('[data-part="message"][data-role="assistant"]');
		const box = reply.getBoundingClientRect();
		const bubble = reply.querySelector(".steer-message").getBoundingClientRect();
		const cancel = reply.querySelector(".cancel-task");
		return {
			state: reply.querySelector('[data-part="message-status"]').dataset.state,
			right: Math.round(box.right - bubble.right),
			narrow: bubble.width < box.width * 0.9,
			cancelBelow: !cancel.hidden && cancel.getBoundingClientRect().top >= bubble.bottom - 1,
		};
	});
	await shot("clear-steer-light");
	assert.deepEqual(steer, { state: "running", right: 0, narrow: true, cancelBelow: true });
	await slow.locator('[data-part="message-status"][data-state="succeeded"]').waitFor({ timeout: 30000 });
	// 用量明细整块落在会话滚动区内：上方放不下（短回复）时向下浮出。
	await slow.locator(".turn-usage-total").hover();
	await setTimeout(300);
	const usageCard = await slow.evaluate((turn) => {
		const scroll = document.getElementById("thread-scroll").getBoundingClientRect();
		const box = turn.querySelector(".turn-usage-card").getBoundingClientRect();
		return {
			inside: box.top >= scroll.top && box.bottom <= scroll.bottom,
			below: turn.querySelector(".turn-usage").hasAttribute("data-below"),
		};
	});
	await shot("clear-usage-light");
	assert.equal(usageCard.inside, true, `用量明细被裁切：${JSON.stringify(usageCard)}`);
	await page.mouse.move(5, 5);
	// 用量所在行贴近会话区顶部时（往回翻看较早的一轮），上方放不下，明细改向下浮出，仍整块在滚动区内。
	await openConversation();
	await by("prompt").fill("请再读一遍 README.md");
	await by("send").click();
	await until(async () => (await page.locator('[data-part="message-body"] table').count()) === 2, "第二轮回复", 60000);
	await until(async () => !(await page.locator(".assistant-message .cancel-task:visible").count()), "第二轮结束");
	const first = page.locator('[data-part="turn"]').first();
	await first.evaluate((turn) => {
		const scroll = document.getElementById("thread-scroll");
		scroll.scrollTop +=
			turn.querySelector(".turn-usage").getBoundingClientRect().top - scroll.getBoundingClientRect().top - 50;
	});
	await setTimeout(300);
	await first.locator(".turn-usage-total").hover();
	await setTimeout(300);
	const topCard = await first.evaluate((turn) => {
		const scroll = document.getElementById("thread-scroll").getBoundingClientRect();
		const total = turn.querySelector(".turn-usage-total").getBoundingClientRect();
		const box = turn.querySelector(".turn-usage-card").getBoundingClientRect();
		return {
			room: Math.round(total.top - scroll.top),
			below: turn.querySelector(".turn-usage").hasAttribute("data-below") && box.top >= total.bottom,
			inside: box.top >= scroll.top && box.bottom <= scroll.bottom,
		};
	});
	await shot("clear-usage-below-light");
	assert.ok(topCard.room < 80, `没能把用量行翻到会话区顶部附近：${JSON.stringify(topCard)}`);
	assert.deepEqual({ ...topCard, room: undefined }, { room: undefined, below: true, inside: true });
	await page.mouse.move(5, 5);
	await tour("clear");

	// 清朗深色：代码区回到深色高亮；同为深色的暖纸与清朗互切，窗口底色与记录跟着变。
	await mode("dark");
	await until(async () => (await background()) === "#161618", "清朗深色窗口底色");
	assert.equal(await css("--code-scheme"), "dark");
	await tour("clear");
	await openConversation();
	assert.equal((await replyLayout()).keyword, "rgb(255, 123, 114)");
	await use("paper");
	await until(async () => (await background()) === "#262624", "暖纸深色窗口底色");
	await until(async () => (await saved()).dark?.background === "#262624", "记下暖纸深色底色");
	await use("clear");
	await until(async () => (await saved()).dark?.background === "#161618", "换回清朗深色底色");

	// 暖纸：衬线正文、陶土橙强调、操作在末尾且不署名。
	await use("paper");
	await tour("paper");
	await mode("light");
	await until(async () => (await background()) === "#faf9f5", "暖纸浅色窗口底色");
	assert.equal(await css("--accent"), "#c2603f");
	await openConversation();
	const paper = await replyLayout();
	assert.match(paper.bodyFont, /^Georgia/);
	assert.deepEqual([paper.author, paper.copyBelowBody, paper.keyword], ["none", true, "rgb(207, 34, 46)"]);
	await tour("paper");

	// 紧凑：只换刻度，颜色仍是 Flower；会话行与菜单条目变矮，回复操作留在消息头。
	await use("compact");
	assert.equal(await css("--canvas"), "#f3f3f1");
	assert.equal(await css("--text-l"), "13px");
	const compact = await page.evaluate(() => ({
		row: Math.round(document.querySelector('[data-part="session-row"]').getBoundingClientRect().height),
	}));
	assert.ok(compact.row <= 27, `紧凑的会话行应约 26px：${compact.row}`);
	await openConversation();
	const compactReply = await replyLayout();
	assert.deepEqual([compactReply.author, compactReply.copyBelowBody], ["contents", false]);
	await tour("compact");
	await mode("dark");
	await tour("compact");

	// 首帧：重新加载时在首次绘制前已按快照套用皮肤变量与样式表（样式表 blocking="render"）。
	await mode("light");
	await use("clear");
	await page.addInitScript(() =>
		requestAnimationFrame(() => {
			window.firstFrame = {
				canvas: getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim(),
				actions: getComputedStyle(document.documentElement).getPropertyValue("--layout-message-actions").trim(),
				app: getComputedStyle(document.querySelector('[data-region="app"]')).backgroundColor,
			};
		}),
	);
	await page.reload();
	await until(() => by("prompt").isVisible(), "重新加载后的首页");
	assert.deepEqual(await until(() => page.evaluate(() => window.firstFrame), "首帧记录"), {
		canvas: "#ffffff",
		actions: "bottom",
		app: "rgb(247, 248, 250)",
	});
	assert.equal(await skin(), "clear");

	// 停用插件：立即回落 Flower、清快照、撤下皮肤样式表；重新启用后皮肤回到清单，但不自动换回。
	assert.equal(await page.evaluate(() => window.flowerPlugins.setEnabled("skins", false)), true);
	assert.equal(await skin(), "flower");
	assert.equal(await css("--canvas"), "#f3f3f1");
	assert.equal(await page.evaluate(() => localStorage.getItem("flower.desktop.skin.v1")), null);
	assert.equal(await page.locator('link[data-href*="plugins/skins/"]').count(), 0);
	await until(async () => (await background()) === "#f3f3f1", "停用后 Flower 浅色窗口底色");
	assert.deepEqual(
		(await page.evaluate(() => window.flowerTheme.skins)).map(({ id }) => id),
		["flower"],
	);
	assert.equal(await page.evaluate(() => window.flowerPlugins.setEnabled("skins", true)), true);
	assert.deepEqual(
		(await page.evaluate(() => window.flowerTheme.skins)).map(({ id }) => id),
		["flower", "clear", "paper", "compact"],
	);
	assert.equal(await skin(), "flower");

	// 重启时插件已停用、快照还是暖纸：皮肤没登记，回落 Flower 并清快照。
	await use("paper");
	await page.evaluate(() => localStorage.setItem("flower.desktop.plugins.v1", JSON.stringify({ disabled: ["skins"] })));
	await app.close();
	await launch();
	await until(async () => (await skin()) === "flower", "快照里的皮肤没登记时回落");
	assert.equal(await page.evaluate(() => localStorage.getItem("flower.desktop.skin.v1")), null);
	await until(async () => (await background()) === "#f3f3f1", "回落后的 Flower 浅色窗口底色");
	await page.screenshot({ path: join(evidence, "fallback-light.png") });
	assert.deepEqual(errors, []);
	console.log("示例皮肤验收通过");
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
