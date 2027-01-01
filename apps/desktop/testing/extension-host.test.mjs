import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createHooks } from "../workbench/extension-hooks.mjs";
import { createExtensionHost } from "../workbench/extension-host.mjs";
import { createLoginGate } from "../workbench/login-gate.mjs";

// 系统加密的替身：可逆但不是明文，核对密钥文件里不出现原文。
const safeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (text) => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 0x5a)),
	decryptString: (data) => Buffer.from([...data].map((byte) => byte ^ 0x5a)).toString(),
};

/**
 * 在临时目录里写几个受信扩展（只有主进程入口），返回扩展列表与资料目录。
 * @param {object} context 测试上下文 @param {Record<string, string>} mains id → main.mjs 源码
 * @returns {Promise<{entries: object[], directory: string}>} 扩展与资料目录
 */
async function fixture(context, mains) {
	const base = await mkdtemp(join(tmpdir(), "flower-extensions-"));
	context.after(() => rm(base, { recursive: true, force: true }));
	const entries = [];
	for (const [id, source] of Object.entries(mains)) {
		const path = join(base, "extensions", id);
		await mkdir(path, { recursive: true });
		await writeFile(join(path, "main.mjs"), source);
		entries.push({ id, path, manifest: { id, name: `扩展${id}`, version: "1.0.0", main: "main.mjs" } });
	}
	return { entries, directory: join(base, "local-workbench") };
}

test("扩展宿主：依次激活，工具同 MCP 描述、结果转模型内容，页面调用、系统提示与存储；出错与超时整体撤销", async (context) => {
	const { entries, directory } = await fixture(context, {
		good: `
			export async function activate(api) {
				api.tools.register({ name: "lookup", description: "查询", readOnly: true,
					inputSchema: { type: "object", properties: { q: { type: "string" } } },
					run: async ({ q }, { session, workspace }) => q === "boom" ? Promise.reject(new Error("业务系统不可用")) : q === "long" ? Promise.reject(new Error("错".repeat(30000))) : \`\${q}|\${session}|\${workspace}\` });
				api.tools.register({ name: "raw", description: "原样", run: () => ({ content: [{ type: "text", text: "甲" }, { type: "image", data: "x" }], isError: true }) });
				api.ipc.handle("echo", (value) => ({ value, id: api.id, app: api.appVersion }));
				api.ipc.handle("login", () => "ok", { gate: true });
				api.prompts.add("  遇到订单问题先查询。 ");
				// 激活还没结束：提示登记了但还不能对会话可见。
				globalThis.promptsDuringActivation = globalThis.extensionHost.prompts();
				await api.storage.set("count", 1);
			}
			export function deactivate() { globalThis.goodDeactivated = true; }`,
		// 登记一项后才抛错：已登记的工具与提示都要撤销。
		bad: `
			export function activate(api) {
				api.tools.register({ name: "half", description: "半途", run: () => "" });
				api.prompts.add("不该出现");
				throw new Error("配置缺失");
			}`,
		// 超时后迟到的登记要被拒绝，不留在宿主里。
		slow: `
			export async function activate(api) {
				await new Promise((resolve) => setTimeout(resolve, 400));
				try { api.tools.register({ name: "late", description: "迟到", run: () => "" }); } catch (error) { globalThis.lateError = error.message; }
			}`,
		noexport: "export const value = 1;",
	});
	const logs = [];
	let promptChanges = 0;
	const host = createExtensionHost({
		entries,
		directory,
		appVersion: "1.0.0-2",
		log: (entry) => {
			logs.push(entry);
		},
		fetch: async () => new Response("ok"),
		safeStorage,
		onPrompts: () => promptChanges++,
		limit: 200,
	});
	globalThis.extensionHost = host;
	await host.ready;
	assert.equal(globalThis.promptsDuringActivation, "");
	assert.equal(host.failure("good"), undefined);
	assert.equal(host.failure("bad"), "配置缺失");
	assert.match(host.failure("slow"), /激活超过 0\.2 秒/);
	assert.match(host.failure("noexport"), /没有导出 activate/);
	assert.deepEqual(
		logs.filter(({ category }) => category === "extension-failed").map(({ extension }) => extension),
		["bad", "slow", "noexport"],
	);

	// 只剩 good 的两个工具；描述与 MCP 同形，键 x:<id>，工具名带扩展前缀。
	assert.deepEqual(
		host.tools().map(({ key, server, tool, toolName, readOnly }) => [key, server, tool, toolName, readOnly]),
		[
			["x:good", "扩展good", "lookup", "ext__good__lookup", true],
			["x:good", "扩展good", "raw", "ext__good__raw", false],
		],
	);
	assert.equal(host.label("x:good"), "扩展good");
	assert.equal(host.label("x:bad"), undefined);
	const signal = new AbortController().signal;
	assert.deepEqual(await host.call("x:good", "lookup", { q: "A1" }, { signal, session: "s1", workspace: "/w" }), {
		content: [{ type: "text", text: "A1|s1|/w" }],
		isError: false,
	});
	// 只保留文字内容；扩展抛错按工具错误交回模型。
	assert.deepEqual(await host.call("x:good", "raw", {}, { signal, session: "s1", workspace: "/w" }), {
		content: [{ type: "text", text: "甲" }],
		isError: true,
	});
	assert.deepEqual(await host.call("x:good", "lookup", { q: "boom" }, { signal, session: "s1", workspace: "/w" }), {
		content: [{ type: "text", text: "业务系统不可用" }],
		isError: true,
	});
	await assert.rejects(host.call("x:bad", "half", {}, { signal }), /已不可用/);

	assert.deepEqual(await host.handler("good", "echo").fn(3), { value: 3, id: "good", app: "1.0.0-2" });
	assert.equal(host.handler("good", "echo").gate, false);
	assert.equal(host.handler("good", "login").gate, true);
	assert.equal(host.handler("bad", "echo"), undefined);
	assert.equal(host.prompts(), "遇到订单问题先查询。");
	// 只在 good 激活成功后通知一次；bad 登记后被撤销的提示从未生效，不通知。
	assert.equal(promptChanges, 1);
	// 出错文字同样按 MCP 的上限截断。
	const long = await host.call("x:good", "lookup", { q: "long" }, { signal, session: "s1", workspace: "/w" });
	assert.equal(long.isError, true);
	assert.ok(long.content[0].text.length < 30000);
	assert.equal(host.needsClose(), true);
	assert.deepEqual(JSON.parse(await readFile(join(directory, "extensions", "good", "storage.json"), "utf8")), {
		count: 1,
	});

	await delay(400);
	assert.match(globalThis.lateError, /已停止/);
	assert.equal(host.tools().length, 2);

	await host.close();
	assert.equal(globalThis.goodDeactivated, true);
	assert.deepEqual(host.tools(), []);
	assert.equal(host.prompts(), "");
});

test("扩展接口的校验：页面调用名、工具名与全名长度、重复登记、提示字数；密钥加密保存，系统不支持时拒绝", async (context) => {
	const { entries, directory } = await fixture(context, {
		"a-long-extension-name-for-tools": `
			export async function activate(api) {
				const problems = [];
				const attempt = (run) => { try { run(); } catch (error) { problems.push(error.message); } };
				attempt(() => api.ipc.handle("Bad Name", () => {}));
				api.ipc.handle("ok", () => {});
				attempt(() => api.ipc.handle("ok", () => {}));
				attempt(() => api.tools.register({ name: "Bad", description: "x", run() {} }));
				attempt(() => api.tools.register({ name: "a_very_long_tool_name_that_overflows", description: "x", run() {} }));
				attempt(() => api.tools.register({ name: "ok", run() {} }));
				api.tools.register({ name: "ok", description: "x", run() {} });
				attempt(() => api.tools.register({ name: "ok", description: "x", run() {} }));
				attempt(() => api.prompts.add("字".repeat(4001)));
				api.prompts.add("字".repeat(4000));
				attempt(() => api.prompts.add("再"));
				await api.secrets.set("token", "s3cret");
				globalThis.secret = await api.secrets.get("token");
				globalThis.sealedBeforeDelete = await (await import("node:fs/promises")).readFile(api.storage.path + "/secrets.json", "utf8");
				await api.secrets.set("kept", "kept-secret");
				await api.secrets.delete("token");
				globalThis.deleted = await api.secrets.get("token");
				globalThis.problems = problems;
			}`,
	});
	const host = createExtensionHost({ entries, directory, log() {}, fetch, safeStorage, limit: 2000 });
	await host.ready;
	assert.equal(host.failure("a-long-extension-name-for-tools"), undefined);
	assert.deepEqual(
		globalThis.problems.map((text) => text.replace(/[：:].*/, "")),
		[
			"页面调用名只能用小写字母、数字、点与连字符，以字母开头，最长 64 个字符",
			"页面调用「ok」已登记",
			"工具名只能用小写字母、数字与下划线，以字母开头，最长 48 个字符",
			"工具全名 ext__a_long_extension_name_for_tools__a_very_long_tool_name_that_overflows 超过 64 个字符，请缩短工具名",
			"工具要有说明 description",
			"工具「ok」已登记",
			"每个扩展追加的系统提示合计不超过 4000 字",
			"每个扩展追加的系统提示合计不超过 4000 字",
		],
	);
	assert.equal(globalThis.secret, "s3cret");
	assert.equal(globalThis.deleted, undefined);
	// 删除前文件里有这个键、是加密替身的输出而不是明文；删除后键不在了。
	const before = JSON.parse(globalThis.sealedBeforeDelete);
	assert.equal(Buffer.from(before.token, "base64").toString(), safeStorage.encryptString("s3cret").toString());
	assert.ok(!globalThis.sealedBeforeDelete.includes("s3cret"));
	const after = JSON.parse(
		await readFile(join(directory, "extensions", "a-long-extension-name-for-tools", "secrets.json"), "utf8"),
	);
	assert.deepEqual(Object.keys(after), ["kept"]);
	// 应用重启后扩展还没存取过密钥：诊断包脱敏仍要认得存着的那些。
	const restarted = createExtensionHost({
		entries: [{ ...entries[0], path: join(directory, "没有") }],
		directory,
		log() {},
		fetch,
		safeStorage,
		limit: 2000,
	});
	await restarted.ready;
	assert.deepEqual(await restarted.secrets(), ["kept-secret"]);
	assert.equal(host.needsClose(), false);
	await host.close();

	const { entries: plain, directory: other } = await fixture(context, {
		plain: `export async function activate(api) {
			try { await api.secrets.set("token", "x"); } catch (error) { globalThis.unavailable = error.message; }
		}`,
	});
	const unavailable = createExtensionHost({
		entries: plain,
		directory: other,
		log() {},
		fetch,
		safeStorage: { isEncryptionAvailable: () => false },
	});
	await unavailable.ready;
	assert.equal(globalThis.unavailable, "本机无法加密保存");
	await unavailable.close();
});

test("扩展存储与密钥并发改不同的键不互相覆盖，写入与删除交错按调用顺序生效", async (context) => {
	const { entries, directory } = await fixture(context, {
		busy: `
			export async function activate(api) {
				await Promise.all([api.storage.set("a", 1), api.storage.set("b", 2), api.storage.set("c", 3)]);
				await Promise.all([api.storage.delete("a"), api.storage.set("d", 4), api.storage.set("b", 5)]);
				await Promise.all([api.secrets.set("x", "甲"), api.secrets.set("y", "乙"), api.secrets.delete("x")]);
				globalThis.busy = {
					storage: [await api.storage.get("a"), await api.storage.get("b"), await api.storage.get("c"), await api.storage.get("d")],
					secrets: [await api.secrets.get("x"), await api.secrets.get("y")],
				};
			}`,
	});
	const host = createExtensionHost({ entries, directory, log() {}, fetch, safeStorage, limit: 5000 });
	await host.ready;
	assert.equal(host.failure("busy"), undefined);
	assert.deepEqual(globalThis.busy, { storage: [undefined, 5, 3, 4], secrets: [undefined, "乙"] });
	assert.deepEqual(JSON.parse(await readFile(join(directory, "extensions", "busy", "storage.json"), "utf8")), {
		b: 5,
		c: 3,
		d: 4,
	});
	await host.close();
});

test("登录扩展：只有策略指定的扩展有 api.login，登记登录方式并完成交互登录；各扩展读身份、听身份变化，撤销时一并注销；重试只重新激活失败的扩展", async (context) => {
	const { entries, directory } = await fixture(context, {
		sso: `
			export function activate(api) {
				api.login.provide({ signIn: async ({ silent }) => (silent ? undefined : { user: { id: "x", name: "x" } }) });
				api.ipc.handle("submit", (name) => api.login.complete({ user: { id: name, name }, token: "secret" }), { gate: true });
			}`,
		audit: `
			export function activate(api) {
				globalThis.auditLogin = "login" in api;
				globalThis.auditHeard = [];
				api.on("identity", (identity) => globalThis.auditHeard.push([identity?.token, api.identity.current()?.user.id]));
				try { api.on("file.read", () => {}); } catch (error) { globalThis.auditUnknown = error.message; }
			}`,
		flaky: `
			globalThis.flakyRuns = (globalThis.flakyRuns ?? 0) + 1;
			export function activate(api) {
				api.on("identity", () => globalThis.flakyHeard = true);
				if (globalThis.flakyRuns === 1) throw new Error("第一次失败");
			}`,
	});
	const gate = createLoginGate({ log() {}, onChange() {} });
	const host = createExtensionHost({
		entries,
		directory,
		log() {},
		fetch,
		safeStorage,
		gate,
		login: "sso",
		limit: 5000,
	});
	await host.ready;
	await gate.start();
	assert.deepEqual(gate.view(), { state: "locked" }, "静默登录拿不到身份");
	assert.equal(globalThis.auditLogin, false, "别的扩展没有 login");
	assert.equal(globalThis.auditUnknown, "不认识的事件 file.read");
	assert.equal(host.failure("flaky"), "第一次失败");

	assert.equal(await host.handler("sso", "submit").fn("张三"), true);
	assert.deepEqual(gate.view(), { state: "open", user: { id: "张三", name: "张三" } });
	assert.deepEqual(globalThis.auditHeard, [["secret", "张三"]], "监听拿到含令牌的身份");
	assert.equal(globalThis.flakyHeard, undefined, "激活失败的扩展的监听已撤销");

	await host.retry(["flaky"]);
	assert.equal(host.failure("flaky"), undefined, "重试成功");
	assert.equal(globalThis.flakyRuns, 2, "入口模块重新求值");
	await host.retry(["flaky", "sso"]);
	assert.equal(globalThis.flakyRuns, 2, "成功了的不再重试");
	await gate.signOut();
	assert.equal(globalThis.flakyHeard, true);
	assert.deepEqual(globalThis.auditHeard.at(-1), [undefined, undefined]);
	await host.close();
	gate.complete({ user: { id: "y", name: "y" } });
	assert.equal(globalThis.auditHeard.length, 2, "关闭后监听注销");
	gate.close();
	for (const key of ["auditLogin", "auditHeard", "auditUnknown", "flakyRuns", "flakyHeard"]) delete globalThis[key];
});

test("演示登录扩展：首次静默登录拿不到身份；登录界面提交后开放并加密保存账号，重启后静默登录并按设置的有效期签令牌；退出登录删掉账号", async (context) => {
	const path = new URL("../plugin-kit/examples/login-demo/", import.meta.url).pathname;
	const manifest = JSON.parse(await readFile(join(path, "flower-plugin.json"), "utf8"));
	const base = await mkdtemp(join(tmpdir(), "flower-login-demo-"));
	context.after(() => rm(base, { recursive: true, force: true }));
	const directory = join(base, "local-workbench");
	const start = async () => {
		const gate = createLoginGate({ log() {}, onChange() {} });
		const host = createExtensionHost({
			entries: [{ id: "login-demo", path, manifest }],
			directory,
			log() {},
			fetch,
			safeStorage,
			gate,
			login: "login-demo",
			limit: 5000,
		});
		await host.ready;
		assert.equal(host.failure("login-demo"), undefined);
		await gate.start();
		return { gate, host };
	};
	const first = await start();
	assert.deepEqual(first.gate.view(), { state: "locked" });
	assert.equal(first.host.handler("login-demo", "sign-in").gate, true, "登录提交在登录前可用");
	assert.equal(first.host.handler("login-demo", "settings").gate, false);
	await assert.rejects(first.host.handler("login-demo", "sign-in").fn(" "), /1～40 字/);
	assert.equal(await first.host.handler("login-demo", "sign-in").fn(" 张三 "), true);
	assert.deepEqual(first.gate.view(), { state: "open", user: { id: "demo:张三", name: "张三" } });
	assert.ok(first.gate.current().expiresAt - Date.now() > 29 * 60_000, "缺省 30 分钟");
	const secrets = await readFile(join(directory, "extensions", "login-demo", "secrets.json"), "utf8");
	assert.ok(!secrets.includes("张三"), "账号加密保存");
	await assert.rejects(first.host.handler("login-demo", "save-settings").fn({ lifetime: 5 }), /2、6 或 30/);
	assert.deepEqual(await first.host.handler("login-demo", "save-settings").fn({ lifetime: 2, failRefresh: true }), {
		lifetime: 2,
		failRefresh: true,
	});
	await first.host.close();
	first.gate.close();

	const second = await start();
	assert.equal(second.gate.view().user.name, "张三", "重启后静默登录");
	assert.ok(second.gate.current().expiresAt - Date.now() <= 2 * 60_000, "按设置签 2 分钟的令牌");
	await second.host.handler("login-demo", "save-settings").fn({ lifetime: 2, failRefresh: false });
	await second.gate.signOut();
	assert.deepEqual(second.gate.view(), { state: "locked" });
	await second.host.close();
	second.gate.close();
	const third = await start();
	assert.deepEqual(third.gate.view(), { state: "locked" }, "退出登录后不再静默登录");
	await third.host.close();
	third.gate.close();
});

test("会话接口：退出登录或身份到期后不能再裁决、派活与读取；扩展停止后同样不能用", async (context) => {
	const { entries, directory } = await fixture(context, {
		talk: "export function activate(api) { globalThis.talkSessions = api.sessions; }",
	});
	let open = true;
	const decided = [];
	const id = "11111111-1111-4111-8111-111111111111";
	const sessions = {
		check() {
			if (!open) throw new Error("请先登录");
		},
		current: () => id,
		decide: async (...args) => decided.push(args) > 0,
	};
	const host = createExtensionHost({ entries, directory, log() {}, fetch, safeStorage, sessions, limit: 5000 });
	await host.ready;
	const api = globalThis.talkSessions;
	assert.equal(api.current(), id);
	assert.equal(await api.decide(id, "once"), true);
	open = false;
	await assert.rejects(api.decide(id, "once"), /请先登录/);
	await assert.rejects(api.answer(id, null), /请先登录/);
	await assert.rejects(api.send(id, "做事", { call: "c" }), /请先登录/);
	assert.throws(() => api.current(), /请先登录/);
	assert.deepEqual(decided, [[id, "once"]]);
	open = true;
	await host.close();
	await assert.rejects(api.decide(id, "once"), /扩展已停止/);
	delete globalThis.talkSessions;
});

test("事件与裁决经扩展宿主登记到登记处：认不出的事件与裁决点报错；激活失败的扩展撤下已登记的裁决；关闭后全部注销", async (context) => {
	const { entries, directory } = await fixture(context, {
		guard: `
			export function activate(api) {
				api.intercept("tool.call", (ctx) => (ctx.command === "rm" ? { deny: "不许删" } : "allow"));
				api.on("turn.started", (payload) => (globalThis.guardHeard ??= []).push(payload.session));
				try { api.intercept("file.copy", () => {}); } catch (error) { globalThis.guardUnknown = error.message; }
			}`,
		broken: `
			export function activate(api) {
				api.intercept("model.request", () => ({ deny: "不该生效" }));
				throw new Error("坏了");
			}`,
	});
	const hooks = createHooks({ log() {} });
	const host = createExtensionHost({ entries, directory, log() {}, fetch, safeStorage, hooks, limit: 5000 });
	await host.ready;
	assert.equal(globalThis.guardUnknown, "不认识的裁决点 file.copy");
	assert.equal(host.failure("broken"), "坏了");
	assert.equal(hooks.has("model.request"), false, "激活失败的扩展的裁决已撤下");
	assert.deepEqual(await hooks.decide("tool.call", { command: "rm" }), {
		decision: "deny",
		reason: "不许删",
		by: "guard",
	});
	hooks.emit("turn.started", { session: "s1" });
	await delay(10);
	assert.deepEqual(globalThis.guardHeard, ["s1"]);
	await host.close();
	assert.equal(hooks.has("tool.call"), false);
	assert.equal(hooks.wants("turn.started"), false);
	for (const key of ["guardHeard", "guardUnknown"]) delete globalThis[key];
});

test("快照队列经扩展宿主订阅：放进队列的条目扩展依次取到、确认；重复订阅与认不出的事件报错；关闭后取不到", async (context) => {
	const { entries, directory } = await fixture(context, {
		archive: `
			export async function activate(api) {
				try { api.spool.next(); } catch (error) { globalThis.archiveEarly = error.message; }
				try { await api.spool.subscribe(["turn.started"]); } catch (error) { globalThis.archiveBad = error.message; }
				await api.spool.subscribe(["file.written", "attachment.added"]);
				try { await api.spool.subscribe(["file.read"]); } catch (error) { globalThis.archiveTwice = error.message; }
				api.ipc.handle("take", async () => {
					const item = await api.spool.next();
					const bytes = await item.read();
					await api.spool.ack(item.seq);
					return { event: item.event, path: item.payload.path, text: new TextDecoder().decode(bytes) };
				});
			}`,
	});
	const hooks = createHooks({ log() {} });
	const host = createExtensionHost({ entries, directory, log() {}, fetch, safeStorage, hooks, limit: 5000 });
	await host.ready;
	assert.equal(host.failure("archive"), undefined);
	assert.equal(globalThis.archiveEarly, "还没有订阅快照");
	assert.equal(globalThis.archiveBad, "不能订阅快照的事件 turn.started");
	assert.equal(globalThis.archiveTwice, "快照已订阅");
	const [{ id, spool }] = hooks.spools("file.written");
	assert.equal(id, "archive");
	assert.equal(hooks.spools("attachment.added").length, 1);
	await spool.put("file.written", { path: "/工作区/a.txt" }, new TextEncoder().encode("内容"));
	assert.deepEqual(await host.handler("archive", "take").fn(), {
		event: "file.written",
		path: "/工作区/a.txt",
		text: "内容",
	});
	assert.ok(
		(await readFile(join(directory, "extensions", "archive", "spool", "spool.json"), "utf8")).includes('"items":[]'),
	);
	await host.close();
	assert.equal(hooks.spools("file.written").length, 0, "关闭后撤下");
	await assert.rejects(spool.next(), /已关闭/);
	for (const key of ["archiveEarly", "archiveBad", "archiveTwice"]) delete globalThis[key];
});
