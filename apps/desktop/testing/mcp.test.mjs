import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { convertServer, createMcpManager, mcpPresets, serverMap } from "../workbench/mcp.mjs";

const server = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));

// 测试替身：可逆变换，保证明文不出现在文件里。
const safeStorage = {
	isEncryptionAvailable: () => true,
	getSelectedStorageBackend: () => "dpapi",
	encryptString: (text) => Buffer.from(text, "utf8").map((byte) => byte ^ 0x5a),
	decryptString: (buffer) => Buffer.from(buffer.map((byte) => byte ^ 0x5a)).toString("utf8"),
};

async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-mcp-"));
	const directory = join(root, "profile");
	const workspaceRoot = join(root, "工作区");
	await mkdir(workspaceRoot, { recursive: true });
	const opened = [];
	const mcp = createMcpManager({
		directory,
		safeStorage,
		openExternal: async (url) => opened.push(url),
		home: root,
		version: "test",
	});
	t.after(async () => {
		await mcp.closeAll();
		await rm(root, { recursive: true, force: true });
	});
	return { root, directory, mcp, opened, workspace: { id: "c".repeat(64), root: workspaceRoot } };
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("stdio 服务：密钥加密保存，按需连接，工具带只读标注，调用结果交给模型", { timeout: 30000 }, async (t) => {
	const { root, directory, mcp, workspace } = await setup(t);
	const pidFile = join(root, "pid");
	const saved = await mcp.save({
		name: "echo",
		transport: "stdio",
		command: process.execPath,
		args: [server],
		env: { MCP_TOKEN: "secret-123", MCP_PID_FILE: pidFile },
	});
	assert.deepEqual(saved.envKeys, ["MCP_TOKEN", "MCP_PID_FILE"]);
	assert.equal(saved.status, "idle");
	assert.doesNotMatch(await readFile(join(directory, "mcp-servers.json"), "utf8"), /secret-123/);

	const tools = await mcp.tools(workspace);
	assert.deepEqual(
		tools.map(({ server: name, tool, toolName, readOnly }) => [name, tool, toolName, readOnly]),
		[
			["echo", "echo", "mcp__echo__echo", true],
			["echo", "write_note", "mcp__echo__write_note", false],
		],
	);
	assert.equal(tools[0].inputSchema.type, "object");
	const [listed] = await mcp.list();
	assert.equal(listed.status, "connected");
	assert.equal(listed.tools.length, 2);
	const result = await mcp.call(tools[0].key, "echo", { text: "你好" }, AbortSignal.timeout(5000));
	assert.deepEqual(result, { content: [{ type: "text", text: "你好|secret-123" }], isError: false });
	assert.equal((await mcp.call(tools[1].key, "write_note", { note: "x" })).isError, true);

	// 编辑时沿用已保存的密钥，连接随配置变化重建。
	await mcp.save({
		id: saved.id,
		name: "echo",
		transport: "stdio",
		command: process.execPath,
		args: [server],
		keepSecrets: true,
	});
	assert.equal((await mcp.list())[0].status, "idle");
	await mcp.tools(workspace);
	const pid = Number(await readFile(pidFile, "utf8"));
	assert.equal(alive(pid), true);
	await mcp.closeAll();
	for (let index = 0; index < 50 && alive(pid); index++) await delay(100);
	assert.equal(alive(pid), false);
});

test("启动失败显示 stderr；停用、删除后不再提供工具", { timeout: 30000 }, async (t) => {
	const { mcp, workspace } = await setup(t);
	const broken = await mcp.save({
		name: "broken",
		command: process.execPath,
		args: [server],
		env: { MCP_FAIL: "缺少配置" },
	});
	assert.deepEqual(await mcp.tools(workspace), []);
	const [listed] = await mcp.list();
	assert.equal(listed.status, "failed");
	assert.match(listed.error, /启动失败：缺少配置/);
	await mcp.toggle(broken.id, false);
	assert.equal((await mcp.list())[0].status, "disabled");
	assert.equal(await mcp.remove(broken.id), true);
	assert.deepEqual(await mcp.list(), []);
});

test("粘贴 JSON：逐条报告重名与无效项，HTTP 请求头加密", async (t) => {
	const { directory, mcp } = await setup(t);
	const result = await mcp.addFromJson(
		JSON.stringify({
			mcpServers: {
				docs: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer token-xyz" } },
				local: { command: "npx", args: ["-y", "pkg"] },
				"bad name": { command: "x" },
				empty: {},
			},
		}),
	);
	assert.deepEqual(result.added, ["docs", "local"]);
	assert.equal(result.errors.length, 2);
	assert.deepEqual((await mcp.addFromJson(JSON.stringify({ local: { command: "npx" } }))).errors, [
		"已有名为「local」的服务，未导入。",
	]);
	await assert.rejects(mcp.addFromJson("{"), /不是有效的 JSON/);
	assert.doesNotMatch(await readFile(join(directory, "mcp-servers.json"), "utf8"), /token-xyz/);
	const docs = (await mcp.list()).find(({ name }) => name === "docs");
	assert.deepEqual([docs.transport, docs.url, docs.headerKeys], ["http", "https://example.com/mcp", ["Authorization"]]);
	await assert.rejects(mcp.save({ name: "local", command: "npx" }), /已有名为「local」/);
});

test("工作区 .mcp.json：信任前不启动，信任当前版本后可用，文件变化后需重新确认", { timeout: 30000 }, async (t) => {
	const { root, mcp, workspace } = await setup(t);
	const pidFile = join(root, "workspace-pid");
	const write = (extra = {}) =>
		writeFile(
			join(workspace.root, ".mcp.json"),
			JSON.stringify({
				mcpServers: { echo: { command: process.execPath, args: [server], env: { MCP_PID_FILE: pidFile, ...extra } } },
			}),
		);
	await write();
	let config = await mcp.workspaceConfig(workspace);
	assert.equal(config.trusted, false);
	assert.deepEqual(
		config.servers.map(({ name }) => name),
		["echo"],
	);
	assert.deepEqual(await mcp.tools(workspace), []);
	await assert.rejects(readFile(pidFile), /ENOENT/);
	await assert.rejects(mcp.trustWorkspace(workspace, "0".repeat(64)), /已变化/);
	await mcp.trustWorkspace(workspace, config.sha256);
	const tools = await mcp.tools(workspace);
	assert.deepEqual(
		tools.map(({ server: name, toolName }) => [name, toolName]),
		[
			["ws-echo", "mcp__ws_echo__echo"],
			["ws-echo", "mcp__ws_echo__write_note"],
		],
	);
	await write({ MCP_TOKEN: "changed" });
	config = await mcp.workspaceConfig(workspace);
	assert.deepEqual([config.trusted, config.changed], [false, true]);
	assert.deepEqual(await mcp.tools(workspace), []);
});

test("导入其他应用的配置：只列出名称，按勾选在 Main 重新读取", async (t) => {
	const { root, mcp } = await setup(t);
	const claude = join(root, "claude.json");
	const cursor = join(root, "cursor.json");
	await writeFile(
		claude,
		JSON.stringify({ mcpServers: { github: { type: "http", url: "https://api.example.com/mcp/" } }, other: 1 }),
	);
	await writeFile(
		cursor,
		JSON.stringify({ mcpServers: { fs: { command: "npx", env: { KEY: "k" } }, broken: { args: [] } } }),
	);
	// 只有偏好设置、没有 mcpServers 的配置文件不应被当作服务表。
	const desktop = join(root, "claude-desktop.json");
	await writeFile(desktop, JSON.stringify({ preferences: { theme: "dark" }, numStartups: 3 }));
	const sources = { "Claude Code": claude, Cursor: cursor, "Claude Desktop": desktop, Missing: join(root, "none.json") };
	const preview = await mcp.importPreview(sources);
	assert.deepEqual(
		preview.map(({ app, name, transport, error }) => [app, name, transport, Boolean(error)]),
		[
			["Claude Code", "github", "http", false],
			["Cursor", "fs", "stdio", false],
			["Cursor", "broken", undefined, true],
		],
	);
	assert.equal(JSON.stringify(preview).includes('"k"'), false);
	const result = await mcp.importServers(sources, [
		{ app: "Claude Code", name: "github" },
		{ app: "Cursor", name: "fs" },
	]);
	assert.deepEqual(result.added.sort(), ["fs", "github"]);
	const listed = await mcp.list();
	assert.deepEqual(listed.map(({ name, source }) => [name, source]).sort(), [
		["fs", "import:Cursor"],
		["github", "import:Claude Code"],
	]);
	assert.equal((await mcp.importPreview(sources)).find(({ name }) => name === "fs").exists, true);
	// 重名时改名导入，原服务保留。
	const renamed = await mcp.importServers(sources, [{ app: "Cursor", name: "fs", as: "fs-cursor" }]);
	assert.deepEqual(renamed, { added: ["fs-cursor"], errors: [] });
	assert.deepEqual((await mcp.list()).map(({ name }) => name).sort(), ["fs", "fs-cursor", "github"]);
});

test("某个服务的密钥解不开时只标记该项，其余服务照常列出", async (t) => {
	const { directory, mcp } = await setup(t);
	await mcp.save({ name: "good", command: "npx" });
	await mcp.save({ name: "locked", command: "npx", env: { TOKEN: "x" } });
	const path = join(directory, "mcp-servers.json");
	const stored = JSON.parse(await readFile(path, "utf8"));
	// 换了电脑或账户后，旧的加密数据无法解开。
	stored.servers.find(({ name }) => name === "locked").secret = Buffer.from("不是有效的密文").toString("base64");
	await writeFile(path, JSON.stringify(stored));
	const listed = await mcp.list();
	assert.deepEqual(
		listed.map(({ name, status }) => [name, status]),
		[
			["good", "idle"],
			["locked", "failed"],
		],
	);
	assert.match(listed[1].error, /无法解密/);
	assert.equal(await mcp.remove(listed[1].id), true);
});

test("配置转换、服务表识别与预设", () => {
	assert.deepEqual(Object.keys(serverMap({ servers: { a: {} } })), ["a"]);
	assert.deepEqual(Object.keys(serverMap({ b: {} })), ["b"]);
	assert.throws(() => serverMap([]), /JSON 对象/);
	const http = convertServer("remote", { url: "https://x.test/mcp", oauth: { clientId: "id", clientSecret: "s" } });
	assert.deepEqual(http.server.oauthConfig, { clientId: "id" });
	assert.equal(http.secret.clientSecret, "s");
	assert.match(convertServer("太长".repeat(20), { command: "x" }).error, /名称只能包含/);
	for (const preset of mcpPresets) {
		assert.match(preset.args.join(" "), /@\d+\.\d+\.\d+/);
		assert.match(preset.key, /_API_KEY$/);
	}
});
