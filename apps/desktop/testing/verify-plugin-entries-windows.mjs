import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 交互入口验收（界面开放二期第 4 步）：开发中的测试插件在右键菜单（回复、提问、回复里的链接与路径、选中文字、输入框、侧栏会话行）、
// 快捷键、系统通知与托盘里各加入口。主进程里替换 Menu.buildFromTemplate、Menu.prototype.popup、Tray.prototype.setContextMenu 与
// Notification.prototype.show 截获菜单与通知（不弹出），再调用菜单项的 click、触发通知的 click。核对：插件条目排在 Flower 的条目之后、
// 标插件名，点击拿到右键的对象（链接是真实地址）；when 按目标显隐；快捷键生效、撞键有提示、列在「快捷键」设置页；窗口在前台时通知
// 改成提示条，在后台时是标题为「插件名：标题」的系统通知，点击回到对应会话或打开插件页面，超过每分钟 5 条被限；托盘条目在「打开」
// 与「退出」之间、点击执行；页面重新加载后不留重复的托盘条目、菜单照常；停用后都撤下。全程没有页面错误与页面安全策略报错。
// 用法：verify-plugin-entries-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plugin-entries-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const folder = join(evidence, "插件", "qa-entries");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await mkdir(folder, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
await writeFile(
	join(folder, "flower-plugin.json"),
	JSON.stringify({ id: "qa-entries", name: "入口", version: "1.0.0", flower: "1.0", renderer: "ui.mjs" }),
);
await writeFile(
	join(folder, "ui.mjs"),
	`export function activate(ctx) {
	window.qaEntries = [];
	const log = (name) => (target) => window.qaEntries.push([name, JSON.parse(JSON.stringify(target ?? null))]);
	ctx.menus.add({ id: "message", title: "记下消息", target: "message", onClick: log("message") });
	ctx.menus.add({ id: "asked", title: "只在提问", target: "message", when: (target) => target.role === "user", onClick: log("asked") });
	ctx.menus.add({ id: "selection", title: "记下选中", target: "selection", onClick: log("selection") });
	ctx.menus.add({ id: "link", title: "记下链接", target: "link", onClick: log("link") });
	ctx.menus.add({ id: "composer", title: "记下输入框", target: "composer", onClick: log("composer") });
	ctx.menus.add({ id: "session", title: "记下会话", target: "session", onClick: log("session") });
	ctx.menus.add({ id: "file", title: "记下文件", target: "file", onClick: log("file") });
	ctx.shortcuts.add({ id: "press", key: "Mod+Shift+K", title: "记下快捷键", onPress: () => log("shortcut")() });
	ctx.shortcuts.add({ id: "clash", key: "Mod+Shift+K", title: "撞键", onPress() {} });
	ctx.tray.add({ id: "tray", title: "记下托盘", onClick: () => log("tray")() });
	ctx.pages.add({ id: "qa-entries-page", title: "入口页", mount(el) { el.append(ctx.components.element("p", "qa-entries-page", "入口页")); } });
	window.qaNotify = (options) => ctx.notify(options);
	window.qaState = () => ({ selected: ctx.state().selected, sessions: ctx.state().sessions.map(({ id }) => id) });
}
`,
);
const model = await startMockModel({
	titleReply: () => ({ text: "入口会话" }),
	attachmentReply: (messages) => {
		const input = messages.findLast(({ role }) => role === "user");
		const text =
			typeof input?.content === "string" ? input.content : (input?.content ?? []).map((part) => part.text ?? "").join("");
		return { text: `收到：${text.slice(0, 12)}。看[文档](https://example.com/doc)，改的是 \`README.md\`。` };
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
const errors = [];
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("交互入口验收超时，看门狗结束进程");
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
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
async function back() {
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到工作台");
}
async function send(text) {
	await by("prompt").fill(text);
	await until(() => by("send").isEnabled(), "可以发送");
	await by("prompt").press("Enter");
	await until(
		() =>
			page
				.locator('#timeline [data-part="turn"]')
				.filter({ has: page.locator('[data-role="user"]', { hasText: text }) })
				.locator('[data-part="message-status"][data-state="succeeded"]')
				.count(),
		`「${text}」回答完成`,
		30000,
	);
}
const recorded = () => page.evaluate(() => window.qaEntries.splice(0));
/** 截获到的原生菜单个数。@returns {Promise<number>} 个数 */
const menuCount = () => app.evaluate(() => globalThis.qaMenus.length);
/**
 * 右键后等主进程弹出（截获）菜单，返回各项的标题（分隔线为 "-"）。
 * @param {() => Promise<void>} open 右键操作 @returns {Promise<string[]>} 菜单
 */
async function nativeMenu(open) {
	const before = await menuCount();
	await open();
	await until(async () => (await menuCount()) > before, "弹出右键菜单");
	return app.evaluate(() => globalThis.qaMenus.at(-1).map((item) => (item.type === "separator" ? "-" : item.label)));
}
/** 点最近一次菜单里的某项。@param {string} label 标题 */
const choose = (label) =>
	app.evaluate((_electron, wanted) => {
		const item = globalThis.qaMenus.at(-1).find((entry) => entry.label === wanted);
		if (!item) throw new Error(`菜单里没有「${wanted}」`);
		item.click();
	}, label);
const trayLabels = () =>
	app.evaluate(() => (globalThis.qaTray ?? []).map((item) => (item.type === "separator" ? "-" : item.label)));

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
	await app.evaluate(({ app, BrowserWindow, Menu, Notification, Tray }, expected) => {
		if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
			throw new Error("候选程序或隔离资料目录不匹配");
		const window = BrowserWindow.getAllWindows()[0];
		window.setContentSize(1320, 860);
		// 截获菜单与通知：记下模板、不弹出；窗口是否在前台由验收决定（隔离桌面上焦点不确定）。
		globalThis.qaMenus = [];
		globalThis.qaNotices = [];
		globalThis.qaFocused = true;
		const build = Menu.buildFromTemplate.bind(Menu);
		Menu.buildFromTemplate = (template) => Object.assign(build(template), { qaTemplate: template });
		Menu.prototype.popup = function () {
			globalThis.qaMenus.push(this.qaTemplate ?? []);
		};
		const setMenu = Tray.prototype.setContextMenu;
		// 托盘菜单每次重建都记下（只记标题），核对页面重新加载时先回到只有内置项的菜单。
		globalThis.qaTrays = [];
		Tray.prototype.setContextMenu = function (menu) {
			globalThis.qaTray = menu?.qaTemplate;
			globalThis.qaTrays.push((menu?.qaTemplate ?? []).map((item) => (item.type === "separator" ? "-" : item.label)));
			return setMenu.call(this, menu);
		};
		Notification.prototype.show = function () {
			globalThis.qaNotices.push(this);
		};
		window.isFocused = () => globalThis.qaFocused;
	}, profile);
	await until(() => by("prompt").isVisible(), "首页");
	assert.equal((await page.evaluate(() => window.flower.desktopUpdateState())).trayAvailable, true, "候选程序有托盘");
	await pick(workspace);
	await chooseFolder(page);
	await until(async () => (await by("workspace-label").textContent()) === "项目资料", "选好工作区");
	await send("第一个问题");

	// 加载测试插件；同一插件撞了自己的快捷键，提示未生效。
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
	await pick(folder);
	await by("plugins-develop").click();
	await by("confirm-apply").click();
	await until(
		() => page.locator('[data-plugin="qa-entries"] .settings-row-hint').filter({ hasText: "开发中 · 已启用。" }).count(),
		"加载测试插件",
	);
	await until(
		() => page.locator("#toasts").filter({ hasText: "插件「入口」的快捷键 Ctrl+Shift+K 与「入口」冲突，未生效" }).count(),
		"撞键提示",
	);
	await back();

	// 托盘：插件条目在「打开」与「退出」之间、标插件名；点击执行。
	await until(async () => (await trayLabels()).includes("记下托盘 · 入口"), "托盘出现插件条目");
	assert.deepEqual(await trayLabels(), ["打开 Flower Desktop", "-", "记下托盘 · 入口", "-", "退出 Flower Desktop"]);
	await app.evaluate(() => globalThis.qaTray.find((item) => item.label === "记下托盘 · 入口").click());
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "托盘条目执行");
	assert.deepEqual(await recorded(), [["tray", null]]);

	const { selected: first } = await page.evaluate(() => window.qaState());
	const reply = page.locator('#timeline [data-part="message-body"]').first();

	// 回复正文空白处：消息目标是回复；没有 Flower 自己的条目时只有插件条目、不加分隔线。
	const box = await reply.boundingBox();
	let menu = await nativeMenu(() => page.mouse.click(box.x + box.width - 8, box.y + 6, { button: "right" }));
	assert.deepEqual(menu, ["记下消息 · 入口"]);
	await choose("记下消息 · 入口");
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "消息条目执行");
	let [[name, target]] = await recorded();
	assert.equal(name, "message");
	assert.deepEqual(
		{ ...target, text: target.text.slice(0, 9) },
		{
			kind: "message",
			surface: "main",
			sessionId: first,
			turnId: target.turnId,
			role: "assistant",
			text: "收到：第一个问题。",
		},
	);

	// 提问气泡：when 让「只在提问」出现。
	menu = await nativeMenu(() =>
		page.locator('#timeline [data-role="user"] .user-message-text').first().click({ button: "right" }),
	);
	assert.deepEqual(menu, ["记下消息 · 入口", "只在提问 · 入口"]);
	await choose("只在提问 · 入口");
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "提问条目执行");
	[[name, target]] = await recorded();
	assert.deepEqual([name, target.role, target.text], ["asked", "user", "第一个问题"]);

	// 回复里的链接：给真实地址（链接的 href 是 #），所在的回复一并有条目。
	menu = await nativeMenu(() => reply.locator("a[data-markdown-url]").click({ button: "right" }));
	assert.deepEqual(menu, ["记下链接 · 入口", "记下消息 · 入口"]);
	await choose("记下链接 · 入口");
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "链接条目执行");
	assert.deepEqual(await recorded(), [["link", { kind: "link", url: "https://example.com/doc", text: "文档" }]]);

	// 回复里的路径：Flower 的路径菜单之后是插件条目。
	await until(() => reply.locator('code[data-workspace-path="README.md"]').count(), "路径核对完成");
	menu = await nativeMenu(() => reply.locator('code[data-workspace-path="README.md"]').click({ button: "right" }));
	assert.equal(menu[0], "预览");
	assert.deepEqual(menu.slice(-2), ["-", "记下文件 · 入口"]);
	await choose("记下文件 · 入口");
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "文件条目执行");
	assert.deepEqual(await recorded(), [
		["file", { kind: "file", sessionId: first, path: "README.md", directory: false }],
	]);

	// 回复里选中文字：Flower 的复制、引用、侧边追问之后是插件条目，带上所在的回复。
	await reply.evaluate((node) => {
		const range = document.createRange();
		range.selectNodeContents(node.querySelector("p") ?? node);
		getSelection().removeAllRanges();
		getSelection().addRange(range);
	});
	menu = await nativeMenu(() => reply.click({ button: "right" }));
	assert.deepEqual(menu, ["复制", "-", "引用", "侧边追问", "-", "记下选中 · 入口"]);
	await choose("记下选中 · 入口");
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "选中条目执行");
	[[name, target]] = await recorded();
	assert.deepEqual([name, target.surface, target.sessionId], ["selection", "main", first]);
	assert.match(target.text, /^收到：第一个问题/);
	await page.evaluate(() => getSelection().removeAllRanges());

	// 输入框：Flower 的编辑操作之后是插件条目，拿到输入框的文字。
	await by("prompt").fill("草稿里的字");
	menu = await nativeMenu(() => by("prompt").click({ button: "right" }));
	assert.deepEqual(menu, ["剪切", "复制", "粘贴", "-", "全选", "-", "记下输入框 · 入口"]);
	await choose("记下输入框 · 入口");
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "输入框条目执行");
	assert.deepEqual(await recorded(), [["composer", { kind: "composer", text: "草稿里的字" }]]);
	await by("prompt").fill("");

	// 侧栏会话行：HTML 菜单末尾，分隔线之后。
	await page.locator('[data-part="session-row"][aria-current="true"]').click({ button: "right" });
	await until(() => by("sidebar-options").isVisible(), "会话菜单");
	assert.ok(await page.locator("#sidebar-options hr + [data-plugin-item]").count(), "插件条目在分隔线之后");
	await shot("entries-session-menu");
	await page.locator("#sidebar-options [data-plugin-item]").filter({ hasText: "记下会话 · 入口" }).click();
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "会话条目执行");
	assert.deepEqual(await recorded(), [["session", { kind: "session", sessionId: first }]]);

	// 快捷键：生效，并列在「快捷键」设置页的「插件」分组。
	await by("prompt").focus();
	await page.keyboard.press("Control+Shift+K");
	await until(async () => (await page.evaluate(() => window.qaEntries.length)) > 0, "快捷键执行");
	assert.deepEqual(await recorded(), [["shortcut", null]]);
	await openSetting("shortcuts");
	const listed = page.locator("#shortcut-settings-list .shortcut-group").filter({ hasText: "插件" });
	await until(() => listed.filter({ hasText: "记下快捷键 · 入口" }).count(), "设置页列出插件快捷键");
	assert.equal(await listed.filter({ hasText: "撞键" }).count(), 0, "没生效的不列");
	await shot("entries-shortcuts");
	await back();

	// 通知：前台时改成提示条，「查看」回到会话；后台时是系统通知，点击回到会话或打开插件页面；每分钟超过 5 条被限。
	await by("new-session").click();
	await send("第二个问题");
	const { selected: second } = await page.evaluate(() => window.qaState());
	assert.notEqual(second, first);
	assert.deepEqual(await page.evaluate((id) => window.qaNotify({ title: "构建", body: "完成了", session: id }), first), {
		shown: false,
		reason: "focused",
	});
	const toast = page.locator("#toasts").filter({ hasText: "入口：构建 完成了" });
	await until(() => toast.count(), "前台的提示条");
	await toast.getByRole("button", { name: "查看" }).click();
	await until(async () => (await page.evaluate(() => window.qaState())).selected === first, "提示条回到会话");
	await by("new-session").click();
	await until(async () => (await page.evaluate(() => window.qaState())).selected !== first, "离开第一个会话");
	await app.evaluate(() => {
		globalThis.qaFocused = false;
	});
	assert.deepEqual(await page.evaluate((id) => window.qaNotify({ title: "构建", body: "完成了", session: id }), first), {
		shown: true,
	});
	const notice = await app.evaluate(() => {
		const item = globalThis.qaNotices.at(-1);
		return { title: item.title, body: item.body };
	});
	assert.deepEqual(notice, { title: "入口：构建", body: "完成了" });
	await app.evaluate(() => globalThis.qaNotices.at(-1).emit("click"));
	await until(async () => (await page.evaluate(() => window.qaState())).selected === first, "通知回到会话");
	assert.deepEqual(await page.evaluate(() => window.qaNotify({ body: "看看入口页", page: "qa-entries-page" })), {
		shown: true,
	});
	await app.evaluate(() => globalThis.qaNotices.at(-1).emit("click"));
	await until(() => page.locator("#plugin-page-qa-entries-page").isVisible(), "通知打开插件页面");
	await back();
	await assert.rejects(
		page.evaluate(() => window.qaNotify({ body: "别的页面", page: "plugins" })),
		/不是这个插件登记的/,
	);
	for (const body of ["四", "五"])
		assert.equal((await page.evaluate((text) => window.qaNotify({ body: text }), body)).shown, true);
	assert.deepEqual(await page.evaluate(() => window.qaNotify({ body: "六" })), { shown: false, reason: "limited" });
	await app.evaluate(() => {
		globalThis.qaFocused = true;
	});

	// 页面重新加载：主进程先清空旧页面的登记（托盘先回到只有内置项），新页面重报后托盘条目只有一份，菜单照常。
	const rebuilt = await app.evaluate(() => globalThis.qaTrays.length);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.reload());
	await until(() => by("prompt").isVisible(), "重新加载后的工作台", 30000);
	await until(() => page.evaluate(() => Array.isArray(window.qaEntries)), "插件重新加载");
	await until(async () => (await trayLabels()).includes("记下托盘 · 入口"), "托盘条目重报");
	assert.equal((await trayLabels()).filter((label) => label === "记下托盘 · 入口").length, 1);
	const sequence = await app.evaluate((_electron, from) => globalThis.qaTrays.slice(from), rebuilt);
	const cleared = sequence.findIndex((labels) => !labels.includes("记下托盘 · 入口"));
	assert.ok(cleared >= 0, `重新加载时托盘没有先清空（${JSON.stringify(sequence)}）`);
	assert.deepEqual(sequence[cleared], ["打开 Flower Desktop", "-", "退出 Flower Desktop"]);
	assert.ok(
		sequence.slice(cleared).some((labels) => labels.includes("记下托盘 · 入口")),
		"清空之后新页面重报",
	);
	menu = await nativeMenu(() => by("prompt").click({ button: "right" }));
	assert.equal(menu.at(-1), "记下输入框 · 入口");

	// 停用：托盘条目、菜单条目与快捷键都撤下。
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
	const swap = page.locator('[data-plugin="qa-entries"] [role="switch"]');
	await swap.click();
	await until(async () => (await swap.getAttribute("aria-checked")) === "false", "停用");
	await back();
	await until(async () => !(await trayLabels()).includes("记下托盘 · 入口"), "托盘条目撤下");
	assert.deepEqual(await trayLabels(), ["打开 Flower Desktop", "-", "退出 Flower Desktop"]);
	menu = await nativeMenu(() => by("prompt").click({ button: "right" }));
	assert.deepEqual(menu, ["剪切", "复制", "粘贴", "-", "全选"]);
	await by("prompt").focus();
	await page.keyboard.press("Control+Shift+K");
	await setTimeout(300);
	assert.deepEqual(await page.evaluate(() => window.qaEntries.length), 0);

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("交互入口验收通过");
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
