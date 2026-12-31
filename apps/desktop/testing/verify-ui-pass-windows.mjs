import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// UI 调整第 ③ 步体验项验收：发送键三态（输入为空且有运行时是停止、有字时直接插话、空输入回车不停止）、
// 思考折叠为「思考 N 秒」（重启后只写「思考」）、步骤运行中计时并最多列 5 行、旧轮次的消息操作悬停才显示、
// 首页建议（随机 4 条、换一批、不再显示与撤销）、Ctrl+1～9 切换会话与按住显示序号、草稿跨重启保留（正式会话的草稿、新会话的草稿关窗前立即写入）。用法：verify-ui-pass-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(process.platform === "win32" && toolingArg, "用法：verify-ui-pass-windows.mjs <EXE> <新证据目录> <Playwright>");
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "体验项工作区");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
await writeFile(join(workspace, "说明.txt"), "核对库存清单。");
const text = (message) => JSON.stringify(message?.content ?? "");
const toolResults = (messages) =>
	messages.slice(messages.findLastIndex(({ role }) => role === "user") + 1).filter(({ role }) => role === "tool").length;
// 本机假模型：「等一等」先挂起 30 秒再回复（进行中的运行）；「想一想」先推理约 2 秒；
// 「多走几步」交替查看目录与读取文件共 7 步，最后挂起 6 秒再回复。
const model = await startMockModel({
	titleReply: (body) => ({ text: body.includes("另起") ? "第二个会话" : "体验项会话" }),
	async attachmentReply(messages) {
		const prompt = text(messages.findLast(({ role }) => role === "user"));
		if (prompt.includes("等一等")) await setTimeout(30000);
		if (prompt.includes("想一想"))
			return { reasoning: ["先想一想要点。", "再核对一遍。"], reasoningDelay: 2000, text: "想好了。" };
		if (prompt.includes("多走几步")) {
			const done = toolResults(messages);
			if (done < 7)
				return {
					toolCall:
						done % 2
							? { name: "read_text_file", args: { path: "说明.txt" } }
							: { name: "list_workspace", args: { directory: "." } },
				};
			await setTimeout(6000);
			return { text: "走完了。" };
		}
		return { text: "收到。" };
	},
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
const results = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("体验项验收超时，看门狗结束进程");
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
const sendState = () => by("send").getAttribute("data-state");
const opacity = (locator) => locator.evaluate((node) => getComputedStyle(node).opacity);
const lastStatus = () => page.locator("#timeline .assistant-head .status").last().textContent();

try {
	await launch();
	await chooseFolder(page);
	await by("prompt").fill("第一问");
	await by("send").click();
	await page.getByText("收到。").first().waitFor({ timeout: 60000 });

	// 一、运行中：空输入时发送键是停止键；回车不停止；有字时直接插话；点停止即取消。
	await by("prompt").fill("请等一等再回答");
	await by("send").click();
	await until(async () => (await sendState()) === "stop", "运行中发送键变为停止");
	assert.equal(await by("send").getAttribute("title"), "停止任务");
	assert.equal(await by("send").isDisabled(), false);
	assert.equal(await by("send").locator("use").getAttribute("href"), "#icon-stop");
	await shot("send-stop");
	await by("prompt").press("Enter");
	await setTimeout(800);
	assert.equal(await sendState(), "stop", "空输入回车后仍在运行");
	assert.match(await lastStatus(), /等模型回复|正在思考|运行中/);
	await by("prompt").fill("插话的话");
	assert.equal(await sendState(), "send");
	assert.equal(await by("send").getAttribute("title"), "直接插话（Ctrl + 回车排到下一轮）");
	assert.equal(await by("steer-hint").isVisible(), true, "有字时写明两种发法");
	assert.equal(await by("send").locator("use").getAttribute("href"), "#icon-up");
	await by("prompt").fill("");
	assert.equal(await sendState(), "stop");
	assert.equal(await by("steer-hint").isVisible(), false);
	await by("send").click();
	await until(async () => (await lastStatus()) === "已取消", "点停止后这一轮已取消");
	await until(async () => (await sendState()) === "send", "取消后发送键回到发送");
	assert.equal(await by("send").isDisabled(), true);
	results.push(
		"运行中空输入的发送键为停止键（回车不停止），有字时为直接插话并写明两种发法，点停止后这一轮已取消、发送键回到发送",
	);

	// 三、思考与步骤：思考结束折叠为「思考 N 秒」（终态重读历史后仍在）；运行中标题后有走动的计时、最多 5 行，结束后列出全部。
	await by("prompt").fill("请想一想");
	await by("send").click();
	const thinking = page.locator("#timeline > .task").last();
	await thinking.locator('.status[data-state="succeeded"]').waitFor({ timeout: 60000 });
	await setTimeout(1500);
	const thoughtLabel = await thinking.locator(".step-label").first().textContent();
	assert.match(thoughtLabel, /^思考 \d+ 秒$/);
	await by("prompt").fill("请多走几步");
	await by("send").click();
	const walking = page.locator("#timeline > .task").last();
	await walking.locator(".step-more").waitFor({ timeout: 60000 });
	assert.equal(await walking.locator(".step-list > ol > li").count(), 5);
	const clock = walking.locator(".step-clock");
	const before = await clock.textContent();
	await setTimeout(2200);
	assert.match(await clock.textContent(), /^· \d+ 秒$/);
	assert.notEqual(await clock.textContent(), before);
	await shot("steps-running");
	await walking.locator('.status[data-state="succeeded"]').waitFor({ timeout: 60000 });
	assert.equal(await clock.textContent(), "");
	assert.equal(await walking.locator(".step-more").count(), 0);
	assert.equal(await walking.locator(".step-list > ol > li").count(), 7);
	results.push(
		`思考结束显示「${thoughtLabel}」；运行中标题后计时每秒走动、最多 5 行并注明前面还有几项，结束后列出全部 7 行`,
	);

	// 四、消息操作：旧轮次的复制等按钮悬停这条回复时才出现，最后一轮常显。
	await page.mouse.move(2, 2);
	const turns = page.locator("#timeline > .task");
	const older = turns.nth((await turns.count()) - 2);
	await until(
		async () => (await opacity(older.locator(".assistant-head .copy-reply"))) === "0",
		"旧轮次的复制按钮平时隐藏",
	);
	assert.equal(await opacity(walking.locator(".assistant-head .copy-reply")), "1");
	await older.locator(".assistant-message").hover();
	await until(async () => (await opacity(older.locator(".assistant-head .copy-reply"))) === "1", "悬停后出现复制按钮");
	await shot("actions-hover");
	results.push("旧轮次回复的复制按钮平时透明、悬停这条回复时出现，最后一轮常显");

	// 五、首页建议：随机 4 条，「换一批」换掉整批；已配模型时没有连接卡片；「不再显示」即停用首页建议，提示里可撤销。
	await by("new-session").click();
	const cards = page.locator('#home-suggestions [data-part="home-suggestion"]');
	await until(async () => (await cards.count()) === 4, "首页四条建议");
	assert.equal(await page.locator("#home-suggestions .home-connect").count(), 0);
	const batch = await cards.allTextContents();
	await page.locator("#home-suggestions").hover();
	await page.getByRole("button", { name: "换一批", exact: true }).click();
	const next = await cards.allTextContents();
	assert.equal(next.filter((text) => batch.includes(text)).length, 0);
	await shot("home-suggestions");
	await page.getByRole("button", { name: "不再显示", exact: true }).click();
	await until(async () => (await cards.count()) === 0, "不再显示后建议消失");
	await page.locator("#toasts").getByRole("button", { name: "撤销" }).click();
	await until(async () => (await cards.count()) === 4, "撤销后建议回来");
	results.push("首页建议随机 4 条，「换一批」整批换掉，已配模型时无连接卡片；「不再显示」后消失，提示里撤销即恢复");
	await page.locator("#sessions .session-row", { hasText: "体验项会话" }).first().click();
	await until(async () => (await page.locator("#workbench").getAttribute("data-home")) === "false", "回到体验项会话");

	// 六、Ctrl+1～9：按侧栏看得见的会话行顺序切换（焦点在输入框里也生效）；按住 Ctrl 片刻标出序号，松开即收起；没有第 9 个时不动。
	await by("new-session").click();
	await by("prompt").fill("另起一个会话");
	await by("send").click();
	await until(async () => (await page.locator("#sessions .session-row").count()) === 2, "侧栏有两个会话");
	await until(async () => (await by("title").textContent()) === "第二个会话", "第二个会话的标题");
	const rowTitles = async () =>
		(await page.locator('#sessions [data-part="session-title"]').allTextContents()).map((text) => text.trim());
	const order = await rowTitles();
	await by("prompt").focus();
	await page.keyboard.press("Control+2");
	await until(async () => (await by("title").textContent()) === order[1], "Ctrl+2 切到第二行");
	await page.keyboard.press("Control+1");
	await until(async () => (await by("title").textContent()) === order[0], "Ctrl+1 切到第一行");
	await page.keyboard.press("Control+9");
	await setTimeout(300);
	assert.equal(await by("title").textContent(), order[0]);
	await page.keyboard.down("Control");
	await until(async () => (await by("sessions").getAttribute("data-shortcut-hints")) !== null, "按住 Ctrl 显示序号");
	assert.deepEqual(
		await page
			.locator("#sessions [data-shortcut-index]")
			.evaluateAll((rows) => rows.map((row) => row.dataset.shortcutIndex)),
		["1", "2"],
	);
	await shot("session-hints");
	await page.keyboard.up("Control");
	assert.equal(await page.locator("#sessions [data-shortcut-index]").count(), 0);
	results.push(
		`Ctrl+1/2 按侧栏顺序 ${JSON.stringify(order)} 切换会话，Ctrl+9 没有对应行时不动；按住 Ctrl 片刻标出序号，松开收起`,
	);
	await page.locator("#sessions .session-row", { hasText: "体验项会话" }).first().click();
	await until(async () => (await by("title").textContent()) === "体验项会话", "回到体验项会话");

	// 二、草稿：正式会话与新会话各留一段，关窗后重启仍在（新会话的草稿不等防抖，关窗前立即写入）。
	await by("prompt").fill("会话里没发的草稿");
	await setTimeout(600);
	await by("new-session").click();
	await until(async () => (await by("prompt").inputValue()) === "", "新会话输入框为空");
	await by("prompt").fill("新会话没发的草稿");
	await app.close();
	await launch();
	// Main 初始化完成前会先推一次空会话的状态，等会话列表与「新建会话」可用后再判断停在哪里。
	await page.locator("#sessions .session-row").first().waitFor();
	await page.locator("#new-session:not(:disabled)").waitFor();
	await setTimeout(500);
	// 停在正式会话时点「新建会话」：新开的新会话显示上次没发的新会话草稿（启动时的临时首页没有把它取走）。
	if ((await page.locator("#workbench").getAttribute("data-home")) !== "true") await by("new-session").click();
	await until(async () => (await by("prompt").inputValue()) === "新会话没发的草稿", "新会话草稿跨重启保留");
	await shot("draft-restored");
	await page.locator("#sessions .session-row", { hasText: "体验项会话" }).first().click();
	await until(async () => (await by("prompt").inputValue()) === "会话里没发的草稿", "会话草稿跨重启保留");
	// 思考时长只在本次运行里有：重启后同一段只写「思考」。
	await until(
		async () =>
			(await page.locator("#timeline > .task", { hasText: "请想一想" }).locator(".step-label").first().textContent()) ===
			"思考",
		"重启后思考段不带秒数",
	);
	// 发出后草稿清掉，再次重启不再出现。
	await by("prompt").fill("草稿发出");
	await by("send").click();
	await until(async () => (await page.getByText("收到。").count()) >= 2, "草稿发出后收到回复", 60000);
	await app.close();
	await launch();
	await page.locator("#sessions .session-row", { hasText: "体验项会话" }).first().click();
	await setTimeout(500);
	assert.equal(await by("prompt").inputValue(), "");
	results.push("正式会话与新会话的草稿关窗重启后仍在，发出后不再出现");

	assert.deepEqual(errors, []);
	console.log(`体验项验收通过：\n- ${results.join("\n- ")}`);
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
