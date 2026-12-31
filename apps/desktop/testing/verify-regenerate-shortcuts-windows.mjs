import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chooseFolder, clickSend } from "./workspace-chip.mjs";

const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-regenerate-shortcuts-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "重新回答验收");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

function deferred() {
	let resolveGate;
	const promise = new Promise((done) => {
		resolveGate = done;
	});
	return { promise, resolve: resolveGate };
}
const longGate = deferred();
const summaryGate = deferred();
const requests = [];
let reports = 0;
let answers = 0;
const server = createServer(async (req, res) => {
	try {
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404).end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const content = input.messages.findLast(({ role }) => role === "user").content;
		const prompt = typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
		const summary = JSON.stringify(input.messages[0]?.content ?? "").includes("生成 Flower 会话检查点");
		const body = JSON.stringify(input.messages);
		requests.push({ prompt: prompt.slice(0, 80), summary, body });
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const emit = (delta, finish_reason = null) =>
			res.write(
				`data: ${JSON.stringify({
					id: "flower-regenerate-qa",
					object: "chat.completion.chunk",
					created: 1790000000,
					model: input.model,
					choices: [{ index: 0, delta, finish_reason }],
				})}\n\n`,
			);
		const say = (text) => {
			emit({ role: "assistant", content: text });
			emit({}, "stop");
			res.end("data: [DONE]\n\n");
		};
		if (summary) {
			await summaryGate.promise;
			return say("检查点：已讨论报告与第三问。");
		}
		if (prompt.startsWith("写报告") && input.messages.at(-1).role !== "tool") {
			reports += 1;
			emit({
				role: "assistant",
				tool_calls: [
					{
						index: 0,
						id: `call_report_${reports}`,
						type: "function",
						function: { name: "write_report", arguments: JSON.stringify({ markdown: `# 报告\n\n第 ${reports} 版。` }) },
					},
				],
			});
			emit({}, "tool_calls");
			res.end("data: [DONE]\n\n");
			return;
		}
		if (prompt.startsWith("长任务")) await longGate.promise;
		answers += 1;
		say(`第 ${answers} 次回答：${prompt.slice(0, 12)}`);
	} catch {
		res.destroy();
	}
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
await mkdir(evidence);
await mkdir(workspace);
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const state = () => page.evaluate(() => window.flower.state());
const history = (id) => page.evaluate((session) => window.flower.history(session), id);
const lastTask = () => page.locator("#timeline .task").last();
const qa = () => app.evaluate(() => globalThis.regenerateQA);
const results = [];

async function until(check, description, timeout = 20000) {
	const end = Date.now() + timeout;
	do {
		try {
			const value = await check();
			if (value) return value;
		} catch {
			// 节点或原生面板可能正在切换，等待目标状态。
		}
		await setTimeout(100);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}`);
}

async function answerDialog(response) {
	await app.evaluate((_electron, value) => {
		globalThis.regenerateQA.answer = value;
	}, response);
}

async function send(text) {
	const before = await page.locator('#timeline .task[data-status="succeeded"]').count();
	await by("prompt").fill(text);
	await clickSend(page);
	return before;
}

async function settled(count) {
	await until(
		async () => (await page.locator('#timeline .task[data-status="succeeded"]').count()) === count,
		`第 ${count} 轮完成`,
	);
}

try {
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	await app.evaluate(
		({ app, dialog }, ids) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== ids.profile.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			globalThis.regenerateQA = { answer: 0, prompts: [] };
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [ids.workspace] });
			// 文件改动弹窗按预设答案返回，并记录按钮与说明。
			dialog.showMessageBox = async (_window, options) => {
				globalThis.regenerateQA.prompts.push({
					message: options.message,
					detail: options.detail,
					buttons: options.buttons,
				});
				return { response: globalThis.regenerateQA.answer };
			};
		},
		{ profile, workspace },
	);
	await page.waitForFunction(() => document.querySelector("#model-picker-open")?.disabled === false);
	assert.equal(await page.evaluate(() => window.flower.platform), "win32");
	await by("theme-open").click();
	await by("service-name").fill("本地验收模型");
	await by("base-url").fill(baseUrl);
	await by("model-id").fill("regenerate-local");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	await by("settings-close-dialog").click();
	await chooseFolder(page);
	await page.waitForFunction(() => window.flower.state().then(({ selected }) => Boolean(selected)));
	const session = (await state()).selected;

	// 一、按钮只在最后一轮成功回答上出现。
	await send("第一问");
	await settled(1);
	await send("写报告");
	await settled(2);
	const firstRow = page.locator("#timeline .task").first();
	assert(await firstRow.locator(".regenerate-turn").isHidden());
	const button = () => lastTask().locator(".regenerate-turn");
	assert(await button().isVisible());
	assert.equal(await button().getAttribute("aria-label"), "重新回答");
	const before = await history(session);
	const [original] = before[1].artifacts;
	await stat(join(workspace, original));
	await page.screenshot({ path: join(evidence, "重新回答按钮.png") });
	results.push("按钮只在最后一轮成功回答出现");

	// 二、取消：会话与文件不变，也不调用模型。
	const calls = requests.length;
	await answerDialog(0);
	await button().click();
	await until(async () => (await qa()).prompts.length === 1, "文件改动弹窗");
	const asked = (await qa()).prompts[0];
	assert.deepEqual(asked.buttons, ["取消", "保留改动并重新回答", "撤销改动再重新回答"]);
	assert(asked.detail.includes(original));
	await setTimeout(500);
	assert.equal(requests.length, calls);
	assert.deepEqual(
		(await history(session)).map(({ requestId }) => requestId),
		before.map(({ requestId }) => requestId),
	);
	results.push("取消后会话与文件不变");

	// 三、保留改动：同一会话仍两轮，旧回答消失，新回答生成，侧栏不新增会话。
	await answerDialog(1);
	await button().click();
	await until(
		async () =>
			(await lastTask().getAttribute("data-request")) !== before[1].requestId &&
			(await lastTask().getAttribute("data-status")) === "succeeded",
		"保留改动后重新回答完成",
	);
	assert.equal(await page.locator("#timeline .task").count(), 2);
	assert.equal(await page.locator(`#timeline .task[data-request="${before[1].requestId}"]`).count(), 0);
	const kept = await history(session);
	assert.equal(kept[1].input, "写报告");
	assert.match(kept[1].text, /第 \d+ 次回答/);
	await stat(join(workspace, original));
	assert.equal((await state()).sessions.length, 1);
	const keptContext = requests.filter(({ summary }) => !summary).at(-1).body;
	assert(!keptContext.includes(before[1].text));
	results.push("保留改动：原会话两轮、旧回答移除、原报告仍在、侧栏未新增会话");

	// 四、撤销改动：新一轮写出的报告移走后再重答。
	const [regenerated] = kept[1].artifacts;
	await answerDialog(2);
	await button().click();
	await until(
		async () =>
			(await lastTask().getAttribute("data-request")) !== kept[1].requestId &&
			(await lastTask().getAttribute("data-status")) === "succeeded",
		"撤销改动后重新回答完成",
	);
	await assert.rejects(stat(join(workspace, regenerated)), { code: "ENOENT" });
	await stat(join(workspace, original));
	await page
		.getByText(/已撤销 1 个文件/)
		.first()
		.waitFor();
	results.push("撤销改动：上一版报告移走，最初的报告保留");

	// 五、压缩中不可用；答完后手动压缩，重新回答后分隔线消失且上下文不含旧回答与摘要。
	await send("第三问");
	await settled(3);
	const third = (await history(session)).at(-1);
	// 走界面的「压缩上下文」按钮：完成后界面重读历史，显示压缩分隔线。按钮在悬停详情卡内，直接触发点击。
	await by("context-compact").evaluate((node) => node.click());
	await until(async () => (await state()).compacting, "进入压缩");
	await until(async () => await button().isDisabled(), "压缩中按钮禁用");
	assert.match(await button().getAttribute("title"), /正在压缩/);
	summaryGate.resolve();
	await until(async () => !(await state()).compacting, "压缩结束");
	await page.locator(".compaction-divider:not([hidden])").first().waitFor();
	const dialogsBefore = (await qa()).prompts.length;
	await button().click();
	await until(
		async () =>
			(await lastTask().getAttribute("data-request")) !== third.requestId &&
			(await lastTask().getAttribute("data-status")) === "succeeded",
		"压缩后重新回答完成",
	);
	assert.equal((await qa()).prompts.length, dialogsBefore, "没有文件改动时不弹窗");
	assert.equal(await page.locator(".compaction-divider:not([hidden])").count(), 0);
	const afterCompaction = requests.filter(({ summary }) => !summary).at(-1).body;
	assert(!afterCompaction.includes("此前会话的检查点"));
	assert(!afterCompaction.includes(third.text));
	results.push("压缩中按钮禁用；压缩后重答丢弃摘要、分隔线消失、无文件改动不弹窗");

	// 六、运行中按钮不在旧轮次上；本机队列有消息时禁用。
	await send("长任务");
	await until(async () => (await lastTask().getAttribute("data-status")) === "running", "长任务运行");
	assert.equal(await page.locator("#timeline .regenerate-turn:visible").count(), 0);
	const queued = await page.evaluate(
		(id) => window.flower.submit(id, "排队消息", false, undefined, { later: true }),
		session,
	);
	assert(queued.queued);
	await page.evaluate(({ id, item }) => window.flower.holdQueueItem(id, item), { id: session, item: queued.queued });
	longGate.resolve();
	await until(async () => (await lastTask().getAttribute("data-status")) === "succeeded", "长任务完成");
	await until(async () => await button().isDisabled(), "排队时按钮禁用");
	assert.match(await button().getAttribute("title"), /排队/);
	await page.evaluate(({ id, item }) => window.flower.removeQueueItem(id, item), { id: session, item: queued.queued });
	await until(async () => !(await button().isDisabled()), "移除排队后按钮可用");
	results.push("运行中旧轮次无按钮，排队时禁用并说明原因");

	// 七、重启后只有新回答。
	const ids = (await history(session)).map(({ requestId }) => requestId);
	const { prompts } = await qa();
	await app.close();
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	await page.waitForFunction(() => document.querySelector("#model-picker-open")?.disabled === false);
	await until(async () => (await state()).selected === session, "重启后回到验收会话");
	assert.deepEqual(
		(await history(session)).map(({ requestId }) => requestId),
		ids,
	);
	results.push("重启后历史与重答后一致");

	// 八、快捷键：输入框中生效，组字、重复、对话框打开与终端获得焦点时不响应。
	const workbench = page.locator("#workbench");
	const collapsed = async () => (await workbench.getAttribute("data-sidebar")) === "collapsed";
	await by("prompt").focus();
	assert.equal(await by("new-session").getAttribute("aria-keyshortcuts"), "Control+N");
	const sidebarBefore = await collapsed();
	await page.keyboard.press("Control+b");
	assert.equal(await collapsed(), !sidebarBefore);
	await page.keyboard.press("Control+b");
	assert.equal(await collapsed(), sidebarBefore);
	await by("prompt").evaluate((node) =>
		node.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, isComposing: true, bubbles: true })),
	);
	await by("prompt").evaluate((node) =>
		node.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, repeat: true, bubbles: true })),
	);
	assert.equal(await collapsed(), sidebarBefore, "组字与重复按键不触发");
	await page.keyboard.press("Control+j");
	await by("workspace-panel").waitFor();
	await page.keyboard.press("Control+j");
	await by("workspace-panel").waitFor({ state: "hidden" });
	await by("prompt").focus();
	await page.keyboard.press("Control+k");
	await by("session-search").waitFor();
	assert(await by("session-search").evaluate((node) => node === document.activeElement));
	await page.keyboard.press("Escape");
	await by("prompt").focus();
	await page.keyboard.press("Control+/");
	await page.locator("#shortcut-dialog[open]").waitFor();
	// 清单分「全局」「输入框」「右栏」三组（D3），全局组是这七项（UI 调整 3e 加了切换会话）。
	assert.deepEqual(await page.locator("#shortcut-dialog-list h3").allTextContents(), ["全局", "输入框", "右栏"]);
	assert.deepEqual(await page.locator("#shortcut-dialog-list .shortcut-group").first().locator("dt").allTextContents(), [
		"新建会话",
		"折叠或展开侧栏",
		"打开或关闭右栏",
		"搜索会话",
		"打开设置",
		"查看快捷键",
		"切到侧栏第 1～9 个会话（按住片刻显示序号）",
	]);
	assert.equal(await page.locator("#shortcut-dialog-list kbd").first().textContent(), "Ctrl");
	await page.screenshot({ path: join(evidence, "快捷键帮助.png") });
	await page.keyboard.press("Control+b");
	assert.equal(await collapsed(), sidebarBefore, "对话框打开时不触发");
	await page.keyboard.press("Escape");
	await page.locator("#shortcut-dialog[open]").waitFor({ state: "detached" });
	await by("prompt").focus();
	await page.keyboard.press("Control+,");
	await by("model-dialog").waitFor();
	await by("settings-shortcuts").click();
	await by("shortcut-settings").waitFor();
	// 设置栏目与帮助对话框用同一份清单。
	assert.deepEqual(
		await page.locator("#shortcut-settings-list dt").allTextContents(),
		await page.locator("#shortcut-dialog-list dt").allTextContents(),
	);
	await page.screenshot({ path: join(evidence, "设置-快捷键.png") });
	await page.keyboard.press("Control+n");
	await until(async () => Boolean((await state()).draft), "Ctrl+N 新建会话");
	assert(await by("model-dialog").isHidden(), "Ctrl+N 从设置页回到会话");
	results.push("Ctrl+B/J/K/,/、/N 在输入框中生效；组字、重复、对话框打开时不触发；帮助与设置清单一致");

	// 终端获得焦点时按键交给终端。
	await page.locator("#sessions .session-row").first().click();
	await until(async () => (await state()).selected === session, "回到验收会话");
	if (!(await by("workspace-panel").isVisible())) await by("workspace-panel-toggle").click();
	await by("panel-terminal").click();
	await page.locator("#native-terminal-interrupt:not(:disabled)").waitFor({ timeout: 20000 });
	const terminal = page.frameLocator("#native-terminal-frame").locator(".xterm-helper-textarea");
	await terminal.focus();
	const terminalBefore = await collapsed();
	await page.keyboard.press("Control+b");
	await page.keyboard.press("Control+k");
	await setTimeout(300);
	assert.equal(await collapsed(), terminalBefore);
	// 搜索框自第 2 批起常驻：Ctrl+K 未被处理时焦点不进搜索框、筛选行不展开。
	assert.notEqual(await page.evaluate(() => document.activeElement?.id), "session-search");
	assert(await by("session-filters").isHidden());
	results.push("焦点在终端时 Ctrl+B、Ctrl+K 不改变侧栏与搜索");

	await writeFile(
		join(evidence, "result.json"),
		JSON.stringify({ results, prompts, requests: requests.map(({ prompt, summary }) => ({ prompt, summary })) }, null, 2),
	);
	console.log(`Windows 重新回答与快捷键验收通过：\n- ${results.join("\n- ")}`);
} catch (error) {
	await page?.screenshot({ path: join(evidence, "failure.png"), timeout: 2000 }).catch(() => {});
	await writeFile(
		join(evidence, "failure.json"),
		JSON.stringify({ results, requests: requests.map(({ prompt, summary }) => ({ prompt, summary })) }, null, 2),
	).catch(() => {});
	throw error;
} finally {
	longGate.resolve();
	summaryGate.resolve();
	await app?.close();
	server.closeAllConnections();
	await new Promise((resolveClose) => server.close(resolveClose));
}
