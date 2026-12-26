import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appName, createPermissionRules, normalizeRule, webHost } from "../workbench/permission-rules.mjs";

const workspace = "a".repeat(64);
const other = "b".repeat(64);

async function store() {
	const directory = await mkdtemp(join(tmpdir(), "flower-rules-"));
	test.after(() => rm(directory, { recursive: true, force: true }));
	return { directory, rules: createPermissionRules(directory) };
}

test("规则按工作区保存，相同规则不重复，删除后为空", async () => {
	const { directory, rules } = await store();
	assert.deepEqual(await rules.list(workspace), []);
	const allow = await rules.add(workspace, {
		category: "command",
		match: { prefix: ["npm", "test"] },
		decision: "allow",
	});
	const again = await rules.add(workspace, {
		category: "command",
		match: { prefix: ["npm", "test"] },
		decision: "allow",
	});
	assert.equal(again.id, allow.id);
	await rules.add(workspace, {
		category: "mcp",
		match: { server: "search", tool: "query", extra: 1 },
		decision: "deny",
	});
	await rules.add(other, { category: "write", match: { scope: "workspace" }, decision: "allow" });
	assert.equal((await rules.list(workspace)).length, 2);
	assert.deepEqual((await rules.list(workspace))[1].match, { server: "search", tool: "query" });
	assert.deepEqual(Object.keys(await rules.all()).sort(), [workspace, other]);
	// 重新创建读写接口后仍能读回。
	assert.equal((await createPermissionRules(directory).list(other)).length, 1);
	assert.equal(await rules.remove(workspace, allow.id), true);
	assert.equal(await rules.remove(workspace, allow.id), false);
	assert.equal(await rules.remove(other, (await rules.list(other))[0].id), true);
	assert.deepEqual(
		Object.keys(JSON.parse(await readFile(join(directory, "permission-rules.json"), "utf8")).workspaces),
		[workspace],
	);
});

test("完整命令与固定位置的规则可保存、读回、去重与删除", async () => {
	const { directory, rules } = await store();
	const command = "mkdir -p /tmp/demo\nprintf 'a' > /tmp/demo/a.txt";
	const exact = await rules.add(workspace, { category: "command", match: { command, extra: 1 }, decision: "allow" });
	assert.equal(
		(await rules.add(workspace, { category: "command", match: { command }, decision: "allow" })).id,
		exact.id,
	);
	const fixed = await rules.add(workspace, { category: "write", match: { path: "/tmp/demo/a.txt" }, decision: "allow" });
	const reread = await createPermissionRules(directory).list(workspace);
	assert.deepEqual(
		reread.map(({ category, match }) => [category, match]),
		[
			["command", { command }],
			["write", { path: "/tmp/demo/a.txt" }],
		],
	);
	assert.equal(await rules.remove(workspace, fixed.id), true);
	assert.equal((await rules.list(workspace)).length, 1);
});

test("并发添加都能保存", async () => {
	const { rules } = await store();
	await Promise.all(
		["build", "test", "lint", "start"].map((name) =>
			rules.add(workspace, { category: "command", match: { prefix: ["npm", name] }, decision: "allow" }),
		),
	);
	assert.equal((await rules.list(workspace)).length, 4);
});

test("规则校验与损坏文件", async () => {
	const { directory, rules } = await store();
	for (const input of [
		{ category: "command", match: { prefix: [] }, decision: "allow" },
		{ category: "command", match: { prefix: ["npm"] }, decision: "ask" },
		{ category: "mcp", match: { server: "search" }, decision: "allow" },
		{ category: "write", match: { scope: "anywhere" }, decision: "allow" },
		{ category: "read", match: {}, decision: "deny" },
		// 完整命令与固定位置只能是允许，路径必须为绝对路径。
		{ category: "command", match: { command: "npm test && rm -rf ." }, decision: "deny" },
		{ category: "command", match: { command: "  " }, decision: "allow" },
		{ category: "command", match: { command: "x".repeat(16001) }, decision: "allow" },
		{ category: "write", match: { path: "relative/out.txt" }, decision: "allow" },
		{ category: "read", match: { path: "/tmp/a" }, decision: "deny" },
		{ category: "mcp", match: { path: "/tmp/a" }, decision: "allow" },
	])
		assert.throws(() => normalizeRule(input), /无效的权限规则/);
	await assert.rejects(rules.list("bad"), /请选择已授权的工作区/);
	await writeFile(join(directory, "permission-rules.json"), "{");
	// 损坏时抛错，调用方降级为询问，不能当作没有拒绝规则。
	await assert.rejects(rules.list(workspace), /权限规则文件无法读取/);
	await writeFile(join(directory, "permission-rules.json"), JSON.stringify({ schemaVersion: 2, workspaces: {} }));
	await assert.rejects(rules.list(workspace), /格式无效/);
});

test("网站规则：主机名按 URL 规范化，允许与拒绝都可保存", async () => {
	assert.deepEqual(normalizeRule({ category: "web", match: { host: "Docs.Example.com" }, decision: "deny" }), {
		category: "web",
		match: { host: "docs.example.com" },
		decision: "deny",
	});
	assert.equal(webHost("example.com:80"), "example.com");
	assert.equal(webHost("example.com:8080"), "example.com:8080");
	assert.equal(webHost("中文.cn"), "xn--fiq228c.cn");
	assert.equal(webHost("[::1]:3000"), "[::1]:3000");
	for (const host of ["", "a b", "x/y", "user@x.com", "x:99999", 7])
		assert.throws(() => normalizeRule({ category: "web", match: { host }, decision: "allow" }), /无效的权限规则/);
	// 软件规则按程序文件名，统一小写；路径、没有 .exe 的名字都不收。
	assert.deepEqual(normalizeRule({ category: "computer", match: { app: "EXCEL.EXE" }, decision: "deny" }), {
		category: "computer",
		match: { app: "excel.exe" },
		decision: "deny",
	});
	// Mac 没有 .exe，按应用名收；带路径的仍不收。
	assert.equal(appName(" Microsoft Excel ", true), "microsoft excel");
	assert.equal(appName("微信", true), "微信");
	assert.equal(appName("微信", false), undefined);
	assert.equal(appName("/Applications/WeChat.app", true), undefined);
	for (const app of ["excel", "C:\\Office\\excel.exe", ".exe", "", 1])
		assert.throws(() => normalizeRule({ category: "computer", match: { app }, decision: "deny" }), /无效的权限规则/);
	assert.deepEqual(normalizeRule({ category: "browser", match: { host: "Shop.Example:443" }, decision: "allow" }), {
		category: "browser",
		match: { host: "shop.example:443" },
		decision: "allow",
	});
	assert.throws(() => normalizeRule({ category: "browser", match: { scope: "workspace" }, decision: "allow" }), /无效/);
	const { rules } = await store();
	await rules.add(workspace, { category: "web", match: { host: "example.com" }, decision: "allow" });
	await rules.add(workspace, { category: "browser", match: { host: "example.com" }, decision: "deny" });
	assert.deepEqual(
		(await rules.list(workspace)).map(({ category, match, decision }) => ({ category, match, decision })),
		[
			{ category: "web", match: { host: "example.com" }, decision: "allow" },
			{ category: "browser", match: { host: "example.com" }, decision: "deny" },
		],
	);
});
