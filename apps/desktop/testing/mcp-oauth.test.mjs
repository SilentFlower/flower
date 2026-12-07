import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMcpManager } from "../workbench/mcp.mjs";
import { startOAuthMcpServer } from "./fixtures/mcp-oauth-server.mjs";

const safeStorage = {
	isEncryptionAvailable: () => true,
	getSelectedStorageBackend: () => "dpapi",
	encryptString: (text) => Buffer.from(text, "utf8").map((byte) => byte ^ 0x5a),
	decryptString: (buffer) => Buffer.from(buffer.map((byte) => byte ^ 0x5a)).toString("utf8"),
};

/** 模拟系统浏览器：打开授权地址，跟随跳转把授权码送回回环地址。 */
async function browser(url) {
	const consent = await fetch(url, { redirect: "manual" });
	const callback = consent.headers.get("location");
	setImmediate(() => void fetch(callback).catch(() => {}));
}

test("HTTP 服务 OAuth：需要登录 → 浏览器授权 → 调用 → 令牌刷新 → 退出登录", { timeout: 30000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-mcp-oauth-"));
	const remote = await startOAuthMcpServer();
	const opened = [];
	// 模拟正式应用注入的 Electron fetch：登录、换令牌和 MCP 请求都应经过它，才能跟随系统代理。
	const requested = [];
	const mcp = createMcpManager({
		directory: root,
		safeStorage,
		openExternal: async (url) => {
			opened.push(url);
			await browser(url);
		},
		fetch: (input, init) => {
			requested.push(new URL(input instanceof Request ? input.url : input).pathname);
			return fetch(input, init);
		},
		home: root,
		version: "test",
	});
	t.after(async () => {
		await mcp.closeAll();
		await remote.close();
		await rm(root, { recursive: true, force: true });
	});
	const workspace = { id: "d".repeat(64), root };
	const saved = await mcp.save({ name: "remote", transport: "http", url: remote.url });

	assert.deepEqual(await mcp.tools(workspace), []);
	assert.equal((await mcp.list())[0].status, "needs-login");

	await mcp.signIn(saved.id);
	assert.equal(opened.length, 1);
	assert.equal(remote.observed.registrations, 1);
	assert.equal(remote.observed.codes, 1);
	for (const path of ["/register", "/token", "/mcp"]) assert.ok(requested.includes(path), path);
	const [listed] = await mcp.list();
	assert.deepEqual([listed.status, listed.signedIn], ["connected", true]);
	assert.doesNotMatch(await readFile(join(root, "mcp-servers.json"), "utf8"), /at-1|rt-1/);

	const [tool] = await mcp.tools(workspace);
	assert.deepEqual([tool.server, tool.tool, tool.readOnly], ["remote", "whoami", true]);
	assert.equal((await mcp.call(tool.key, "whoami", {})).content[0].text, "令牌 at-1");

	// 访问令牌失效后，下一次连接用刷新令牌续期，不需要重新登录。
	remote.expire();
	await mcp.refresh(saved.id);
	assert.equal((await mcp.list())[0].status, "connected");
	assert.equal(remote.observed.refreshes, 1);
	assert.equal((await mcp.call(tool.key, "whoami", {})).content[0].text, "令牌 at-2");

	await mcp.signOut(saved.id);
	remote.expire();
	assert.deepEqual(await mcp.tools(workspace), []);
	assert.deepEqual([(await mcp.list())[0].status, (await mcp.list())[0].signedIn], ["needs-login", false]);
});

test("本机记录的令牌已到期：注入 fetch 时照常发送，服务返回 401 后经注入的 fetch 刷新，不经全局 fetch", {
	timeout: 30000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-mcp-oauth-"));
	// 有效期 1 秒，短于 pi-mcp 的 30 秒提前量：按本机时间，令牌一到手就视为将到期。
	const remote = await startOAuthMcpServer({ expiresIn: 1 });
	const nodeFetch = globalThis.fetch;
	const requested = [];
	const mcp = createMcpManager({
		directory: root,
		safeStorage,
		openExternal: browser,
		fetch: (input, init) => {
			requested.push(new URL(input instanceof Request ? input.url : input).pathname);
			return nodeFetch(input, init);
		},
		home: root,
		version: "test",
	});
	const global = [];
	t.after(async () => {
		globalThis.fetch = nodeFetch;
		await mcp.closeAll();
		await remote.close();
		await rm(root, { recursive: true, force: true });
	});
	const workspace = { id: "e".repeat(64), root };
	const saved = await mcp.save({ name: "remote", transport: "http", url: remote.url });
	await mcp.tools(workspace);
	await mcp.signIn(saved.id);
	// 登录完成后再监视全局 fetch：模拟浏览器的回调请求不计入。
	globalThis.fetch = (input, init) => {
		global.push(new URL(input instanceof Request ? input.url : input).pathname);
		return nodeFetch(input, init);
	};
	const [tool] = await mcp.tools(workspace);
	assert.equal((await mcp.call(tool.key, "whoami", {})).content[0].text, "令牌 at-1");
	assert.equal(remote.observed.refreshes, 0, "服务仍接受的令牌不应提前刷新");

	remote.expire();
	const before = requested.filter((path) => path === "/token").length;
	await mcp.refresh(saved.id);
	assert.equal((await mcp.list())[0].status, "connected");
	assert.equal(remote.observed.refreshes, 1);
	assert.equal(requested.filter((path) => path === "/token").length, before + 1);
	assert.deepEqual(global, []);
	assert.equal((await mcp.call(tool.key, "whoami", {})).content[0].text, "令牌 at-2");
});

test("取消登录：等待浏览器回调时取消，报告已取消且不保存凭据", { timeout: 30000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-mcp-oauth-cancel-"));
	const remote = await startOAuthMcpServer();
	const controller = new AbortController();
	const mcp = createMcpManager({
		directory: root,
		safeStorage,
		// 用户打开了浏览器却没有完成授权，随后在 Flower 里点了取消。
		openExternal: async () => setImmediate(() => controller.abort()),
		home: root,
		version: "test",
	});
	t.after(async () => {
		await mcp.closeAll();
		await remote.close();
		await rm(root, { recursive: true, force: true });
	});
	const saved = await mcp.save({ name: "remote", transport: "http", url: remote.url });
	await assert.rejects(mcp.signIn(saved.id, controller.signal), /已取消登录/);
	assert.equal(remote.observed.codes, 0);
	assert.equal((await mcp.list())[0].signedIn, false);
});

test("身份服务立即跳回：回调在打开浏览器返回之前送达，登录仍然完成", { timeout: 15000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-mcp-oauth-early-"));
	const remote = await startOAuthMcpServer();
	const mcp = createMcpManager({
		directory: root,
		safeStorage,
		// 已登录的身份服务立刻跳回：回调完整送达并得到应答后，打开浏览器才返回。
		openExternal: async (url) => {
			const consent = await fetch(url, { redirect: "manual" });
			const response = await fetch(consent.headers.get("location"));
			assert.equal(response.status, 200);
		},
		home: root,
		version: "test",
	});
	t.after(async () => {
		await mcp.closeAll();
		await remote.close();
		await rm(root, { recursive: true, force: true });
	});
	const saved = await mcp.save({ name: "remote", transport: "http", url: remote.url });
	await mcp.signIn(saved.id);
	assert.equal(remote.observed.codes, 1);
	assert.deepEqual([(await mcp.list())[0].status, (await mcp.list())[0].signedIn], ["connected", true]);
});
