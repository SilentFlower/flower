import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { startHttpProxy } from "./fixtures/http-proxy.mjs";
import { startOAuthMcpServer } from "./fixtures/mcp-oauth-server.mjs";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 模型请求可靠性的 Windows 实机验收：net.fetch 流式、自动重试与失败说明、空闲超时、网络代理与 MCP 经代理。
// 代理阶段需要 *.flower.test 的自签证书（只用于本验收，主进程替身信任它），可用下面的命令生成到任意目录：
// openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 30 -subj "/CN=model.flower.test" \
//   -addext "subjectAltName=DNS:model.flower.test,DNS:mcp.flower.test,DNS:*.flower.test"
const {
	positionals: [productArg, evidenceArg, toolingArg],
	values: options,
} = parseArgs({
	allowPositionals: true,
	options: { tls: { type: "string" }, long: { type: "boolean" }, "system-pac": { type: "boolean" } },
});
assert(
	process.platform === "win32" && toolingArg && options.tls,
	"用法：verify-model-reliability-windows.mjs <正式 EXE> <新证据目录> <Playwright> --tls <证书目录> [--long] [--system-pac]",
);
const evidence = resolve(evidenceArg);
const workspace = join(evidence, "可靠性工作区");
const profile = join(evidence, "local-profile");
const logs = join(profile, "logs");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
const tls = {
	key: await readFile(join(resolve(options.tls), "key.pem")),
	cert: await readFile(join(resolve(options.tls), "cert.pem")),
};
await mkdir(evidence);
await mkdir(workspace);

const fixture = await startMockModel({ attachmentReply: () => ({ text: "已就绪。" }) });
const secure = await startMockModel({ tls, attachmentReply: () => ({ text: "经代理的回复。" }) });
const proxy = await startHttpProxy();
const oauth = await startOAuthMcpServer({ host: "mcp.flower.test", tls });
const secureBase = `https://model.flower.test:${secure.port}/compatible/v1`;

const results = [];
const shapes = {};
let app;
let page;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(
	() => {
		console.error("验收超时，结束应用进程");
		app?.process().kill();
		process.exit(2);
	},
	(options.long ? 1500 : 900) * 1000,
);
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
const replyText = (input) =>
	limit(task(input).locator(".markdown-reply").first().innerText(), "读取回复").catch(() => "");
const statusOf = (input) => limit(task(input).locator(".status").first().textContent(), "读取状态").catch(() => "");
const failureOf = (input) => limit(task(input).locator(".message-error").textContent(), "读取失败说明");
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
async function send(input) {
	await by("prompt").fill(input);
	await clickSend(page);
}
/** 读取全部运行日志行（含已归档文件）。 */
async function logLines() {
	const lines = [];
	const names = (await readdir(logs).catch(() => [])).filter((name) => /^flower-desktop.*\.log$/.test(name)).sort();
	for (const name of names) {
		for (const line of (await readFile(join(logs, name), "utf8")).split("\n")) if (line) lines.push(JSON.parse(line));
	}
	return lines;
}
/** 记下回复头状态文字的变化，直到请求结束。 */
async function watchStatus(input, terminal = /^(已完成|未完成|已取消)$/, attempts = 600) {
	const seen = [];
	await until(
		async () => {
			const text = await statusOf(input);
			if (text && seen.at(-1) !== text) seen.push(text);
			return terminal.test(text);
		},
		`等待「${input}」结束超时`,
		attempts,
	);
	return seen;
}
/** 在设置的「诊断」栏目选择代理方式并保存：「手动」填地址后点保存，其余方式即改即存。 */
async function chooseProxy(label, url) {
	await by("theme-open").click();
	await by("settings-diagnostics").click();
	await by("diagnostics-facts").locator("dd").first().waitFor();
	await by("proxy-mode").getByText(label, { exact: true }).click();
	if (label === "手动") {
		if (url !== undefined) await by("proxy-url").fill(url);
		await by("proxy-form").getByRole("button", { name: "保存" }).click();
	}
	await by("proxy-status").filter({ hasText: "已保存" }).waitFor();
}
async function closeSettings() {
	await by("settings-close-dialog").click();
}
/** 关闭应用；若仍有任务，确认框选择「仍然关闭」，超时则直接结束进程。 */
async function shutdown() {
	await limit(
		app.evaluate(() => {
			globalThis.flowerQA.answers = [0, 0];
		}),
		"设置关窗确认",
	).catch(() => {});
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
	// 在主进程替换系统接口：对话框只记录，浏览器登录由替身完成，只信任本验收的自签证书。
	await app.evaluate(({ dialog, net, session, shell }, root) => {
		const qa = { boxes: [], answers: [], opened: [] };
		globalThis.flowerQA = qa;
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
		dialog.showMessageBox = async (_window, options) => {
			qa.boxes.push(options.message);
			return { response: qa.answers.shift() ?? 1 };
		};
		// 模拟浏览器打开授权页：自动同意后跟随跳转回到本机回调。测试域名只能经代理解析，用应用的网络栈访问。
		shell.openExternal = async (url) => {
			qa.opened.push(url);
			void net.fetch(url).catch(() => {});
		};
		session.defaultSession.setCertificateVerifyProc((request, callback) =>
			callback(request.hostname.endsWith(".flower.test") ? 0 : -3),
		);
	}, workspace);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
}

/** 在主进程直接调用 net.fetch，记录响应或错误形态。
 * @param url 请求地址
 * @param init 请求选项（可序列化部分）
 * @returns 状态与指定响应头，或错误的名称、消息、代码与 cause 链
 */
function mainFetch(url, init) {
	return limit(
		app.evaluate(
			async ({ net }, { url, init }) => {
				const describe = (error, depth = 0) =>
					error && typeof error === "object" && depth < 4
						? {
								name: error.name,
								message: String(error.message).slice(0, 300),
								code: error.code,
								cause: describe(error.cause, depth + 1),
							}
						: undefined;
				try {
					const response = await net.fetch(url, init);
					const body = await response.text();
					return {
						status: response.status,
						retryAfter: response.headers.get("retry-after"),
						retryAfterMs: response.headers.get("retry-after-ms"),
						body: body.slice(0, 200),
					};
				} catch (error) {
					return { error: describe(error) };
				}
			},
			{ url, init },
		),
		"主进程 net.fetch",
	);
}

const chat = () => `${fixture.baseUrl}/chat/completions`;
const chatInit = {
	method: "POST",
	body: JSON.stringify({ model: "local-test", messages: [{ role: "user", content: "形态探针" }] }),
	redirect: "error",
};
const reg = (name) => {
	try {
		return execFileSync(
			"reg",
			["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings", "/v", name],
			{ encoding: "utf8" },
		)
			.trim()
			.split(/\s+/)
			.slice(3)
			.join(" ");
	} catch {
		return undefined;
	}
};

try {
	await boot();
	// 首次提交选择工作区并配置模型。
	await by("prompt").fill("准备可靠性验收");
	await clickSend(page);
	await until(async () => (await evaluate(() => window.flower.state())).selected);
	// 没有模型时，选定目录后直接进入模型设置，不要再按发送（首发流程见 windows-verification.md）。
	await by("model-dialog").waitFor();
	await by("base-url").fill(fixture.baseUrl);
	await by("model-id").fill(fixture.modelId);
	await by("save-settings").click();
	await by("model-form").waitFor({ state: "hidden" });
	if (await by("model-dialog").isVisible()) await closeSettings();
	await page.waitForFunction((id) => document.querySelector("#model").textContent === id, fixture.modelId);
	if (!(await page.locator(".task").count())) await clickSend(page);
	await task("准备可靠性验收").locator('.status[data-state="succeeded"]').waitFor({ timeout: 30000 });

	step("阶段 1a：net.fetch 承载的流式回复逐块到达");
	fixture.faults.push({ slow: { chunks: 10, gapMs: 500 } });
	await send("流式探针");
	const partial = await until(async () => {
		const text = await replyText("流式探针");
		return text.includes("片段2。") ? text : undefined;
	}, "流式回复未逐块显示");
	assert(!partial.includes("片段10。"), "首批分片显示时整段回复已到达，疑似被整体缓冲");
	assert.equal(await task("流式探针").locator(".status").getAttribute("data-state"), "running");
	await task("流式探针").locator('.status[data-state="succeeded"]').waitFor({ timeout: 30000 });
	assert.match(await replyText("流式探针"), /片段1。[\s\S]*片段10。/);
	results.push("流式回复在结束前逐块显示（显示到「片段2」时尚未收到「片段10」），最终完整");

	step("阶段 1b：流式回复中途停止");
	const interruptedBefore = fixture.observations.interrupted;
	fixture.faults.push({ slow: { chunks: 30, gapMs: 400 } });
	await send("停止探针");
	await until(async () => (await replyText("停止探针")).includes("片段3。"), "停止探针未开始输出");
	await task("停止探针").getByRole("button", { name: "取消任务" }).click();
	await task("停止探针").locator('.status[data-state="cancelled"]').waitFor({ timeout: 20000 });
	await until(() => fixture.observations.interrupted > interruptedBefore, "停止后服务端连接未关闭");
	const stoppedAt = await replyText("停止探针");
	await setTimeout(1500);
	assert.equal(await replyText("停止探针"), stoppedAt, "停止后仍在显示新分片");
	results.push("流式回复中途停止：状态为已取消，服务端连接随即关闭，不再显示新分片");

	step("阶段 1c：307 跳转不被跟随");
	let arrivals = fixture.observations.arrivals.length;
	fixture.faults.push({ redirect: 307 });
	await send("跳转探针");
	await task("跳转探针").locator('.status[data-state="failed"]').waitFor({ timeout: 30000 });
	await setTimeout(500);
	assert.equal(fixture.observations.redirected, 0, "跳转目标被请求");
	assert.equal(fixture.observations.arrivals.length - arrivals, 1, "跳转被拒属于确定性错误，不应重试");
	shapes.redirectFailure = await failureOf("跳转探针");
	results.push(`307 跳转：请求失败且不重试（${shapes.redirectFailure}），跳转目标未被请求`);

	step("阶段 1d：主进程 net.fetch 的错误与响应头形态");
	fixture.faults.push({ redirect: 307 });
	shapes.redirect = await mainFetch(chat(), chatInit);
	fixture.faults.push({ reset: true });
	shapes.reset = await mainFetch(chat(), chatInit);
	fixture.faults.push({ resetAfter: "断开之前" });
	shapes.resetAfter = await mainFetch(chat(), chatInit);
	fixture.faults.push({ status: 429, headers: { "retry-after": "2", "retry-after-ms": "1500" }, body: { error: {} } });
	shapes.retryAfter = await mainFetch(chat(), chatInit);
	const closed = createServer();
	closed.listen(0, "127.0.0.1");
	await once(closed, "listening");
	const closedPort = closed.address().port;
	await new Promise((done) => closed.close(done));
	shapes.refused = await mainFetch(`http://127.0.0.1:${closedPort}/compatible/v1/chat/completions`, chatInit);
	shapes.dns = await mainFetch("http://model.invalid/compatible/v1/chat/completions", chatInit);
	shapes.credentialsOmit = await mainFetch(chat(), { ...chatInit, credentials: "omit" });
	assert.equal(fixture.observations.redirected, 0, "主进程 net.fetch 跟随了跳转");
	assert.equal(shapes.retryAfter.retryAfter, "2");
	assert.equal(shapes.retryAfter.retryAfterMs, "1500");
	assert(shapes.reset.error && shapes.resetAfter.error && shapes.refused.error && shapes.redirect.error);
	assert.equal(shapes.credentialsOmit.status, 200);
	// 本机开着系统代理时，无法解析的域名由代理返回 502 而不是抛错，这里只记录形态。
	results.push(
		"net.fetch：Retry-After 与 retry-after-ms 可读；跳转、连接重置（响应前与输出中途）、拒绝连接均抛错，credentials 为 omit 时正常应答（形态见 shapes）",
	);

	step("阶段 2：503 → 429（Retry-After: 2）→ 连接重置 → 成功");
	const logBefore = (await logLines()).length;
	arrivals = fixture.observations.arrivals.length;
	fixture.faults.push({ status: 503 }, { status: 429, headers: { "retry-after": "2" } }, { reset: true });
	await send("重试序列");
	await until(
		async () => (await task("重试序列").locator(".status").first().getAttribute("data-state")) === "retrying",
		"没有进入重试等待",
	);
	await page.screenshot({ path: join(evidence, "01-重试等待.png") });
	// 重试倒计时用提醒色显示，不叠加首包前的扫光。
	const retryStyle = await limit(
		task("重试序列")
			.locator('.status[data-state="retrying"]')
			.first()
			.evaluate((node) => ({
				thinking: node.hasAttribute("data-thinking"),
				color: getComputedStyle(node).color,
				warn: getComputedStyle(document.documentElement).getPropertyValue("--warn").trim(),
			})),
		"读取重试样式",
	);
	assert.equal(retryStyle.thinking, false, "重试倒计时不应叠加扫光");
	shapes.retryStyle = retryStyle;
	const labels = await watchStatus("重试序列");
	assert.equal(labels.at(-1), "已完成", labels.join(" / "));
	for (const pattern of [
		/^服务暂不可用，\d 秒后第 1 次重试$/,
		/^请求过于频繁，\d 秒后第 2 次重试$/,
		/^连接中断，\d 秒后第 3 次重试$/,
	])
		assert(
			labels.some((label) => pattern.test(label)),
			`缺少 ${pattern}：${labels.join(" / ")}`,
		);
	assert.equal(await replyText("重试序列"), "已就绪。");
	assert.equal(fixture.observations.arrivals.length - arrivals, 4);
	const retryLog = await until(async () => {
		const lines = (await logLines()).slice(logBefore).filter(({ purpose }) => purpose === "chat");
		return lines.some(({ c }) => c === "model-attempt") ? lines : undefined;
	}, "运行日志缺少成功记录");
	assert.deepEqual(
		retryLog.map(({ c, attempt, status }) => [c, attempt, status]),
		[
			["model-retry", 1, 503],
			["model-retry", 2, 429],
			["model-retry", 3, undefined],
			["model-attempt", 4, 200],
		],
	);
	assert.equal(retryLog[2].code, "net::ERR_EMPTY_RESPONSE");
	shapes.retryLabels = labels;
	results.push(
		`重试序列：回复头依次显示 ${labels.filter((label) => /重试/.test(label)).join("、")}，最终完成；日志 3 条 model-retry`,
	);

	step("阶段 3：认证失败与长时间限流不重试");
	const noRetry = [
		["认证失败用例", { status: 401 }, "认证失败，请在模型设置中检查 API Key。（HTTP 401）"],
		["长时间限流用例", { status: 429, headers: { "retry-after": "120" } }, "请求过于频繁，请稍后重试。（HTTP 429）"],
	];
	for (const [input, fault, expected] of noRetry) {
		arrivals = fixture.observations.arrivals.length;
		fixture.faults.push(fault);
		const started = Date.now();
		await send(input);
		await task(input).locator('.status[data-state="failed"]').waitFor({ timeout: 20000 });
		assert(Date.now() - started < 10_000, `${input} 不应等待`);
		assert.equal(await failureOf(input), expected);
		assert.equal(fixture.observations.arrivals.length - arrivals, 1);
	}
	await page.screenshot({ path: join(evidence, "02-失败说明.png") });
	results.push("401 显示认证失败与 HTTP 401，Retry-After 120 直接显示请求过于频繁与 HTTP 429，均只请求一次");

	step("阶段 4：正文输出一半后断开");
	arrivals = fixture.observations.arrivals.length;
	fixture.faults.push({ resetAfter: "已经输出的一半" });
	await send("半途断开用例");
	await task("半途断开用例").locator('.status[data-state="failed"]').waitFor({ timeout: 20000 });
	assert.equal(fixture.observations.arrivals.length - arrivals, 1);
	assert.equal(await replyText("半途断开用例"), "已经输出的一半");
	assert.equal(await failureOf("半途断开用例"), "无法连接模型服务，请检查网络或代理设置。");
	await task("半途断开用例").getByRole("button", { name: "重试" }).click();
	await until(async () => (await page.locator(".task").filter({ hasText: "半途断开用例" }).count()) === 2);
	await task("半途断开用例").locator('.status[data-state="succeeded"]').waitFor({ timeout: 20000 });
	results.push("正文输出一半后断开：不自动重试，已输出文字保留，点「重试」后新一轮完成");

	step("阶段 5：重试等待期间停止");
	arrivals = fixture.observations.arrivals.length;
	fixture.faults.push({ status: 503, headers: { "retry-after": "5" } });
	await send("等待中停止");
	await until(async () => /秒后第 1 次重试/.test(await statusOf("等待中停止")), "没有显示重试倒计时");
	await task("等待中停止").getByRole("button", { name: "取消任务" }).click();
	await task("等待中停止").locator('.status[data-state="cancelled"]').waitFor({ timeout: 20000 });
	await setTimeout(6000);
	assert.equal(fixture.observations.arrivals.length - arrivals, 1);
	results.push("重试倒计时中点「取消任务」：状态为已取消，之后没有新的模型请求");

	if (options.long) {
		step("阶段 6a：持续输出 4 分钟的长回复");
		fixture.faults.push({ slow: { chunks: 241, gapMs: 1000 } });
		await send("长回复用例");
		await task("长回复用例").locator('.status[data-state="succeeded"]').waitFor({ timeout: 300_000 });
		assert.match(await replyText("长回复用例"), /片段241。$/);
		step("阶段 6b：输出后静默 130 秒");
		fixture.faults.push({ silenceMs: 130_000, text: "静默之前" });
		await send("静默超时用例");
		await task("静默超时用例").locator('.status[data-state="failed"]').waitFor({ timeout: 170_000 });
		assert.equal(await failureOf("静默超时用例"), "请求超时：模型服务连续 120 秒没有返回数据。");
		assert.equal(await statusOf("静默超时用例"), "未完成");
		assert.equal(await replyText("静默超时用例"), "静默之前");
		results.push("持续输出 4 分钟的回复完整收到；输出后静默超过 120 秒显示「请求超时」，状态为未完成而非已取消");
	}

	step("阶段 7：网络代理");
	shapes.systemProxy = {
		ProxyEnable: reg("ProxyEnable"),
		ProxyServer: reg("ProxyServer"),
		AutoConfigURL: reg("AutoConfigURL"),
	};
	await chooseProxy("手动", proxy.url);
	await page.screenshot({ path: join(evidence, "03-诊断代理手动.png") });
	await closeSettings();
	await evaluate(
		(baseUrl) =>
			window.flower.saveModel({
				serviceId: "",
				name: "代理夹具",
				baseUrl,
				modelId: "local-test",
				apiKey: "",
				capability: { mode: "none", contextWindow: "65536", levels: [] },
			}),
		secureBase,
	);
	await send("经代理请求");
	await task("经代理请求").locator('.status[data-state="succeeded"]').waitFor({ timeout: 30000 });
	assert.equal(await replyText("经代理请求"), "经代理的回复。");
	const tunnel = `model.flower.test:${secure.port}`;
	assert(
		proxy.observed.some(({ method, host }) => method === "CONNECT" && host === tunnel),
		"模型请求没有经过代理",
	);

	await chooseProxy("不使用代理");
	await closeSettings();
	const proxied = proxy.observed.length;
	await send("直连请求");
	await task("直连请求").locator('.status[data-state="failed"]').waitFor({ timeout: 40000 });
	assert.equal(await failureOf("直连请求"), "无法连接模型服务，请检查网络或代理设置。");
	assert.equal(proxy.observed.length, proxied, "不使用代理时仍经过了代理");
	const directLog = (await logLines()).findLast(({ c, purpose }) => c === "model-failed" && purpose === "chat");
	shapes.directCode = directLog?.code;

	await shutdown();
	await boot();
	await by("theme-open").click();
	await by("settings-diagnostics").click();
	await by("diagnostics-facts").locator("dd").first().waitFor();
	assert(await by("proxy-mode").locator('input[value="direct"]').isChecked(), "重启后代理设置未保留");
	assert.equal(await by("proxy-url").inputValue(), proxy.url);
	await page.screenshot({ path: join(evidence, "04-重启后不使用代理.png") });
	await closeSettings();

	// 跟随系统：只读记录本机系统代理，再看同一请求经系统代理后的错误代码是否与直连不同（无法解析的测试域名）。
	await chooseProxy("跟随系统");
	await closeSettings();
	await send("跟随系统请求");
	await task("跟随系统请求").locator('.status[data-state="failed"]').waitFor({ timeout: 40000 });
	const systemLog = (await logLines()).findLast(({ c, purpose }) => c === "model-failed" && purpose === "chat");
	shapes.systemCode = systemLog?.code;
	results.push(
		`代理：「手动」时模型请求经回环代理（CONNECT ${tunnel}）完成；「不使用代理」时直连失败（${shapes.directCode}）且代理无记录，重启后选项与地址保留；` +
			`「跟随系统」时同一请求的错误为 ${shapes.systemCode}（本机系统代理 ${JSON.stringify(shapes.systemProxy)}，只记录不断言）`,
	);

	step("阶段 8：MCP HTTP 与登录、令牌刷新经代理");
	await chooseProxy("手动", proxy.url);
	await closeSettings();
	const mcpUrl = oauth.url;
	const saved = await evaluate(
		(url) => window.flower.saveMcpServer({ name: "proxied-mcp", transport: "http", url }),
		mcpUrl,
	);
	const before = proxy.observed.length;
	await evaluate((id) => window.flower.mcpSignIn(id), saved.id);
	await until(
		async () =>
			(await evaluate(() => window.flower.listMcpServers())).servers.find(({ id }) => id === saved.id)?.status ===
			"connected",
		"MCP 登录后未连接",
	);
	// 测试域名只能经代理解析，HTTPS 隧道里看不到路径：代理记录到该主机的隧道，且夹具收到注册、换码与调用，即证明经过代理。
	const mcpHost = new URL(mcpUrl).host;
	assert(
		proxy.observed.slice(before).some(({ method, host }) => method === "CONNECT" && host === mcpHost),
		"MCP 请求没有经过代理",
	);
	assert.equal(oauth.observed.registrations, 1);
	assert.equal(oauth.observed.codes, 1);
	oauth.expire();
	await evaluate((id) => window.flower.refreshMcpServer(id), saved.id);
	await until(
		async () =>
			(await evaluate(() => window.flower.listMcpServers())).servers.find(({ id }) => id === saved.id)?.status ===
			"connected",
		"MCP 刷新后未连接",
	);
	assert.equal(oauth.observed.refreshes, 1);
	results.push(
		`MCP：手动代理下经隧道 ${mcpHost} 完成客户端注册、换取令牌与连接；令牌失效后经注入的网络栈刷新（只能经代理解析），状态为已连接`,
	);

	if (options["system-pac"]) {
		step("阶段 9：跟随系统 + PAC（会临时修改并恢复本机代理设置）");
		const original = reg("AutoConfigURL");
		const pac = createHttpServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/x-ns-proxy-autoconfig" });
			res.end(
				`function FindProxyForURL(url, host) { return dnsDomainIs(host, ".flower.test") ? "PROXY ${new URL(proxy.url).host}" : "DIRECT"; }`,
			);
		});
		pac.listen(0, "127.0.0.1");
		await once(pac, "listening");
		const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
		try {
			execFileSync("reg", [
				"add",
				key,
				"/v",
				"AutoConfigURL",
				"/t",
				"REG_SZ",
				"/d",
				`http://127.0.0.1:${pac.address().port}/proxy.pac`,
				"/f",
			]);
			await shutdown();
			await boot();
			await chooseProxy("跟随系统");
			await closeSettings();
			const tunnels = proxy.observed.length;
			await send("系统 PAC 请求");
			await task("系统 PAC 请求").locator('.status[data-state="succeeded"]').waitFor({ timeout: 40000 });
			assert(proxy.observed.slice(tunnels).some(({ method, host }) => method === "CONNECT" && host === tunnel));
			results.push("跟随系统：系统 PAC 指向回环代理时，模型请求经该代理完成");
		} finally {
			if (original === undefined) execFileSync("reg", ["delete", key, "/v", "AutoConfigURL", "/f"]);
			else execFileSync("reg", ["add", key, "/v", "AutoConfigURL", "/t", "REG_SZ", "/d", original, "/f"]);
			pac.close();
		}
	}

	await shutdown();
	await writeFile(join(evidence, "模型可靠性验收.json"), `${JSON.stringify({ results, shapes }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log(JSON.stringify(shapes, null, "\t"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "模型可靠性验收.json"),
		`${JSON.stringify({ results, shapes, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await shutdown();
	await Promise.all([fixture.close(), secure.close(), proxy.close(), oauth.close()]);
	globalThis.clearTimeout(watchdog);
}
