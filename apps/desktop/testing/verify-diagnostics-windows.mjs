import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { openDiagnostics } from "../scripts/open-diagnostics.mjs";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 运行日志、设置中的「诊断」与自动压缩设置的 Windows 实机验收，模型为本机回环夹具。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-diagnostics-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const workspace = join(evidence, "诊断工作区");
const profile = join(evidence, "local-profile");
const logs = join(profile, "logs");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);

const apiKey = "qa-key-do-not-leak-91c2";
const feature = "诊断特征原文-7d1e";
const secrets = [apiKey, feature, "mcp-token-do-not-leak", "header-secret-do-not-leak", "/compatible/v1"];
let summaries = 0;
// 手动压缩阶段放慢摘要应答，以便观察压缩进行中的按钮状态。
let summaryDelay = 0;
const fixture = await startMockModel({
	apiKey,
	async attachmentReply(messages) {
		const system = messages.find(({ role }) => role === "system")?.content;
		if (typeof system === "string" && system.includes("生成 Flower 会话检查点")) {
			summaries++;
			if (summaryDelay) await setTimeout(summaryDelay);
			return { text: "检查点：此前各轮都是填充记录。" };
		}
		return { text: "已记录。" };
	},
});

// 启动前放一个 8 天前的旧日志与一个接近 5MB 的当前日志，核对清理与轮转。
const day = 24 * 60 * 60 * 1000;
await mkdir(logs, { recursive: true });
const stale = join(logs, "flower-desktop-20200101-000000-000.log");
await writeFile(stale, '{"t":"2020-01-01T00:00:00.000Z","p":"main","c":"app-start"}\n');
await utimes(stale, new Date(Date.now() - 8 * day), new Date(Date.now() - 8 * day));
const filler = '{"t":"2026-12-07T00:00:00.000Z","p":"main","c":"filler"}\n';
await writeFile(join(logs, "flower-desktop.log"), filler.repeat(Math.floor((5 * 1024 * 1024 - 400) / filler.length)));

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
async function logFiles() {
	return (await readdir(logs)).filter((name) => /^flower-desktop.*\.log$/.test(name)).sort();
}
async function openSettings(setting) {
	await by("theme-open").click();
	await page.locator(`[data-setting="${setting}"]`).click();
}
/** 关闭应用；若仍有任务，确认框选择「仍然关闭」，超时则直接结束进程。 */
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
	// 在主进程替换系统接口：对话框、打开目录与剪贴板只记录，不影响用户桌面。
	await app.evaluate(
		({ clipboard, dialog, shell }, { root, exported }) => {
			const qa = { boxes: [], answers: [], opened: [], copied: [] };
			globalThis.flowerQA = qa;
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
			dialog.showSaveDialog = async () => ({ canceled: false, filePath: exported });
			dialog.showMessageBox = async (_window, options) => {
				qa.boxes.push(options.message);
				return { response: qa.answers.shift() ?? 1 };
			};
			shell.openPath = async (path) => {
				qa.opened.push(path);
				return "";
			};
			clipboard.writeText = (text) => qa.copied.push(text);
		},
		{ root: workspace, exported: join(evidence, "诊断导出.zip") },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
}

try {
	await boot();
	step("阶段 1：日志位置、旧文件清理与轮转");
	await until(async () => !(await logFiles()).includes("flower-desktop-20200101-000000-000.log"), "8 天前的日志未清理");
	await by("prompt").fill(`准备 ${feature}`);
	await clickSend(page);
	await until(async () => (await evaluate(() => window.flower.state())).selected);
	// 没有模型时，选定目录后直接进入模型设置，不要再按发送（首发流程见 windows-verification.md）。
	await by("model-dialog").waitFor();
	await by("base-url").fill(fixture.baseUrl);
	await by("model-id").fill(fixture.modelId);
	await by("api-key").fill(apiKey);
	await by("save-settings").click();
	await by("model-form").waitFor({ state: "hidden" });
	if (await by("model-dialog").isVisible()) await by("settings-close-dialog").click();
	await page.waitForFunction((id) => document.querySelector("#model").textContent === id, fixture.modelId);
	if (!(await page.locator(".task").count())) await clickSend(page);
	assert.equal(await settled(`准备 ${feature}`), "succeeded");
	// 连接失败的 MCP 服务写一条 mcp-failed，核对地址中的令牌与请求头不进日志。
	const closed = createServer();
	closed.listen(0, "127.0.0.1");
	await once(closed, "listening");
	const closedPort = closed.address().port;
	await new Promise((done) => closed.close(done));
	const broken = await evaluate(
		(port) =>
			window.flower.saveMcpServer({
				name: "broken-mcp",
				transport: "http",
				url: `http://127.0.0.1:${port}/mcp?token=mcp-token-do-not-leak`,
				headers: { authorization: "Bearer header-secret-do-not-leak" },
			}),
		closedPort,
	);
	await evaluate((id) => window.flower.refreshMcpServer(id).catch(() => {}), broken.id);
	for (let index = 1; index <= 3; index++) {
		await send(`第 ${index} 问 ${feature}`);
		assert.equal(await settled(`第 ${index} 问 ${feature}`), "succeeded");
	}
	const files = await until(async () => {
		const names = await logFiles();
		return names.length >= 2 ? names : undefined;
	}, "日志没有轮转");
	for (const name of files) assert((await stat(join(logs, name))).size <= 5 * 1024 * 1024, name);
	record.logFiles = files;
	results.push(`日志位于 ${logs}；8 天前的文件已清理；超过 5MB 后轮转为 ${files.join("、")}，单个文件不超过 5MB`);

	step("阶段 2：日志内容");
	let text = "";
	const lines = [];
	for (const name of await logFiles()) {
		const content = await readFile(join(logs, name), "utf8");
		text += content;
		for (const line of content.split("\n")) if (line) lines.push(JSON.parse(line));
	}
	const fresh = lines.filter(({ c }) => c !== "filler");
	for (const line of fresh) for (const key of ["t", "p", "c"]) assert(key in line, `${key}：${JSON.stringify(line)}`);
	const start = fresh.find(({ c }) => c === "app-start");
	assert.equal(start.electron, await qa(() => process.versions.electron));
	const attempt = fresh.findLast(({ c, purpose }) => c === "model-attempt" && purpose === "chat");
	for (const key of ["host", "status", "durationMs", "retries"]) assert(key in attempt, key);
	assert(
		fresh.some(({ c, server }) => c === "mcp-failed" && server === "broken-mcp"),
		"缺少 MCP 连接失败记录",
	);
	for (const secret of secrets) assert(!text.includes(secret), `日志含有 ${secret}`);
	record.sample = { start, attempt, mcp: fresh.find(({ c }) => c === "mcp-failed") };
	results.push(
		"每行可解析为 JSON，含 t、p、c 与 host、status、durationMs、retries；不含提问原文、API Key、MCP 令牌与请求头、Base URL 路径",
	);

	step("阶段 3：设置中的「诊断」");
	await openSettings("diagnostics");
	const facts = await by("diagnostics-facts").innerText();
	for (const value of await qa(() => [process.versions.electron, process.versions.chrome, process.versions.node]))
		assert(facts.includes(value), `版本信息缺少 ${value}`);
	// 日志目录在「运行日志」组的设置行里（D1）。
	assert.equal(await by("diagnostics-log-path").textContent(), logs, "运行日志组缺少日志目录");
	await by("diagnostics-open-logs").click();
	await until(async () => (await qa(() => globalThis.flowerQA.opened)).length === 1);
	assert.deepEqual(await qa(() => globalThis.flowerQA.opened), [logs]);
	await by("diagnostics-copy").click();
	await by("diagnostics-status").filter({ hasText: "已复制诊断信息" }).waitFor();
	const [copied] = await qa(() => globalThis.flowerQA.copied);
	assert.match(copied, /^Flower Desktop 诊断信息/);
	assert.match(copied, /API Key 已设置/);
	for (const secret of secrets) assert(!copied.includes(secret), `诊断信息含有 ${secret}`);
	await page.screenshot({ path: join(evidence, "01-诊断页.png") });
	const overflow = await evaluate(() => {
		const pane = document.getElementById("diagnostics-settings");
		return [pane.scrollWidth, pane.clientWidth];
	});
	assert(overflow[0] <= overflow[1], `诊断页横向溢出 ${overflow}`);
	results.push(
		"诊断页显示 Electron、Chromium、Node 版本与日志目录；打开日志目录调用系统打开该目录；复制的诊断信息不含密钥",
	);

	step("阶段 4：导出不带对话的诊断包（带对话的见 verify-diagnostic-pack-windows.mjs）");
	await by("diagnostics-report").click();
	for (const box of await by("diagnostics-session-list").locator("input:checked").all()) await box.click();
	await by("diagnostics-count").filter({ hasText: "没有选" }).waitFor();
	await by("diagnostics-save").click();
	await by("diagnostics-dialog").waitFor({ state: "hidden" });
	const { manifest } = await openDiagnostics(join(evidence, "诊断导出.zip"), join(evidence, "诊断导出"));
	assert.deepEqual(manifest.sessions, []);
	const exported = await readFile(join(evidence, "诊断导出", "说明.md"), "utf8");
	const exportedLogs = await readFile(join(evidence, "诊断导出", "日志", "flower-desktop.log"), "utf8");
	assert.match(exported, /Flower Desktop 诊断信息/);
	assert.match(exportedLogs, /"c":"model-attempt"/);
	for (const text of [exported, exportedLogs]) {
		for (const secret of secrets) assert(!text.includes(secret), `诊断包含有 ${secret}`);
		assert(!text.includes("已记录。"), "诊断包含有回复正文");
	}
	// 下一阶段起不使用代理，重启后核对保留。
	// 「不使用代理」即改即存，没有保存按钮。
	await by("proxy-mode").getByText("不使用代理", { exact: true }).click();
	await by("proxy-status").filter({ hasText: "已保存" }).waitFor();
	assert(await by("proxy-url-field").isHidden());
	await by("settings-close-dialog").click();
	results.push("不带对话的诊断包含诊断信息与日志，不含会话正文与密钥");

	step("阶段 5：自动压缩阈值 50%");
	await evaluate(
		({ baseUrl, key }) =>
			window.flower.saveModel({
				serviceId: "",
				name: "小窗口夹具",
				baseUrl,
				modelId: "local-test",
				apiKey: key,
				capability: { mode: "none", contextWindow: "16384", levels: [] },
			}),
		{ baseUrl: fixture.baseUrl, key: apiKey },
	);
	await openSettings("models");
	// 阈值滑杆即改即存：Home 键移到最小值 50%。
	await by("compaction-threshold").focus();
	await page.keyboard.press("Home");
	await by("compaction-status").filter({ hasText: "已保存" }).waitFor();
	assert.equal(await by("compaction-threshold-value").textContent(), "50%");
	await page.screenshot({ path: join(evidence, "02-自动压缩设置.png") });
	await by("settings-close-dialog").click();
	const session = (await evaluate(() => window.flower.state())).selected;
	let usage;
	let turn = 0;
	const padding = "old_record ".repeat(300);
	while (!summaries && turn < 20) {
		turn++;
		usage = await evaluate((id) => window.flower.contextUsage(id), session);
		await send(`阈值第 ${turn} 轮 ${padding}`);
		assert.equal(await settled(`阈值第 ${turn} 轮`), "succeeded");
	}
	assert(summaries > 0, "没有触发自动压缩");
	record.threshold = { turn, before: usage };
	assert(usage.tokens / usage.limit < 0.8, `压缩前已用 ${usage.tokens}/${usage.limit}，未早于缺省的 80%`);
	await page.getByText("以上对话已自动压缩为摘要").first().waitFor();
	results.push(
		`阈值 50%：上一轮后已用 ${usage.tokens}/${usage.limit}（${Math.round((usage.tokens / usage.limit) * 100)}%）时，第 ${turn} 轮触发自动压缩并显示分隔`,
	);

	step("阶段 6：关闭自动压缩后的上下文已满与手动压缩入口");
	await openSettings("models");
	await by("compaction-auto").click();
	assert.equal(await by("compaction-auto").getAttribute("aria-checked"), "false");
	assert(await by("compaction-threshold").isDisabled());
	await by("compaction-status").filter({ hasText: "已保存" }).waitFor();
	await by("settings-close-dialog").click();
	const summariesBefore = summaries;
	let full;
	for (let index = 1; index <= 20 && !full; index++) {
		const input = `关闭后第 ${index} 轮 ${padding}`;
		await send(input);
		if ((await settled(`关闭后第 ${index} 轮`)) === "failed") full = `关闭后第 ${index} 轮`;
	}
	assert(full, "关闭自动压缩后没有出现上下文已满");
	assert.equal(summaries, summariesBefore, "关闭自动压缩后仍发起了摘要请求");
	assert.equal(
		await task(full).locator(".message-error").textContent(),
		"上下文已满。自动压缩已关闭，请先压缩上下文后再重试。",
	);
	const compact = task(full).locator(".message-error-actions").getByRole("button", { name: "压缩上下文" });
	await compact.waitFor();
	await page.screenshot({ path: join(evidence, "03-上下文已满.png") });
	summaryDelay = 3000;
	await compact.click();
	// 压缩进行中，失败说明旁的按钮与详情卡一致地改为可取消。
	await until(async () => (await compact.getAttribute("title")) === "取消压缩，保留原上下文", "压缩中按钮说明未更新");
	await page.locator(".toast").filter({ hasText: "已压缩上下文，后续以摘要续接。" }).waitFor({ timeout: 60000 });
	assert(summaries > summariesBefore, "手动压缩没有调用模型");
	results.push(
		"关闭自动压缩后上下文已满：不发摘要请求，失败说明为「上下文已满…」，旁边的「压缩上下文」可用，点击后提示已压缩",
	);

	step("阶段 7：重启后设置保留");
	await shutdown();
	await boot();
	await openSettings("models");
	assert.equal(await by("compaction-auto").getAttribute("aria-checked"), "false");
	assert.equal(await by("compaction-threshold").inputValue(), "50");
	await page.locator('[data-setting="diagnostics"]').click();
	await by("diagnostics-facts").locator("dd").first().waitFor();
	assert(await by("proxy-mode").locator('input[value="direct"]').isChecked());
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 710));
	await page.waitForFunction(() => innerWidth === 660);
	await page.screenshot({ path: join(evidence, "04-窄窗诊断页.png") });
	const narrow = await evaluate(() => {
		const pane = document.getElementById("diagnostics-settings");
		return [pane.scrollWidth, pane.clientWidth];
	});
	assert(narrow[0] <= narrow[1], `窄窗诊断页横向溢出 ${narrow}`);
	results.push("重启后自动压缩（关闭、50%）与代理（不使用代理）保留；660 像素窄窗诊断页无横向溢出");

	await shutdown();
	await writeFile(join(evidence, "诊断验收.json"), `${JSON.stringify({ results, record }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "诊断验收.json"),
		`${JSON.stringify({ results, record, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await shutdown();
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
