import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgents } from "../workbench/agents.mjs";
import { createMcpManager } from "../workbench/mcp.mjs";
import { createPluginConfig } from "../workbench/plugin-config.mjs";
import {
	createPluginRequests,
	networkAllows,
	pluginFetch,
	pluginFetchConcurrency,
	pluginFetchLimit,
} from "../workbench/plugin-fetch.mjs";
import { createSkills } from "../workbench/skills.mjs";
import { approveWorkspace } from "../workbench/workspace.mjs";

const echoServer = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));

// 测试替身：可逆变换，保证明文不出现在文件里。
const safeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (text) => Buffer.from(text, "utf8").map((byte) => byte ^ 0x5a),
	decryptString: (buffer) => Buffer.from(buffer.map((byte) => byte ^ 0x5a)).toString("utf8"),
};

/** 临时目录，测试结束删除。@param {object} t 测试上下文 @returns {Promise<string>} 目录 */
async function temporary(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-plugin-capability-"));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
	return root;
}

const settings = [
	{ key: "token", label: "令牌", type: "secret" },
	{ key: "zone", label: "区域", type: "select", options: ["东", "西"] },
	{ key: "verbose", label: "详细", type: "toggle" },
	{ key: "note", label: "备注", type: "text" },
];

test("插件配置项：按类型校验，密钥加密落盘、页面只知道是否已填，重启后读回，卸载删除", async (t) => {
	const directory = await temporary(t);
	const logs = [];
	let config = createPluginConfig({ directory, safeStorage, log: (entry) => logs.push(entry) });
	await config.start();
	assert.deepEqual(config.view("demo", settings), { token: false, zone: "", verbose: false, note: "" });
	await config.set("demo", settings, "token", "sk-明文");
	await config.set("demo", settings, "zone", "西");
	await config.set("demo", settings, "verbose", true);
	await config.set("demo", settings, "note", "备注");
	const file = join(directory, "plugin-data", "demo", "settings.json");
	assert.doesNotMatch(await readFile(file, "utf8"), /sk-明文/);
	assert.deepEqual(config.view("demo", settings), { token: true, zone: "西", verbose: true, note: "备注" });
	await assert.rejects(config.set("demo", settings, "zone", "南"), /只能选 东、西/);
	await assert.rejects(config.set("demo", settings, "verbose", "true"), /值不合法/);
	await assert.rejects(config.set("demo", settings, "missing", "x"), /没有配置项「missing」/);

	config = createPluginConfig({ directory, safeStorage });
	await config.start();
	assert.deepEqual(config.values("demo"), { token: "sk-明文", zone: "西", verbose: true, note: "备注" });
	await config.set("demo", settings, "token", "");
	assert.equal(config.view("demo", settings).token, false);
	assert.equal("token" in config.values("demo"), false);

	// 系统不能加密时不存密钥；密文解不开时按没填处理并记日志。
	const locked = createPluginConfig({ directory, safeStorage: { ...safeStorage, isEncryptionAvailable: () => false } });
	await locked.start();
	await assert.rejects(locked.set("demo", settings, "token", "x"), /本机无法加密保存/);
	await writeFile(file, JSON.stringify({ values: { note: "旧备注" }, secrets: { token: "AAAA" } }));
	const broken = createPluginConfig({
		directory,
		safeStorage: {
			...safeStorage,
			decryptString: () => {
				throw new Error("坏了");
			},
		},
		log: (entry) => logs.push(entry),
	});
	await broken.start();
	assert.deepEqual(broken.values("demo"), { note: "旧备注" });
	assert.equal(broken.view("demo", settings).token, false);
	assert.ok(logs.some(({ category }) => category === "plugin-config-secret-failed"));
	// 解不开的密文不丢：改别的项时原样写回，系统凭据恢复后还能读出。
	await broken.set("demo", settings, "zone", "东");
	assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
		values: { note: "旧备注", zone: "东" },
		secrets: { token: "AAAA" },
	});

	// 别的版本把 note 存成了密钥：当前版本声明为 text 时不把原文交给页面；改成普通值后旧密文去掉。
	const sealedNote = Buffer.from("私密备注", "utf8")
		.map((byte) => byte ^ 0x5a)
		.toString("base64");
	await writeFile(file, JSON.stringify({ values: {}, secrets: { note: sealedNote } }));
	const switched = createPluginConfig({ directory, safeStorage });
	await switched.start();
	assert.equal(switched.view("demo", settings).note, "");
	await switched.set("demo", settings, "note", "公开备注");
	assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { values: { note: "公开备注" }, secrets: {} });

	// 启动时没列到这个插件（如目录暂时读不了）：改配置前先读文件，不用空内容覆盖。
	const late = createPluginConfig({ directory, safeStorage });
	await late.set("demo", settings, "verbose", true);
	assert.deepEqual(JSON.parse(await readFile(file, "utf8")).values, { note: "公开备注", verbose: true });

	// 文件读不了（不是没有文件）时不写，免得用空内容覆盖原配置。
	const blockedDirectory = join(directory, "blocked");
	await mkdir(join(blockedDirectory, "plugin-data", "demo", "settings.json"), { recursive: true });
	const unreadable = createPluginConfig({ directory: blockedDirectory, safeStorage, log: (entry) => logs.push(entry) });
	await unreadable.start();
	await assert.rejects(unreadable.set("demo", settings, "zone", "西"), /暂时读不了/);

	await config.remove("demo");
	await assert.rejects(stat(join(directory, "plugin-data", "demo")), /ENOENT/);
	assert.deepEqual(config.values("demo"), {});
});

test("ctx.fetch 的地址核对：协议、主机、端口都要对上，*. 只匹配子域，带凭据的地址拒绝", () => {
	const declared = ["https://api.example.com", "https://*.cdn.example.com:8443", "http://127.0.0.1:8080"];
	for (const url of [
		"https://api.example.com/v1/x?y=1",
		"https://img.cdn.example.com:8443/a.png",
		"https://a.b.cdn.example.com:8443/",
		"http://127.0.0.1:8080/health",
	])
		assert.equal(networkAllows(declared, url), true, url);
	for (const url of [
		"http://api.example.com/",
		"https://api.example.com:444/",
		"https://cdn.example.com:8443/",
		"https://img.cdn.example.com/",
		"https://evilcdn.example.com:8443/",
		"https://user:pass@api.example.com/",
		"http://localhost:8080/",
		"不是地址",
	])
		assert.equal(networkAllows(declared, url), false, url);
});

test("ctx.fetch 代发：逐跳核对、303 改 GET 去掉请求体、307 原样重发、跳出范围与跳太多拒绝、去掉宿主管的请求头", async () => {
	const declared = ["https://api.example.com", "https://*.example.org"];
	const seen = [];
	const routes = {
		"https://api.example.com/start": { status: 303, location: "/next" },
		"https://api.example.com/next": { status: 307, location: "https://files.example.org/data" },
		"https://files.example.org/data": { status: 200, body: "好" },
		"https://api.example.com/away": { status: 302, location: "https://evil.example.net/" },
		"https://api.example.com/loop": { status: 302, location: "/loop" },
	};
	const hop = async (url, request) => {
		seen.push([url, request.method, request.body?.toString() ?? "", request.headers]);
		const route = routes[url];
		if (route.location) return { location: route.location, status: route.status };
		return {
			status: route.status,
			statusText: "OK",
			headers: { "content-type": "text/plain" },
			body: Buffer.from(route.body),
		};
	};
	const response = await pluginFetch(hop, declared, "https://api.example.com/start", {
		method: "post",
		headers: {
			"X-Key": "1",
			Authorization: "Bearer 令牌",
			Cookie: "steal",
			Host: "other",
			"Proxy-Authorization": "p",
			"Sec-Fetch-Mode": "cors",
		},
		body: "内容",
	});
	assert.equal(response.ok, true);
	assert.equal(response.url, "https://files.example.org/data");
	assert.equal(Buffer.from(response.body).toString(), "好");
	assert.deepEqual(
		seen.map(([url, method, body]) => [url, method, body]),
		[
			["https://api.example.com/start", "POST", "内容"],
			["https://api.example.com/next", "GET", ""],
			["https://files.example.org/data", "GET", ""],
		],
	);
	assert.deepEqual(seen[0][3], { "x-key": "1", authorization: "Bearer 令牌" });
	assert.deepEqual(seen[1][3], { "x-key": "1", authorization: "Bearer 令牌" }, "同源跳转保留令牌");
	assert.deepEqual(seen[2][3], { "x-key": "1" }, "跳到另一个声明的源时不带令牌");

	await assert.rejects(
		pluginFetch(hop, declared, "https://api.example.com/away"),
		/没有声明可以访问 https:\/\/evil\.example\.net/,
	);
	await assert.rejects(pluginFetch(hop, declared, "https://api.example.com/loop"), /跳转次数过多/);
	await assert.rejects(pluginFetch(hop, declared, "https://other.example.com/"), /没有声明可以访问/);
	await assert.rejects(
		pluginFetch(hop, declared, "https://api.example.com/start", { method: "TRACE" }),
		/不支持的请求方法/,
	);
	await assert.rejects(
		pluginFetch(hop, declared, "https://api.example.com/start", { body: "x" }),
		/GET 请求不能带请求体/,
	);
	await assert.rejects(
		pluginFetch(hop, declared, "https://api.example.com/start", { method: "POST", body: { a: 1 } }),
		/只能是文字或二进制数据/,
	);
	await assert.rejects(
		pluginFetch(hop, declared, "https://api.example.com/start", {
			method: "POST",
			body: new Uint8Array(pluginFetchLimit + 1),
		}),
		/超过 20 MB/,
	);
	// 外部取消（页面卸载）立即结束等待。
	const cancel = new AbortController();
	const hanging = pluginFetch(
		(_url, _request, signal) =>
			new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
		declared,
		"https://api.example.com/slow",
		{},
		cancel.signal,
	);
	cancel.abort(new Error("已取消"));
	await assert.rejects(hanging, /已取消/);
});

test("ctx.fetch 按插件排队：同时最多 8 个，多出的等前面的结束；插件停用时中止进行中与排队中的请求，等待中停用的不再发出", async () => {
	const live = new Set(["a", "b"]);
	let running = 0;
	let peak = 0;
	const releases = [];
	const hop = (_url, _request, signal) =>
		new Promise((resolve, reject) => {
			running++;
			peak = Math.max(peak, running);
			const done = (settle, value) => {
				running--;
				settle(value);
			};
			releases.push(() => done(resolve, { status: 200, headers: {}, body: Buffer.from("x") }));
			signal.addEventListener("abort", () => done(reject, signal.reason), { once: true });
		});
	const requests = createPluginRequests({
		hop,
		declared(id) {
			if (!live.has(id)) throw new Error("插件没有启用");
			return ["https://api.example.com"];
		},
	});
	await assert.rejects(requests.request("c", "https://api.example.com/"), /插件没有启用/);
	const calls = Array.from({ length: pluginFetchConcurrency + 2 }, () =>
		requests.request("a", "https://api.example.com/").then(
			() => "ok",
			(error) => error.message,
		),
	);
	const other = requests.request("b", "https://api.example.com/");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(peak, pluginFetchConcurrency + 1, "插件 a 最多 8 个，插件 b 不受 a 排队影响");
	releases.shift()();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(running, pluginFetchConcurrency + 1, "结束一个就放进一个排队的");
	live.delete("a");
	requests.abort(live);
	const results = await Promise.all(calls);
	assert.equal(results.filter((result) => result === "ok").length, 1);
	assert.ok(results.slice(1).every((result) => result === "插件已停用，请求已取消"));
	releases.at(-1)?.();
	for (const release of releases) release();
	assert.equal((await other).status, 200, "没停用的插件不受影响");
});

test("插件技能与子代理：标「插件」、只读，同名时个人与工作区优先，停用（目录不在列表里）即消失", async (t) => {
	const root = await temporary(t);
	const profile = join(root, "profile");
	const project = join(root, "project");
	const plugin = join(root, "plugin");
	await mkdir(join(plugin, "skills", "lookup"), { recursive: true });
	await mkdir(join(plugin, "skills", "broken"), { recursive: true });
	await mkdir(join(plugin, "agents"), { recursive: true });
	await mkdir(join(project, ".claude", "agents"), { recursive: true });
	await mkdir(profile);
	await writeFile(
		join(plugin, "skills", "lookup", "SKILL.md"),
		"---\nname: lookup\ndescription: 查询订单\n---\n# 步骤\n",
	);
	await writeFile(join(plugin, "agents", "helper.md"), "---\nname: helper\ndescription: 插件的帮手\n---\n插件提示词\n");
	await writeFile(
		join(plugin, "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: 插件审查\n---\n插件提示词\n",
	);
	await writeFile(
		join(project, ".claude", "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: 工作区审查\n---\n工作区提示词\n",
	);
	const workspace = await approveWorkspace(project);
	let sources = [{ id: "team-kit", name: "团队工具箱", path: plugin }];

	const skills = createSkills({
		directory: profile,
		plugins: () => sources.map((item) => ({ ...item, path: join(item.path, "skills") })),
	});
	const listed = await skills.list(workspace);
	const lookup = listed.find(({ name }) => name === "lookup");
	assert.equal(lookup.place, "plugin");
	assert.deepEqual(lookup.plugin, { id: "team-kit", name: "团队工具箱" });
	assert.match(listed.find(({ id }) => id === "broken").error, /缺少 SKILL\.md/);
	assert.ok((await skills.available(workspace)).some(({ id }) => id === "lookup"));
	await assert.rejects(
		skills.update(workspace, lookup.ref, { name: "lookup", description: "改", body: "x" }),
		/不能编辑/,
	);
	await assert.rejects(skills.setEnabled(workspace, lookup.ref, false), /随插件启用或停用/);
	await assert.rejects(skills.remove(workspace, lookup.ref), /随插件卸载/);
	const { skill: copied } = await skills.copyToPersonal(workspace, lookup.ref);
	assert.equal(copied.place, "personal");
	const after = await skills.list(workspace);
	assert.equal(after.find(({ name, place }) => name === "lookup" && place === "plugin").shadowedBy, "personal");

	const agents = createAgents({
		directory: profile,
		plugins: () => sources.map((item) => ({ ...item, path: join(item.path, "agents") })),
	});
	const { agents: roles } = await agents.list(workspace);
	const helper = roles.find(({ name, place }) => name === "helper" && place === "plugin");
	assert.deepEqual(helper.plugin, { id: "team-kit", name: "团队工具箱" });
	assert.equal(roles.find(({ name, place }) => name === "reviewer" && place === "plugin").shadowedBy, "workspace");
	await assert.rejects(agents.remove(workspace, helper.ref), /随插件卸载/);

	sources = [];
	assert.equal(
		(await skills.list(workspace)).some(({ place }) => place === "plugin"),
		false,
	);
	assert.equal(
		(await agents.list(workspace)).agents.some(({ place }) => place === "plugin"),
		false,
	);
});

test("插件的 MCP 服务：随目标列表出现、工具带连接指纹，配置变了关掉旧连接、目标去掉即撤下", {
	timeout: 30000,
}, async (t) => {
	const root = await temporary(t);
	let token = "第一版";
	let enabled = true;
	let stamp = "install-1";
	const target = () => ({
		key: "p:team-kit:orders",
		label: "team-kit-orders",
		plugin: { id: "team-kit", name: "团队工具箱", source: "orders" },
		stamp,
		server: { transport: "stdio", command: process.execPath, args: [echoServer], cwd: root, env: { MCP_TOKEN: token } },
	});
	let changes = 0;
	const mcp = createMcpManager({
		directory: join(root, "profile"),
		safeStorage,
		openExternal: async () => {},
		home: root,
		version: "test",
		onChange: () => changes++,
		pluginServers: () => (enabled ? [target()] : []),
	});
	t.after(() => mcp.closeAll());
	const workspace = { id: "e".repeat(64), root };

	const tools = await mcp.tools(workspace);
	const echo = tools.find(({ tool }) => tool === "echo");
	assert.equal(echo.key, "p:team-kit:orders");
	assert.equal(echo.server, "team-kit-orders");
	assert.equal(typeof echo.revision, "string");
	assert.equal(mcp.revision("p:team-kit:orders"), echo.revision);
	const result = await mcp.call(echo.key, "echo", { text: "你好" }, AbortSignal.timeout(5000));
	assert.equal(result.content[0].text, "你好|第一版");
	assert.deepEqual(
		mcp.pluginList().map(({ key, plugin, source, state, tools: names }) => [key, plugin, source, state, names]),
		[["p:team-kit:orders", "团队工具箱", "orders", "connected", ["echo", "write_note"]]],
	);
	// 不在 MCP 页的用户服务里。
	assert.deepEqual(await mcp.list(), []);

	token = "第二版";
	const before = changes;
	await mcp.syncPlugins();
	assert.ok(changes > before, "关掉旧连接后通知页面");
	// 关掉后立即在后台按新配置重连（对话取工具时不等连接）。
	assert.ok(["connecting", "connected"].includes(mcp.pluginList()[0].state));
	const renewed = (await mcp.tools(workspace)).find(({ tool }) => tool === "echo");
	assert.notEqual(renewed.revision, echo.revision);
	assert.equal(
		(await mcp.call(renewed.key, "echo", { text: "再" }, AbortSignal.timeout(5000))).content[0].text,
		"再|第二版",
	);

	// 升级或开发重载换了代码标识：命令与配置不变也重连，审批前拿到的版本对不上。
	await mcp.tools(workspace);
	const previousRevision = mcp.revision("p:team-kit:orders");
	stamp = "install-2";
	await mcp.syncPlugins();
	await mcp.tools(workspace);
	assert.notEqual(mcp.revision("p:team-kit:orders"), previousRevision);

	// 配置改动的同步还在等旧连接关完时停用插件：两次同步排队执行，不按关闭前的目标连上已停用的插件。
	token = "第三版";
	const first = mcp.syncPlugins();
	enabled = false;
	const second = mcp.syncPlugins();
	await Promise.all([first, second]);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.deepEqual(mcp.pluginList(), []);
	assert.equal(mcp.revision("p:team-kit:orders"), undefined, "已停用的插件没有连接");
	assert.deepEqual(await mcp.tools(workspace), []);
});
