import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 群聊与侧边追问验收（界面开放二期第 2 步）：开发中的测试插件只给侧边追问与群聊登记（surfaces），主会话不受影响——
// 主会话回复里的 qa-mini 代码块仍是普通代码块、没有插件按钮与编排；侧边追问里代码块画成插件内容、回复编排成卡片、有插件按钮；
// 群聊成员的发言编排成卡片（名字、正文、按钮），正文换成插件的实现并带发言成员的名字，插件按钮排在复制之前，点击拿到群与成员；
// 停用插件后侧边追问与群聊都回到 Flower 自带的。全程没有页面错误与页面安全策略报错。浅色、深色各截侧边追问与群聊。
// 用法：verify-plugin-surfaces-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plugin-surfaces-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "项目资料");
const folder = join(evidence, "插件", "qa-surfaces");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);
await mkdir(workspace);
await mkdir(folder, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
await writeFile(
	join(folder, "flower-plugin.json"),
	JSON.stringify({
		id: "qa-surfaces",
		name: "群聊与侧边追问",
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
	window.qaClicks = [];
	ctx.messages.addAction({
		id: "qa-mark",
		title: "标记",
		icon: "sparkle",
		surfaces: ["side", "group"],
		when: () => true,
		onClick: (reply) => window.qaClicks.push(reply),
	});
	ctx.messages.addBlock({
		lang: "qa-mini",
		surfaces: ["side", "group"],
		render(code, el, { done }) {
			el.append(element("p", "qa-mini", "迷你图 " + code + (done ? " 完成" : " 生成中")));
		},
	});
	ctx.messages.layout({
		surfaces: ["side", "group"],
		reply(parts) {
			const card = element("div", "qa-side-card");
			card.append(parts.header, parts.content);
			return card;
		},
		member(parts) {
			const card = element("div", "qa-member-card");
			const head = element("div", "qa-member-head");
			head.append(parts.avatar, parts.name, parts.status, parts.actions);
			card.append(head, parts.body, parts.files, parts.failure);
			return card;
		},
	});
	ctx.messages.replace({
		part: "body",
		surfaces: ["group"],
		mount(el) {
			const text = element("p", "qa-member-body");
			el.append(text);
			return {
				update(state) {
					text.textContent = (state.member ? state.member.name + "：" : "") + state.text;
				},
			};
		},
	});
}
`,
);
await writeFile(
	join(folder, "ui.css"),
	[
		".qa-side-card, .qa-member-card { display: grid; gap: 8px; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius-l); background: var(--surface); }",
		".qa-member-head { display: flex; align-items: center; gap: 8px; }",
		".qa-mini, .qa-member-body { margin: 0; }",
	].join("\n"),
);

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("\n");
// 按系统提示区分：伙伴「甲」说一次，其他伙伴没话说；侧边追问与主会话各回一段带 qa-mini 代码块的回答。
let spoke = false;
const model = await startMockModel({
	titleReply: () => ({ text: "整理资料" }),
	attachmentReply(messages) {
		const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
		if (system.includes("你是用户的伙伴「甲」") && !spoke) {
			spoke = true;
			return { text: "甲的回答。" };
		}
		if (system.includes("你是用户的伙伴")) return { text: "NO_REPLY" };
		if (system.includes("当前是侧边追问")) return { text: "侧边回答。\n\n```qa-mini\n3,4\n```" };
		return { text: "主会话回答。\n\n```qa-mini\n1,2\n```" };
	},
});

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("群聊与侧边追问验收超时，看门狗结束进程");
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
	// 群聊时主会话的输入框藏着，按看得见的那个等。
	await until(() => page.locator("#composer:visible, #group-chat:visible").count(), "回到工作台");
}
const mainReply = () => page.locator('#timeline [data-part="message"][data-role="assistant"]').first();
const sideReply = () => page.locator("#side-chat-timeline .assistant-message").last();
const memberTurn = () => page.locator("#group-timeline .group-member", { hasText: "甲" }).first();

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
	await page.evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "主服务", baseUrl, modelId: "local-test", apiKey: "" }),
		model.baseUrl,
	);
	for (const [name, preset] of [
		["甲", "a01"],
		["乙", "a02"],
	])
		await page.evaluate((input) => window.flower.savePartner(input), {
			name,
			intro: `${name}的简介`,
			persona: "",
			writeMode: "read",
			model: null,
			avatar: { preset },
		});
	await page.locator("#sidebar-partner-list .sidebar-partner").nth(1).waitFor();

	// 加载测试插件。
	await openPlugins();
	await pick(folder);
	await by("plugins-develop").click();
	await by("confirm-apply").click();
	await until(
		() => page.locator('[data-plugin="qa-surfaces"] .settings-row-hint').filter({ hasText: "开发中 · 已启用。" }).count(),
		"加载测试插件",
	);
	await backToWorkbench();

	// 主会话：插件没声明，代码块仍是普通代码块，没有插件按钮与编排。
	await pick(workspace);
	await chooseFolder(page);
	await until(async () => (await by("workspace-label").textContent()) === "项目资料", "选好工作区");
	await by("prompt").fill("主会话：画个图");
	await until(() => by("send").isEnabled(), "可以发送");
	await by("prompt").press("Enter");
	await until(async () => (await mainReply().textContent()).includes("主会话回答"), "主会话回答", 30000);
	await until(async () => (await by("send").getAttribute("data-state")) !== "stop", "主会话回答结束", 30000);
	assert.equal(await mainReply().locator(".qa-mini").count(), 0);
	assert.equal(await mainReply().locator(".code-block").count(), 1, "主会话里是普通代码块");
	assert.equal(await mainReply().locator('[data-id="qa-mark"]').count(), 0);
	assert.equal(await page.locator("#timeline .qa-side-card").count(), 0);

	// 侧边追问：代码块画成插件内容、回复编排成卡片、有插件按钮，点击拿到的 sessionId 是主会话。
	await mainReply().locator('[data-part="message-body"] p').first().selectText();
	await until(() => by("selection-actions").isVisible(), "选中文字的工具条");
	await page.locator("#selection-actions [data-selection=side]").click();
	await by("side-chat-view").waitFor();
	await by("side-chat-prompt").fill("侧边：再画一个");
	await by("side-chat-send").click();
	await until(
		async () => (await sideReply().locator(".qa-mini").textContent()) === "迷你图 3,4 完成",
		"侧边追问的代码块",
		30000,
	);
	await sideReply().locator(".qa-side-card").waitFor();
	await sideReply().locator('[data-id="qa-mark"]').click();
	const sideClick = await page.evaluate(() => window.qaClicks.at(-1));
	const sessions = await page.evaluate(() => window.flower.state().then((state) => state.sessions.map(({ id }) => id)));
	assert.equal(sideClick.surface, "side");
	assert.ok(sessions.includes(sideClick.sessionId), "侧边追问的 sessionId 是主会话");
	await shot("surfaces-side-light");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("surfaces-side-dark");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 群聊：新建两人群，点名甲说一句。成员发言编排成卡片，正文换成插件实现（带成员名字），插件按钮在复制之前。
	await pick(workspace);
	await by("partner-add").click();
	await page.getByRole("menuitem", { name: "新建群聊", exact: true }).click();
	await by("group-form").waitFor();
	await page.locator("#group-workspace-choice").click();
	await page.getByRole("option", { name: "选择文件夹…", exact: true }).click();
	await until(async () => (await page.locator("#group-workspace-choice").textContent()) === "项目资料", "选好文件夹");
	for (const name of ["甲", "乙"]) await page.locator(".group-member-option", { hasText: name }).click();
	await by("group-name").fill("小组");
	await page.locator("#group-form [type=submit]").click();
	await by("group-chat").waitFor();
	await by("group-prompt").fill("@甲 说说看");
	await by("group-send").click();
	await until(() => page.locator("#group-timeline .group-round").count(), "这一轮结束", 30000);
	await until(
		async () => (await memberTurn().locator(".qa-member-body").textContent()) === "甲：甲的回答。",
		"成员发言的正文替换",
	);
	assert.equal(await memberTurn().locator(".qa-member-card .qa-member-head h2").textContent(), "甲");
	assert.deepEqual(
		await memberTurn()
			.locator(".message-buttons > .button:not([hidden])")
			.evaluateAll((nodes) => nodes.map((node) => node.dataset.id ?? "copy")),
		["qa-mark", "copy"],
	);
	await memberTurn().locator('[data-id="qa-mark"]').click();
	const groupClick = await page.evaluate(() => window.qaClicks.at(-1));
	assert.equal(groupClick.surface, "group");
	assert.equal(groupClick.member.name, "甲");
	assert.equal(groupClick.text, "甲的回答。");
	assert.ok(groupClick.groupId);
	assert.equal(await page.locator("#group-timeline .group-member", { hasText: "NO_REPLY" }).count(), 0);
	await shot("surfaces-group-light");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("surfaces-group-dark");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 停用：群聊与侧边追问回到 Flower 自带的。
	await openPlugins();
	const swap = page.locator('[data-plugin="qa-surfaces"] [role="switch"]');
	await swap.click();
	await until(async () => (await swap.getAttribute("aria-checked")) === "false", "停用");
	await backToWorkbench();
	await until(async () => !(await memberTurn().locator(".qa-member-card").count()), "群聊回到内置版式");
	assert.equal(await memberTurn().locator(".part-replacement").count(), 0);
	assert.match(await memberTurn().locator(".message-text").textContent(), /甲的回答。/);
	assert.equal(await memberTurn().locator('[data-id="qa-mark"]').count(), 0);
	await shot("surfaces-restored-group");
	// 回到主会话、重新打开侧边追问：之前那条回复还在，代码块是普通代码块，没有插件编排与按钮。
	await page.locator(".session-row").filter({ hasText: "整理资料" }).first().click();
	await until(() => by("prompt").isVisible(), "回到主会话");
	await mainReply().locator('[data-part="message-body"] p').first().selectText();
	await until(() => by("selection-actions").isVisible(), "选中文字的工具条");
	await page.locator("#selection-actions [data-selection=side]").click();
	await by("side-chat-view").waitFor();
	await until(async () => (await sideReply().textContent()).includes("侧边回答。"), "侧边追问的历史回复", 30000);
	assert.equal(await sideReply().locator(".code-block").count(), 1, "侧边追问里回到普通代码块");
	assert.equal(await sideReply().locator(".qa-mini").count(), 0);
	assert.equal(await page.locator("#side-chat-timeline .qa-side-card").count(), 0);
	assert.equal(await sideReply().locator('[data-id="qa-mark"]').count(), 0);
	await shot("surfaces-restored-side");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("群聊与侧边追问验收通过");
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
