import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 插件能力层验收（任务 12-23-desktop-plugin-capability 第 1 步）：以开发中的插件加载示例「团队工具箱」与一个网络示例插件。
// 确认框如实列出技能、子代理、本机程序与网络地址；「插件」页「配置」能填、密钥加密保存；MCP 页「插件提供」显示已连接；
// 网络示例经 ctx.fetch 取到声明地址的数据与图片（blob 地址显示）、站内跳转照常、跳出声明范围被拒；「/」菜单有插件技能；
// 插件工具弹审批卡（「允许调用插件工具？」「插件 · 团队工具箱示例 · orders · find_order」），「始终允许」后不再询问，工具拿到配置项；
// 页面工具（示例在页面里读配置的区域，标了只读、缺省权限下不询问）在真实页面里执行并交回结果；插件程序被结束后自动恢复；
// 停用插件后技能、MCP 与工具都撤下；「添加服务商」里有插件的预填项，选中后连同其余模型一并添加；退出后插件程序不留在后台。
// 全程没有页面错误与页面安全策略报错。
// 用法：verify-plugin-capability-windows.mjs <EXE> <新证据目录> <Playwright> [plugin-kit 目录]
const [exeArg, evidenceArg, toolingArg, kitArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plugin-capability-windows.mjs <EXE> <新证据目录> <Playwright> [plugin-kit 目录]",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "订单资料");
const teamKit = join(evidence, "team-kit");
const netDemo = join(evidence, "net-demo");
const example = kitArg
	? join(resolve(kitArg), "examples", "team-kit")
	: fileURLToPath(new URL("../plugin-kit/examples/team-kit/", import.meta.url));
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await assert.rejects(access(evidence), { code: "ENOENT" }, `${evidence} 已存在，请换一个新的证据目录`);
await mkdir(workspace, { recursive: true });
await mkdir(store, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 订单资料\n");
// 示例工具标了只读（缺省权限下不询问）；验收审批卡时改成会写的工具。
await cp(example, teamKit, { recursive: true });
const serverFile = join(teamKit, "server", "orders.mjs");
await writeFile(serverFile, (await readFile(serverFile, "utf8")).replace("readOnly: true", "readOnly: false"));

// 本机两个服务：声明的那个给数据、图片与站内跳转，另一个没有声明（跳过去要被拒）。
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwHwyBNAMDAFq0B/mfJt2VAAAAAElFTkSuQmCC",
	"base64",
);
const listen = (handler) =>
	new Promise((done) => {
		const server = createServer(handler).listen(0, "127.0.0.1", () => done(server));
	});
const outside = await listen((_request, response) => response.end("不该到这里"));
const declared = await listen((request, response) => {
	if (request.url === "/data.json") return response.setHeader("content-type", "application/json").end('{"ok":"ok"}');
	if (request.url === "/pic.png") return response.setHeader("content-type", "image/png").end(png);
	if (request.url === "/hop") return response.writeHead(302, { location: "/data.json" }).end();
	if (request.url === "/out")
		return response.writeHead(302, { location: `http://127.0.0.1:${outside.address().port}/` }).end();
	response.statusCode = 404;
	response.end();
});
const base = `http://127.0.0.1:${declared.address().port}`;
await mkdir(netDemo);
await writeFile(
	join(netDemo, "flower-plugin.json"),
	JSON.stringify({
		id: "net-demo",
		name: "网络示例",
		version: "1.0.0",
		flower: "1.0",
		renderer: "ui.mjs",
		network: [base],
	}),
);
await writeFile(
	join(netDemo, "ui.mjs"),
	`export function activate(ctx) {
	const { element, group, row } = ctx.components;
	ctx.settings.add({
		id: "net-demo",
		title: "网络示例",
		icon: "sparkle",
		group: "main",
		order: 950,
		mount(pane) {
			const json = element("span", "net-demo-json", "读取中");
			const hop = element("span", "net-demo-hop", "读取中");
			const denied = element("span", "net-demo-denied", "读取中");
			const image = element("img", "net-demo-img");
			image.alt = "远程图片";
			const rows = group("网络");
			rows.rows.append(row("数据", json), row("跳转", hop), row("越界", denied), row("图片", image));
			pane.append(rows.node);
			ctx.fetch("${base}/data.json").then((response) => response.json()).then((data) => { json.textContent = data.ok; }, (error) => { json.textContent = error.message; });
			ctx.fetch("${base}/hop").then((response) => response.json()).then((data) => { hop.textContent = data.ok; }, (error) => { hop.textContent = error.message; });
			ctx.fetch("${base}/out").then(() => { denied.textContent = "放行了"; }, (error) => { denied.textContent = error.message; });
			ctx.fetch("${base}/pic.png").then((response) => response.blob()).then((blob) => { image.src = URL.createObjectURL(blob); });
			return { dispose: () => image.src && URL.revokeObjectURL(image.src) };
		},
	});
}
`,
);

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
let model;
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("插件能力层验收超时，看门狗结束进程");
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
/** 打开一个设置栏目。@param {string} id 栏目 */
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
/** 关掉设置回到对话。 */
async function closeSettings() {
	if (await page.locator("#management-page").isVisible()) await page.locator("#settings-close-dialog").click();
}
/**
 * 以开发中的插件加载一个文件夹，返回确认框的说明。
 * @param {string} folder 插件文件夹 @param {string} title 确认框标题 @returns {Promise<string>} 说明
 */
async function develop(folder, title) {
	await app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, folder);
	await openSetting("plugins");
	await by("plugins-develop").click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").textContent(), title);
	const detail = await by("confirm-detail").textContent();
	return detail;
}
/**
 * 发一条消息并等它结束；出现审批卡时交给 choose。
 * @param {string} text 消息 @param {() => Promise<void>} [choose] 审批卡出现时的操作 @returns {Promise<{asked: boolean, text: string}>} 结果
 */
async function send(text, choose) {
	const session = await page.evaluate(() => window.flower.state().then((state) => state.selected));
	const before = (await page.evaluate((id) => window.flower.history(id).catch(() => []), session)).length;
	await by("prompt").fill(text);
	await until(() => by("send").isEnabled(), "可以发送");
	await by("prompt").press("Enter");
	let asked = false;
	const finished = await until(
		async () => {
			if (!asked && (await by("write-approval").isVisible())) {
				asked = true;
				if (!choose) throw new Error("不应再弹审批卡");
				await choose();
			}
			const current = await page.evaluate(() => window.flower.state().then((state) => state.selected));
			const rows = await page.evaluate((id) => window.flower.history(id), current);
			const last = rows.at(-1);
			return rows.length > before && last && !["queued", "running", "cancelling"].includes(last.status) ? last : undefined;
		},
		`回复：${text}`,
		60_000,
	);
	return { asked, text: finished.text ?? "" };
}
const pluginSkills = () =>
	page.evaluate(async () => {
		const { selected } = await window.flower.state();
		return (await window.flower.listSkills(selected)).skills
			.filter(({ place }) => place === "plugin")
			.map(({ name }) => name);
	});

try {
	model = await startMockModel({
		titleReply: () => ({ text: "查订单" }),
		attachmentReply(messages, tools) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			// 问区域时用页面工具，其余用插件程序的查订单工具。
			const wanted = textOf(messages.findLast(({ role }) => role === "user")).includes("区域")
				? "current_region"
				: "find_order";
			const name = tools.map((tool) => tool.function?.name).find((item) => item?.endsWith(wanted));
			return name ? { toolCall: { name, args: { id: "A1" } } } : { text: "没有订单工具" };
		},
	});
	await writeFile(join(store, "model.json"), JSON.stringify({ baseUrl: model.baseUrl, modelId: model.modelId }));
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
	await app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, workspace);
	await chooseFolder(page);

	// 确认框如实列出能力；有本机程序按危险操作确认。
	let detail = await develop(teamKit, "加载开发中的插件「团队工具箱示例」？");
	assert.match(detail, /给 AI 加：1 个技能（order-lookup）；1 个子代理（order-analyst）；MCP 服务 orders。/);
	assert.match(detail, /会在本机运行程序：orders（node server\/orders\.mjs）/);
	assert.match(detail, /模型服务商预填：示例本机模型/);
	assert.match(detail, /配置项：区域、访问令牌、返回详细字段/);
	await shot("01-确认框-能力清单");
	await by("confirm-apply").click();
	const row = by("plugins-installed").locator('[data-plugin="team-kit"]');
	await until(
		async () => /开发中 · 已启用/.test(await row.locator(".settings-row-hint").innerText()),
		"团队工具箱已启用",
	);
	detail = await develop(netDemo, "加载开发中的插件「网络示例」？");
	assert.match(detail, new RegExp(`可以访问：${base.replaceAll(".", "\\.")}。`));
	await by("confirm-apply").click();

	// 配置项：选区域、填令牌（加密保存、不回显）。
	await row.locator('[data-plugin-configure="team-kit"]').click();
	const panel = page.locator('[data-plugin-config="team-kit"]');
	await panel.locator(".settings-row").first().waitFor();
	await panel.getByText("华南", { exact: true }).click();
	const token = panel.locator('input[type="password"]');
	await token.fill("verify-plugin-token");
	await token.press("Tab");
	await until(async () => (await token.getAttribute("placeholder")) === "已填写，输入新值可替换", "令牌已保存");
	assert.equal(await token.inputValue(), "");
	await shot("02-插件配置");
	const saved = await readFile(join(store, "plugin-data", "team-kit", "settings.json"), "utf8");
	assert.ok(!saved.includes("verify-plugin-token"), "资料目录里不应有令牌明文");
	assert.match(saved, /"region":"华南"/);

	// MCP 页「插件提供」：后台连上后显示工具数。
	await openSetting("mcp");
	const provided = by("mcp-plugins");
	await until(
		async () => /团队工具箱示例 · orders[\s\S]*1 个工具/.test(await provided.innerText()),
		"插件 MCP 已连接",
		30_000,
	);
	await shot("03-MCP-插件提供");

	// 网络示例：声明地址的数据与图片、站内跳转照常；跳到没声明的地址被拒。
	await openSetting("net-demo");
	await until(async () => (await page.locator(".net-demo-json").innerText()) === "ok", "取到数据");
	await until(async () => (await page.locator(".net-demo-hop").innerText()) === "ok", "站内跳转");
	await until(
		async () => /插件没有声明可以访问 http:\/\/127\.0\.0\.1:\d+/.test(await page.locator(".net-demo-denied").innerText()),
		"跳出声明范围被拒",
	);
	await until(
		() =>
			page
				.locator(".net-demo-img")
				.evaluate((image) => image.complete && image.naturalWidth === 2 && image.src.startsWith("blob:")),
		"远程图片经 blob 地址显示",
	);
	await shot("04-网络示例");
	await closeSettings();

	// 「/」菜单里有插件技能。
	await by("prompt").fill("/order");
	await by("mention-list").getByText("order-lookup").first().waitFor();
	await shot("05-斜杠菜单-插件技能");
	await by("prompt").press("Escape");
	await by("prompt").fill("");

	// 插件工具走审批卡，「始终允许」后不再询问；工具拿到配置项。
	let reply = await send("查一下订单 A1", async () => {
		assert.equal(await by("write-approval-title").innerText(), "允许调用插件工具？");
		const card = await by("write-approval").innerText();
		assert.match(card, /插件工具调用需要你确认/);
		assert.match(card, /插件 · 团队工具箱示例 · orders · find_order/);
		await page.locator('input[name="approval-scope"][value="once"]').focus();
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowRight");
		assert.equal(await page.locator('input[name="approval-scope"]:checked').getAttribute("value"), "always");
		await shot("06-审批卡-插件工具");
		await by("write-allow").click();
	});
	assert.equal(reply.asked, true);
	assert.match(reply.text, /"region":"华南"/);
	assert.match(reply.text, /"token":"已配置"/);
	reply = await send("再查一次 A1");
	assert.equal(reply.asked, false);
	assert.match(reply.text, /已发货/);
	assert.deepEqual(await pluginSkills(), ["order-lookup"]);

	// 页面工具：在真实页面里执行（读插件配置），结果交回对话。出审批卡时核对来源是「页面」，与插件程序的规则分开记。
	reply = await send("当前区域是哪个", async () => {
		assert.match(await by("write-approval").innerText(), /插件 · 团队工具箱示例 · 页面 · current_region/);
		await shot("07-审批卡-页面工具");
		await by("write-allow").click();
	});
	assert.equal(reply.text, "结果：华南");

	// 插件程序被结束后自动重启，下一次调用照常。
	const programs = () =>
		Number(
			execFileSync(
				"powershell",
				[
					"-NoProfile",
					"-Command",
					`@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${executablePath.replaceAll("'", "''")}' -and $_.CommandLine -like '*orders.mjs*' }).Count`,
				],
				{ encoding: "utf8" },
			).trim(),
		);
	assert.equal(programs(), 1);
	execFileSync("powershell", [
		"-NoProfile",
		"-Command",
		`Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${executablePath.replaceAll("'", "''")}' -and $_.CommandLine -like '*orders.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
	]);
	await until(() => programs() === 1, "插件程序自动重启", 20_000);
	await openSetting("mcp");
	await until(async () => /1 个工具/.test(await provided.innerText()), "重启后重新连上", 20_000);
	await closeSettings();
	reply = await send("重启后再查 A1");
	assert.match(reply.text, /已发货/);

	// 停用：技能、MCP 与工具一并撤下。
	await openSetting("plugins");
	await row.locator("[role=switch]").click();
	await until(async () => /已停用/.test(await row.locator(".settings-row-hint").innerText()), "团队工具箱已停用");
	await until(async () => (await pluginSkills()).length === 0, "插件技能撤下");
	await openSetting("mcp");
	await until(() => provided.isHidden(), "「插件提供」隐藏");
	await closeSettings();
	reply = await send("停用后再查");
	assert.equal(reply.text, "没有订单工具");

	// 重新启用后「添加服务商」里有预填项；选中后连同其余模型一并添加（最后做：新服务会成为当前服务）。
	await openSetting("plugins");
	await row.locator("[role=switch]").click();
	await until(async () => /开发中 · 已启用/.test(await row.locator(".settings-row-hint").innerText()), "重新启用");
	await openSetting("models");
	await by("settings-add-service").click();
	await by("service-presets").waitFor();
	await by("service-preset-list").locator('[data-preset="示例本机模型"]').click();
	assert.equal(await by("service-name").inputValue(), "示例本机模型");
	assert.equal(await by("base-url").inputValue(), "http://127.0.0.1:11434/v1");
	assert.equal(await by("model-id").inputValue(), "qwen2.5:7b");
	assert.equal(await by("settings-models").locator("[data-model]").count(), 2);
	await shot("08-添加服务商-插件预填");
	await by("save-settings").click();
	await until(
		() =>
			page.evaluate(async () => {
				const text = JSON.stringify(await window.flower.state());
				return text.includes("qwen2.5:7b") && text.includes("llama3.1:8b");
			}),
		"预填的两个模型都已添加",
	);

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	// 退出：主进程等插件程序关完再走，不留在后台。
	assert.equal(programs(), 1);
	const exited = app.close();
	app = undefined;
	await exited;
	await until(() => programs() === 0, "退出后插件程序结束", 15_000);
	console.log("插件能力层验收通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	await model?.close();
	declared.close();
	outside.close();
	globalThis.clearTimeout(watchdog);
}
