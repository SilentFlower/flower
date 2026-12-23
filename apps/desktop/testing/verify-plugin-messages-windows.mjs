import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 消息编排验收（界面开放第 3 步）：开发中的测试插件把回复画成卡片（正文在左、步骤与子代理卡片在右，署名、状态、用量与操作按钮在底部，
// 消息头不放），提问只放标签、原文、附件与分享勾选（不放复制按钮）——加载前已显示的一轮随即重排；新的一轮流式输出、插话分段、
// 子代理卡片都在卡片里照常更新；失败的一轮按公开的 data-status 描红边，重试、重新回答、修订菜单照常；分享勾选高亮整个提问；
// 回复里选中文字出现工具条，侧边追问照常且不受编排影响；插件某轮出错时这一轮回到内置版式；停用后每轮回到内置结构。
// 全程没有页面错误与页面安全策略报错。浅色、深色各截编排后的会话。
// 用法：verify-plugin-messages-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plugin-messages-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const folder = join(evidence, "插件", "qa-messages");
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
		id: "qa-messages",
		name: "消息编排",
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
	ctx.messages.layout({
		reply(parts) {
			// 验收脚本置上 qaBreak 时，新出现的一轮故意出错。不按内容判断：刚发出的一轮首次编排时还没有提问原文。
			if (globalThis.qaBreak) throw new Error("这一轮画不了");
			const main = element("div", "qa-messages-main");
			main.append(parts.content, ...[parts.plan, parts.failure, parts.details, parts.deliverables, parts.changes].filter(Boolean));
			const side = element("div", "qa-messages-side");
			side.append(parts.steps);
			const foot = element("div", "qa-messages-foot");
			foot.append(parts.author, parts.status, parts.usage, parts.actions);
			const card = element("div", "qa-messages-card");
			card.append(main, side, foot);
			return card;
		},
		prompt(parts) {
			const ask = element("div", "qa-messages-ask");
			ask.append(parts.tags, parts.text, parts.files, parts.select);
			return ask;
		},
	});
}
`,
);
await writeFile(
	join(folder, "ui.css"),
	[
		".qa-messages-card { display: grid; grid-template-columns: minmax(0, 1fr) 220px; gap: 10px 14px; min-width: 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius-l); }",
		".qa-messages-main { display: grid; gap: 9px; min-width: 0; }",
		".qa-messages-side { min-width: 0; }",
		".qa-messages-foot { grid-column: 1 / -1; display: flex; align-items: center; gap: 10px; min-width: 0; padding-top: 8px; border-top: 1px solid var(--line); }",
		".qa-messages-ask { display: grid; justify-items: end; gap: 6px; }",
		'[data-part="turn"][data-status="failed"] .qa-messages-card { border-color: var(--danger); }',
	].join("\n"),
);
const childMarker = "你是主会话派出的子代理";
const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("\n");
const model = await startMockModel({
	titleReply: () => ({ text: "整理资料" }),
	attachmentReply(messages) {
		const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
		const last = messages.at(-1);
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		if (system.includes(childMarker))
			return last.role === "tool"
				? { text: "说明只有一个标题。" }
				: { toolCall: { name: "read_text_file", args: { path: "README.md" } } };
		if (system.includes("当前是侧边追问")) return { text: "侧边回答：这是标题。" };
		// 「慢：」开头的提问与插话先推理几秒，留出运行中插话的窗口。
		if (textOf(last).includes("慢："))
			return { reasoning: ["先核对。", "再汇总。"], reasoningDelay: 4000, text: `已处理：${textOf(last).slice(2, 8)}` };
		if (input.includes("子代理："))
			return last.role === "tool"
				? { text: "子代理已回报：说明只有一个标题。" }
				: {
						toolCall: { name: "subagent", args: { tasks: [{ agent: "scout", task: "读取说明并概括", title: "读取说明" }] } },
					};
		if (input.includes("整理资料"))
			return last.role === "tool"
				? { text: "资料只有一个标题。\n\n- 第一项：核对标题\n- 第二项：补充说明" }
				: { toolCall: { name: "read_text_file", args: { path: "README.md" } } };
		return { text: `照常回答：${input}` };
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
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("消息编排验收超时，看门狗结束进程");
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
async function send(text) {
	await by("prompt").fill(text);
	await until(() => by("send").isEnabled(), "可以发送");
	await by("prompt").press("Enter");
}
/** 主会话里提问原文为 text 的那一轮（最后一个）。 */
const turn = (text) =>
	page
		.locator('#timeline [data-part="turn"]')
		.filter({ has: page.locator('[data-role="user"]', { hasText: text }) })
		.last();
const finished = (text, timeout = 30000) =>
	turn(text).locator('[data-part="message-status"][data-state="succeeded"]').waitFor({ timeout });
/** 每轮回复容器的直接子元素（类名），核对内置结构。@returns {Promise<string[][]>} 各轮 */
const structure = () =>
	page.evaluate(() =>
		[...document.querySelectorAll('#timeline [data-part="message"][data-role="assistant"]')].map((reply) =>
			[...reply.children].map((node) => node.className),
		),
	);
/** 这一轮的零件是否都在插件卡片里、消息头与复制提问按钮看不见。 */
const arranged = (text) =>
	turn(text).evaluate((node) => {
		const card = node.querySelector('.message-layout[data-plugin="qa-messages"] > .qa-messages-card');
		const inside = (selector, holder) => Boolean(card?.querySelector(`${holder} ${selector}`));
		return {
			card: Boolean(card),
			body: inside('[data-part="message-body"]', ".qa-messages-main"),
			steps: inside('[data-part="message-steps"]', ".qa-messages-side"),
			status: inside('[data-part="message-status"]', ".qa-messages-foot"),
			buttons: inside('[data-part="message-buttons"]', ".qa-messages-foot"),
			head: Boolean(node.querySelector(".assistant-head")?.getClientRects().length),
			ask: Boolean(node.querySelector('[data-role="user"] .qa-messages-ask .user-message-text')),
			copyInput: Boolean(node.querySelector(".copy-input")?.getClientRects().length),
		};
	});
const cardShape = {
	card: true,
	body: true,
	steps: true,
	status: true,
	buttons: true,
	head: false,
	ask: true,
	copyInput: false,
};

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
	await pick(workspace);
	await chooseFolder(page);
	await until(async () => (await by("workspace-label").textContent()) === "项目资料", "选好工作区");

	// 加载插件前先有一轮：内置结构作为之后对照的基准。
	await send("整理资料");
	await finished("整理资料");
	const [builtin] = await structure();
	assert.deepEqual(builtin.slice(0, 3), ["assistant-head", "message-steps", "message-content"]);

	// 加载测试插件：已显示的一轮随即重排进卡片。
	await openPlugins();
	await pick(folder);
	await by("plugins-develop").click();
	await by("confirm-apply").click();
	await until(
		() => page.locator('[data-plugin="qa-messages"] .settings-row-hint').filter({ hasText: "开发中 · 已启用。" }).count(),
		"加载测试插件",
	);
	await backToWorkbench();
	assert.deepEqual(await arranged("整理资料"), cardShape);
	assert.equal(await turn("整理资料").locator(".qa-messages-side [data-part='step-list']").isVisible(), true);
	assert.match(await turn("整理资料").locator(".qa-messages-main").innerText(), /第二项：补充说明/);
	await shot("messages-card-light");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("messages-card-dark");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 新的一轮在插入页面前就排好：运行中即在卡片里；插话段插在卡片的正文里，结束后状态更新。
	await send("慢：核对二月预算");
	const slow = turn("慢：核对二月预算");
	await slow.locator('[data-part="message-status"][data-state="running"]').waitFor();
	assert.deepEqual(await arranged("慢：核对二月预算"), cardShape);
	await by("prompt").fill("慢：改成二月");
	await by("prompt").press("Enter");
	await page
		.locator("#queue .queue-item")
		.filter({ hasText: "慢：改成二月" })
		.getByRole("button", { name: "插话" })
		.click();
	await slow.locator(".qa-messages-main [data-part='message-content'] .steer-message").waitFor({ timeout: 30000 });
	await shot("messages-steer");
	await finished("慢：核对二月预算");
	await until(
		async () =>
			(await slow.locator(".qa-messages-main [data-part='message-body']").allInnerTexts())
				.at(-1)
				?.includes("已处理：改成二月"),
		"插话后的回复写进卡片里的正文",
	);

	// 子代理卡片在右侧的步骤组里。
	await send("子代理：读一下说明");
	await finished("子代理：读一下说明", 60000);
	await turn("子代理：读一下说明").locator(".qa-messages-side .subagent-card").waitFor();
	assert.match(await turn("子代理：读一下说明").locator(".qa-messages-main").innerText(), /子代理已回报/);

	// 失败的一轮按公开的 data-status 描红边；底部的「重试」照常，重试出的新一轮同样在卡片里。
	model.faults.push({ status: 401, body: { error: { message: "invalid key" } } });
	await send("失败：再试一次");
	const failed = page.locator('#timeline [data-part="turn"][data-status="failed"]').last();
	await failed.waitFor({ timeout: 30000 });
	const colors = await failed.evaluate((node) => {
		const probe = document.createElement("span");
		probe.style.color = "var(--danger)";
		document.body.append(probe);
		const danger = getComputedStyle(probe).color;
		probe.remove();
		return { border: getComputedStyle(node.querySelector(".qa-messages-card")).borderTopColor, danger };
	});
	assert.equal(colors.border, colors.danger);
	assert.equal(await failed.locator(".qa-messages-main .message-error").isVisible(), true);
	await shot("messages-failed");
	await failed.locator(".qa-messages-foot").getByRole("button", { name: "重试" }).click();
	await until(
		() =>
			page.locator('#timeline [data-part="turn"][data-status="succeeded"]').filter({ hasText: "失败：再试一次" }).count(),
		"重试成功",
		30000,
	);
	assert.deepEqual(await arranged("失败：再试一次"), cardShape);

	// 最后一轮的重新回答在底部：换下这一轮，新的一轮同样在卡片里；修订菜单能打开。
	const regenerate = turn("失败：再试一次").locator(".qa-messages-foot .regenerate-turn");
	await until(() => regenerate.isEnabled(), "可以重新回答");
	const requestBefore = await turn("失败：再试一次").getAttribute("data-request");
	await regenerate.click();
	await until(
		async () => {
			const now = turn("失败：再试一次");
			return (
				(await now.getAttribute("data-request")) !== requestBefore &&
				(await now.locator('[data-part="message-status"][data-state="succeeded"]').count())
			);
		},
		"重新回答完成",
		30000,
	);
	assert.deepEqual(await arranged("失败：再试一次"), cardShape);
	await turn("整理资料").locator(".qa-messages-foot .tier3-revise-turn").click({ force: true });
	await until(() => by("turn-revision-menu").isVisible(), "修订菜单");
	await page.keyboard.press("Escape");

	// 分享勾选：勾选框在插件的提问版式里，勾上后整个提问高亮。
	await by("conversation-actions-open").click();
	await page.locator('[data-share="image"]').click();
	await until(() => by("conversation-selection").isVisible(), "进入选择");
	await turn("整理资料").locator(".qa-messages-ask .tier3-select-message input").check();
	assert.equal(await by("conversation-selection-count").textContent(), "已选 1 条");
	const highlight = await turn("整理资料")
		.locator('[data-role="user"]')
		.evaluate((node) => getComputedStyle(node).backgroundColor);
	assert.notEqual(highlight, "rgba(0, 0, 0, 0)", "勾选的提问应高亮");
	await shot("messages-share");
	await by("conversation-selection-cancel").click();

	// 回复里选中文字：工具条出现；侧边追问照常，侧边的消息不受编排影响。
	const words = turn("整理资料").locator(".qa-messages-main [data-part='message-body'] li").first();
	await words.selectText();
	await until(() => by("selection-actions").isVisible(), "选中文字的工具条");
	await page.locator("#selection-actions [data-selection=side]").click();
	await by("side-chat-view").waitFor();
	await by("side-chat-prompt").fill("侧边：这是什么");
	await by("side-chat-send").click();
	await by("side-chat-timeline").getByText("侧边回答：这是标题。").waitFor({ timeout: 30000 });
	assert.equal(await page.locator("#side-chat-timeline .message-layout").count(), 0);
	assert.equal(await page.locator("#side-chat-timeline .assistant-head").last().isVisible(), true);
	await shot("messages-side");

	// 插件某轮出错：这一轮的回复回到内置版式（提问仍按插件），其他轮次不受影响。
	await page.evaluate(() => {
		window.qaBreak = true;
	});
	await send("坏：这一轮画不了");
	await turn("坏：这一轮画不了").waitFor();
	await page.evaluate(() => {
		window.qaBreak = false;
	});
	await finished("坏：这一轮画不了");
	const broken = await arranged("坏：这一轮画不了");
	assert.deepEqual(broken, {
		...cardShape,
		card: false,
		body: false,
		steps: false,
		status: false,
		buttons: false,
		head: true,
	});
	assert.deepEqual(await arranged("整理资料"), cardShape);

	// 停用：每轮回到内置结构，没有残留的外壳与隐藏容器。
	await openPlugins();
	const swap = page.locator('[data-plugin="qa-messages"] [role="switch"]');
	await swap.click();
	await until(async () => (await swap.getAttribute("aria-checked")) === "false", "停用");
	await backToWorkbench();
	for (const shape of await structure()) assert.deepEqual(shape, builtin);
	assert.equal(await page.locator("#timeline :is(.message-layout, .message-stash, .message-arranged)").count(), 0);
	assert.equal(await turn("整理资料").locator(".copy-input").count(), 1);
	await shot("messages-restored");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("消息编排验收通过");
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
