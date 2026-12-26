import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 插件内核验收（UI 调整 2a）：测试插件由页面初始化脚本在内核创建时定义（不进产品代码），覆盖设置页、整页与侧栏入口登记、
// 状态事件与插件存储、出错隔离与「插件」页标红、停用前的离开确认、停用内置设置页后入口消失且状态推送不报错、
// 停用状态跨重启保持、重新启用。用法：verify-ui-plugins-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-ui-plugins-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "项目资料");
const another = join(evidence, "另一个项目");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
await mkdir(another);
// 本机假模型：验 ctx.actions.submit 真的发出并收到回复。
const model = await startMockModel({
	titleReply: () => ({ text: "插件提交" }),
	attachmentReply: () => ({ text: "插件提交收到。" }),
});
await mkdir(join(profile, "local-workbench"), { recursive: true });
await writeFile(
	join(profile, "local-workbench", "model.json"),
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
		console.error("插件验收超时，看门狗结束进程");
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
		await setTimeout(120);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}（最后一次：${last?.message ?? JSON.stringify(last)}）`);
}

/** 内核创建时定义测试插件：一个带设置页、整页、侧栏入口与状态监听，一个激活时抛错。 */
function trap() {
	let kernel;
	Object.defineProperty(window, "flowerPlugins", {
		configurable: true,
		get: () => kernel,
		set(value) {
			kernel = value;
			value.define({
				id: "qa-sample",
				name: "验收插件",
				order: 95,
				apply(ctx) {
					ctx.storage.set("starts", (ctx.storage.get("starts") ?? 0) + 1);
					window.qaStates = 0;
					ctx.on("state", () => {
						window.qaStates++;
					});
					ctx.settings.add({
						id: "qa-sample",
						title: "验收设置",
						icon: "target",
						group: "main",
						order: 95,
						mount(pane) {
							pane.setAttribute("aria-labelledby", "qa-sample-title");
							const title = ctx.components.element("h2", "", "验收设置");
							title.id = "qa-sample-title";
							title.tabIndex = -1;
							const input = ctx.components.element("input");
							input.id = "qa-sample-input";
							pane.append(title, input);
							// 输入框有内容即视为有未保存的修改。
							return { dirty: () => Boolean(input.value) };
						},
					});
					ctx.pages.add({
						id: "qa-page",
						title: "验收整页",
						mount(pane) {
							pane.append(ctx.components.element("h2", "", "验收整页"));
						},
					});
					ctx.sidebar.add({ id: "qa-page", title: "验收整页", icon: "target", order: 300, page: "qa-page" });
					// 右栏页签：显示打开时带的上下文；window.qaKeep 为真时不肯放手（模拟有未保存的内容）。
					window.qaOpenPanel = ctx.actions.openPanel;
					window.qaSubmit = ctx.actions.submit;
					// 输入框按钮、「+」菜单条目、悬浮按钮与图标替换。
					ctx.composer.addButton({
						id: "qa-button",
						title: "验收按钮",
						icon: "target",
						onClick() {
							window.qaClicks = (window.qaClicks ?? 0) + 1;
						},
					});
					ctx.composer.addMenuItem({
						id: "qa-item",
						label: "验收条目",
						icon: "target",
						onSelect() {
							window.qaSelected = true;
						},
					});
					// 视图替换：新对话的标识区换成插件内容，外层与内置元素留在原处。
					// 会话行与消息头署名逐项替换：行仍可点选，读屏名字仍由内核给出。
					ctx.views.replace({
						view: "session-row",
						render: ({ title, indicator }) =>
							ctx.components.element("span", "qa-row", `▸ ${title}${indicator ? ` · ${indicator}` : ""}`),
					});
					ctx.views.replace({
						view: "message-header",
						render: ({ author }) => ctx.components.element("strong", "qa-author", author ? author.name : "验收助手"),
					});
					ctx.views.replace({
						view: "empty",
						render: ({ partner }) => ctx.components.element("p", "qa-empty", partner ? partner.name : "验收标识"),
					});
					ctx.overlay.add({
						id: "qa-overlay",
						render(el) {
							const badge = ctx.components.button("悬浮按钮", () => {
								window.qaOverlay = true;
							});
							badge.id = "qa-overlay-button";
							Object.assign(badge.style, { position: "absolute", left: "50%", bottom: "12px" });
							el.append(badge);
						},
					});
					ctx.icons.replace(
						"target",
						'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>',
					);
					window.qaKeep = false;
					window.qaTab = [];
					ctx.panel.add({
						id: "qa-tab",
						title: "验收页签",
						icon: "target",
						order: 45,
						mount(container) {
							const text = ctx.components.element("p");
							text.id = "qa-tab-text";
							container.append(text);
							return {
								show(context) {
									window.qaTab.push("show");
									text.textContent = context?.note ?? "无上下文";
								},
								hide: () => window.qaTab.push("hide"),
								release: async () => !window.qaKeep,
							};
						},
					});
				},
			});
			// 始终启用的探针：确认确实发生过状态推送，再断言停用的插件没收到。
			value.define({
				id: "qa-probe",
				name: "验收探针",
				order: 97,
				apply(ctx) {
					window.qaProbe = 0;
					ctx.on("state", () => {
						window.qaProbe++;
					});
				},
			});
			value.define({
				id: "qa-broken",
				name: "验收坏插件",
				order: 96,
				apply(ctx) {
					ctx.sidebar.add({ id: "qa-broken", title: "不该出现", icon: "target", order: 310, onClick() {} });
					throw new Error("验收用的激活失败");
				},
			});
		},
	});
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
const shot = async (name) => {
	await setTimeout(300);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	console.log(`截图：${name}`);
};
const settingsNav = () =>
	page.locator("#sidebar-settings [data-setting]").evaluateAll((nodes) => nodes.map((node) => node.dataset.setting));
const row = (id) => page.locator(`[data-plugin="${id}"]`);

try {
	await launch();
	await page.addInitScript(trap);
	await page.reload();
	await until(() => by("prompt").isVisible(), "重新加载后的首页");

	// 登记：侧栏入口、整页、设置栏目按顺序出现；出错的插件不留任何入口。
	assert.equal(await by("sidebar-qa-broken").count(), 0);
	await by("sidebar-qa-page").click();
	await page.getByRole("heading", { name: "验收整页" }).waitFor();
	assert.equal(await by("sidebar-qa-page").getAttribute("aria-current"), "page");
	await page.locator(".management-back:visible").first().click();
	await by("theme-open").click();
	const nav = await settingsNav();
	assert.equal(nav.indexOf("qa-sample"), nav.indexOf("notify") + 1, `验收设置排在推送渠道之后：${nav}`);
	assert.equal(nav.at(-1), "plugins");
	await until(async () => (await page.evaluate(() => window.qaStates)) > 0, "插件收到状态推送");
	assert.equal(await page.evaluate(() => localStorage.getItem("flower.plugin.qa-sample.starts")), "1");

	// 「插件」页：坏插件标红；基础插件不能停用，合在「始终开启」一行里、没有开关。
	await page.locator('#sidebar-settings [data-setting="plugins"]').click();
	await page.getByRole("heading", { name: "插件" }).waitFor();
	assert.match(await row("qa-broken").innerText(), /加载失败：验收用的激活失败/);
	assert.match(await page.locator(".plugin-always").innerText(), /^始终开启：模型与服务商、.*插件/);
	assert.equal(await row("models").locator(".switch").count(), 0);
	assert.equal(await row("plugins").locator(".switch").count(), 0);
	await shot("plugins-light");

	// 右栏页签由登记生成：内置页签顺序不变，插件页签按 order 插在中间，追问页签没有追问时隐藏。
	// 设置页打开时右栏不显示，先回到工作台。
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到工作台");
	// 先选工作区：终端要在工作区里启动。
	await chooseFolder(page);
	const tabs = () =>
		page.locator(".panel-tabs > button:not([hidden])").evaluateAll((nodes) => nodes.map((node) => node.dataset.id));
	assert.equal(await page.evaluate(() => window.qaOpenPanel("qa-tab", { note: "带来的上下文" })), true);
	await until(() => by("workspace-panel").isVisible(), "右栏");
	assert.deepEqual(await tabs(), ["files", "git", "terminal", "browser", "qa-tab", "tasks"]);
	await page.getByText("带来的上下文").waitFor();
	assert.equal(await by("panel-qa-tab").getAttribute("aria-pressed"), "true");
	assert.equal(await page.locator("#workspace-panel-view").isHidden(), true);
	await shot("panel-plugin-tab");
	// 收起右栏即 hide，再展开 show 一次，不再带上次的上下文。
	await page.keyboard.press("Control+J");
	await until(() => by("workspace-panel").isHidden(), "收起右栏");
	await page.keyboard.press("Control+J");
	await page.getByText("无上下文").waitFor();
	assert.deepEqual(await page.evaluate(() => window.qaTab), ["show", "hide", "show"]);
	// 插件页签不肯放手时切不走；放手后切到文件页签并收到 hide。
	await page.evaluate(() => {
		window.qaKeep = true;
	});
	await by("panel-files").click();
	await setTimeout(300);
	assert.equal(await by("panel-qa-tab").getAttribute("aria-pressed"), "true");
	await page.evaluate(() => {
		window.qaKeep = false;
	});
	await by("panel-files").click();
	await until(async () => (await by("panel-files").getAttribute("aria-pressed")) === "true", "切到文件页签");
	assert.deepEqual(await page.evaluate(() => window.qaTab), ["show", "hide", "show", "hide"]);
	// 停用 Git 与终端页签：页签消失，openPanel 返回 false；终端页签正在显示时回到文件页签。
	// 终端里留一行标记；停用终端页签后重新启用，打开的是新终端，标记不在了。
	const terminal = page.frameLocator("#native-terminal-frame");
	const terminalText = () => terminal.locator(".xterm-rows").innerText();
	const terminalReady = () => page.locator("#native-terminal-interrupt:not(:disabled)").waitFor({ timeout: 20000 });
	await by("panel-terminal").click();
	await terminalReady();
	await terminal.locator(".xterm-helper-textarea").focus();
	await page.keyboard.type("Write-Output ('FLOWER-'+'BEFORE')");
	await page.keyboard.press("Enter");
	await until(async () => (await terminalText()).includes("FLOWER-BEFORE"), "终端输出标记");
	await page.evaluate(() => window.flowerPlugins.setEnabled("panel-terminal", false));
	assert.equal(await by("panel-terminal").count(), 0);
	assert.equal(await by("panel-files").getAttribute("aria-pressed"), "true");
	assert.equal(await by("native-terminal-frame").isVisible(), false);
	await page.evaluate(() => window.flowerPlugins.setEnabled("panel-git", false));
	assert.deepEqual(await tabs(), ["files", "browser", "qa-tab", "tasks"]);
	assert.equal(await page.evaluate(() => window.qaOpenPanel("git")), false);
	await shot("panel-tabs-disabled");
	for (const id of ["panel-git", "panel-terminal"])
		await page.evaluate((plugin) => window.flowerPlugins.setEnabled(plugin, true), id);
	assert.deepEqual(await tabs(), ["files", "git", "terminal", "browser", "qa-tab", "tasks"]);
	await by("panel-terminal").click();
	await terminalReady();
	assert.equal((await terminalText()).includes("FLOWER-BEFORE"), false, "停用时终端已结束，重新打开的是新终端");
	await page.keyboard.press("Control+J");

	// 输入框按钮、「+」菜单条目、悬浮层、图标替换与 submit。
	await page.locator('#composer [data-id="qa-button"]').click();
	assert.equal(await page.evaluate(() => window.qaClicks), 1);
	await by("composer-add").click();
	await page.locator('#composer-add-menu [data-id="qa-item"]').click();
	assert.equal(await page.evaluate(() => window.qaSelected), true);
	assert.equal(await page.locator("#composer-add-menu").evaluate((menu) => menu.matches(":popover-open")), false);
	await by("qa-overlay-button").click();
	assert.equal(await page.evaluate(() => window.qaOverlay), true);
	// 悬浮层不拦其他地方的点击。
	await by("sidebar-toggle").click();
	assert.equal(await by("workbench").getAttribute("data-sidebar"), "collapsed");
	await by("sidebar-toggle").click();
	assert.match(await page.evaluate(() => document.getElementById("icon-target").innerHTML), /r="9"/);
	// 回到新对话首页：标识区显示插件内容，内置字标仍在页面里但不显示。
	await by("new-session").click();
	await until(() => page.locator("#empty .qa-empty").isVisible(), "替换后的标识区");
	assert.equal(await page.locator("#empty .qa-empty").textContent(), "验收标识");
	assert.equal(await by("home-wordmark").isVisible(), false);
	assert.equal(await by("home-wordmark").count(), 1);
	await shot("composer-plugin");
	// 输入框里有用户没发的内容时不提交、不覆盖。
	await by("prompt").fill("用户还没发的草稿");
	assert.equal(await page.evaluate(() => window.qaSubmit("插件提交的问题")), false);
	assert.equal(await by("prompt").inputValue(), "用户还没发的草稿");
	await by("prompt").fill("");
	assert.equal(await page.evaluate(() => window.qaSubmit("插件提交的问题")), true);
	await page.getByText("插件提交收到。").waitFor({ timeout: 60000 });
	// 替换后的会话行与消息头：行内容是插件的，点选与读屏名字照旧；署名换成插件内容，内置名字不显示。
	const replacedRow = page.locator('#sessions [data-part="session-row"]').filter({ has: page.locator(".qa-row") });
	await until(async () => (await replacedRow.count()) > 0, "会话行显示插件内容");
	assert.match(await replacedRow.first().locator(".qa-row").textContent(), /^▸ /);
	assert.equal(await replacedRow.first().locator('[data-part="session-title"]').isVisible(), false);
	assert.ok(await replacedRow.first().getAttribute("aria-label"));
	const header = page.locator('#timeline [data-part="message-header"]').last();
	assert.equal(await header.locator(".qa-author").textContent(), "验收助手");
	assert.equal(await header.locator("h2").isVisible(), false);
	await shot("views-replaced");
	await by("theme-open").click();

	// 停用前过离开确认：测试设置页有未保存的修改时取消，不停用；放弃后才停用。
	await page.locator('#sidebar-settings [data-setting="qa-sample"]').click();
	await by("qa-sample-input").fill("未保存");
	const disabling = page.evaluate(() => window.flowerPlugins.setEnabled("qa-sample", false));
	await page.locator("#confirm-dialog[open]").waitFor();
	await page.locator('#confirm-dialog button[value="cancel"]').click();
	assert.equal(await disabling, false);
	assert.ok((await settingsNav()).includes("qa-sample"), "取消后仍启用");
	const again = page.evaluate(() => window.flowerPlugins.setEnabled("qa-sample", false));
	await page.locator("#confirm-dialog[open]").waitFor();
	await by("confirm-apply").click();
	assert.equal(await again, true);
	// 停用后输入框按钮、菜单条目、悬浮层与替换的图标都撤掉。
	assert.equal(
		await page
			.locator('[data-id="qa-button"], [data-id="qa-item"], #qa-overlay-button, #empty .qa-empty, .qa-row, .qa-author')
			.count(),
		0,
	);
	// 撤下替换后会话行与署名恢复内置内容（此时停在设置页，只核对替换标记已撤掉）。
	assert.equal(
		await page
			.locator("#sessions [data-view-replaced], #timeline [data-view-replaced], #empty[data-view-replaced]")
			.count(),
		0,
	);
	assert.doesNotMatch(await page.evaluate(() => document.getElementById("icon-target").innerHTML), /r="9"/);
	assert.equal((await settingsNav()).includes("qa-sample"), false);
	assert.equal(await by("sidebar-qa-page").count(), 0);
	await until(() => by("prompt").isVisible(), "离开后回到工作台");

	// 停用内置的「用量」：入口消失，状态照常推送不报错；访问历史跳过它；重启后仍停用。
	await by("theme-open").click();
	await page.locator('#sidebar-settings [data-setting="usage"]').click();
	await page.locator('#sidebar-settings [data-setting="plugins"]').click();
	await row("usage").locator(".switch").click();
	await until(async () => !(await settingsNav()).includes("usage"), "用量入口消失");
	assert.match(await row("usage").innerText(), /已停用/);
	// 后退到已停用的「用量」：留在「插件」页，这一项从历史里去掉。
	await by("sidebar-back").click();
	await setTimeout(300);
	assert.equal(await page.evaluate(() => window.flowerManagement.current()), "plugins");
	const states = await page.evaluate(() => window.qaStates);
	const probe = await page.evaluate(() => window.qaProbe);
	await page.locator(".management-back:visible").first().click();
	// 换一个工作区会让 Main 推送新状态。前面已提交过一轮，先回到新会话，工作区标签才显示。
	await by("new-session").click();
	await until(() => by("workspace").isVisible(), "新会话的工作区标签");
	await app.evaluate(({ dialog }, folder) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
	}, another);
	await chooseFolder(page);
	await until(async () => (await page.evaluate(() => window.qaProbe)) > probe, "停用之后仍有状态推送");
	assert.equal(await page.evaluate(() => window.qaStates), states, "停用后的插件不再收到状态推送");
	assert.deepEqual(errors, []);

	await app.close();
	await launch();
	await by("theme-open").click();
	assert.equal((await settingsNav()).includes("usage"), false, "停用状态跨重启保持");
	assert.equal(await page.evaluate(() => window.flowerManagement.show("usage")), false);
	await page.locator('#sidebar-settings [data-setting="plugins"]').click();
	await row("usage").locator(".switch").click();
	await until(async () => (await settingsNav())[1] === "usage", "重新启用后回到原位");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("plugins-dark");
	assert.deepEqual(errors, []);
	console.log("插件验收通过");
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
