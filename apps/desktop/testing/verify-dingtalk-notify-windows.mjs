import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 钉钉推送的 Windows 实机验收：用真实的钉钉测试群机器人（加签）添加渠道、发送测试、改错密钥、计划执行后推送。
// 机器人凭据只从仓库外的 JSON 文件读取（{ url, secret }），日志、截图、结论与证据目录中都不得出现地址与密钥。
// 整次验收真实请求 3 次（其中改错密钥的一次被钉钉拒收），群里收到 2 条：测试消息与计划结果。
const [productArg, evidenceArg, toolingArg, robotArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && robotArg,
	"用法：verify-dingtalk-notify-windows.mjs <正式 EXE> <新证据目录> <Playwright> <机器人凭据 JSON>",
);
const robot = JSON.parse(await readFile(resolve(robotArg), "utf8"));
const token = URL.parse(robot.url)?.searchParams.get("access_token");
assert(
	token && robot.secret?.startsWith("SEC"),
	"凭据文件需要 { url: 含 access_token 的钉钉地址, secret: SEC 开头的加签密钥 }",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "钉钉验收资料");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
const reply = "钉钉推送验收：巡检完成，全部通过。\n\n- 测试 12 项\n- 失败 0 项";
const channel = "钉钉验收群";
const plan = "钉钉验收计划";

// 证据目录必须是新的：前缀与早先的运行重复时报 EEXIST，不覆盖已有证据。
await mkdir(evidence);
await mkdir(workspace);
await writeFile(join(workspace, "说明.md"), "钉钉推送验收资料\n");
const fixture = await startMockModel({ attachmentReply: () => ({ text: reply }) });

const results = [];
let app;
let page;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，结束应用进程");
	app?.process().kill();
	process.exit(2);
}, 600_000);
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
const host = (fn, arg) => limit(app.evaluate(fn, arg), "主进程调用");
const state = () => evaluate(() => window.flower.state());
const ledger = () => evaluate(() => window.flower.automationState());
/** 截图前确认地址与密钥输入框都是密码态，避免把凭据拍进证据。 */
async function shot(name) {
	if (await by("notify-form").isVisible())
		for (const id of ["notify-url", "notify-secret"]) assert.equal(await by(id).getAttribute("type"), "password");
	await page.screenshot({ path: join(evidence, `${name}.png`) });
}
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
const finished = (id) =>
	until(
		async () =>
			(await ledger()).runs.find((run) => run.id === id && !["queued", "starting", "running"].includes(run.status)),
		`运行 ${id} 没有结束`,
		600,
	);
/** 逐个读取证据目录（含本机资料目录）的文件，确认没有凭据原文。@returns {Promise<number>} 检查的文件数 */
async function assertNoCredentials() {
	const needles = [token, robot.secret].map((text) => Buffer.from(text));
	let count = 0;
	for (const entry of await readdir(evidence, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		const data = await readFile(path).catch(() => undefined);
		if (!data) continue;
		count++;
		for (const needle of needles) assert.equal(data.includes(needle), false, `证据文件含凭据原文：${path}`);
	}
	return count;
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
	await host(({ BrowserWindow, dialog }, root) => {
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

	step("阶段 1：添加钉钉渠道并发送测试");
	await settings("notify");
	await by("notify-add").click();
	await by("notify-name").fill(channel);
	await by("notify-url").fill(robot.url);
	assert(await page.locator('input[name="notify-type"][value="dingtalk"]').isChecked(), "粘贴钉钉地址没有自动选中钉钉");
	assert(await by("notify-secret-field").isVisible());
	assert.equal(await by("notify-secret-label").innerText(), "加签密钥（可选）");
	assert.equal(await by("notify-dingtalk-hint").innerText(), "用「自定义关键词」时把关键词设为 Flower。");
	await by("notify-secret").fill(robot.secret);
	await shot("01-添加钉钉渠道");
	await by("notify-test").click();
	await by("notify-form-status").filter({ hasText: "已发送测试消息，请到群里查看。" }).waitFor();
	await by("notify-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("notify-status")
		.filter({ hasText: `已保存「${channel}」。` })
		.waitFor();
	const row = by("notify-list").locator(".notify-row").filter({ hasText: channel });
	const hint = `oapi.dingtalk.com · ••••${token.slice(-4)}`;
	assert.equal(await row.locator(".notify-hint").innerText(), hint);
	assert.equal(await row.locator(".management-badge").innerText(), "钉钉");
	const disk = await readFile(join(store, "notify-channels.json"), "utf8");
	assert.equal(disk.includes(token) || disk.includes(robot.secret), false, "notify-channels.json 含明文地址或密钥");
	await shot("02-渠道列表");
	results.push(
		`粘贴钉钉地址自动选中钉钉，显示「加签密钥（可选）」与关键词提示；填密钥后发送测试成功（真实群第 1 条）；列表打码为「${hint}」、徽标「钉钉」；notify-channels.json 无明文`,
	);

	step("阶段 2：改错加签密钥");
	await row.getByRole("button", { name: `更多渠道操作 ${channel}` }).click();
	await by("notify-row-menu").getByRole("menuitem", { name: "编辑" }).click();
	assert.equal(await by("notify-url").inputValue(), "");
	assert(await page.locator('input[name="notify-type"][value="dingtalk"]').isChecked());
	assert.equal(await by("notify-secret-label").innerText(), "加签密钥（可选）");
	await by("notify-secret").fill(`SEC${"0".repeat(64)}`);
	await by("notify-test").click();
	await by("notify-form-status")
		.filter({ hasText: "加签校验失败，请检查加签密钥；密钥无误时检查本机时间是否准确。" })
		.waitFor();
	await shot("03-密钥错误");
	await by("notify-cancel").click();
	results.push("编辑时地址留空保留；填错误的加签密钥再发送测试，钉钉拒收（310000），提示「加签校验失败…」；取消不保存");

	step("阶段 3：计划执行后推送到钉钉");
	const channels = await evaluate(() => window.flower.notifyChannels());
	const id = channels.find(({ name }) => name === channel).id;
	await automationPage();
	await by("automation-new").click();
	await by("automation-name").fill(plan);
	await by("automation-prompt").fill("巡检工作区。");
	await pick("automation-notify", channel);
	await by("automation-form").getByRole("button", { name: "保存计划" }).click();
	const planRow = page.locator("[data-plan]").filter({ hasText: plan });
	await planRow.waitFor();
	assert.match(await planRow.locator(".automation-copy p").textContent(), new RegExp(`推送到 ${channel}$`));
	const saved = (await ledger()).plans.find(({ title }) => title === plan);
	assert.deepEqual(saved.notify, { channel: id, when: "always" });
	await planRow.getByRole("button", { name: `立即执行 ${plan}`, exact: true }).click();
	const run = await until(async () => (await ledger()).runs.find(({ plan: owner }) => owner === saved.id)?.id);
	await until(async () => (await finished(run)).push, "运行结束后没有推送");
	const done = await finished(run);
	assert.equal(done.status, "succeeded");
	assert.deepEqual({ ok: done.push.ok, message: done.push.message }, { ok: true, message: undefined });
	await automationPage();
	await page.locator(`[data-run="${run}"]`).waitFor();
	await shot("04-执行记录");
	results.push(
		`计划「${plan}」选钉钉渠道，立即执行成功后推送成功（真实群第 2 条「${plan} · 已完成」），执行记录 push.ok 为真`,
	);

	await writeFile(join(evidence, "钉钉推送验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	app = undefined;
	const checked = await assertNoCredentials();
	results.push(`证据目录（含本机资料目录）${checked} 个文件中没有 access_token 与加签密钥原文`);
	await writeFile(join(evidence, "钉钉推送验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	for (const line of results) console.log(`✓ ${line}`);
} catch (error) {
	console.error(`失败：${error.stack ?? error}`);
	process.exitCode = 1;
	if (page && app) await shot("失败现场").catch(() => {});
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
