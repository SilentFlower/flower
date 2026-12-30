import assert from "node:assert/strict";
import test from "node:test";
import {
	commandPrefix,
	commandTokens,
	evaluatePermission,
	isCompoundCommand,
	isCredentialPath,
	isGitInternal,
	matchesRule,
	mentionsCredentials,
	migrateWriteMode,
	permissionModes,
} from "../workbench/permissions.mjs";

const root = "/work/project";
const home = "/home/flower";
const inside = (path) => path === root || path.startsWith(`${root}/`);
const decide = (mode, request, extra = {}) => evaluatePermission({ mode, request, inside, home, ...extra }).decision;

test("三档默认值：自动编辑只放行工作区内写入，命令与 MCP 仍询问", () => {
	const write = { category: "write", paths: [`${root}/报告.md`] };
	const command = { category: "command", command: "npm test" };
	const mcp = { category: "mcp", server: "search", mcpTool: "query" };
	const read = { category: "read", paths: [`${root}/a.txt`] };
	assert.deepEqual(
		["read", "auto", "full"].map((mode) => [
			decide(mode, read),
			decide(mode, write),
			decide(mode, command),
			decide(mode, mcp),
		]),
		[
			["allow", "read", "read", "read"],
			["allow", "allow", "ask", "ask"],
			["allow", "allow", "allow", "allow"],
		],
	);
	// 未知或缺失的档位按只读处理，降级安装后「完全访问」不会被放大。
	assert.equal(decide("unknown", write), "read");
	assert.equal(decide("full", { category: "network" }), "deny");
});

test("「请求批准」已删除：旧值 ask 迁为自动编辑，未迁移时按只读处理，不会放大", () => {
	assert.deepEqual(permissionModes, ["read", "auto", "full"]);
	assert.equal(migrateWriteMode("ask"), "auto");
	for (const mode of ["read", "auto", "full", undefined, "bogus"]) assert.equal(migrateWriteMode(mode), mode);
	assert.equal(decide("ask", { category: "write", paths: [`${root}/a.txt`] }), "read");
	assert.equal(decide(migrateWriteMode("ask"), { category: "write", paths: [`${root}/a.txt`] }), "allow");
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
	assert.equal(decide("auto", { category: "read", paths: [root] }), "allow");
});

test("拒绝规则优先于完全访问，允许规则与会话允许放宽询问", () => {
	const command = { category: "command", command: "npm test -- --watch" };
	const allow = { category: "command", match: { prefix: ["npm", "test"] }, decision: "allow" };
	const deny = { category: "command", match: { prefix: ["npm", "test"] }, decision: "deny" };
	assert.equal(decide("full", command, { rules: [deny] }), "deny");
	assert.equal(decide("auto", command, { rules: [allow] }), "allow");
	assert.equal(decide("auto", command, { sessionAllows: [allow] }), "allow");
	assert.equal(
		evaluatePermission({ mode: "auto", request: command, sessionAllows: [allow], inside, home }).reason,
		"session",
	);
	assert.equal(decide("auto", { category: "command", command: "npm install" }, { rules: [allow] }), "ask");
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
		assert.equal(decide("auto", { category: "command", command }, { rules: [allow] }), "ask", command);
	assert.equal(decide("full", { category: "command", command: "npm test && rm -rf build" }, { rules: [deny] }), "deny");
	assert.equal(matchesRule(deny, { category: "command", command: "echo ok | rm x" }), true);
	// 单引号内的符号按字面处理。
	assert.equal(isCompoundCommand("git commit -m 'a; b | c'"), false);
	assert.equal(isCompoundCommand('git commit -m "a; b"'), false);
	assert.equal(isCompoundCommand('echo "$(date)"'), true);
});

test("完整命令一字不差才放行，复合命令也可按全文记住", () => {
	const command = "mkdir -p /tmp/demo\nprintf 'a' > /tmp/demo/a.txt";
	const exact = { category: "command", match: { command }, decision: "allow" };
	assert.equal(decide("auto", { category: "command", command }, { sessionAllows: [exact] }), "allow");
	assert.equal(decide("auto", { category: "command", command }, { rules: [exact] }), "allow");
	assert.equal(decide("auto", { category: "command", command: `${command} ` }, { rules: [exact] }), "ask");
	assert.equal(decide("auto", { category: "command", command: `${command}; rm -rf /` }, { rules: [exact] }), "ask");
	// 拒绝规则、凭据与只读仍然优先。
	const deny = { category: "command", match: { prefix: ["printf"] }, decision: "deny" };
	assert.equal(decide("auto", { category: "command", command }, { rules: [exact, deny] }), "deny");
	assert.equal(decide("read", { category: "command", command }, { rules: [exact] }), "read");
	const secret = "cat ~/.ssh/id_rsa && echo ok";
	assert.equal(
		decide("auto", { category: "command", command: secret }, { rules: [{ ...exact, match: { command: secret } }] }),
		"deny",
	);
	// 全文规则不当作拒绝前缀使用。
	assert.equal(matchesRule({ ...exact, decision: "deny" }, { category: "command", command }), false);
});

test("工作区外的读写只有固定位置的允许能放行", () => {
	const write = { category: "write", paths: ["/tmp/out.txt"] };
	const fixed = { category: "write", match: { path: "/tmp/out.txt" }, decision: "allow" };
	assert.equal(decide("auto", write, { sessionAllows: [fixed] }), "allow");
	assert.equal(
		evaluatePermission({ mode: "auto", request: write, sessionAllows: [fixed], inside, home }).reason,
		"session",
	);
	assert.equal(evaluatePermission({ mode: "auto", request: write, rules: [fixed], inside, home }).reason, "rule");
	// 其他位置、其他类别仍询问；只读档仍不能写。
	assert.equal(decide("auto", { category: "write", paths: ["/tmp/other.txt"] }, { rules: [fixed] }), "ask");
	assert.equal(decide("auto", { category: "read", paths: ["/tmp/out.txt"] }, { rules: [fixed] }), "ask");
	assert.equal(decide("read", write, { rules: [fixed] }), "read");
	const read = { category: "read", paths: ["/etc/hosts"] };
	assert.equal(
		decide("read", read, { rules: [{ category: "read", match: { path: "/etc/hosts" }, decision: "allow" }] }),
		"allow",
	);
	// 分隔符与大小写不同的同一路径视为相同。
	const windows = { category: "write", paths: ["C:\\Temp\\Out.txt"] };
	assert.equal(matchesRule({ category: "write", match: { path: "c:/temp/out.txt" }, decision: "allow" }, windows), true);
	// 凭据位置不能借固定位置放行。
	const key = `${home}/.ssh/config`;
	assert.equal(
		decide(
			"auto",
			{ category: "write", paths: [key] },
			{ rules: [{ category: "write", match: { path: key }, decision: "allow" }] },
		),
		"deny",
	);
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

test("网站：除完全访问外都按网站询问，只读档也可以读；按网站记住与拒绝", () => {
	const page = { category: "web", host: "docs.example.com", url: "https://docs.example.com/a?q=1" };
	assert.deepEqual(
		["read", "auto", "full"].map((mode) => decide(mode, page)),
		["ask", "ask", "allow"],
	);
	const allowSite = { category: "web", match: { host: "docs.example.com" }, decision: "allow" };
	assert.equal(decide("auto", page, { sessionAllows: [allowSite] }), "allow");
	assert.equal(decide("read", page, { rules: [allowSite] }), "allow");
	// 另一个网站、同名不同端口都不命中。
	assert.equal(decide("auto", { ...page, host: "example.com" }, { sessionAllows: [allowSite] }), "ask");
	assert.equal(decide("auto", { ...page, host: "docs.example.com:8080" }, { sessionAllows: [allowSite] }), "ask");
	// 拒绝规则在完全访问下也生效。
	assert.equal(decide("full", page, { rules: [{ ...allowSite, decision: "deny" }] }), "deny");
	assert.equal(matchesRule({ category: "mcp", match: { host: "docs.example.com" }, decision: "allow" }, page), false);
});

test("网页操作：与写入同档，只读档只能看；按网站记住，网站规则与网页操作规则互不通用", () => {
	const click = { category: "browser", host: "shop.example", url: "https://shop.example/cart", action: "点击「结算」" };
	assert.deepEqual(
		["read", "auto", "full"].map((mode) => decide(mode, click)),
		["read", "allow", "allow"],
	);
	const operate = { category: "browser", match: { host: "shop.example" }, decision: "allow" };
	assert.equal(matchesRule(operate, click), true);
	assert.equal(matchesRule(operate, { ...click, host: "other.example" }), false);
	// 允许读取这个网站不等于允许在上面操作，反之亦然。
	const read = { category: "web", match: { host: "shop.example" }, decision: "allow" };
	assert.equal(matchesRule(read, click), false);
	assert.equal(decide("auto", { category: "web", host: "shop.example", url: click.url }, { rules: [operate] }), "ask");
	// 拒绝规则在完全访问下也生效；只读档不因允许规则放行。
	assert.equal(decide("full", click, { rules: [{ ...operate, decision: "deny" }] }), "deny");
	assert.equal(decide("read", click, { rules: [operate] }), "read");
	// 在网页里运行脚本与点击、输入同一规则。
	const script = { ...click, action: "运行脚本", script: { code: "1", files: [] } };
	assert.deepEqual(
		["read", "auto", "full"].map((mode) => decide(mode, script)),
		["read", "allow", "allow"],
	);
	assert.equal(decide("full", script, { rules: [{ ...operate, decision: "deny" }] }), "deny");
});

test("操作电脑：只读档不能用，自动编辑与完全访问都不逐个软件询问；按程序名的拒绝规则优先", () => {
	const read = { category: "computer", app: "excel.exe", operation: "read" };
	assert.deepEqual(
		["read", "auto", "full"].map((mode) => decide(mode, read)),
		["read", "allow", "allow"],
	);
	const allow = { category: "computer", match: { app: "excel.exe" }, decision: "allow" };
	const deny = { ...allow, decision: "deny" };
	assert.equal(decide("full", read, { rules: [allow, deny] }), "deny");
	assert.equal(decide("auto", { ...read, app: "dingtalk.exe" }, { rules: [deny] }), "allow");
	assert.equal(decide("read", read, { rules: [allow] }), "read");
});

test("只读命令：只在自动编辑下放行，拒绝规则、凭据与只读档仍优先", () => {
	const look = { category: "command", command: "git status", readOnly: true };
	assert.deepEqual(evaluatePermission({ mode: "auto", request: look, inside, home }), {
		decision: "allow",
		reason: "read-only-command",
	});
	assert.equal(decide("read", look), "read");
	assert.equal(decide("full", look), "allow");
	assert.equal(decide("auto", { ...look, readOnly: false }), "ask");
	assert.equal(decide("auto", { category: "command", command: "git status" }), "ask");
	const deny = { category: "command", match: { prefix: ["git"] }, decision: "deny" };
	assert.equal(decide("auto", look, { rules: [deny] }), "deny");
	assert.equal(decide("auto", { ...look, command: "cat .ssh/id_rsa" }), "deny");
	// 只读标记只对命令生效，不能放行 MCP。
	assert.equal(decide("auto", { category: "mcp", server: "s", mcpTool: "t", readOnly: true }), "ask");
});

test(".git 内的写入：自动编辑询问，只有记住这个位置的允许能放行；完全访问不变", () => {
	const config = `${root}/.git/config`;
	const write = { category: "write", paths: [config] };
	assert.equal(isGitInternal(config), true);
	assert.equal(isGitInternal("C:\\Work\\Proj\\.GIT\\hooks\\pre-commit"), true);
	assert.equal(isGitInternal(`${root}/.github/workflows/ci.yml`), false);
	assert.equal(isGitInternal(`${root}/.gitignore`), false);
	assert.equal(decide("auto", write), "ask");
	assert.equal(decide("read", write), "read");
	assert.equal(decide("full", write), "allow");
	// 「允许写入工作区」放不过 .git；记住这个位置的可以。
	const workspace = { category: "write", match: { scope: "workspace" }, decision: "allow" };
	assert.equal(decide("auto", write, { sessionAllows: [workspace] }), "ask");
	const fixed = { category: "write", match: { path: config }, decision: "allow" };
	assert.equal(decide("auto", write, { sessionAllows: [fixed] }), "allow");
	// 读 .git 不受影响。
	assert.equal(decide("auto", { category: "read", paths: [config] }), "allow");
	assert.equal(decide("auto", { category: "write", paths: [`${root}/src/a.js`] }), "allow");
});
