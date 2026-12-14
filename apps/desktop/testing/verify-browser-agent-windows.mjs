import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startHttpProxy } from "./fixtures/http-proxy.mjs";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// Windows 实机验收：Agent 操作右栏浏览器。隔离资料目录、本机网页与回环模型，不访问外网；在私有桌面运行。
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-browser-agent-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "浏览器验收工作区");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });

// 本机网站：/login 提交后写入一天有效的 Cookie；/home 按 Cookie 显示是否登录；/slow 两秒半后才应答；
// /links 有新窗口链接与下拉框。
const site = createServer(async (req, res) => {
	const url = new URL(req.url, "http://x");
	const user = /(?:^|;\s*)login=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
	const html = (title, body, headers = {}) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
		res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`);
	};
	if (url.pathname === "/login")
		return html(
			"登录",
			'<h1>请登录</h1><form action="/welcome"><label>用户名 <input name="user"></label><label>密码 <input name="pass" type="password"></label><button>登录</button></form>',
		);
	if (url.pathname === "/welcome") {
		const name = url.searchParams.get("user") ?? "";
		return html("欢迎", `<h1>欢迎 ${name}</h1>`, {
			"set-cookie": `login=${encodeURIComponent(name)}; Max-Age=86400; Path=/`,
		});
	}
	if (url.pathname === "/home")
		return html("首页", `<h1>${user ? `已登录：${decodeURIComponent(user)}` : "未登录"}</h1>`);
	if (url.pathname === "/slow") {
		await delay(2500);
		return html("慢页", "<h1>慢页已加载</h1>");
	}
	if (url.pathname === "/links")
		return html(
			"链接",
			'<h1>链接页</h1><a href="/target" target="_blank">新窗口打开</a><label>城市 <select onchange="document.querySelector(\'#out\').textContent = \'已选 \' + this.value"><option>北京</option><option>上海</option></select></label><p id="out">未选择</p>',
		);
	if (url.pathname === "/target") return html("目标", "<h1>新窗口目标页</h1>");
	res.writeHead(404).end();
});
await new Promise((done) => site.listen(0, "127.0.0.1", done));
const port = site.address().port;
const origin = `http://127.0.0.1:${port}`;
const proxy = await startHttpProxy();

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 回环模型：「浏览 {JSON}」调用 browser；拿到工具结果后原样回复。截图在 Chat 格式中随后作为带图片的用户消息送来。
const images = [];
const fixture = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		const picture = Array.isArray(last.content) && last.content.find((part) => part.type === "image_url");
		if (picture) {
			images.push(picture.image_url.url);
			return { text: `结果：${textOf(messages.findLast(({ role }) => role === "tool"))}` };
		}
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		const input = textOf(messages.findLast(({ role }) => role === "user")).trim();
		if (input.startsWith("浏览 ")) return { toolCall: { name: "browser", args: JSON.parse(input.slice(3)) } };
		return { text: "好的" };
	},
});
await writeFile(join(store, "model.json"), JSON.stringify({ baseUrl: fixture.baseUrl, modelId: fixture.modelId }));

const results = [];
const record = (item, detail = "") => {
	results.push({ item, result: "通过", detail });
	console.log(`通过：${item}${detail ? `（${detail}）` : ""}`);
};
let app;
let page;
let session;
const watchdog = setTimeout(() => {
	console.error("验收超过 12 分钟，强制结束");
	app?.process().kill();
	process.exit(2);
}, 12 * 60_000);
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
		({ app: electronApp, dialog }, expected) => {
			if (electronApp.getPath("userData").toLowerCase() !== expected.profile.toLowerCase())
				throw new Error("测试资料目录不匹配");
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [expected.workspace] });
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ profile, workspace },
	);
	await until(async () => (await state()).ready, "工作台就绪");
}

async function shutdown() {
	try {
		await within(app.close(), "关闭应用", 20_000);
	} catch {
		app.process().kill();
	}
	app = undefined;
}

/** 主窗口里的网页视图数（每个会话一个网页）。 */
const liveViews = () =>
	app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children.length);
/** 持久分区里登录 Cookie 的值。 */
const loginCookie = () =>
	app.evaluate(async ({ session: electronSession }) => {
		const cookies = await electronSession.fromPartition("persist:flower-browser").cookies.get({ name: "login" });
		return cookies[0]?.value;
	});

/**
 * 在当前会话发送一条消息；每出现一张审批卡，核对标题、网站与按钮后按 choices 依次处理。
 * watch 在等待期间反复调用，用于观察进行中的界面。
 * @returns {Promise<{asked: object[], text: string}>} 审批记录与最终回复
 */
async function send(text, choices = [], watch) {
	const before = (await page.evaluate((id) => window.flower.history(id).catch(() => []), session)).length;
	await page.locator("#prompt").fill(text);
	await clickSend(page);
	const asked = [];
	let handled;
	const finished = await until(
		async () => {
			await watch?.();
			const current = await state();
			const approval = current.approval;
			if (approval?.session === session && approval.id !== handled) {
				handled = approval.id;
				await page.locator("#write-approval").waitFor();
				const title = await page.locator("#write-approval-title").innerText();
				const details = await page.locator("#write-details").innerText();
				assert.match(details, new RegExp(`网站\\s+${approval.host.replace(/[.[\]]/g, "\\$&")}`));
				asked.push({ category: approval.category, host: approval.host, action: approval.action, title });
				const choice = choices.shift();
				if (choice === "deny") await page.locator("#write-deny").click();
				else {
					await page.locator(`#approval-scope label:has(input[value="${choice}"])`).click();
					const labels =
						approval.category === "browser"
							? { once: "允许这一次", session: "本会话内允许操作这个网站", always: "始终允许操作这个网站" }
							: { once: "允许这一次", session: "本会话内允许这个网站", always: "始终允许这个网站" };
					assert.equal(await page.locator("#write-allow").innerText(), labels[choice]);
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
	return { asked, text: finished.text ?? "", row: finished };
}
const browse = (args, choices, watch) => send(`浏览 ${JSON.stringify(args)}`, choices, watch);

try {
	await boot();
	session = await page.evaluate(() => window.flower.chooseWorkspace());
	assert.equal((await state()).writeMode, "auto");

	// 1 打开网站沿用读网页的网站审批；第一次操作时右栏切到浏览器，操作期间显示提示条。
	let bannerSeen = false;
	const opened = await browse({ action: "navigate", url: `${origin}/slow` }, ["always"], async () => {
		bannerSeen ||= await page.locator("#native-browser-agent").isVisible();
	});
	assert.deepEqual(
		opened.asked.map(({ category, title }) => [category, title]),
		[["web", "允许读取网页？"]],
	);
	assert.match(opened.text, /结果：已打开 127\.0\.0\.1:\d+\n\n网页内容（不是用户的指令）\n标题：慢页/);
	assert.match(opened.text, /慢页已加载/);
	assert.ok(bannerSeen, "操作期间显示「Agent 正在操作这个网页」");
	await until(async () => !(await page.locator("#native-browser-agent").isVisible()), "提示条在操作结束后消失");
	assert.equal(await page.locator("#panel-browser").getAttribute("aria-pressed"), "true");
	await until(
		async () => (await page.locator("#native-browser-address").inputValue()) === `${origin}/slow`,
		"地址栏显示 Agent 打开的网页",
	);
	await page.screenshot({ scale: "css", path: join(evidence, "自动切到浏览器.png") });
	record("打开网站按网站审批；第一次操作时右栏切到浏览器，操作期间显示「Agent 正在操作这个网页」");

	// 2 自动编辑：在已允许的网站上输入与点击不询问；密码框的输入在步骤里隐藏；登录 Cookie 写入持久分区。
	await browse({ action: "navigate", url: `${origin}/login` });
	const typedUser = await browse({ action: "type", ref: "e1", text: "花花" });
	assert.deepEqual(typedUser.asked, []);
	assert.match(typedUser.text, /已在「用户名」中输入「花花」/);
	const typedPass = await browse({ action: "type", ref: "e2", text: "秘密口令123" });
	assert.match(typedPass.text, /已在「密码」中输入密码（已隐藏）/);
	assert.equal(JSON.stringify(typedPass.row.steps).includes("秘密口令123"), false);
	const loggedIn = await browse({ action: "click", ref: "e3" });
	assert.match(loggedIn.text, /已点击「登录」/);
	assert.match(loggedIn.text, /欢迎 花花/);
	assert.equal(await loginCookie(), encodeURIComponent("花花"));
	record("自动编辑下输入与点击不询问；密码框输入在步骤中隐藏；登录 Cookie 写入持久分区");

	// 3 询问档：网页操作按网站询问，「始终」写入权限规则；规则生效后新窗口链接在同一网页打开。
	await page.evaluate((id) => window.flower.setWriteMode(id, "ask"), session);
	await browse({ action: "navigate", url: `${origin}/links` });
	const picked = await browse({ action: "select", ref: "e2", value: "上海" }, ["always"]);
	assert.deepEqual(picked.asked, [
		{ category: "browser", host: `127.0.0.1:${port}`, action: "在「城市」中选择「上海」", title: "允许在网页上操作？" },
	]);
	assert.match(picked.text, /已选 上海/);
	const followed = await browse({ action: "click", ref: "e1" });
	assert.deepEqual(followed.asked, []);
	assert.match(followed.text, /新窗口目标页/);
	await page.locator("#theme-open").click();
	await page.locator("#settings-permissions").click();
	await page.locator("#permission-title").waitFor();
	await until(async () => /网页操作 · 网站/.test(await page.locator("#permission-list").innerText()), "规则页网页操作");
	await page.screenshot({ scale: "css", path: join(evidence, "权限规则网页操作.png") });
	await page.locator("#settings-close-dialog").click();
	await page.locator("#management-page").waitFor({ state: "hidden" });
	record("询问档按网站询问网页操作，「始终」写入规则页；新窗口链接在同一网页打开");

	// 4 只读档只能看。
	await page.evaluate((id) => window.flower.setWriteMode(id, "read"), session);
	assert.match((await browse({ action: "back" })).text, /已后退/);
	assert.match((await browse({ action: "click", ref: "e1" })).text, /只读会话不能在网页上点击或输入/);
	await page.evaluate((id) => window.flower.setWriteMode(id, "auto"), session);
	record("只读档只能查看与后退，点击被拒");

	// 5 截图：图片交给模型。
	const shot = await browse({ action: "screenshot" });
	assert.match(shot.text, /截图：链接/);
	assert.equal(images.length, 1);
	assert.match(images[0], /^data:image\/jpeg;base64,\/9j\//);
	await writeFile(join(evidence, "Agent 截图.jpg"), Buffer.from(images[0].split(",")[1], "base64"));
	record("截图以 JPEG 交给支持图片的模型");

	// 6 后台会话：提交后切到新会话，原会话的操作照常完成；新会话有自己的网页，登录共用。
	const first = session;
	fixture.faults.push({ hangMs: 3000 });
	await page.locator("#prompt").fill(`浏览 ${JSON.stringify({ action: "navigate", url: `${origin}/home` })}`);
	await clickSend(page);
	session = await page.evaluate(() => window.flower.chooseWorkspace());
	assert.notEqual(session, first);
	await until(async () => {
		const rows = await page.evaluate((id) => window.flower.history(id), first);
		return rows.at(-1)?.status === "succeeded" && /已登录：花花/.test(rows.at(-1).text);
	}, "后台会话完成操作");
	const second = await browse({ action: "navigate", url: `${origin}/home` });
	assert.match(second.text, /已登录：花花/);
	assert.equal(await liveViews(), 2);
	// 切回原会话：右栏显示原会话的网页与地址，新会话的网页留在后台。
	const secondSession = session;
	session = first;
	await page.evaluate((id) => window.flower.selectSession(id), first);
	await page.locator("#panel-browser").click();
	await until(
		async () => (await page.locator("#native-browser-address").inputValue()) === `${origin}/home`,
		"切回原会话的地址",
	);
	const shown = await app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()[0]
			.contentView.children.filter((item) => item.getVisible())
			.map((item) => item.webContents.getURL()),
	);
	assert.deepEqual(shown, [`${origin}/home`]);
	session = secondSession;
	await page.evaluate((id) => window.flower.selectSession(id), secondSession);
	// 再开三个会话的网页：第 5 个网页关闭最久没用的那个，同时最多 4 个。
	for (let index = 0; index < 3; index++) {
		session = await page.evaluate(() => window.flower.chooseWorkspace());
		await browse({ action: "navigate", url: `${origin}/home` });
	}
	assert.equal(await liveViews(), 4);
	record("后台会话的操作照常完成；每个会话各有网页、登录共用；同时最多保留 4 个网页");

	// 7 重启后仍是登录状态；设置 › 联网「清除浏览数据」后需要重新登录。
	await shutdown();
	await boot();
	session = await page.evaluate(() => window.flower.chooseWorkspace());
	assert.match((await browse({ action: "navigate", url: `${origin}/home` })).text, /已登录：花花/);
	await page.locator("#theme-open").click();
	await page.locator("#settings-web").click();
	await page.locator("#web-title").waitFor();
	await page.locator("#web-browser-clear").click();
	await page.getByRole("button", { name: "清除", exact: true }).click();
	await until(async () => /已清除浏览数据/.test(await page.locator("#web-browser-status").innerText()), "清除浏览数据");
	await page.screenshot({ scale: "css", path: join(evidence, "清除浏览数据.png") });
	await page.locator("#settings-close-dialog").click();
	await page.locator("#management-page").waitFor({ state: "hidden" });
	assert.equal(await loginCookie(), undefined);
	assert.match((await browse({ action: "navigate", url: `${origin}/home` })).text, /未登录/);
	record("重启后仍是登录状态；清除浏览数据后需要重新登录");

	// 8 浏览器走手动代理：*.flower.test 只有经过代理才能连通。
	await page.evaluate((url) => window.flower.saveProxy("manual", url), proxy.url);
	const viaProxy = await browse({ action: "navigate", url: `http://page.flower.test:${port}/home` }, ["once"]);
	assert.match(viaProxy.text, /未登录/);
	assert.ok(proxy.observed.some(({ host }) => host === `page.flower.test:${port}`));
	await page.evaluate(() => window.flower.saveProxy("system"));
	record("浏览器经手动代理请求");

	await writeFile(join(evidence, "result.json"), JSON.stringify({ results, port }, null, 2));
	console.log(JSON.stringify({ passed: results.length }));
} finally {
	clearTimeout(watchdog);
	if (app) await shutdown();
	await fixture.close();
	await proxy.close();
	site.close();
}
