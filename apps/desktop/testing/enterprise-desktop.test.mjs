import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const loginDemo = fileURLToPath(new URL("../plugin-kit/examples/login-demo/", import.meta.url));
const trustedDemo = fileURLToPath(new URL("../plugin-kit/examples/trusted-demo/", import.meta.url));
const product = { name: "示例智能办公", appId: "example.office", userDataName: "Example Office" };
// 系统加密的替身：可逆但不是明文。
const safeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (text) => Buffer.from(`sealed:${text}`),
	decryptString: (data) => data.toString().replace(/^sealed:/, ""),
};

function text(message) {
	return typeof message.content === "string"
		? message.content
		: (message.content ?? []).map((part) => part.text ?? "").join("\n");
}

/**
 * 企业目录：enterprise.json 放在 policy/，随包扩展放在 extensions/，经环境变量交给 Main（未打包时才认）。
 * @param {object} t 测试上下文 @param {string} root 临时目录 @param {object} policy 策略 @returns {Promise<string>} 扩展目录
 */
async function enterprise(t, root, policy) {
	const extensions = join(root, "extensions");
	await mkdir(extensions, { recursive: true });
	await mkdir(join(root, "policy"));
	await writeFile(join(root, "policy", "enterprise.json"), JSON.stringify(policy));
	process.env.FLOWER_EXTENSIONS_DIR = extensions;
	process.env.FLOWER_ENTERPRISE_DIR = join(root, "policy");
	t.after(() => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		delete process.env.FLOWER_ENTERPRISE_DIR;
	});
	return extensions;
}

/** 等关卡满足条件。@param {object} api preload 接口 @param {(gate: object) => boolean} predicate 条件 @returns {Promise<object>} 关卡 */
async function gateOf(api, predicate) {
	const deadline = Date.now() + 15000;
	for (;;) {
		const gate = await api.gate.state();
		if (predicate(gate)) return gate;
		if (Date.now() > deadline) throw new Error(`等待关卡超时，当前 ${JSON.stringify(gate)}`);
		await delay(20);
	}
}

test("登录关卡经真实 Main：未登录时不初始化、页面调用与非 gate 扩展调用被拦、诊断照常导出；登录后初始化；退出登录期间排队消息不派发也不暂停，重新登录后接着发；重启后静默登录", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-enterprise-desktop-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 策略里的顺序即加载顺序：故意与目录名的字典序相反。
	const extensions = await enterprise(t, root, {
		product,
		extensions: [{ id: "trusted-demo" }, { id: "login-demo", required: true }],
		login: { extension: "login-demo" },
	});
	await cp(loginDemo, join(extensions, "login-demo"), { recursive: true });
	await cp(trustedDemo, join(extensions, "trusted-demo"), { recursive: true });
	// 同版本覆盖安装留下的旧扩展：策略没列，启动时不加载。
	await cp(trustedDemo, join(extensions, "stale"), { recursive: true });
	await writeFile(
		join(extensions, "stale", "flower-plugin.json"),
		JSON.stringify({ ...JSON.parse(await readFile(join(trustedDemo, "flower-plugin.json"), "utf8")), id: "stale" }),
	);
	const firstReply = Promise.withResolvers();
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			const prompt = text(messages.findLast(({ role }) => role === "user"));
			if (prompt === "慢：第一问") await firstReply.promise;
			return { text: `回答：${prompt}` };
		},
	});
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		firstReply.resolve();
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;

	// 登录扩展有页面部分：页面报上结果之前在等。测试替身不走 preload 的同步取策略，加载序号停在 0。
	assert.equal((await api.gate.state()).state, "loading");
	assert.deepEqual(
		(await api.plugins.list()).plugins.filter(({ bundled }) => bundled).map(({ id }) => id),
		["trusted-demo", "login-demo"],
		"按策略顺序加载，策略没列的目录不加载",
	);
	await api.extensions.ready(0, [{ id: "trusted-demo" }, { id: "login-demo" }]);
	assert.deepEqual(
		await gateOf(api, ({ state }) => !["loading", "checking"].includes(state)),
		{ state: "locked" },
		"没有保存的账号",
	);
	assert.equal((await api.state()).ready, false, "未登录时不读本机资料");
	await assert.rejects(api.diagnostics(), /请先登录/);
	await assert.rejects(api.extensions.invoke("login-demo", "settings", []), /请先登录/);
	// 随包扩展在登录前登记的页面工具照常交给主进程（只进内存）；关卡期间交回的工具结果也收下。
	await api.plugins.tools("trusted-demo", [
		{ name: "page_lookup", description: "页面里查询", inputSchema: { type: "object" }, readOnly: true, instance: 1 },
	]);
	await api.plugins.toolResult("没有这次调用", "结果");
	desktop.save(join(root, "诊断.txt"));
	assert.equal(await api.exportDiagnostics(), join(root, "诊断.txt"));
	const exported = await readFile(join(root, "诊断.txt"), "utf8");
	assert.match(exported, /^示例智能办公 诊断信息/);
	assert.match(exported, /（enterprise，更新渠道：稳定版）/);
	assert.match(exported, /工作台尚未初始化：等待登录/);

	assert.equal(await api.extensions.invoke("login-demo", "sign-in", ["张三"]), true);
	await desktop.state((state) => state.ready);
	assert.deepEqual(await api.gate.state(), { state: "open", user: { id: "demo:张三", name: "张三" } });
	assert.ok(desktop.updates.some((message) => message.kind === "gate" && message.gate.state === "open"));
	assert.deepEqual(await api.extensions.invoke("login-demo", "settings", []), { lifetime: 30, failRefresh: false });

	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: "local-test",
		apiKey: "",
		capability: { mode: "none", contextWindow: "8192", levels: [] },
	});
	desktop.choose(workspace);
	const id = await api.chooseWorkspace();
	const first = await api.submit(id, "慢：第一问");
	const second = await api.submit(id, "第二问", false, undefined, { later: true });
	assert.ok(first.requestId && second.queued);

	// 退出登录：进行中的运行照常收尾，队首不派发，也不把队列写成暂停。
	await api.gate.signOut();
	assert.equal((await api.gate.state()).state, "locked");
	await assert.rejects(api.diagnostics(), /请先登录/);
	firstReply.resolve();
	await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal");
	await delay(300);
	const held = await api.state();
	assert.deepEqual(
		held.queue.items.map(({ input }) => input),
		["第二问"],
	);
	assert.equal(held.queue.paused, false);

	assert.equal(await api.extensions.invoke("login-demo", "sign-in", ["张三"]), true);
	await desktop.state((state) => !state.queue.items.length && !state.sessions.find((entry) => entry.id === id).busy);
	assert.deepEqual(
		(await api.history(id)).map(({ input }) => input),
		["慢：第一问", "第二问"],
	);

	await desktop.restart();
	await api.extensions.ready(0, [{ id: "login-demo" }]);
	await desktop.state((state) => state.ready);
	assert.equal((await api.gate.state()).user.name, "张三", "重启后静默登录");
});

test("必装扩展经真实 Main：主进程部分失败停在阻断页、不初始化；重试成功后重新加载，页面部分失败仍阻断，旧加载的上报不算；都成功后开放", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-enterprise-blocked-"));
	const extensions = await enterprise(t, root, { product, extensions: [{ id: "corp", required: true }] });
	const corp = join(extensions, "corp");
	await mkdir(corp);
	await writeFile(
		join(corp, "flower-plugin.json"),
		JSON.stringify({
			id: "corp",
			name: "企业组件",
			version: "1.0.0",
			flower: "1.1",
			main: "main.mjs",
			renderer: "ui.mjs",
		}),
	);
	// 第一次激活缺配置：测试写好配置文件后重试才成功。
	const ready = join(root, "configured");
	await writeFile(
		join(corp, "main.mjs"),
		`import { existsSync } from "node:fs";
		export function activate() { if (!existsSync(${JSON.stringify(ready)})) throw new Error("缺少配置"); }`,
	);
	await writeFile(join(corp, "ui.mjs"), "export function activate() {}");
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;

	const blocked = await gateOf(api, ({ state }) => state !== "loading");
	assert.deepEqual(blocked, { state: "blocked", problems: [{ name: "企业组件", reason: "主进程部分：缺少配置" }] });
	assert.equal((await api.state()).ready, false);
	desktop.save(join(root, "诊断.txt"));
	await api.exportDiagnostics();
	assert.match(
		await readFile(join(root, "诊断.txt"), "utf8"),
		/工作台尚未初始化：企业组件未能加载：企业组件（主进程部分：缺少配置）/,
	);

	// 页面部分在被阻断的这次加载里报了成功：重试后这份旧上报作废，不能凭它提前开始初始化。
	await api.extensions.ready(0, [{ id: "corp" }]);
	await writeFile(ready, "");
	await api.extensions.retry();
	assert.equal(desktop.reloads, 1, "重试后重新加载窗口");
	assert.equal((await api.gate.state()).state, "loading", "等新页面的结果");
	assert.equal((await api.state()).ready, false, "旧上报不算，不提前初始化");
	// 重试作废了旧序号：旧页面迟到的上报不算。测试替身不重放 preload，新页面的序号就是作废后的当前值 1。
	await api.extensions.ready(0, [{ id: "corp" }]);
	await api.extensions.ready(5, [{ id: "corp" }]);
	assert.equal((await api.gate.state()).state, "loading", "不是当前加载的上报不算");
	await api.extensions.ready(1, [{ id: "corp", error: "页面出错" }]);
	assert.deepEqual(await api.gate.state(), {
		state: "blocked",
		problems: [{ name: "企业组件", reason: "页面部分：页面出错" }],
	});
	await api.extensions.ready(1, []);
	assert.equal((await api.gate.state()).problems[0].reason, "页面部分没有加载");
	await api.extensions.ready(1, [{ id: "corp" }]);
	assert.deepEqual(await api.gate.state(), { state: "open" }, "没有登录要求：必装扩展都好了就开放");
	await desktop.state((state) => state.ready);
});

test("登录扩展的主进程部分失败后重试：上一个页面报的失败还在时也开始静默登录，重新加载的页面报上成功后开放", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-enterprise-login-retry-"));
	const extensions = await enterprise(t, root, {
		product,
		extensions: [{ id: "corp", required: true }],
		login: { extension: "corp" },
	});
	const corp = join(extensions, "corp");
	await mkdir(corp);
	await writeFile(
		join(corp, "flower-plugin.json"),
		JSON.stringify({
			id: "corp",
			name: "企业登录",
			version: "1.0.0",
			flower: "1.1",
			main: "main.mjs",
			renderer: "ui.mjs",
		}),
	);
	const ready = join(root, "configured");
	await writeFile(
		join(corp, "main.mjs"),
		`import { existsSync } from "node:fs";
		export function activate(api) {
			if (!existsSync(${JSON.stringify(ready)})) throw new Error("缺少配置");
			api.login.provide({ signIn: async () => ({ user: { id: "u1", name: "张三" } }) });
		}`,
	);
	await writeFile(join(corp, "ui.mjs"), "export function activate() {}");
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	assert.equal((await gateOf(api, ({ state }) => state !== "loading")).state, "blocked");
	// 页面照实上报：主进程部分失败时页面部分也加载不了。
	await api.extensions.ready(0, [{ id: "corp", error: "主进程部分加载失败：缺少配置" }]);
	await writeFile(ready, "");
	await api.extensions.retry();
	assert.equal(desktop.reloads, 1);
	assert.equal((await api.gate.state()).state, "loading", "旧页面报的失败作废，等新页面");
	// 测试替身不重放页面加载：重试作废旧序号后，新页面的序号就是当前值 1。
	await api.extensions.ready(1, [{ id: "corp" }]);
	assert.deepEqual(await gateOf(api, ({ state }) => state === "open"), {
		state: "open",
		user: { id: "u1", name: "张三" },
	});
	await desktop.state((state) => state.ready);
});
