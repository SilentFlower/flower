import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const textOf = ({ content } = {}) =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";

/** 启动桌面：模型照用户消息里的 JSON 调一次 app 工具，再把结果说出来。 */
async function open(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-app-control-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	let childTools;
	const fixture = await startMockModel({
		titleReply: () => ({ text: "应用" }),
		attachmentReply(messages) {
			if (textOf(messages.find(({ role }) => role === "system")).includes("你是主会话派出的子代理")) {
				childTools = fixture.observations.tools.at(-1);
				return { text: "子代理完成" };
			}
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			const said = textOf(messages.findLast(({ role }) => role === "user"));
			if (said === "派子代理") return { toolCall: { name: "subagent", args: { agent: "scout", task: "看看" } } };
			const json = /\{.*\}/s.exec(said)?.[0];
			return json ? { toolCall: { name: "app", args: JSON.parse(json) } } : { text: "好的。" };
		},
	});
	const updates = join(root, "profile", "local-workbench", "updates");
	await mkdir(updates, { recursive: true });
	const notes = "2026-12-30\n修复\n登录：不再要求重新登录";
	await writeFile(
		join(updates, "changelog.json"),
		JSON.stringify({
			product: "Flower Desktop",
			versions: [{ version: "0.9.0", date: "2026-12-30", stable: true, notes }],
		}),
	);
	const desktop = await launchDesktop(root, { version: "0.9.0" });
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: "local-test",
		apiKey: "",
		capability: { mode: "none", contextWindow: "400000", levels: [] },
	});
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	/** 调一次工具，按 choice 回答确认卡。 */
	async function run(args, choice = "once", options) {
		const input = typeof args === "string" ? args : JSON.stringify(args);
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
				if (typeof choice === "function") await choice(approval);
				else await api.decideApproval(approval.id, choice);
			}
			await Promise.race([terminal, delay(30)]);
		}
		assert.equal(done.status, "succeeded");
		return { cards, text: (await api.history(session)).at(-1).text ?? "" };
	}
	return { api, desktop, session, run, tools: () => fixture.observations.tools.at(-1), childTools: () => childTools };
}

test("应用自管理：查看不问；改设置三档都弹卡、不能记住，拒绝不改、批准生效；计划消息只能看", {
	timeout: 90_000,
}, async (t) => {
	const { api, desktop, session, run, tools, childTools } = await open(t);
	const status = await run({ action: "status" });
	assert.deepEqual(status.cards, []);
	assert.match(status.text, /本对话：工作区 工作区；模型 local-test/);
	assert.match(status.text, /- mode：本对话权限，现在是「自动编辑」/);
	// 问「最近更新了什么」：读本机的更新日志，不问、不上网。
	const updates = await run({ action: "updates" });
	assert.deepEqual(updates.cards, []);
	assert.match(updates.text, /现在用的是 Flower.* 0\.9\.0。没有发现新版本。/);
	assert.match(updates.text, /以下是各版本改了什么[\s\S]+（现在用的，2026-12-30）\n修复：\n- 登录：不再要求重新登录/);

	const refused = await run({ action: "set", key: "auto_review", value: "false" }, async (card) => {
		assert.deepEqual([card.category, card.action, card.remember], ["app", "修改设置「AI 审核」", undefined]);
		assert.deepEqual(card.card.rows, [
			["现在", "开"],
			["改成", "关"],
		]);
		await assert.rejects(api.decideApproval(card.id, "always"), /每次都要确认/);
		await api.decideApproval(card.id, "deny");
	});
	assert.match(refused.text, /用户没有同意「修改设置「AI 审核」」，没有改动/);
	assert.equal((await api.state()).autoReview.enabled, true);

	assert.match((await run({ action: "set", key: "auto_review", value: "false" })).text, /已把「AI 审核」改成「关」/);
	assert.equal((await api.state()).autoReview.enabled, false);
	assert.match((await run({ action: "set", key: "auto_review", value: "false" })).text, /已经是「关」，不用改/);
	assert.match((await run({ action: "set", key: "apiKey", value: "x" })).text, /没有这个设置/);

	// 外观存在页面里：主进程交给页面改。
	await run({ action: "set", key: "theme", value: "dark" });
	assert.deepEqual(
		desktop.updates.findLast(({ kind }) => kind === "theme-mode"),
		{ kind: "theme-mode", mode: "dark" },
	);

	// 计划消息只能看；只读与完全访问照样弹卡。
	const planned = await run({ action: "set", key: "compaction", value: "60" }, "once", { plan: true });
	assert.deepEqual(planned.cards, []);
	assert.match(planned.text, /计划模式下只能查看/);
	await api.setPlanMode(session, false);
	for (const [mode, value] of [
		["read", "60"],
		["full", "70"],
	]) {
		await api.setWriteMode(session, mode);
		const changed = await run({ action: "set", key: "compaction", value });
		assert.equal(changed.cards.length, 1, mode);
		assert.deepEqual((await api.state()).compaction, { auto: true, threshold: Number(value) });
	}
	// 改权限档也是这样：批准后对话的档位随之变化。
	assert.match((await run({ action: "set", key: "mode", value: "auto" })).text, /已把「本对话权限」改成「自动编辑」/);
	assert.equal((await api.state()).writeMode, "auto");

	// 子代理与侧边追问没有这个工具。
	assert.ok(tools().includes("app"));
	await run("派子代理");
	assert.ok(childTools().length && !childTools().includes("app"));
	await api.openSideChat(session);
	const side = await api.submitSideChat(session, "侧边看看");
	await desktop.event((event) => event.requestId === side.requestId && event.type === "terminal", 30000);
	assert.equal(tools().includes("app"), false);
});

test("在对话里管理定时任务：填错先说明不出卡；卡片写出原文与接下来几次；新建、修改、暂停、运行、删除；任务自己运行时只能看", {
	timeout: 90_000,
}, async (t) => {
	const { api, desktop, run } = await open(t);
	const automation = {
		title: "日报",
		prompt: '{"action":"set","key":"memory","value":"false"}',
		frequency: "daily",
		time: "09:00",
	};
	const wrong = await run({ action: "save_automation", automation: { ...automation, time: "9点" } });
	assert.deepEqual(wrong.cards, []);
	assert.match(wrong.text, /请填写有效的标题、工作区、任务和执行时刻/);
	const higher = await run({ action: "save_automation", automation: { ...automation, writeMode: "full" } });
	assert.deepEqual(higher.cards, []);
	assert.match(higher.text, /高于本对话的「自动编辑」/);
	await run({ action: "save_automation", automation }, "deny");
	assert.equal((await api.automationState()).plans.length, 0);

	const created = await run({ action: "save_automation", automation });
	assert.equal(created.cards[0].action, "新建定时任务「日报」");
	const rows = Object.fromEntries(created.cards[0].card.rows);
	assert.equal(rows.任务, automation.prompt);
	assert.deepEqual([rows.时间, rows.权限, rows.工作区], ["每天 09:00", "自动编辑", "工作区"]);
	assert.equal(rows.接下来.split("、").length, 3);
	const id = /编号 ([\da-f]{8})/.exec(created.text)[1];
	assert.match((await run({ action: "automations" })).text, new RegExp(`\\[${id}\\] 日报 · 每天 09:00 · 已启用`));

	await run({ action: "save_automation", id, automation: { time: "10:30" } });
	const [saved] = (await api.automationState()).plans;
	assert.deepEqual([saved.title, saved.time, saved.prompt], ["日报", "10:30", automation.prompt]);
	// 等确认期间任务被改过、对话权限被调低：批准的是卡片上那份，不执行。
	const stale = await run({ action: "save_automation", id, automation: { time: "11:00" } }, async (card) => {
		const { id: plan, next: _next, enabled: _enabled, ...fields } = (await api.automationState()).plans[0];
		await api.saveAutomation(plan, { ...fields, title: "日报（改过）" });
		await api.decideApproval(card.id, "once");
	});
	assert.match(stale.text, /等待确认期间「日报」被改过或删除了，没有执行/);
	assert.deepEqual(
		(await api.automationState()).plans.map(({ title, time }) => [title, time]),
		[["日报（改过）", "10:30"]],
	);
	const session = (await api.state()).selected;
	const lowered = await run({ action: "run", id }, async (card) => {
		assert.equal(Object.fromEntries(card.card.rows).权限, "自动编辑");
		await api.setWriteMode(session, "read");
		await api.decideApproval(card.id, "once");
	});
	assert.match(lowered.text, /高于本对话的「只读」/);
	assert.match((await run({ action: "resume", id })).text, /高于本对话的「只读」/);
	assert.equal((await api.automationState()).runs.length, 0);
	await api.setWriteMode(session, "auto");

	await run({ action: "pause", id });
	assert.equal((await api.automationState()).plans[0].enabled, false);
	assert.match((await run({ action: "save_automation", id, automation: { title: "日报" } })).text, /它现在是暂停状态/);

	// 立即运行：任务里让它改设置，因为是自己在跑，只能看，不出卡。
	await run({ action: "run", id });
	for (let count = 0; count < 200; count++) {
		if ((await api.automationState()).runs[0]?.status === "succeeded") break;
		await delay(50);
	}
	const [finished] = (await api.automationState()).runs;
	assert.equal(finished.status, "succeeded");
	assert.match((await run({ action: "automations", id })).text, /定时任务自己运行时只能查看/);
	assert.equal(
		desktop.updates.some(({ approval }) => approval?.session === finished.id),
		false,
	);

	await run({ action: "remove", id });
	assert.deepEqual((await api.automationState()).plans, []);
});
