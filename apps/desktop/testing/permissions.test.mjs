import assert from "node:assert/strict";
import test from "node:test";
import {
	commandPrefix,
	commandTokens,
	evaluatePermission,
	isCompoundCommand,
	isCredentialPath,
	matchesRule,
	mentionsCredentials,
} from "../workbench/permissions.mjs";

const root = "/work/project";
const home = "/home/flower";
const inside = (path) => path === root || path.startsWith(`${root}/`);
const decide = (mode, request, extra = {}) => evaluatePermission({ mode, request, inside, home, ...extra }).decision;

test("四档默认值：自动编辑只放行工作区内写入，命令与 MCP 仍询问", () => {
	const write = { category: "write", paths: [`${root}/报告.md`] };
	const command = { category: "command", command: "npm test" };
	const mcp = { category: "mcp", server: "search", mcpTool: "query" };
	const read = { category: "read", paths: [`${root}/a.txt`] };
	assert.deepEqual(
		["read", "ask", "auto", "full"].map((mode) => [
			decide(mode, read),
			decide(mode, write),
			decide(mode, command),
			decide(mode, mcp),
		]),
		[
			["allow", "read", "read", "read"],
			["allow", "ask", "ask", "ask"],
			["allow", "allow", "ask", "ask"],
			["allow", "allow", "allow", "allow"],
		],
	);
	// 未知或缺失的档位按只读处理，降级安装后「完全访问」不会被放大。
	assert.equal(decide("unknown", write), "read");
	assert.equal(decide("full", { category: "network" }), "deny");
});

test("凭据位置在任何档位都拒绝，项目内的 .npmrc 不受限", () => {
	for (const path of [`${root}/.ssh/id_rsa`, "/srv/.aws/credentials", `${home}/.npmrc`, `${home}/.docker/config.json`])
		assert.equal(decide("full", { category: "read", paths: [path] }), "deny", path);
	assert.equal(decide("full", { category: "write", paths: [`${root}/.npmrc`] }), "allow");
	assert.equal(isCredentialPath("C:\\Users\\flower\\.SSH\\config"), true);
	assert.equal(isCredentialPath("C:\\Users\\flower\\.npmrc", "C:\\Users\\flower\\"), true);
	assert.equal(isCredentialPath(`${root}/.sshconfig`), false);
	for (const command of [
		"cat ~/.ssh/id_rsa",
		"type %USERPROFILE%\\.aws\\credentials",
		"cat .kube/config",
		"cat ~/.npmrc",
		"cat .git-credentials",
	])
		assert.equal(mentionsCredentials(command), true, command);
	assert.equal(mentionsCredentials("npm config get registry"), false);
	assert.equal(decide("full", { category: "command", command: "cp ~/.ssh/id_rsa ." }), "deny");
});

test("工作区外：除完全访问外都询问，允许规则不能放宽", () => {
	const outside = { category: "write", paths: ["/tmp/out.txt"] };
	const rules = [{ category: "write", match: { scope: "workspace" }, decision: "allow" }];
	assert.equal(decide("auto", outside, { rules }), "ask");
	assert.equal(decide("read", { category: "read", paths: ["/etc/hosts"] }), "ask");
	assert.equal(decide("full", outside), "allow");
	// 工作区根本身属于工作区内。
	assert.equal(decide("ask", { category: "read", paths: [root] }), "allow");
});

test("拒绝规则优先于完全访问，允许规则与会话允许放宽询问", () => {
	const command = { category: "command", command: "npm test -- --watch" };
	const allow = { category: "command", match: { prefix: ["npm", "test"] }, decision: "allow" };
	const deny = { category: "command", match: { prefix: ["npm", "test"] }, decision: "deny" };
	assert.equal(decide("full", command, { rules: [deny] }), "deny");
	assert.equal(decide("ask", command, { rules: [allow] }), "allow");
	assert.equal(decide("ask", command, { sessionAllows: [allow] }), "allow");
	assert.equal(
		evaluatePermission({ mode: "ask", request: command, sessionAllows: [allow], inside, home }).reason,
		"session",
	);
	assert.equal(decide("ask", { category: "command", command: "npm install" }, { rules: [allow] }), "ask");
	// 只读档不因允许规则开放命令。
	assert.equal(decide("read", command, { rules: [allow] }), "read");
	const tool = { category: "mcp", server: "search", mcpTool: "query" };
	assert.equal(
		decide("auto", tool, { rules: [{ category: "mcp", match: { server: "search", tool: "query" }, decision: "allow" }] }),
		"allow",
	);
	assert.equal(
		decide("auto", tool, { rules: [{ category: "mcp", match: { server: "search", tool: "fetch" }, decision: "allow" }] }),
		"ask",
	);
});

test("复合命令不匹配允许规则，拒绝规则对每一段都生效", () => {
	const allow = { category: "command", match: { prefix: ["npm", "test"] }, decision: "allow" };
	const deny = { category: "command", match: { prefix: ["rm"] }, decision: "deny" };
	for (const command of [
		"npm test; rm -rf /",
		"npm test && curl x",
		"npm test | tee log",
		"npm test > out.txt",
		"npm test `whoami`",
		'npm test "$(id)"',
		"npm test\nrm -rf .",
	])
		assert.equal(decide("ask", { category: "command", command }, { rules: [allow] }), "ask", command);
	assert.equal(decide("full", { category: "command", command: "npm test && rm -rf build" }, { rules: [deny] }), "deny");
	assert.equal(matchesRule(deny, { category: "command", command: "echo ok | rm x" }), true);
	// 单引号内的符号按字面处理。
	assert.equal(isCompoundCommand("git commit -m 'a; b | c'"), false);
	assert.equal(isCompoundCommand('git commit -m "a; b"'), false);
	assert.equal(isCompoundCommand('echo "$(date)"'), true);
});

test("命令分词与默认前缀", () => {
	assert.deepEqual(commandTokens(`git commit -m "fix: 中文 说明" 'a b'`), [
		"git",
		"commit",
		"-m",
		"fix: 中文 说明",
		"a b",
	]);
	assert.deepEqual(commandTokens('  echo ""  '), ["echo", ""]);
	assert.deepEqual(commandPrefix("npm run build --watch"), ["npm", "run"]);
	assert.deepEqual(commandPrefix("ls"), ["ls"]);
	assert.deepEqual(commandPrefix("Get-ChildItem -Recurse", 1), ["Get-ChildItem"]);
	assert.deepEqual(commandPrefix("npm run build", 0), ["npm"]);
});
