import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

const node = (nodeId, parentId, role, name, extra = {}) => ({
	nodeId,
	...(parentId && { parentId }),
	role: { value: role },
	name: { value: name },
	...extra,
});

test("浏览器：打开按网站审批，点击与输入在自动编辑下不询问，只读与计划模式只能看，侧边追问没有浏览器，后台会话照常操作", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-browser-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 用户消息是 browser 的参数（JSON）；拿到工具结果后原样回复，其他消息直接回答。
	// Chat 格式的工具结果不能带图片，截图随后作为一条带图片的用户消息送来，按工具结果处理。
	const images = [];
	let childTools;
	const fixture = await startMockModel({
		// deepseek-v4-pro 在 pi 目录里只支持文字，用来核对不支持图片的模型。
		alternatives: ["deepseek-v4-pro"],
		attachmentReply(messages) {
			const last = messages.at(-1);
			// 子代理的请求：记下它拿到的工具（夹具在调用本函数前已记录）。
			if (textOf(messages.find(({ role }) => role === "system")).includes("你是主会话派出的子代理")) {
				childTools = fixture.observations.tools.at(-1);
				return { text: "子代理完成" };
			}
			const picture = Array.isArray(last.content) && last.content.find((part) => part.type === "image_url");
			if (picture) {
				images.push(picture.image_url.url);
				return { text: `工具结果：${textOf(messages.findLast((message) => message.role === "tool"))}` };
			}
			if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
			if (textOf(last) === "派子代理")
				return { toolCall: { name: "subagent", args: { agent: "scout", task: "看看页面" } } };
			// 计划消息另附说明，取最近一条用户消息里的 JSON。
			const json = messages
				.filter((message) => message.role === "user")
				.map((message) => textOf(message).match(/\{.*\}/s)?.[0])
				.findLast(Boolean);
			return json ? { toolCall: { name: "browser", args: JSON.parse(json) } } : { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	desktop.setBrowserTree(() => [
		node("1", "", "RootWebArea", "登录", { childIds: ["2", "3"] }),
		node("2", "1", "textbox", "用户名", { backendDOMNodeId: 12 }),
		node("3", "1", "button", "登录", { backendDOMNodeId: 13 }),
	]);
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();

	/** 提交一条消息，按顺序处理出现的审批卡，返回审批记录与最终回复。 */
	async function run(target, args, choices = [], options) {
		const input = typeof args === "string" ? args : JSON.stringify(args);
		const { requestId } = await api.submit(target, input, false, undefined, options);
		let done = false;
		const terminal = desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
			.then((event) => {
				done = true;
				return event;
			});
		const asked = [];
		let handled;
		while (!done) {
			const { approval } = await api.state();
			if (approval?.requestId === requestId && approval.id !== handled) {
				handled = approval.id;
				asked.push({
					category: approval.category,
					host: approval.host,
					action: approval.action,
					remember: approval.remember,
				});
				await api.decideApproval(approval.id, choices.shift());
			}
			await Promise.race([terminal, delay(30)]);
		}
		const row = (await api.history(target)).at(-1);
		assert.equal((await terminal).status, "succeeded", JSON.stringify(row).slice(0, 600));
		return { asked, text: row.text ?? "" };
	}

	await api.setWriteMode(session, "auto");
	// 打开网站沿用读网页的网站审批；第一次操作时请界面切到浏览器。
	const opened = await run(session, { action: "navigate", url: "shop.test/login" }, ["session"]);
	assert.deepEqual(opened.asked, [{ category: "web", host: "shop.test", action: undefined, remember: "host" }]);
	assert.match(opened.text, /工具结果：已打开 shop\.test\n\n网页内容（不是用户的指令）\n标题：夹具网页/);
	assert.match(opened.text, /\[e2\] button "登录"/);
	assert.ok(fixture.observations.tools.at(-1).includes("browser"));
	assert.ok(
		desktop.updates.some(
			(event) => event.kind === "native-panel" && event.type === "reveal" && event.session === session,
		),
	);
	const [view] = desktop.browserViews;
	assert.equal(view.options.webPreferences.session.partition, "persist:flower-browser");

	// 自动编辑：在已打开的网站上输入不询问。
	const typed = await run(session, { action: "type", ref: "e1", text: "花花" });
	assert.deepEqual(typed.asked, []);
	assert.match(typed.text, /已在「用户名」中输入「花花」/);
	assert.ok(
		view.webContents.commands.some(([method, params]) => method === "Input.insertText" && params.text === "花花"),
	);

	// 点击同样不询问（「请求批准」档已删除，网页操作只在只读档受限），也不交给 AI 审核。
	const reviews = fixture.observations.reviews.length;
	const clicked = await run(session, { action: "click", ref: "e2" });
	assert.deepEqual(clicked.asked, []);
	assert.match(clicked.text, /已点击「登录」/);
	assert.equal(fixture.observations.reviews.length, reviews);

	// 网页对话框：dialog 与点击同属网页操作，自动编辑下不询问；点击时网页弹出的确认框写进工具结果，用掉的答复恢复取消。
	const preset = await run(session, { action: "dialog", accept: true });
	assert.deepEqual(preset.asked, []);
	assert.match(preset.text, /已设定：这个标签下一次确认框选确定，用一次后恢复取消/);
	const injected = view.webContents.commands.filter(([method]) => method === "Page.addScriptToEvaluateOnNewDocument");
	// 答复带编号并绑定当前网站；网页回报用掉的编号。
	const id = Number(/"id":(\d+)/.exec(injected.at(-1)[1].source)?.[1]);
	assert.match(injected.at(-1)[1].source, /"origin":"https:\/\/shop\.test","accept":true/);
	const cdp = view.webContents.debugger;
	const dispatch = cdp.sendCommand;
	cdp.sendCommand = async (method, params) => {
		if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
			const report = { type: "confirm", message: "确认提交？", accept: true, preset: id };
			cdp.emit("message", {}, "Page.javascriptDialogOpening", {
				type: "alert",
				message: `⁣flower-dialog⁣${JSON.stringify(report)}`,
			});
		}
		return dispatch(method, params);
	};
	const confirmed = await run(session, { action: "click", ref: "e2" });
	cdp.sendCommand = dispatch;
	assert.match(confirmed.text, /工具结果：已点击「登录」\n网页弹出确认框「确认提交？」，已按确定处理。\n\n网页内容/);
	const reset = view.webContents.commands.filter(([method]) => method === "Page.addScriptToEvaluateOnNewDocument");
	assert.match(reset.at(-1)[1].source, /const next = null;/);
	const shown = desktop.updates.findLast((event) => event.kind === "native-panel" && event.session === session);
	assert.equal(shown.preset, null);
	assert.deepEqual([shown.dialog.type, shown.dialog.message, shown.dialog.accept], ["confirm", "确认提交？", true]);

	// 只读档与计划模式只能看：点击被拒，快照照常。
	await api.setWriteMode(session, "read");
	assert.match((await run(session, { action: "click", ref: "e2" })).text, /只读会话不能在网页上点击或输入/);
	assert.match((await run(session, { action: "dialog", accept: true })).text, /只读会话不能在网页上点击或输入/);
	assert.match((await run(session, { action: "snapshot" })).text, /\[e1\] textbox "用户名"/);
	await api.setWriteMode(session, "auto");

	// 支持图片的模型可以截图，图片交给模型。
	const shot = await run(session, { action: "screenshot" });
	assert.match(shot.text, /截图：夹具网页/);
	assert.deepEqual(images, ["data:image/jpeg;base64,aW1n"]);

	// 子代理没有浏览器工具。
	await run(session, "派子代理");
	assert.ok(Array.isArray(childTools) && childTools.length > 0);
	assert.equal(childTools.includes("browser"), false);

	// 侧边追问没有浏览器工具。
	await api.openSideChat(session);
	const side = await api.submitSideChat(session, "侧边看看");
	await desktop.event((event) => event.requestId === side.requestId && event.type === "terminal", 30000);
	assert.equal(fixture.observations.tools.at(-1).includes("browser"), false);

	// 提交后切到另一个会话：模型稍后才发起操作，原会话的 Agent 照常操作自己的网页，网页留在后台不显示。
	fixture.faults.push({ hangMs: 800 });
	const commandsBefore = view.webContents.commands.length;
	const background = await api.submit(session, JSON.stringify({ action: "click", ref: "e2" }));
	desktop.choose(workspace);
	const other = await api.chooseWorkspace();
	assert.notEqual(other, session);
	const ended = await desktop.event(
		(event) => event.requestId === background.requestId && event.type === "terminal",
		30000,
	);
	assert.equal(ended.status, "succeeded");
	assert.match((await api.history(session)).at(-1).text, /已点击「登录」/);
	assert.ok(view.webContents.commands.slice(commandsBefore).some(([method]) => method === "Input.dispatchMouseEvent"));
	assert.equal(desktop.browserViews.length, 1);
	assert.equal(view.visible, false);
	assert.equal(view.webContents.closed, undefined);

	// 不支持图片的模型：动作枚举里没有截图，参数校验不通过，也不会截图。
	await api.selectSession(session);
	await api.saveModel({
		serviceId: "",
		name: "只看文字",
		baseUrl: fixture.baseUrl,
		modelId: "deepseek-v4-pro",
		apiKey: "",
	});
	const textOnly = await run(session, { action: "screenshot" });
	assert.match(textOnly.text, /Validation failed for tool "browser"/);
	assert.equal(images.length, 1);

	// 计划模式只能看：放在最后，计划消息之后会话保持计划模式。
	const planned = await run(session, { action: "type", ref: "e1", text: "x" }, [], { plan: true });
	assert.match(planned.text, /只读会话不能在网页上点击或输入/);
});

test("浏览器标签：Agent 新开标签按网站审批、列出与切换；重启后标签恢复为休眠、用到时才加载；删除会话后标签记录消失", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-browser-tabs-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
			const json = textOf(last).match(/\{.*\}/s)?.[0];
			return json ? { toolCall: { name: "browser", args: JSON.parse(json) } } : { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	await desktop.state((state) => state.ready);
	await desktop.api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	desktop.setBrowserTree(() => [
		node("1", "", "RootWebArea", "首页", { childIds: ["2"] }),
		node("2", "1", "link", "帮助"),
	]);
	desktop.choose(workspace);
	const session = await desktop.api.chooseWorkspace();
	await desktop.api.setWriteMode(session, "auto");

	/** 提交一条 browser 调用，批准出现的网站审批（本会话内），返回审批记录与回复。 */
	async function run(args) {
		const { api } = desktop;
		const { requestId } = await api.submit(session, JSON.stringify(args));
		let done = false;
		const terminal = desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
			.then((event) => {
				done = true;
				return event;
			});
		const asked = [];
		let handled;
		while (!done) {
			const { approval } = await api.state();
			if (approval?.requestId === requestId && approval.id !== handled) {
				handled = approval.id;
				asked.push(approval.host);
				await api.decideApproval(approval.id, "session");
			}
			await Promise.race([terminal, delay(30)]);
		}
		assert.equal((await terminal).status, "succeeded");
		return { asked, text: (await api.history(session)).at(-1).text ?? "" };
	}

	assert.deepEqual((await run({ action: "navigate", url: "shop.test/a" })).asked, ["shop.test"]);
	// 新开标签并打开另一个网站：与 navigate 一样先按网站审批。
	const opened = await run({ action: "new_tab", url: "help.test/b" });
	assert.deepEqual(opened.asked, ["help.test"]);
	assert.match(opened.text, /工具结果：已新开标签 t2并打开 help\.test\n\n网页内容/);
	assert.equal(desktop.browserViews.length, 2);
	const listed = await run({ action: "tabs" });
	assert.match(listed.text, /\[t1\] .* — https:\/\/shop\.test\/a\n\[t2\] .* — https:\/\/help\.test\/b（当前）/);
	assert.match(
		(await run({ action: "switch_tab", tab: "t1" })).text,
		/工具结果：已切换到标签 t1\n\n网页内容[\s\S]*网址：https:\/\/shop\.test\/a/,
	);

	// 重启：退出时同步保存，标签恢复为休眠，列出时不建网页；用到当前标签时按保存的地址加载。
	const views = desktop.browserViews.length;
	await desktop.restart();
	await desktop.state((state) => state.ready);
	await desktop.api.selectSession(session);
	const restored = await run({ action: "tabs" });
	assert.match(
		restored.text,
		/\[t1\] .* — https:\/\/shop\.test\/a（当前）\n\[t2\] .* — https:\/\/help\.test\/b（休眠，切换后重新加载）/,
	);
	assert.equal(desktop.browserViews.length, views);
	assert.match((await run({ action: "snapshot" })).text, /网址：https:\/\/shop\.test\/a/);
	assert.equal(desktop.browserViews.length, views + 1);
	assert.equal(desktop.browserViews.at(-1).webContents.getURL(), "https://shop.test/a");

	// 删除会话（保存成功之后）：网页关闭，标签记录随后从文件中删除。
	const saved = join(root, "profile", "local-workbench", "browser-tabs.json");
	assert.ok(JSON.parse(await readFile(saved, "utf8")).sessions[session]);
	await desktop.api.manageSidebar("session", session, "delete");
	assert.equal(desktop.browserViews.at(-1).webContents.closed, true);
	for (let waited = 0; JSON.parse(await readFile(saved, "utf8")).sessions[session]; waited += 100) {
		assert.ok(waited < 5000, "标签记录没有删除");
		await delay(100);
	}
});

/**
 * 假下载：暂停后批准（resume）时下完并写出文件；取消立即结束。
 * @param {string} name 网页给出的文件名
 * @returns {object} DownloadItem 替身
 */
function downloadItem(name) {
	const item = Object.assign(new EventEmitter(), {
		calls: [],
		getFilename: () => name,
		getURL: () => `https://shop.test/${name}`,
		getTotalBytes: () => 3,
		getReceivedBytes: () => 3,
		setSavePath(path) {
			item.savePath = path;
		},
		pause: () => item.calls.push("pause"),
		resume() {
			item.calls.push("resume");
			setImmediate(async () => {
				await writeFile(item.savePath, "pdf");
				item.emit("done", {}, "completed");
			});
		},
		cancel() {
			item.calls.push("cancel");
			item.emit("done", {}, "cancelled");
		},
	});
	return item;
}

test("浏览器上传与下载：上传只收工作区里的文件、自动编辑下不询问；Agent 动作中的下载存到工作区「下载」并写进结果，只读与计划消息取消；运行结束后的下载归用户", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-browser-files-"));
	const workspace = join(root, "工作区");
	await mkdir(join(workspace, "资料"), { recursive: true });
	await mkdir(join(workspace, ".ssh"));
	await writeFile(join(workspace, "资料", "报价单.pdf"), "pdf");
	await writeFile(join(workspace, ".ssh", "id_ed25519"), "key");
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
			const json = messages
				.filter((message) => message.role === "user")
				.map((message) => textOf(message).match(/\{.*\}/s)?.[0])
				.findLast(Boolean);
			return json ? { toolCall: { name: "browser", args: JSON.parse(json) } } : { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	desktop.setBrowserTree(() => [
		node("1", "", "RootWebArea", "资料", { childIds: ["2", "3"] }),
		node("2", "1", "button", "上传附件", { backendDOMNodeId: 12 }),
		node("3", "1", "link", "下载报价单", { backendDOMNodeId: 13 }),
	]);
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	await api.setWriteMode(session, "auto");

	/** 提交一条 browser 调用，网站审批选「本会话内」，返回审批记录与回复。 */
	async function run(args, options) {
		const { requestId } = await api.submit(session, JSON.stringify(args), false, undefined, options);
		let done = false;
		const terminal = desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
			.then((event) => {
				done = true;
				return event;
			});
		const asked = [];
		let handled;
		while (!done) {
			const { approval } = await api.state();
			if (approval?.requestId === requestId && approval.id !== handled) {
				handled = approval.id;
				asked.push(approval.category);
				await api.decideApproval(approval.id, "session");
			}
			await Promise.race([terminal, delay(30)]);
		}
		assert.equal((await terminal).status, "succeeded");
		return { asked, text: (await api.history(session)).at(-1).text ?? "" };
	}

	assert.deepEqual((await run({ action: "navigate", url: "shop.test/files" })).asked, ["web"]);
	const [view] = desktop.browserViews;
	const cdp = view.webContents.debugger;
	const network = desktop.browserNetwork();
	const dispatch = cdp.sendCommand;
	let onClick = () => {};
	cdp.sendCommand = async (method, params) => {
		if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") onClick();
		return dispatch(method, params);
	};

	// 上传：点网页的上传按钮时截住它打开的文件选择框，写入工作区文件的本机路径；自动编辑下不询问。
	onClick = () => cdp.emit("message", {}, "Page.fileChooserOpened", { backendNodeId: 40, mode: "selectSingle" });
	const uploaded = await run({ action: "upload", ref: "e1", paths: ["资料/报价单.pdf"] });
	assert.deepEqual(uploaded.asked, []);
	assert.match(uploaded.text, /工具结果：已上传「报价单\.pdf」/);
	assert.deepEqual(
		view.webContents.commands.find(([method]) => method === "DOM.setFileInputFiles"),
		["DOM.setFileInputFiles", { files: [join(workspace, "资料", "报价单.pdf")], backendNodeId: 40 }],
	);
	assert.deepEqual(
		view.webContents.commands.filter(([method]) => method === "Page.setInterceptFileChooserDialog").map(([, p]) => p),
		[{ enabled: true }, { enabled: false }],
	);
	for (const path of ["../外面.txt", "资料"])
		assert.match((await run({ action: "upload", ref: "e1", paths: [path] })).text, /不是工作区里的文件/);
	// 与读取文件同一条边界：凭据位置一律不上传。
	assert.match(
		(await run({ action: "upload", ref: "e1", paths: ["资料/报价单.pdf", ".ssh/id_ed25519"] })).text,
		/「\.ssh\/id_ed25519」在凭据位置，一律不允许上传/,
	);
	assert.equal(view.webContents.commands.filter(([method]) => method === "DOM.setFileInputFiles").length, 1);

	// 下载：点击时网页开始下载，归这次运行：按写入审批（自动编辑下不询问），存到工作区「下载」，结果写明位置。
	const clicked = downloadItem("报价单.pdf");
	onClick = () =>
		network.emit("will-download", { preventDefault: () => assert.fail("不应拒绝") }, clicked, view.webContents);
	const fetched = await run({ action: "click", ref: "e2" });
	assert.deepEqual(fetched.asked, []);
	assert.deepEqual(clicked.calls, ["pause", "resume"]);
	assert.equal(clicked.savePath, join(workspace, "下载", "报价单.pdf"));
	assert.match(fetched.text, /工具结果：已点击「下载报价单」\n已下载到 下载\/报价单\.pdf（3 B）。/);
	assert.ok((await stat(join(workspace, "下载", "报价单.pdf"))).isFile());
	const shown = desktop.updates.findLast((event) => event.kind === "native-panel" && event.type === "download");
	assert.deepEqual([shown.session, shown.name, shown.state], [session, "报价单.pdf", "completed"]);
	await api.browserDownload(session, shown.id, "reveal");
	assert.deepEqual(desktop.revealedPaths, [clicked.savePath]);

	// 运行结束后：网页稍后发起的下载归用户，不暂停、不审批。
	const later = downloadItem("稍后.pdf");
	network.emit("will-download", { preventDefault: () => assert.fail("不应拒绝") }, later, view.webContents);
	assert.deepEqual(later.calls, []);
	assert.equal(later.savePath, join(workspace, "下载", "稍后.pdf"));

	// 打开的网址是文件下载：网页不变也不报加载失败；只读会话与计划消息里取消下载。
	const load = view.webContents.loadURL;
	let attachment;
	view.webContents.loadURL = async (url) => {
		if (!url.endsWith(".pdf")) return load(url);
		view.webContents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false });
		network.emit("will-download", { preventDefault() {} }, attachment, view.webContents);
		// Electron 对转成下载的跳转以 ERR_FAILED 拒绝，不发 did-fail-load。
		throw Object.assign(new Error("ERR_FAILED (-2)"), { errno: -2 });
	};
	await api.setWriteMode(session, "read");
	attachment = downloadItem("只读.pdf");
	const readOnly = await run({ action: "navigate", url: "shop.test/只读.pdf" });
	// 只读会话当场取消，不暂停、不审批。
	assert.deepEqual(attachment.calls, []);
	assert.match(
		readOnly.text,
		/工具结果：这个网址是文件下载，网页仍是 shop\.test\n只读会话不能下载文件，已取消下载「只读\.pdf」。/,
	);
	assert.match(
		(await run({ action: "upload", ref: "e1", paths: ["资料/报价单.pdf"] })).text,
		/只读会话不能在网页上点击或输入/,
	);
	await api.setWriteMode(session, "auto");
	attachment = downloadItem("计划.pdf");
	const planned = await run({ action: "navigate", url: "shop.test/计划.pdf" }, { plan: true });
	assert.deepEqual(attachment.calls, []);
	assert.match(planned.text, /计划阶段不能下载文件，已取消下载「计划\.pdf」。/);
});

test("浏览器运行脚本：自动编辑与完全访问直接运行，先载入工作区文件再运行代码；只读与计划消息不能用；凭据、工作区外与二进制文件拒绝", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-browser-script-"));
	const workspace = join(root, "工作区");
	await mkdir(join(workspace, ".ssh"), { recursive: true });
	await writeFile(join(workspace, "对账.js"), "function check() { return document.title; }");
	await writeFile(join(workspace, ".ssh", "key.js"), "1");
	await writeFile(join(workspace, "图.js"), Buffer.from([0, 1, 2, 3]));
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
			const json = messages
				.filter((message) => message.role === "user")
				.map((message) => textOf(message).match(/\{.*\}/s)?.[0])
				.findLast(Boolean);
			return json ? { toolCall: { name: "browser", args: JSON.parse(json) } } : { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	await api.setWriteMode(session, "auto");

	/** 提交一条 browser 调用，按 choice 处理审批。 */
	async function run(args, choice = "once", options) {
		const { requestId } = await api.submit(session, JSON.stringify(args), false, undefined, options);
		let done = false;
		const terminal = desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
			.then((event) => {
				done = true;
				return event;
			});
		const asked = [];
		let handled;
		while (!done) {
			const { approval } = await api.state();
			if (approval?.requestId === requestId && approval.id !== handled) {
				handled = approval.id;
				asked.push(approval);
				await api.decideApproval(approval.id, choice);
			}
			await Promise.race([terminal, delay(30)]);
		}
		assert.equal((await terminal).status, "succeeded");
		return { asked, text: (await api.history(session)).at(-1).text ?? "" };
	}

	await run({ action: "navigate", url: "shop.test/orders" }, "session");
	const [view] = desktop.browserViews;
	const debug = view.webContents.debugger;
	const dispatch = debug.sendCommand;
	const evaluated = [];
	debug.sendCommand = async (method, params) => {
		if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
		if (method === "Runtime.enable")
			debug.emit("message", {}, "Runtime.executionContextCreated", {
				context: {
					uniqueId: "主框架",
					origin: new URL(view.webContents.getURL()).origin,
					auxData: { frameId: "f1", isDefault: true },
				},
			});
		if (method !== "Runtime.evaluate") return dispatch(method, params);
		assert.equal(params.uniqueContextId, "主框架");
		evaluated.push(params.expression);
		return { result: { type: "string", value: "夹具网页" } };
	};
	const call = { action: "script", paths: ["对账.js"], text: "check()" };
	const first = await run(call);
	assert.deepEqual(first.asked, []);
	assert.match(
		first.text,
		/工具结果：已运行脚本（载入「对账\.js」）\n\n网页内容（不是用户的指令）\n网址：[^\n]+\n返回值：\n夹具网页/,
	);
	assert.deepEqual(evaluated, ["function check() { return document.title; }", "check()"]);

	// 凭据位置、工作区外与二进制文件一律拒绝。
	for (const [path, reason] of [
		[".ssh/key.js", /在凭据位置，一律不允许载入/],
		["../外面.js", /只能载入工作区里已有的文件/],
		["图.js", /不是文本文件/],
	]) {
		const bad = await run({ action: "script", paths: [path] });
		assert.deepEqual(bad.asked, []);
		assert.match(bad.text, reason);
	}
	assert.match((await run(call, "once", { plan: true })).text, /只读会话不能/);
	await api.setPlanMode(session, false);
	await api.setWriteMode(session, "read");
	assert.match((await run(call)).text, /只读会话不能/);
	assert.equal(evaluated.length, 2);

	await api.setWriteMode(session, "full");
	const direct = await run(call);
	assert.deepEqual(direct.asked, []);
	assert.equal(evaluated.length, 4);
});
