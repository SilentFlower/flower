import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// UI 调整第 ③ 步体验项验收：发送键三态（输入为空且有运行时是停止、有字时排队、空输入回车不停止）、
// 草稿跨重启保留（正式会话的草稿、新会话的草稿关窗前立即写入）。用法：verify-ui-pass-windows.mjs <EXE> <新证据目录> <Playwright>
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
// 本机假模型：提问里带「等一等」时先挂起 30 秒再回复，用来造出一段进行中的运行。
const model = await startMockModel({
	titleReply: () => ({ text: "体验项会话" }),
	async attachmentReply(messages) {
		if (JSON.stringify(messages.at(-1)?.content ?? "").includes("等一等")) await setTimeout(30000);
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
const lastStatus = () => page.locator("#timeline .assistant-head .status").last().textContent();

try {
	await launch();
	await chooseFolder(page);
	await by("prompt").fill("第一问");
	await by("send").click();
	await page.getByText("收到。").first().waitFor({ timeout: 60000 });

	// 一、运行中：空输入时发送键是停止键；回车不停止；有字时排队；点停止即取消。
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
	assert.match(await lastStatus(), /正在思考|运行中/);
	await by("prompt").fill("排队的话");
	assert.equal(await sendState(), "queue");
	assert.equal(await by("send").getAttribute("title"), "加入队列（当前任务结束后发送）");
	assert.equal(await by("send").locator("use").getAttribute("href"), "#icon-up");
	await by("prompt").fill("");
	assert.equal(await sendState(), "stop");
	await by("send").click();
	await until(async () => (await lastStatus()) === "已取消", "点停止后这一轮已取消");
	await until(async () => (await sendState()) === "send", "取消后发送键回到发送");
	assert.equal(await by("send").isDisabled(), true);
	results.push("运行中空输入的发送键为停止键（回车不停止），有字时为排队，点停止后这一轮已取消、发送键回到发送");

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
