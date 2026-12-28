import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const textOf = ({ content } = {}) =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";

const element = (index, role, name, extra = {}) => ({
	token: `s:${index}`,
	role,
	name,
	value: "",
	id: "",
	index,
	depth: 1,
	enabled: true,
	selected: false,
	password: false,
	...extra,
});

/** 启动桌面：假驱动、会照用户消息里的 JSON 调 computer 工具的模型，与记录事件和裁决请求的随包扩展。 */
async function open(t, { policy, mac } = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-computer-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const extension = join(root, "extensions", "watcher");
	await mkdir(extension, { recursive: true });
	await writeFile(
		join(extension, "flower-plugin.json"),
		JSON.stringify({ id: "watcher", name: "记录", version: "1.0.0", flower: "1.1", main: "main.mjs" }),
	);
	await writeFile(
		join(extension, "main.mjs"),
		`export function activate(api) {
			const seen = [];
			api.intercept("tool.call", async (request) => {
				seen.push(["tool.call", request]);
				return "allow";
			});
			for (const name of ["tool.called", "tool.finished", "approval.decided"]) api.on(name, (event) => seen.push([name, event]));
			api.ipc.handle("seen", () => seen);
		}`,
	);
	process.env.FLOWER_EXTENSIONS_DIR = join(root, "extensions");
	if (policy) {
		await mkdir(join(root, "enterprise"));
		await writeFile(join(root, "enterprise", "enterprise.json"), JSON.stringify(policy));
		process.env.FLOWER_ENTERPRISE_DIR = join(root, "enterprise");
	}
	const acts = [];
	const fixture = await startMockModel({
		titleReply: () => ({ text: "电脑" }),
		attachmentReply(messages) {
			// 模拟模型一次只回一个工具调用：按这一轮已有的结果数决定下一步，做完把最后一个结果说出来。
			const start = messages.findLastIndex(({ role }) => role === "user");
			const json = /\{.*\}/s.exec(textOf(messages[start]))?.[0];
			if (!json) return { text: "好的。" };
			const results = messages.slice(start + 1).filter(({ role }) => role === "tool");
			const step = JSON.parse(json).steps[results.length];
			// 控件编号在会话里不重用，步骤里写控件名，从最近一次读取里取它的编号。
			if (step?.ref && !/^e\d+$/.test(step.ref))
				step.ref = new RegExp(`\\[(e\\d+)\\] \\S+ "${step.ref}"`).exec(textOf(results.at(-1)))?.[1];
			return step ? { toolCall: { name: "computer", args: step } } : { text: `结果：${textOf(results.at(-1))}` };
		},
	});
	const desktop = await launchDesktop(root, {
		mac,
		async computer(method, args) {
			if (method === "windows")
				return [
					{ pid: 20, id: 200, app: "DingTalk.exe", title: "客户张三的群", order: 2, visible: true, width: 900, height: 700 },
				];
			if (method === "read")
				return {
					title: "客户张三的群",
					elements: [
						element(1, "ListItem", "张三", { selected: true }),
						element(2, "Edit", "消息", { value: "报价12.50" }),
						element(3, "Button", "发送"),
						element(4, "Button", "表情"),
						element(5, "Button", "截图"),
					],
					texts: [],
					truncated: false,
					degraded: "",
				};
			acts.push([args.tool, args.args.element_token]);
			return {};
		},
	});
	t.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		delete process.env.FLOWER_ENTERPRISE_DIR;
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "回环夹具", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	/** 依次调用几步，按顺序回答出现的审批卡。 */
	async function run(steps, choices = [], options) {
		const input = typeof steps === "string" ? steps : JSON.stringify({ steps });
		const { requestId } = await api.submit(session, input, false, undefined, options);
		const cards = [];
		let done;
		const terminal = desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
			.then((event) => {
				done = event;
			});
		while (!done) {
			const { approval } = await api.state();
			if (approval?.requestId === requestId && !cards.some(({ id }) => id === approval.id)) {
				cards.push(approval);
				const choice = choices.shift() ?? "deny";
				if (typeof choice === "function") await choice(approval);
				else await api.decideApproval(approval.id, choice);
			}
			await Promise.race([terminal, delay(30)]);
		}
		return { cards, status: done.status, text: (await api.history(session)).at(-1)?.text ?? "" };
	}
	const tools = () => fixture.observations.tools.at(-1);
	return { root, api, desktop, session, run, tools, acts, seen: () => api.extensions.invoke("watcher", "seen", []) };
}

test("操作电脑：默认关闭；打开后读取与普通点击不问，发送每次都问，完全访问也一样；拒绝规则管用；审计与企业裁决不带标题、控件名和文字", {
	timeout: 90000,
}, async (t) => {
	const { root, api, session, run, tools, acts, seen } = await open(t);
	assert.deepEqual((await api.state()).computerUse, { enabled: false, available: true, missing: [] });
	await run("你好");
	assert.ok(!tools().includes("computer"), "没打开时不给工具");
	await assert.rejects(api.setComputerUse("yes"), /无效的操作电脑设置/);
	await api.setComputerUse(true);
	const saved = (await readdir(root, { recursive: true })).find((path) => basename(path) === "workbench.json");
	assert.deepEqual(JSON.parse(await readFile(join(root, saved), "utf8")).computerUse, { enabled: true });
	await api.setWriteMode(session, "full");
	await run("你好");
	assert.ok(tools().includes("computer"));

	// 读取、普通点击不问；点「发送」才问，卡片写明内容，不能记住。
	const sent = await run(
		[
			{ action: "windows" },
			{ action: "read", window: "w1" },
			{ action: "click", window: "w1", ref: "表情" },
			{ action: "click", window: "w1", ref: "发送" },
		],
		[
			async (card) => {
				assert.equal(card.risk, "发给别人或提交");
				assert.equal(card.forced, card.risk);
				assert.equal(card.remember, undefined);
				assert.deepEqual(card.card, { title: "客户张三的群", control: "发送", text: "消息：报价12.50" });
				await assert.rejects(api.decideApproval(card.id, "always"), /每次都要确认/);
				await api.decideApproval(card.id, "once");
			},
		],
	);
	assert.equal(sent.status, "succeeded");
	assert.equal(sent.cards.length, 1);
	assert.equal(sent.cards[0].category, "computer");
	assert.equal(sent.cards[0].app, "dingtalk.exe");
	assert.deepEqual(acts, [
		["click", "s:4"],
		["click", "s:3"],
	]);

	// 上一次同意不管下一次；拒绝就不做，自动编辑下也一样。
	await api.setWriteMode(session, "auto");
	const later = await run(
		[{ action: "windows" }, { action: "read", window: "w1" }, { action: "click", window: "w1", ref: "发送" }],
		["deny"],
	);
	assert.equal(later.cards.length, 1);
	assert.equal(later.cards[0].risk, "发给别人或提交");
	assert.match(later.text, /用户没有同意这一步（发给别人或提交）/);
	assert.equal(acts.length, 2);

	// 输入的原文与误填进编号里的标题、按钮名也不进事件。
	await run([
		{ action: "windows" },
		{ action: "read", window: "w1" },
		{ action: "type", window: "w1", ref: "消息", text: "给客户张三的报价12.80" },
		{ action: "read", window: "客户张三的群" },
		{ action: "click", window: "w1", ref: "消息：发送" },
	]);
	assert.deepEqual(acts.pop(), ["set_value", "s:2"]);
	const events = await seen();
	for (const name of ["tool.call", "tool.called", "approval.decided"])
		assert.ok(
			events.some(([kind]) => kind === name),
			name,
		);
	assert.doesNotMatch(JSON.stringify(events), /张三|报价12|消息：|"发送"/);
	assert.ok(
		events.some(([kind, request]) => kind === "tool.call" && request.app === "dingtalk.exe" && request.sensitive),
	);

	// 拒绝规则：列表里没有标题，也不能读。
	const { workspaceId } = (await api.state()).workspaces.find(({ direct }) => !direct);
	await api.addPermissionRule(workspaceId, {
		category: "computer",
		match: { app: "DingTalk.exe" },
		decision: "deny",
	});
	const listed = await run([{ action: "windows" }]);
	assert.match(listed.text, /dingtalk\.exe/);
	assert.doesNotMatch(listed.text, /张三/);
	const denied = await run([{ action: "windows" }, { action: "read", window: "w1" }]);
	assert.deepEqual(denied.cards, []);
	assert.match(denied.text, /没有允许操作「dingtalk\.exe」/);
	const [{ rules }] = await api.listPermissionRules();
	await api.deletePermissionRule(workspaceId, rules[0].id);

	// 计划消息与只读会话没有这个工具；运行中切到只读，下一步就不能再用。
	await run("你好", [], { plan: true });
	assert.ok(!tools().includes("computer"), "计划消息不给");
	await api.setPlanMode(session, false);
	const switched = await run(
		[{ action: "windows" }, { action: "read", window: "w1" }, { action: "click", window: "w1", ref: "发送" }],
		[async () => api.setWriteMode(session, "read")],
	);
	assert.match(switched.text, /只读|已停止/);
	assert.equal(acts.length, 2);
	await run("你好");
	assert.ok(!tools().includes("computer"), "只读会话不给");
});

test("停止任务：等待确认时停下，不再有任何动作", { timeout: 60000 }, async (t) => {
	const { api, session, run, acts } = await open(t);
	await api.setComputerUse(true);
	const stopped = await run(
		[{ action: "windows" }, { action: "read", window: "w1" }, { action: "click", window: "w1", ref: "发送" }],
		[async (card) => void (await api.cancel(session, card.requestId, card.runId))],
	);
	assert.equal(stopped.status, "cancelled");
	await delay(300);
	assert.deepEqual(acts, []);
});

test("企业策略关掉时：设置里不可用、打不开、不给工具", { timeout: 60000 }, async (t) => {
	const { api, run, tools } = await open(t, {
		policy: {
			product: { name: "测试工作台", appId: "example.office", userDataName: "ExampleOffice" },
			extensions: [{ id: "watcher", required: false }],
			builtins: { disabled: ["computer"] },
		},
	});
	assert.deepEqual((await api.state()).computerUse, { enabled: false, available: false, missing: [] });
	await assert.rejects(api.setComputerUse(true), /不支持操作电脑/);
	await run("你好");
	assert.ok(!tools().includes("computer"));
});

test("企业策略设成默认开启：没选过的一上来就能用；员工关掉后以员工为准", { timeout: 60000 }, async (t) => {
	const { api, run, tools } = await open(t, {
		policy: {
			product: { name: "测试工作台", appId: "example.office", userDataName: "ExampleOffice" },
			extensions: [{ id: "watcher", required: false }],
			builtins: { enabled: ["computer"] },
		},
	});
	assert.deepEqual((await api.state()).computerUse, { enabled: true, available: true, missing: [] });
	await run("你好");
	assert.ok(tools().includes("computer"));
	await api.setComputerUse(false);
	assert.equal((await api.state()).computerUse.enabled, false);
	await run("你好");
	assert.ok(!tools().includes("computer"));
});

test("Mac：缺系统授权时说清缺哪项、不碰别的软件；一次只要一项；授权后照常可用", { timeout: 60000 }, async (t) => {
	const mac = { access: false, screen: "denied", asked: [] };
	const { api, desktop, run, tools } = await open(t, { mac });
	assert.deepEqual((await api.state()).computerUse, { enabled: false, available: true, missing: [] });
	await api.setComputerUse(true);
	assert.deepEqual((await api.state()).computerUse.missing, ["辅助功能", "屏幕录制"]);
	const refused = await run([{ action: "windows" }]);
	assert.ok(tools().includes("computer"));
	assert.match(refused.text, /还没有允许 .* 使用「辅助功能」「屏幕录制」.*去授权/);
	assert.doesNotMatch(refused.text, /dingtalk/);

	await api.grantComputerUse();
	assert.deepEqual(mac.asked, ["access"]);
	assert.match(desktop.openedPaths.at(-1), /Privacy_Accessibility$/);
	mac.access = true;
	await api.grantComputerUse();
	assert.deepEqual(mac.asked, ["access", "screen"]);
	assert.match(desktop.openedPaths.at(-1), /Privacy_ScreenCapture$/);
	mac.screen = "granted";
	assert.deepEqual((await api.state()).computerUse.missing, []);
	assert.match((await run([{ action: "windows" }])).text, /dingtalk/);
});
