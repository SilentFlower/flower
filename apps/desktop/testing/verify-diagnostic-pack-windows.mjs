/**
 * 诊断包的 Windows 实机验收：三处入口、预览、大对话导出时窗口不卡、密钥与附件不在包里，再用开发者命令展开。
 * 用法：verify-diagnostic-pack-windows.mjs <EXE> <新证据目录> <Playwright>
 * 依赖源码里的 scripts/ 与 workbench/，放到 Windows 时要连同 node_modules 里的 jszip、yauzl 一起。
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openDiagnostics } from "../scripts/open-diagnostics.mjs";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

const [exeArg, evidenceArg, tooling] = process.argv.slice(2);
assert(
	process.platform === "win32" && tooling,
	"用法：verify-diagnostic-pack-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const { _electron: electron } = createRequire(join(resolve(tooling), "package.json"))("playwright");
const evidence = resolve(evidenceArg);
const workspace = join(evidence, "项目资料");
const profile = join(evidence, "profile");
const sessions = join(profile, "local-workbench", "sessions");
const target = join(evidence, "诊断.zip");
await mkdir(evidence);
await mkdir(workspace);
const apiKey = "qa-key-do-not-leak-91c2";
const answers = [];
const model = await startMockModel({ apiKey, attachmentReply: () => ({ text: answers.shift() ?? "好了。" }) });
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const settle = (id) =>
	by(id).evaluate((node) => Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished)));
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
async function boot() {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
		chromiumSandbox: true,
		timeout: 45_000,
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(
		({ dialog, shell }, paths) => {
			globalThis.opened = [];
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.workspace] });
			dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.target });
			shell.openPath = async (path) => {
				globalThis.opened.push(path);
				return "";
			};
		},
		{ workspace, target },
	);
	await page.waitForFunction(() => window.flower?.state().then(({ ready }) => ready));
	await page.waitForFunction(() => document.querySelector("#new-session")?.disabled === false);
}
async function shutdown() {
	const closed = app.close();
	await Promise.race([closed, delay(15_000)]);
	app = undefined;
}
async function ask(text) {
	const before = await page.locator(".task").count();
	await by("prompt").fill(text);
	await clickSend(page);
	await page.waitForFunction((count) => document.querySelectorAll(".task").length > count, before);
	await page.waitForFunction(() =>
		["succeeded", "failed"].includes([...document.querySelectorAll(".task .status")].at(-1)?.dataset.state),
	);
}
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时");
	app?.process().kill();
	process.exit(2);
}, 230_000);

try {
	await boot();
	const session = await page.evaluate(
		async ({ baseUrl, key }) => {
			await window.flower.saveModel({
				serviceId: "",
				name: "本机模型",
				baseUrl,
				modelId: "local-test",
				apiKey: key,
				capability: { mode: "none", contextWindow: "65536", levels: [] },
			});
			const id = await window.flower.chooseWorkspace();
			await window.flower.pasteText(id, "合同全文-哨兵");
			return id;
		},
		{ baseUrl: model.baseUrl, key: apiKey },
	);
	answers.push(`Key 是 ${apiKey}。\n稍等，我这就去查一下日志。`);
	await ask("帮我看看为什么启动不了");
	model.faults.push({ status: 401 });
	await ask("继续");

	// 入口一：出错的回复下方，直接选好这条对话。
	const button = page.locator(".message-error-actions").getByRole("button", { name: "导出诊断包", exact: true });
	await button.last().waitFor();
	await shot("1-出错的回复");
	await button.last().click();
	await by("diagnostics-conversation").filter({ hasText: "2 轮" }).waitFor();
	const chosen = () =>
		by("diagnostics-session-list")
			.locator("input:checked")
			.evaluateAll((boxes) => boxes.map(({ value }) => value));
	assert.deepEqual(await chosen(), [session]);
	await settle("diagnostics-dialog");
	await by("diagnostics-note").fill("说要去查就停住了");
	await shot("2-导出弹窗");
	await by("diagnostics-view").click();
	await by("diagnostics-feedback").filter({ hasText: "已打开整理好的文件夹" }).waitFor();
	await shot("3-看过内容");
	const folder = (await app.evaluate(() => globalThis.opened)).at(-1);
	assert((await readdir(folder)).includes("说明.md"));
	await by("diagnostics-save").click();
	await by("diagnostics-dialog").waitFor({ state: "hidden" });
	await stat(target);
	for (let wait = 0; wait < 20 && (await stat(folder).catch(() => undefined)); wait++) await delay(100);
	await assert.rejects(stat(folder), { code: "ENOENT" }, "关掉弹窗后不留对话内容");
	const { findings } = await openDiagnostics(target, join(evidence, "展开"));
	assert(
		findings.some((line) => /第 1 轮：模型说完接下来要做的事就停了/.test(line)),
		findings.join("\n"),
	);
	assert(findings.some((line) => /第 2 轮：失败/.test(line)));
	for (const name of ["说明.md", "时间线.md", "对话/01-对话.json", "日志/flower-desktop.log"])
		assert.doesNotMatch(await readFile(join(evidence, "展开", name), "utf8"), /do-not-leak|合同全文-哨兵/, name);
	console.log("出错的回复旁导出：两轮的问题都指出来了，密钥与附件正文不在包里");

	// 入口二、三：成功回复的「⋯」与侧栏对话菜单。
	await page.locator(".tier3-revise-turn:visible").first().click();
	await by("turn-revision-menu").getByRole("menuitem", { name: "回答有问题，导出诊断包…" }).click();
	await by("diagnostics-dialog").waitFor();
	await by("diagnostics-cancel").click();
	await page.locator('.managed-row[data-type="session"]').first().click({ button: "right" });
	await page.locator('[data-operation="diagnostics"]').click();
	await by("diagnostics-dialog").waitFor();
	await by("diagnostics-cancel").click();
	await by("theme-open").click();
	await by("settings-diagnostics").click();
	await by("diagnostics-checks").getByText("模型服务").waitFor();
	await page.waitForFunction(() => !document.querySelector("#diagnostics-checks").hasAttribute("data-busy"));
	await shot("4-诊断页");
	await shutdown();

	// 大对话：把这条对话扩成 300 轮、每轮约 20 万字的工具输出，导出时窗口仍要能响应。
	const file = join(sessions, `${session}.json`);
	const snapshot = JSON.parse(await readFile(file, "utf8"));
	const [base] = snapshot.requests;
	const big = "长输出 0123456789 abcdef\n".repeat(9000);
	snapshot.requests = [];
	snapshot.messages = [];
	const prompts = {};
	for (let index = 0; index < 300; index++) {
		const requestId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
		const at = base.startedAt + index * 1000;
		snapshot.requests.push({
			...base,
			requestId,
			input: `第 ${index} 问`,
			attachments: undefined,
			userMessageIndex: index * 4,
			startedAt: at,
			endedAt: at + 900,
		});
		prompts[requestId] = { input: `第 ${index} 问` };
		snapshot.messages.push(
			{ role: "user", content: `第 ${index} 问`, flowerRequestId: requestId, timestamp: at },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: `t${index}`, name: "run_command", arguments: { command: "dir" } }],
				stopReason: "toolUse",
				model: "local-test",
				timestamp: at,
			},
			{
				role: "toolResult",
				toolCallId: `t${index}`,
				toolName: "run_command",
				content: [{ type: "text", text: big }],
				isError: false,
				timestamp: at,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "好了。" }],
				stopReason: "stop",
				model: "local-test",
				timestamp: at,
			},
		);
	}
	snapshot.desktopMessages = prompts;
	await writeFile(file, JSON.stringify(snapshot));
	console.log(`大对话 ${((await stat(file)).size / 1048576).toFixed(0)} MB`);
	// 再添十几条较早的对话，看列表滚动、搜索与多选。
	const book = join(sessions, "..", "workbench.json");
	const saved = JSON.parse(await readFile(book, "utf8"));
	const source = saved.sessions.find(({ id }) => id === session);
	for (let extra = 0; extra < 14; extra++) {
		const id = `00000000-0000-4000-9000-${String(extra).padStart(12, "0")}`;
		const at = source.createdAt - (extra + 1) * 3_600_000;
		saved.sessions.push({
			...source,
			id,
			title: `核对第 ${extra + 1} 批订单的收货地址与付款方式`,
			createdAt: at,
			activeAt: at,
		});
		await writeFile(join(sessions, `${id}.json`), JSON.stringify({ ...snapshot, requests: [], messages: [] }));
	}
	await writeFile(book, JSON.stringify(saved));
	await boot();
	const started = Date.now();
	const preparing = page.evaluate((id) => window.flower.prepareDiagnosticPack({ sessions: [id] }), session);
	let slowest = 0;
	let done = false;
	preparing.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	// 每 50 毫秒问一次主进程，最慢的一次就是窗口卡住的时长。
	while (!done) {
		const from = Date.now();
		await app.evaluate(({ app: electronApp }) => electronApp.isReady());
		slowest = Math.max(slowest, Date.now() - from);
		await delay(50);
	}
	const pack = await preparing;
	const spent = Date.now() - started;
	await page.evaluate((id) => window.flower.saveDiagnosticPack(id), pack.id);
	console.log(
		`大对话整理 ${(spent / 1000).toFixed(1)} 秒，期间主进程最慢一次回应 ${slowest} 毫秒，省略：${pack.omitted.join("；")}，压缩后 ${((await stat(target)).size / 1048576).toFixed(1)} MB`,
	);
	assert(slowest < 500, "整理时主进程没有回应");
	assert(pack.omitted.length > 0, "超出上限要写明省略了什么");
	await page.evaluate(() => window.flower.discardDiagnosticPack());

	// 窄窗与深色。
	await page.evaluate(() => {
		document.documentElement.dataset.scheme = "dark";
	});
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await by("theme-open").click();
	await by("settings-diagnostics").click();
	await page.waitForFunction(() => document.querySelector("#diagnostics-checks").children.length > 1);
	assert.equal(await by("diagnostics-settings").evaluate((node) => node.scrollWidth <= node.clientWidth), true);
	await shot("5-诊断页-深色窄窗");
	await by("diagnostics-report").click();
	await by("diagnostics-conversation").filter({ hasText: "300 轮" }).waitFor();
	await settle("diagnostics-dialog");
	await shot("6-导出弹窗-深色窄窗");
	// 取消勾选就是不带对话，勾回来照常写明轮数。
	const row = by("diagnostics-session-list").getByRole("checkbox").first();
	await row.click();
	await by("diagnostics-count").filter({ hasText: "没有选，只带日志与配置" }).waitFor();
	assert(await by("diagnostics-conversation").isHidden());
	await shot("7-没有选对话");
	await row.click();
	await by("diagnostics-conversation").filter({ hasText: "300 轮" }).waitFor();
	// 搜索后再勾两条：一共三条，合在一起写明。
	await by("diagnostics-filter").fill("第 1");
	const shown = by("diagnostics-session-list").getByRole("checkbox");
	assert.equal(await shown.count(), 6, "第 1 批与第 10～14 批");
	await shown.nth(0).check();
	await shown.nth(3).check();
	await by("diagnostics-filter").fill("");
	await by("diagnostics-count").filter({ hasText: "已选 3 条" }).waitFor();
	await by("diagnostics-conversation").filter({ hasText: "3 条对话的原文" }).filter({ hasText: "300 轮" }).waitFor();
	await shot("8-选三条");
	const list = await by("diagnostics-session-list").evaluate((node) => [node.scrollWidth, node.clientWidth]);
	assert(list[0] <= list[1], `对话列表横向溢出 ${list}`);

	// 整理途中、压缩途中退出应用：都不留下写了一半的对话内容。
	const working = join(sessions, "..", "diagnostics");
	const exists = (path) =>
		stat(path).then(
			() => true,
			() => false,
		);
	const leave = async (when) => {
		const exited = new Promise((gone) => app.process().once("exit", gone));
		const from = Date.now();
		await app.evaluate(({ app: electronApp }) => setImmediate(() => electronApp.quit()));
		assert.notEqual(await Promise.race([exited, delay(15_000, "没退出")]), "没退出", `${when}退出超时`);
		app = undefined;
		assert.equal(await exists(working), false, `${when}退出后留下了整理好的文件夹`);
		assert.deepEqual(
			(await readdir(evidence)).filter((name) => name.endsWith(".tmp")),
			[],
			`${when}退出后留下了临时文件`,
		);
		console.log(`${when}退出：${Date.now() - from} 毫秒，没有残留`);
	};
	await page.evaluate((id) => {
		window.flower.prepareDiagnosticPack({ sessions: [id] }).catch(() => {});
	}, session);
	while (!(await exists(working))) await delay(20);
	await leave("整理途中");
	await boot();
	const again = await page.evaluate((id) => window.flower.prepareDiagnosticPack({ sessions: [id] }), session);
	await page.evaluate((id) => {
		window.flower.saveDiagnosticPack(id).catch(() => {});
	}, again.id);
	await delay(150);
	await leave("压缩途中");
	console.log("诊断包：三处入口、预览、清理、大对话、窄窗与途中退出，全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	globalThis.clearTimeout(watchdog);
	if (app) await shutdown().catch(() => {});
	await model.close();
}
