import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 自动化增强的 Windows 实机验收：模板库、间隔与 Cron、推送渠道、成功后自动归档与推送。
// 企业微信与飞书由脚本在本机起的 HTTP 服务模拟，飞书签名按算法独立校验。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-automation-plus-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "自动化资料");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
const reply = "巡检完成：全部通过。\n\n- 测试 12 项\n- 失败 0 项";
const feishuSecret = "qa-secret";

await mkdir(evidence);
await mkdir(workspace);
await writeFile(join(workspace, "说明.md"), "自动化验收资料\n");

// 本机群机器人：记录请求；飞书带签名时按「时间戳\n密钥」重新计算并比对。
const hooks = [];
const server = createServer((request, response) => {
	let text = "";
	request.on("data", (chunk) => {
		text += chunk;
	});
	request.on("end", () => {
		const body = JSON.parse(text);
		hooks.push({ path: request.url, body });
		let answer = { errcode: 0, errmsg: "ok" };
		if (request.url.startsWith("/feishu")) {
			const expected = createHmac("sha256", `${body.timestamp}\n${feishuSecret}`).digest("base64");
			answer = body.sign === expected ? { code: 0, msg: "success" } : { code: 19021, msg: "sign match fail" };
		}
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify(answer));
	});
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;
const fixture = await startMockModel({ attachmentReply: () => ({ text: reply }) });

const results = [];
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
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const state = () => evaluate(() => window.flower.state());
const ledger = () => evaluate(() => window.flower.automationState());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
/** 通过主题下拉选择一项，与用户操作相同。 */
async function pick(id, label) {
	await by(`${id}-choice`).click();
	await by(`${id}-choice-options`).getByRole("option", { name: label, exact: true }).click();
}
async function settings(tab) {
	if (await by("theme-open").isVisible()) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${tab}"]`).click();
	await until(() => evaluate((name) => document.getElementById("workbench").dataset.management === name, tab));
}
async function automationPage() {
	if (await by("settings-close-dialog").isVisible()) await by("settings-close-dialog").click();
	await by("sidebar-automation").click();
	await by("automation-new").waitFor();
}
/**
 * 等表单底部预览出现期望的文字（预览由 Main 计算，输入停顿后异步写入）。
 * 传入改动时先清空旧预览再执行改动，避免匹配到改动前的文字。
 * @param {RegExp} pattern 期望的文字
 * @param {() => Promise<unknown>} [change] 触发预览的改动
 * @returns {Promise<string>} 预览文字
 */
async function preview(pattern, change) {
	if (change) {
		await evaluate(() => {
			document.getElementById("automation-next").textContent = "";
		});
		await change();
	}
	await until(async () => pattern.test(await by("automation-next").innerText()), `预览没有出现 ${pattern}`);
	return by("automation-next").innerText();
}
const finished = (id) =>
	until(
		async () =>
			(await ledger()).runs.find((run) => run.id === id && !["queued", "starting", "running"].includes(run.status)),
		`运行 ${id} 没有结束`,
		600,
	);
async function noOverflow(label) {
	const [scroll, client] = await evaluate(() => {
		const node = document.getElementById("management-page");
		return [node.scrollWidth, node.clientWidth];
	});
	assert(scroll <= client, `${label} 横向溢出 ${scroll} > ${client}`);
}

try {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(({ BrowserWindow, dialog }, root) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
		dialog.showMessageBox = async () => ({ response: 1 });
	}, workspace);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	await chooseFolder(page);
	await until(async () => (await state()).draft, "选择工作区");

	step("阶段 1：模板库");
	await automationPage();
	const plansArea = by("automation-plans");
	await plansArea.getByText("从模板开始", { exact: true }).waitFor();
	assert.deepEqual(await plansArea.locator(".automation-template-group").allInnerTexts(), ["日常工作", "开发"]);
	assert.equal(await plansArea.locator(".directory-row").count(), 8);
	await shot("01-没有计划时的模板库");
	await by("automation-templates").click();
	assert.equal(await by("automation-heading").innerText(), "模板库");
	assert.equal(await by("automation-library").locator(".directory-row").count(), 8);
	await by("automation-library").getByRole("button", { name: "测试巡检" }).click();
	assert.equal(await by("automation-name").inputValue(), "测试巡检");
	assert.equal(await by("automation-frequency").inputValue(), "interval");
	assert.equal(await by("automation-every").inputValue(), "120");
	assert.equal(await by("automation-permission").inputValue(), "auto");
	await preview(/^接下来：/);
	await by("automation-cancel-edit").click();
	assert.equal((await ledger()).plans.length, 0);
	results.push(
		"没有计划时列表区显示 2 组 8 个模板；「从模板新建」进入模板库，选「测试巡检」预填间隔 2 小时、自动编辑，取消后没有新计划",
	);

	step("阶段 2：间隔与 Cron");
	await by("automation-new").click();
	await by("automation-name").fill("工作日半点巡检");
	await by("automation-prompt").fill("检查工作区资料是否齐全。");
	await by("automation-frequency-choice").getByText("间隔", { exact: true }).click();
	assert(await by("automation-every-row").isVisible());
	assert(await by("automation-time-row").isHidden());
	const every = await preview(/^接下来：.*、.*、/, () => pick("automation-every", "45 分钟"));
	// 三个时刻相邻两个相差 45 分钟（跨零点时按一天取模）。
	const clocks = [...every.matchAll(/(\d{2}):(\d{2})/g)].map(([, hour, minute]) => Number(hour) * 60 + Number(minute));
	assert.equal(clocks.length, 3, every);
	for (let index = 1; index < 3; index++) assert.equal((clocks[index] - clocks[index - 1] + 1440) % 1440, 45, every);
	assert.equal(clocks[0] % 45, 0, "间隔从本机零点起对齐");
	await by("automation-frequency-choice").getByText("Cron", { exact: true }).click();
	assert(await by("automation-cron-row").isVisible());
	for (const [expression, message] of [
		["*/2 * * * *", "两次执行至少间隔 5 分钟。"],
		["0 0 31 2 *", "这个 Cron 在 5 年内不会执行。"],
		["1 2 3", "Cron 需要 5 段：分 时 日 月 星期。"],
		["0 24 * * *", "Cron 的「小时」段无效：24。"],
	]) {
		await preview(new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), () =>
			by("automation-cron").fill(expression),
		);
		assert.equal(await by("automation-next").getAttribute("data-tone"), "error");
	}
	await shot("02-Cron错误说明");
	await by("automation-form").getByRole("button", { name: "保存计划" }).click();
	await by("automation-edit-status").filter({ hasText: "Cron 的「小时」段无效" }).waitFor();
	const cron = await preview(/^接下来：/, () => by("automation-cron").fill("*/30 9-18 * * 1-5"));
	await shot("03-Cron预览");
	await by("automation-form").getByRole("button", { name: "保存计划" }).click();
	const cronRow = page.locator("[data-plan]").filter({ hasText: "工作日半点巡检" });
	await cronRow.waitFor();
	assert.match(await cronRow.locator(".automation-copy p").textContent(), /Cron \*\/30 9-18 \* \* 1-5 · 下次 /);
	const saved = (await ledger()).plans.find(({ title }) => title === "工作日半点巡检");
	assert.equal(saved.cron, "*/30 9-18 * * 1-5");
	results.push(
		`间隔 45 分钟预览「${every}」；Cron 写错时预览与保存都写明原因；*/30 9-18 * * 1-5 预览「${cron}」，计划行写「Cron …」`,
	);

	step("阶段 3：推送渠道");
	await settings("notify");
	await by("notify-list").getByText("还没有推送渠道", { exact: true }).waitFor();
	await by("notify-add").click();
	assert.equal(await by("notify-crumbs").innerText(), "推送渠道\n›\n添加渠道");
	// 粘贴官方地址时自动选中类型。
	await by("notify-url").fill("https://open.feishu.cn/open-apis/bot/v2/hook/example");
	assert(await page.locator('input[name="notify-type"][value="feishu"]').isChecked());
	assert(await by("notify-secret-field").isVisible());
	await by("notify-url").fill("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=example");
	assert(await page.locator('input[name="notify-type"][value="wecom"]').isChecked());
	assert(await by("notify-secret-field").isHidden());
	await by("notify-name").fill("运维群");
	await by("notify-url").fill(`${base}/wecom/send?key=qa-key-1234`);
	await by("notify-test").click();
	await by("notify-form-status").filter({ hasText: "已发送测试消息" }).waitFor();
	assert.match(hooks.at(-1).body.markdown.content, /Flower 推送测试/);
	await shot("04-添加企业微信渠道");
	await by("notify-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("notify-status").filter({ hasText: "已保存「运维群」。" }).waitFor();
	await by("notify-add").click();
	await by("notify-name").fill("日报群");
	await page.locator("#notify-type label", { hasText: "飞书" }).click();
	await by("notify-url").fill(`${base}/feishu/hook/qa-token-5678`);
	await by("notify-secret").fill(feishuSecret);
	await by("notify-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("notify-status").filter({ hasText: "已保存「日报群」。" }).waitFor();
	const rows = by("notify-list").locator(".notify-row");
	assert.deepEqual(await rows.locator(".notify-hint").allInnerTexts(), ["127.0.0.1 · ••••1234", "127.0.0.1 · ••••5678"]);
	await rows.nth(1).getByRole("button", { name: "发送测试 日报群" }).click();
	await by("notify-status").filter({ hasText: "已发送测试消息" }).waitFor();
	assert.equal(hooks.at(-1).body.card.header.template, "grey");
	await shot("05-推送渠道列表-浅色");
	// 编辑时留空保留地址；改错签名密钥后发送测试被拒。
	await rows.nth(1).getByRole("button", { name: "更多渠道操作 日报群" }).click();
	await by("notify-row-menu").getByRole("menuitem", { name: "编辑" }).click();
	assert.equal(await by("notify-url").inputValue(), "");
	assert.match(await by("notify-url").getAttribute("placeholder"), /^留空保留 127\.0\.0\.1 · ••••5678$/);
	assert(await by("notify-keep").isVisible());
	await by("notify-secret").fill("wrong-secret");
	await by("notify-test").click();
	await by("notify-form-status").filter({ hasText: "签名校验失败，请检查签名密钥。" }).waitFor();
	await shot("06-签名错误");
	await by("notify-cancel").click();
	const disk = await readFile(join(store, "notify-channels.json"), "utf8");
	for (const secret of ["qa-key-1234", "qa-token-5678", feishuSecret])
		assert.equal(disk.includes(secret), false, secret);
	results.push(
		"推送渠道：粘贴官方地址自动选类型；企业微信、飞书（带签名）发送测试成功；列表只显示打码地址；编辑时留空保留，改错密钥提示「签名校验失败」；notify-channels.json 不含明文地址与密钥",
	);

	step("阶段 4：推送与自动归档");
	const channels = await evaluate(() => window.flower.notifyChannels());
	const wecom = channels.find(({ name }) => name === "运维群").id;
	const feishu = channels.find(({ name }) => name === "日报群").id;
	await automationPage();
	await by("automation-new").click();
	await by("automation-name").fill("每日巡检");
	await by("automation-prompt").fill("巡检工作区。");
	await until(async () => (await by("automation-notify").locator("option").count()) === 3, "推送渠道下拉没有渠道");
	assert(await by("automation-notify-when").isHidden());
	await pick("automation-notify", "运维群");
	assert(await by("automation-notify-when").isVisible());
	await shot("07-计划推送行");
	await by("automation-form").getByRole("button", { name: "保存计划" }).click();
	const dailyRow = page.locator("[data-plan]").filter({ hasText: "每日巡检" });
	await dailyRow.waitFor();
	assert.match(await dailyRow.locator(".automation-copy p").textContent(), /推送到 运维群$/);
	const daily = (await ledger()).plans.find(({ title }) => title === "每日巡检");
	assert.deepEqual(daily.notify, { channel: wecom, when: "always" });
	const sent = hooks.length;
	const home = (await state()).selected;
	await dailyRow.getByRole("button", { name: "立即执行 每日巡检", exact: true }).click();
	const firstRun = await until(async () => (await ledger()).runs.find(({ plan }) => plan === daily.id)?.id);
	await until(async () => (await finished(firstRun)).push, "成功的运行没有推送");
	assert.equal((await finished(firstRun)).push.ok, true);
	const archived = await until(
		async () => (await state()).sessions.find(({ id }) => id === firstRun)?.archived,
		"成功的运行没有归档",
	);
	assert(archived);
	assert.equal((await state()).selected, home);
	// 侧栏会话行按标题显示，自动化会话的标题是计划名。
	assert.equal(await page.locator(".session-row", { hasText: "每日巡检" }).count(), 0);
	await by("archived-entry-text").filter({ hasText: "已归档（1）" }).waitFor();
	assert.equal(hooks.length, sent + 1);
	const content = hooks.at(-1).body.markdown.content;
	assert.match(content, /^\*\*每日巡检\*\* · <font color="info">已完成<\/font>/);
	assert.match(content, /> 工作区：自动化资料/);
	assert(content.endsWith(reply), "推送内容含回复全文");
	await automationPage();
	const runRow = page.locator(`[data-run="${firstRun}"]`);
	await runRow.hover();
	await runRow.getByRole("button", { name: "打开会话" }).click();
	await until(async () => (await state()).selected === firstRun, "打开会话没有选中");
	await page.locator("#timeline").getByText("巡检完成：全部通过。").waitFor();
	await shot("08-打开自动归档的会话");
	// 「仅失败时」：失败的运行留在侧栏，飞书收到红色卡片。
	const failing = await evaluate(
		([workspaceId, channel]) =>
			window.flower.saveAutomation(undefined, {
				title: "失败时推送",
				workspaceId,
				prompt: "巡检工作区。",
				frequency: "interval",
				every: 720,
				writeMode: "read",
				notify: { channel, when: "failure" },
			}),
		[daily.workspaceId, feishu],
	);
	fixture.faults.push({ status: 401, body: { error: { message: "invalid key" } } });
	const brokenRun = await evaluate((id) => window.flower.runAutomation(id), failing);
	await until(async () => (await finished(brokenRun)).push, "失败的运行没有推送");
	assert.equal((await finished(brokenRun)).status, "failed");
	assert.notEqual((await state()).sessions.find(({ id }) => id === brokenRun)?.archived, true);
	const card = hooks.at(-1).body;
	assert.equal(card.card.header.template, "red");
	assert.equal(card.card.header.title.content, "失败时推送 · 失败");
	results.push(
		"「每次结束」的计划成功后会话自动归档（侧栏不出现、已归档计数为 1），企业微信收到含回复全文的 markdown，「打开会话」能打开；「仅失败时」的计划失败后留在侧栏，飞书收到红色卡片且签名通过",
	);

	step("阶段 5：复制计划");
	await automationPage();
	await dailyRow.getByRole("button", { name: "更多计划操作" }).click();
	await by("automation-plan-menu").getByRole("menuitem", { name: "复制" }).click();
	assert.equal(await by("automation-heading").innerText(), "新建计划");
	assert.equal(await by("automation-name").inputValue(), "每日巡检（副本）");
	assert.equal(await by("automation-notify").inputValue(), wecom);
	const before = (await ledger()).plans.length;
	await by("automation-form").getByRole("button", { name: "保存计划" }).click();
	await page.locator("[data-plan]").filter({ hasText: "每日巡检（副本）" }).waitFor();
	const copies = (await ledger()).plans;
	assert.equal(copies.length, before + 1);
	assert.equal(copies.find(({ title }) => title === "每日巡检（副本）").enabled, true);
	results.push("「⋯ › 复制」打开新建表单，名称为「每日巡检（副本）」，推送设置相同，保存后多出一个启用的计划");

	step("阶段 6：删除在用的渠道");
	await settings("notify");
	await by("notify-list").getByRole("button", { name: "更多渠道操作 运维群" }).click();
	await by("notify-row-menu").getByRole("menuitem", { name: "删除" }).click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").innerText(), "删除「运维群」？");
	assert.equal(await by("confirm-detail").innerText(), "2 个计划在用，删除后这些计划的推送会失败。");
	await shot("09-删除在用渠道");
	await by("confirm-apply").click();
	await by("notify-status").filter({ hasText: "已删除「运维群」。" }).waitFor();
	const orphanRun = await evaluate((id) => window.flower.runAutomation(id), daily.id);
	await until(async () => (await finished(orphanRun)).push, "渠道删除后没有记下推送结果");
	assert.deepEqual(
		[(await finished(orphanRun)).push.ok, (await finished(orphanRun)).push.message],
		[false, "推送渠道已删除。"],
	);
	await automationPage();
	await page
		.locator(`[data-run="${orphanRun}"] .automation-push-failed`)
		.filter({ hasText: "推送失败：推送渠道已删除。" })
		.waitFor();
	await shot("10-推送失败");
	results.push("删除在用的渠道时确认框写「2 个计划在用」；之后的运行在「最近执行」显示「推送失败：推送渠道已删除。」");

	step("阶段 7：深色与窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await by("automation-templates").click();
	await noOverflow("窄窗模板库");
	await shot("11-模板库-深色窄窗");
	await by("automation-library").getByRole("button", { name: "昨日提交日报" }).click();
	assert.equal(await by("automation-cron").inputValue(), "0 9 * * 1-5");
	await preview(/^接下来：/);
	await pick("automation-notify", "日报群");
	await page.locator("#automation-notify-when label", { hasText: "仅失败时" }).click();
	await noOverflow("窄窗 Cron 表单");
	await shot("12-Cron表单-深色窄窗");
	await by("automation-cancel-edit").click();
	await by("confirm-dialog")
		.waitFor({ state: "hidden" })
		.catch(() => {});
	await settings("notify");
	await noOverflow("窄窗推送渠道");
	await shot("13-推送渠道-深色窄窗");
	await by("notify-add").click();
	await page.locator("#notify-type label", { hasText: "飞书" }).click();
	await noOverflow("窄窗渠道表单");
	await shot("14-渠道表单-深色窄窗");
	await by("notify-cancel").click();
	results.push("深色主题、660 像素窄窗下模板库、Cron 表单、推送渠道页与表单没有横向溢出");

	await writeFile(join(evidence, "自动化增强验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "自动化增强验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
	server.closeAllConnections();
	server.close();
	globalThis.clearTimeout(watchdog);
}
