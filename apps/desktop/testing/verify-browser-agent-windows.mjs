import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startHttpProxy } from "./fixtures/http-proxy.mjs";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// Windows 实机验收：Agent 操作右栏浏览器。隔离资料目录、本机网页与回环模型，不访问外网；在私有桌面运行。
// 给出 WSL 目录（如 \\wsl.localhost\Ubuntu\tmp\新目录）时，另验证工作区在 WSL 时下载不留来源标记文件。
const [exeArg, evidenceArg, toolingArg, wslArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-browser-agent-windows.mjs <EXE> <新证据目录> <Playwright> [WSL 新目录]",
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

// 本机网站：/login 提交后写入一天有效的 Cookie；/home 按 Cookie 显示是否登录；/app 的正文由脚本向 /me 查询登录后生成；
// /slow 两秒半后才应答；
// /links 有新窗口链接与下拉框；/dialogs 加载时提示一句，按钮分别弹出确认框与输入框；
// /files 有文件框、网页自己画的上传按钮（点它打开隐藏的文件框）与下载链接；/download/<文件名> 以附件返回。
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
	if (url.pathname === "/me") {
		res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
		return res.end(user ? `已登录：${decodeURIComponent(user)}` : "未登录");
	}
	if (url.pathname === "/app")
		return html(
			"应用",
			"<article><h1>应用</h1><p id=\"out\">加载中</p></article><script>fetch('/me').then((r) => r.text()).then((t) => { document.querySelector('#out').textContent = '脚本读到' + t + '。' + '这段文字只有执行脚本后才能看到。'.repeat(20); })</script>",
		);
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
	if (url.pathname === "/dialogs")
		return html(
			"弹窗",
			"<h1>弹窗页</h1><script>alert('欢迎来到弹窗页')</script>" +
				"<button onclick=\"document.querySelector('#out').textContent = confirm('确认删除？') ? '已删除' : '未删除'\">删除</button>" +
				"<button onclick=\"const v = prompt('改名为', '旧名'); document.querySelector('#name').textContent = v === null ? '未改名' : '新名：' + v\">改名</button>" +
				'<p id="out">未操作</p><p id="name">原名</p>',
		);
	if (url.pathname === "/files")
		return html(
			"文件",
			"<h1>文件页</h1><label>附件 <input type=\"file\" multiple onchange=\"document.querySelector('#picked').textContent = '已选 ' + [...this.files].map((f) => f.name + ' ' + f.size).join('，')\"></label><p id=\"picked\">未选择</p>" +
				'<button onclick="document.querySelector(\'#hidden\').click()">选择图片</button><input id="hidden" type="file" hidden onchange="document.querySelector(\'#image\').textContent = \'图片 \' + this.files[0].name"><p id="image">没有图片</p>' +
				'<a id="dl" href="/download/报价单.pdf">下载报价单</a>',
		);
	if (url.pathname.startsWith("/download/")) {
		const name = decodeURIComponent(url.pathname.slice("/download/".length));
		res.writeHead(200, {
			"content-type": "application/octet-stream",
			"content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
		});
		return res.end(`内容：${name}`);
	}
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
// 回环模型：「浏览 {JSON}」调用 browser，「读网页 网址」调用 read_web_page；拿到工具结果后原样回复。
// 截图在 Chat 格式中随后作为带图片的用户消息送来。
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
		if (input.startsWith("读网页 ")) return { toolCall: { name: "read_web_page", args: { url: input.slice(4) } } };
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

/** 右栏切到浏览器：右栏收起时先展开；已在显示浏览器时不再点击（再点会收起）。 */
async function showBrowser() {
	if (!(await page.locator("#workspace-panel").isVisible())) await page.locator("#workspace-panel-toggle").click();
	if ((await page.locator("#panel-browser").getAttribute("aria-pressed")) !== "true")
		await page.locator("#panel-browser").click();
}

/** 主窗口里在内存中的网页视图数（休眠的标签没有网页）。 */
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
				// 打开网站与读网页都带着右栏浏览器的登录，网站审批卡写明这一点。
				if (approval.category === "web")
					assert.match(await page.locator("#write-approval-limit").innerText(), /会带上右栏浏览器里的登录状态/);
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

	// 3 自动编辑下选择与点击都不询问（「请求批准」档已删除）；新窗口链接在右边新开标签，结果改报新标签，右栏跟着切过去。
	await browse({ action: "navigate", url: `${origin}/links` });
	const picked = await browse({ action: "select", ref: "e2", value: "上海" });
	assert.deepEqual(picked.asked, []);
	assert.match(picked.text, /已选 上海/);
	const followed = await browse({ action: "click", ref: "e1" });
	assert.deepEqual(followed.asked, []);
	assert.match(followed.text, /网页在新标签 t2 打开，已切换过去/);
	assert.match(followed.text, /新窗口目标页/);
	await until(async () => (await page.locator(".native-browser-tab").count()) === 2, "标签条出现两个标签");
	await until(
		async () =>
			(await page.locator('.native-browser-tab[data-active="true"] .native-browser-tab-title').innerText()) === "目标",
		"右栏切到新标签",
	);
	const listed = await browse({ action: "tabs" });
	assert.match(
		listed.text,
		/\[t1\] 链接 — http:\/\/127\.0\.0\.1:\d+\/links\n\[t2\] 目标 — http:\/\/127\.0\.0\.1:\d+\/target（当前）/,
	);
	await page.screenshot({ scale: "css", path: join(evidence, "新窗口进新标签.png") });
	record("自动编辑下网页选择与点击不询问；新窗口链接在新标签打开，右栏跟着切过去，tabs 列出标签");

	// 4 只读档只能看：可以切换标签、查看与后退，点击被拒。
	await page.evaluate((id) => window.flower.setWriteMode(id, "read"), session);
	assert.match((await browse({ action: "switch_tab", tab: "t1" })).text, /已切换到标签 t1/);
	assert.match((await browse({ action: "click", ref: "e1" })).text, /只读会话不能在网页上点击或输入/);
	assert.match((await browse({ action: "back" })).text, /已后退/);
	await page.evaluate((id) => window.flower.setWriteMode(id, "auto"), session);
	record("只读档只能切换标签、查看与后退，点击被拒");

	// 5 截图：图片交给模型。
	const shot = await browse({ action: "screenshot" });
	assert.match(shot.text, /截图：欢迎/);
	assert.equal(images.length, 1);
	assert.match(images[0], /^data:image\/jpeg;base64,\/9j\//);
	await writeFile(join(evidence, "Agent 截图.jpg"), Buffer.from(images[0].split(",")[1], "base64"));
	record("截图以 JPEG 交给支持图片的模型");

	// 5b 网页弹窗不弹系统框：加载时的提示也被接住；确认框默认取消，Agent 用 dialog 设定后重做即确定；
	// 右栏提示条写明已按什么处理，用户可在提示条上填好输入框的文字，Agent 再点时按此作答。
	const dialogs = await browse({ action: "navigate", url: `${origin}/dialogs` });
	assert.match(dialogs.text, /已打开 127\.0\.0\.1:\d+\n网页提示：「欢迎来到弹窗页」/);
	const cancelled = await browse({ action: "click", ref: "e1" });
	assert.match(
		cancelled.text,
		/网页弹出确认框「确认删除？」，已按取消处理。如需确定，用 dialog（accept: true）设定后重做刚才的操作。/,
	);
	assert.match(cancelled.text, /未删除/);
	const bar = page.locator("#native-browser-dialog");
	await until(async () => /「确认删除？」已按取消处理/.test(await bar.innerText()), "提示条写明已按取消处理");
	assert.equal(await page.locator("#native-browser-dialog-accept").isVisible(), true);
	await page.screenshot({ scale: "css", path: join(evidence, "网页确认框已取消.png") });
	const accepted = await browse({ action: "dialog", accept: true });
	assert.deepEqual(accepted.asked, []);
	assert.match(accepted.text, /已设定：这个标签下一次确认框选确定/);
	await until(async () => /下次确认框选确定/.test(await bar.innerText()), "提示条显示下次答复");
	const redone = await browse({ action: "click", ref: "e1" });
	assert.match(redone.text, /网页弹出确认框「确认删除？」，已按确定处理。/);
	assert.match(redone.text, /已删除/);
	assert.match(
		(await browse({ action: "click", ref: "e2" })).text,
		/网页弹出输入框「改名为」，已按取消处理。[\s\S]*未改名/,
	);
	await until(async () => await page.locator("#native-browser-dialog-input").isVisible(), "提示条出现输入框");
	await page.locator("#native-browser-dialog-input").fill("花花新名");
	await page.locator("#native-browser-dialog-accept").click();
	await until(async () => /输入框填「花花新名」/.test(await bar.innerText()), "提示条显示要填的文字");
	await page.screenshot({ scale: "css", path: join(evidence, "下次确定.png") });
	const renamed = await browse({ action: "click", ref: "e2" });
	assert.match(renamed.text, /网页弹出输入框「改名为」，已按确定处理并填入「花花新名」。[\s\S]*新名：花花新名/);
	await until(async () => /已按确定处理，填入「花花新名」/.test(await bar.innerText()), "用掉后提示条恢复");
	record("网页弹窗不弹系统框；确认框默认取消，dialog 设定后重做即确定；用户可在提示条上设定输入框文字");

	// 5c 上传与下载：只上传工作区里的文件；文件框直接写入，网页上传按钮打开的选择框被截住、不弹系统框。
	// Agent 点下载链接或打开附件网址时存到工作区「下载」并写进结果，重名加编号，右栏下载条显示完成；
	// 运行结束后用户在网页上点的下载归用户、不审批；只读会话取消下载，不留中间文件。
	await mkdir(join(workspace, "资料"));
	await writeFile(join(workspace, "资料", "报价单.pdf"), "报价单内容");
	await writeFile(join(workspace, "资料", "图片.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	const filesPage = await browse({ action: "navigate", url: `${origin}/files` });
	await writeFile(join(evidence, "文件页快照.txt"), filesPage.text);
	const refOf = (text, name) => {
		const ref = new RegExp(`\\[(e\\d+)\\] \\S+ "${name}"`).exec(text)?.[1];
		assert(ref, `快照里没有「${name}」`);
		return ref;
	};
	const pickedFile = await browse({ action: "upload", ref: refOf(filesPage.text, "附件"), paths: ["资料/报价单.pdf"] });
	assert.deepEqual(pickedFile.asked, []);
	assert.match(pickedFile.text, /已上传「报价单\.pdf」/);
	assert.match(pickedFile.text, /已选 报价单\.pdf 15/);
	const pickedImage = await browse({
		action: "upload",
		ref: refOf(filesPage.text, "选择图片"),
		paths: ["资料/图片.png"],
	});
	assert.match(pickedImage.text, /已上传「图片\.png」/);
	assert.match(pickedImage.text, /图片 图片\.png/);
	assert.match(
		(await browse({ action: "upload", ref: refOf(filesPage.text, "附件"), paths: ["../外面.txt"] })).text,
		/不是工作区里的文件/,
	);
	const fetched = await browse({ action: "click", ref: refOf(filesPage.text, "下载报价单") });
	assert.deepEqual(fetched.asked, []);
	assert.match(fetched.text, /已点击「下载报价单」\n已下载到 下载\/报价单\.pdf（\d+ B）。/);
	assert.equal(await readFile(join(workspace, "下载", "报价单.pdf"), "utf8"), "内容：报价单.pdf");
	const downloadRow = page.locator(".native-browser-download").first();
	await until(async () => /报价单\.pdf[\s\S]*已完成/.test(await downloadRow.innerText()), "下载条显示已完成");
	await page.screenshot({ scale: "css", path: join(evidence, "下载条.png") });
	const direct = await browse({ action: "navigate", url: `${origin}/download/报价单.pdf` });
	assert.match(direct.text, /这个网址是文件下载，网页仍是 127\.0\.0\.1:\d+\n已下载到 下载\/报价单 \(2\)\.pdf/);
	await app.evaluate(
		({ webContents }, target) =>
			webContents
				.getAllWebContents()
				.find((item) => item.getURL() === target)
				.executeJavaScript("document.querySelector('#dl').click()", true),
		`${origin}/files`,
	);
	await until(() => existsSync(join(workspace, "下载", "报价单 (3).pdf")), "用户的下载存到工作区「下载」");
	assert.ok(!(await state()).approval, "用户的下载不出审批卡");
	await page.evaluate((id) => window.flower.setWriteMode(id, "read"), session);
	assert.match(
		(await browse({ action: "navigate", url: `${origin}/download/只读.txt` })).text,
		/只读会话不能下载文件，已取消下载「只读\.txt」。/,
	);
	await page.evaluate((id) => window.flower.setWriteMode(id, "auto"), session);
	await delay(1000);
	assert.deepEqual(readdirSync(join(workspace, "下载")).sort(), ["报价单 (2).pdf", "报价单 (3).pdf", "报价单.pdf"]);
	record(
		"上传只收工作区文件，文件框与网页上传按钮都能上传；下载存到工作区「下载」、重名加编号、写进结果并在下载条显示；运行结束后用户的下载不审批；只读会话取消下载且不留中间文件",
	);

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
	assert.equal(await liveViews(), 3);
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
	// 再开六个会话的网页：内存中的网页满 8 个后，最久没用的后台标签休眠，同时最多 8 个。
	for (let index = 0; index < 6; index++) {
		session = await page.evaluate(() => window.flower.chooseWorkspace());
		await browse({ action: "navigate", url: `${origin}/home` });
	}
	assert.equal(await liveViews(), 8);
	record("后台会话的操作照常完成；每个会话各有标签、登录共用；同时最多 8 个网页在内存，超出的后台标签休眠");

	// 6b 标签条：点「＋」新开空白标签并输入地址打开；点标签切换；点 × 关闭后切到相邻标签。
	await page.locator("#native-browser-new-tab").click();
	await until(async () => (await page.locator(".native-browser-tab").count()) === 2, "新开空白标签");
	assert.equal(await page.locator("#native-browser-address").inputValue(), "");
	await page.locator("#native-browser-address").fill(`${origin}/login`);
	await page.locator("#native-browser-address").press("Enter");
	await until(
		async () =>
			(await page.locator('.native-browser-tab[data-active="true"] .native-browser-tab-title').innerText()) === "登录",
		"新标签打开登录页",
	);
	await page.locator(".native-browser-tab-title").first().click();
	await until(
		async () => (await page.locator("#native-browser-address").inputValue()) === `${origin}/home`,
		"切回第一个标签",
	);
	const visible = await app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()[0]
			.contentView.children.filter((item) => item.getVisible())
			.map((item) => item.webContents.getURL()),
	);
	assert.deepEqual(visible, [`${origin}/home`]);
	await page.screenshot({ scale: "css", path: join(evidence, "标签条.png") });
	await page.locator(".native-browser-tab-close").nth(1).click();
	await until(async () => (await page.locator(".native-browser-tab").count()) === 1, "关闭标签");
	record("标签条可新开、切换与关闭标签，只显示当前标签的网页");

	// 7 重启后标签恢复为休眠、打开浏览器时只加载当前标签；仍是登录状态；设置 › 联网「清除浏览数据」后需要重新登录，标签清空。
	await shutdown();
	await boot();
	session = first;
	await page.evaluate((id) => window.flower.selectSession(id), first);
	await showBrowser();
	await until(async () => (await page.locator(".native-browser-tab").count()) === 2, "重启后恢复两个标签");
	await until(
		async () => (await page.locator("#native-browser-address").inputValue()) === `${origin}/home`,
		"重启后加载当前标签",
	);
	assert.equal(await page.locator(".native-browser-tab").nth(1).getAttribute("data-sleeping"), "true");
	assert.equal(await liveViews(), 1);
	await page.screenshot({ scale: "css", path: join(evidence, "重启后恢复标签.png") });
	session = await page.evaluate(() => window.flower.chooseWorkspace());
	assert.match((await browse({ action: "navigate", url: `${origin}/home` })).text, /已登录：花花/);
	// 读网页带上右栏浏览器的登录；正文靠脚本生成的页面在同一分区渲染，脚本的请求也带着登录。
	const readHome = await send(`读网页 ${origin}/home`);
	assert.deepEqual(readHome.asked, []);
	assert.match(readHome.text, /已登录：花花/);
	assert.match((await send(`读网页 ${origin}/app`)).text, /脚本读到已登录：花花。这段文字只有执行脚本后才能看到/);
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
	await page.evaluate((id) => window.flower.selectSession(id), first);
	await showBrowser();
	await until(async () => (await page.locator(".native-browser-tab").count()) === 0, "清除后标签清空");
	session = await page.evaluate(() => window.flower.chooseWorkspace());
	assert.match((await browse({ action: "navigate", url: `${origin}/home` })).text, /未登录/);
	assert.match((await send(`读网页 ${origin}/home`)).text, /未登录/);
	assert.match((await send(`读网页 ${origin}/app`)).text, /脚本读到未登录/);
	record("重启后标签恢复为休眠、只加载当前标签，仍是登录状态；清除浏览数据后需要重新登录，标签清空");
	record("读网页带上右栏浏览器的登录，脚本渲染也是；网站审批卡写明会带登录；清除浏览数据后读到未登录");

	// 8 浏览器走手动代理：*.flower.test 只有经过代理才能连通。
	await page.evaluate((url) => window.flower.saveProxy("manual", url), proxy.url);
	const viaProxy = await browse({ action: "navigate", url: `http://page.flower.test:${port}/home` }, ["once"]);
	assert.match(viaProxy.text, /未登录/);
	assert.ok(proxy.observed.some(({ host }) => host === `page.flower.test:${port}`));
	await page.evaluate(() => window.flower.saveProxy("system"));
	record("浏览器经手动代理请求");

	// 9 工作区在 WSL：下载存到 WSL 目录，下完后不留 Windows 来源标记变成的可见「:Zone.Identifier」文件。
	if (wslArg) {
		await mkdir(wslArg);
		await app.evaluate(({ dialog }, path) => {
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
		}, wslArg);
		session = await page.evaluate(() => window.flower.chooseWorkspace());
		const wslPage = await browse({ action: "navigate", url: `${origin}/files` }, ["once"]);
		const wslFetched = await browse({ action: "click", ref: refOf(wslPage.text, "下载报价单") });
		assert.match(wslFetched.text, /已下载到 下载\/报价单\.pdf/);
		await delay(1000);
		assert.deepEqual(readdirSync(join(wslArg, "下载")), ["报价单.pdf"]);
		record("工作区在 WSL 时下载存到 WSL 目录，不留「:Zone.Identifier」文件");
	}

	await writeFile(join(evidence, "result.json"), JSON.stringify({ results, port }, null, 2));
	console.log(JSON.stringify({ passed: results.length }));
} finally {
	clearTimeout(watchdog);
	if (app) await shutdown();
	await fixture.close();
	await proxy.close();
	site.close();
}
