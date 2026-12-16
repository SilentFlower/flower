import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 计划模式的 Windows 实机验收：输入框开关与「/plan」、完全访问下的只读计划、计划审阅卡（执行档位、只读提示、
// 修改意见与被取代）、重启后批准并执行、排队批准与执行中的审批、深色窄窗，以及开关关闭时授权不变。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plan-mode-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "工作区");
const note = join(workspace, "说明.md");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");

await mkdir(workspace, { recursive: true });
await writeFile(note, "原文\n");

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 每次模型调用的系统提示与最近的用户消息，与 fixture.observations.tools 一一对应。
const calls = [];
let gate;
const plan = (title, body) => ({ toolCall: { name: "submit_plan", args: { title, plan: body } } });
const edit = (from, to) => ({
	toolCall: { name: "edit_file", args: { path: "说明.md", edits: [{ oldText: from, newText: to }] } },
});
async function reply(messages) {
	const user = text(messages.findLast(({ role }) => role === "user"));
	calls.push({ system: text(messages.find(({ role }) => role === "system" || role === "developer")), user });
	// 执行第二份计划：自动编辑下先跑一条要批准的命令（审核缺省不放行），批准后再按计划改文件。
	if (user.includes("【已批准的计划】") && user.includes("第二份计划")) {
		const done = messages
			.slice(messages.findLastIndex(({ role }) => role === "user") + 1)
			.filter(({ role }) => role === "tool").length;
		if (done === 0) return { toolCall: { name: "run_command", args: { command: "node --version" } } };
		if (done === 1) return edit("已按计划修改", "再次修改");
		return { text: "好了。" };
	}
	if (messages.at(-1).role === "tool") return { text: "好了。" };
	if (user.includes("【已批准的计划】")) {
		if (user.includes("第三份计划")) return edit("再次修改", "第三次修改");
		return edit("原文", "已按计划修改");
	}
	if (user.includes("强行改")) return edit("原文", "不该出现");
	if (user.includes("出计划三")) return plan("第三份计划", "1. 第三次修改说明.md");
	if (user.includes("出计划二")) return plan("第二份计划", "1. 再改一次说明.md");
	if (user.includes("出计划"))
		return plan("整理说明", "## 目标\n\n整理 `说明.md`。\n\n## 步骤\n\n1. 读取说明.md\n2. 修改第一行\n\n## 风险\n\n- 无");
	if (user.includes("修订")) return plan("整理说明（修订）", "## 步骤\n\n1. 读取说明.md\n2. 修改第一行\n3. 核对结果");
	if (user.includes("慢一点")) await gate.promise;
	return { text: "收到。" };
}
const fixture = await startMockModel({ attachmentReply: reply });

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
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), 30_000)),
	]);
const by = (id) => page.locator(`#${id}`);
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const state = () => evaluate(() => window.flower.state());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const cards = () => page.locator("#timeline .plan-card");
// 按标题精确匹配：「整理说明」不能命中「整理说明（修订）」。
const card = (title) =>
	cards()
		.filter({ has: page.locator(".plan-card-title").getByText(title, { exact: true }) })
		.last();
const idle = () =>
	until(
		async () => (await state()).sessions.every(({ busy, indicator }) => !busy && indicator !== "running"),
		"等待任务结束",
	);
const tasks = () => page.locator("#timeline .task");
/** 等会话区最后一轮进入终态，且会话不再忙。 */
async function settled() {
	await until(
		async () => ["succeeded", "failed", "cancelled"].includes(await tasks().last().getAttribute("data-status")),
		"等待本轮结束",
	);
	await idle();
}
/** 发出一条消息：等新的一轮出现在会话区并结束。 */
async function send(input) {
	const before = await tasks().count();
	await by("prompt").fill(input);
	await clickSend(page);
	await until(async () => (await tasks().count()) > before, "消息出现在会话区");
	await settled();
}
async function noOverflow(label) {
	const [scroll, client] = await evaluate(() => {
		const element = document.getElementById("thread-scroll");
		return [element.scrollWidth, element.clientWidth];
	});
	assert(scroll <= client, `${label} 横向溢出 ${scroll} > ${client}`);
}

async function boot() {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(({ BrowserWindow, dialog }, folder) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		// 关窗确认的第 0 个按钮是「仍然关闭」。
		dialog.showMessageBox = async () => ({ response: 0 });
	}, workspace);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}

try {
	step("准备：启动候选包，配置回环模型，进入工作区草稿");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	const session = await evaluate(() => window.flower.chooseWorkspace());
	await until(async () => (await state()).selected === session, "选中工作区草稿");

	step("一、开关：工具栏按钮与「/plan」切换同一开关，草稿可先打开");
	const toggle = by("plan-mode");
	await page.locator("#plan-mode:not(:disabled)").waitFor();
	assert.equal(await toggle.getAttribute("aria-pressed"), "false");
	await toggle.click();
	await until(async () => (await toggle.getAttribute("aria-pressed")) === "true", "打开计划开关");
	assert.equal((await state()).planMode, true);
	await by("prompt").fill("/pla");
	await by("mention-list").locator(".mention-option").filter({ hasText: "/plan" }).waitFor();
	await by("prompt").press("Enter");
	await until(async () => (await toggle.getAttribute("aria-pressed")) === "false", "「/plan」关闭开关");
	assert.equal(await by("prompt").inputValue(), "");
	await toggle.click();
	await until(async () => (await state()).planMode === true, "再次打开");
	results.push("工具栏「计划」按钮与「/plan」切换同一开关（aria-pressed 与 state.planMode 一致），草稿中可先打开");

	step("二、完全访问档下的计划消息只读：文件不变、不弹审批，提问气泡标「计划」");
	await evaluate((id) => window.flower.setWriteMode(id, "full"), session);
	await send("强行改说明");
	assert.equal(await readFile(note, "utf8"), "原文\n");
	assert(await by("write-approval").isHidden());
	const planTools = fixture.observations.tools.at(-1);
	for (const name of ["edit_file", "write_file", "run_command", "command_job", "write_report"])
		assert(!planTools.includes(name), `计划消息不应有 ${name}`);
	assert(planTools.includes("submit_plan"));
	assert(calls.at(-1).system.includes("当前是计划模式"));
	await page.locator("#timeline .user-message-mode", { hasText: "计划" }).first().waitFor();
	assert.equal(await toggle.getAttribute("aria-pressed"), "true", "发出第一条后开关随会话保留");
	results.push("完全访问档下计划消息拿不到写入与命令工具，文件不变、不弹审批；提问气泡标「计划」；发出第一条后开关保留");

	step("三、只是提问时没有计划卡；提交计划后出现审阅卡");
	await send("只是问问");
	assert.equal(await cards().count(), 0);
	await send("出计划");
	const first = card("整理说明");
	await first.waitFor();
	assert.equal(await first.getAttribute("data-state"), "pending");
	assert.equal(await first.evaluate((node) => node.open), true);
	await first.locator(".plan-card-body h2", { hasText: "步骤" }).waitFor();
	await first.locator(".plan-card-body code", { hasText: "说明.md" }).waitFor();
	assert.equal((await first.locator(".plan-card-mode span").innerText()).trim(), "将按完全访问执行");
	assert(await first.locator(".plan-card-warning").isHidden());
	for (const name of ["批准并执行", "提修改意见", "复制"])
		await first.getByRole("button", { name, exact: true }).waitFor();
	await shot("01-计划卡");
	results.push(
		"只是提问时没有卡片；提交计划后出现展开的审阅卡，正文按 Markdown 渲染，写明「将按完全访问执行」，有三个按钮",
	);

	step("四、只读档提示与卡上「更改」权限");
	await evaluate((id) => window.flower.setWriteMode(id, "read"), session);
	await first.locator(".plan-card-warning", { hasText: "只读档下执行时不能修改文件" }).waitFor();
	assert.equal((await first.locator(".plan-card-mode span").innerText()).trim(), "将按只读执行");
	await shot("02-只读提示");
	await first.getByRole("button", { name: "更改", exact: true }).click();
	await by("write-mode-picker").waitFor();
	await page.locator('#write-mode-picker [data-write-mode="auto"]').click();
	await until(
		async () => (await first.locator(".plan-card-mode span").innerText()).trim() === "将按自动编辑执行",
		"卡上档位随之更新",
	);
	assert(await first.locator(".plan-card-warning").isHidden());
	results.push("只读档下卡上提示「只读档下执行时不能修改文件」；卡上「更改」打开权限菜单，改为自动编辑后说明随之更新");

	step("五、复制与提修改意见：新卡出现，旧卡收起并标「已被新计划取代」");
	await first.getByRole("button", { name: "复制", exact: true }).click();
	await page.locator("#toasts", { hasText: "已复制计划" }).waitFor();
	const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
	assert(copied.startsWith("# 整理说明\n\n## 目标"), copied);
	await first.getByRole("button", { name: "提修改意见", exact: true }).click();
	await first.locator(".plan-card-revise textarea").fill("修订：最后补一步核对");
	await first.locator(".plan-card-revise").getByRole("button", { name: "发送", exact: true }).click();
	await until(async () => (await cards().count()) === 2, "修订版的新卡");
	const revised = card("整理说明（修订）");
	await revised.waitFor();
	await until(async () => (await first.getAttribute("data-state")) === "superseded", "旧卡被取代");
	assert.equal((await first.locator(".plan-card-state").innerText()).trim(), "已被新计划取代");
	assert.equal(await first.evaluate((node) => node.open), false);
	await first.locator(".plan-card-summary").click();
	assert(await first.getByRole("button", { name: "批准并执行" }).isHidden());
	await shot("03-修改后");
	results.push(
		"「复制」写入「# 标题」加正文；卡内提修改意见后出现修订版的新卡，旧卡收起并标「已被新计划取代」，没有批准按钮",
	);

	step("六、重启后批准：开关与卡片保留；批准后开关关闭、按自动编辑执行，卡片标「已批准」");
	await limit(app.close(), "关闭应用");
	await boot();
	await until(async () => (await state()).selected === session, "重启后回到会话");
	// 定位器绑定在页面上，重启后按新页面重新取。
	const approvedCard = card("整理说明（修订）");
	await approvedCard.waitFor();
	assert.equal(await by("plan-mode").getAttribute("aria-pressed"), "true");
	assert.equal(await approvedCard.getAttribute("data-state"), "pending");
	await approvedCard.getByRole("button", { name: "批准并执行", exact: true }).click();
	await page.locator("#timeline .user-message-text", { hasText: "已批准计划，开始执行" }).waitFor();
	await settled();
	assert.equal(await readFile(note, "utf8"), "已按计划修改\n");
	assert.equal(await by("plan-mode").getAttribute("aria-pressed"), "false");
	await until(async () => (await approvedCard.getAttribute("data-state")) === "approved", "卡片已批准");
	assert.equal((await approvedCard.locator(".plan-card-state").innerText()).trim(), "已批准");
	const executed = calls.findLast(({ user }) => user.includes("【已批准的计划】"));
	assert.match(executed.user, /# 整理说明（修订）/);
	assert(!executed.system.includes("当前是计划模式"));
	await shot("04-已批准");
	results.push(
		"重启后开关与待批准的卡片都在；点「批准并执行」后对话出现「已批准计划，开始执行」，开关关闭，模型拿到计划全文按自动编辑档改好文件，卡片标「已批准」",
	);

	step("七、会话忙时批准排队（标「批准计划」、不能插话），结束后执行，要批准的命令照常审批");
	await by("plan-mode").click();
	await until(async () => (await state()).planMode === true, "打开开关");
	await send("出计划二");
	const second = card("第二份计划");
	await second.waitFor();
	await evaluate((id) => window.flower.setWriteMode(id, "auto"), session);
	// Windows 上的 Node 版本没有 Promise.withResolvers。
	let release;
	gate = { promise: new Promise((resolve) => (release = resolve)), resolve: () => release() };
	await by("prompt").fill("慢一点");
	await clickSend(page);
	await until(async () => (await state()).sessions.some(({ busy }) => busy), "会话忙");
	await second.getByRole("button", { name: "批准并执行", exact: true }).click();
	const queued = page.locator("#queue .queue-item", { hasText: "已批准计划，开始执行" });
	await queued.waitFor();
	assert.equal((await queued.locator(".queue-mode").innerText()).trim(), "批准计划");
	assert(await queued.locator(".queue-steer").isHidden());
	assert(await queued.locator(".queue-edit").isHidden());
	await shot("05-排队批准");
	gate.resolve();
	await by("write-approval").waitFor();
	assert.equal(await readFile(note, "utf8"), "已按计划修改\n");
	await by("write-allow").click();
	await settled();
	assert.equal(await readFile(note, "utf8"), "再次修改\n");
	await until(async () => (await second.getAttribute("data-state")) === "approved", "第二份计划已批准");
	results.push(
		"会话忙时批准的消息进入排队栏，标「批准计划」，没有插话与编辑按钮；当前任务结束后执行，要批准的命令弹出审批，允许后才按计划改文件",
	);

	step("八、开关关闭时的授权与没有计划模式时相同");
	await send("你好");
	const plain = fixture.observations.tools.at(-1);
	assert(!plain.includes("submit_plan"));
	assert(plain.includes("edit_file") && plain.includes("run_command"));
	assert(!calls.at(-1).system.includes("当前是计划模式"));
	assert.equal(await tasks().last().locator(".user-message-mode").isVisible(), false);
	results.push("开关关闭时发出的消息不标「计划」，工具含写入与命令、没有 submit_plan，系统提示没有计划段");

	step("九、卡内报错只显示 Main 的说明：同一份计划已有排队的批准时再点批准");
	await by("plan-mode").click();
	await until(async () => (await state()).planMode === true, "打开开关");
	await send("出计划三");
	const third = card("第三份计划");
	await third.waitFor();
	await evaluate((id) => window.flower.setWriteMode(id, "auto"), session);
	gate = { promise: new Promise((resolve) => (release = resolve)), resolve: () => release() };
	await by("prompt").fill("慢一点");
	await clickSend(page);
	await until(async () => (await state()).sessions.some(({ busy }) => busy), "会话忙");
	// 经接口先批准一次（排进队列），卡片本身仍是待批准，再点卡上的批准。
	const pending = (await evaluate((id) => window.flower.history(id), session))
		.flatMap(({ requestId, plans }) => (plans ?? []).map((item) => ({ requestId, ...item })))
		.find(({ title, state: status }) => title === "第三份计划" && status === "pending");
	await evaluate(([id, plan]) => window.flower.approvePlan(id, plan.requestId, plan.toolCallId), [session, pending]);
	await third.getByRole("button", { name: "批准并执行", exact: true }).click();
	await until(
		async () => (await third.locator(".plan-card-note").innerText()).trim() === "这份计划已批准。",
		"卡内报错",
	);
	await shot("07-卡内报错");
	gate.resolve();
	await until(async () => (await readFile(note, "utf8")) === "第三次修改\n", "排队的批准执行");
	await settled();
	results.push(
		"同一份计划已有排队的批准时再点「批准并执行」，卡内提示只显示「这份计划已批准。」，没有 IPC 前缀；排队的批准照常执行",
	);

	step("十、深色与 660 像素窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await second.scrollIntoViewIfNeeded();
	await second.locator(".plan-card-summary").click();
	await noOverflow("窄窗计划卡");
	await shot("06-深色窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	results.push("深色主题、660 像素窄窗下计划卡与会话区没有横向溢出");

	await writeFile(join(evidence, "计划模式验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "计划模式验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	gate?.resolve();
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
