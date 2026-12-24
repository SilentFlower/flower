import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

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

/** 写一个随包受信扩展（只有主进程部分）。@param {string} root 扩展目录 @param {string} id 扩展 id @param {string} name 名称 @param {string} main 主进程代码 */
async function extension(root, id, name, main) {
	await mkdir(join(root, id));
	await writeFile(
		join(root, id, "flower-plugin.json"),
		JSON.stringify({ id, name, version: "1.0.0", flower: "1.1", main: "main.mjs" }),
	);
	await writeFile(join(root, id, "main.mjs"), main);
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

test("托管模型服务经真实 Main：登录后不填 Key 就能用、员工不能改动、Key 不写盘，已有的自建服务不丢；换人登录取消上一位的运行并暂停排队，事件仍记在发起的员工名下", {
	timeout: 90000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-managed-models-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const slow = Promise.withResolvers();
	const fixture = await startMockModel({
		apiKey: "sk-zhang",
		alternatives: ["local-pro"],
		async attachmentReply(messages) {
			const prompt = text(messages.findLast(({ role }) => role === "user"));
			if (prompt === "慢：张三的问题") await slow.promise;
			return { text: `回答：${prompt}` };
		},
	});
	const extensions = join(root, "extensions");
	await mkdir(extensions);
	await mkdir(join(root, "policy"));
	await writeFile(
		join(root, "policy", "enterprise.json"),
		JSON.stringify({
			product,
			extensions: [{ id: "office", required: true }, { id: "probe" }],
			login: { extension: "office" },
		}),
	);
	process.env.FLOWER_EXTENSIONS_DIR = extensions;
	process.env.FLOWER_ENTERPRISE_DIR = join(root, "policy");
	// 登录扩展兼提供托管模型服务：登录时给出员工本人的 Key，退出与到期时清空。
	await extension(
		extensions,
		"office",
		"示例企业账号",
		`export function activate(api) {
			const models = api.models.provide({
				name: "示例业务模型",
				baseUrl: ${JSON.stringify(fixture.baseUrl)},
				models: [{ id: "local-test", contextWindow: 8192, maxTokens: 1024, input: ["text"] }, { id: "local-pro" }],
			});
			api.on("identity", (identity) => { if (!identity) models.setKey(); });
			api.login.provide({ signIn: async () => undefined, signOut: async () => models.setKey() });
			api.ipc.handle("sign-in", (name) => {
				models.setKey("sk-" + name);
				return api.login.complete({ user: { id: "office:" + name, name } });
			}, { gate: true });
		}`,
	);
	await extension(
		extensions,
		"probe",
		"事件探针",
		`const heard = [];
		export function activate(api) {
			for (const event of ["turn.started", "turn.finished"]) api.on(event, (payload) => heard.push({ event, ...payload }));
			api.ipc.handle("heard", () => heard);
			// 不管登录的扩展也提供一个托管服务，但一直没给 Key：不能被设为当前，也不会被自动选中。
			api.models.provide({ name: "没给 Key 的服务", baseUrl: ${JSON.stringify(fixture.baseUrl)}, models: [{ id: "local-test" }] });
		}`,
	);
	// 员工在装企业版之前自己配过的服务：首次登录后不能丢。
	const settingsPath = join(root, "profile", "local-workbench", "model.json");
	await mkdir(join(root, "profile", "local-workbench"), { recursive: true });
	await writeFile(
		settingsPath,
		JSON.stringify({
			version: 2,
			activeId: "own",
			services: [
				{
					id: "own",
					name: "自建服务",
					baseUrl: "https://own.example.com/v1",
					modelId: "own-model",
					models: [{ id: "own-model", mode: "auto", effort: "default" }],
				},
			],
		}),
	);
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		delete process.env.FLOWER_ENTERPRISE_DIR;
		slow.resolve();
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;

	await gateOf(api, ({ state }) => state === "locked");
	assert.equal(await api.extensions.invoke("office", "sign-in", ["zhang"]), true);
	let state = await desktop.state((current) => current.ready);
	const managed = state.modelServices.find(({ id }) => id === "ext:office");
	assert.equal(managed.managed, "示例企业账号", "设置页标明由哪个扩展提供");
	assert.equal(managed.hasKey, true);
	assert.deepEqual(
		managed.models.map(({ id }) => id),
		["local-test", "local-pro"],
	);
	assert.ok(
		state.modelServices.some(({ id }) => id === "own"),
		"已有的自建服务不丢",
	);
	assert.equal(state.modelSettings.id, "own", "自建服务可用时当前服务不变");
	assert.equal(state.modelServices.find(({ id }) => id === "ext:probe").hasKey, false);
	await assert.rejects(api.chooseModelService("ext:probe", state.modelRevision), /要登录后才能使用/);

	// 员工只能选用：编辑、删除、加减模型、选列表外的模型都被主进程拒绝；模型发现只给扩展列出的。
	const revision = state.modelRevision;
	await assert.rejects(api.deleteService("ext:office", revision), /由扩展提供/);
	await assert.rejects(api.deleteModel("ext:office", "local-pro", revision), /由扩展提供/);
	await assert.rejects(api.addModels("ext:office", ["local-max"], revision), /由扩展提供/);
	await assert.rejects(
		api.saveModel({ serviceId: "ext:office", baseUrl: fixture.baseUrl, modelId: "local-test", revision }),
		/由扩展提供/,
	);
	assert.deepEqual(await api.listModels("ext:office", revision), ["local-test", "local-pro"]);
	await api.chooseModelService("ext:office", revision);
	await assert.rejects(api.chooseModel("local-max", (await api.state()).modelRevision), /只能选它提供的模型/);
	const stored = await readFile(settingsPath, "utf8");
	assert.match(stored, /"managed":"office"/);
	assert.doesNotMatch(stored, /sk-zhang/, "Key 不写盘");

	// 真实对话：请求带扩展给的 Key。
	desktop.choose(workspace);
	const id = await api.chooseWorkspace();
	const first = await api.submit(id, "第一问");
	await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal");
	assert.ok(fixture.observations.model.length > 0);
	assert.ok(fixture.observations.model.every(({ tokenMatches }) => tokenMatches));

	// 张三发起一轮还没做完、又排了一条，然后退出：进行中的照常收尾，排队不派发；Key 清空、服务不可用。
	const answered = fixture.observations.attempts.length;
	const slowRun = await api.submit(id, "慢：张三的问题");
	const queued = await api.submit(id, "张三排队的问题");
	assert.ok(slowRun.requestId && queued.queued);
	for (const deadline = Date.now() + 15000; fixture.observations.attempts.length <= answered; await delay(20))
		if (Date.now() > deadline) throw new Error("模型没收到这一轮的请求");
	await api.gate.signOut();
	await gateOf(api, ({ state: current }) => current === "locked");
	state = await api.state();
	assert.equal(state.modelServices.find(({ id: service }) => service === "ext:office").hasKey, false);

	// 换李四登录：张三那一轮被取消，排着的消息清掉（不会用李四的 Key 发出），事件仍记在张三名下。
	assert.equal(await api.extensions.invoke("office", "sign-in", ["li"]), true);
	const ended = await desktop.event((event) => event.requestId === slowRun.requestId && event.type === "terminal");
	assert.equal(ended.status, "cancelled");
	state = await desktop.state((current) => !current.queue.items.length);
	assert.equal(state.queue.paused, false);
	assert.ok(
		fixture.observations.attempts.every(({ tokenMatches }) => tokenMatches),
		"没有用李四的 Key 发出张三的消息",
	);
	await delay(100);
	const heard = await api.extensions.invoke("probe", "heard", []);
	const ofSlow = heard.filter(({ requestId }) => requestId === slowRun.requestId);
	assert.deepEqual(
		ofSlow.map(({ event, user }) => [event, user?.id]),
		[
			["turn.started", "office:zhang"],
			["turn.finished", "office:zhang"],
		],
	);
});
