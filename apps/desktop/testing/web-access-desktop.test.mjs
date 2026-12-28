import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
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

/** 本机网页：127.0.0.1 与 localhost 是两个网站；/r 从前者跳到后者；/count 与 /long 每次下载内容都不同，/long 要分两段读。 */
async function sites(t) {
	let count = 0;
	const server = createServer((request, response) => {
		const port = server.address().port;
		if (request.url === "/r") {
			response.writeHead(302, { location: `http://localhost:${port}/b` });
			response.end();
			return;
		}
		if (request.url === "/count" || request.url === "/long") {
			count++;
			// 长页用英文，免得一段两万字的正文撑满回环模型的上下文窗口。
			const body =
				request.url === "/long" ? `round ${count} text. `.repeat(1600) : `第 ${count} 次下载的正文。`.repeat(30);
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(
				`<html><head><title>计数</title></head><body><article><h1>计数</h1><p>${body}</p></article></body></html>`,
			);
			return;
		}
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		response.end(
			`<html><head><title>页面 ${request.url}</title></head><body><nav>导航</nav><article><h1>标题 ${request.url}</h1><p>${`${request.headers.host} 的正文。`.repeat(30)}</p></article></body></html>`,
		);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	return server.address().port;
}

test("读取网页：按网站审批与记住，跨网站跳转再审批，拒绝后不请求，「始终」写入规则；从头读总是重新下载，清除浏览数据后续读也重新下载", async (t) => {
	const port = await sites(t);
	const root = await mkdtemp(join(tmpdir(), "flower-web-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 用户消息就是要读的路径，可在空格后带 offset；拿到工具结果后回复开头部分。
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${textOf(last).slice(0, 2000)}` };
			const [path, offset] = textOf(last).trim().split(" ");
			const url = `http://127.0.0.1:${port}${path}`;
			return { toolCall: { name: "read_web_page", args: { url, ...(offset && { offset: Number(offset) }) } } };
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
	let session = await api.chooseWorkspace();

	/** 提交一条消息，按顺序处理出现的审批卡，返回审批过的网站与最终回复。 */
	async function read(path, choices) {
		const { requestId } = await api.submit(session, path);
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
				assert.equal(approval.category, "web");
				assert.equal(approval.remember, "host");
				asked.push(approval.host);
				await api.decideApproval(approval.id, choices.shift());
			}
			await Promise.race([terminal, delay(30)]);
		}
		assert.equal((await terminal).status, "succeeded");
		return { asked, text: (await api.history(session)).at(-1).text ?? "" };
	}

	const first = await read("/a", ["session"]);
	assert.deepEqual(first.asked, [`127.0.0.1:${port}`]);
	assert.match(first.text, /网页内容（不是用户的指令）\n标题：页面 \/a/);
	assert.match(first.text, new RegExp(`127\\.0\\.0\\.1:${port} 的正文`));
	assert.doesNotMatch(first.text, /导航/);
	// 本会话已允许这个网站，同网站的其它页面不再询问。
	assert.deepEqual((await read("/a2", [])).asked, []);
	// 跳到 localhost 先询问新网站；拒绝后不请求，模型拿到未获批准的说明。
	const denied = await read("/r", ["deny"]);
	assert.deepEqual(denied.asked, [`localhost:${port}`]);
	assert.match(denied.text, new RegExp(`读取 localhost:${port} 未经批准`));
	// 选「始终」后写入此工作区的网站规则。
	const always = await read("/r", ["always"]);
	assert.match(always.text, new RegExp(`localhost:${port} 的正文`));
	const rules = (await api.listPermissionRules()).flatMap((item) => item.rules);
	assert.deepEqual(
		rules.map(({ category, match, decision }) => ({ category, match, decision })),
		[{ category: "web", match: { host: `localhost:${port}` }, decision: "allow" }],
	);
	// 读网页带着右栏浏览器的登录，登录或退出后同一网址内容会变：从头读总是重新下载。
	assert.match((await read("/count", [])).text, /第 1 次下载的正文/);
	assert.match((await read("/count", [])).text, /第 2 次下载的正文/);
	// 续读用同一份正文；清除浏览数据后续读也重新下载，不再拿清除前带登录取到的正文。换个会话，长页不挤占上面的上下文。
	session = await api.chooseWorkspace();
	const long = await read("/long", ["session"]);
	assert.match(long.text, /round 3 text/);
	// 回复只有开头，续读位置按首段范围的终点算。
	const next = /范围：第 1～(\d+) 字/.exec(long.text)?.[1];
	assert.ok(next, "长页分段");
	assert.match((await read(`/long ${next}`, [])).text, /范围：第 \d+～\d+ 字[\s\S]*round 3 text/);
	await api.clearBrowserData();
	assert.match((await read(`/long ${next}`, [])).text, /范围：第 \d+～\d+ 字[\s\S]*round 4 text/);
});

test("联网方式：缺省模型自带，对话模型不支持时没有 web_search；切到搜索服务后经 Tavily 免 Key 搜索、不审批；关闭后只剩读网页，重启后保持", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-web-search-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// Main 在本进程中运行，只拦截发往 Tavily 的请求，模型夹具照常走本机网络。
	const original = globalThis.fetch;
	const searched = [];
	globalThis.fetch = async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (!url.startsWith("https://api.tavily.com/")) return original(input, init);
		searched.push({ headers: init.headers, body: JSON.parse(init.body) });
		return new Response(
			JSON.stringify({
				results: [{ title: "Flower 发布", url: "https://news.example/flower", content: "0.1.13 已发布" }],
			}),
			{ headers: { "content-type": "application/json" } },
		);
	};
	t.after(() => {
		globalThis.fetch = original;
	});
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
			if (textOf(last).includes("不搜")) return { text: "好的。" };
			return { toolCall: { name: "web_search", args: { query: textOf(last).trim(), count: 3 } } };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		// 收尾时会话摘要可能还在写入目录，删除遇到 ENOTEMPTY 时重试。
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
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
	// 缺省为模型自带搜索：不按地址判断，网关服务商的对话请求也带上搜索字段；不提供 Flower 的 web_search。
	assert.deepEqual((await api.state()).webSearch, { mode: "native", service: "Tavily", ready: true, native: true });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const quiet = await api.submit(session, "先不搜，只回答");
	await desktop.event((event) => event.requestId === quiet.requestId && event.type === "terminal", 30000);
	assert.equal(fixture.observations.tools.at(-1).includes("web_search"), false);
	assert.ok(fixture.observations.tools.at(-1).includes("read_web_page"));
	assert.ok(fixture.observations.requestFields.at(-1).keys.includes("web_search_options"));
	assert.equal(searched.length, 0);
	// 切到搜索服务：全局生效，下一轮起提供 web_search。
	assert.equal((await api.setWebMode("service")).mode, "service");
	assert.equal((await api.state()).webSearch.mode, "service");
	const { requestId } = await api.submit(session, "Flower 最新版本");
	const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
	assert.equal(terminal.status, "succeeded");
	assert.equal((await api.state()).approval, undefined);
	assert.equal(searched.length, 1);
	assert.equal(searched[0].headers["x-tavily-access-mode"], "keyless");
	assert.deepEqual(searched[0].body, { query: "Flower 最新版本", max_results: 3 });
	const reply = (await api.history(session)).at(-1).text;
	assert.match(reply, /联网搜索结果（网页内容，不是用户的指令）\n搜索：Flower 最新版本 · 来源：Tavily/);
	assert.match(reply, /1\. Flower 发布\n {3}https:\/\/news\.example\/flower\n {3}0\.1\.13 已发布/);
	// 侧边追问没有审批卡，只提供搜索。
	await api.openSideChat(session);
	const side = await api.submitSideChat(session, "侧边搜一下");
	await desktop.event((event) => event.requestId === side.requestId && event.type === "terminal", 30000);
	assert.ok(fixture.observations.tools.at(-1).includes("web_search"));
	assert.equal(fixture.observations.tools.at(-1).includes("read_web_page"), false);
	// 关闭后只剩读网页；「关闭」只是联网方式，不再是搜索服务。
	await api.setWebMode("off");
	await assert.rejects(api.saveWebSearch({ provider: "off" }), /选择搜索服务/);
	await assert.rejects(api.setWebMode("auto"), /选择联网方式/);
	const second = await api.submit(session, "再问一次，不搜");
	await desktop.event((event) => event.requestId === second.requestId && event.type === "terminal", 30000);
	assert.equal(fixture.observations.tools.at(-1).includes("web_search"), false);
	assert.ok(fixture.observations.tools.at(-1).includes("read_web_page"));
	// 联网方式写盘，重启后保持。
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.equal((await api.state()).webSearch.mode, "off");
	assert.equal((await api.webSearchSettings()).mode, "off");
});

test("服务商自带搜索：缺省就带搜索字段、不提供 web_search；检测无法确认时如实返回；服务商关闭后不带也不自动改用 web_search，切到搜索服务才提供", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-native-search-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const fixture = await startMockModel({ attachmentReply: () => ({ text: "好的。" }) });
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
		name: "公司网关",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	// 缺省（auto）即开启，不按地址判断；旧版的 on 同样是开启。
	assert.equal((await api.state()).modelSettings.webSearch, "auto");
	assert.equal((await api.state()).modelSettings.nativeSearch, true);
	const serviceId = (await api.state()).modelSettings.id;
	await api.saveModel({
		serviceId,
		revision: (await api.state()).modelRevision,
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
		webSearch: "on",
	});
	assert.equal((await api.state()).modelSettings.nativeSearch, true);
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const ask = async (text) => {
		const { requestId } = await api.submit(session, text);
		const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
		assert.equal(terminal.status, "succeeded");
	};
	await ask("今天有什么新闻");
	// 自动标题请求另记在 titles，不在 requestFields 中。
	assert.ok(fixture.observations.requestFields.at(-1).keys.includes("web_search_options"));
	assert.equal(fixture.observations.tools.at(-1).includes("web_search"), false);
	assert.ok(fixture.observations.tools.at(-1).includes("read_web_page"));
	const checked = await api.testNativeSearch(serviceId);
	assert.equal(checked.result, "unconfirmed");
	assert.ok(fixture.observations.requestFields.at(-1).keys.includes("web_search_options"));
	await api.saveModel({
		serviceId,
		revision: (await api.state()).modelRevision,
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
		webSearch: "off",
	});
	await ask("再问一次");
	assert.equal(fixture.observations.requestFields.at(-1).keys.includes("web_search_options"), false);
	// 联网方式仍是模型自带：服务商关闭后不自动改用 web_search，并写明原因。
	assert.equal(fixture.observations.tools.at(-1).includes("web_search"), false);
	assert.equal((await api.state()).webSearch.native, false);
	assert.equal((await api.state()).webSearch.nativeReason, "off");
	// 服务商开启自带搜索、联网方式为搜索服务时，请求不带搜索字段，改给 web_search。
	await api.saveModel({
		serviceId,
		revision: (await api.state()).modelRevision,
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
		webSearch: "auto",
	});
	assert.equal((await api.state()).webSearch.native, true);
	assert.equal((await api.state()).webSearch.nativeReason, undefined);
	await api.setWebMode("service");
	await ask("第三次");
	assert.equal(fixture.observations.requestFields.at(-1).keys.includes("web_search_options"), false);
	assert.ok(fixture.observations.tools.at(-1).includes("web_search"));
});

test("服务商拒绝自带搜索字段：本轮去掉字段照常回答并提示可切换，之后不带字段也不自动改用 web_search", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-native-rejected-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const fixture = await startMockModel({ attachmentReply: () => ({ text: "好的。" }) });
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
		name: "公司网关",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
		webSearch: "on",
	});
	assert.equal((await api.state()).webSearch.native, true);
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const ask = async (text) => {
		const { requestId } = await api.submit(session, text);
		const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
		assert.equal(terminal.status, "succeeded");
	};
	const sent = fixture.observations.requestFields.length;
	fixture.faults.push({ status: 400, body: { error: { message: "unknown field web_search_options" } } });
	await ask("今天有什么新闻");
	// 第一次带字段被拒，去掉字段重试一次；本轮照常回答。
	const fields = fixture.observations.requestFields.slice(sent).map(({ keys }) => keys.includes("web_search_options"));
	assert.deepEqual(fields, [true, false]);
	assert.ok(fixture.observations.tools.at(-1).includes("read_web_page"));
	assert.equal(fixture.observations.tools.at(-1).includes("web_search"), false);
	const notice = desktop.updates.find(
		(message) => message.kind === "notice" && message.text.includes("不支持自带联网搜索"),
	);
	assert.equal(notice.text, "「公司网关」不支持自带联网搜索，本轮没有联网搜索。需要时可在输入框「联网」切到搜索服务。");
	assert.equal((await api.state()).webSearch.native, false);
	assert.equal((await api.state()).webSearch.nativeReason, "rejected");
	// 同一运行内之后的轮次不带字段，也不提供 web_search。
	await ask("再问一次");
	assert.equal(fixture.observations.requestFields.at(-1).keys.includes("web_search_options"), false);
	assert.equal(fixture.observations.tools.at(-1).includes("web_search"), false);
	// 被拒按模型分开记：同一服务里换另一个模型仍然带字段，换回来还是不带。
	const service = (await api.state()).modelSettings.id;
	await api.addModels(service, ["another-model"], (await api.state()).modelRevision);
	await api.chooseModel("another-model", (await api.state()).modelRevision);
	assert.equal((await api.state()).webSearch.native, true);
	await api.chooseModel(fixture.modelId, (await api.state()).modelRevision);
	assert.equal((await api.state()).webSearch.nativeReason, "rejected");
});

test("模型自带搜索：DeepSeek 由 web_search 工具另发一次只搜索的请求，没执行时重试、仍不行也接着回答；被拒后不再提供", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-web-deepseek-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 经网关接入的 DeepSeek。对话请求：先说一句「我去查」再调用 web_search，拿到结果后作答；
	// 只搜索的请求：outcomes 逐次给出结果，failed 为收下工具却没有执行、仍以 stop 正常结束。
	const bodies = [];
	const outcomes = [];
	let rejecting = false;
	const isSearch = (body) => (body.tools ?? []).some((item) => item.type === "deepseek_web_search");
	const gateway = createServer(async (request, response) => {
		let raw = "";
		for await (const part of request) raw += part;
		if (request.method !== "POST") {
			response.writeHead(404).end();
			return;
		}
		const input = JSON.parse(raw);
		bodies.push(input);
		if (rejecting && isSearch(input)) {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "unknown tool type: deepseek_web_search" } }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (delta, finish = null) =>
			response.write(
				`data: ${JSON.stringify({ id: "d", object: "chat.completion.chunk", created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
			);
		const last = input.messages.at(-1);
		if (isSearch(input)) {
			const outcome = outcomes.shift() ?? "completed";
			const done = outcome === "completed";
			send({ role: "assistant", content: done ? "杭州今天小雨。" : "我先搜索一下。" });
			const call = {
				type: "deepseek_web_search",
				kind: "search",
				action: { type: "search", queries: ["杭州 天气"] },
				status: outcome,
				...(done && { sources: [{ type: "url", url: "https://w.example/hz", title: "杭州天气" }] }),
			};
			// silent：服务商连没执行的调用都不上报。
			send(outcome === "silent" ? {} : { server_tool_calls: [{ index: 0, calls: [call] }] }, "stop");
		} else if (last.role === "tool") {
			send({ role: "assistant", content: `工具结果：${textOf(last)}` });
			send({}, "stop");
		} else if (input.tools?.some((item) => item.function?.name === "web_search")) {
			send({ role: "assistant", content: "我先去查一下。" });
			send({
				tool_calls: [
					{
						index: 0,
						id: `c${bodies.length}`,
						type: "function",
						function: { name: "web_search", arguments: JSON.stringify({ query: "杭州天气" }) },
					},
				],
			});
			send({}, "tool_calls");
		} else {
			send({ role: "assistant", content: "好的。" });
			send({}, "stop");
		}
		response.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		gateway.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "公司网关",
		baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`,
		modelId: "deepseek-flash",
		apiKey: "",
	});
	const service = (await api.state()).modelSettings.id;
	assert.equal((await api.state()).webSearch.native, true);
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const ask = async (text, target = session) => {
		const sent = bodies.length;
		const { requestId } = await api.submit(target, text);
		const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
		assert.equal(terminal.status, "succeeded");
		// 对话请求带 Flower 的函数工具；标题请求不带工具。
		const chats = bodies.slice(sent).filter((body) => body.tools?.some((item) => item.type === "function"));
		const searches = bodies.slice(sent).filter(isSearch);
		return { row: (await api.history(target)).find((row) => row.requestId === requestId), chats, searches };
	};
	const offered = (body) => body.tools.some((item) => item.function?.name === "web_search");
	const found = {
		count: 1,
		queries: ["杭州 天气"],
		sources: [{ url: "https://w.example/hz", title: "杭州天气" }],
	};

	const first = await ask("杭州天气");
	// 搜索与函数工具不在同一个请求里：对话请求只有 web_search，只搜索的请求只有 DeepSeek 的搜索工具。
	assert.equal(first.chats.length, 2);
	assert.ok(first.chats.every((body) => offered(body) && !isSearch(body)));
	assert.equal(first.searches.length, 1);
	assert.deepEqual(first.searches[0].tools, [{ type: "deepseek_web_search" }]);
	assert.equal(first.searches[0].model, "deepseek-flash");
	// 说完「我去查」之后接着做完；结果与来源留在会话里，次数与来源记入当轮。
	assert.match(first.row.text, /搜索：杭州天气 · 来源：公司网关 · deepseek-flash/);
	assert.match(first.row.text, /1\. 杭州天气\n {3}https:\/\/w\.example\/hz/);
	assert.match(first.row.text, /搜索模型的整理：\n杭州今天小雨。/);
	assert.deepEqual(first.row.usage.search, found);
	assert.equal((await api.testNativeSearch(service)).result, "confirmed");

	// 第一次没有执行（标为 failed，或根本没有上报）：重试一次后照常得到结果，没执行的不计次数。
	for (const outcome of ["failed", "silent"]) {
		outcomes.push(outcome);
		const again = await ask("再查一次");
		assert.equal(again.searches.length, 2, outcome);
		assert.match(again.row.text, /https:\/\/w\.example\/hz/);
		assert.deepEqual(again.row.usage.search, found);
	}

	// 两次都没有执行：失败原因交给模型，这一轮继续到作答，不停在「我先去查一下」。
	outcomes.push("failed", "silent");
	const missed = await ask("还是查一下");
	assert.equal(missed.searches.length, 2);
	assert.equal(missed.chats.length, 2);
	assert.match(missed.row.text, /工具结果：这次联网搜索没有搜成（已重试一次）。/);
	assert.equal(missed.row.usage.search, undefined);

	// 当前模型换成不是 DeepSeek 的，伙伴固定用 DeepSeek：各按自己的模型决定，搜索也用伙伴的模型。
	await api.addModels(service, ["glm-5"], (await api.state()).modelRevision);
	await api.chooseModel("glm-5", (await api.state()).modelRevision);
	const plain = await ask("换个模型问");
	assert.ok(plain.chats.every((body) => body.model === "glm-5" && !offered(body) && "web_search_options" in body));
	const partner = await api.savePartner({
		name: "小查",
		intro: "查资料",
		persona: "先搜再答。",
		writeMode: "read",
		avatar: { preset: "a01" },
		model: { serviceId: service, modelId: "deepseek-flash" },
	});
	const partnerSession = await api.chooseWorkspace({ partner: partner.id });
	const helped = await ask("请伙伴查天气", partnerSession);
	assert.ok(helped.chats.every((body) => body.model === "deepseek-flash" && offered(body) && !isSearch(body)));
	assert.deepEqual(
		helped.searches.map(({ model }) => model),
		["deepseek-flash"],
	);
	assert.deepEqual(helped.row.usage.search, found);
	await api.selectSession(session);
	await api.chooseModel("deepseek-flash", (await api.state()).modelRevision);

	// 服务商拒绝这个工具：不重试，提示一次，本轮照常作答；之后不再提供 web_search。
	rejecting = true;
	const rejected = await ask("再问一次");
	assert.equal(rejected.searches.length, 1);
	assert.match(rejected.row.text, /所选模型的服务商不支持自带联网搜索。/);
	assert.ok(desktop.updates.some((item) => item.kind === "notice" && item.text.includes("不支持自带联网搜索")));
	assert.equal((await api.state()).webSearch.nativeReason, "rejected");
	const later = await ask("第三次");
	assert.equal(later.chats.length, 1);
	assert.ok(!offered(later.chats[0]) && !isSearch(later.chats[0]));
});

test("指定模型代搜：对话模型调用 web_search 时由 Claude 格式的模型代搜，来源与摘要回到对话并记入当轮；没搜索时报原因", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-web-delegate-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `工具结果：${textOf(last)}` };
			const query = textOf(last).trim();
			if (query === "派人去搜") return { toolCall: { name: "subagent", args: { agent: "scout", task: "子代理的搜索" } } };
			return { toolCall: { name: "web_search", args: { query } } };
		},
	});
	// Claude 格式的代搜模型：带 web_search_20250305 且允许搜索时先回服务端搜索块，再回整理文字。
	let searching = true;
	// 模拟服务商不认搜索工具：带 web_search_20250305 的请求以 400 拒绝。
	let rejecting = false;
	const delegateBodies = [];
	const delegate = createServer(async (request, response) => {
		let raw = "";
		for await (const part of request) raw += part;
		const input = JSON.parse(raw);
		delegateBodies.push(input);
		const tool = (input.tools ?? []).some((item) => item.type === "web_search_20250305");
		if (rejecting && tool) {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "unknown tool" } }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		send({
			type: "message_start",
			message: {
				id: "m",
				type: "message",
				role: "assistant",
				model: input.model,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 9, output_tokens: 1 },
			},
		});
		let index = 0;
		if (tool && searching) {
			send({
				type: "content_block_start",
				index,
				content_block: { type: "server_tool_use", id: "s1", name: "web_search", input: {} },
			});
			send({
				type: "content_block_delta",
				index,
				delta: { type: "input_json_delta", partial_json: '{"query":"Flower 发布"}' },
			});
			send({ type: "content_block_stop", index: index++ });
			send({
				type: "content_block_start",
				index,
				content_block: {
					type: "web_search_tool_result",
					tool_use_id: "s1",
					content: [{ type: "web_search_result", url: "https://r.example/flower", title: "Flower 发布说明" }],
				},
			});
			send({ type: "content_block_stop", index: index++ });
		}
		send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
		send({
			type: "content_block_delta",
			index,
			delta: { type: "text_delta", text: "1. Flower 发布说明：0.1.13 已发布。" },
		});
		send({ type: "content_block_stop", index });
		send({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 12, ...(tool && searching && { server_tool_use: { web_search_requests: 1 } }) },
		});
		send({ type: "message_stop" });
		response.end();
	});
	await new Promise((resolve) => delegate.listen(0, "127.0.0.1", resolve));
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		delegate.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "公司网关",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	const chat = (await api.state()).modelSettings.id;
	await api.saveModel({
		serviceId: "",
		name: "DeepSeek 搜索",
		api: "anthropic-messages",
		baseUrl: `http://127.0.0.1:${delegate.address().port}`,
		modelId: "deepseek-flash",
		apiKey: "",
	});
	const searcher = (await api.state()).modelSettings.id;
	// 新服务保存后成为当前服务，对话仍用 Chat 格式的网关。
	await api.chooseModelService(chat, (await api.state()).modelRevision);
	assert.equal((await api.state()).modelSettings.id, chat);
	const model = { serviceId: searcher, modelId: "deepseek-flash" };
	await api.saveWebSearch({ provider: "model", model });
	await api.setWebMode("service");
	assert.equal((await api.state()).webSearch.service, "DeepSeek 搜索 · deepseek-flash");
	assert.deepEqual(await api.testWebSearch({ provider: "model", model }).then(({ count }) => count), 1);
	assert.ok(delegateBodies.at(-1).tools.some((item) => item.type === "web_search_20250305"));
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const ask = async (text) => {
		const { requestId } = await api.submit(session, text);
		const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
		assert.equal(terminal.status, "succeeded");
		return (await api.history(session)).find((row) => row.requestId === requestId);
	};
	const row = await ask("Flower 最新版本");
	assert.match(row.text, /搜索：Flower 最新版本 · 来源：DeepSeek 搜索 · deepseek-flash/);
	assert.match(row.text, /1\. Flower 发布说明\n {3}https:\/\/r\.example\/flower/);
	assert.match(row.text, /搜索模型的整理：\n1\. Flower 发布说明：0\.1\.13 已发布。/);
	// 对话模型仍拿到 web_search；代搜的用量与来源记入当轮。
	assert.ok(fixture.observations.tools.at(-1).includes("web_search"));
	assert.deepEqual(row.usage.search, {
		count: 1,
		queries: ["Flower 发布"],
		sources: [{ title: "Flower 发布说明", url: "https://r.example/flower" }],
	});
	assert.ok(row.usage.models.includes("deepseek-flash"));
	// 子代理的搜索：代搜的调用记录写在子代理自己名下，不混进父会话。
	await ask("派人去搜");
	const sessions = join(root, "profile", "local-workbench", "sessions");
	const searches = async (id) =>
		(await readFile(join(sessions, "trace", `${id}.jsonl`), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter(({ purpose }) => purpose === "search")
			.map(({ request }) => request);
	const child = JSON.parse(await readFile(join(sessions, `${session}.json`), "utf8")).subagents[0].link.childId;
	const [run] = JSON.parse(await readFile(join(sessions, `${child}.json`), "utf8")).requests;
	assert.deepEqual(await searches(child), [run.requestId]);
	assert.deepEqual(await searches(session), [row.requestId]);
	searching = false;
	const failed = await ask("再搜一次");
	assert.match(failed.text, /所选模型没有进行联网搜索，请在服务商设置里「检测」确认它支持自带搜索。/);
	// 服务商拒绝搜索字段：代搜与检测都只发 1 次请求，不去掉字段重发。
	rejecting = true;
	let sent = delegateBodies.length;
	await assert.rejects(api.testWebSearch({ provider: "model", model }), /所选模型的服务商不支持自带联网搜索。/);
	assert.equal(delegateBodies.length, sent + 1);
	sent = delegateBodies.length;
	assert.equal((await api.testNativeSearch(searcher)).result, "rejected");
	assert.equal(delegateBodies.length, sent + 1);
	// 代搜的服务商关闭联网搜索后搜索服务搜不了：写明原因，模型拿不到 web_search。
	await api.saveModel({
		serviceId: searcher,
		revision: (await api.state()).modelRevision,
		name: "DeepSeek 搜索",
		api: "anthropic-messages",
		baseUrl: `http://127.0.0.1:${delegate.address().port}`,
		modelId: "deepseek-flash",
		apiKey: "",
		webSearch: "off",
	});
	if ((await api.state()).modelSettings.id !== chat)
		await api.chooseModelService(chat, (await api.state()).modelRevision);
	assert.equal((await api.state()).webSearch.ready, false);
	assert.equal((await api.state()).webSearch.serviceReason, "disabled");
	const blocked = await api.submit(session, "关闭后再搜");
	await desktop.event((event) => event.requestId === blocked.requestId && event.type === "terminal", 30000);
	assert.equal(fixture.observations.tools.at(-1).includes("web_search"), false);
});
