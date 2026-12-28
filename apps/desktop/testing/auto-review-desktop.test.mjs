import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

const verdict = (allow, reason) => ({ text: JSON.stringify({ allow, reason }) });

/**
 * 两个回环模型：「对话服务」是当前模型，按消息里的命令调用 run_command 或写工作区外的文件；「审核服务」只用来另选审核模型。
 * 审核请求按 verdicts 队列应答，用完时不放行。
 */
async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-auto-review-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const verdicts = [];
	const audit = await startMockModel({ reviewReply: () => verdicts.shift() ?? verdict(false, "审核服务缺省不放行") });
	const chat = await startMockModel({
		reviewReply: () => verdicts.shift() ?? verdict(false, "对话服务缺省不放行"),
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			const outside = /写到工作区外 (\S+)/.exec(prompt);
			if (outside) return { toolCall: { name: "write_file", args: { path: outside[1], content: "外部" } } };
			const url = /开：(\S+)/.exec(prompt)?.[1];
			if (url) return { toolCall: { name: "browser", args: { action: "navigate", url } } };
			// 「自拼：」后面不写协议，网址由模型拼出来，不算用户给的。
			const built = /自拼：(\S+)/.exec(prompt)?.[1];
			if (built) return { toolCall: { name: "browser", args: { action: "navigate", url: `https://${built}` } } };
			const task = /^派：(.+)$/.exec(prompt)?.[1];
			if (task) return { toolCall: { name: "subagent", args: { agent: "worker", task, title: "跑命令" } } };
			const command = /跑：(.+)$/m.exec(prompt)?.[1];
			if (command) return { toolCall: { name: "run_command", args: { command } } };
			return { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await chat.close();
		await audit.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	// 先存审核服务，再存对话服务：后存的成为当前模型。
	await api.saveModel({ serviceId: "", name: "审核服务", baseUrl: audit.baseUrl, modelId: "audit-model", apiKey: "" });
	await api.saveModel({ serviceId: "", name: "对话服务", baseUrl: chat.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	return { root, workspace, desktop, session, chat, audit, verdicts, profile: join(root, "profile", "local-workbench") };
}

/**
 * 提交一条消息；出现审批卡时记下并拒绝。返回审批卡（没有时为空）与这一轮的请求。
 * @param {object} desktop 工作台
 * @param {string} session 会话
 * @param {string} text 消息
 * @returns {Promise<{card?: object, requestId: string}>} 审批卡与请求
 */
async function submit(desktop, session, text) {
	const { api } = desktop;
	const { requestId } = await api.submit(session, text);
	let done = false;
	const terminal = desktop
		.event((event) => event.requestId === requestId && event.type === "terminal", 60000)
		.then((event) => {
			done = true;
			return event;
		});
	let card;
	while (!done) {
		const { approval } = await api.state();
		if (approval?.requestId === requestId && !card) {
			card = approval;
			await api.decideApproval(approval.id, "deny");
		}
		await Promise.race([terminal, delay(30)]);
	}
	assert.equal((await terminal).status, "succeeded");
	return { card, requestId };
}

test("AI 自动审核：放行直接运行并标记，同一命令不再审核；不放行、读不懂、出错与超时都转给你，卡上写明原因", {
	timeout: 90000,
}, async (t) => {
	const { desktop, session, chat, audit, verdicts, profile } = await setup(t);
	const { api } = desktop;
	assert.deepEqual((await api.state()).autoReview, { enabled: true, model: null, missing: false });

	// 放行：不出卡、命令照常运行；审核请求带命令全文、环境、工作区与用户消息，关闭推理；工具步骤收到「AI 已审核」。
	verdicts.push(verdict(true, "只查看 Node 版本"));
	const allowed = await submit(desktop, session, "跑：node --version");
	assert.equal(allowed.card, undefined);
	assert.match((await api.history(session)).at(-1).text, /v\d+\.\d+/);
	assert.equal(chat.observations.reviews.length, 1);
	assert.equal(audit.observations.reviews.length, 0);
	const [review] = chat.observations.reviews;
	assert.match(review.body, /<user_request>\n跑：node --version\n<\/user_request>/);
	assert.match(review.body, /类型：命令\n环境：.+\n命令：\nnode --version/);
	assert.match(review.body, /工作区：.+工作区/);
	assert.equal(review.reasoning, null);
	const marks = () => desktop.updates.filter((update) => update.kind === "tool-review");
	assert.equal(marks().length, 1);
	assert.equal(marks()[0].reason, "只查看 Node 版本");
	assert.equal(typeof marks()[0].toolCallId, "string");

	// 同一会话再跑同一条命令：不再请求审核，仍标记。
	assert.equal((await submit(desktop, session, "跑：node --version")).card, undefined);
	assert.equal(chat.observations.reviews.length, 1);
	assert.equal(marks().at(-1).reason, "本会话已审核放行过同一调用。");

	// 子代理的命令：审批与放行记录归父会话，审核的调用记录写在子代理自己名下，导出诊断包时配得上它的那一轮。
	verdicts.push(verdict(true, "只打印"));
	const sent = await submit(desktop, session, "派：跑：node -p 21*2");
	assert.equal(sent.card, undefined);
	assert.equal(chat.observations.reviews.length, 2);
	const records = async (id) =>
		(await readFile(join(profile, "sessions", "trace", `${id}.jsonl`), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter(({ purpose }) => purpose === "review");
	const snapshot = JSON.parse(await readFile(join(profile, "sessions", `${session}.json`), "utf8"));
	const child = snapshot.subagents[0].link.childId;
	const childRequests = JSON.parse(await readFile(join(profile, "sessions", `${child}.json`), "utf8")).requests;
	assert.deepEqual(
		(await records(child)).map(({ request }) => request),
		[childRequests[0].requestId],
	);
	assert.equal((await records(session)).length, 1, "父会话只有它自己那次审核");
	chat.observations.reviews.length = 1;

	// 审核要等模型回复：期间切到只读，审核放行也不运行，按只读结束、不标「AI 已审核」。
	let release;
	verdicts.push(
		new Promise((resolve) => {
			release = resolve;
		}),
	);
	const held = await api.submit(session, '跑：node -e "console.log(424242)"');
	const heldEnd = desktop.event((event) => event.requestId === held.requestId && event.type === "terminal", 60000);
	for (let tries = 0; chat.observations.reviews.length < 2; tries++) {
		assert.ok(tries < 500, "审核请求已到");
		await delay(20);
	}
	await api.setWriteMode(session, "read");
	release(verdict(true, "只打印"));
	assert.equal((await heldEnd).status, "succeeded");
	assert.equal((await api.state()).approval, undefined);
	assert.doesNotMatch((await api.history(session)).at(-1).text, /424242/, "命令没有运行");
	assert.equal(marks().length, 3);
	await api.setWriteMode(session, "auto");

	// 不放行、读不懂、服务出错、超时：照旧出卡，卡上写明理由或失败原因。
	const cases = [
		[verdict(false, "会改全局 npm 配置"), { reason: "会改全局 npm 配置" }],
		[{ text: "可以" }, { failed: "无法读懂审核结果" }],
		// 401 不重试（503、429 会自动重试一次）。
		[{ status: 401 }, { failed: "模型出错" }],
		[{ hangMs: 21000, ...verdict(true, "太晚了") }, { failed: "超时" }],
	];
	for (const [index, [reply, expected]] of cases.entries()) {
		verdicts.push(reply);
		const { card } = await submit(desktop, session, `跑：node -e "console.log(${index})"`);
		assert.equal(card?.category, "command", JSON.stringify(expected));
		assert.deepEqual(card.review, expected);
	}
	assert.equal(chat.observations.reviews.length, 6);

	// 工作区外的写入照旧询问，不交给 AI。
	const outside = await submit(desktop, session, `写到工作区外 ${join(tmpdir(), "flower-auto-review-外部.txt")}`);
	assert.equal(outside.card.category, "write");
	assert.equal(outside.card.outside, true, "卡片标出工作区外");
	assert.equal(outside.card.review, undefined);
	assert.equal(chat.observations.reviews.length, 6);
});

test("AI 自动审核：打开网站先审，放行不出卡；同一网址不再审，同站别的网址重新审，不放行时出卡写明原因；审核期间切到只读照常出卡", {
	timeout: 60000,
}, async (t) => {
	const { desktop, session, chat, verdicts } = await setup(t);
	desktop.setBrowserTree(() => [{ nodeId: "1", role: { value: "RootWebArea" }, name: { value: "商店" } }]);
	const reviews = () => chat.observations.reviews.length;
	verdicts.push(verdict(true, "用户要看的网站"));
	assert.equal((await submit(desktop, session, "自拼：shop.test/a")).card, undefined);
	assert.equal(reviews(), 1);
	assert.match(chat.observations.reviews[0].body, /类型：打开网页\n网站：shop\.test\n网址：\nhttps:\/\/shop\.test\/a/);
	assert.equal((await submit(desktop, session, "自拼：shop.test/a")).card, undefined);
	assert.equal(reviews(), 1, "同一网址不重审");
	verdicts.push(verdict(false, "参数像是带着密钥"));
	const { card } = await submit(desktop, session, "自拼：shop.test/c?d=c2VjcmV0");
	assert.equal(card?.category, "web");
	assert.deepEqual(card.review, { reason: "参数像是带着密钥" });
	assert.equal(reviews(), 2);
	// 审核等待期间切到只读：迟到的放行不算数，照常问用户。
	let release;
	verdicts.push(
		new Promise((resolve) => {
			release = resolve;
		}),
	);
	const held = submit(desktop, session, "自拼：shop.test/d");
	for (let tries = 0; reviews() < 3; tries++) {
		assert.ok(tries < 500, "审核请求已到");
		await delay(20);
	}
	await desktop.api.setWriteMode(session, "read");
	release(verdict(true, "可以"));
	const late = (await held).card;
	assert.equal(late?.category, "web");
	assert.equal(late.review, undefined);
	await desktop.api.setWriteMode(session, "auto");
	// 用户自己写的网址与搜索引擎结果页不是模型拼的：不审也不问。
	const opened = async () => (await desktop.api.history(session)).at(-1).text;
	assert.equal((await submit(desktop, session, "开：https://given.test/x?id=1")).card, undefined);
	assert.match(await opened(), /网址：https:\/\/given\.test\/x\?id=1/, "确实打开了");
	assert.equal((await submit(desktop, session, "自拼：cn.bing.com/search?q=news")).card, undefined);
	assert.match(await opened(), /网址：https:\/\/cn\.bing\.com\/search\?q=news/, "确实打开了");
	assert.equal(reviews(), 3, "没有调用审核");
	await desktop.api.setAutoReview({ enabled: false });
	const { card: plain } = await submit(desktop, session, "自拼：other.test/");
	assert.equal(plain?.category, "web", "关闭后照旧问用户");
	assert.equal(plain.review, undefined);
	assert.equal(reviews(), 3, "没有调用审核");
});

test("AI 自动审核的设置：关闭后照旧询问；另选审核模型，删除后回落当前模型；校验与重启后保留", {
	timeout: 90000,
}, async (t) => {
	const { desktop, session, chat, audit, verdicts } = await setup(t);
	const { api } = desktop;
	const auditService = (await api.state()).modelServices.find(({ name }) => name === "审核服务");

	// 关闭：命令出卡、不请求审核。
	await api.setAutoReview({ enabled: false });
	assert.equal((await api.state()).autoReview.enabled, false);
	const off = await submit(desktop, session, "跑：node --version");
	assert.equal(off.card.category, "command");
	assert.equal(off.card.review, undefined);
	assert.equal(chat.observations.reviews.length + audit.observations.reviews.length, 0);

	// 打开并另选审核服务：审核请求发给它，对话仍用当前模型。
	await api.setAutoReview({ enabled: true, model: { serviceId: auditService.id, modelId: "audit-model" } });
	assert.deepEqual((await api.state()).autoReview, {
		enabled: true,
		model: { serviceId: auditService.id, modelId: "audit-model" },
		missing: false,
	});
	verdicts.push(verdict(true, "只看版本"));
	assert.equal((await submit(desktop, session, "跑：node --version")).card, undefined);
	assert.equal(audit.observations.reviews.length, 1);
	assert.equal(audit.observations.reviews[0].model, "audit-model");
	assert.equal(chat.observations.reviews.length, 0);

	// 校验：开关必须是布尔值，模型必须在模型库里。
	await assert.rejects(api.setAutoReview({ enabled: "yes" }), /无效的自动审核设置/);
	await assert.rejects(
		api.setAutoReview({ model: { serviceId: auditService.id, modelId: "没有这个" } }),
		/请选择模型库里的模型/,
	);

	// 重启后设置仍在；删除所选服务商后标明缺失，审核回落当前对话的模型。
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.equal((await api.state()).autoReview.model.serviceId, auditService.id);
	const state = await api.state();
	await api.deleteService(auditService.id, state.modelRevision);
	assert.equal((await api.state()).autoReview.missing, true);
	await api.selectSession(session);
	const fallback = await submit(desktop, session, "跑：node -e \"console.log('回落')\"");
	assert.deepEqual(fallback.card.review, { reason: "对话服务缺省不放行" });
	assert.equal(chat.observations.reviews.length, 1);

	// 跟随当前对话的模型（null）后不再标缺失。
	await api.setAutoReview({ model: null });
	assert.deepEqual((await api.state()).autoReview, { enabled: true, model: null, missing: false });
});

test("「请求批准」已删除：旧资料里的会话、草稿缺省、伙伴与自动化重启后读为自动编辑", { timeout: 60000 }, async (t) => {
	const { desktop, session, profile } = await setup(t);
	const { api } = desktop;
	// 发过消息的会话才登记进会话列表。
	await submit(desktop, session, "你好");
	const partner = await api.savePartner({
		name: "审查",
		intro: "",
		persona: "",
		writeMode: "auto",
		model: null,
		avatar: { preset: "a01" },
	});
	const { workspaceId } = (await api.state()).sessions.find(({ id }) => id === session);
	const plan = await api.saveAutomation(undefined, {
		title: "日报",
		prompt: "汇总",
		frequency: "daily",
		time: "03:00",
		weekday: 0,
		writeMode: "auto",
		workspaceId,
	});
	await assert.rejects(api.setWriteMode(session, "ask"), /无效的会话权限选择/);
	await desktop.close();

	// 模拟旧版本写下的「请求批准」。
	const rewrite = async (name, change) => {
		const path = join(profile, ...name);
		const value = JSON.parse(await readFile(path, "utf8"));
		change(value);
		await writeFile(path, JSON.stringify(value));
	};
	await rewrite(["workbench.json"], (value) => {
		value.sessions.find(({ id }) => id === session).writeMode = "ask";
		value.draftWriteMode = "ask";
	});
	await rewrite(["partners", "index.json"], (value) => {
		value.partners.find(({ id }) => id === partner.id).writeMode = "ask";
	});
	await rewrite(["automation.json"], (value) => {
		value.plans.find(({ id }) => id === plan).writeMode = "ask";
	});

	await desktop.restart();
	await desktop.state((state) => state.ready);
	await api.selectSession(session);
	assert.equal((await api.state()).writeMode, "auto");
	assert.equal((await api.listPartners()).partners.find(({ id }) => id === partner.id).writeMode, "auto");
	assert.equal((await api.automationState()).plans.find(({ id }) => id === plan).writeMode, "auto");
	// 自动化计划在读盘时就改写落盘。
	const stored = JSON.parse(await readFile(join(profile, "automation.json"), "utf8"));
	assert.equal(stored.plans.find(({ id }) => id === plan).writeMode, "auto");
});
