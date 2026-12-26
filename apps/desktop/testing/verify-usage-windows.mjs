import assert from "node:assert/strict";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 用量与费用的 Windows 实机验收：每轮用量与明细浮层、三种单价来源、失败轮次、统计页、删除会话、重启与升级前的回答。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-usage-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const workspace = join(evidence, "用量工作区");
const profile = join(evidence, "local-profile");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
await writeFile(join(workspace, "notes.txt"), "行动项：核对库存清单。");

// 每次对话调用：提示 1000（其中缓存命中 600）、输出 200（其中推理 40）；自动标题 50 + 10。
const chatUsage = {
	prompt_tokens: 1000,
	completion_tokens: 200,
	prompt_tokens_details: { cached_tokens: 600 },
	completion_tokens_details: { reasoning_tokens: 40 },
};
const toolResults = (messages) =>
	messages.slice(messages.findLastIndex(({ role }) => role === "user") + 1).filter(({ role }) => role === "tool").length;
const fixture = await startMockModel({
	// deepseek-flash 在 pi 目录中有官方标价，用于核对自动识别。
	alternatives: ["deepseek-flash"],
	attachmentReply(messages) {
		const done = toolResults(messages);
		if (done === 0) return { toolCall: { name: "read_text_file", args: { path: "notes.txt" } } };
		if (done === 1) return { toolCall: { name: "list_workspace", args: { directory: "." } } };
		return { text: "已核对行动项：核对库存清单。" };
	},
	usage: ({ kind }) => (kind === "title" ? { prompt_tokens: 50, completion_tokens: 10 } : chatUsage),
});

const results = [];
const record = {};
let app;
let page;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，结束应用进程");
	app?.process().kill();
	process.exit(2);
}, 900_000);
async function until(test, message = "等待 Windows 状态超时", attempts = 300) {
	for (let i = 0; i < attempts; i++) {
		const value = await test();
		if (value) return value;
		await setTimeout(100);
	}
	assert.fail(message);
}
const limit = (promise, label) =>
	Promise.race([
		promise,
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), 20_000)),
	]);
const by = (id) => page.locator(`#${id}`);
const task = (input) => page.locator(".task").filter({ hasText: input }).last();
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const qa = (fn, arg) => limit(app.evaluate(fn, arg), "主进程调用");
async function send(input) {
	await by("prompt").fill(input);
	await clickSend(page);
}
async function settled(input) {
	await until(
		async () => ["succeeded", "failed"].includes(await task(input).locator(".status").first().getAttribute("data-state")),
		`等待「${input}」结束超时`,
		600,
	);
	return task(input).locator(".status").first().getAttribute("data-state");
}
/** 某一轮标题行的用量文字与浮层明细。 */
async function usageOf(input) {
	const box = task(input).locator(".turn-usage").first();
	if (!(await box.isVisible())) return { text: "", rows: [] };
	const text = await box.locator(".turn-usage-total").innerText();
	await box.locator(".turn-usage-total").hover();
	await box.locator(".turn-usage-card").waitFor({ state: "visible" });
	const rows = await box.locator(".turn-usage-card").evaluate((card) => {
		const cells = [...card.querySelectorAll("dt, dd")].map((node) => node.textContent);
		const pairs = [];
		for (let i = 0; i < cells.length; i += 2) pairs.push([cells[i], cells[i + 1]]);
		return { pairs, note: card.querySelector("p")?.textContent ?? "" };
	});
	return { text, rows: rows.pairs, note: rows.note };
}
/** 从模型总览打开某个模型的编辑表单：行尾「⋯」→「编辑」。 */
async function editModel(id) {
	await page.locator(`[data-edit-model="${id}"]`).first().click();
	await by("model-row-menu").getByRole("menuitem", { name: "编辑", exact: true }).click();
	await by("price-input").waitFor();
}
async function openSettings(setting) {
	if (!(await page.locator(`[data-setting="${setting}"]`).isVisible())) await by("theme-open").click();
	await page.locator(`[data-setting="${setting}"]`).click();
}
async function leaveSettings() {
	if (await by("settings-close-dialog").isVisible()) await by("settings-close-dialog").click();
}
async function shutdown() {
	await qa(() => {
		globalThis.flowerQA.answers = [0, 0];
	}).catch(() => {});
	await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	app = undefined;
}
async function boot() {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	await app.evaluate(
		({ dialog }, { root }) => {
			const qa = { boxes: [], answers: [] };
			globalThis.flowerQA = qa;
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
			dialog.showMessageBox = async (_window, options) => {
				qa.boxes.push(options.message);
				return { response: qa.answers.shift() ?? 1 };
			};
		},
		{ root: workspace },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
}
async function statsText() {
	await by("usage-totals").locator(".usage-total").first().waitFor();
	return by("usage-totals").innerText();
}
async function noOverflow(selector, label) {
	const [scroll, client] = await evaluate((query) => {
		const node = document.querySelector(query);
		return [node.scrollWidth, node.clientWidth];
	}, selector);
	assert(scroll <= client, `${label} 横向溢出 ${scroll} > ${client}`);
}

try {
	await boot();
	// 记忆摘要在重启后补做，用量计入所用模型，会让阶段 5 的统计不确定；摘要用量由 verify-memory-windows.mjs 核对。
	await evaluate(() => window.flower.setMemoryEnabled(false));
	step("阶段 1：没有单价的模型——标题行只显示 tokens，浮层列出三次调用之和");
	const first = "读取并核对行动项（未识别单价）";
	await by("prompt").fill(first);
	await clickSend(page);
	await until(async () => (await evaluate(() => window.flower.state())).selected);
	await by("model-dialog").waitFor();
	await by("base-url").fill(fixture.baseUrl);
	await by("model-id").fill(fixture.modelId);
	await by("save-settings").click();
	await by("model-form").waitFor({ state: "hidden" });
	await leaveSettings();
	await page.waitForFunction((id) => document.querySelector("#model").textContent === id, fixture.modelId);
	if (!(await page.locator(".task").count())) await clickSend(page);
	assert.equal(await settled(first), "succeeded");
	const plain = await until(async () => {
		const value = await usageOf(first);
		return value.text === "3,600 tokens" && value;
	}, "标题行没有显示 3,600 tokens");
	assert.deepEqual(plain.rows, [
		["模型", "local-test"],
		["输入", "3,000（缓存命中 1,800）"],
		["输出", "600（推理 120）"],
		...plain.rows.filter(([name]) => name === "速度"),
		["调用", "3 次模型"],
	]);
	await page.screenshot({ path: join(evidence, "01-标题行用量-浅色.png") });
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await task(first).locator(".turn-usage-total").hover();
	await page.screenshot({ path: join(evidence, "02-标题行用量-深色.png") });
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "light" }));
	record.plain = plain;
	results.push(
		"未识别单价的模型：标题行「3,600 tokens」，浮层为模型、输入（缓存命中）、输出（推理）、调用 3 次，没有费用",
	);

	step("阶段 2：手动人民币单价——校验与生效");
	await openSettings("models");
	await editModel("local-test");
	assert.equal(await by("price-hint").innerText(), "未识别到标价，留空时只统计 tokens。");
	await by("price-cache").fill("0.5");
	await by("save-settings").click();
	await by("settings-feedback").filter({ hasText: "请同时填写输入和输出单价" }).waitFor();
	await by("price-cache").fill("");
	await by("price-input").fill("-1");
	await by("price-output").fill("8");
	await by("save-settings").click();
	await by("settings-feedback").filter({ hasText: "0 到 10000" }).waitFor();
	await page.locator("#price-currency-choice").click();
	await page.getByRole("option", { name: "人民币" }).click();
	await by("price-input").fill("2");
	await by("save-settings").click();
	await by("model-form").waitFor({ state: "hidden" });
	const saved = await evaluate(() => window.flower.state().then((state) => state.modelSettings.models[0]));
	assert.deepEqual(saved.price, { currency: "CNY", input: 2, output: 8 });
	await leaveSettings();
	const second = "读取并核对行动项（人民币）";
	await send(second);
	assert.equal(await settled(second), "succeeded");
	const yuan = await until(async () => {
		const value = await usageOf(second);
		return value.text === "3,600 tokens · ¥0.011" && value;
	}, "标题行没有显示人民币费用");
	assert.deepEqual(yuan.rows.at(-1), ["费用", "¥0.011"]);
	results.push("手动单价：只填缓存命中、填负数时保存失败并说明原因；人民币 2/8 生效后标题行「3,600 tokens · ¥0.011」");

	step("阶段 3：自动识别标价与失败轮次");
	const state = await evaluate(() => window.flower.state());
	await evaluate(({ service, revision }) => window.flower.addModels(service, ["deepseek-flash"], revision), {
		service: state.modelSettings.id,
		revision: state.modelRevision,
	});
	await evaluate(() =>
		window.flower.state().then((next) => window.flower.chooseModel("deepseek-flash", next.modelRevision)),
	);
	await openSettings("models");
	await editModel("deepseek-flash");
	const hint = await by("price-hint").innerText();
	assert.match(hint, /^自动识别：输入 \$0\.300、输出 \$1\.20、缓存命中 \$0\.0060（deepseek 公开标价，不含折扣）/);
	assert.equal(await by("price-input").getAttribute("placeholder"), "0.3");
	await page.screenshot({ path: join(evidence, "03-模型单价-自动识别.png") });
	await leaveSettings();
	await page.waitForFunction(() => document.querySelector("#model").textContent === "deepseek-flash");
	const third = "读取并核对行动项（自动识别）";
	await send(third);
	assert.equal(await settled(third), "succeeded");
	// (400 × 0.3 + 600 × 0.006 + 200 × 1.2) ÷ 100 万 × 3 次 ≈ $0.0011。
	await until(async () => (await usageOf(third)).text === "3,600 tokens · $0.0011", "标题行没有显示美元费用");
	// 用 401 造失败：400 会被「服务商不认自带搜索字段时去掉字段重试一次」吸收（回环模型也带自带搜索），这一轮就不失败了。
	fixture.faults.push(null, { status: 401, body: { error: { message: "invalid key" } } });
	const failed = "读取后失败";
	await send(failed);
	assert.equal(await settled(failed), "failed");
	const partial = await until(async () => {
		const value = await usageOf(failed);
		return value.text.startsWith("1,200 tokens") && value;
	}, "失败轮次没有显示已完成调用的用量");
	assert(partial.rows.some(([name, value]) => name === "调用" && value === "2 次模型"));
	results.push(
		`自动识别：编辑页提示「${hint}」，回答显示「3,600 tokens · $0.0011」；失败轮次显示「${partial.text}」，调用 2 次`,
	);

	step("阶段 4：统计页");
	await openSettings("usage");
	await by("usage-title").waitFor();
	const week = await statsText();
	// 4 轮对话共 11 次调用，其中 10 次带用量，共 1.2 万 tokens；加 1 次自动标题 60。
	assert.match(week, /tokens\s+1\.2 万/);
	assert.equal(await by("usage-totals").locator(".usage-total").nth(1).getAttribute("title"), "12,060 tokens");
	assert.match(week, /近 7 天花费\s+\$0\.0015\s*美元\s+¥0\.011\s*人民币/);
	assert.match(week, /模型调用\s+12 次/);
	// 美元与人民币并存，占比按 tokens 算。
	const shares = await by("usage-shares").locator("li").allInnerTexts();
	assert.equal(shares.length, 2);
	assert(shares.every((share) => /占 tokens \d+%/.test(share)));
	assert.match(await by("usage-since").innerText(), /^从 \d{4} 年 \d{1,2} 月 \d{1,2} 日起记录/);
	assert.equal(await by("usage-chart").locator(".usage-bar").count(), 7);
	await by("usage-view").click();
	const rows = await by("usage-models").locator("tr").allInnerTexts();
	assert.equal(rows.length, 2);
	assert(rows.some((row) => row.includes("local-test") && row.includes("¥")));
	assert(rows.some((row) => row.includes("deepseek-flash") && row.includes("$")));
	await by("usage-view").click();
	await page.screenshot({ path: join(evidence, "04-统计页-近7天-浅色.png") });
	await page.locator('#usage-range label:has(input[value="today"])').click();
	await until(async () => !(await by("usage-chart-group").isVisible()), "今天仍显示柱状图");
	await page.locator('#usage-range label:has(input[value="30d"])').click();
	await until(async () => (await by("usage-chart").locator(".usage-bar").count()) === 30, "近 30 天不是 30 根柱条");
	await page.locator('#usage-range label:has(input[value="all"])').click();
	await until(async () => (await by("usage-chart").locator(".usage-bar").count()) >= 1, "全部没有柱条");
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await page.screenshot({ path: join(evidence, "05-统计页-全部-深色.png") });
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "light" }));
	record.week = week;
	results.push(
		"统计页：近 7 天合计 12,060 tokens，美元、人民币分列，7 根柱条，按模型占比与明细表各 2 行；今天不画柱状图，近 30 天 30 根，全部有柱条",
	);

	step("阶段 5：删除会话后统计不变，重启后用量与统计保留");
	await page.locator('#usage-range label:has(input[value="7d"])').click();
	const before = await statsText();
	await leaveSettings();
	const current = (await evaluate(() => window.flower.state())).selected;
	await shutdown();
	await boot();
	// 重启后会话历史异步读取，等到标题行出现。
	await until(async () => (await usageOf(failed)).text.startsWith("1,200 tokens"), "重启后失败轮次的用量没有显示");
	await openSettings("usage");
	assert.equal(await statsText(), before);
	await leaveSettings();
	await evaluate((id) => window.flower.manageSidebar("session", id, "delete"), current);
	await until(async () => {
		const names = await readdir(join(profile, "local-workbench", "sessions", "usage")).catch(() => []);
		return !names.includes(`${current}.json`);
	}, "删除会话后每轮用量文件仍在");
	await openSettings("usage");
	assert.equal(await statsText(), before);
	await leaveSettings();
	results.push("重启后标题行用量与统计页不变；删除会话后每轮用量文件删除，统计页不变");

	step("阶段 6：升级前的回答只显示归档的 tokens");
	const legacy = "升级前的回答";
	await by("new-session").click();
	await send(legacy);
	// 删掉唯一的会话后首页没有工作区，发送时先在菜单里选「用量工作区」。
	await by("workspace-menu").waitFor();
	await by("workspace-menu")
		.locator(".workspace-menu-item")
		.filter({ has: page.locator(".workspace-menu-name", { hasText: "用量工作区" }) })
		.click();
	assert.equal(await settled(legacy), "succeeded");
	const session = (await evaluate(() => window.flower.state())).selected;
	await shutdown();
	// 删掉这个会话的每轮用量，模拟升级前没有记账的回答。
	await rm(join(profile, "local-workbench", "sessions", "usage", `${session}.json`), { force: true });
	await boot();
	if ((await evaluate(() => window.flower.state())).selected !== session)
		await evaluate((id) => window.flower.selectSession(id), session);
	const old = await until(async () => {
		const value = await usageOf(legacy);
		return value.text && value;
	}, "升级前的回答没有显示 tokens");
	assert.equal(old.text, "3,600 tokens");
	assert.deepEqual(old.rows, [
		["输入", "3,000（缓存命中 1,800）"],
		["输出", "600（推理 120）"],
	]);
	assert.equal(old.note, "升级前的回答只记录了 tokens。");
	await page.screenshot({ path: join(evidence, "06-升级前的回答.png") });
	results.push("升级前的回答：标题行「3,600 tokens」，浮层只有输入、输出两行并注明只记录了 tokens");

	step("阶段 7：窄窗口");
	const resize = async (width, height) => {
		await app.evaluate(
			({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),
			[width, height],
		);
		await page.waitForFunction((expected) => innerWidth === expected, width);
	};
	const normal = await evaluate(() => [innerWidth, innerHeight]);
	// 窄窗下侧栏收进抽屉，先在正常宽度打开统计页再收窄。
	await openSettings("usage");
	await statsText();
	await resize(660, 710);
	await noOverflow("#usage-settings", "窄窗统计页");
	await page.screenshot({ path: join(evidence, "07-窄窗统计页.png") });
	await resize(...normal);
	await leaveSettings();
	await resize(660, 710);
	const heads = await evaluate(() =>
		[...document.querySelectorAll(".assistant-head")].map((head) => head.scrollWidth - head.clientWidth),
	);
	assert(
		heads.every((excess) => excess <= 0),
		`窄窗标题行横向溢出 ${heads}`,
	);
	await task(legacy).locator(".turn-usage-total").hover();
	await page.screenshot({ path: join(evidence, "08-窄窗标题行.png") });
	results.push("660 像素窄窗：标题行与统计页没有横向溢出");

	await shutdown();
	await writeFile(join(evidence, "用量验收.json"), `${JSON.stringify({ results, record }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "用量验收.json"),
		`${JSON.stringify({ results, record, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await shutdown();
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
