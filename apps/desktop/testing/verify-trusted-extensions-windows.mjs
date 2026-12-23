import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { access, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 受信扩展验收（企业扩展底座第 1 步）：把示例扩展与一个激活即抛错的扩展放进候选包 resources/extensions，
// 「插件」页单列「随安装包提供」、示例扩展不能停用或卸载、坏扩展标红；示例扩展的设置页经页面调用读到主进程数据、
// 令牌加密保存（资料目录里没有明文）；对话里扩展工具弹审批卡（标题「允许调用扩展工具？」、工具显示「扩展 · 示例企业扩展」），
// 选「始终允许」后不再询问，回复带工具结果，系统提示带扩展说明。全程没有页面错误与页面安全策略报错。结束时删除放进去的扩展，不影响同一候选包的其他验收。
// 用法：verify-trusted-extensions-windows.mjs <EXE> <新证据目录> <Playwright> [plugin-kit 目录]
const [exeArg, evidenceArg, toolingArg, kitArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-trusted-extensions-windows.mjs <EXE> <新证据目录> <Playwright> [plugin-kit 目录]",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "订单资料");
const shipped = join(dirname(executablePath), "resources", "extensions");
// 示例扩展取自 plugin-kit；验收机上 plugin-kit 与测试目录分开放时由第 4 个参数指定。
const example = kitArg
	? join(resolve(kitArg), "examples", "trusted-demo")
	: fileURLToPath(new URL("../plugin-kit/examples/trusted-demo/", import.meta.url));
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

// 候选包里原本就有扩展目录时不动它（可能是企业包），免得结束时误删。
await assert.rejects(access(shipped), { code: "ENOENT" }, `${shipped} 已存在，请换一个开源候选包`);
await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 订单资料\n");

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const systems = [];
let model;
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const blocked = [];
// 看门狗直接退出进程，finally 不会执行：先同步删掉放进候选包的扩展，免得残留影响同一候选包的其他验收。
const watchdog = globalThis.setTimeout(
	() => {
		console.error("受信扩展验收超时，看门狗结束进程");
		app?.process().kill();
		rmSync(shipped, { recursive: true, force: true });
		process.exit(2);
	},
	6 * 60 * 1000,
);
const startModel = () =>
	startMockModel({
		titleReply: () => ({ text: "查订单" }),
		attachmentReply(messages) {
			systems.push(textOf(messages.find(({ role }) => role === "system" || role === "developer")));
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			return { toolCall: { name: "ext__trusted_demo__lookup_order", args: { order: "A1001" } } };
		},
	});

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

try {
	// 从第一次写入候选包起就在 try 里：任何一步失败，finally 都会删掉放进去的扩展。
	await cp(example, join(shipped, "trusted-demo"), { recursive: true });
	await mkdir(join(shipped, "broken"));
	await writeFile(
		join(shipped, "broken", "flower-plugin.json"),
		JSON.stringify({ id: "broken", name: "坏扩展", version: "1.0.0", flower: "1.0", main: "main.mjs" }),
	);
	await writeFile(join(shipped, "broken", "main.mjs"), 'export function activate() { throw new Error("缺少配置"); }');
	model = await startModel();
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

	// 「插件」页：随安装包提供的单列一组；示例扩展不能停用或卸载，坏扩展标红。
	await openSetting("plugins");
	const bundled = by("plugins-bundled");
	await bundled.waitFor();
	const demo = bundled.locator('[data-plugin="trusted-demo"]');
	await until(
		async () => (await demo.locator(".settings-row-hint").innerText()) === "随安装包提供，不能停用或卸载。",
		"示例扩展已启用",
	);
	assert.equal(await demo.locator("[role=switch]").isDisabled(), true);
	assert.equal(await demo.locator("[data-plugin-uninstall]").count(), 0);
	assert.match(
		await bundled.locator('[data-plugin="broken"] .settings-row-hint').innerText(),
		/加载失败：主进程部分加载失败：缺少配置/,
	);
	await shot("plugins-bundled");

	// 示例扩展的设置页：经页面调用读主进程状态、加密保存令牌。
	await openSetting("trusted-demo");
	const calls = page.locator(".trusted-demo-calls");
	await until(async () => (await calls.innerText()) === "查询过 0 次订单。", "读到主进程状态");
	assert.equal(await page.locator(".trusted-demo-token").innerText(), "未保存");
	await page.getByLabel("示例令牌").fill("verify-secret-token");
	await page.getByRole("button", { name: "保存", exact: true }).click();
	await until(async () => (await page.locator(".trusted-demo-token").innerText()) === "已保存（加密）", "令牌已保存");
	const sealed = await readFile(join(store, "extensions", "trusted-demo", "secrets.json"), "utf8");
	assert.ok(!sealed.includes("verify-secret-token"), "资料目录里不应有令牌明文");

	// 对话：扩展工具弹审批卡，选「此工作区始终允许」后不再询问。
	if (await page.locator("#management-page").isVisible()) await page.locator("#settings-close-dialog").click();
	await app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, workspace);
	await chooseFolder(page);
	let reply = await send("查一下订单 A1001", async () => {
		const card = await by("write-approval").innerText();
		assert.equal(await by("write-approval-title").innerText(), "允许调用扩展工具？");
		assert.match(card, /扩展工具调用需要你确认/);
		assert.match(card, /扩展 · 示例企业扩展 · lookup_order/);
		await page.locator('input[name="approval-scope"][value="once"]').focus();
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowRight");
		assert.equal(await page.locator('input[name="approval-scope"]:checked').getAttribute("value"), "always");
		await shot("approval-extension");
		await by("write-allow").click();
	});
	assert.equal(reply.asked, true);
	assert.match(reply.text, /已发货/);
	assert.match(systems.at(-1), /【扩展提供的说明】\n本机装有「示例企业扩展」/);
	reply = await send("再查一次 A1001");
	assert.equal(reply.asked, false);
	assert.match(reply.text, /已发货/);
	await openSetting("trusted-demo");
	await until(async () => (await calls.innerText()) === "查询过 2 次订单。", "调用次数已更新");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("受信扩展验收通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	await model?.close();
	await rm(shipped, { recursive: true, force: true });
	globalThis.clearTimeout(watchdog);
}
