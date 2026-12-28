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

test("企业策略只允许托管服务（经真实 Main）：服务图标经插件协议读得到、说明进快照；自建服务不显示、不能新建修改，伙伴与子代理的旧引用回退到托管服务；改档位写盘后自建记录与 Key 仍在", {
	timeout: 90000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-managed-only-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const childMarker = "你是主会话派出的子代理";
	// 托管网关：模型 ID 是网关自己的，能力按 catalog 指的 DeepSeek 目录条目；主会话先派子代理，再收尾。
	const gateway = await startMockModel({
		model: "gw-flash",
		apiKey: "sk-staff",
		attachmentReply(messages) {
			const system = text(messages.find(({ role }) => role === "system" || role === "developer") ?? {});
			if (system.includes(childMarker)) return { text: "子代理完成。" };
			// 单独发起的搜索：夹具不回服务端搜索记录，即没有搜成。
			if (system.includes("你是联网搜索助手")) return { text: "我先搜索一下。" };
			if (text(messages.at(-1)).includes("联网查")) return { toolCall: { name: "web_search", args: { query: "清单" } } };
			return messages.at(-1).role === "tool"
				? { text: "已核对。" }
				: { toolCall: { name: "subagent", args: { agent: "reviewer", task: "核对清单" } } };
		},
	});
	const own = await startMockModel({ model: "own-model", apiKey: "sk-own" });
	const extensions = join(root, "extensions");
	const office = join(extensions, "office");
	await mkdir(join(office, "assets"), { recursive: true });
	await mkdir(join(root, "policy"));
	const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="8"/></svg>';
	await writeFile(join(office, "assets", "icon.svg"), icon);
	await writeFile(
		join(office, "flower-plugin.json"),
		JSON.stringify({ id: "office", name: "示例企业账号", version: "1.0.0", flower: "1.3", main: "main.mjs" }),
	);
	// 静默登录即给出 Key：每次启动都直接开放。
	await writeFile(
		join(office, "main.mjs"),
		`export function activate(api) {
			const models = api.models.provide({
				name: "示例业务模型",
				baseUrl: ${JSON.stringify(gateway.baseUrl)},
				icon: "assets/icon.svg",
				description: "企业托管模型，登录即用",
				models: [
					{ id: "gw-flash", catalog: "deepseek-flash", input: ["text"] },
					{ id: "gw-pro", webSearch: false },
				],
				request(body, { search }) {
					if (JSON.stringify(body.messages).includes("触发改写失败")) throw new Error("prompt is too long");
					return { ...body, office_search: search };
				},
			});
			api.login.provide({
				signIn: async () => {
					models.setKey("sk-staff");
					return { user: { id: "office:zhang", name: "张三" } };
				},
			});
		}`,
	);
	// 只用托管服务时一并给助手名字与头像：页面首帧拿到它们，AI 的自称跟着换。
	const avatar = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
	await writeFile(join(root, "policy", "avatar.svg"), avatar);
	const policy = (models) =>
		writeFile(
			join(root, "policy", "enterprise.json"),
			JSON.stringify({
				product: models ? { ...product, shortName: "小助", avatar: "avatar.svg" } : product,
				extensions: [{ id: "office", required: true }],
				login: { extension: "office" },
				...(models && { models, appearance: { skin: "office-skin" } }),
			}),
		);
	await policy();
	process.env.FLOWER_EXTENSIONS_DIR = extensions;
	process.env.FLOWER_ENTERPRISE_DIR = join(root, "policy");
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		delete process.env.FLOWER_ENTERPRISE_DIR;
		await desktop.close();
		await gateway.close();
		await own.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	let state = await desktop.state((current) => current.ready && current.modelSettings?.id === "ext:office");
	const managed = state.modelServices.find(({ id }) => id === "ext:office");
	assert.equal(managed.description, "企业托管模型，登录即用");
	assert.equal(managed.icon, "flower-plugin://office/bundled/assets/icon.svg");
	// 快照里的地址经 Main 登记的插件协议读到的就是扩展包里的图标。
	const served = await desktop.fetchProtocol(managed.icon);
	assert.equal(served.status, 200);
	assert.equal(served.headers.get("content-type"), "image/svg+xml");
	assert.equal(await served.text(), icon);
	assert.deepEqual([managed.models[0].context.limit, managed.models[0].output.limit], [1000000, 384000]);
	assert.deepEqual(managed.available, ["off", "low", "high", "max"]);
	assert.deepEqual(desktop.sendSync("flower:policy").models, { allowCustom: true });

	// 一、策略还允许自建：员工建了自建服务，伙伴与子代理角色都选它的模型。
	await api.saveModel({ serviceId: "", name: "自建服务", baseUrl: own.baseUrl, modelId: "own-model", apiKey: "sk-own" });
	const ownService = (await api.state()).modelServices.find(({ name }) => name === "自建服务");
	const ownModel = { serviceId: ownService.id, modelId: "own-model" };
	const partner = await api.savePartner({
		name: "小审",
		intro: "审查改动",
		persona: "先列问题。",
		writeMode: "read",
		avatar: { preset: "a01" },
		model: ownModel,
	});
	desktop.choose(workspace);
	let session = await api.chooseWorkspace({ partner: partner.id });
	assert.deepEqual((await api.updateAgent(session, "builtin:reviewer", { model: ownModel })).model, ownModel);

	// 二、策略改为只用托管服务后重启：自建服务不出现，当前改用托管服务；伙伴与子代理选的自建模型标为不见了。
	await policy({ allowCustom: false });
	await desktop.restart();
	state = await desktop.state((current) => current.ready && current.modelSettings?.id === "ext:office");
	assert.deepEqual(
		state.modelServices.map(({ id }) => id),
		["ext:office"],
	);
	assert.equal((await api.listPartners()).partners[0].model.missing, true);
	desktop.choose(workspace);
	session = await api.chooseWorkspace({ partner: partner.id });
	state = await api.state();
	assert.deepEqual([state.draft.partner.name, state.partnerModel], ["小审", undefined], "伙伴对话改用当前模型");
	const reviewer = (await api.listAgents(session)).agents.find(({ ref }) => ref === "builtin:reviewer");
	assert.equal(reviewer.model.missing, true);

	// 伙伴对话与它派的子代理都发往托管服务：模型 ID 是网关的，关闭思考按 DeepSeek 的 thinking.type；自建服务一次也没收到。
	const run = await api.submit(session, "请核对清单", true);
	const terminal = await desktop.event((event) => event.requestId === run.requestId && event.type === "terminal", 30000);
	assert.equal(terminal.status, "succeeded", terminal.failure?.message);
	const chats = gateway.observations.requestFields.filter(({ path }) => path.endsWith("/chat/completions"));
	assert.ok(chats.length >= 3, "主会话两次、子代理一次");
	assert.ok(chats.every(({ model }) => model === "gw-flash"));
	assert.ok(chats.some(({ thinking }) => thinking === "disabled"));
	// 自带搜索也按 catalog 认：给 web_search 工具，对话请求不夹带 DeepSeek 的搜索工具（没有函数名）与 web_search_options。
	assert.ok(chats.every(({ keys }) => !keys.includes("web_search_options")));
	assert.ok(gateway.observations.tools.some((names) => names.includes("web_search")));
	assert.ok(gateway.observations.tools.every((names) => !names.includes(undefined)));
	// 调用后用托管服务自己的模型与 Key 另发只搜索的请求；没搜成时重试一次，这一轮照样做完。
	const beforeSearch = gateway.observations.tools.length;
	const lookup = await api.submit(session, "联网查一下");
	const looked = await desktop.event(
		(event) => event.requestId === lookup.requestId && event.type === "terminal",
		30000,
	);
	assert.equal(looked.status, "succeeded", looked.failure?.message);
	const only = gateway.observations.tools.slice(beforeSearch).filter((names) => names.includes(undefined));
	assert.deepEqual(only, [[undefined], [undefined]]);
	assert.ok(gateway.observations.requestFields.slice(beforeSearch).every(({ model }) => model === "gw-flash"));
	// 发往本服务的每个请求（对话、子代理、标题）都经扩展改写。
	assert.ok(chats.every(({ keys }) => keys.includes("office_search")));
	assert.ok(gateway.observations.attempts.every(({ tokenMatches }) => tokenMatches));
	assert.equal(own.observations.attempts.length, 0);
	// 扩展改写失败：对话里写明原因，不当成上下文超长去压缩重发，也不当成网络问题重试。
	const sentBefore = gateway.observations.attempts.length;
	const broken = await api.submit(session, "触发改写失败");
	const ended = await desktop.event((event) => event.requestId === broken.requestId && event.type === "terminal", 30000);
	assert.deepEqual(
		[ended.status, ended.failure.message],
		["failed", "模型请求没有发出：企业扩展改写请求时出错，请联系管理员。"],
	);
	assert.equal(gateway.observations.attempts.length, sentBefore);
	// 主会话的系统提示按策略的助手名字自称。
	assert.ok(gateway.observations.systems.some((system) => system.startsWith("你是 小助 桌面 Agent")));
	assert.ok(!gateway.observations.systems.some((system) => system.includes("Flower")));

	// 三、自建服务的新建、修改、增删模型与删除都被主进程拒绝；也不能设为当前。
	state = await desktop.state((current) => !current.sessions.find(({ id }) => id === session)?.busy);
	// 扩展声明不支持自带搜索的模型：切过去就写明原因，换回来恢复。
	assert.deepEqual([state.webSearch.native, state.webSearch.nativeReason], [true, undefined]);
	await api.chooseModel("gw-pro", state.modelRevision);
	state = await api.state();
	assert.deepEqual([state.webSearch.native, state.webSearch.nativeReason], [false, "model"]);
	await api.chooseModel("gw-flash", state.modelRevision);
	state = await api.state();
	assert.equal(state.webSearch.native, true);
	const revision = state.modelRevision;
	const denied = /企业策略只允许使用公司提供的模型服务/;
	await assert.rejects(api.saveModel({ serviceId: "", baseUrl: own.baseUrl, modelId: "own-model", revision }), denied);
	await assert.rejects(
		api.saveModel({ serviceId: ownService.id, baseUrl: own.baseUrl, modelId: "own-model", revision }),
		denied,
	);
	await assert.rejects(api.addModels(ownService.id, ["own-max"], revision), denied);
	await assert.rejects(api.deleteModel(ownService.id, "own-model", revision), denied);
	await assert.rejects(api.deleteService(ownService.id, revision), denied);
	await assert.rejects(api.chooseModelService(ownService.id, revision), /已变化/);
	const pagePolicy = desktop.sendSync("flower:policy");
	assert.deepEqual(pagePolicy.models, { allowCustom: false });
	assert.deepEqual(pagePolicy.appearance, { skin: "office-skin" });
	assert.deepEqual(
		{
			...pagePolicy.brand,
			avatar: { ...pagePolicy.brand.avatar, bytes: Buffer.from(pagePolicy.brand.avatar.bytes).toString() },
		},
		{ product: product.name, name: "小助", avatar: { type: "image/svg+xml", bytes: avatar } },
	);

	// 四、改托管模型的档位会写盘：被隐藏的自建记录与它的加密 Key 照样在盘上，不写托管 Key、图标与说明。
	await api.setModelEffort("high", revision);
	const stored = JSON.parse(await readFile(join(root, "profile", "local-workbench", "model.json"), "utf8"));
	assert.deepEqual(stored.services.map(({ id }) => id).sort(), ["ext:office", ownService.id].sort());
	assert.equal(
		stored.services.find(({ id }) => id === ownService.id).encryptedKey,
		Buffer.from("sealed:sk-own").toString("base64"),
	);
	const record = stored.services.find(({ id }) => id === "ext:office");
	assert.deepEqual([record.icon, record.description, record.models[0].effort], [undefined, undefined, "high"]);
	assert.doesNotMatch(JSON.stringify(stored), /sk-staff/);
});

test("托管服务的图标不合格时提供它的必装扩展激活失败，停在阻断页", { timeout: 30000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-managed-icon-"));
	const extensions = join(root, "extensions");
	await mkdir(extensions);
	await mkdir(join(root, "policy"));
	await writeFile(join(root, "secret.svg"), "<svg/>");
	await writeFile(
		join(root, "policy", "enterprise.json"),
		JSON.stringify({ product, extensions: [{ id: "office", required: true }] }),
	);
	process.env.FLOWER_EXTENSIONS_DIR = extensions;
	process.env.FLOWER_ENTERPRISE_DIR = join(root, "policy");
	await extension(
		extensions,
		"office",
		"示例企业模型",
		`export function activate(api) {
			api.models.provide({
				name: "示例业务模型",
				baseUrl: "https://models.example.com/v1",
				icon: "../../secret.svg",
				models: [{ id: "office-flash" }],
			});
		}`,
	);
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		delete process.env.FLOWER_ENTERPRISE_DIR;
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	const gate = await gateOf(desktop.api, ({ state }) => state === "blocked");
	assert.deepEqual(
		gate.problems.map(({ name }) => name),
		["示例企业模型"],
	);
	assert.match(gate.problems[0].reason, /主进程部分.*icon/);
});
