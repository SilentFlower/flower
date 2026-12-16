import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 设置与管理页（第 4 批）验收：设置侧栏、页头与面包屑、服务商与模型、外观、全局指令、MCP、权限规则、
// 自动化、技能与扩展、诊断、应用更新、快捷键与厂商图标。用本机假模型，在私有桌面运行。
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-settings-pages-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const wrapper = join(evidence, "echo-mcp.cmd");
const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await writeFile(join(workspace, "FLOWER.md"), "金额保留两位小数。\n");
await writeFile(wrapper, `@echo off\r\nnode "${join(fixtures, "mcp-echo-server.mjs")}"\r\n`);
const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const model = await startMockModel({
	alternatives: ["gpt-4.1", "deepseek-chat", "doubao-seed-1.6", "ernie-4.5-turbo", "qwen-max"],
	titleReply: () => ({ text: "整理本周资料" }),
	attachmentReply(messages) {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		if (input.includes("调用 echo")) return { toolCall: { name: "mcp__echo__echo", args: { text: "你好" } } };
		return { text: "好的，已完成。" };
	},
});
await writeFile(
	join(store, "model.json"),
	JSON.stringify({
		version: 2,
		activeId: "local",
		services: [
			{
				id: "local",
				name: "本机模型",
				baseUrl: model.baseUrl,
				modelId: model.modelId,
				models: [model.modelId, "gpt-4.1", "deepseek-chat", "finance-assistant-v2"].map((id) => ({ id })),
			},
			{
				id: "company",
				name: "公司网关",
				baseUrl: "http://127.0.0.1:9/v1",
				modelId: "qwen-max",
				models: [{ id: "qwen-max" }, { id: "glm-4.6" }],
			},
		],
	}),
);

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const state = () => page.evaluate(() => window.flower.state());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const results = [];
const errors = [];
const step = (name) => {
	results.push(name);
	console.log(`步骤：${name}`);
};
const watchdog = globalThis.setTimeout(
	() => {
		console.error("验收超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	15 * 60 * 1000,
);

async function until(check, description, timeout = 20000) {
	const end = Date.now() + timeout;
	let last;
	do {
		try {
			const value = await check();
			if (value) return value;
		} catch (error) {
			last = error;
		}
		await setTimeout(120);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}${last ? `（${last.message}）` : ""}`);
}

/** 启动候选包：选目录与导入文件由主进程替身返回，确认框只记录；记录主文档的 CSP 拦截与页面错误。 */
async function boot() {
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
		({ app, dialog, shell }, { expected, workspace, skill, extension }) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			const qa = { file: "skill", boxes: [], opened: [] };
			globalThis.settingsQA = qa;
			dialog.showOpenDialog = async (_window, options) =>
				options.properties.includes("openDirectory")
					? { canceled: false, filePaths: [workspace] }
					: { canceled: false, filePaths: [qa.file === "skill" ? skill : extension] };
			dialog.showMessageBox = async (_window, options) => {
				qa.boxes.push(options.message);
				return { response: 0 };
			};
			shell.openPath = async (path) => {
				qa.opened.push(path);
				return "";
			};
		},
		{
			expected: profile,
			workspace,
			skill: join(fixtures, "weekly-report.SKILL.md"),
			extension: join(fixtures, "review-lines.flower-extension.json"),
		},
	);
	await page.evaluate(() => {
		window.settingsViolations = [];
		document.addEventListener("securitypolicyviolation", (event) =>
			window.settingsViolations.push(`${event.violatedDirective} ${event.blockedURI}`),
		);
	});
	await page.waitForFunction(() => !document.querySelector("#new-session").disabled);
	await size(1280, 800);
}

async function shutdown() {
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.destroy()).catch(() => {});
	await Promise.race([app.close(), setTimeout(15000)]).catch(() => {});
	app = undefined;
}

async function size(width, height = 800) {
	await app.evaluate(
		({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h),
		[width, height],
	);
	await page.waitForFunction((width) => innerWidth === width, width);
}

/** 进入设置栏目；已在设置里时直接点侧栏的栏目。 */
async function settings(tab) {
	if (await by("theme-open").isVisible()) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${tab}"]`).click();
	await page.waitForFunction((tab) => document.getElementById("workbench").dataset.management === tab, tab);
}

/** 有未保存修改时点其他栏目：出现离开确认，选「取消」后仍停在原栏目。 */
async function expectLeaveConfirm(tab, from) {
	await page.locator(`#sidebar-settings [data-setting="${tab}"]`).click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").innerText(), "放弃未保存的修改？");
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal(await page.locator("#workbench").getAttribute("data-management"), from);
}

const heading = () => page.locator(".management-pane:not([hidden]) h2").first().innerText();
const provider = (name) => by("model-providers").locator(".provider-row", { hasText: name });
const modelRow = (id) => by("settings-model-cards").locator(`.model-row[data-model="${id}"]`);
const stored = async () => JSON.parse(await readFile(join(store, "model.json"), "utf8"));

try {
	await boot();
	await page.evaluate(() => window.flower.chooseWorkspace());
	await by("prompt").fill("整理本周资料");
	await clickSend(page);
	await page.getByText("好的，已完成。", { exact: true }).first().waitFor({ timeout: 30000 });
	const session = (await state()).selected;

	step("1. 设置时侧栏只有返回与栏目，折叠时只剩图标；自动化页仍是会话侧栏");
	await settings("models");
	assert(await by("sidebar-settings").isVisible());
	assert(await by("sidebar-main").isHidden());
	assert(await by("theme-open").isHidden());
	// 栏目：模型与服务商、用量、外观、全局指令、记忆、联网、MCP、权限规则、推送渠道、应用更新、诊断、快捷键。
	assert.equal(await by("sidebar-settings").locator("[data-setting]").count(), 12);
	assert.equal(await by("settings-close-dialog").evaluate((node) => node.parentElement.id), "sidebar-settings");
	await shot("01-设置侧栏");
	await by("sidebar-toggle").click();
	assert.equal(await by("sidebar-settings").locator("[data-setting] span:visible").count(), 0);
	assert.equal(await by("sidebar-settings").locator("[data-setting]:visible").count(), 12);
	await shot("01b-设置侧栏-折叠");
	await by("sidebar-toggle").click();
	await by("settings-close-dialog").click();
	await by("sidebar-main").waitFor();
	assert(await by("sidebar-settings").isHidden());
	await by("sidebar-automation").click();
	assert(await by("sidebar-main").isVisible());
	assert.equal(await by("settings-close-dialog").evaluate((node) => node.closest(".management-top") !== null), true);
	await by("settings-close-dialog").click();

	step("2. 页头标题与栏目同名，没有「返回列表」");
	for (const tab of [
		"models",
		"appearance",
		"instructions",
		"memory",
		"web",
		"mcp",
		"permissions",
		"notify",
		"update",
		"diagnostics",
		"shortcuts",
	]) {
		await settings(tab);
		const name = await page.locator(`#sidebar-settings [data-setting="${tab}"]`).innerText();
		assert.equal(await heading(), name, `${tab} 标题`);
	}
	assert.equal(await page.getByText("返回列表", { exact: true }).count(), 0);

	step("3. 服务商列表：设为当前、编辑非当前服务商后当前不变");
	await settings("models");
	assert.equal(await by("model-providers").locator(".provider-row").count(), 2);
	assert.match(await provider("本机模型").innerText(), /当前/);
	assert.match(await provider("本机模型").innerText(), /4 个模型 · 无 Key/);
	await provider("公司网关").getByRole("button", { name: "设为当前", exact: true }).click();
	await until(async () => (await state()).modelSettings.id === "company", "切到公司网关");
	await provider("本机模型").locator(".row-more").click();
	await by("model-provider-menu").getByRole("menuitem", { name: "编辑", exact: true }).click();
	assert.equal(await by("model-crumbs").innerText(), "模型与服务商\n›\n编辑「本机模型」");
	await by("service-name").fill("本机模型（已改名）");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	assert.equal((await state()).modelSettings.id, "company", "编辑非当前服务商后当前不变");
	await provider("本机模型（已改名）").waitFor();
	await shot("03-服务商列表");

	step("4. 模型行写出上下文与推理；删除当前模型改用下一个；只剩一个时停用；删除服务商前确认");
	assert.match(await modelRow("qwen-max").innerText(), /上下文.+ · 推理 推荐/);
	await modelRow("glm-4.6").locator(".model-row-main").click();
	await until(async () => (await state()).modelSettings.modelId === "glm-4.6", "点行设为当前");
	await modelRow("glm-4.6").locator(".row-more").click();
	await by("model-row-menu").getByRole("menuitem", { name: "删除模型", exact: true }).click();
	assert.equal(await by("confirm-apply").getAttribute("class"), "button danger-action");
	await by("confirm-apply").click();
	await until(async () => (await state()).modelSettings.modelId === "qwen-max", "删除当前模型后改用下一个");
	await modelRow("qwen-max").locator(".row-more").click();
	const removeModel = by("model-row-menu").getByRole("menuitem", { name: "删除模型", exact: true });
	assert(await removeModel.isDisabled());
	assert.equal(await removeModel.getAttribute("title"), "至少保留一个模型。");
	await page.keyboard.press("Escape");
	await provider("公司网关").locator(".row-more").click();
	await by("model-provider-menu").getByRole("menuitem", { name: "删除服务商", exact: true }).click();
	assert.equal(await by("confirm-detail").innerText(), "会同时删除它的模型和已保存的 Key。");
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal((await state()).modelServices.length, 2, "取消后服务商仍在");
	await provider("公司网关").locator(".row-more").click();
	await by("model-provider-menu").getByRole("menuitem", { name: "删除服务商", exact: true }).click();
	await by("confirm-apply").click();
	await until(async () => (await state()).modelServices.length === 1, "删除服务商");
	assert.equal((await state()).modelSettings.id, "local", "删除当前服务商后切到剩下的");
	assert.doesNotMatch(JSON.stringify(await stored()), /127\.0\.0\.1:9\/v1/);

	step("5. 添加模型：已添加的停用；多选两个后当前模型不变；单选时显示能力字段");
	const before = (await state()).modelSettings.modelId;
	await by("settings-add-model").click();
	await by("settings-discover").click();
	const chips = by("settings-models");
	await chips.getByRole("button", { name: `${model.modelId}，已添加`, exact: true }).waitFor();
	assert(await chips.getByRole("button", { name: "gpt-4.1，已添加", exact: true }).isDisabled());
	await chips.getByRole("button", { name: "qwen-max", exact: true }).click();
	assert(await by("context-window-field").isVisible());
	assert.equal(await by("model-id").inputValue(), "qwen-max");
	await chips.getByRole("button", { name: "qwen-max", exact: true }).click();
	await chips.getByRole("button", { name: "doubao-seed-1.6", exact: true }).click();
	await chips.getByRole("button", { name: "ernie-4.5-turbo", exact: true }).click();
	assert(await by("model-batch-note").isVisible());
	assert(await by("context-window-field").isHidden());
	assert.equal(await by("save-settings").innerText(), "添加 2 个模型");
	await shot("05-添加模型-多选");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	const afterAdd = await state();
	assert.equal(afterAdd.modelSettings.modelId, before, "批量添加不改变当前模型");
	assert(afterAdd.modelSettings.models.some(({ id }) => id === "doubao-seed-1.6"));

	step("14. 厂商图标：豆包、文心为对应图标，认不出的为灰色芯片");
	const icon = (id) => modelRow(id).locator("img").getAttribute("src");
	assert.match(await icon("doubao-seed-1.6"), /doubao-color\.svg$/);
	assert.match(await icon("ernie-4.5-turbo"), /wenxin-color\.svg$/);
	assert.match(await icon("finance-assistant-v2"), /unknown\.svg$/);
	await page.waitForFunction(() =>
		[...document.querySelectorAll("#settings-model-cards img")].every(
			(image) => image.complete && image.naturalWidth > 0,
		),
	);

	step("6. 自动压缩开关与阈值即改即存");
	await by("compaction-auto").click();
	await by("compaction-status").filter({ hasText: "已保存" }).waitFor();
	assert(await by("compaction-threshold").isDisabled());
	await by("compaction-auto").click();
	await by("compaction-threshold").focus();
	await page.keyboard.press("End");
	await until(async () => (await state()).compaction.threshold === 90, "阈值保存为 90%");
	await by("compaction-auto").click();
	await until(async () => (await state()).compaction.auto === false, "关闭自动压缩");
	await shot("06-模型与服务商");

	step("7. 外观：深色立即生效；十六进制输入；预览有代码块与状态标签");
	await settings("appearance");
	const appearance = by("appearance-page");
	assert.equal(await appearance.locator(".theme-preview-workbench .theme-mini-code").count(), 1);
	assert.equal(await appearance.locator(".theme-preview-states .status").count(), 3);
	await appearance.getByText("深色", { exact: true }).click();
	await page.waitForFunction(() => document.documentElement.dataset.scheme === "dark");
	const accentBefore = await page.evaluate(() =>
		getComputedStyle(document.documentElement).getPropertyValue("--accent"),
	);
	const hex = appearance.locator('[name="accent-hex"]');
	await hex.fill("#2E6FDB");
	await hex.press("Enter");
	await until(
		async () =>
			(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent"))) !==
			accentBefore,
		"强调色变化",
	);
	assert.equal(await page.evaluate(() => window.flowerTheme.saved.accent), "#2e6fdb");
	await hex.fill("#12");
	await hex.press("Enter");
	assert.equal(await hex.inputValue(), "#2E6FDB");
	await appearance.locator(".theme-feedback").filter({ hasText: "请输入 #RRGGBB" }).waitFor();
	await shot("07-外观-深色");

	step("8. 全局指令：FLOWER.md 的四种情况；有未保存修改时切栏目先确认");
	const flower = join(workspace, "FLOWER.md");
	const note = () => by("instructions-workspace-text").innerText();
	await settings("instructions");
	await until(async () => /已读取 FLOWER\.md/.test(await note()), "已读取");
	assert(await by("instructions-workspace-open").isVisible());
	for (const [content, expected] of [
		[undefined, /没有 FLOWER\.md/],
		[" \n", /是空的/],
		["字".repeat(8001), /超过 8000 字/],
	]) {
		if (content === undefined) await rm(flower);
		else await writeFile(flower, content);
		await settings("appearance");
		await settings("instructions");
		await until(async () => expected.test(await note()), String(expected));
	}
	await shot("08-全局指令");
	await by("instructions-text").fill("结论写在开头。");
	await page.locator('#sidebar-settings [data-setting="appearance"]').click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").innerText(), "放弃未保存的修改？");
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal(await page.locator("#workbench").getAttribute("data-management"), "instructions");
	assert.equal(await by("instructions-text").inputValue(), "结论写在开头。");
	await by("instructions-cancel").click();
	await writeFile(flower, "金额保留两位小数。\n");

	step("9. MCP：添加方式为分段；服务连接后列表开关停用；详情「⋯」删除先确认");
	await settings("mcp");
	await by("mcp-add").click();
	assert.equal(await by("mcp-crumbs").innerText(), "MCP\n›\n添加服务");
	await by("mcp-modes").getByText("本机命令", { exact: true }).click();
	assert(await by("mcp-command").isVisible());
	await by("mcp-name").fill("echo");
	await by("mcp-command").fill(wrapper);
	await by("mcp-env").fill("MCP_TOKEN=secret-windows");
	await page.locator('#mcp-form button[type="submit"]').click();
	await until(async () => /已保存：echo/.test(await by("mcp-status").innerText()), "保存 echo");
	await page.locator("[data-mcp-server]").first().click();
	await by("mcp-detail-actions").getByRole("button", { name: /连接/ }).first().click();
	await until(
		async () => /^已连接/.test(await page.locator("#mcp-title .management-badge").innerText()),
		"echo 已连接",
		60000,
	);
	assert.match(await by("mcp-detail-summary").innerText(), /命令/);
	await shot("09-MCP-详情");
	await by("settings-close-dialog").click();
	await by("prompt").fill("调用 echo");
	await clickSend(page);
	await by("write-approval").waitFor({ timeout: 30000 });
	await page.locator('input[name="approval-scope"][value="always"]').check();
	await by("write-allow").click();
	await page
		.getByText(/结果：/)
		.first()
		.waitFor({ timeout: 30000 });

	step("10. 权限规则：分「允许」「拒绝」两组；删除先确认；添加拒绝规则在一行内且默认当前工作区");
	await settings("permissions");
	await by("permission-add").click();
	const current = (await state()).sessions.find(({ id }) => id === session);
	assert.equal(await by("permission-workspace").inputValue(), current.workspaceId);
	// 工作区、类别、内容与保存在同一行：各控件的竖直中心对齐。
	const centers = await page.evaluate(() =>
		["permission-workspace-choice", "permission-category-choice", "permission-match"].map((id) => {
			const box = document.getElementById(id).getBoundingClientRect();
			return box.top + box.height / 2;
		}),
	);
	assert(Math.max(...centers) - Math.min(...centers) < 3, `表单不在一行：${centers}`);
	await by("permission-match").fill("git push");
	// 拒绝规则未保存时切栏目先确认（S5）。
	await expectLeaveConfirm("shortcuts", "permissions");
	assert.equal(await by("permission-match").inputValue(), "git push");
	await by("permission-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("permission-list").locator('[data-decision="deny"] li', { hasText: "git push" }).waitFor();
	assert.deepEqual(await by("permission-list").locator(".permission-decision").allInnerTexts(), ["允许 1", "拒绝 1"]);
	await shot("10-权限规则");
	const allow = by("permission-list").locator('[data-decision="allow"] li').first();
	await allow.hover();
	await allow.getByRole("button", { name: /^删除规则/ }).click();
	assert.equal(await by("confirm-detail").innerText(), "下次同类操作会重新询问。");
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal(await by("permission-list").locator('[data-decision="allow"] li').count(), 1);

	step("9b. MCP 列表开关停用后状态为「已停用」；删除服务先确认，取消后仍在");
	await settings("mcp");
	const echoRow = by("mcp-list").locator(".mcp-row", { hasText: "echo" });
	await echoRow.getByRole("switch", { name: "启用 echo", exact: true }).click();
	await until(async () => (await echoRow.locator(".management-badge").innerText()) === "已停用", "列表停用");
	assert.equal(await by("mcp-status").innerText(), "已保存，「echo」已停用。");
	await echoRow.locator("[data-mcp-server]").click();
	await by("mcp-detail-actions")
		.getByRole("button", { name: /^更多操作/ })
		.click();
	await by("mcp-detail-menu").getByRole("menuitem", { name: "删除服务", exact: true }).click();
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	await by("mcp-crumbs").getByRole("button", { name: "MCP", exact: true }).click();
	await echoRow.waitFor();
	await shot("09b-MCP-列表");

	step("11. 自动化：▶ 执行、下次与上次、开关暂停；表单时分下拉与星期按钮；执行记录按日分组");
	await by("settings-close-dialog").click();
	const workspaceId = current.workspaceId;
	await page.evaluate(async (workspaceId) => {
		const base = { workspaceId, writeMode: "read" };
		await window.flower.saveAutomation(undefined, {
			...base,
			title: "每日待办",
			prompt: "核对待办。",
			frequency: "daily",
			time: "09:00",
		});
		await window.flower.saveAutomation(undefined, {
			...base,
			title: "每周工作摘要",
			prompt: "总结本周进展。",
			frequency: "weekly",
			weekday: 5,
			time: "17:30",
		});
	}, workspaceId);
	await by("sidebar-automation").click();
	const plan = page.locator("[data-plan]", { hasText: "每日待办" });
	await plan.waitFor();
	await plan.getByRole("button", { name: "立即执行 每日待办", exact: true }).click();
	// 立即执行后与原来一样离开管理页，在右栏打开这次执行。
	await by("management-page").waitFor({ state: "hidden" });
	await until(
		async () => (await page.evaluate(() => window.flower.automationState())).runs[0]?.status === "succeeded",
		"计划执行完成",
		60000,
	);
	await by("sidebar-automation").click();
	await until(async () => /上次 今天 .+ 已完成/.test(await plan.locator(".automation-copy p").innerText()), "上次执行");
	assert.match(await plan.locator(".automation-copy p").innerText(), /每天 09:00 · 下次 /);
	assert.equal(await by("automation-plans").getByRole("button", { name: "立即执行", exact: true }).count(), 0);
	await plan.getByRole("switch", { name: "启用 每日待办", exact: true }).click();
	await plan.locator(".automation-copy p", { hasText: "已暂停" }).waitFor();
	await by("automation-status").filter({ hasText: "已保存，「每日待办」已暂停。" }).waitFor();
	assert.equal(await by("automation-history").locator(".automation-day").first().innerText(), "今天");
	await shot("11-自动化");
	await by("automation-new").click();
	assert.equal(await by("automation-crumbs").innerText(), "自动化\n›\n新建计划");
	await by("automation-frequency-choice").getByText("每周", { exact: true }).click();
	await by("automation-days").getByRole("radio", { name: "周三", exact: true }).click();
	await by("automation-hour-choice").waitFor();
	await by("automation-minute-choice").waitFor();
	// 预览由 Main 计算，输入停顿后异步写入。
	await by("automation-next")
		.filter({ hasText: /^接下来：/ })
		.waitFor();
	await shot("11b-自动化-表单");
	await by("automation-cancel-edit").click();

	step("12. 技能与扩展：文字页签带数量；工作区标签菜单；详情开关与「⋯」卸载；格式与示例在导入菜单");
	await by("sidebar-extensions").click();
	await by("extension-install").click();
	await by("extension-list").getByRole("button", { name: "weekly-report", exact: true }).waitFor();
	await app.evaluate(() => {
		globalThis.settingsQA.file = "extension";
	});
	await by("extension-install").click();
	await by("extension-list").getByRole("button", { name: "提取核对项", exact: true }).waitFor();
	// 技能含内置的「skill-creator」；子代理为内置的调研、核对、执行。
	assert.deepEqual(await by("extension-filters").getByRole("button").allInnerTexts(), [
		"全部6",
		"技能2",
		"扩展1",
		"子代理3",
	]);
	await by("extension-workspace").click();
	assert.equal(await by("workspace-menu").getByRole("menuitemradio").count(), 1);
	await by("workspace-menu").getByRole("menuitem", { name: "选择其他文件夹…" }).waitFor();
	await page.keyboard.press("Escape");
	await by("extension-list").getByRole("button", { name: "提取核对项", exact: true }).click();
	assert.equal(await by("extension-crumbs").innerText(), "技能与扩展\n›\n提取核对项");
	assert.equal(await by("extension-detail-toggle").getAttribute("role"), "switch");
	await by("extension-detail-toggle").click();
	await by("extension-status").filter({ hasText: "已保存，「提取核对项」已停用。" }).waitFor();
	assert.equal(await by("extension-detail-toggle").getAttribute("aria-checked"), "false");
	await by("extension-detail-actions")
		.getByRole("button", { name: /^更多操作/ })
		.click();
	await by("extension-package-menu").getByRole("menuitem", { name: "卸载", exact: true }).click();
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	await by("extension-crumbs").getByRole("button", { name: "技能与扩展", exact: true }).click();
	await by("extension-list").getByRole("button", { name: "提取核对项", exact: true }).waitFor();
	await by("extension-import-more").click();
	await by("extension-format-open").click();
	await by("extension-format-dialog").getByText("name: weekly-report", { exact: false }).waitFor();
	await shot("12-格式与示例");
	await page.keyboard.press("Escape");

	step("13. 诊断：不使用代理即改即存，手动时出现地址行；日志目录等宽；应用更新为设置行；快捷键三组");
	await by("settings-close-dialog").click();
	await settings("diagnostics");
	await by("diagnostics-facts").locator("dd").first().waitFor();
	await by("proxy-mode").getByText("不使用代理", { exact: true }).click();
	await by("proxy-status").filter({ hasText: "已保存" }).waitFor();
	assert(await by("proxy-url-field").isHidden());
	await by("proxy-mode").getByText("手动", { exact: true }).click();
	assert(await by("proxy-url-field").isVisible());
	// 手动地址未保存时切栏目先确认；切回原方式后不再算未保存，也不重复保存。
	await by("proxy-url").fill("http://127.0.0.1:9");
	await expectLeaveConfirm("update", "diagnostics");
	await by("proxy-mode").getByText("不使用代理", { exact: true }).click();
	assert(await by("proxy-url-field").isHidden());
	assert.match(await by("diagnostics-log-path").evaluate((node) => getComputedStyle(node).fontFamily), /JetBrains Mono/);
	await shot("13-诊断");
	await settings("update");
	assert(await by("desktop-update").locator(".settings-row").first().isVisible());
	assert.match(await by("desktop-update-version").innerText(), /^Flower Desktop /);
	// 更新就绪：主进程推一份带 6 条说明的就绪状态。按钮与「更新状态」对齐在说明上方；说明分条、标题加粗，
	// 超过 3 条先收起，「展开全部」后 6 条都在。重启后这份模拟状态随之消失，不影响后面的步骤。
	const notes = [
		"伙伴：侧栏新增「伙伴」分组。伙伴是常驻的 AI 同事，可以从模板或空白新建，设名字、头像、简介、人设，以及新对话用的权限和模型。",
		"群聊：「＋」菜单可新建群聊，选工作区和 2–6 位伙伴。@ 点名只让被点的回答，不点名时伙伴们按顺序接话，没话说的不发言。",
		"分工：群聊输入框旁的「安排分工」把任务交给负责人，负责人先只读调研，拆成 1–6 步、每步一位伙伴，出一张计划卡。",
		"权限：「自动编辑」下，看文件、搜索、git 查看类的命令不再逐条审批，判断不了的照旧询问。",
		"子代理：「子代理」页不再新建、编辑个人和工作区角色。",
		"其他：侧栏会话行尾显示最近时间。",
	].join("\n");
	await app.evaluate(
		({ BrowserWindow }, update) => {
			BrowserWindow.getAllWindows()[0].webContents.send("flower:update", { kind: "desktop-update", update });
		},
		{
			phase: "ready",
			currentVersion: "0.1.14",
			version: "0.1.15",
			channel: "stable",
			notes,
			scheduled: false,
			canRestart: true,
		},
	);
	await by("desktop-update-restart").waitFor();
	const restartBox = await by("desktop-update-restart").boundingBox();
	const notesBox = await by("desktop-update-notes").boundingBox();
	assert(restartBox.y + restartBox.height <= notesBox.y, "按钮在说明上方");
	const items = by("desktop-update-notes").locator("li");
	assert.equal(await items.count(), 6);
	assert.equal(await items.first().locator("strong").innerText(), "伙伴");
	assert.equal(await items.nth(2).isVisible(), true);
	assert.equal(await items.nth(3).isVisible(), false);
	assert.equal(await by("desktop-update-notes-toggle").innerText(), "展开全部");
	await shot("14-更新就绪收起");
	await by("desktop-update-notes-toggle").click();
	assert.equal(await items.nth(5).isVisible(), true);
	assert.equal(await by("desktop-update-notes-toggle").innerText(), "收起");
	assert.equal(await by("desktop-update-notes-toggle").getAttribute("aria-expanded"), "true");
	await shot("14-更新就绪展开");
	await settings("shortcuts");
	assert.deepEqual(await by("shortcut-settings-list").locator("h3").allInnerTexts(), ["全局", "输入框", "右栏"]);
	const listed = await by("shortcut-settings-list").locator("dt").allInnerTexts();
	// 设置栏目里搜索框不可见：Ctrl+K 先回到工作台再聚焦搜索。
	await page.keyboard.press("Control+K");
	await page.waitForFunction(() => document.activeElement?.id === "session-search");
	assert.equal(await page.locator("#workbench").getAttribute("data-management"), null);
	await page.keyboard.press("Escape");
	await by("prompt").focus();
	await page.keyboard.press("Control+/");
	await page.locator("#shortcut-dialog[open]").waitFor();
	assert.deepEqual(await by("shortcut-dialog-list").locator("dt").allInnerTexts(), listed);
	await page.keyboard.press("Escape");

	step("6、7、13. 重启后自动压缩、外观与代理保持");
	await shutdown();
	await boot();
	assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), "dark");
	assert.equal(await page.evaluate(() => window.flowerTheme.saved.accent), "#2e6fdb");
	await settings("models");
	assert.equal(await by("compaction-auto").getAttribute("aria-checked"), "false");
	assert.equal(await by("compaction-threshold").inputValue(), "90");
	await settings("diagnostics");
	await by("diagnostics-facts").locator("dd").first().waitFor();
	assert(await by("proxy-mode").locator('input[value="direct"]').isChecked());

	step("15. 深色与 660 宽各页可读、无横向滚动；主文档没有 CSP 拦截与页面错误");
	await size(660, 760);
	for (const tab of [
		"models",
		"appearance",
		"instructions",
		"mcp",
		"permissions",
		"notify",
		"update",
		"diagnostics",
		"shortcuts",
	]) {
		await settings(tab);
		await setTimeout(200);
		assert(
			await by("management-page").evaluate((node) => node.scrollWidth <= node.clientWidth),
			`${tab} 在 660 宽出现横向滚动`,
		);
		await shot(`15-660深色-${tab}`);
	}
	await by("settings-close-dialog").click();
	for (const id of ["sidebar-automation", "sidebar-extensions", "partner-add"]) {
		await by(id).click();
		// 侧栏「伙伴」的「＋」是菜单，选「新建伙伴」进入伙伴页。
		if (id === "partner-add") await page.getByRole("menuitem", { name: "新建伙伴", exact: true }).click();
		assert(await by("management-page").evaluate((node) => node.scrollWidth <= node.clientWidth));
		await shot(`15-660深色-${id}`);
	}
	assert.deepEqual(await page.evaluate(() => window.settingsViolations), [], "主工作台没有 CSP 拦截");
	assert.deepEqual(errors, [], "没有页面错误");

	await writeFile(join(evidence, "result.json"), JSON.stringify({ results, errors }, null, 2));
	console.log(`通过：${results.length} 步`);
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败现场.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await shutdown();
	await model.close();
	globalThis.clearTimeout(watchdog);
}
