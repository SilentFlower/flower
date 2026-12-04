import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPermissionRules, normalizeRule } from "../workbench/permission-rules.mjs";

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
	])
		assert.throws(() => normalizeRule(input), /无效的权限规则/);
	await assert.rejects(rules.list("bad"), /请选择已授权的工作区/);
	await writeFile(join(directory, "permission-rules.json"), "{");
	// 损坏时抛错，调用方降级为询问，不能当作没有拒绝规则。
	await assert.rejects(rules.list(workspace), /权限规则文件无法读取/);
	await writeFile(join(directory, "permission-rules.json"), JSON.stringify({ schemaVersion: 2, workspaces: {} }));
	await assert.rejects(rules.list(workspace), /格式无效/);
});
