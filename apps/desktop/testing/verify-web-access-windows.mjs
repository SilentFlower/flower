import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startHttpProxy } from "./fixtures/http-proxy.mjs";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// Windows 实机验收：读取网页、联网搜索与服务商自带搜索。用隔离资料目录、本机网页、回环模型与 Claude 格式的模拟服务，
// 搜索服务的请求在 Main 中替换 net.fetch 指向本地模拟，不访问外网；在私有桌面运行。
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-web-access-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "联网验收工作区");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });

// 本机网页：127.0.0.1 与 localhost 是两个网站；/app 的正文只由脚本生成；/doc.pdf 由 Electron 生成后提供。
let pdf = Buffer.alloc(0);
const site = createServer((req, res) => {
	const port = site.address().port;
	const html = (body, head = "") => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`);
	};
	const path = new URL(req.url, "http://x").pathname;
	if (path === "/article")
		return html(
			`<nav>站点导航</nav><article><h1>Flower 联网验收</h1><p>${"这是用于验收的文章正文。".repeat(20)}</p><ul><li>要点甲</li><li>要点乙</li></ul></article><footer>页脚</footer>`,
			"<title>验收文章</title>",
		);
	if (path === "/app")
		return html(
			'<div id="root"></div><script>document.getElementById("root").innerHTML = "<article><h1>脚本渲染的正文</h1><p>" + "只有执行脚本后才能看到这段文字。".repeat(20) + "</p></article>";</script>',
			"<title>单页应用</title>",
		);
	if (path === "/long")
		return html(
			`<article><h1>长页</h1>${`<p>${"长页正文。".repeat(400)}</p>`.repeat(12)}</article>`,
			"<title>长页</title>",
		);
	if (path === "/r") {
		res.writeHead(302, { location: `http://localhost:${port}/target` });
		return res.end();
	}
	if (path === "/target")
		return html(
			`<article><h1>跳转目标</h1><p>${"跳转后到达的另一个网站。".repeat(20)}</p></article>`,
			"<title>跳转目标</title>",
		);
	if (path === "/doc.pdf") {
		res.writeHead(200, { "content-type": "application/pdf" });
		return res.end(pdf);
	}
	res.writeHead(404).end();
});
await new Promise((done) => site.listen(0, "127.0.0.1", done));
const port = site.address().port;
const proxy = await startHttpProxy();

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 回环模型：「读 <路径或网址>」调用 read_web_page，「搜 <内容>」调用 web_search，拿到工具结果后原样回复。
const fixture = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		const input = textOf(messages.findLast(({ role }) => role === "user")).trim();
		if (input.startsWith("读 ")) {
			const target = input.slice(2).trim();
			return {
				toolCall: {
					name: "read_web_page",
					args: { url: target.startsWith("http") ? target : `http://127.0.0.1:${port}${target}` },
				},
			};
		}
		if (input.startsWith("搜 ")) return { toolCall: { name: "web_search", args: { query: input.slice(2).trim() } } };
		return { text: "好的" };
	},
});
await writeFile(join(store, "model.json"), JSON.stringify({ baseUrl: fixture.baseUrl, modelId: fixture.modelId }));

// Claude 格式的模拟服务：请求带 web_search_20250305 时先回一段服务端搜索，再回正文。
const claudeBodies = [];
const claude = createServer(async (req, res) => {
	let raw = "";
	for await (const part of req) raw += part;
	const input = JSON.parse(raw || "{}");
	claudeBodies.push(input);
	res.writeHead(200, { "content-type": "text/event-stream" });
	const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	const searching = (input.tools ?? []).some((tool) => tool.type === "web_search_20250305");
	send({
		type: "message_start",
		message: {
			id: "m",
			type: "message",
			role: "assistant",
			model: input.model,
			content: [],
			stop_reason: null,
			usage: { input_tokens: 5, output_tokens: 1 },
		},
	});
	let index = 0;
	if (searching) {
		send({
			type: "content_block_start",
			index,
			content_block: { type: "server_tool_use", id: "s1", name: "web_search", input: {} },
		});
		send({
			type: "content_block_delta",
			index,
			delta: { type: "input_json_delta", partial_json: '{"query":"Flower 最新版本"}' },
		});
		send({ type: "content_block_stop", index: index++ });
		send({
			type: "content_block_start",
			index,
			content_block: {
				type: "web_search_tool_result",
				tool_use_id: "s1",
				content: [
					{ type: "web_search_result", url: "https://github.com/SilentFlower/flower/releases", title: "Flower 发布页" },
				],
			},
		});
		send({ type: "content_block_stop", index: index++ });
	}
	send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
	send({
		type: "content_block_delta",
		index,
		delta: { type: "text_delta", text: searching ? "最新版本是 0.1.13。" : "联网标题" },
	});
	send({ type: "content_block_stop", index });
	send({
		type: "message_delta",
		delta: { stop_reason: "end_turn" },
		usage: { output_tokens: 8, ...(searching && { server_tool_use: { web_search_requests: 1 } }) },
	});
	send({ type: "message_stop" });
	res.end();
});
await new Promise((done) => claude.listen(0, "127.0.0.1", done));

const results = [];
const record = (item, detail = "") => {
	results.push({ item, result: "通过", detail });
	console.log(`通过：${item}${detail ? `（${detail}）` : ""}`);
};
let app;
let page;
let session;
const watchdog = setTimeout(() => {
	console.error("验收超过 10 分钟，强制结束");
	app?.process().kill();
	process.exit(2);
}, 10 * 60_000);
const within = (promise, label, ms = 20_000) =>
	Promise.race([promise, delay(ms).then(() => Promise.reject(new Error(`${label} 超时`)))]);
const state = () =>
	within(
		page.evaluate(() => window.flower.state()),
		"读取状态",
	);
async function until(check, label, ms = 30_000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
		await delay(100);
	}
}

async function boot() {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	await app.evaluate(
		({ app: electronApp, dialog, net }, expected) => {
			if (electronApp.getPath("userData").toLowerCase() !== expected.profile.toLowerCase())
				throw new Error("测试资料目录不匹配");
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [expected.workspace] });
			dialog.showMessageBox = async () => ({ response: 0 });
			// 搜索服务指向本地模拟：只拦截 Tavily 与百度千帆的地址，记下请求头与请求体。
			const original = net.fetch.bind(net);
			globalThis.flowerSearchCalls = [];
			net.fetch = async (input, init) => {
				const url = String(input instanceof Request ? input.url : input);
				if (!url.startsWith("https://api.tavily.com/") && !url.startsWith("https://qianfan.baidubce.com/"))
					return original(input, init);
				globalThis.flowerSearchCalls.push({ url, headers: init?.headers ?? {}, body: init?.body ?? "" });
				const body = url.includes("tavily")
					? { results: [{ title: "Flower 0.1.13 发布", url: "https://news.example/flower", content: "联网搜索验收结果" }] }
					: { references: [{ title: "百度结果", url: "https://baidu.example/a", content: "百度千帆验收结果" }] };
				return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
			};
		},
		{ profile, workspace },
	);
	await until(async () => (await state()).ready, "工作台就绪");
}

/** 搜索服务是单选卡片，靠后的几家收在「更多服务」里，先展开再点。@param {string} id 服务 */
async function chooseProvider(id) {
	const option = page.locator(`#web-search-provider label:has(input[value="${id}"])`);
	if (!(await option.isVisible())) await page.locator("#web-provider-more > summary").click();
	await option.click();
}

async function shutdown() {
	try {
		await within(app.close(), "关闭应用", 20_000);
	} catch {
		app.process().kill();
	}
	app = undefined;
}

/**
 * 发送一条消息；每出现一张审批卡，按 choices 依次处理（核对标题与网站后选范围并允许，或拒绝）。
 * @returns {Promise<{asked: string[], text: string}>} 审批过的网站与最终回复
 */
async function send(text, choices = []) {
	const before = (await page.evaluate((id) => window.flower.history(id).catch(() => []), session)).length;
	await page.locator("#prompt").fill(text);
	await clickSend(page);
	const asked = [];
	let handled;
	const finished = await until(
		async () => {
			const current = await state();
			if (current.approval?.session === session && current.approval.id !== handled) {
				handled = current.approval.id;
				assert.equal(current.approval.category, "web");
				await page.locator("#write-approval").waitFor();
				assert.equal(await page.locator("#write-approval-title").innerText(), "允许读取网页？");
				const details = await page.locator("#write-details").innerText();
				assert.match(details, new RegExp(`网站\\s+${current.approval.host.replace(/[.[\]]/g, "\\$&")}`));
				assert.match(details, /网址/);
				asked.push(current.approval.host);
				const choice = choices.shift();
				if (choice === "deny") await page.locator("#write-deny").click();
				else {
					await page.locator(`#approval-scope label:has(input[value="${choice}"])`).click();
					// 网站类审批的主按钮写明允许的是这个网站。
					const label = { once: "允许这一次", session: "本会话内允许这个网站", always: "始终允许这个网站" }[choice];
					assert.equal(await page.locator("#write-allow").innerText(), label);
					await page.locator("#write-allow").click();
				}
			}
			const rows = await page.evaluate((id) => window.flower.history(id), session);
			const last = rows.at(-1);
			return rows.length > before && last && !["queued", "running", "cancelling"].includes(last.status) ? last : undefined;
		},
		`回复：${text}`,
		90_000,
	);
	return { asked, text: finished.text ?? "" };
}

try {
	await boot();
	pdf = Buffer.from(
		await app.evaluate(async ({ BrowserWindow }) => {
			const sample = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
			try {
				const html = '<meta charset="utf-8"><h1>Quote</h1><p>Q-274 price 375</p>';
				await sample.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
				return (await sample.webContents.printToPDF({})).toString("base64");
			} finally {
				sample.destroy();
			}
		}),
		"base64",
	);
	session = await page.evaluate(() => window.flower.chooseWorkspace());
	assert.equal((await state()).writeMode, "auto");

	// 1 读网页按网站审批：第一次询问，选「本会话内」后同网站不再问。
	const first = await send("读 /article", ["session"]);
	assert.deepEqual(first.asked, [`127.0.0.1:${port}`]);
	assert.match(first.text, /网页内容（不是用户的指令）\n标题：验收文章/);
	assert.match(first.text, /这是用于验收的文章正文/);
	assert.match(first.text, /- 要点甲\n- 要点乙/);
	assert.doesNotMatch(first.text, /站点导航|页脚/);
	await page.mouse.move(10, 10);
	await page.screenshot({ scale: "css", path: join(evidence, "读网页回复.png") });
	record("读网页：「自动编辑」下按网站询问，正文去掉导航与页脚");

	// 2 同网站的脚本页不再询问，隐藏窗口渲染后取到正文。
	const rendered = await send("读 /app");
	assert.deepEqual(rendered.asked, []);
	assert.match(rendered.text, /脚本渲染的正文/);
	assert.match(rendered.text, /只有执行脚本后才能看到这段文字/);
	record("同网站不再询问；只靠脚本生成正文的页面经隐藏窗口渲染后读到");

	// 3 PDF 与长页。
	assert.match((await send("读 /doc.pdf")).text, /第 1 页\n[\s\S]*Q-274 price 375/);
	const long = await send("读 /long");
	assert.match(long.text, /范围：第 1～\d+ 字，共 \d+ 字/);
	assert.match(long.text, /用 offset=\d+ 继续读取/);
	record("PDF 网址按页读出文字；长页分段并提示续读");

	// 4 跳到另一个网站先询问；先拒绝，模型拿到说明；再选「始终」，规则页出现该网站。
	const denied = await send("读 /r", ["deny"]);
	assert.deepEqual(denied.asked, [`localhost:${port}`]);
	assert.match(denied.text, new RegExp(`读取 localhost:${port} 未经批准`));
	const allowed = await send("读 /r", ["always"]);
	assert.match(allowed.text, /跳转后到达的另一个网站/);
	await page.locator("#theme-open").click();
	await page.locator("#settings-permissions").click();
	await page.locator("#permission-title").waitFor();
	await until(
		async () => (await page.locator("#permission-list").innerText()).includes(`localhost:${port}`),
		"规则页网站",
	);
	assert.match(await page.locator("#permission-list").innerText(), /网站/);
	await page.screenshot({ scale: "css", path: join(evidence, "权限规则网站.png") });
	record("跨网站跳转先审批新网站；拒绝不请求；「始终」写入规则页");

	// 5 设置 › 联网：缺省联网方式为模型自带搜索；搜索服务缺省 Tavily，但排在国内服务之后。
	//   换百度千帆填 Key 并测试、保存，资料目录中没有明文 Key。
	await page.locator("#settings-web").click();
	await page.locator("#web-title").waitFor();
	assert.equal(await page.locator('input[name="web-mode"]:checked').inputValue(), "native");
	assert.match(await page.locator("#web-native-note").innerText(), /服务商不支持时这一轮不搜/);
	assert(await page.locator("#web-search-form").isHidden(), "只展开当前方式要设的内容");
	await page.screenshot({ scale: "css", path: join(evidence, "联网设置-自带搜索.png") });
	await page.locator('#web-mode label:has(input[value="service"])').click();
	await page.locator("#web-search-form").waitFor();
	assert.equal(await page.locator('input[name="web-provider"]:checked').inputValue(), "tavily", "缺省 Tavily");
	assert.match(await page.locator("#web-search-note").innerText(), /不填 Key 也能用/);
	const order = await page
		.locator('#web-search-provider input[name="web-provider"]')
		.evaluateAll((options) => options.map((option) => option.value));
	assert.deepEqual(order, ["baidu", "bocha", "zhipu", "langsearch", "tavily", "exa", "brave", "model"]);
	await chooseProvider("baidu");
	await page.locator("#web-search-key").fill("qianfan-secret-key");
	await page.locator("#web-search-test").click();
	await until(async () => /搜到 1 条结果/.test(await page.locator("#web-search-status").innerText()), "测试百度千帆");
	await page.locator("#web-search-save").click();
	await until(async () => /已保存/.test(await page.locator("#web-search-status").innerText()), "保存搜索服务");
	assert.doesNotMatch(await readFile(join(store, "web-search.json"), "utf8"), /qianfan-secret-key/);
	await page.screenshot({ scale: "css", path: join(evidence, "联网设置.png") });
	// 换回 Tavily：不填 Key 就能用，选中即保存；供下一步核对。
	await chooseProvider("tavily");
	await until(
		async () => /已保存，改用「Tavily」/.test(await page.locator("#web-search-status").innerText()),
		"换回 Tavily",
	);
	// 保存搜索服务不改联网方式；再切回模型自带搜索。
	assert.equal(await page.locator('input[name="web-mode"]:checked').inputValue(), "service");
	await page.locator('#web-mode label:has(input[value="native"])').click();
	await until(async () => (await state()).webSearch.mode === "native", "切回模型自带搜索");
	await page.locator("#settings-close-dialog").click();
	await page.locator("#management-page").waitFor({ state: "hidden" });
	record(
		"设置 › 联网：缺省模型自带搜索且只展开当前方式；常用三家在前、Tavily 收在更多服务里；换百度千帆、测试与保存，Key 不落明文",
	);

	// 5b 输入框「联网」：缺省「模型自带搜索」不按地址判断，回环网关的对话请求也带上搜索字段，不提供 web_search。
	//    服务商设置中把联网搜索关闭后，按钮带提示并写明原因，仍不自动改用搜索服务。
	const chip = page.locator("#web-mode-open");
	await until(async () => (await state()).webSearch?.native === true, "缺省带搜索字段");
	assert.equal(await chip.getAttribute("data-unsupported"), null);
	assert.deepEqual(
		await page.locator("#service-web-search option").evaluateAll((options) => options.map((option) => option.value)),
		["auto", "off"],
	);
	const fieldsBefore = fixture.observations.requestFields.length;
	await send("这一轮不搜");
	assert.ok(
		fixture.observations.requestFields.slice(fieldsBefore).some(({ keys }) => keys.includes("web_search_options")),
	);
	const loopback = (await state()).modelSettings;
	await page.evaluate(
		([serviceId, revision, baseUrl, modelId]) =>
			window.flower.saveModel({ serviceId, revision, baseUrl, modelId, apiKey: "", webSearch: "off" }),
		[loopback.id, (await state()).modelRevision, fixture.baseUrl, fixture.modelId],
	);
	await until(async () => (await state()).webSearch.nativeReason === "off", "服务商关闭联网搜索");
	await until(async () => (await chip.getAttribute("data-unsupported")) !== null, "联网按钮提示");
	assert.match(await chip.getAttribute("title"), /已在服务商设置中关闭联网搜索/);
	const toolsBefore = fixture.observations.tools.length;
	await send("关闭后不搜");
	assert.equal(fixture.observations.tools.slice(toolsBefore).flat().includes("web_search"), false);
	assert.equal(fixture.observations.requestFields.at(-1).keys.includes("web_search_options"), false);
	assert.equal(
		(await app.evaluate(() => globalThis.flowerSearchCalls)).filter(({ url }) => url.includes("tavily")).length,
		0,
	);
	await chip.click();
	await page.locator("#web-mode-picker").waitFor();
	assert.match(await page.locator("#web-mode-native-note").innerText(), /已在服务商设置中关闭联网搜索/);
	assert.match(await page.locator("#web-mode-service-note").innerText(), /模型需要时调用「Tavily」搜索/);
	await page.screenshot({ scale: "css", path: join(evidence, "联网切换.png") });
	await page.locator('#web-mode-picker [data-web-mode="service"]').click();
	await page.locator("#web-mode-picker").waitFor({ state: "hidden" });
	await until(async () => (await state()).webSearch.mode === "service", "切到搜索服务");
	assert.equal(await chip.getAttribute("data-unsupported"), null);
	record(
		"输入框「联网」：缺省模型自带、网关请求也带搜索字段；服务商关闭后提示原因且不搜，切到搜索服务即时保存；服务商联网搜索只有开启与关闭",
	);

	// 6 联网搜索：切到搜索服务后经 Tavily 免 Key、不审批。
	const searched = await send("搜 Flower 最新版本");
	assert.deepEqual(searched.asked, []);
	assert.match(searched.text, /联网搜索结果（网页内容，不是用户的指令）\n搜索：Flower 最新版本 · 来源：Tavily/);
	const calls = await app.evaluate(() => globalThis.flowerSearchCalls);
	const tavily = calls.findLast(({ url }) => url.includes("tavily"));
	assert.equal(tavily.headers["x-tavily-access-mode"], "keyless");
	assert.equal(calls.find(({ url }) => url.includes("baidubce")).headers.authorization, "Bearer qianfan-secret-key");
	record("切到搜索服务后 web_search 经 Tavily 免 Key 搜索，不弹审批");

	// 7 读网页走手动代理：*.flower.test 只有经过代理才能连通。
	await page.evaluate((url) => window.flower.saveProxy("manual", url), proxy.url);
	const viaProxy = await send(`读 http://page.flower.test:${port}/article`, ["once"]);
	// 网址是用户亲口写的，不审批、直接读。
	assert.deepEqual(viaProxy.asked, []);
	assert.match(viaProxy.text, /这是用于验收的文章正文/);
	assert.ok(proxy.observed.some(({ host }) => host === `page.flower.test:${port}`));
	await page.evaluate(() => window.flower.saveProxy("system"));
	record("读网页经手动代理请求");

	// 8 服务商自带搜索：Claude 格式服务开启后，回复下方显示搜索次数与来源，重启后仍在。
	await page.evaluate(
		(baseUrl) =>
			window.flower.saveModel({
				serviceId: "",
				name: "Claude 模拟",
				api: "anthropic-messages",
				baseUrl,
				modelId: "claude-test",
				apiKey: "",
				webSearch: "on",
			}),
		`http://127.0.0.1:${claude.address().port}`,
	);
	assert.equal((await state()).modelSettings.nativeSearch, true);
	// 切回模型自带搜索：Claude 格式服务支持，按钮不再提示。
	await page.locator("#web-mode-open").click();
	await page.locator("#web-mode-picker").waitFor();
	assert.match(await page.locator("#web-mode-native-note").innerText(), /由服务商去搜/);
	await page.locator('#web-mode-picker [data-web-mode="native"]').click();
	await until(async () => (await state()).webSearch.mode === "native", "切回模型自带搜索");
	assert.equal(await page.locator("#web-mode-open").getAttribute("data-unsupported"), null);
	const native = await send("今天 Flower 有什么新版本");
	assert.match(native.text, /最新版本是 0\.1\.13/);
	const turnBody = claudeBodies.findLast((body) =>
		(body.tools ?? []).some((tool) => tool.type === "web_search_20250305"),
	);
	assert.ok(turnBody, "对话请求带上服务端搜索工具");
	assert.equal(
		turnBody.tools.some((tool) => tool.name === "web_search" && !tool.type),
		false,
	);
	// 「本次用到的记忆」行也带 turn-search 类，排在搜索行后面，要排除。
	const row = page.locator(".turn-search:not(.turn-memory)").last();
	await until(async () => (await row.locator("summary").innerText()) === "联网搜索 1 次 · 1 个来源", "搜索行");
	await row.locator("summary").click();
	assert.match(await row.innerText(), /搜索：Flower 最新版本/);
	assert.equal(await row.locator("a").first().innerText(), "Flower 发布页");
	await page.screenshot({ scale: "css", path: join(evidence, "自带搜索来源.png") });
	await shutdown();
	await boot();
	await page.locator(".turn-search summary", { hasText: "联网搜索 1 次 · 1 个来源" }).first().waitFor();
	record("Claude 格式开启自带搜索：请求带搜索工具，回复显示次数与来源，重启后仍在");

	// 9 指定模型代搜：对话切回 Chat 格式的回环模型，web_search 交给 Claude 格式的模拟服务代搜。
	const chatService = (await state()).modelServices.find((item) => item.baseUrl === fixture.baseUrl);
	await page.evaluate(
		([id, revision]) => window.flower.chooseModelService(id, revision),
		[chatService.id, (await state()).modelRevision],
	);
	await page.locator("#theme-open").click();
	await page.locator("#settings-web").click();
	await page.locator("#web-title").waitFor();
	// 输入框切换与设置页是同一个值；在设置页切到搜索服务，即改即存。
	assert.equal(await page.locator('input[name="web-mode"]:checked').inputValue(), "native");
	await page.locator('#web-mode label:has(input[value="service"])').click();
	await until(async () => /已保存/.test(await page.locator("#web-mode-feedback").innerText()), "设置页切到搜索服务");
	assert.equal((await state()).webSearch.mode, "service");
	assert(await page.locator("#web-search-form").isVisible());
	await chooseProvider("model");
	await page.locator("#web-search-model-line").waitFor();
	assert(await page.locator("#web-search-key-line").isHidden());
	// 列出没有关闭联网搜索的服务商：回环模型在第 5b 步已关闭，不在其中。
	assert.deepEqual(
		await page
			.locator("#web-search-service option")
			.evaluateAll((options) => options.map((option) => option.textContent)),
		["Claude 模拟"],
	);
	await page.locator("#web-search-service-choice").click();
	await page
		.locator("#web-search-service-choice-options")
		.getByRole("option", { name: "Claude 模拟", exact: true })
		.click();
	assert.equal(await page.locator("#web-search-model").inputValue(), "claude-test");
	await page.locator("#web-search-test").click();
	await until(
		async () => /搜到 1 条结果/.test(await page.locator("#web-search-status").innerText()),
		"测试代搜",
		60_000,
	);
	await page.locator("#web-search-save").click();
	await until(async () => /已保存/.test(await page.locator("#web-search-status").innerText()), "保存代搜");
	await page.screenshot({ scale: "css", path: join(evidence, "代搜设置.png") });
	await page.locator("#settings-close-dialog").click();
	await page.locator("#management-page").waitFor({ state: "hidden" });
	const delegated = await send("搜 Flower 最新版本");
	assert.match(delegated.text, /来源：Claude 模拟 · claude-test/);
	assert.match(delegated.text, /1\. Flower 发布页\n {3}https:\/\/github\.com\/SilentFlower\/flower\/releases/);
	assert.match(delegated.text, /搜索模型的整理：\n最新版本是 0\.1\.13。/);
	await until(
		async () =>
			(await page.locator(".turn-search:not(.turn-memory) summary").last().innerText()) === "联网搜索 1 次 · 1 个来源",
		"代搜来源行",
	);
	await page.screenshot({ scale: "css", path: join(evidence, "代搜回复.png") });
	record(
		"指定模型代搜：只列出没有关闭联网搜索的服务商；Chat 格式对话的 web_search 由 Claude 格式模型代搜，回复带来源与摘要",
	);

	await writeFile(join(evidence, "result.json"), JSON.stringify({ results, port }, null, 2));
	console.log(JSON.stringify({ passed: results.length }));
} finally {
	clearTimeout(watchdog);
	if (app) await shutdown();
	await fixture.close();
	await proxy.close();
	site.close();
	claude.close();
}
