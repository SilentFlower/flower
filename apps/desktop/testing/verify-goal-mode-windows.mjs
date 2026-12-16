import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 目标模式的 Windows 实机验收：开关与「/goal」、待发预算、自动续轮与分隔行、清单与依据、只提醒一次、
// 等审批、tokens 预算与「再给 N tokens」、等回复与回复后恢复、暂停与停止、重启后已暂停、计划卡转目标、深色窄窗。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-goal-mode-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");

await mkdir(workspace, { recursive: true });

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 每次模型调用的系统提示与最近的用户消息。
const calls = [];
// 设了 hold 时，下一次模型调用等它放行，用来在一轮进行中暂停、停止或重启。
let hold;
function holdNext() {
	let release;
	const promise = new Promise((done) => (release = done));
	hold = { promise, release: () => release() };
	return hold;
}
const todos = (items) => ({
	toolCall: { name: "update_todos", args: { items: items.map(([item, status]) => ({ text: item, status })) } },
});
const finish = (status, summary) => ({ toolCall: { name: "update_goal", args: { status, summary } } });
const write = (path, content) => ({ toolCall: { name: "write_file", args: { path, content } } });
// 自动编辑下写工作区外的文件要批准，用它构造待审批的一轮。
const outsideNote = join(evidence, "外部笔记.md");
async function reply(messages) {
	const system = text(messages.find(({ role }) => role === "system" || role === "developer"));
	const user = text(messages.findLast(({ role }) => role === "user"));
	const last = messages.at(-1);
	calls.push({ system, user, last: last.role });
	if (hold) {
		const current = hold;
		hold = undefined;
		await current.promise;
	}
	if (system.includes("当前是计划模式"))
		return { toolCall: { name: "submit_plan", args: { title: "整理笔记", plan: "## 步骤\n\n1. 读笔记\n2. 改格式" } } };
	if (!system.includes("当前是目标模式")) return { text: "收到。" };
	const objective = system.match(/当前是目标模式，目标：\n(.*)/)?.[1] ?? "";
	const round = Number(user.match(/第 (\d+) 轮/)?.[1] ?? 0);
	const result = last.role === "tool" ? text(last) : "";
	if (objective.startsWith("核对两张报价表")) {
		if (result.includes("3/3 已完成"))
			return finish("complete", "A、B 两张表已逐行核对，差异写在 `核对.md`；没有不一致的单价。");
		if (last.role === "tool") return { text: "这一步做完了。" };
		if (round === 1)
			return todos([
				["读 A 表", "done"],
				["读 B 表", "active"],
				["写核对结果", "pending"],
			]);
		if (round === 2) return write("核对.md", "差异：无\n");
		return todos([
			["读 A 表", "done"],
			["读 B 表", "done"],
			["写核对结果", "done"],
		]);
	}
	if (objective.startsWith("写笔记")) {
		if (last.role === "tool") return { text: "写好了。" };
		if (user.includes("这是最后一轮")) return { text: "总结：笔记已写好，还差复核。" };
		if (round === 1) return write(outsideNote, "一\n");
		return { text: "要用 A 方案还是 B 方案？" };
	}
	if (objective.startsWith("执行已批准的计划"))
		return last.role === "tool" ? { text: "好了。" } : finish("complete", "笔记已按计划整理。");
	// 慢任务：每轮更新一次清单，不设预算时一直做下去，用于暂停、停止与重启。
	if (last.role === "tool") return { text: "这一轮做完了。" };
	return todos([[`第 ${round} 步`, "active"]]);
}
// 每次对话请求计 5000 tokens（输入 4000、输出 1000），用来走到 tokens 预算。
const fixture = await startMockModel({
	attachmentReply: reply,
	usage: ({ kind }) =>
		kind === "chat" ? { prompt_tokens: 4000, completion_tokens: 1000, total_tokens: 5000 } : undefined,
});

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
const goal = async () => (await state()).goal?.goal;
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const bar = () => by("goal-bar");
const barButton = (name) => bar().getByRole("button", { name, exact: true });
const idle = () =>
	until(
		async () => (await state()).sessions.every(({ busy, indicator }) => !busy && indicator !== "running"),
		"等待任务结束",
	);
const goalIs = (status, message) => until(async () => (await goal())?.status === status && goal(), message);
async function noOverflow(label) {
	const sizes = await evaluate(() =>
		["thread-scroll", "goal-bar"].map((id) => {
			const element = document.getElementById(id);
			return [id, element.scrollWidth, element.clientWidth];
		}),
	);
	for (const [id, scroll, client] of sizes) assert(scroll <= client, `${label} ${id} 横向溢出 ${scroll} > ${client}`);
}
async function newSession() {
	const session = await evaluate(() => window.flower.chooseWorkspace());
	await until(async () => (await state()).selected === session, "选中工作区草稿");
	await page.locator("#goal-mode:not(:disabled)").waitFor();
	return session;
}
async function sendText(input) {
	await by("prompt").fill(input);
	await clickSend(page);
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
	await app.evaluate(({ BrowserWindow, dialog, Notification }, folder) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		// 关窗确认的第 0 个按钮是「仍然关闭」。
		dialog.showMessageBox = async () => ({ response: 0 });
		// 系统通知只记录正文；窗口是否在前台由 goalQA.background 决定，在后台时 Main 才发通知。
		globalThis.goalQA = { notices: [], background: false };
		const focused = BrowserWindow.prototype.isFocused;
		BrowserWindow.prototype.isFocused = function () {
			return globalThis.goalQA.background ? false : focused.call(this);
		};
		Notification.prototype.show = function () {
			globalThis.goalQA.notices.push(this.body);
		};
	}, workspace);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}
const notices = () =>
	limit(
		app.evaluate(() => globalThis.goalQA.notices),
		"读取通知",
	);

try {
	step("准备：启动候选包，配置回环模型，进入工作区草稿");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	const session = await newSession();

	step("一、开关：工具栏「目标」与「/goal」切换同一开关，与「计划」互斥；目标条显示待发预算，可调整");
	const toggle = by("goal-mode");
	assert.equal(await toggle.getAttribute("aria-pressed"), "false");
	assert(await bar().isHidden());
	await toggle.click();
	await until(async () => (await toggle.getAttribute("aria-pressed")) === "true", "打开目标开关");
	await bar().locator(".goal-meta", { hasText: "发出的下一条消息就是目标 · 不限 tokens" }).waitFor();
	await by("plan-mode").click();
	await until(async () => (await by("plan-mode").getAttribute("aria-pressed")) === "true", "打开计划开关");
	assert.equal(await toggle.getAttribute("aria-pressed"), "false");
	assert(await bar().isHidden());
	await by("prompt").fill("/goa");
	await by("mention-list").locator(".mention-option").filter({ hasText: "/goal" }).waitFor();
	await by("prompt").press("Enter");
	await until(async () => (await toggle.getAttribute("aria-pressed")) === "true", "「/goal」打开开关");
	assert.equal(await by("plan-mode").getAttribute("aria-pressed"), "false");
	await barButton("调整预算").click();
	// 只剩 tokens 预算一栏，没有轮数。
	assert.equal(await bar().locator(".goal-limit input").count(), 1);
	await bar().locator(".goal-limit input").fill("500");
	await barButton("保存").click();
	await bar().locator(".goal-meta", { hasText: "tokens 预算 500 万" }).waitFor();
	assert.deepEqual((await state()).goal.draft, { tokens: 5_000_000 });
	await barButton("调整预算").click();
	await bar().locator(".goal-limit input").fill("");
	await barButton("保存").click();
	await bar().locator(".goal-meta", { hasText: "发出的下一条消息就是目标 · 不限 tokens" }).waitFor();
	assert.deepEqual((await state()).goal.draft, {});
	await shot("01-待发");
	results.push(
		"工具栏「目标」与「/goal」切换同一开关，与「计划」互斥；目标条写明待发预算（缺省不限 tokens），「调整预算」只有 tokens 一栏，留空为不限，改后即存",
	);

	step("二、自动续轮：模型连做三轮，续轮显示为分隔行，标完成后显示依据与清单，只提醒一次");
	await evaluate((id) => window.flower.setWriteMode(id, "auto"), session);
	await limit(
		app.evaluate(() => {
			globalThis.goalQA.background = true;
		}),
		"切到后台",
	);
	await sendText("核对两张报价表");
	const done = await goalIs("complete", "目标完成");
	await idle();
	assert.equal(done.rounds, 3);
	assert.equal(await readFile(join(workspace, "核对.md"), "utf8"), "差异：无\n");
	await page.locator("#timeline .goal-divider", { hasText: "继续目标 · 第 2 轮" }).waitFor();
	await page.locator("#timeline .goal-divider", { hasText: "继续目标 · 第 3 轮" }).waitFor();
	// 续轮的原话在节点里，只是不显示成气泡。
	const bubbles = await evaluate(
		() =>
			[...document.querySelectorAll("#timeline .user-message")].filter(
				(node) => node.checkVisibility() && node.textContent.includes("继续目标"),
			).length,
	);
	assert.equal(bubbles, 0);
	// 三轮各两次请求，共 3 万 tokens；进度只写 tokens 与用时，不写轮数。
	assert.match(await bar().locator(".goal-meta").innerText(), /^3 万 tokens · \d+ 秒$/);
	assert((await goal()).activeMs > 0, "用时计入各轮");
	await bar().locator(".goal-state", { hasText: "已完成" }).waitFor();
	await bar().locator(".goal-summary-body code", { hasText: "核对.md" }).waitFor();
	await bar().locator(".goal-todos summary", { hasText: "清单 3/3" }).click();
	await bar().locator(".goal-todo", { hasText: "写核对结果" }).waitFor();
	const continued = calls.find(({ user }) => user.startsWith("继续目标"));
	assert.match(continued.user, /当前清单：\n- \[x\] 读 A 表\n- \[~\] 读 B 表\n- \[ \] 写核对结果/);
	await until(async () => (await notices()).length > 0, "系统通知");
	assert.deepEqual(
		(await notices()).filter((body) => /任务|目标/.test(body)),
		["目标已完成"],
	);
	await limit(
		app.evaluate(() => {
			globalThis.goalQA.background = false;
		}),
		"切回前台",
	);
	await shot("02-已完成");
	// 不点「关闭」直接打开开关：目标条换成待发状态，开关按下；关上后回到已完成的目标。
	await by("goal-mode").click();
	await until(async () => (await by("goal-mode").getAttribute("aria-pressed")) === "true", "完成后打开开关");
	await bar().locator(".goal-meta", { hasText: "发出的下一条消息就是目标" }).waitFor();
	await by("goal-mode").click();
	await until(async () => (await by("goal-mode").getAttribute("aria-pressed")) === "false", "再次点击关上开关");
	await bar().locator(".goal-state", { hasText: "已完成" }).waitFor();
	await barButton("关闭").click();
	await until(async () => (await state()).goal === undefined, "关闭目标条");
	results.push(
		"发出目标后模型不需用户发消息连做三轮，续轮在对话里是「继续目标 · 第 k 轮」分隔行，目标条进度为「3 万 tokens · N 秒」；标完成后显示已完成、Markdown 依据与清单 3/3，系统通知只有一次「目标已完成」",
	);

	step(
		"三、等审批（自动编辑下写工作区外的文件）；tokens 预算 1 万用完后收尾为预算用完；「再给 1 万 tokens」后没调用工具的一轮暂停等回复，开关锁住，回复后恢复",
	);
	const second = await newSession();
	await evaluate((id) => window.flower.setWriteMode(id, "auto"), second);
	await by("goal-mode").click();
	await barButton("调整预算").click();
	await bar().locator(".goal-limit input").fill("1");
	await barButton("保存").click();
	await bar().locator(".goal-meta", { hasText: "tokens 预算 1 万" }).waitFor();
	await sendText("写笔记");
	await by("write-approval").waitFor();
	await setTimeout(500);
	assert.equal((await goal()).rounds, 1, "待审批期间不续轮");
	await bar().locator(".goal-state", { hasText: "进行中" }).waitFor();
	await shot("03-进行中待审批");
	await by("write-allow").click();
	// 第 1 轮写文件加回复两次请求用满 1 万，第 2 轮只收尾。
	const limited = await goalIs("limited", "预算用完");
	await idle();
	assert.equal(limited.rounds, 2);
	assert.match(
		calls.findLast(({ user }) => user.includes("第 2 轮")).user,
		/已用 10000 tokens（预算 10000）。[\s\S]*tokens 预算已用完，这是最后一轮/,
	);
	// 收尾的第 2 轮又用了 5000：预算是软上限，一轮之内不打断。
	await bar().locator(".goal-state", { hasText: "预算用完" }).waitFor();
	await bar().locator(".goal-meta", { hasText: "1.5 万 / 1 万 tokens" }).waitFor();
	await shot("03b-预算用完");
	await barButton("再给 1 万 tokens").click();
	const waiting = await until(async () => {
		const current = await goal();
		return current?.status === "paused" && current.waiting && current;
	}, "等回复");
	await idle();
	assert.deepEqual(waiting.limit, { tokens: 20_000 });
	await bar().locator(".goal-reason", { hasText: "这一轮没有调用工具，可能在等你回复" }).waitFor();
	for (const id of ["goal-mode", "plan-mode"]) {
		assert(await by(id).isDisabled());
		assert.match(await by(id).getAttribute("title"), /目标进行中/);
	}
	await shot("04-等回复");
	await sendText("用 A 方案");
	const again = await until(async () => {
		const current = await goal();
		return current?.status === "limited" && current.rounds === 4 && current;
	}, "回复后恢复并收尾");
	await idle();
	assert.deepEqual(again.limit, { tokens: 20_000 });
	assert.equal(await readFile(outsideNote, "utf8"), "一\n");
	await barButton("结束").click();
	await by("confirm-apply").click();
	await until(async () => (await state()).goal === undefined, "结束目标");
	results.push(
		"自动编辑下写工作区外的文件待审批时停在第 1 轮，允许后接着做；tokens 预算 1 万用满后第 2 轮收尾，状态为「预算用完」、进度「1.5 万 / 1 万 tokens」；「再给 1 万 tokens」后没调用工具的一轮暂停并写明在等回复，「目标」「计划」开关停用并说明；回复后恢复续轮，第 4 轮再到预算而收尾",
	);

	step("四、暂停与停止：暂停在当前轮结束后不再续；停止按钮结束本轮并暂停");
	const third = await newSession();
	await evaluate((id) => window.flower.setWriteMode(id, "auto"), third);
	await by("goal-mode").click();
	await barButton("调整预算").waitFor();
	const pausing = holdNext();
	await sendText("慢慢整理资料");
	await until(async () => (await goal())?.status === "active", "目标开始");
	await barButton("暂停").click();
	await until(async () => (await goal())?.status === "paused", "暂停");
	pausing.release();
	await idle();
	await setTimeout(500);
	assert.equal((await goal()).rounds, 1, "暂停后不再续轮");
	await bar().locator(".goal-reason", { hasText: "你暂停了目标" }).waitFor();
	const stopping = holdNext();
	await barButton("继续").click();
	await until(async () => (await goal())?.rounds === 2, "继续后第 2 轮");
	await page.locator("#timeline .task").last().locator(".cancel-task").click();
	await until(async () => (await goal())?.reason === "你停止了这一轮", "停止后暂停");
	stopping.release();
	await idle();
	await shot("05-已暂停");
	results.push("「暂停」后当前轮照常做完、不再续轮；「继续」开始下一轮，停止按钮结束本轮并暂停，写明「你停止了这一轮」");

	step("五、重启：进行中的目标重启后为已暂停，清单保留");
	const restarting = holdNext();
	await barButton("继续").click();
	await until(async () => (await goal())?.rounds === 3, "第 3 轮开始");
	await until(async () => calls.length && hold === undefined, "模型调用已挂起");
	await limit(app.close(), "关闭应用");
	restarting.release();
	await boot();
	await until(async () => (await state()).selected === third, "重启后回到会话");
	const restored = await until(async () => (await goal())?.status === "paused" && goal(), "重启后已暂停");
	assert.match(restored.reason, /应用重启后已暂停|工作进程已关闭/);
	assert.equal(restored.todos.length, 1);
	await bar().locator(".goal-state", { hasText: "已暂停" }).waitFor();
	await shot("06-重启后");
	await barButton("结束").click();
	await by("confirm-apply").click();
	await until(async () => (await state()).goal === undefined, "结束目标");
	results.push("一轮进行中关闭应用，重启后目标为已暂停并写明原因，清单保留；「结束」先确认再清除");

	step("六、计划卡「批准并持续执行」：计划当目标，批准消息只附一句");
	await by("plan-mode").click();
	await until(async () => (await state()).planMode === true, "打开计划开关");
	await sendText("整理一下笔记");
	const card = page.locator("#timeline .plan-card").last();
	await card.getByRole("button", { name: "批准并持续执行", exact: true }).waitFor();
	await card.getByRole("button", { name: "批准并持续执行", exact: true }).click();
	const planned = await goalIs("complete", "计划目标完成");
	await idle();
	assert.match(planned.objective, /^执行已批准的计划「整理笔记」：/);
	await bar().locator(".goal-objective", { hasText: "执行已批准的计划「整理笔记」：" }).waitFor();
	const approved = calls.find(({ user }) => user.startsWith("已批准计划，开始执行"));
	assert.match(approved.user, /已批准的计划全文见系统提示中的目标/);
	assert(!approved.user.includes("【已批准的计划】"));
	assert.match(approved.system, /当前是目标模式，目标：\n执行已批准的计划「整理笔记」：\n\n## 步骤/);
	await until(async () => (await card.getAttribute("data-state")) === "approved", "卡片已批准");
	assert.equal(await by("plan-mode").getAttribute("aria-pressed"), "false");
	await shot("07-计划转目标");
	results.push(
		"审阅卡「批准并持续执行」以计划为目标开始，系统提示带计划全文、批准消息只附一句，模型标完成后卡片为已批准",
	);

	step("七、深色与 660 像素窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await bar().locator(".goal-summary summary").waitFor();
	await noOverflow("窄窗目标条");
	await shot("08-深色窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	results.push("深色主题、660 像素窄窗下目标条与会话区没有横向溢出");

	await writeFile(join(evidence, "目标模式验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "目标模式验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	hold?.release();
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
