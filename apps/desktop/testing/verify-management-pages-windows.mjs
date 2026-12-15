import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

const [entry, output, tooling] = process.argv.slice(2).map((part) => resolve(part));
assert(process.platform === "win32" && tooling, "需要 Windows 应用、独立证据目录和 Playwright 路径。");
const { _electron: electron } = createRequire(join(tooling, "package.json"))("playwright");
const profile = join(output, "profile");
const workspace = join(output, "管理页面工作区");
const otherWorkspace = join(output, "隔离工作区");
const skill = join(output, "核对周报.md");
const extension = join(output, "todo.json");
await mkdir(output);
await mkdir(workspace);
await mkdir(otherWorkspace);
await writeFile(join(workspace, "合成资料.txt"), "标题\nTODO 核对周报\n");
await writeFile(join(workspace, "重试资料.txt"), "TODO 重试路径通过\n");
await writeFile(
	skill,
	[
		"---",
		"name: 核对周报",
		"description: 核对每周进展和实际证据",
		"---",
		"",
		"# 周报复核说明",
		"",
		"- 完成情况",
		"- 待跟进事项",
		"",
		"```text",
		"WEEKLY-962",
		"```",
		"",
		'<img src="https://example.invalid/probe.png">',
	].join("\n"),
);
await writeFile(
	extension,
	JSON.stringify({
		schemaVersion: 1,
		id: "find-todo",
		name: "提取待办",
		description: "从文本核对待办事项",
		action: "find-lines",
		contains: "TODO",
	}),
);
const model = await startMockModel({
	titleReply: () => ({ text: "首个会话" }),
	attachmentReply: (messages) => ({
		text: JSON.stringify(messages).includes("WEEKLY-962") ? "已用核对周报技能。" : "管理页面验证回执。",
	}),
});
const site = createServer((_, response) =>
	response.writeHead(200, { "Content-Type": "text/html" }).end("<title>Flower panel QA</title><h1>Local test page</h1>"),
);
await new Promise((done) => site.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${site.address().port}/`;
let app;
let page;
const errors = [];
const by = (id) => page.locator(`#${id}`);
const state = () => page.evaluate(() => window.flower.state());
const shot = (name) => page.screenshot({ path: join(output, `${name}.png`) });

async function open() {
	app = await electron.launch({
		executablePath: entry,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
		chromiumSandbox: true,
		timeout: 45000,
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(14000);
	page.on("pageerror", (error) => errors.push(error.message));
	await app.evaluate(
		({ app, BrowserWindow, dialog }, { profile, workspace, otherWorkspace, skill, extension }) => {
			if (app.getPath("userData").toLowerCase() !== profile.toLowerCase()) throw new Error("验收目录有误。");
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 800);
			globalThis.flowerLibraryQA = { file: "skill", other: false };
			dialog.showOpenDialog = async (_, options) => {
				if (options.properties.includes("openDirectory"))
					return { canceled: false, filePaths: [globalThis.flowerLibraryQA.other ? otherWorkspace : workspace] };
				if (!["md", "json"].every((type) => options.filters?.[0]?.extensions?.includes(type)))
					throw new Error("导入窗口须同时支持 Markdown 和 JSON。");
				return { canceled: false, filePaths: [globalThis.flowerLibraryQA.file === "skill" ? skill : extension] };
			};
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ profile, workspace, otherWorkspace, skill, extension },
	);
	await page.locator("#new-session:not(:disabled)").waitFor();
}

async function route(id, section, trigger = id) {
	await by(trigger).press("Enter");
	await page.waitForFunction((section) => document.getElementById("workbench").dataset.management === section, section);
	assert.equal(await page.locator("dialog[open]").count(), 0);
	assert(await by("prompt").isHidden());
	assert(await by("workspace-panel").isHidden());
	await by(id).waitFor();
}

// 文字页签后带数量（K1），按开头匹配。
const filter = (name) => by("extension-filters").getByRole("button", { name: new RegExp(`^${name}\\d+$`) });
// 详情用面包屑返回列表（K3）。
const packageBack = () => by("extension-crumbs").getByRole("button", { name: "技能与扩展", exact: true });
const detailToggle = () => by("extension-detail-toggle");
const packageRow = (name) => by("extension-list").getByRole("button", { name, exact: true });

async function size(width) {
	await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 760), width);
	await page.waitForFunction((width) => innerWidth === width, width);
}

async function checkAlignment() {
	const measured = await page.evaluate(() => {
		const back = document.getElementById("settings-close-dialog");
		const title = document.getElementById("automation-heading").getBoundingClientRect();
		return {
			width: innerWidth,
			backX: back.getBoundingClientRect().x + Number.parseFloat(getComputedStyle(back).paddingInlineStart),
			titleX: title.x,
		};
	});
	assert(Math.abs(measured.backX - measured.titleX) <= 2, JSON.stringify(measured));
	return measured;
}

async function visit(id, expected) {
	await by(id).press("Enter");
	await page.waitForFunction(
		(expected) => (document.getElementById("workbench").dataset.management ?? "") === expected,
		expected,
	);
}

async function until(read, match) {
	for (let i = 0; i < 90; i++) {
		const value = await read();
		if (value && match(value)) return value;
		await delay(120);
	}
	throw new Error("等待实际界面状态超时。");
}

const browser = () =>
	app.evaluate(({ BrowserWindow }, url) => {
		const view = BrowserWindow.getAllWindows()[0].contentView.children.find((item) => item.webContents?.getURL() === url);
		if (!view) return null;
		return { id: view.webContents.id, visible: view.getVisible(), bounds: view.getBounds() };
	}, url);

try {
	await open();
	// 自动化、技能与扩展平铺在搜索框下，不再有「工具」折叠组。
	assert(await by("sidebar-automation").isVisible());
	assert(await by("sidebar-extensions").isVisible());
	assert(await by("theme-open").isVisible());
	await shot("工具-平铺");
	await route("automation-settings", "automation", "sidebar-automation");
	const alignments = [];
	for (const width of [1782, 1282]) {
		await size(width);
		alignments.push(await checkAlignment());
		assert.equal(
			await page
				.locator(".automation-examples")
				.first()
				.evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length),
			2,
		);
		await shot(`自动化-起点-${width}`);
	}
	for (const [name, frequency] of [
		["每日待办", "daily"],
		["每周工作摘要", "weekly"],
	]) {
		await by("automation-plans").getByRole("button", { name }).press("Enter");
		assert.equal(await by("automation-name").inputValue(), name);
		assert.equal(await by("automation-frequency").inputValue(), frequency);
		assert((await by("automation-prompt").inputValue()).length > 10);
		await by("automation-cancel-edit").click();
	}
	assert.equal((await page.evaluate(() => window.flower.automationState())).plans.length, 0);
	await route("extension-settings", "extensions", "sidebar-extensions");
	// 没有工作区时仍列个人与内置技能，导入常驻；JSON 扩展与工作区技能要先选工作区。
	await by("extension-scope-note").filter({ hasText: "选择工作区后可看到工作区技能与扩展。" }).waitFor();
	await packageRow("skill-creator").waitFor();
	assert(await by("extension-install").isVisible());
	// 工作区标签与首页相同；还没有工作区时直接打开文件夹对话框（K2）。
	assert.equal(await by("extension-workspace").textContent(), "选择工作区");
	await shot("目录-未选工作区");
	await by("extension-workspace").press("Enter");
	// 装了 WSL 时先弹出工作区菜单（与首页标签相同），接着点「选择其他文件夹…」。
	const workspaceMenu = page.locator("#workspace-menu");
	if (await workspaceMenu.isVisible())
		await workspaceMenu.getByRole("menuitem", { name: "选择其他文件夹…", exact: true }).click();
	await by("extension-scope-note").waitFor({ state: "hidden" });
	await packageRow("skill-creator").waitFor();
	assert(await by("extension-install").isVisible());
	assert(await by("extension-install").isEnabled());
	await shot("目录-已选工作区且未导入");
	await route("model-dialog", "models", "theme-open");
	await by("service-name").fill("本地验收模型");
	await by("base-url").fill(model.baseUrl);
	await by("model-id").fill(model.modelId);
	await by("save-settings").click();
	await by("model-overview").waitFor();
	await shot("设置-模型与服务商");
	// 服务商列表（M1）：编辑在行尾「⋯」里。
	await by("model-providers").locator(".provider-row:has(.provider-current) .row-more").press("Enter");
	await by("model-provider-menu").getByRole("menuitem", { name: "编辑", exact: true }).press("Enter");
	assert.equal(await by("service-name").inputValue(), "本地验收模型");
	assert.equal(await by("model-crumbs").innerText(), "模型与服务商\n›\n编辑「本地验收模型」");
	await by("service-name").fill("未保存的修改");
	// 有未保存的修改时 Esc 先确认；取消留在原处，确认后回到总览（S5）。
	await page.keyboard.press("Escape");
	await by("confirm-dialog").waitFor();
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal(await by("service-name").inputValue(), "未保存的修改");
	// 切换栏目同样先确认；选「放弃」后才离开。
	await by("settings-instructions").press("Enter");
	await by("confirm-dialog").waitFor();
	assert.equal(await page.locator("#workbench").getAttribute("data-management"), "models");
	await by("confirm-apply").click();
	await page.waitForFunction(() => document.getElementById("workbench").dataset.management === "instructions");
	await page.locator('[data-setting="models"]').press("Enter");
	await by("model-overview").waitFor();
	assert.equal((await state()).modelSettings.name, "本地验收模型");
	await route("instructions-dialog", "instructions", "settings-instructions");
	await by("instructions-text").fill("验收指令。");
	await by("instructions-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("instructions-feedback")
		.getByText(/已保存/)
		.waitFor();
	await route("desktop-update", "update", "settings-update");
	await by("desktop-update-version")
		.getByText(/Flower Desktop/)
		.waitFor();
	await route("appearance-page", "appearance", "settings-appearance");
	const firstScheme = await page.locator("html").getAttribute("data-scheme");
	const otherScheme = firstScheme === "dark" ? "light" : "dark";
	await by("appearance-page")
		.getByText(firstScheme === "dark" ? "浅色" : "深色", { exact: true })
		.click();
	// 外观即改即存，离开时不再还原（S5）；再切回原来的模式。
	await route("desktop-update", "update", "settings-update");
	assert.equal(await page.locator("html").getAttribute("data-scheme"), otherScheme, "外观改动应立即保存");
	await route("appearance-page", "appearance", "settings-appearance");
	await by("appearance-page").getByText("跟随系统", { exact: true }).click();
	await page.waitForFunction((scheme) => document.documentElement.dataset.scheme === scheme, firstScheme);
	await by("settings-close-dialog").press("Enter");

	// waitForFunction 不等待返回的 Promise，异步条件自行轮询。
	await until(
		() => page.evaluate(() => window.flower.state()),
		({ draft }) => Boolean(draft),
	);
	await by("prompt").fill("第一次正常提交");
	await clickSend(page);
	await page.getByText("管理页面验证回执。", { exact: true }).waitFor();
	const original = (await state()).selected;
	await by("prompt").fill("原会话未发送的草稿");
	await by("workspace-panel-toggle").click();
	await by("panel-browser").click();
	await by("native-browser-address").fill(url);
	await by("native-browser-address").press("Enter");
	const browserBefore = await until(browser, (view) => view.visible && view.bounds.width > 100);
	await route("extension-settings", "extensions", "sidebar-extensions");
	await until(browser, (view) => !view.visible);
	assert.equal(await by("extension-workspace").textContent(), "管理页面工作区");
	assert.equal(await by("extension-workspace").getAttribute("title"), workspace);
	assert.equal(await filter("全部").getAttribute("aria-pressed"), "true");
	const skillRow = () => packageRow("核对周报");
	const extRow = () => packageRow("提取待办");
	await by("extension-install").click();
	await skillRow().press("Enter");
	const article = by("extension-skill-text");
	await article.getByRole("heading", { name: "周报复核说明" }).waitFor();
	assert.deepEqual(await article.getByRole("listitem").allTextContents(), ["完成情况", "待跟进事项"]);
	assert.match(await article.locator("pre > code").textContent(), /WEEKLY-962/);
	assert.equal(await article.locator("img, script").count(), 0);
	assert(await by("extension-install").isHidden());
	await shot("技能-详情");
	await packageBack().press("Enter");
	await filter("技能").press("Enter");
	await visit("sidebar-back", "");
	assert.equal(await by("prompt").inputValue(), "原会话未发送的草稿");
	assert.equal((await until(browser, (view) => view.visible)).id, browserBefore.id);
	await visit("sidebar-forward", "extensions");
	assert.equal(await filter("技能").getAttribute("aria-pressed"), "true");
	await app.evaluate(() => {
		globalThis.flowerLibraryQA.file = "extension";
	});
	await by("extension-install").click();
	await extRow().waitFor();
	assert.equal(await filter("全部").getAttribute("aria-pressed"), "true");
	assert.equal(await skillRow().locator(".package-type").textContent(), "个人技能");
	assert.equal(await extRow().locator(".package-type").textContent(), "扩展");
	await shot("目录-混合列表");
	await filter("扩展").press("Enter");
	assert.equal(await skillRow().count(), 0);
	await extRow().press("Enter");
	// 详情页头：启用开关、主操作与「⋯」（K3）。
	const runExtension = by("extension-detail-actions").getByRole("button", { name: "试运行" });
	// 开关先在本地翻转，保存后重绘详情；等主操作随之停用或恢复。
	await detailToggle().click();
	await runExtension.and(page.locator(":disabled")).waitFor();
	assert.equal(await detailToggle().getAttribute("aria-checked"), "false");
	await detailToggle().click();
	await runExtension.and(page.locator(":enabled")).waitFor();
	assert.equal(await detailToggle().getAttribute("aria-checked"), "true");
	await runExtension.click();
	const runToggle = by("extension-run-toggle");
	await runToggle.getByText("收起试运行", { exact: true }).waitFor();
	assert.equal(await runToggle.getAttribute("aria-expanded"), "true");
	assert.equal(await by("extension-detail").locator("button.primary:visible").count(), 1);
	assert.equal(await page.evaluate(() => document.activeElement.id), "extension-path");
	await by("extension-path").fill("合成资料.txt");
	await by("extension-run-form").getByRole("button", { name: "运行扩展" }).click();
	await by("extension-result")
		.getByText(/TODO 核对周报/)
		.waitFor();
	assert.match(await by("extension-result-summary").textContent(), /匹配 1 行/);
	await shot("扩展-单主动作");
	await by("extension-path").fill("重试资料.txt");
	await by("extension-run-form").getByRole("button", { name: "运行扩展" }).click();
	await by("extension-result")
		.getByText(/TODO 重试路径通过/)
		.waitFor();
	await by("extension-path").press("Escape");
	assert.equal(await runToggle.getAttribute("aria-expanded"), "false");
	assert.equal(await page.evaluate(() => document.activeElement.id), "extension-run-toggle");
	await runToggle.press("Enter");
	assert.equal(await by("extension-path").inputValue(), "重试资料.txt");
	assert(await by("extension-result-panel").isHidden());
	await detailToggle().click();
	await runToggle.and(page.locator(":disabled")).waitFor();
	assert.equal(await detailToggle().getAttribute("aria-checked"), "false");
	assert(await by("extension-run-form").isHidden());
	await page.waitForFunction(() => document.activeElement?.id === "extension-detail-toggle");
	await detailToggle().press("Enter");
	await runToggle.and(page.locator(":enabled")).waitFor();
	assert.equal(await detailToggle().getAttribute("aria-checked"), "true");
	await packageBack().click();
	assert.equal(await filter("扩展").getAttribute("aria-pressed"), "true");
	await route("automation-settings", "automation", "sidebar-automation");
	await by("automation-new").click();
	await by("automation-name").fill("周报计划");
	await by("automation-prompt").fill("汇总验收工作区。");
	const skills = by("automation-skill-choice");
	await skills.press("Enter");
	await by("automation-skill-choice-options").getByRole("option", { name: "核对周报" }).click();
	assert.equal(await page.locator("dialog[open]").count(), 0);
	await shot("自动化-编辑");
	await by("automation-form").getByRole("button", { name: "保存计划" }).click();
	const planRow = page.locator("[data-plan]").filter({ hasText: "周报计划" });
	await planRow.waitFor();
	// 计划行第二行写工作区、频率与时间、下次执行（U2）。
	assert.match(await planRow.locator(".automation-copy p").textContent(), /每天 09:00 · 下次 /);
	assert.equal(await planRow.getByRole("button", { name: "立即执行 周报计划", exact: true }).count(), 1);
	const more = planRow.getByRole("button", { name: "更多计划操作" });
	await more.press("Enter");
	const planMenu = by("automation-plan-menu");
	await planMenu.getByRole("menuitem", { name: "编辑" }).press("Enter");
	assert.equal(await by("automation-name").inputValue(), "周报计划");
	await by("automation-cancel-edit").click();
	// 启停改为行尾开关，即改即存（U2、S5）。
	const enabled = planRow.getByRole("switch", { name: "启用 周报计划", exact: true });
	await enabled.press("Enter");
	await planRow.locator(".automation-copy p", { hasText: "已暂停" }).waitFor();
	await enabled.press("Enter");
	await planRow.locator(".automation-copy p", { hasText: "下次" }).waitFor();
	await shot("自动化-列表");
	await by("automation-new").click();
	await by("automation-name").fill("待删除的临时计划");
	await by("automation-prompt").fill("审核菜单的删除入口。");
	await by("automation-form").getByRole("button", { name: "保存计划" }).click();
	const obsolete = page.locator("[data-plan]").filter({ hasText: "待删除的临时计划" });
	await obsolete.getByRole("button", { name: "更多计划操作" }).press("Enter");
	await planMenu.getByRole("menuitem", { name: "删除计划", exact: true }).press("Enter");
	await by("confirm-apply").click();
	await obsolete.waitFor({ state: "detached" });
	await by("settings-close-dialog").click();
	assert.equal(await by("prompt").inputValue(), "原会话未发送的草稿");
	assert.equal((await state()).selected, original);
	const browserAfter = await until(browser, (view) => view.visible && view.bounds.width > 100);
	assert.equal(browserAfter.id, browserBefore.id);

	await route("automation-settings", "automation", "sidebar-automation");
	await by("automation-plans").getByRole("button", { name: "立即执行" }).click();
	const run = await until(
		() => page.evaluate(() => window.flower.automationState().then(({ runs }) => runs[0])),
		(record) => record.status === "succeeded",
	);
	// 成功的运行自动归档，不在右栏任务中；从自动化页「最近执行」打开会话。
	await until(state, ({ sessions }) => sessions.some(({ id, archived }) => id === run.id && archived));
	await route("automation-settings", "automation", "sidebar-automation");
	const record = page.locator(`[data-run="${run.id}"]`);
	await record.hover();
	await record.getByRole("button", { name: "打开会话" }).click();
	await by("timeline").getByText("已用核对周报技能。").waitFor();
	// 设置时侧栏只有设置栏目，从自动化页（仍是会话侧栏）点会话回到工作台。
	await route("automation-settings", "automation", "sidebar-automation");
	await page.locator(".session-row").filter({ hasText: "首个会话" }).first().click();
	await by("prompt").waitFor();
	assert.equal(await by("prompt").inputValue(), "原会话未发送的草稿");
	assert.equal((await state()).selected, original);
	await by("workspace-panel-close").click();
	await size(660);
	await route("model-dialog", "models", "theme-open");
	await route("appearance-page", "appearance", "settings-appearance");
	await by("appearance-page").getByText("深色", { exact: true }).click();
	await by("appearance-page").getByText("已保存外观。", { exact: true }).waitFor();
	await by("settings-close-dialog").focus();
	await shot("设置-660深色");
	await by("settings-close-dialog").press("Enter");
	await route("automation-settings", "automation", "sidebar-automation");
	alignments.push(await checkAlignment());
	await by("automation-new").click();
	await by("automation-name").fill("未保存计划");
	assert(await by("management-page").evaluate((node) => node.scrollWidth <= node.clientWidth));
	await page.keyboard.press("Escape");
	await by("confirm-apply").click();
	await by("automation-new").waitFor();
	await route("extension-settings", "extensions", "sidebar-extensions");
	assert(await by("management-page").evaluate((node) => node.scrollWidth <= node.clientWidth));
	await filter("全部").press("Enter");
	await extRow().waitFor();
	assert(
		await page.locator("#extension-list [data-package-kind]").evaluateAll((rows) =>
			rows.every((row) => {
				const [type, status] = [...row.querySelectorAll(".management-badge")].map((badge) => badge.getBoundingClientRect());
				return type.width > 0 && status.width > 0 && (type.right <= status.left || type.bottom <= status.top);
			}),
		),
	);
	await shot("目录-660深色");
	await filter("技能").press("Enter");
	await app.evaluate(() => {
		globalThis.flowerLibraryQA.other = true;
	});
	// 工作区标签菜单列出已有工作区，另有「选择其他文件夹…」（K2）。
	await by("extension-workspace").click();
	await by("workspace-menu")
		.getByRole("menuitemradio", { name: /管理页面工作区/ })
		.waitFor();
	await by("workspace-menu").getByRole("menuitem", { name: "选择其他文件夹…" }).click();
	await by("extension-workspace").getByText("隔离工作区").waitFor();
	// 个人技能跨工作区可见，扩展只属于原工作区。
	await skillRow().waitFor();
	assert.equal(await filter("全部").getAttribute("aria-pressed"), "true");
	assert.equal(await page.locator("[data-package-kind='extension']").count(), 0);
	await page.locator(".session-row").filter({ hasText: "首个会话" }).first().click();
	await by("prompt").waitFor();
	assert.equal(await by("prompt").inputValue(), "原会话未发送的草稿");
	await by("sidebar-toggle").press("Enter");
	// 窄侧栏只显示三个工具图标，按 Tab 顺序访问。
	assert(await by("sidebar-automation").isVisible());
	assert(await by("sidebar-partners").isVisible());
	assert(await by("theme-open").isVisible());
	await by("sidebar-toggle").focus();
	await page.keyboard.press("Tab");
	assert.equal(await page.evaluate(() => document.activeElement.id), "sidebar-automation");
	await page.keyboard.press("Tab");
	assert.equal(await page.evaluate(() => document.activeElement.id), "sidebar-extensions");
	await page.keyboard.press("Tab");
	assert.equal(await page.evaluate(() => document.activeElement.id), "sidebar-partners");
	await route("extension-settings", "extensions", "sidebar-extensions");
	await route("partner-settings", "partners", "sidebar-partners");
	await shot("工具-折叠侧栏");
	await by("sidebar-toggle").press("Enter");
	await app.close();
	app = undefined;

	await open();
	assert.equal(await page.locator("html").getAttribute("data-scheme"), "dark");
	assert.equal((await state()).instructions, "验收指令。");
	assert.equal((await state()).modelSettings.name, "本地验收模型");
	await route("extension-settings", "extensions", "sidebar-extensions");
	assert.equal(await filter("全部").getAttribute("aria-pressed"), "true");
	await extRow().waitFor();
	await skillRow().press("Enter");
	await detailToggle().click();
	await by("extension-detail-actions")
		.getByRole("button", { name: "用于本次对话" })
		.and(page.locator(":disabled"))
		.waitFor();
	// 个人技能的删除在「⋯」里，危险色并先确认（S6）。
	await by("extension-detail-actions")
		.getByRole("button", { name: /^更多操作/ })
		.click();
	await by("extension-package-menu").getByRole("menuitem", { name: "删除", exact: true }).click();
	await by("confirm-apply").click();
	await skillRow().waitFor({ state: "detached" });
	await extRow().waitFor();
	await app.close();
	app = undefined;
	await open();
	assert(await by("sidebar-automation").isVisible());
	const automation = await page.evaluate(() => window.flower.automationState());
	assert.equal(automation.plans.length, 1);
	assert.equal(automation.runs[0].id, run.id);
	assert.deepEqual(errors, []);
	await writeFile(
		join(output, "result.json"),
		JSON.stringify(
			{
				original,
				run: run.id,
				browser: browserAfter.id,
				darkWidth: 660,
				alignments,
				markdown: true,
				mixedLibrary: true,
				workspaceIsolation: true,
				rememberedTools: true,
				errors,
			},
			null,
			2,
		),
	);
} finally {
	await app?.close().catch(() => {});
	await model.close();
	await new Promise((done) => site.close(done));
}
